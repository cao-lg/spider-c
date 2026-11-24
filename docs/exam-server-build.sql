/*
 * 服务端组卷 —— 题库入表后，教师端只发几十字节参数，
 * 由数据库直接抽题、生成 A/B/C 卷、写回 exams / exam_keys。
 *
 * 彻底绕开云端 WAF 请求体体积阈值：题目正文不再经过 HTTP 请求体。
 * 同时保证：
 *   - 跨套尽量不重复（与旧 buildVariants 规则一致）
 *   - 判分规则从 exam_bank.objective_base 复制，仅按题型写 points
 *   - A/B/C 全部写入 variants，保证 exam_start 按下标分卷正确
 *   - exams.paper 同步为 A 卷，兼容列表题数与成绩导出
 *
 * 依赖：exam_bank 表已由 scripts/export-question-bank.ts 导出并导入。
 * 单独执行，mode=migrate。应用 wbapp_pIWtA1s824YYLh2DRPG7Ck。
 */

CREATE OR REPLACE FUNCTION exam_build_variants(
  p_exam_id bigint,
  p_unit_id text,
  p_plan jsonb,
  p_points jsonb,
  p_variant_count integer
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text;
  v_exam exams%ROWTYPE;
  v_types text[] := ARRAY['choice', 'truefalse', 'multi', 'fill', 'short', 'code'];
  v_type text;
  v_count int;
  v_points int;
  v_idx int;
  v_qid text;
  v_item jsonb;
  v_rule jsonb;
  v_paper jsonb;
  v_objective jsonb;
  v_ids jsonb;
  v_variants jsonb := '[]'::jsonb;
  v_all_objective jsonb := '{}'::jsonb;
  v_first_paper jsonb := '[]'::jsonb;
  v_used text[] := ARRAY[]::text[];
  v_selected text[];
  v_rows text[];
  v_total numeric := 0;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION '请先登录后再操作';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id = v_uid) THEN
    RAISE EXCEPTION '仅教师可创建试卷';
  END IF;

  SELECT * INTO v_exam FROM exams WHERE id = p_exam_id;
  IF NOT FOUND THEN RAISE EXCEPTION '考试不存在'; END IF;
  IF v_exam.published THEN RAISE EXCEPTION '考试已发布,不能重新组卷'; END IF;

  p_variant_count := GREATEST(1, LEAST(5, COALESCE(p_variant_count, 1)));

  FOR v_idx IN 0..p_variant_count - 1 LOOP
    v_paper := '[]'::jsonb;
    v_objective := '{}'::jsonb;
    v_ids := '[]'::jsonb;
    v_selected := ARRAY[]::text[];

    FOREACH v_type IN ARRAY v_types LOOP
      v_count := COALESCE((p_plan ->> v_type)::int, 0);
      IF v_count IS NULL OR v_count <= 0 THEN CONTINUE; END IF;
      v_points := COALESCE((p_points ->> v_type)::int, 10);

      -- 优先从其他套卷未用过的题里抽，保证跨套不重复
      SELECT COALESCE(array_agg(id ORDER BY ord), ARRAY[]::text[]) INTO v_rows
      FROM (
        SELECT id, md5(id || ':' || p_exam_id::text || ':' || v_idx::text || ':' || v_type) AS ord
        FROM exam_bank
        WHERE type = v_type
          AND (p_unit_id IS NULL OR p_unit_id = '' OR unit_id = p_unit_id)
          AND NOT (id = ANY(v_used))
          AND NOT (id = ANY(v_selected))
        ORDER BY ord
        LIMIT v_count
      ) AS picks;

      -- 池不足时放宽跨套去重，但本套内仍不重复
      IF COALESCE(array_length(v_rows, 1), 0) < v_count THEN
        SELECT COALESCE(array_agg(id ORDER BY ord), ARRAY[]::text[]) INTO v_rows
        FROM (
          SELECT id, md5(id || ':' || p_exam_id::text || ':' || v_idx::text || ':' || v_type) AS ord
          FROM exam_bank
          WHERE type = v_type
            AND (p_unit_id IS NULL OR p_unit_id = '' OR unit_id = p_unit_id)
            AND NOT (id = ANY(v_selected))
          ORDER BY ord
          LIMIT v_count
        ) AS picks;
      END IF;

      FOREACH v_qid IN ARRAY v_rows LOOP
        SELECT jsonb_set(paper_base, '{points}', to_jsonb(v_points)),
               jsonb_set(objective_base, '{points}', to_jsonb(v_points))
          INTO v_item, v_rule
          FROM exam_bank WHERE id = v_qid;

        v_paper := v_paper || jsonb_build_array(v_item);
        v_objective := v_objective || jsonb_build_object(v_qid, v_rule);
        v_ids := v_ids || jsonb_build_array(v_qid);
        v_selected := v_selected || v_qid;
      END LOOP;
    END LOOP;

    v_used := v_used || v_selected;
    v_variants := v_variants || jsonb_build_object(
      'label', chr(65 + v_idx),
      'paper', v_paper,
      'questionIds', v_ids
    );
    v_all_objective := v_all_objective || v_objective;
    IF v_idx = 0 THEN v_first_paper := v_paper; END IF;
  END LOOP;

  IF jsonb_array_length(v_first_paper) = 0 THEN
    RAISE EXCEPTION '该范围没有可用题目,请换一个抽题范围';
  END IF;

  SELECT COALESCE(sum((q ->> 'points')::numeric), 0)
    INTO v_total FROM jsonb_array_elements(v_first_paper) AS q;

  UPDATE exams SET paper = v_first_paper, variants = v_variants WHERE id = p_exam_id;

  INSERT INTO exam_keys (exam_id, objective, code_tests, total_score, updated_at)
  VALUES (p_exam_id, v_all_objective, '[]'::jsonb, v_total, now())
  ON CONFLICT (exam_id) DO UPDATE
    SET objective = EXCLUDED.objective,
        total_score = EXCLUDED.total_score,
        updated_at = now();

  RETURN jsonb_build_object(
    'examId', p_exam_id,
    'variantCount', jsonb_array_length(v_variants),
    'paperCount', jsonb_array_length(v_first_paper),
    'objectiveCount', (SELECT count(*) FROM jsonb_object_keys(v_all_objective)),
    'totalScore', v_total
  );
END $$;
