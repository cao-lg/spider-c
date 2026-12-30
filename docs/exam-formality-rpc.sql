/*
 * 考试系统正式化 · 阶段 1 场次制度 RPC（2026-12）
 * 全部 CREATE OR REPLACE，幂等；应用 wbapp_pIWtA1s824YYLh2DRPG7Ck。
 * 每条语句单独执行，mode=migrate。
 *
 * 次数模型:
 * - attempts      : 已考次数,首次开考 insert 时=1,教师 reset 时 +1
 * - granted_extra : 教师授权加考次数,默认 0
 * - 允许开考条件  : attempts <= max_attempts + granted_extra
 * - 教师 reset 时若 attempts+1 超过上限,自动 granted_extra+1 并记 attempt_granted_by,
 *   使"允许重做"始终有效且留有授权痕迹。
 */

-- ① exam_start:次数校验 + 制度字段回传 + 续答回填 + paper_mode 分卷 -----------
CREATE OR REPLACE FUNCTION exam_start(p_exam_id bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text; v_exam exams%ROWTYPE; v_profile student_profiles%ROWTYPE;
  v_sess exam_sessions%ROWTYPE; v_ends timestamptz;
  v_variants jsonb; v_vcount int := 0; v_idx int := 0; v_paper jsonb; v_label text := 'A'; v_seed bigint;
  v_cap int;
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

  v_cap := GREATEST(1, COALESCE(v_exam.max_attempts, 1)) + COALESCE(
    (SELECT granted_extra FROM exam_sessions WHERE exam_id=p_exam_id AND owner_id=v_uid), 0);

  SELECT * INTO v_sess FROM exam_sessions WHERE exam_id = p_exam_id AND owner_id = v_uid;
  IF FOUND AND v_sess.status IN ('force_submitted','submitted') THEN
    RAISE EXCEPTION '本场考试已结束';
  ELSIF FOUND AND v_sess.status = 'in_progress' THEN
    NULL;  -- 刷新页面重进:沿用原计时与原作答
  ELSIF FOUND AND v_sess.status = 'reset' THEN
    IF v_sess.attempts > v_cap THEN
      RAISE EXCEPTION '本场考试最多可作答 % 次,你的次数已用完,请联系教师授权补考', v_cap;
    END IF;
    UPDATE exam_sessions SET status='in_progress', answers='{}'::jsonb, answer_count=0,
      focus_loss=0, tab_switches=0, auto_submitted=false, started_at=now(), last_seen_at=now(),
      extended_sec=0, broadcast_msg=NULL, broadcast_at=NULL, submitted_at=NULL
     WHERE exam_id=p_exam_id AND owner_id=v_uid;
  ELSE
    IF 1 > v_cap THEN
      RAISE EXCEPTION '本场考试最多可作答 % 次,当前不可开考', v_cap;
    END IF;
    INSERT INTO exam_sessions (exam_id, owner_id, class_id, student_no, real_name, status)
    VALUES (p_exam_id, v_uid, v_profile.class_id, v_profile.student_no, v_profile.real_name, 'in_progress');
  END IF;

  SELECT * INTO v_sess FROM exam_sessions WHERE exam_id = p_exam_id AND owner_id = v_uid;
  -- 试卷分卷:paper_mode='single' 时强制单卷,否则沿用 ABC variants
  IF COALESCE(v_exam.paper_mode,'ABC') = 'single' OR v_exam.variants IS NULL
     OR jsonb_typeof(v_exam.variants) <> 'array' OR jsonb_array_length(v_exam.variants) = 0 THEN
    v_vcount := 1; v_idx := 0; v_paper := v_exam.paper; v_label := 'A';
  ELSE
    v_variants := v_exam.variants;
    v_vcount := jsonb_array_length(v_variants);
    v_seed := abs(hashtextextended(p_exam_id::text || ':' || v_uid, 0));
    v_idx := (v_seed % v_vcount)::int;
    v_paper := v_variants -> v_idx -> 'paper';
    v_label := chr(65 + v_idx);
  END IF;
  -- 分卷信息回写会话,供监考/成绩册显示
  UPDATE exam_sessions SET variant=v_label, variant_index=v_idx
   WHERE exam_id=p_exam_id AND owner_id=v_uid;

  v_ends := LEAST(
    COALESCE(v_exam.closes_at, 'infinity'::timestamptz),
    v_sess.started_at + make_interval(mins => GREATEST(1,v_exam.duration_min)) + make_interval(secs => v_sess.extended_sec)
  );
  RETURN jsonb_build_object(
    'status','in_progress','endsAt',v_ends,'serverNow',now(),
    'attempts',v_sess.attempts,'maxAttempts',v_exam.max_attempts,'grantedExtra',v_sess.granted_extra,
    'broadcastMsg',v_sess.broadcast_msg,'broadcastAt',v_sess.broadcast_at,
    'paper', COALESCE(v_paper,'[]'::jsonb), 'answers', COALESCE(v_sess.answers,'{}'::jsonb),
    'variant', v_label, 'variantIndex', v_idx, 'variantCount', v_vcount,
    'focusLoss', v_sess.focus_loss, 'maxFocusLoss', v_exam.max_focus_loss,
    'passPct', v_exam.pass_pct, 'examKind', v_exam.exam_kind, 'revealMode', v_exam.reveal_mode,
    'paperMode', COALESCE(v_exam.paper_mode,'ABC'), 'sections', COALESCE(v_exam.sections,'{}'::jsonb),
    -- 本次作答会话的开始时间:客户端据此校验本地草稿是否属于同一场作答(重置/重考后失效)
    'startedAt', v_sess.started_at);
END $$;

-- ② exam_reset_attempt:允许重做(次数不够时自动授权加考) ----------------------
CREATE OR REPLACE FUNCTION exam_reset_attempt(p_exam_id bigint, p_owner_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_uid text; v_sess exam_sessions%ROWTYPE; v_exam exams%ROWTYPE; v_cap int; v_extra int := 0;
BEGIN
  v_uid := auth.uid();
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id=v_uid) THEN
    RAISE EXCEPTION '无权执行重做重置';
  END IF;
  SELECT * INTO v_exam FROM exams WHERE id=p_exam_id;
  SELECT * INTO v_sess FROM exam_sessions WHERE exam_id=p_exam_id AND owner_id=p_owner_id;
  IF NOT FOUND THEN RAISE EXCEPTION '该学生没有考试会话'; END IF;
  v_cap := GREATEST(1, COALESCE(v_exam.max_attempts,1)) + COALESCE(v_sess.granted_extra,0);
  IF v_sess.attempts + 1 > v_cap THEN
    v_extra := 1;  -- 超出上限:本次重做视为教师授权补考
  END IF;
  DELETE FROM exam_submissions WHERE exam_id=p_exam_id AND owner_id=p_owner_id;
  UPDATE exam_sessions
     SET status='reset', answers='{}'::jsonb, answer_count=0, focus_loss=0, tab_switches=0,
         auto_submitted=false, attempts=attempts+1, granted_extra=granted_extra+v_extra,
         attempt_granted_by=CASE WHEN v_extra>0 THEN v_uid ELSE attempt_granted_by END,
         extended_sec=0, broadcast_msg='教师已允许你重新作答,请返回列表重新开始',
         broadcast_at=now(), submitted_at=NULL, last_seen_at=now()
   WHERE exam_id=p_exam_id AND owner_id=p_owner_id;
  INSERT INTO exam_proctor_events(exam_id, owner_id, kind, detail, actor)
    VALUES (p_exam_id, p_owner_id, 'reset',
            jsonb_build_object('attempts', v_sess.attempts+1, 'grantedExtra', v_extra), v_uid);
  RETURN jsonb_build_object('ok', true, 'grantedExtra', v_extra);
END $$;

-- ③ exam_grant_attempt:教师授权增加补考次数(不清空当前答卷) ------------------
CREATE OR REPLACE FUNCTION exam_grant_attempt(p_exam_id bigint, p_owner_id text, p_count integer DEFAULT 1)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_uid text; v_n int; v_add int;
BEGIN
  v_uid := auth.uid();
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id=v_uid) THEN
    RAISE EXCEPTION '无权授权补考';
  END IF;
  v_add := GREATEST(1, LEAST(10, COALESCE(p_count,1)));
  UPDATE exam_sessions
     SET granted_extra=granted_extra+v_add, attempt_granted_by=v_uid
   WHERE exam_id=p_exam_id AND owner_id=p_owner_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n = 0 THEN RAISE EXCEPTION '该学生没有考试会话'; END IF;
  INSERT INTO exam_proctor_events(exam_id, owner_id, kind, detail, actor)
    VALUES (p_exam_id, p_owner_id, 'grant', jsonb_build_object('count', v_add), v_uid);
  RETURN jsonb_build_object('ok', true, 'added', v_add);
END $$;

-- ④ submit_exam:及格判定 + 卷别/授权留痕(判分口径不变) -----------------------
CREATE OR REPLACE FUNCTION submit_exam(p_exam_id bigint, p_answers jsonb, p_duration_sec integer, p_focus_loss integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text;
  v_exam exams%ROWTYPE;
  v_key exam_keys%ROWTYPE;
  v_profile student_profiles%ROWTYPE;
  v_sess exam_sessions%ROWTYPE;
  v_qid text;
  v_rule jsonb;
  v_mode text;
  v_correct jsonb;
  v_given jsonb;
  v_points numeric;
  v_score numeric := 0;
  v_submission_id bigint;
  v_player text;
  v_a text;
  v_keyword text;
  v_m text[];
  v_k numeric;
  v_n numeric;
  v_expected numeric;
  v_pass boolean;
  v_passline numeric;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN RAISE EXCEPTION '请先登录后再交卷'; END IF;
  IF p_answers IS NULL OR jsonb_typeof(p_answers) <> 'object' THEN RAISE EXCEPTION '作答格式不正确'; END IF;
  SELECT * INTO v_exam FROM exams WHERE id = p_exam_id AND published = true;
  IF NOT FOUND THEN RAISE EXCEPTION '考试不存在或尚未发布'; END IF;
  IF v_exam.opens_at IS NOT NULL AND now() < v_exam.opens_at THEN RAISE EXCEPTION '考试尚未开始'; END IF;
  IF v_exam.closes_at IS NOT NULL AND now() > v_exam.closes_at THEN RAISE EXCEPTION '考试已结束'; END IF;
  SELECT * INTO v_profile FROM student_profiles WHERE owner_id = v_uid;
  IF NOT FOUND THEN RAISE EXCEPTION '请先在「我的档案」填写班级、学号和姓名'; END IF;
  IF v_exam.class_id IS NOT NULL AND v_exam.class_id <> v_profile.class_id THEN RAISE EXCEPTION '本场考试不适用于你的班级'; END IF;
  IF EXISTS (SELECT 1 FROM exam_submissions WHERE exam_id = p_exam_id AND owner_id = v_uid) THEN RAISE EXCEPTION '本场考试已提交过,不能重复交卷'; END IF;
  SELECT * INTO v_key FROM exam_keys WHERE exam_id = p_exam_id;
  IF NOT FOUND THEN RAISE EXCEPTION '本场考试尚未配置答案'; END IF;
  SELECT * INTO v_sess FROM exam_sessions WHERE exam_id = p_exam_id AND owner_id = v_uid;

  FOR v_qid, v_rule IN SELECT key, value FROM jsonb_each(v_key.objective) LOOP
    v_points := COALESCE(NULLIF(v_rule->>'points','')::numeric, 0);
    v_mode := COALESCE(v_rule->>'mode', 'set');
    v_correct := v_rule->'answer';
    v_given := p_answers->v_qid;
    IF v_correct IS NULL OR v_given IS NULL OR jsonb_typeof(v_given) <> 'array' THEN
      CONTINUE;
    END IF;
    IF v_mode = 'any' THEN
      v_player := trim(lower(COALESCE(NULLIF(v_given->>0, ''), '')));
      IF v_player <> '' THEN
        FOR v_a IN SELECT trim(lower(e.value #>> '{}')) FROM jsonb_array_elements(v_correct) e LOOP
          IF v_player = v_a THEN
            v_score := v_score + v_points;
            EXIT;
          END IF;
        END LOOP;
      END IF;
    ELSIF v_mode = 'keyword' THEN
      v_player := lower(COALESCE(NULLIF(v_given->>0, ''), ''));
      IF v_player <> '' THEN
        FOR v_keyword IN SELECT lower(e.value #>> '{}') FROM jsonb_array_elements(v_correct) e LOOP
          IF position(v_keyword in v_player) > 0 THEN
            v_score := v_score + v_points;
            EXIT;
          END IF;
        END LOOP;
      END IF;
    ELSIF v_mode = 'ratio' THEN
      v_player := COALESCE(NULLIF(v_given->>0, ''), '');
      v_m := regexp_match(v_player, '(PASS:)?([0-9]+)\s*/\s*([0-9]+)', 'i');
      IF v_m IS NOT NULL THEN
        v_k := COALESCE(v_m[2]::numeric, 0);
        v_n := COALESCE(v_m[3]::numeric, 0);
        v_expected := GREATEST(1, COALESCE(NULLIF(v_correct->>0, '')::numeric, v_n));
        IF v_n > 0 THEN
          v_score := v_score + round(v_points * LEAST(1::numeric, v_k / GREATEST(v_n, v_expected)), 2);
        END IF;
      END IF;
    ELSE
      IF jsonb_typeof(v_correct) = 'array'
         AND v_correct @> v_given AND v_given @> v_correct THEN
        v_score := v_score + v_points;
      END IF;
    END IF;
  END LOOP;

  v_passline := round(COALESCE(v_key.total_score,0) * COALESCE(v_exam.pass_pct,60) / 100.0, 2);
  v_pass := v_score >= v_passline;
  INSERT INTO exam_submissions (exam_id, owner_id, class_id, student_no, answers, score, objective_score, code_score,
    started_at, submitted_at, duration_sec, focus_loss_count, graded, pass, variant, auto_submitted, retake_authorized_by)
  VALUES (p_exam_id, v_uid, v_profile.class_id, v_profile.student_no, p_answers, v_score, v_score, 0,
    COALESCE(v_sess.started_at, now() - make_interval(secs => COALESCE(p_duration_sec,0))), now(),
    COALESCE(p_duration_sec,0), COALESCE(p_focus_loss,0), true, v_pass, v_sess.variant, false, v_sess.attempt_granted_by)
  RETURNING id INTO v_submission_id;
  UPDATE exam_sessions SET status='submitted', submitted_at=now(), broadcast_msg=NULL
   WHERE exam_id=p_exam_id AND owner_id=v_uid;
  RETURN jsonb_build_object('submissionId', v_submission_id, 'score', v_score,
    'totalScore', v_key.total_score, 'pass', v_pass, 'passLine', v_passline, 'passPct', v_exam.pass_pct);
END $$;

REVOKE EXECUTE ON FUNCTION exam_grant_attempt(bigint, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION exam_grant_attempt(bigint, text, integer) TO anon, authenticated, service_role;
