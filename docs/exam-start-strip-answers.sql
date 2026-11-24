/*
 * 考试下发时剔除填空题可接受答案、简答题关键词。
 * 背景:paper 快照里为教师预览保留了 accept / keywords / explanation / answer,
 * 旧版 exam_start 把整份 paper 原样返回给学生,学生打开网络面板即可看到答案。
 * 编程题的 check / codeChecks 必须下发,否则浏览器端 Pyodide 无法判分;
 * 这部分属于「客户端判分必然暴露规则」的固有限制,见下方说明。
 * 单语句迁移,mode=migrate。
 */
CREATE OR REPLACE FUNCTION exam_start(p_exam_id bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text; v_exam exams%ROWTYPE; v_profile student_profiles%ROWTYPE;
  v_sess exam_sessions%ROWTYPE; v_ends timestamptz;
  v_variants jsonb; v_vcount int := 0; v_idx int := 0; v_paper jsonb; v_public jsonb;
  v_label text := 'A'; v_seed bigint;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION '请先登录后再开始考试';
  END IF;
  SELECT * INTO v_exam FROM exams WHERE id = p_exam_id AND published = true;
  IF NOT FOUND THEN RAISE EXCEPTION '考试不存在或尚未发布'; END IF;
  SELECT * INTO v_profile FROM student_profiles WHERE owner_id = v_uid;
  IF NOT FOUND THEN RAISE EXCEPTION '请先在「我的档案」填写班级、学号和姓名'; END IF;
  IF v_exam.class_id IS NOT NULL AND v_exam.class_id <> v_profile.class_id THEN
    RAISE EXCEPTION '本场考试不适用于你的班级';
  END IF;
  IF v_exam.opens_at IS NOT NULL AND now() < v_exam.opens_at THEN RAISE EXCEPTION '考试尚未开始'; END IF;
  IF v_exam.closes_at IS NOT NULL AND now() > v_exam.closes_at THEN RAISE EXCEPTION '考试已结束'; END IF;
  IF EXISTS (SELECT 1 FROM exam_submissions WHERE exam_id = p_exam_id AND owner_id = v_uid) THEN
    RAISE EXCEPTION '你已交卷,不能再次作答';
  END IF;

  -- ABC 平行卷:examId+uid 稳定哈希;老卷回退 main paper
  v_variants := v_exam.variants;
  IF v_variants IS NOT NULL AND jsonb_typeof(v_variants) = 'array' AND jsonb_array_length(v_variants) > 0 THEN
    v_vcount := jsonb_array_length(v_variants);
    v_seed := abs(hashtextextended(p_exam_id::text || ':' || v_uid, 0));
    v_idx := (v_seed % v_vcount)::int;
    v_paper := v_variants -> v_idx -> 'paper';
    v_label := chr(65 + v_idx);
  ELSE
    v_vcount := 1; v_idx := 0; v_paper := v_exam.paper; v_label := 'A';
  END IF;

  -- 只删除答案字段;check/codeChecks 保留,否则浏览器判分无法运行
  SELECT COALESCE(jsonb_agg(t.q - 'accept' - 'keywords' - 'explanation' - 'answer' ORDER BY t.ord), '[]'::jsonb)
    INTO v_public
    FROM jsonb_array_elements(COALESCE(v_paper, '[]'::jsonb)) WITH ORDINALITY AS t(q, ord);

  SELECT * INTO v_sess FROM exam_sessions WHERE exam_id = p_exam_id AND owner_id = v_uid;
  IF FOUND AND v_sess.status IN ('force_submitted','submitted') THEN
    RAISE EXCEPTION '本场考试已结束';
  ELSIF FOUND AND v_sess.status = 'in_progress' THEN
    NULL;
  ELSIF FOUND AND v_sess.status = 'reset' THEN
    UPDATE exam_sessions SET status='in_progress', answers='{}'::jsonb, answer_count=0,
      focus_loss=0, started_at=now(), last_seen_at=now(), extended_sec=0,
      broadcast_msg=NULL, broadcast_at=NULL, submitted_at=NULL
     WHERE exam_id=p_exam_id AND owner_id=v_uid;
  ELSE
    INSERT INTO exam_sessions (exam_id, owner_id, class_id, student_no, real_name, status)
    VALUES (p_exam_id, v_uid, v_profile.class_id, v_profile.student_no, v_profile.real_name, 'in_progress');
  END IF;

  SELECT * INTO v_sess FROM exam_sessions WHERE exam_id = p_exam_id AND owner_id = v_uid;
  v_ends := LEAST(
    COALESCE(v_exam.closes_at, 'infinity'::timestamptz),
    v_sess.started_at + make_interval(mins => GREATEST(1,v_exam.duration_min)) + make_interval(secs => v_sess.extended_sec)
  );
  RETURN jsonb_build_object('status','in_progress','endsAt',v_ends,'serverNow',now(),
    'attempts',v_sess.attempts,'broadcastMsg',v_sess.broadcast_msg,'broadcastAt',v_sess.broadcast_at,
    'paper', v_public, 'variant', v_label, 'variantIndex', v_idx, 'variantCount', v_vcount,
    'focusLoss', v_sess.focus_loss, 'maxFocusLoss', v_exam.max_focus_loss);
END $$;
