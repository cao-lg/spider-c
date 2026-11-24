/*
 * 分块追加平行卷 —— 根治云端 WAF 请求体阈值 + 修复 v_e 歧义 + 同步 A 卷主卷。
 *
 * 背景:
 *   1) 云端安全网关对请求体有约 16KB 阈值。整卷/整套写 exams 会被拦;
 *      现在 insert exams 只写元数据(paper=[]),所有题目按 8 题/块经本 RPC 写入。
 *   2) 旧版函数同时声明了 plpgsql 变量 v_e,又在 SQL 里把 jsonb_array_elements
 *      的别名写成 v_e,PostgreSQL 报 `column reference "v_e" is ambiguous`,
 *      导致 A 卷第一块就失败。本版删除该变量,改用不会冲突的别名。
 *   3) exam_start 按 variants 数组"下标"取卷;必须把 A/B/C 全部按 label 顺序写入,
 *      否则学生只能拿到部分卷别。
 *
 * 幂等:同一 label 重复追加、同一题号重复出现都按 id 去重,不会叠加。
 * 当 p_label='A' 时,把当前 A 卷 paper 同步回 exams.paper,供试卷列表/成绩导出使用
 * (每次请求体只有几 KB,不涉及大体积写入)。
 * 教师白名单鉴权;已发布的考试拒绝改卷。
 *
 * 单独执行,mode=migrate。应用 wbapp_pIWtA1s824YYLh2DRPG7Ck。
 */

CREATE OR REPLACE FUNCTION exam_append_variant_chunk(
  p_exam_id bigint,
  p_label text,
  p_paper jsonb,
  p_objective jsonb
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text;
  v_exam exams%ROWTYPE;
  v_key exam_keys%ROWTYPE;
  v_variants jsonb;
  v_paper jsonb;
  v_ids jsonb;
  v_merged jsonb;
  v_q jsonb;
  v_idx int;
  i int;
  v_k text;
  v_val jsonb;
  v_total int := 0;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION '请先登录后再操作';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id = v_uid) THEN
    RAISE EXCEPTION '仅教师可追加平行卷';
  END IF;

  SELECT * INTO v_exam FROM exams WHERE id = p_exam_id;
  IF NOT FOUND THEN RAISE EXCEPTION '考试不存在'; END IF;
  IF v_exam.published THEN RAISE EXCEPTION '考试已发布,不能追加卷'; END IF;
  IF p_label IS NULL OR p_label = '' THEN RAISE EXCEPTION '卷别不能为空'; END IF;
  IF p_paper IS NULL OR jsonb_typeof(p_paper) <> 'array' THEN
    RAISE EXCEPTION '题目块格式错误';
  END IF;

  -- 定位/创建该卷的 paper(按题号 id 去重,支持重试与重复块)
  v_variants := COALESCE(v_exam.variants, '[]'::jsonb);
  IF jsonb_typeof(v_variants) <> 'array' THEN v_variants := '[]'::jsonb; END IF;

  v_idx := NULL;
  FOR i IN 0..GREATEST(jsonb_array_length(v_variants) - 1, -1) LOOP
    IF v_variants -> i ->> 'label' = p_label THEN
      v_idx := i;
      EXIT;
    END IF;
  END LOOP;

  IF v_idx IS NULL THEN
    v_paper := '[]'::jsonb;
  ELSE
    v_paper := COALESCE(v_variants -> v_idx -> 'paper', '[]'::jsonb);
    IF jsonb_typeof(v_paper) <> 'array' THEN v_paper := '[]'::jsonb; END IF;
  END IF;

  FOR v_q IN SELECT value FROM jsonb_array_elements(p_paper) AS je_source LOOP
    IF v_q -> 'id' IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_paper) AS je_existing
        WHERE je_existing ->> 'id' = v_q ->> 'id'
      ) THEN
        v_paper := v_paper || jsonb_build_array(v_q);
      END IF;
    END IF;
  END LOOP;

  SELECT COALESCE(jsonb_agg(je_ids ->> 'id'), '[]'::jsonb)
    INTO v_ids FROM jsonb_array_elements(v_paper) AS je_ids;

  IF v_idx IS NULL THEN
    v_variants := v_variants || jsonb_build_object(
      'label', p_label,
      'paper', v_paper,
      'questionIds', v_ids
    );
  ELSE
    v_variants := jsonb_set(v_variants, ARRAY[v_idx::text, 'paper'], v_paper, false);
    v_variants := jsonb_set(v_variants, ARRAY[v_idx::text, 'questionIds'], v_ids, false);
  END IF;

  UPDATE exams SET variants = v_variants WHERE id = p_exam_id;

  -- A 卷同步回主卷字段:列表题数、成绩导出、单卷预览都读 exams.paper。
  -- 服务端直接赋值,请求体仍然只有几 KB。
  IF p_label = 'A' THEN
    UPDATE exams SET paper = v_paper WHERE id = p_exam_id;
  END IF;

  -- 合并判分规则(按题号 key,同题号以新值覆盖,保证幂等)
  IF p_objective IS NOT NULL AND jsonb_typeof(p_objective) = 'object' THEN
    SELECT * INTO v_key FROM exam_keys WHERE exam_id = p_exam_id;
    IF FOUND THEN
      v_merged := COALESCE(v_key.objective, '{}'::jsonb);
      IF jsonb_typeof(v_merged) <> 'object' THEN v_merged := '{}'::jsonb; END IF;
      FOR v_k, v_val IN SELECT key, value FROM jsonb_each(p_objective) LOOP
        v_merged := jsonb_set(v_merged, ARRAY[v_k], v_val, true);
      END LOOP;
      UPDATE exam_keys SET objective = v_merged WHERE exam_id = p_exam_id;
    END IF;
  END IF;

  v_total := jsonb_array_length(v_paper);
  RETURN jsonb_build_object(
    'examId', p_exam_id,
    'label', p_label,
    'paperCount', v_total,
    'variantCount', jsonb_array_length(v_variants),
    'objectiveCount', (SELECT count(*) FROM jsonb_object_keys(COALESCE(v_merged, v_key.objective, '{}'::jsonb)))
  );
END $$;
