/*
 * 更新一道题库题:卷面字段、答案规则、raw 元数据保持同步。
 * 编程题的 codeChecks 由前端按断言切分后传入,服务端校验与 check 一致性。
 * 单语句迁移,mode=migrate。
 */
CREATE OR REPLACE FUNCTION exam_bank_save(
  p_id text,
  p_prompt text,
  p_options jsonb,
  p_accept jsonb,
  p_keywords jsonb,
  p_starter text,
  p_check text,
  p_code_checks jsonb,
  p_answer jsonb,
  p_explanation text,
  p_points integer,
  p_level text,
  p_objective_id text,
  p_lesson_id text,
  p_difficulty integer DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text; v_row exam_bank%ROWTYPE;
  v_paper jsonb; v_obj jsonb; v_raw jsonb;
  v_opts text[]; v_accept text[]; v_kw text[]; v_checks text[]; v_ans text[];
  v_points integer;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION '请先登录后再操作';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id = v_uid) THEN
    RAISE EXCEPTION '仅教师可管理题库';
  END IF;
  SELECT * INTO v_row FROM exam_bank WHERE id = p_id;
  IF NOT FOUND THEN RAISE EXCEPTION '题目不存在'; END IF;
  IF p_difficulty IS NOT NULL AND (p_difficulty < 1 OR p_difficulty > 3) THEN
    RAISE EXCEPTION '难度只能是 1(基础)/ 2(进阶)/ 3(挑战)';
  END IF;

  IF p_prompt IS NULL OR trim(p_prompt) = '' THEN RAISE EXCEPTION '题干不能为空'; END IF;
  v_points := GREATEST(1, LEAST(100, COALESCE(p_points, 10)));
  v_paper := jsonb_set(v_row.paper_base, '{prompt}', to_jsonb(trim(p_prompt)), false);
  v_paper := jsonb_set(v_paper, '{points}', to_jsonb(v_points), false);
  v_obj := v_row.objective_base;
  v_obj := jsonb_set(v_obj, '{points}', to_jsonb(v_points), true);
  v_raw := COALESCE(v_row.raw, '{}'::jsonb);
  v_raw := jsonb_set(v_raw, '{prompt}', to_jsonb(trim(p_prompt)), true);
  v_raw := jsonb_set(v_raw, '{explanation}', to_jsonb(COALESCE(p_explanation, '')), true);
  v_raw := jsonb_set(v_raw, '{points}', to_jsonb(v_points), true);

  IF v_row.type IN ('choice', 'multi') THEN
    SELECT COALESCE(array_agg(x.value #>> '{}'), ARRAY[]::text[])
      INTO v_opts FROM jsonb_array_elements(COALESCE(p_options, '[]'::jsonb)) AS x(value);
    IF COALESCE(array_length(v_opts, 1), 0) < 2 THEN RAISE EXCEPTION '选择题至少需要两个选项'; END IF;
    SELECT COALESCE(array_agg(x.value #>> '{}'), ARRAY[]::text[])
      INTO v_ans FROM jsonb_array_elements(COALESCE(p_answer, '[]'::jsonb)) AS x(value);
    IF COALESCE(array_length(v_ans, 1), 0) = 0 THEN RAISE EXCEPTION '请设置正确答案'; END IF;
    v_paper := jsonb_set(v_paper, '{options}', to_jsonb(v_opts), true);
    v_obj := jsonb_set(v_obj, '{mode}', '"set"'::jsonb, true);
    v_obj := jsonb_set(v_obj, '{answer}', to_jsonb(v_ans), true);
    v_raw := jsonb_set(v_raw, '{options}', to_jsonb(v_opts), true);
    v_raw := jsonb_set(v_raw, '{answer}', to_jsonb(v_ans), true);
  ELSIF v_row.type = 'truefalse' THEN
    SELECT COALESCE(array_agg(x.value #>> '{}'), ARRAY[]::text[])
      INTO v_ans FROM jsonb_array_elements(COALESCE(p_answer, '[]'::jsonb)) AS x(value);
    IF COALESCE(array_length(v_ans, 1), 0) <> 1 OR NOT (v_ans[1] IN ('T', 'F')) THEN
      RAISE EXCEPTION '判断题答案必须是 T 或 F';
    END IF;
    v_obj := jsonb_set(v_obj, '{mode}', '"set"'::jsonb, true);
    v_obj := jsonb_set(v_obj, '{answer}', to_jsonb(v_ans), true);
    v_raw := jsonb_set(v_raw, '{answer}', to_jsonb(v_ans), true);
  ELSIF v_row.type = 'fill' THEN
    SELECT COALESCE(array_agg(x.value #>> '{}'), ARRAY[]::text[])
      INTO v_accept FROM jsonb_array_elements(COALESCE(p_accept, '[]'::jsonb)) AS x(value);
    IF COALESCE(array_length(v_accept, 1), 0) = 0 THEN RAISE EXCEPTION '填空题至少需要一个可接受答案'; END IF;
    v_paper := jsonb_set(v_paper, '{accept}', to_jsonb(v_accept), true);
    v_obj := jsonb_set(v_obj, '{mode}', '"any"'::jsonb, true);
    v_obj := jsonb_set(v_obj, '{answer}', to_jsonb(v_accept), true);
    v_raw := jsonb_set(v_raw, '{accept}', to_jsonb(v_accept), true);
  ELSIF v_row.type = 'short' THEN
    SELECT COALESCE(array_agg(x.value #>> '{}'), ARRAY[]::text[])
      INTO v_kw FROM jsonb_array_elements(COALESCE(p_keywords, '[]'::jsonb)) AS x(value);
    IF COALESCE(array_length(v_kw, 1), 0) = 0 THEN RAISE EXCEPTION '简答题至少需要一个关键词'; END IF;
    v_paper := jsonb_set(v_paper, '{keywords}', to_jsonb(v_kw), true);
    v_obj := jsonb_set(v_obj, '{mode}', '"keyword"'::jsonb, true);
    v_obj := jsonb_set(v_obj, '{answer}', to_jsonb(v_kw), true);
    v_raw := jsonb_set(v_raw, '{keywords}', to_jsonb(v_kw), true);
  ELSIF v_row.type = 'code' THEN
    IF p_check IS NULL OR trim(p_check) = '' THEN RAISE EXCEPTION '编程题判分断言不能为空'; END IF;
    SELECT COALESCE(array_agg(x.value #>> '{}'), ARRAY[]::text[])
      INTO v_checks FROM jsonb_array_elements(COALESCE(p_code_checks, '[]'::jsonb)) AS x(value);
    IF COALESCE(array_length(v_checks, 1), 0) = 0 THEN v_checks := ARRAY[trim(p_check)]; END IF;
    v_paper := jsonb_set(v_paper, '{starter}', to_jsonb(COALESCE(p_starter, '')), true);
    v_paper := jsonb_set(v_paper, '{check}', to_jsonb(trim(p_check)), true);
    v_paper := jsonb_set(v_paper, '{codeChecks}', to_jsonb(v_checks), true);
    IF array_length(v_checks, 1) > 1 THEN
      v_obj := jsonb_set(v_obj, '{mode}', '"ratio"'::jsonb, true);
      v_obj := jsonb_set(v_obj, '{answer}', to_jsonb(ARRAY[array_length(v_checks, 1)::text]), true);
    ELSE
      v_obj := jsonb_set(v_obj, '{mode}', '"set"'::jsonb, true);
      v_obj := jsonb_set(v_obj, '{answer}', '["PASS"]'::jsonb, true);
    END IF;
    v_raw := jsonb_set(v_raw, '{starter}', to_jsonb(COALESCE(p_starter, '')), true);
    v_raw := jsonb_set(v_raw, '{check}', to_jsonb(trim(p_check)), true);
    v_raw := jsonb_set(v_raw, '{codeChecks}', to_jsonb(v_checks), true);
  ELSE
    RAISE EXCEPTION '未知题型';
  END IF;

  IF p_level IS NOT NULL AND trim(p_level) <> '' THEN
    v_raw := jsonb_set(v_raw, '{level}', to_jsonb(trim(p_level)), true);
  END IF;
  -- 教师在题库页改难度 = 人工值,同时成为“还原实测值”时的回退目标;
  -- 若只是改题干/答案、没动难度,则保留原来源与人工值不变。
  UPDATE exam_bank
     SET paper_base = v_paper, objective_base = v_obj, raw = v_raw,
         level = COALESCE(NULLIF(trim(p_level), ''), level),
         difficulty = COALESCE(p_difficulty, difficulty),
         manual_difficulty = CASE WHEN p_difficulty IS NOT NULL THEN p_difficulty
                                  ELSE manual_difficulty END,
         difficulty_source = CASE WHEN p_difficulty IS NOT NULL THEN 'manual'
                                  ELSE difficulty_source END,
         objective_id = COALESCE(NULLIF(trim(p_objective_id), ''), objective_id),
         lesson_id = COALESCE(NULLIF(trim(p_lesson_id), ''), lesson_id),
         updated_at = now()
   WHERE id = p_id;

  RETURN jsonb_build_object('id', p_id, 'type', v_row.type,
    'points', v_points, 'mode', v_obj ->> 'mode',
    'difficulty', COALESCE(p_difficulty, v_row.difficulty),
    'source', CASE WHEN p_difficulty IS NOT NULL THEN 'manual' ELSE v_row.difficulty_source END,
    'updatedAt', now());
END $$;
