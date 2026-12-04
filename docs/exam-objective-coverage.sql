/*
 * 组卷升级:按教学目标轮转抽题(2026-12)
 *
 * 问题:旧版按「题型配额 + md5 随机」抽题,数学上等价于从题库里均匀抽样,
 * 因此一套卷很可能反复考同几个知识点的题,而某些目标一次都考不到 ——
 * 终结性评价与教学目标之间没有任何机器保证。
 *
 * 做法:在同一题型内,先用窗口函数按 objective_id 分组排序(row_number),
 * 抽题顺序改为「先每个目标各取 1 题(rn_obj=1),再取第 2 轮」。
 * 效果:
 *   - 题量不变、题型配额不变、跨套去重不变;
 *   - 同一题型内目标覆盖最大化:20 道单选会尽量来自 20 个不同目标;
 *   - 目标太少时自动进入第 2 轮,不会抽不满。
 *
 * 另:返回值新增 objectivesCovered(A 卷覆盖的目标数),教师端可据此判断
 * 「这套卷到底考了哪些目标」,而不必人工数题。
 *
 * 单独执行,mode=migrate。
 */
CREATE OR REPLACE FUNCTION exam_build_variants(
  p_exam_id bigint,
  p_unit_id text,
  p_plan jsonb,
  p_points jsonb,
  p_variant_count integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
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
  v_first_ids jsonb := '[]'::jsonb;
  v_used text[] := ARRAY[]::text[];
  v_selected text[];
  v_rows text[];
  v_total numeric := 0;
  v_covered int := 0;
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

      -- 目标轮转:rn_obj 表示"该目标下的第几题",先取各目标第 1 题,再取第 2 题
      SELECT COALESCE(array_agg(id ORDER BY rn_obj, ord), ARRAY[]::text[]) INTO v_rows
      FROM (
        SELECT id, rn_obj, ord
        FROM (
          SELECT id,
                 row_number() OVER (
                   PARTITION BY COALESCE(NULLIF(objective_id, ''), id)
                   ORDER BY md5(id || ':' || p_exam_id::text || ':' || v_idx::text || ':' || v_type)
                 ) AS rn_obj,
                 md5(id || ':' || p_exam_id::text || ':' || v_idx::text || ':' || v_type) AS ord
          FROM exam_bank
          WHERE type = v_type
            AND (p_unit_id IS NULL OR p_unit_id = '' OR unit_id = p_unit_id)
            AND NOT (id = ANY(v_used))
            AND NOT (id = ANY(v_selected))
        ) AS ranked
        ORDER BY rn_obj, ord
        LIMIT v_count
      ) AS picks;

      -- 跨套去重导致不够时,退一步允许复用其它套已用过的题(仍不重复本卷)
      IF COALESCE(array_length(v_rows, 1), 0) < v_count THEN
        SELECT COALESCE(array_agg(id ORDER BY rn_obj, ord), ARRAY[]::text[]) INTO v_rows
        FROM (
          SELECT id, rn_obj, ord
          FROM (
            SELECT id,
                   row_number() OVER (
                     PARTITION BY COALESCE(NULLIF(objective_id, ''), id)
                     ORDER BY md5(id || ':' || p_exam_id::text || ':' || v_idx::text || ':' || v_type)
                   ) AS rn_obj,
                   md5(id || ':' || p_exam_id::text || ':' || v_idx::text || ':' || v_type) AS ord
            FROM exam_bank
            WHERE type = v_type
              AND (p_unit_id IS NULL OR p_unit_id = '' OR unit_id = p_unit_id)
              AND NOT (id = ANY(v_selected))
          ) AS ranked
          ORDER BY rn_obj, ord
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
    v_variants := v_variants ||
      jsonb_build_object('label', chr(65 + v_idx), 'paper', v_paper, 'questionIds', v_ids);
    v_all_objective := v_all_objective || v_objective;
    IF v_idx = 0 THEN
      v_first_paper := v_paper;
      v_first_ids := v_ids;
    END IF;
  END LOOP;

  IF jsonb_array_length(v_first_paper) = 0 THEN
    RAISE EXCEPTION '该范围没有可用题目,请换一个抽题范围';
  END IF;

  SELECT COALESCE(sum((q ->> 'points')::numeric), 0) INTO v_total
    FROM jsonb_array_elements(v_first_paper) AS q;

  -- A 卷覆盖了多少个不同教学目标(教师端用于判断"这套卷考了哪些目标")
  SELECT count(DISTINCT b.objective_id) INTO v_covered
    FROM exam_bank b
   WHERE b.id IN (SELECT jsonb_array_elements_text(v_first_ids))
     AND b.objective_id IS NOT NULL AND b.objective_id <> '';

  UPDATE exams SET paper = v_first_paper, variants = v_variants WHERE id = p_exam_id;

  INSERT INTO exam_keys (exam_id, objective, code_tests, total_score, updated_at)
  VALUES (p_exam_id, v_all_objective, '[]'::jsonb, v_total, now())
  ON CONFLICT (exam_id) DO UPDATE
    SET objective = EXCLUDED.objective, total_score = EXCLUDED.total_score, updated_at = now();

  RETURN jsonb_build_object(
    'examId', p_exam_id,
    'variantCount', jsonb_array_length(v_variants),
    'paperCount', jsonb_array_length(v_first_paper),
    'objectiveCount', (SELECT count(*) FROM jsonb_object_keys(v_all_objective)),
    'objectivesCovered', v_covered,
    'totalScore', v_total
  );
END $$;
