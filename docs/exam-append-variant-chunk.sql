/*
 * 分块追加平行卷 —— 根治云端 WAF 请求体体积阈值。
 *
 * 背景:云端安全网关对请求体有约 16KB 阈值。
 *   - 主卷 insert(单套 44 题,转义后约 15.7KB)成功
 *   - 一次性追加整卷(约 19KB)被拦,即使上一轮已按"整套"分批仍失败
 *   - 单套卷单独也在 16.5KB,仍超线
 * 因此必须把每套卷再切成小块(约 16 题 / 7.7KB)逐块追加。
 *
 * 另一个修复:exam_start 按 variants 数组"下标"取卷(v_variants -> v_idx)。
 * 上一轮只把 B/C 写进 variants,导致学生只能拿到 2 套卷。本函数改为
 * 把 A/B/C 全部按 label 顺序写进 variants,保证 [A,B,C] 三套都能分配到。
 *
 * 幂等:同一 label 重复追加、同一题号重复出现都按 id 去重,不会叠加。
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
  v_e jsonb;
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

  FOR v_q IN SELECT value FROM jsonb_array_elements(p_paper) LOOP
    IF v_q -> 'id' IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_paper) v_e
        WHERE v_e ->> 'id' = v_q ->> 'id'
      ) THEN
        v_paper := v_paper || jsonb_build_array(v_q);
      END IF;
    END IF;
  END LOOP;

  SELECT COALESCE(jsonb_agg(v_e ->> 'id'), '[]'::jsonb)
    INTO v_ids FROM jsonb_array_elements(v_paper) v_e;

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
    'objectiveCount', jsonb_object_length(COALESCE(v_merged, v_key.objective, '{}'::jsonb))
  );
END $$;
