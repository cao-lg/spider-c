/*
 * 组卷升级 v3:按教学目标轮转 + 按难度配额(A/B/C 等值)
 *
 * 前两版的问题:
 *  v1 按「题型配额 + md5 随机」抽题 → 一套卷可能反复考同几个知识点;
 *  v2 加了目标轮转(rn_obj) → 目标覆盖好了,但三套卷的难度构成完全靠运气;
 *     A 卷恰好抽到 3 道编程 + 8 道概念题,B 卷抽到 4 道编程,两套卷难度不可比。
 *
 * v3 的做法:
 *  1. 先按「基础 25% / 进阶 50% / 挑战 25%」算出每个题型的难度配额;
 *  2. 同一题型内按难度分档抽题,档内仍用 rn_obj 做目标轮转(目标覆盖不退化);
 *  3. 全卷范围内「已考过的目标」降权:同一目标不在本卷重复占位,
 *     让 49 道题尽量摊到 44 个目标上(v2 只覆盖 28 个,多数是跨题型重复);
 *  4. 档内不够时按「同档未用过 → 同档已用过 → 他档未用过 → 他档已用过」降级,
 *     降级会导致实际构成偏离配方,返回值里如实报告(balanced / variantMix)。
 *
 * 为什么配额不按套数折算:早期版本用 floor(可用量 / 套数) 当容量,本意是保证三套
 * 都能同档;但在"按单元组卷"时(单元只有十几道选择题)会把配额压到 3–4 题,
 * 卷面从 28 题缩成 17 题 —— 题量被悄悄改掉,比难度不齐更严重。
 * 现在一律按总容量分配:先保证每套都出够题,档内不够就降级并如实报告。
 *
 * 单语句迁移,mode=migrate。依赖 exam_bank.difficulty(exam-difficulty.sql)。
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
  v_ratio numeric[] := ARRAY[0.25, 0.50, 0.25];
  v_type text;
  v_count int;
  v_points int;
  v_idx int;
  v_d int;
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
  v_obj_used text[];
  v_obj text;
  v_rows text[];
  v_total numeric := 0;
  v_covered int := 0;
  -- 配额预计算:type -> [q1,q2,q3]
  v_plan_quota jsonb := '{}'::jsonb;
  v_plan_mix jsonb := '{"1":0,"2":0,"3":0}'::jsonb;
  v_cap int[];
  v_quota int[];
  v_left int;
  v_pick int;
  v_best_need numeric;
  v_best_room int;
  v_room int;
  v_need numeric;
  v_room_cnt int;
  v_requested int := 0;
  -- 实抽结果
  v_mix jsonb;
  v_mix_all jsonb := '[]'::jsonb;
  v_obj_cnt int;
  v_repeat int;
  v_balanced boolean := true;
  v_first_mix jsonb;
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
  SELECT COALESCE(sum((value #>> '{}')::int), 0) INTO v_requested
    FROM jsonb_each(p_plan) AS t(key, value)
   WHERE (value #>> '{}') ~ '^[0-9]+$';

  -- ── 第一步:按题型算难度配额 ─────────────────────────────────────
  FOREACH v_type IN ARRAY v_types LOOP
    v_count := COALESCE((p_plan ->> v_type)::int, 0);
    CONTINUE WHEN v_count <= 0;

    -- 容量按题库实际可用量算,不按套数折算(否则题量会被悄悄压缩)
    v_cap := ARRAY[0, 0, 0];
    FOR v_d IN 1..3 LOOP
      SELECT count(*) INTO v_room_cnt
        FROM exam_bank
       WHERE type = v_type
         AND difficulty = v_d
         AND (p_unit_id IS NULL OR p_unit_id = '' OR unit_id = p_unit_id);
      v_cap[v_d] := v_room_cnt;
    END LOOP;

    -- 最大余数 + 容量上限(与前端 difficultyQuota 同一算法)
    v_quota := ARRAY[0, 0, 0];
    v_left := v_count;
    FOR v_d IN 1..3 LOOP
      v_quota[v_d] := LEAST(floor(v_count * v_ratio[v_d])::int, v_cap[v_d]);
      v_left := v_left - v_quota[v_d];
    END LOOP;
    WHILE v_left > 0 LOOP
      v_pick := 0;
      v_best_need := -1e9;
      v_best_room := -1;
      FOR v_d IN 1..3 LOOP
        v_room := v_cap[v_d] - v_quota[v_d];
        CONTINUE WHEN v_room <= 0;
        v_need := v_count * v_ratio[v_d] - v_quota[v_d];
        IF v_need > v_best_need OR (v_need = v_best_need AND v_room > v_best_room) THEN
          v_best_need := v_need;
          v_best_room := v_room;
          v_pick := v_d;
        END IF;
      END LOOP;
      EXIT WHEN v_pick = 0;
      v_quota[v_pick] := v_quota[v_pick] + 1;
      v_left := v_left - 1;
    END LOOP;

    v_plan_quota := v_plan_quota || jsonb_build_object(v_type, to_jsonb(v_quota));
    FOR v_d IN 1..3 LOOP
      v_plan_mix := jsonb_set(v_plan_mix, ARRAY[v_d::text],
        to_jsonb(((v_plan_mix ->> v_d::text)::int + v_quota[v_d])));
    END LOOP;
  END LOOP;

  -- ── 第二步:逐套抽题 ─────────────────────────────────────────────
  FOR v_idx IN 0..p_variant_count - 1 LOOP
    v_paper := '[]'::jsonb;
    v_objective := '{}'::jsonb;
    v_ids := '[]'::jsonb;
    v_selected := ARRAY[]::text[];
    v_obj_used := ARRAY[]::text[];

    FOREACH v_type IN ARRAY v_types LOOP
      v_count := COALESCE((p_plan ->> v_type)::int, 0);
      CONTINUE WHEN v_count <= 0;
      v_points := COALESCE((p_points ->> v_type)::int, 10);
      v_quota := ARRAY[
        COALESCE((v_plan_quota -> v_type ->> 0)::int, 0),
        COALESCE((v_plan_quota -> v_type ->> 1)::int, 0),
        COALESCE((v_plan_quota -> v_type ->> 2)::int, 0)
      ];

      FOR v_d IN 1..3 LOOP
        v_left := v_quota[v_d];
        CONTINUE WHEN v_left <= 0;

        -- 排序即降级策略:同档优先 → 本卷未考过的目标优先 → 未用过优先 → 目标序 → 档内轮转
        SELECT COALESCE(array_agg(id ORDER BY same_tier DESC, obj_fresh DESC, fresh DESC, obj_rank, rn_obj, ord), ARRAY[]::text[])
          INTO v_rows
          FROM (
            SELECT id, same_tier, obj_fresh, fresh, obj_rank, rn_obj, ord
              FROM (
                SELECT id,
                       (difficulty = v_d) AS same_tier,
                       (NOT (COALESCE(NULLIF(objective_id, ''), id) = ANY(v_obj_used))) AS obj_fresh,
                       (NOT (id = ANY(v_used))) AS fresh,
                       md5(COALESCE(NULLIF(objective_id, ''), id)) AS obj_rank,
                       row_number() OVER (
                         PARTITION BY COALESCE(NULLIF(objective_id, ''), id)
                         ORDER BY md5(concat(id, ':', p_exam_id, ':', v_idx, ':', v_type, ':', v_d))
                       ) AS rn_obj,
                       md5(concat(id, ':', p_exam_id, ':', v_idx, ':', v_type, ':', v_d)) AS ord
                  FROM exam_bank
                 WHERE type = v_type
                   AND (p_unit_id IS NULL OR p_unit_id = '' OR unit_id = p_unit_id)
                   AND NOT (id = ANY(v_selected))
              ) AS ranked
             ORDER BY same_tier DESC, obj_fresh DESC, fresh DESC, obj_rank, rn_obj, ord
             LIMIT v_left
          ) AS picks;

        CONTINUE WHEN v_rows IS NULL OR array_length(v_rows, 1) IS NULL;

        FOREACH v_qid IN ARRAY v_rows LOOP
          CONTINUE WHEN v_qid = ANY(v_selected);
          SELECT jsonb_set(paper_base, '{points}', to_jsonb(v_points)),
                 jsonb_set(objective_base, '{points}', to_jsonb(v_points)),
                 COALESCE(NULLIF(objective_id, ''), id)
            INTO v_item, v_rule, v_obj
            FROM exam_bank WHERE id = v_qid;
          v_paper := v_paper || jsonb_build_array(v_item);
          v_objective := v_objective || jsonb_build_object(v_qid, v_rule);
          v_ids := v_ids || jsonb_build_array(v_qid);
          v_selected := v_selected || v_qid;
          v_obj_used := v_obj_used || v_obj;
        END LOOP;
      END LOOP;
    END LOOP;

    -- 本套实际难度构成 + 与其它套重复的题数
    SELECT jsonb_build_object(
             '1', count(*) FILTER (WHERE difficulty = 1),
             '2', count(*) FILTER (WHERE difficulty = 2),
             '3', count(*) FILTER (WHERE difficulty = 3)
           ) INTO v_mix
      FROM exam_bank
     WHERE id IN (SELECT jsonb_array_elements_text(v_ids));

    SELECT count(*) INTO v_repeat
      FROM unnest(v_selected) AS x
     WHERE x = ANY(v_used);

    SELECT count(DISTINCT COALESCE(NULLIF(objective_id, ''), id)) INTO v_obj_cnt
      FROM exam_bank
     WHERE id IN (SELECT jsonb_array_elements_text(v_ids));

    IF v_mix IS DISTINCT FROM v_plan_mix THEN v_balanced := false; END IF;
    IF v_first_mix IS NOT NULL AND v_mix IS DISTINCT FROM v_first_mix THEN v_balanced := false; END IF;

    v_used := v_used || v_selected;
    v_variants := v_variants || jsonb_build_object(
      'label', chr(65 + v_idx),
      'paper', v_paper,
      'questionIds', v_ids,
      'mix', v_mix,
      'objectives', v_obj_cnt,
      'repeat', v_repeat
    );
    v_mix_all := v_mix_all || jsonb_build_array(jsonb_build_object(
      'label', chr(65 + v_idx), 'mix', v_mix, 'objectives', v_obj_cnt, 'repeat', v_repeat));
    v_all_objective := v_all_objective || v_objective;
    IF v_idx = 0 THEN
      v_first_paper := v_paper;
      v_first_ids := v_ids;
      v_first_mix := v_mix;
    END IF;
  END LOOP;

  IF jsonb_array_length(v_first_paper) = 0 THEN
    RAISE EXCEPTION '该范围没有可用题目,请换一个抽题范围';
  END IF;

  SELECT COALESCE(sum((q ->> 'points')::numeric), 0) INTO v_total
    FROM jsonb_array_elements(v_first_paper) AS q;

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
    'totalScore', v_total,
    'difficultyPlan', v_plan_mix,
    'variantMix', v_mix_all,
    'balanced', v_balanced,
    'requested', v_requested,
    'complete', jsonb_array_length(v_first_paper) >= v_requested
  );
END $$;
