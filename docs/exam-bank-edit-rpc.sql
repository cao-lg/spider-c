/*
 * 题库管理页服务端接口。
 * exam_bank 已开启 RLS 且未对客户端开放策略,所有读写走 SECURITY DEFINER RPC,
 * 函数内部统一校验 teacher_roles,学生无法绕过前端调用。
 * 单语句迁移,mode=migrate。
 */
CREATE OR REPLACE FUNCTION exam_bank_list(
  p_type text, p_unit text, p_keyword text, p_limit integer, p_offset integer,
  p_difficulty integer DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_uid text; v_total integer; v_items jsonb;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION '请先登录后再操作';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id = v_uid) THEN
    RAISE EXCEPTION '仅教师可管理题库';
  END IF;
  p_limit := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
  p_offset := GREATEST(COALESCE(p_offset, 0), 0);

  SELECT count(*) INTO v_total
    FROM exam_bank
   WHERE (p_type IS NULL OR p_type = '' OR type = p_type)
     AND (p_unit IS NULL OR p_unit = '' OR unit_id = p_unit)
     AND (p_difficulty IS NULL OR difficulty = p_difficulty)
     AND (p_keyword IS NULL OR p_keyword = '' OR id ILIKE '%' || p_keyword || '%'
          OR paper_base ->> 'prompt' ILIKE '%' || p_keyword || '%');

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', t.id, 'unitId', t.unit_id, 'lessonId', t.lesson_id, 'type', t.type,
    'objectiveId', t.objective_id, 'level', t.level, 'difficulty', t.difficulty,
    'difficultySource', t.difficulty_source, 'manualDifficulty', t.manual_difficulty,
    'paperBase', t.paper_base, 'objectiveBase', t.objective_base
  ) ORDER BY t.id), '[]'::jsonb) INTO v_items
  FROM (
    SELECT * FROM exam_bank
     WHERE (p_type IS NULL OR p_type = '' OR type = p_type)
       AND (p_unit IS NULL OR p_unit = '' OR unit_id = p_unit)
       AND (p_difficulty IS NULL OR difficulty = p_difficulty)
       AND (p_keyword IS NULL OR p_keyword = '' OR id ILIKE '%' || p_keyword || '%'
            OR paper_base ->> 'prompt' ILIKE '%' || p_keyword || '%')
     ORDER BY id LIMIT p_limit OFFSET p_offset
  ) AS t;

  RETURN jsonb_build_object('total', v_total, 'items', v_items);
END $$;
