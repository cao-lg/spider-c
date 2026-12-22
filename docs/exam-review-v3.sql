/*
 * 考试系统 · 逐题回看 v3（2026-12-22）
 *
 * 背景:
 *  - 旧版 exam_feedback 只返回 {id, correct, points, earned},且客户端回看依赖答题时的
 *    displayPaper(刷新后为空)、并把 exam.paper(仅 A 卷)当作考生卷面,导致逐题回看空白/串卷;
 *  - 学生交卷后看不到正确答案与解析。
 *
 * 本次升级:
 *  1) 服务端按 exam_submissions.variant 找到考生实际拿到的平行卷,返回脱敏后的 paper
 *     (去掉 accept/keywords/explanation/answer/check/codeChecks) 与考生 answers;
 *  2) 只遍历考生本人卷面的题目生成 items;
 *  3) reveal_mode 语义扩展:
 *     - after_submit    : 交卷后公布对错与得分(不含答案/解析) —— 旧行为
 *     - after_explain   : 交卷后公布对错 + 正确答案 + 解析(新增)
 *     - scheduled       : 到 reveal_at 后公布对错 + 正确答案 + 解析;未到点只给总分
 *     - never           : 永不公布逐题信息,只给总分
 *  4) 允许公布答案/解析时,item 里附带 answer(判分参考答案)、mode、explanation
 *     (优先 exam_keys 快照里的 explanation,没有则前端用公开题库解析兜底)。
 *
 * 安全:仍为 SECURITY DEFINER + auth.uid() 校验,只能查自己的作答记录;
 *       未允许公布时 items 为空且 answer/explanation 不返回。
 * 单语句执行,mode=migrate。
 */
CREATE OR REPLACE FUNCTION exam_feedback(p_exam_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid         text;
  v_key         exam_keys%ROWTYPE;
  v_exam        exams%ROWTYPE;
  v_sub         exam_submissions%ROWTYPE;
  v_q           jsonb;
  v_qid         text;
  v_rule        jsonb;
  v_mode        text;
  v_correct     jsonb;
  v_given       jsonb;
  v_points      numeric;
  v_earned      numeric;
  v_player      text;
  v_a           text;
  v_keyword     text;
  v_m           text[];
  v_k           numeric;
  v_n           numeric;
  v_expected    numeric;
  v_items       jsonb := '[]'::jsonb;
  v_paper       jsonb := '[]'::jsonb;
  v_raw_paper   jsonb;
  v_reveal      text := 'after_submit';
  v_message     text := '';
  v_show        boolean := true;
  v_show_answer boolean := false;
  v_expl        text;
  v_variants    jsonb;
  v_vcount      int := 0;
  v_vi          int := 0;
  v_i           int;
  v_item        jsonb;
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
  IF NOT FOUND THEN
    RAISE EXCEPTION '考试不存在';
  END IF;

  SELECT * INTO v_key FROM exam_keys WHERE exam_id = p_exam_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION '本场考试尚未配置答案';
  END IF;

  v_reveal := COALESCE(v_exam.reveal_mode, 'after_submit');
  IF v_reveal = 'never' THEN
    v_show := false;
    v_show_answer := false;
    v_message := '本场考试解析暂不公布,请留意教师通知。';
  ELSIF v_reveal = 'scheduled' THEN
    IF v_exam.reveal_at IS NULL OR now() < v_exam.reveal_at THEN
      v_show := false;
      v_show_answer := false;
      IF v_exam.reveal_at IS NOT NULL THEN
        v_message := '解析将于 ' || to_char(v_exam.reveal_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI') || ' 公布,当前仅显示总分。';
      ELSE
        v_message := '解析暂未安排公布时间,当前仅显示总分。';
      END IF;
    ELSE
      v_show := true;
      v_show_answer := true;
    END IF;
  ELSIF v_reveal = 'after_explain' THEN
    v_show := true;
    v_show_answer := true;
  ELSE
    -- after_submit(及未知值):交卷后只公布对错与得分
    v_show := true;
    v_show_answer := false;
    v_message := '本场仅公布对错与得分,不展示正确答案与解析。';
  END IF;

  -- 考生实际作答的那一套卷:按 submission.variant 匹配 variants.label;单卷回退 exams.paper
  v_raw_paper := COALESCE(v_exam.paper, '[]'::jsonb);
  v_variants := v_exam.variants;
  IF jsonb_typeof(v_variants) = 'array' AND jsonb_array_length(v_variants) > 0 THEN
    v_vcount := jsonb_array_length(v_variants);
    v_vi := 0;
    IF v_sub.variant IS NOT NULL AND v_sub.variant <> '' THEN
      FOR v_i IN 0 .. v_vcount - 1 LOOP
        IF COALESCE(v_variants -> v_i ->> 'label', '') = v_sub.variant THEN
          v_vi := v_i;
          EXIT;
        END IF;
      END LOOP;
    END IF;
    v_raw_paper := COALESCE(v_variants -> v_vi -> 'paper', v_raw_paper);
  END IF;

  -- 回看只下发脱敏题面:去掉答案/判分脚本相关字段
  SELECT COALESCE(jsonb_agg(t.q - 'accept' - 'keywords' - 'explanation' - 'answer' - 'check' - 'codeChecks' ORDER BY t.ord), '[]'::jsonb)
    INTO v_paper
    FROM jsonb_array_elements(v_raw_paper) WITH ORDINALITY AS t(q, ord);

  -- 逐题:只遍历学生本人卷面的题;受控模式直接跳过,不返回任何逐题信息
  IF v_show THEN
    FOR v_q IN SELECT value FROM jsonb_array_elements(v_raw_paper) LOOP
      v_qid := v_q ->> 'id';
      v_rule := v_key.objective -> v_qid;
      CONTINUE WHEN v_rule IS NULL;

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

      v_item := jsonb_build_object(
        'id', v_qid,
        'correct', v_earned >= v_points AND v_points > 0,
        'points', v_points,
        'earned', v_earned
      );
      IF v_show_answer THEN
        v_expl := COALESCE(v_rule->>'explanation', '');
        v_item := v_item || jsonb_build_object(
          'answer', COALESCE(v_correct, '[]'::jsonb),
          'mode', v_mode,
          'explanation', v_expl
        );
      END IF;
      v_items := v_items || v_item;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'score', v_sub.score,
    'totalScore', v_key.total_score,
    'pass', v_sub.pass,
    'revealMode', v_reveal,
    'message', v_message,
    'revealed', v_show,
    'showAnswer', v_show_answer,
    'variant', v_sub.variant,
    'paper', v_paper,
    'answers', COALESCE(v_sub.answers, '{}'::jsonb),
    'items', v_items
  );
END $$;

REVOKE EXECUTE ON FUNCTION exam_feedback(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION exam_feedback(bigint) TO anon, authenticated, service_role;
