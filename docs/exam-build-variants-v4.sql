/*
 * 组卷升级 v4:在 v3(题型配额 × 难度配额 × 目标轮转)基础上增加「抽题范围筛选」
 *
 * 教师端新需求:
 *  - 抽题范围从「全部单元 / 单个单元」升级为多选单元;
 *  - 可以多选知识点(objective_id)或技能点,既可以"只考所选",也可以"排除所选"
 *    (例如 re / 正则 这节课没讲,出题时排除);
 *  - 可以用关键词排除题目:命中题干/选项/代码/解析的题直接不进池
 *    (ASCII 词按整词匹配,re 不会误杀 requests / return;中文按子串)。
 *
 * 兼容性:
 *  - 旧调用方仍可只传前 5 个参数,p_filter 缺省为 '{}'::jsonb(不筛选,等价 v3);
 *  - p_unit_id 保留:当 p_filter.units 为空数组/未提供时,仍按 p_unit_id 单单元过滤。
 *
 * 说明:
 *  - 函数签名从 5 参改为 6 参,PostgreSQL 会视为重载;迁移里先 DROP 旧 5 参函数,
 *    避免 PostgREST 遇到同名重载无法选择。
 *  - 真实抽题前先按筛选条件算「各题型 × 难度」可用量(v_cap),再算难度配额,
 *    保证配额反映筛选后的题池,不会出现"预算按全库算、抽题按筛选池抽"的错位。
 *  - exam_bank_matches / exam_question_skills / exam_keyword_hit 与前端
 *    src/lib/exam-data.ts 的 matchesPoolFilter / questionSkills / textMatchesKeyword
 *    保持同一口径(单测覆盖前端口径,SQL 侧由上线后校验查询核对)。
 *
 * 用法:先后两条单语句执行(DROP 旧函数 → CREATE 新函数)。
 */

DROP FUNCTION IF EXISTS exam_build_variants(bigint, text, jsonb, jsonb, integer);

-- 题目的技能点 = 题库列 skills(导入时写入:题目自身 skills ∪ 所属课程技能维度) ∪ 课程维度兜底
CREATE OR REPLACE FUNCTION exam_question_skills(p_lesson_id text, p_skills text[])
RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY(
    SELECT DISTINCT s
      FROM unnest(
        CASE p_lesson_id
          WHEN '02-http-basics' THEN ARRAY['请求']
          WHEN '03-requests-basics' THEN ARRAY['请求']
          WHEN '04-beautifulsoup' THEN ARRAY['解析']
          WHEN '05-xpath' THEN ARRAY['解析']
          WHEN '06-single-page' THEN ARRAY['解析']
          WHEN '07-pagination' THEN ARRAY['分页']
          WHEN '08-multi-level' THEN ARRAY['分页', '请求']
          WHEN '09-json-and-storage' THEN ARRAY['存储', '请求']
          WHEN '10-dynamic-pages' THEN ARRAY['反爬', '请求']
          WHEN '11-anti-crawling' THEN ARRAY['反爬']
          WHEN '13-final-project' THEN ARRAY['请求', '解析', '分页', '反爬', '存储']
          ELSE ARRAY[]::text[]
        END
        || COALESCE(p_skills, ARRAY[]::text[])
      ) AS s
     WHERE s IS NOT NULL AND btrim(s) <> ''
  );
$$;

CREATE OR REPLACE FUNCTION exam_keyword_hit(p_text text, p_kw text)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  k text := btrim(COALESCE(p_kw, ''));
  pat text;
BEGIN
  IF k = '' THEN
    RETURN false;
  END IF;
  IF k ~ '^[A-Za-z0-9_+#.]+$' THEN
    -- 与前端一致:ASCII 词整词匹配,'\y' 为 PostgreSQL 正则的词边界
    pat := replace(replace(k, '.', '\.'), '+', '\+');
    RETURN COALESCE(p_text, '') ~* ('\y' || pat || '\y');
  END IF;
  RETURN strpos(lower(COALESCE(p_text, '')), lower(k)) > 0;
END $$;

CREATE OR REPLACE FUNCTION exam_bank_matches(
  p_row_unit text,
  p_obj text,
  p_lesson text,
  p_skills text[],
  p_paper jsonb,
  p_scope_unit text,
  p_filter jsonb
) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE
  f jsonb := COALESCE(p_filter, '{}'::jsonb);
  v_arr jsonb;
  v_units text[];
  v_skills text[];
  v_kw text;
  v_text text;
BEGIN
  -- 1) 单元:筛选里的 units 优先;为空则回退旧的单单元参数
  v_arr := CASE WHEN jsonb_typeof(f -> 'units') = 'array' THEN f -> 'units' ELSE '[]'::jsonb END;
  v_units := ARRAY(SELECT jsonb_array_elements_text(v_arr));
  IF array_length(v_units, 1) IS NOT NULL THEN
    IF NOT (p_row_unit = ANY(v_units)) THEN RETURN false; END IF;
  ELSIF p_scope_unit IS NOT NULL AND p_scope_unit <> '' THEN
    IF p_row_unit <> p_scope_unit THEN RETURN false; END IF;
  END IF;

  -- 2) 知识点:只考所选(objectives) 与 排除所选(excludeObjectives)
  v_arr := CASE WHEN jsonb_typeof(f -> 'objectives') = 'array' THEN f -> 'objectives' ELSE '[]'::jsonb END;
  IF jsonb_array_length(v_arr) > 0 THEN
    IF NOT (COALESCE(p_obj, '') = ANY(ARRAY(SELECT jsonb_array_elements_text(v_arr)))) THEN
      RETURN false;
    END IF;
  END IF;
  v_arr := CASE WHEN jsonb_typeof(f -> 'excludeObjectives') = 'array' THEN f -> 'excludeObjectives' ELSE '[]'::jsonb END;
  IF COALESCE(p_obj, '') = ANY(ARRAY(SELECT jsonb_array_elements_text(v_arr))) THEN
    RETURN false;
  END IF;

  -- 3) 技能点 = 题目自身 skills ∪ 所属课程技能维度;命中任一即算"涉及"
  v_skills := exam_question_skills(p_lesson, p_skills);
  v_arr := CASE WHEN jsonb_typeof(f -> 'skills') = 'array' THEN f -> 'skills' ELSE '[]'::jsonb END;
  IF jsonb_array_length(v_arr) > 0 THEN
    IF NOT (v_skills && ARRAY(SELECT jsonb_array_elements_text(v_arr))) THEN
      RETURN false;
    END IF;
  END IF;
  v_arr := CASE WHEN jsonb_typeof(f -> 'excludeSkills') = 'array' THEN f -> 'excludeSkills' ELSE '[]'::jsonb END;
  IF v_skills && ARRAY(SELECT jsonb_array_elements_text(v_arr)) THEN
    RETURN false;
  END IF;

  -- 4) 排除关键词:命中题干/选项/答案/代码/解析任一处即剔除
  v_arr := CASE WHEN jsonb_typeof(f -> 'excludeKeywords') = 'array' THEN f -> 'excludeKeywords' ELSE '[]'::jsonb END;
  IF jsonb_array_length(v_arr) > 0 THEN
    -- 只看学生可见内容:题干/选项/可接受答案/判分关键词/初始代码/判分脚本
    -- (解析只在教师端展示,里面的"正则"是讲解对比,不能算这道题考了正则)
    v_text := concat_ws(E'\n',
      COALESCE(p_paper ->> 'prompt', ''),
      COALESCE(p_paper ->> 'options', ''),
      COALESCE(p_paper ->> 'accept', ''),
      COALESCE(p_paper ->> 'keywords', ''),
      COALESCE(p_paper ->> 'starter', ''),
      COALESCE(p_paper ->> 'check', '')
    );
    FOR v_kw IN SELECT jsonb_array_elements_text(v_arr) LOOP
      IF exam_keyword_hit(v_text, v_kw) THEN
        RETURN false;
      END IF;
    END LOOP;
  END IF;

  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION exam_build_variants(
  p_exam_id bigint,
  p_unit_id text,
  p_plan jsonb,
  p_points jsonb,
  p_variant_count integer,
  p_filter jsonb DEFAULT '{}'::jsonb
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
  v_filter jsonb := COALESCE(p_filter, '{}'::jsonb);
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
  v_pool_cnt int := 0;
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

  -- 筛选后题池总量:为 0 时直接给出可操作的提示,不留下空卷
  SELECT count(*) INTO v_pool_cnt
    FROM exam_bank
   WHERE exam_bank_matches(unit_id, objective_id, lesson_id, skills, paper_base, p_unit_id, v_filter);
  IF v_pool_cnt = 0 THEN
    RAISE EXCEPTION '筛选条件下没有可用题目,请放宽单元 / 知识点 / 技能点范围或减少排除关键词';
  END IF;

  -- ── 第一步:按题型算难度配额(容量先过筛选)──────────────────────
  FOREACH v_type IN ARRAY v_types LOOP
    v_count := COALESCE((p_plan ->> v_type)::int, 0);
    CONTINUE WHEN v_count <= 0;

    -- 容量按筛选后的题库实际可用量算,不按套数折算(否则题量会被悄悄压缩)
    v_cap := ARRAY[0, 0, 0];
    FOR v_d IN 1..3 LOOP
      SELECT count(*) INTO v_room_cnt
        FROM exam_bank
       WHERE type = v_type
         AND difficulty = v_d
         AND exam_bank_matches(unit_id, objective_id, lesson_id, skills, paper_base, p_unit_id, v_filter);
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
                   AND exam_bank_matches(unit_id, objective_id, lesson_id, skills, paper_base, p_unit_id, v_filter)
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
    RAISE EXCEPTION '筛选条件下没有可用题目,请调整抽题范围 / 知识点 / 技能点 / 排除关键词';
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
    'complete', jsonb_array_length(v_first_paper) >= v_requested,
    'poolCount', v_pool_cnt,
    'filter', v_filter
  );
END $$;
