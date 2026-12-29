/*
 * 考试资源点二次优化(2026-12-30 晚) —— 每条单独执行,mode=migrate,幂等
 *
 * 1) exam_heartbeat:正常心跳只读 5 个小列(不再 SELECT * 整行含 answers),
 *    answers 用 SET answers=COALESCE(p_answers, exam_sessions.answers) 在库内沿用;
 *    只有触发自动交卷时才去读答案/会话附加字段/档案。
 * 2) exam_list():新增考试列表 RPC,只返回列表字段 + 派生 questionCount/totalScore/variantCount,
 *    不再下发 paper(约 9KB/场)与 variants(约 27KB/场)。
 * 配套客户端改动:列表改调 exam_list;判题结果缓存;页面隐藏暂停心跳。
 */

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
