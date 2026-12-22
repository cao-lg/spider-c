-- 试卷改题(教师端「编辑题目」):候选题目检索 + 移除 / 替换 / 添加题目
-- 依赖:exam_bank(paper_base / objective_base / skills / difficulty)、exam_keys、exams(variants)
-- 口径:卷面是快照;改题只重写当前卷(单卷或某套平行卷)并同步 exam_keys.objective / total_score。
-- 已有人开考或交卷的考试一律锁定,禁止改卷(避免学生答卷与卷面/判分规则不一致)。

-- 1) 候选题检索:仅教师可调;按题型 / 单元 / 关键词筛选,并排除卷面已有题
CREATE OR REPLACE FUNCTION exam_bank_pick(
  p_type text DEFAULT NULL,
  p_unit text DEFAULT NULL,
  p_keyword text DEFAULT NULL,
  p_exclude jsonb DEFAULT '[]'::jsonb,
  p_limit integer DEFAULT 20,
  p_offset integer DEFAULT 0
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text;
  v_total int;
  v_items jsonb;
  v_excl text[];
  v_kw text;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION '请先登录后再操作';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id = v_uid) THEN
    RAISE EXCEPTION '仅教师可查看题库候选题';
  END IF;

  p_limit := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 50);
  p_offset := GREATEST(COALESCE(p_offset, 0), 0);
  v_excl := CASE WHEN jsonb_typeof(p_exclude) = 'array'
    THEN ARRAY(SELECT jsonb_array_elements_text(p_exclude))
    ELSE ARRAY[]::text[] END;
  v_kw := btrim(COALESCE(p_keyword, ''));

  SELECT count(*) INTO v_total
    FROM exam_bank b
   WHERE (p_type IS NULL OR p_type = '' OR b.type = p_type)
     AND (p_unit IS NULL OR p_unit = '' OR b.unit_id = p_unit)
     AND NOT (b.id = ANY(v_excl))
     AND (v_kw = '' OR b.id ILIKE '%' || v_kw || '%'
          OR b.paper_base ->> 'prompt' ILIKE '%' || v_kw || '%'
          OR COALESCE(b.objective_id, '') ILIKE '%' || v_kw || '%');

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', t.id, 'type', t.type, 'unitId', t.unit_id, 'lessonId', t.lesson_id,
    'objectiveId', t.objective_id, 'difficulty', t.difficulty,
    'skills', t.skills, 'points', t.objective_base ->> 'points',
    'prompt', t.paper_base ->> 'prompt', 'options', t.paper_base -> 'options',
    'accept', t.paper_base -> 'accept', 'keywords', t.paper_base -> 'keywords',
    'starter', t.paper_base ->> 'starter',
    'mode', t.objective_base ->> 'mode', 'answer', t.objective_base -> 'answer'
  ) ORDER BY t.id), '[]'::jsonb) INTO v_items
  FROM (
    SELECT * FROM exam_bank b
     WHERE (p_type IS NULL OR p_type = '' OR b.type = p_type)
       AND (p_unit IS NULL OR p_unit = '' OR b.unit_id = p_unit)
       AND NOT (b.id = ANY(v_excl))
       AND (v_kw = '' OR b.id ILIKE '%' || v_kw || '%'
            OR b.paper_base ->> 'prompt' ILIKE '%' || v_kw || '%'
            OR COALESCE(b.objective_id, '') ILIKE '%' || v_kw || '%')
     ORDER BY b.id
     LIMIT p_limit OFFSET p_offset
  ) AS t;

  RETURN jsonb_build_object('total', v_total, 'items', v_items);
END $$;

-- 2) 改卷:remove(移除) / replace(替换,同题型) / add(添加,可指定位置)
CREATE OR REPLACE FUNCTION exam_paper_edit(
  p_exam_id bigint,
  p_variant_index integer,
  p_action text,
  p_qid text DEFAULT NULL,
  p_new_qid text DEFAULT NULL,
  p_points integer DEFAULT NULL,
  p_position integer DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text;
  v_exam exams%ROWTYPE;
  v_action text := lower(btrim(COALESCE(p_action, '')));
  v_multi boolean := false;
  v_variants jsonb;
  v_vcount int := 1;
  v_vi int := 0;
  v_label text := 'A';
  v_paper jsonb;
  v_len int;
  v_idx int;
  v_old jsonb;
  v_bank exam_bank%ROWTYPE;
  v_points int;
  v_item jsonb;
  v_left jsonb;
  v_right jsonb;
  v_pos int;
  v_new_paper jsonb;
  v_obj jsonb;
  v_existing jsonb;
  v_rule jsonb;
  v_still boolean;
  v_old_qid text;
  v_idsj jsonb;
  v_mix jsonb;
  v_objcnt int;
  v_earlier text[];
  v_rep int;
  v_j int;
  v_first_paper jsonb;
  v_total numeric;
  v_msg text;
  v_new_id text;
  v_ids text[];
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION '请先登录后再操作';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id = v_uid) THEN
    RAISE EXCEPTION '仅教师可修改试卷';
  END IF;
  SELECT * INTO v_exam FROM exams WHERE id = p_exam_id;
  IF NOT FOUND THEN RAISE EXCEPTION '考试不存在'; END IF;
  IF EXISTS (SELECT 1 FROM exam_submissions WHERE exam_id = p_exam_id)
     OR EXISTS (SELECT 1 FROM exam_sessions WHERE exam_id = p_exam_id) THEN
    RAISE EXCEPTION '已有考生开考或交卷,卷面已锁定,不能再移除 / 替换 / 添加题目;如需改题请新建一场考试';
  END IF;
  IF v_action NOT IN ('remove', 'replace', 'add') THEN
    RAISE EXCEPTION '未知的改卷操作:%', v_action;
  END IF;

  v_variants := v_exam.variants;
  v_multi := (jsonb_typeof(v_variants) = 'array' AND jsonb_array_length(v_variants) > 0);
  IF v_multi THEN
    v_vcount := jsonb_array_length(v_variants);
    IF p_variant_index IS NOT NULL AND (p_variant_index < 0 OR p_variant_index >= v_vcount) THEN
      RAISE EXCEPTION '卷别序号无效:%(共 % 套)', p_variant_index, v_vcount;
    END IF;
    v_vi := COALESCE(p_variant_index, 0);
    v_label := COALESCE(v_variants -> v_vi ->> 'label', chr(65 + v_vi));
    v_paper := COALESCE(v_variants -> v_vi -> 'paper', '[]'::jsonb);
  ELSE
    v_paper := COALESCE(v_exam.paper, '[]'::jsonb);
  END IF;
  v_len := jsonb_array_length(v_paper);

  v_obj := COALESCE((SELECT objective FROM exam_keys WHERE exam_id = p_exam_id), '{}'::jsonb);
  v_old_qid := btrim(COALESCE(p_qid, ''));
  v_new_id := btrim(COALESCE(p_new_qid, ''));
  v_idx := NULL;

  IF v_action IN ('remove', 'replace') THEN
    IF v_old_qid = '' THEN RAISE EXCEPTION '缺少要操作的题目 id'; END IF;
    SELECT ord - 1 INTO v_idx
      FROM jsonb_array_elements(v_paper) WITH ORDINALITY t(value, ord)
     WHERE value ->> 'id' = v_old_qid
     LIMIT 1;
    IF v_idx IS NULL THEN RAISE EXCEPTION '卷面中没有这道题:%', v_old_qid; END IF;
  END IF;

  IF v_action = 'remove' THEN
    IF v_len <= 1 THEN RAISE EXCEPTION '试卷至少保留 1 道题'; END IF;
    SELECT COALESCE(jsonb_agg(value ORDER BY ord), '[]'::jsonb) INTO v_new_paper
      FROM jsonb_array_elements(v_paper) WITH ORDINALITY t(value, ord)
     WHERE ord - 1 <> v_idx;
    v_paper := v_new_paper;
    v_msg := format('已移除 %s 卷第 %s 题', v_label, v_idx + 1);

  ELSIF v_action = 'replace' THEN
    IF v_new_id = '' THEN RAISE EXCEPTION '缺少替换后的新题 id'; END IF;
    SELECT * INTO v_bank FROM exam_bank WHERE id = v_new_id;
    IF NOT FOUND THEN RAISE EXCEPTION '新题不在题库中:%', v_new_id; END IF;
    v_old := v_paper -> v_idx;
    IF v_bank.type <> v_old ->> 'type' THEN
      RAISE EXCEPTION '替换题必须与原题题型相同(原题 %,新题 %)', v_old ->> 'type', v_bank.type;
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_paper) q WHERE q ->> 'id' = v_new_id) THEN
      RAISE EXCEPTION '这道题已在当前卷面中,请换一道题';
    END IF;
    v_existing := v_obj -> v_new_id;
    IF v_existing IS NOT NULL THEN
      IF p_points IS NOT NULL AND p_points <> COALESCE((v_existing ->> 'points')::int, 0) THEN
        RAISE EXCEPTION '这道题已在其它平行卷中使用,每题分值需保持一致(% 分)', COALESCE(v_existing ->> 'points', '—');
      END IF;
      v_points := COALESCE((v_existing ->> 'points')::int, (v_old ->> 'points')::int, 10);
    ELSE
      v_points := COALESCE(p_points, (v_old ->> 'points')::int, 10);
    END IF;
    v_points := LEAST(100, GREATEST(1, v_points));
    v_item := jsonb_set(v_bank.paper_base, '{points}', to_jsonb(v_points), true);
    SELECT COALESCE(jsonb_agg(CASE WHEN ord - 1 = v_idx THEN v_item ELSE value END ORDER BY ord), '[]'::jsonb)
      INTO v_new_paper
      FROM jsonb_array_elements(v_paper) WITH ORDINALITY t(value, ord);
    v_paper := v_new_paper;
    v_obj := v_obj || jsonb_build_object(v_new_id, jsonb_set(v_bank.objective_base, '{points}', to_jsonb(v_points), true));
    v_msg := format('已用新题替换 %s 卷第 %s 题', v_label, v_idx + 1);

  ELSE -- add
    IF v_new_id = '' THEN RAISE EXCEPTION '缺少要添加的题目 id'; END IF;
    SELECT * INTO v_bank FROM exam_bank WHERE id = v_new_id;
    IF NOT FOUND THEN RAISE EXCEPTION '题目不在题库中:%', v_new_id; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_paper) q WHERE q ->> 'id' = v_new_id) THEN
      RAISE EXCEPTION '这道题已在当前卷面中,请换一道题';
    END IF;
    v_existing := v_obj -> v_new_id;
    IF v_existing IS NOT NULL THEN
      IF p_points IS NOT NULL AND p_points <> COALESCE((v_existing ->> 'points')::int, 0) THEN
        RAISE EXCEPTION '这道题已在其它平行卷中使用,每题分值需保持一致(% 分)', COALESCE(v_existing ->> 'points', '—');
      END IF;
      v_points := COALESCE((v_existing ->> 'points')::int, 10);
    ELSE
      SELECT COALESCE(
        p_points,
        (SELECT mode() WITHIN GROUP (ORDER BY (q ->> 'points')::int)
           FROM jsonb_array_elements(v_paper) q
          WHERE q ->> 'type' = v_bank.type),
        CASE v_bank.type WHEN 'multi' THEN 2 WHEN 'fill' THEN 2 WHEN 'short' THEN 10 WHEN 'code' THEN 10 ELSE 1 END
      ) INTO v_points;
    END IF;
    v_points := LEAST(100, GREATEST(1, COALESCE(v_points, 1)));
    v_item := jsonb_set(v_bank.paper_base, '{points}', to_jsonb(v_points), true);
    v_pos := GREATEST(0, LEAST(v_len, COALESCE(p_position, v_len)));
    SELECT COALESCE(jsonb_agg(value ORDER BY ord), '[]'::jsonb) INTO v_left
      FROM jsonb_array_elements(v_paper) WITH ORDINALITY t(value, ord) WHERE ord <= v_pos;
    SELECT COALESCE(jsonb_agg(value ORDER BY ord), '[]'::jsonb) INTO v_right
      FROM jsonb_array_elements(v_paper) WITH ORDINALITY t(value, ord) WHERE ord > v_pos;
    v_paper := v_left || jsonb_build_array(v_item) || v_right;
    v_obj := v_obj || jsonb_build_object(v_new_id, jsonb_set(v_bank.objective_base, '{points}', to_jsonb(v_points), true));
    v_idx := v_pos;
    v_msg := format('已在 %s 卷第 %s 题位置添加新题', v_label, v_pos + 1);
  END IF;

  -- 移除 / 替换后:旧题的答案规则只有在所有平行卷都不再使用时才删除
  IF v_action IN ('remove', 'replace') THEN
    v_still := false;
    IF v_multi THEN
      SELECT EXISTS (
        SELECT 1
          FROM jsonb_array_elements(v_variants) WITH ORDINALITY vv(val, ord)
          CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN vv.ord - 1 = v_vi THEN v_paper ELSE COALESCE(vv.val -> 'paper', '[]'::jsonb) END
          ) AS q
         WHERE q ->> 'id' = v_old_qid
      ) INTO v_still;
    ELSE
      SELECT EXISTS (SELECT 1 FROM jsonb_array_elements(v_paper) q WHERE q ->> 'id' = v_old_qid) INTO v_still;
    END IF;
    IF NOT v_still THEN v_obj := v_obj - v_old_qid; END IF;
  END IF;

  IF v_multi THEN
    v_variants := jsonb_set(v_variants, ARRAY[v_vi::text, 'paper'], v_paper, false);
    v_earlier := ARRAY[]::text[];
    FOR v_j IN 0 .. v_vcount - 1 LOOP
      SELECT COALESCE(jsonb_agg(q ->> 'id' ORDER BY ord), '[]'::jsonb) INTO v_idsj
        FROM jsonb_array_elements(v_variants -> v_j -> 'paper') WITH ORDINALITY t(q, ord);
      v_ids := ARRAY(SELECT jsonb_array_elements_text(v_idsj));
      SELECT jsonb_build_object(
               '1', count(*) FILTER (WHERE difficulty = 1),
               '2', count(*) FILTER (WHERE difficulty = 2),
               '3', count(*) FILTER (WHERE difficulty = 3)
             ) INTO v_mix
        FROM exam_bank WHERE id = ANY(v_ids);
      SELECT count(DISTINCT COALESCE(NULLIF(objective_id, ''), id)) INTO v_objcnt
        FROM exam_bank WHERE id = ANY(v_ids);
      SELECT count(*) INTO v_rep FROM unnest(v_ids) AS x WHERE x = ANY(v_earlier);
      v_variants := jsonb_set(v_variants, ARRAY[v_j::text],
        (v_variants -> v_j) || jsonb_build_object(
          'questionIds', v_idsj, 'mix', v_mix, 'objectives', v_objcnt, 'repeat', v_rep
        ), false);
      v_earlier := v_earlier || v_ids;
    END LOOP;
    v_first_paper := v_variants -> 0 -> 'paper';
  ELSE
    v_first_paper := v_paper;
  END IF;

  UPDATE exams
     SET paper = v_first_paper,
         variants = CASE WHEN v_multi THEN v_variants ELSE variants END
   WHERE id = p_exam_id;

  SELECT COALESCE(sum((q ->> 'points')::numeric), 0) INTO v_total
    FROM jsonb_array_elements(v_first_paper) AS q;

  INSERT INTO exam_keys (exam_id, objective, code_tests, total_score, updated_at)
  VALUES (p_exam_id, v_obj, '[]'::jsonb, v_total, now())
  ON CONFLICT (exam_id) DO UPDATE
    SET objective = EXCLUDED.objective, total_score = EXCLUDED.total_score, updated_at = now();

  RETURN jsonb_build_object(
    'examId', p_exam_id,
    'action', v_action,
    'message', v_msg,
    'variantIndex', v_vi,
    'variant', v_label,
    'variantCount', v_vcount,
    'paperCount', jsonb_array_length(v_paper),
    'totalScore', v_total,
    'points', CASE WHEN v_action = 'remove' THEN NULL ELSE v_points END,
    'mix', CASE WHEN v_multi THEN v_variants -> v_vi -> 'mix' ELSE NULL END,
    'objectives', CASE WHEN v_multi THEN v_variants -> v_vi ->> 'objectives' ELSE NULL END,
    'repeat', CASE WHEN v_multi THEN v_variants -> v_vi ->> 'repeat' ELSE NULL END
  );
END $$;
