/*
 * 考试系统正式化 · 阶段 2 答案解析发布时机（2026-12）
 * 升级 exam_feedback：按 exams.reveal_mode / reveal_at 控制公布范围。
 * - after_submit：维持现状（对错 + 得分）
 * - scheduled   ：未到 reveal_at 只返回总分与提示，不返回逐题对错
 * - never       ：永不返回对错，只给总分与"解析暂不公布"
 * 安全：受控模式下 v_items 保持空数组，且 replies 里不含 correct 字段。
 * 单条执行，mode=migrate。
 */
CREATE OR REPLACE FUNCTION exam_feedback(p_exam_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid      text;
  v_key      exam_keys%ROWTYPE;
  v_exam     exams%ROWTYPE;
  v_sub      exam_submissions%ROWTYPE;
  v_qid      text;
  v_rule     jsonb;
  v_mode     text;
  v_correct  jsonb;
  v_given    jsonb;
  v_points   numeric;
  v_earned   numeric;
  v_player   text;
  v_a        text;
  v_keyword  text;
  v_m        text[];
  v_k        numeric;
  v_n        numeric;
  v_expected numeric;
  v_items    jsonb := '[]'::jsonb;
  v_reveal   text := 'after_submit';
  v_message  text;
  v_show     boolean := true;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION '请先登录后再查看成绩';
  END IF;

  SELECT * INTO v_sub
    FROM exam_submissions
   WHERE exam_id = p_exam_id AND owner_id = v_uid AND submitted_at IS NOT NULL
   ORDER BY id DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION '你还没有该场考试的作答记录';
  END IF;

  SELECT * INTO v_exam FROM exams WHERE id = p_exam_id;
  v_reveal := COALESCE(v_exam.reveal_mode, 'after_submit');
  IF v_reveal = 'never' THEN
    v_show := false;
    v_message := '本场考试解析暂不公布,请留意教师通知。';
  ELSIF v_reveal = 'scheduled' THEN
    IF v_exam.reveal_at IS NULL OR now() < v_exam.reveal_at THEN
      v_show := false;
      IF v_exam.reveal_at IS NOT NULL THEN
        v_message := '解析将于 ' || to_char(v_exam.reveal_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI') || ' 公布,当前仅显示总分。';
      ELSE
        v_message := '解析暂未安排公布时间,当前仅显示总分。';
      END IF;
    END IF;
  END IF;

  SELECT * INTO v_key FROM exam_keys WHERE exam_id = p_exam_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION '本场考试尚未配置答案';
  END IF;

  -- 仅在允许公布时计算逐题对错；受控模式跳过，v_items 保持空数组
  IF v_show THEN
    FOR v_qid, v_rule IN SELECT key, value FROM jsonb_each(v_key.objective) LOOP
      v_points  := COALESCE(NULLIF(v_rule->>'points','')::numeric, 0);
      v_mode    := COALESCE(v_rule->>'mode', 'set');
      v_correct := v_rule->'answer';
      v_given   := v_sub.answers -> v_qid;
      v_earned  := 0;

      IF v_correct IS NOT NULL AND v_given IS NOT NULL AND jsonb_typeof(v_given) = 'array' THEN
        IF v_mode = 'any' THEN
          v_player := trim(lower(COALESCE(NULLIF(v_given->>0, ''), '')));
          IF v_player <> '' THEN
            FOR v_a IN SELECT trim(lower(e.value #>> '{}')) FROM jsonb_array_elements(v_correct) e LOOP
              IF v_player = v_a THEN v_earned := v_points; EXIT; END IF;
            END LOOP;
          END IF;
        ELSIF v_mode = 'keyword' THEN
          v_player := lower(COALESCE(NULLIF(v_given->>0, ''), ''));
          IF v_player <> '' THEN
            FOR v_keyword IN SELECT lower(e.value #>> '{}') FROM jsonb_array_elements(v_correct) e LOOP
              IF position(v_keyword in v_player) > 0 THEN v_earned := v_points; EXIT; END IF;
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
              v_earned := round(v_points * LEAST(1::numeric, v_k / GREATEST(v_n, v_expected)), 2);
            END IF;
          END IF;
        ELSE
          IF jsonb_typeof(v_correct) = 'array'
             AND v_correct @> v_given AND v_given @> v_correct THEN
            v_earned := v_points;
          END IF;
        END IF;
      END IF;

      v_items := v_items || jsonb_build_object(
        'id', v_qid,
        'correct', v_earned >= v_points AND v_points > 0,
        'points', v_points,
        'earned', v_earned
      );
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'score', v_sub.score,
    'totalScore', v_key.total_score,
    'pass', v_sub.pass,
    'revealMode', v_reveal,
    'message', v_message,
    'items', v_items
  );
END $$;

REVOKE EXECUTE ON FUNCTION exam_feedback(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION exam_feedback(bigint) TO anon, authenticated, service_role;
