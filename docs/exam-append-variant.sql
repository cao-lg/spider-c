/*
 * 分批写入平行卷 —— 规避云端 WAF 请求体大小阈值。
 *
 * 背景:ABC 三卷一次性写 exams.variants 时,请求体含 3 份完整题目(64KB+),
 * 超过云端安全网关体积阈值被拦(单卷 16KB 正常)。改为分步写:
 *   1) insert exams 时只放主卷 paper,variants=NULL(单卷结构,16KB)
 *   2) insert exam_keys(objective 只含主卷,7.8KB 内)
 *   3) 对 B/C 每套卷调用本函数,每次请求只带一套卷(16KB)+该套判分规则
 *
 * 函数做的事:把一套卷 append 到 exams.variants;把该套 objective 合并进
 * exam_keys.objective(按题号 key,各套题号不冲突)。教师白名单鉴权。
 *
 * 每条语句单独执行,mode=migrate。应用 wbapp_pIWtA1s824YYLh2DRPG7Ck。
 */

-- ① 追加一套平行卷 + 合并其判分规则 -------------------------------------
CREATE OR REPLACE FUNCTION exam_append_variant(
  p_exam_id bigint,
  p_variant jsonb,
  p_objective jsonb
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text;
  v_exam exams%ROWTYPE;
  v_key exam_keys%ROWTYPE;
  v_variants jsonb;
  v_merged jsonb;
  v_k text;
  v_val jsonb;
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

  -- 已发布的不允许再改卷,避免考生已开考后卷面变化
  IF v_exam.published THEN RAISE EXCEPTION '考试已发布,不能追加卷'; END IF;

  -- 追加卷(幂等:按 label 去重,重复调用同一套不会叠加)
  v_variants := COALESCE(v_exam.variants, '[]'::jsonb);
  IF jsonb_typeof(v_variants) <> 'array' THEN v_variants := '[]'::jsonb; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_variants) v
    WHERE v ->> 'label' = p_variant ->> 'label'
  ) THEN
    v_variants := v_variants || jsonb_build_array(p_variant);
  END IF;
  UPDATE exams SET variants = v_variants WHERE id = p_exam_id;

  -- 合并判分规则(按题号 key;同题号以新值覆盖,保证幂等)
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

  RETURN jsonb_build_object(
    'examId', p_exam_id,
    'variantCount', jsonb_array_length(v_variants),
    'objectiveCount', (SELECT count(*) FROM jsonb_object_keys(COALESCE(v_merged, '{}'::jsonb)))
  );
END $$;
