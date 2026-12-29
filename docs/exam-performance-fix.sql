/*
 * 考试心跳/监考查询性能优化(2026-12-30) —— 单条执行,mode=migrate,幂等
 *
 * 背景:一个班 46 人测试时,15s 心跳 + 每轮 6 次数据库读/写(含整份 exams.paper)
 *       导致资源点快速消耗,并拖慢考试列表与代码判题。
 * 配套客户端改动(已随代码发布):
 *   - 心跳 15s -> 60s;答案未变时 p_answers 传 NULL
 *   - 教师监考轮询 4s -> 10s
 *   - 考试列表查询不再拉 exam_submissions.answers
 *
 * 本 SQL 仅替换 exam_heartbeat 与 exam_monitor,无需重建表或迁移数据。
 * 执行后预期:每次心跳 DB 操作 6 -> 3,监考查询 1+2N -> 1。
 */

-- ① exam_heartbeat(签名末尾加 p_tab_switches,前端需传第 5 参) ----------------
-- 性能修订(2026-12-30):客户端心跳 15s -> 60s,答案未变时 p_answers 传 NULL。
-- 本函数每次心跳的数据库操作从 6 次降到 3 次(不再读 exams.paper / student_profiles / 二次读 sessions)。
CREATE OR REPLACE FUNCTION exam_heartbeat(p_exam_id bigint, p_answers jsonb, p_answer_count integer, p_focus_loss integer, p_tab_switches integer DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text; v_sess exam_sessions%ROWTYPE; v_ends timestamptz;
  v_focus int; v_tabs int; v_threshold int; v_score numeric; v_final_answers jsonb;
  v_exam_closes timestamptz; v_exam_duration int; v_exam_pass_pct int;
  v_started timestamptz; v_extended int; v_broadcast_msg text; v_broadcast_at timestamptz; v_attempts int;
  v_class_id text; v_student_no text;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION '请先登录';
  END IF;
  SELECT * INTO v_sess FROM exam_sessions WHERE exam_id=p_exam_id AND owner_id=v_uid;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status','none','message','尚未开始考试');
  END IF;
  IF v_sess.status <> 'in_progress' THEN
    RETURN jsonb_build_object('status', v_sess.status, 'message',
      CASE v_sess.status WHEN 'force_submitted' THEN '切屏超限或教师已强制交卷'
                         WHEN 'reset' THEN '教师已允许重做,请返回列表重新开始'
                         WHEN 'submitted' THEN '你已交卷'
                         ELSE '本场考试已结束' END,
      'broadcastMsg', v_sess.broadcast_msg, 'broadcastAt', v_sess.broadcast_at, 'serverNow', now());
  END IF;

  v_focus := GREATEST(v_sess.focus_loss, COALESCE(p_focus_loss,0));
  -- tab_switches 独立计数:p_tab_switches 为空时回退为 focus(兼容老前端)
  v_tabs := CASE WHEN p_tab_switches IS NULL THEN v_focus ELSE GREATEST(v_sess.tab_switches, COALESCE(p_tab_switches,0)) END;
  v_final_answers := COALESCE(p_answers, v_sess.answers, '{}'::jsonb);
  -- 只取必要列,避免 SELECT * FROM exams 把整份 paper 读出来
  SELECT max_focus_loss, closes_at, duration_min, pass_pct
    INTO v_threshold, v_exam_closes, v_exam_duration, v_exam_pass_pct
    FROM exams WHERE id=p_exam_id;

  -- 一次 UPDATE 兼顾保存心跳与取回最新状态;p_answers 为空时沿用旧 answers,避免重写大 JSONB
  UPDATE exam_sessions
     SET last_seen_at=now(), answers=v_final_answers,
         answer_count=GREATEST(0,COALESCE(p_answer_count,0)), focus_loss=v_focus, tab_switches=v_tabs
   WHERE exam_id=p_exam_id AND owner_id=v_uid
   RETURNING started_at, extended_sec, broadcast_msg, broadcast_at, attempts
     INTO v_started, v_extended, v_broadcast_msg, v_broadcast_at, v_attempts;

  IF COALESCE(v_threshold,0) > 0 AND v_focus >= v_threshold THEN
    -- 仅触发自动交卷时才读档案与答案键,常规心跳省掉两次读
    SELECT class_id, student_no INTO v_class_id, v_student_no FROM student_profiles WHERE owner_id = v_uid LIMIT 1;
    v_score := exam_score_answers(p_exam_id, v_final_answers);
    INSERT INTO exam_submissions (exam_id, owner_id, class_id, student_no, answers, score, objective_score, code_score, started_at, submitted_at, duration_sec, focus_loss_count, graded, pass, variant, auto_submitted)
    VALUES (p_exam_id, v_uid, COALESCE(v_class_id, v_sess.class_id), COALESCE(v_student_no, v_sess.student_no), v_final_answers, v_score, v_score, 0,
      v_sess.started_at, now(), GREATEST(0, EXTRACT(EPOCH FROM (now()-v_sess.started_at))::int), v_focus, true,
      v_score >= round(COALESCE((SELECT total_score FROM exam_keys WHERE exam_id=p_exam_id),0)*COALESCE(v_exam_pass_pct,60)/100.0, 2),
      v_sess.variant, true)
    ON CONFLICT (exam_id, owner_id) DO NOTHING;
    UPDATE exam_sessions SET status='force_submitted', auto_submitted=true, submitted_at=now(), broadcast_msg=NULL
     WHERE exam_id=p_exam_id AND owner_id=v_uid;
    INSERT INTO exam_proctor_events(exam_id, owner_id, kind, detail, actor)
      VALUES (p_exam_id, v_uid, 'auto_submit', jsonb_build_object('focusLoss', v_focus, 'score', v_score), 'system');
    RETURN jsonb_build_object('status','force_submitted','message','切屏次数超过限制,系统已按已答部分自动交卷',
      'serverNow', now(), 'focusLoss', v_focus, 'score', v_score);
  END IF;

  v_ends := LEAST(
    COALESCE(v_exam_closes,'infinity'::timestamptz),
    v_started + make_interval(mins=>GREATEST(1,v_exam_duration)) + make_interval(secs=>v_extended)
  );
  RETURN jsonb_build_object('status','in_progress','endsAt',v_ends,'serverNow',now(),
    'broadcastMsg',v_broadcast_msg,'broadcastAt',v_broadcast_at,'attempts',v_attempts,
    'focusLoss', v_focus, 'tabSwitches', v_tabs, 'maxFocusLoss', COALESCE(v_threshold,0));
END $$;

-- ② exam_monitor:新增关注标注字段(性能修订:LEFT JOIN 取代 2N 次子查询,阈值随心跳放宽)
CREATE OR REPLACE FUNCTION exam_monitor(p_exam_id bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_uid text; v_result jsonb;
BEGIN
  v_uid := auth.uid();
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id=v_uid) THEN
    RAISE EXCEPTION '无权访问监考数据';
  END IF;
  -- 心跳 60s:online 放宽到 150s,attention 放宽到 180s(仅提示,不作违规认定)
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'ownerId', s.owner_id, 'classId', s.class_id, 'studentNo', s.student_no,
    'realName', s.real_name, 'status', s.status, 'answerCount', s.answer_count,
    'focusLoss', s.focus_loss, 'tabSwitches', s.tab_switches,
    'autoSubmitted', s.auto_submitted, 'variant', s.variant,
    'attempts', s.attempts, 'extendedSec', s.extended_sec,
    'startedAt', s.started_at, 'lastSeenAt', s.last_seen_at,
    'online', (s.last_seen_at > now() - interval '150 seconds'),
    -- 关注提示:切屏>=3 或 >180s 无心跳,仅作答中判定;不作违规认定
    'attention', (s.status='in_progress' AND (COALESCE(s.tab_switches,0) >= 3 OR COALESCE(s.focus_loss,0) >= 3
                   OR s.last_seen_at < now() - interval '180 seconds')),
    'submitted', (x.exam_id IS NOT NULL),
    'score', x.score
  ) ORDER BY s.last_seen_at DESC), '[]'::jsonb)
  INTO v_result
  FROM exam_sessions s
  LEFT JOIN exam_submissions x ON x.exam_id = s.exam_id AND x.owner_id = s.owner_id
  WHERE s.exam_id = p_exam_id;
  RETURN v_result;
END $$;
