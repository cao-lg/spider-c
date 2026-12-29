/*
 * 考试系统正式化 · 阶段 3 监考尺度与事件留痕（2026-12）
 * 全部 CREATE OR REPLACE，幂等；单条执行，mode=migrate。
 * - exam_heartbeat:新增 p_tab_switches 独立计数,自动交卷标记 auto_submitted 并写事件
 * - exam_monitor  :返回 tabSwitches/lastSeenAt/autoSubmitted/variant,计算 attention
 *                  (切屏>=3 或 >60s 无心跳,仅作提示,不作违规认定)
 * - force_submit/extend/broadcast/end:四类教师处置写 exam_proctor_events
 */

-- ① exam_heartbeat(签名末尾加 p_tab_switches,前端需传第 5 参) ----------------
-- 性能修订(2026-12-30):客户端心跳 15s -> 60s,答案未变时 p_answers 传 NULL。
-- 本函数每次心跳的数据库操作从 6 次降到 3 次(不再读 exams.paper / student_profiles / 二次读 sessions)。
CREATE OR REPLACE FUNCTION exam_heartbeat(p_exam_id bigint, p_answers jsonb, p_answer_count integer, p_focus_loss integer, p_tab_switches integer DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text; v_ends timestamptz;
  v_status text; v_sess_focus int; v_sess_tabs int;
  v_broadcast_msg text; v_broadcast_at timestamptz;
  v_focus int; v_tabs int; v_threshold int; v_score numeric; v_final_answers jsonb;
  v_exam_closes timestamptz; v_exam_duration int; v_exam_pass_pct int;
  v_started timestamptz; v_extended int; v_attempts int;
  v_class_id text; v_student_no text; v_sess_class text; v_sess_student text; v_variant text;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION '请先登录';
  END IF;
  -- 正常心跳只取 5 个小列,连 answers 这列也不读(整行 SELECT * 的写法已去掉)
  SELECT status, focus_loss, tab_switches, broadcast_msg, broadcast_at
    INTO v_status, v_sess_focus, v_sess_tabs, v_broadcast_msg, v_broadcast_at
    FROM exam_sessions WHERE exam_id=p_exam_id AND owner_id=v_uid;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status','none','message','尚未开始考试');
  END IF;
  IF v_status <> 'in_progress' THEN
    RETURN jsonb_build_object('status', v_status, 'message',
      CASE v_status WHEN 'force_submitted' THEN '切屏超限或教师已强制交卷'
                    WHEN 'reset' THEN '教师已允许重做,请返回列表重新开始'
                    WHEN 'submitted' THEN '你已交卷'
                    ELSE '本场考试已结束' END,
      'broadcastMsg', v_broadcast_msg, 'broadcastAt', v_broadcast_at, 'serverNow', now());
  END IF;

  v_focus := GREATEST(COALESCE(v_sess_focus,0), COALESCE(p_focus_loss,0));
  -- tab_switches 独立计数:p_tab_switches 为空时回退为 focus(兼容老前端)
  v_tabs := CASE WHEN p_tab_switches IS NULL THEN v_focus ELSE GREATEST(COALESCE(v_sess_tabs,0), COALESCE(p_tab_switches,0)) END;
  -- 只取必要列,避免 SELECT * FROM exams 把整份 paper 读出来
  SELECT max_focus_loss, closes_at, duration_min, pass_pct
    INTO v_threshold, v_exam_closes, v_exam_duration, v_exam_pass_pct
    FROM exams WHERE id=p_exam_id;

  -- 一次 UPDATE 兼顾保存心跳与取回最新状态;p_answers 为空时在 SET 里直接沿用旧列,连答案都不读进内存
  UPDATE exam_sessions
     SET last_seen_at=now(), answers=COALESCE(p_answers, exam_sessions.answers),
         answer_count=GREATEST(0,COALESCE(p_answer_count,0)), focus_loss=v_focus, tab_switches=v_tabs
   WHERE exam_id=p_exam_id AND owner_id=v_uid
   RETURNING started_at, extended_sec, broadcast_msg, broadcast_at, attempts
     INTO v_started, v_extended, v_broadcast_msg, v_broadcast_at, v_attempts;

  IF COALESCE(v_threshold,0) > 0 AND v_focus >= v_threshold THEN
    -- 仅触发自动交卷时才读答案/档案/会话附加字段与答案键,常规心跳一次都不读
    SELECT answers INTO v_final_answers FROM exam_sessions WHERE exam_id=p_exam_id AND owner_id=v_uid;
    v_final_answers := COALESCE(p_answers, v_final_answers, '{}'::jsonb);
    SELECT variant, class_id, student_no INTO v_variant, v_sess_class, v_sess_student
      FROM exam_sessions WHERE exam_id=p_exam_id AND owner_id=v_uid;
    SELECT class_id, student_no INTO v_class_id, v_student_no FROM student_profiles WHERE owner_id = v_uid LIMIT 1;
    v_score := exam_score_answers(p_exam_id, v_final_answers);
    INSERT INTO exam_submissions (exam_id, owner_id, class_id, student_no, answers, score, objective_score, code_score, started_at, submitted_at, duration_sec, focus_loss_count, graded, pass, variant, auto_submitted)
    VALUES (p_exam_id, v_uid, COALESCE(v_class_id, v_sess_class), COALESCE(v_student_no, v_sess_student), v_final_answers, v_score, v_score, 0,
      v_started, now(), GREATEST(0, EXTRACT(EPOCH FROM (now()-v_started))::int), v_focus, true,
      v_score >= round(COALESCE((SELECT total_score FROM exam_keys WHERE exam_id=p_exam_id),0)*COALESCE(v_exam_pass_pct,60)/100.0, 2),
      v_variant, true)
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

-- ③ exam_force_submit:写事件 ------------------------------------------------
CREATE OR REPLACE FUNCTION exam_force_submit(p_exam_id bigint, p_owner_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text; v_sess exam_sessions%ROWTYPE; v_score numeric; v_total numeric;
  v_started timestamptz; v_dur integer; v_pass boolean; v_pct smallint;
BEGIN
  v_uid := auth.uid();
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id=v_uid) THEN
    RAISE EXCEPTION '无权执行强制交卷';
  END IF;
  SELECT * INTO v_sess FROM exam_sessions WHERE exam_id=p_exam_id AND owner_id=p_owner_id;
  IF NOT FOUND THEN RAISE EXCEPTION '该学生没有考试会话'; END IF;
  IF v_sess.status <> 'in_progress' THEN RAISE EXCEPTION '该学生已不在作答状态'; END IF;

  v_score := exam_score_answers(p_exam_id, v_sess.answers);
  SELECT total_score INTO v_total FROM exam_keys WHERE exam_id=p_exam_id;
  SELECT pass_pct INTO v_pct FROM exams WHERE id=p_exam_id;
  v_pass := v_score >= round(COALESCE(v_total,0)*COALESCE(v_pct,60)/100.0, 2);
  v_started := COALESCE(v_sess.started_at, now());
  v_dur := GREATEST(0, EXTRACT(EPOCH FROM (now() - v_started))::integer);

  INSERT INTO exam_submissions (exam_id, owner_id, class_id, student_no, answers, score, objective_score, code_score,
    started_at, submitted_at, duration_sec, focus_loss_count, graded, pass, variant)
  VALUES (p_exam_id, p_owner_id, v_sess.class_id, v_sess.student_no, v_sess.answers, v_score, v_score, 0,
    v_started, now(), v_dur, v_sess.focus_loss, true, v_pass, v_sess.variant)
  ON CONFLICT (exam_id, owner_id) DO UPDATE SET
    score=EXCLUDED.score, objective_score=EXCLUDED.score, answers=EXCLUDED.answers, submitted_at=now(), pass=EXCLUDED.pass;

  UPDATE exam_sessions SET status='force_submitted', submitted_at=now(), broadcast_msg=NULL
   WHERE exam_id=p_exam_id AND owner_id=p_owner_id;
  INSERT INTO exam_proctor_events(exam_id, owner_id, kind, detail, actor)
    VALUES (p_exam_id, p_owner_id, 'force_submit', jsonb_build_object('score', v_score), v_uid);
  RETURN jsonb_build_object('score', v_score, 'totalScore', v_total);
END $$;

-- ④ exam_extend:写事件 ------------------------------------------------------
CREATE OR REPLACE FUNCTION exam_extend(p_exam_id bigint, p_owner_id text, p_seconds integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_uid text; v_n integer;
BEGIN
  v_uid := auth.uid();
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id=v_uid) THEN
    RAISE EXCEPTION '无权延长时间';
  END IF;
  IF p_owner_id IS NULL THEN
    UPDATE exam_sessions SET extended_sec=extended_sec+GREATEST(0,p_seconds),
      broadcast_msg='教师已调整考试时长', broadcast_at=now()
     WHERE exam_id=p_exam_id AND status='in_progress';
  ELSE
    UPDATE exam_sessions SET extended_sec=extended_sec+GREATEST(0,p_seconds),
      broadcast_msg='教师已为你延长答题时间', broadcast_at=now()
     WHERE exam_id=p_exam_id AND owner_id=p_owner_id AND status='in_progress';
  END IF;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  INSERT INTO exam_proctor_events(exam_id, owner_id, kind, detail, actor)
    VALUES (p_exam_id, p_owner_id, 'extend', jsonb_build_object('seconds', p_seconds, 'affected', v_n), v_uid);
  RETURN jsonb_build_object('affected', v_n);
END $$;

-- ⑤ exam_broadcast:写事件 ---------------------------------------------------
CREATE OR REPLACE FUNCTION exam_broadcast(p_exam_id bigint, p_message text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_uid text; v_n integer;
BEGIN
  v_uid := auth.uid();
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id=v_uid) THEN
    RAISE EXCEPTION '无权广播';
  END IF;
  UPDATE exam_sessions SET broadcast_msg=left(COALESCE(p_message,''),200), broadcast_at=now()
   WHERE exam_id=p_exam_id AND status='in_progress';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  INSERT INTO exam_proctor_events(exam_id, owner_id, kind, detail, actor)
    VALUES (p_exam_id, NULL, 'broadcast', jsonb_build_object('message', left(COALESCE(p_message,''),200), 'affected', v_n), v_uid);
  RETURN jsonb_build_object('affected', v_n);
END $$;

-- ⑥ exam_end:写事件 ---------------------------------------------------------
CREATE OR REPLACE FUNCTION exam_end(p_exam_id bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_uid text;
BEGIN
  v_uid := auth.uid();
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id=v_uid) THEN
    RAISE EXCEPTION '无权结束考试';
  END IF;
  UPDATE exams SET closes_at=now() WHERE id=p_exam_id;
  INSERT INTO exam_proctor_events(exam_id, owner_id, kind, detail, actor)
    VALUES (p_exam_id, NULL, 'end', '{}'::jsonb, v_uid);
  RETURN jsonb_build_object('ok', true);
END $$;

-- ⑦ 教师读取事件日志(仅教师,受限最近 200 条) -------------------------------
CREATE OR REPLACE FUNCTION exam_events_list(p_exam_id bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_uid text; v_result jsonb;
BEGIN
  v_uid := auth.uid();
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id=v_uid) THEN
    RAISE EXCEPTION '无权查看事件日志';
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', e.id, 'ownerId', e.owner_id, 'kind', e.kind, 'detail', e.detail,
    'actor', e.actor, 'createdAt', e.created_at
  ) ORDER BY e.created_at DESC), '[]'::jsonb)
  INTO v_result
  FROM (SELECT * FROM exam_proctor_events WHERE exam_id=p_exam_id ORDER BY created_at DESC LIMIT 200) e;
  RETURN v_result;
END $$;

REVOKE EXECUTE ON FUNCTION exam_events_list(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION exam_events_list(bigint) TO anon, authenticated, service_role;

-- ⑧ 考试列表轻量读取:只返回列表字段 + 派生题量/总分/套数 -----------------------
-- 性能修订(2026-12-30):列表不再下发整份 paper(约 9KB/场)与 variants(约 27KB/场)。
-- 实测在架 8 场时,一次刷新从约 290KB 降到约 2KB;题量/总分/套数改由服务端派生。
CREATE OR REPLACE FUNCTION exam_list()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', e.id, 'code', e.code, 'title', e.title, 'class_id', e.class_id,
    'duration_min', e.duration_min, 'published', e.published, 'created_at', e.created_at,
    'shuffle_questions', e.shuffle_questions, 'shuffle_options', e.shuffle_options,
    'opens_at', e.opens_at, 'closes_at', e.closes_at,
    'max_focus_loss', e.max_focus_loss, 'pass_pct', e.pass_pct,
    'exam_kind', e.exam_kind, 'reveal_mode', e.reveal_mode, 'reveal_at', e.reveal_at,
    'paper_mode', e.paper_mode, 'max_attempts', e.max_attempts,
    'variantCount', GREATEST(1, COALESCE(jsonb_array_length(e.variants), 1)),
    'questionCount', COALESCE(jsonb_array_length(e.paper), 0),
    'totalScore', COALESCE((SELECT sum(COALESCE((q->>'points')::numeric, 0)) FROM jsonb_array_elements(e.paper) q), 0)
  ) ORDER BY e.created_at DESC), '[]'::jsonb)
  FROM exams e
  WHERE e.published = true;
$$;
