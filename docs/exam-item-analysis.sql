/*
 * 实测题目分析 —— 正确率(p 值) / 区分度(D 值) / 用实测值改判难度
 *
 * 执行方式:每条语句单独用 mode=migrate 执行(网关按单条语句限制体积)。
 *
 * 口径(与 src/lib/item-analysis.ts 保持一致):
 *   · 每题得分率 = sum(该题得分 / 该题满分) / 作答人数;四种判分 mode 与
 *     submit_exam 完全一致,不另写一套。
 *   · p 值 = 平均得分率,越高越容易;需要 n ≥ 10 才显示。
 *   · D 值 = 总分前 27% 学生的平均得分率 − 后 27% 学生的平均得分率;
 *     需要 n ≥ 20 才计算。n < 20 时 D 存 NULL,界面显示「样本不足」。
 *   · p → 难度:p ≥ 0.75 基础 / 0.40 ≤ p < 0.75 进阶 / p < 0.40 挑战。
 *   · 实测难度只改写 exam_bank.difficulty 这一“生效值”;
 *     manual_difficulty 保存教师人工值,随时可还原,不会被实测覆盖。
 *
 * 统计只读取 graded = true 且已交卷的记录,不改任何学生数据。
 */

-- ① 新增列:生效难度的来源与可还原的人工值 -------------------------------
ALTER TABLE exam_bank ADD COLUMN IF NOT EXISTS difficulty_source text NOT NULL DEFAULT 'prior';

ALTER TABLE exam_bank ADD COLUMN IF NOT EXISTS manual_difficulty smallint;

UPDATE exam_bank SET manual_difficulty = difficulty WHERE manual_difficulty IS NULL;

-- ② 单题得分率:与 submit_exam / exam_feedback 同一判分口径 ---------------
CREATE OR REPLACE FUNCTION exam_item_earned_ratio(p_rule jsonb, p_given jsonb)
RETURNS numeric LANGUAGE plpgsql IMMUTABLE SET search_path = public AS $$
DECLARE
  v_points numeric;
  v_mode text;
  v_player text;
  v_expected numeric;
  v_m text[];
  v_k numeric;
  v_n numeric;
  v_ratio numeric := 0;
BEGIN
  IF p_rule IS NULL OR p_given IS NULL OR jsonb_typeof(p_given) <> 'array'
     OR jsonb_array_length(p_given) = 0 THEN
    RETURN 0;
  END IF;

  v_points := COALESCE(NULLIF(p_rule->>'points', '')::numeric, 0);
  IF v_points <= 0 THEN RETURN 0; END IF;

  v_mode := COALESCE(p_rule->>'mode', 'set');
  v_player := COALESCE(p_given->>0, '');

  IF v_mode = 'any' THEN
    IF lower(trim(v_player)) = ANY (
      SELECT lower(trim(e.value #>> '{}')) FROM jsonb_array_elements(p_rule->'answer') AS e
    ) THEN v_ratio := 1; END IF;

  ELSIF v_mode = 'keyword' THEN
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_rule->'answer') AS e
      WHERE position(lower(e.value #>> '{}') in lower(v_player)) > 0
    ) THEN v_ratio := 1; END IF;

  ELSIF v_mode = 'ratio' THEN
    v_m := regexp_match(v_player, '(PASS:)?([0-9]+)\s*/\s*([0-9]+)', 'i');
    IF v_m IS NOT NULL THEN
      v_k := COALESCE(v_m[2]::numeric, 0);
      v_n := COALESCE(v_m[3]::numeric, 0);
      v_expected := GREATEST(1, COALESCE(NULLIF(p_rule->'answer'->>0, '')::numeric, v_n));
      IF v_n > 0 THEN v_ratio := LEAST(1::numeric, v_k / GREATEST(v_n, v_expected)); END IF;
    END IF;

  ELSE
    -- 必须给 (p_rule->'answer') 加括号:-> 与 @> 同优先级且左结合,
    -- 写成 p_given @> p_rule->'answer' 会被解析成 (p_given @> p_rule) -> 'answer',
    -- 在 boolean 上做 -> 直接报 "operator does not exist: boolean -> unknown"。
    IF jsonb_typeof((p_rule->'answer')) = 'array'
       AND (p_rule->'answer') @> p_given AND p_given @> (p_rule->'answer') THEN
      v_ratio := 1;
    END IF;
  END IF;

  RETURN round(v_ratio, 4);
END $$;

-- ③ 统计结果表(RLS 开启且不建策略:只有 SECURITY DEFINER RPC 能读写) -------
CREATE TABLE IF NOT EXISTS exam_item_stats (
  question_id text PRIMARY KEY,
  unit_id text,
  type text,
  n integer NOT NULL DEFAULT 0,
  full_count integer NOT NULL DEFAULT 0,
  p numeric(6,4),
  full_rate numeric(6,4),
  d numeric(6,4),
  exam_count integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE exam_item_stats ENABLE ROW LEVEL SECURITY;

-- ④ 全量重算(教师) -------------------------------------------------------
CREATE OR REPLACE FUNCTION exam_item_stats_refresh()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text;
  v_items int := 0;
  v_subs int := 0;
  v_ready int := 0;
  v_dready int := 0;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION '请先登录后再操作';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id = v_uid) THEN
    RAISE EXCEPTION '仅教师可查看题目分析';
  END IF;

  WITH per AS (
    SELECT s.id AS sub_id,
           s.exam_id,
           a.key AS qid,
           exam_item_earned_ratio(k.objective -> a.key, a.value) AS ratio,
           CASE WHEN COALESCE(k.total_score, 0) > 0
                THEN s.score / k.total_score ELSE 0 END AS total_ratio
      FROM exam_submissions s
      JOIN exam_keys k ON k.exam_id = s.exam_id
      CROSS JOIN LATERAL jsonb_each(s.answers) AS a(key, value)
     WHERE s.graded = true AND s.submitted_at IS NOT NULL
  ),
  base AS (
    SELECT qid,
           count(*) AS n,
           avg(ratio) AS p,
           sum(CASE WHEN ratio >= 0.999 THEN 1 ELSE 0 END) AS full_count,
           count(DISTINCT exam_id) AS exam_count
      FROM per GROUP BY qid
  ),
  ranked AS (
    SELECT qid, ratio, sub_id,
           row_number() OVER (PARTITION BY qid ORDER BY total_ratio DESC, sub_id) AS rn_desc,
           row_number() OVER (PARTITION BY qid ORDER BY total_ratio ASC, sub_id) AS rn_asc,
           count(*) OVER (PARTITION BY qid) AS n
      FROM per
  ),
  grp AS (
    SELECT qid,
           avg(ratio) FILTER (WHERE n >= 20 AND rn_desc <= ceil(n * 0.27)::int) AS p_upper,
           avg(ratio) FILTER (WHERE n >= 20 AND rn_asc  <= ceil(n * 0.27)::int) AS p_lower
      FROM ranked GROUP BY qid
  ),
  merged AS (
    SELECT b.qid, b.n, b.p, b.full_count, b.exam_count,
           CASE WHEN g.p_upper IS NOT NULL AND g.p_lower IS NOT NULL
                THEN round(g.p_upper - g.p_lower, 4) END AS d
      FROM base b JOIN grp g ON g.qid = b.qid
  ),
  upsert AS (
    INSERT INTO exam_item_stats
      (question_id, unit_id, type, n, full_count, p, full_rate, d, exam_count, updated_at)
    SELECT m.qid, bk.unit_id, bk.type, m.n::int, m.full_count::int,
           round(m.p, 4), round(m.full_count::numeric / m.n, 4), m.d, m.exam_count::int, now()
      FROM merged m LEFT JOIN exam_bank bk ON bk.id = m.qid
    ON CONFLICT (question_id) DO UPDATE SET
      unit_id = EXCLUDED.unit_id, type = EXCLUDED.type,
      n = EXCLUDED.n, full_count = EXCLUDED.full_count,
      p = EXCLUDED.p, full_rate = EXCLUDED.full_rate,
      d = EXCLUDED.d, exam_count = EXCLUDED.exam_count, updated_at = now()
    RETURNING 1
  )
  SELECT count(*) INTO v_items FROM upsert;

  -- 清掉已无作答的旧统计,避免教师看到“僵尸数据”
  DELETE FROM exam_item_stats s
   WHERE NOT EXISTS (
     SELECT 1 FROM exam_submissions x
      WHERE x.graded = true AND x.submitted_at IS NOT NULL AND x.answers ? s.question_id
   );

  SELECT count(*) INTO v_subs FROM exam_submissions WHERE graded = true AND submitted_at IS NOT NULL;
  SELECT count(*) INTO v_ready FROM exam_item_stats WHERE n >= 10;
  SELECT count(*) INTO v_dready FROM exam_item_stats WHERE n >= 20;

  RETURN jsonb_build_object(
    'items', v_items,
    'submissions', v_subs,
    'pReady', v_ready,
    'dReady', v_dready,
    'updatedAt', now()
  );
END $$;

-- ⑤ 读取统计(教师) -------------------------------------------------------
CREATE OR REPLACE FUNCTION exam_item_stats_list()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text;
  v_items jsonb;
  v_subs int;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION '请先登录后再操作';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id = v_uid) THEN
    RAISE EXCEPTION '仅教师可查看题目分析';
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', s.question_id,
    'type', COALESCE(s.type, b.type),
    'unitId', s.unit_id,
    'difficulty', b.difficulty,
    'manualDifficulty', b.manual_difficulty,
    'source', b.difficulty_source,
    'n', s.n,
    'p', s.p,
    'fullRate', s.full_rate,
    'd', s.d,
    'examCount', s.exam_count,
    'suggest', CASE WHEN s.n >= 10 AND s.p IS NOT NULL
                    THEN CASE WHEN s.p >= 0.75 THEN 1 WHEN s.p >= 0.40 THEN 2 ELSE 3 END END,
    'prompt', left(COALESCE(b.paper_base->>'prompt', ''), 90)
  ) ORDER BY s.n DESC, s.question_id), '[]'::jsonb)
    INTO v_items
    FROM exam_item_stats s LEFT JOIN exam_bank b ON b.id = s.question_id;

  SELECT count(*) INTO v_subs FROM exam_submissions WHERE graded = true AND submitted_at IS NOT NULL;

  RETURN jsonb_build_object('items', v_items, 'submissions', v_subs, 'updatedAt', now());
END $$;

-- ⑥ 把实测难度写回生效值(教师)。默认 preview=true,只看不改 ---------------
CREATE OR REPLACE FUNCTION exam_item_difficulty_apply(
  p_question_id text DEFAULT NULL,
  p_min_n integer DEFAULT 10,
  p_preview boolean DEFAULT true
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text;
  v_min int;
  v_rec record;
  v_new int;
  v_eligible int := 0;
  v_changed int := 0;
  v_rows jsonb := '[]'::jsonb;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION '请先登录后再操作';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id = v_uid) THEN
    RAISE EXCEPTION '仅教师可改判难度';
  END IF;
  v_min := GREATEST(1, LEAST(100, COALESCE(p_min_n, 10)));

  FOR v_rec IN
    SELECT s.question_id, s.n, s.p, b.difficulty, b.manual_difficulty
      FROM exam_item_stats s JOIN exam_bank b ON b.id = s.question_id
     WHERE s.n >= v_min AND s.p IS NOT NULL
       AND (p_question_id IS NULL OR p_question_id = '' OR s.question_id = p_question_id)
     ORDER BY s.question_id
  LOOP
    v_eligible := v_eligible + 1;
    v_new := CASE WHEN v_rec.p >= 0.75 THEN 1 WHEN v_rec.p >= 0.40 THEN 2 ELSE 3 END;
    IF v_new IS DISTINCT FROM v_rec.difficulty THEN v_changed := v_changed + 1; END IF;

    v_rows := v_rows || jsonb_build_array(jsonb_build_object(
      'id', v_rec.question_id, 'n', v_rec.n, 'p', v_rec.p,
      'from', v_rec.difficulty, 'to', v_new,
      'changed', v_new IS DISTINCT FROM v_rec.difficulty
    ));

    IF NOT COALESCE(p_preview, true) THEN
      UPDATE exam_bank
         SET difficulty = v_new,
             manual_difficulty = COALESCE(manual_difficulty, difficulty),
             difficulty_source = 'measured',
             updated_at = now()
       WHERE id = v_rec.question_id;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'preview', COALESCE(p_preview, true), 'minN', v_min,
    'eligible', v_eligible, 'changed', v_changed, 'rows', v_rows
  );
END $$;

-- ⑦ 还原教师人工难度(教师) -----------------------------------------------
CREATE OR REPLACE FUNCTION exam_item_difficulty_revert()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid text;
  v_restored int := 0;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL OR v_uid = '' OR v_uid = 'anon' OR v_uid = 'anonymous' THEN
    RAISE EXCEPTION '请先登录后再操作';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM teacher_roles WHERE owner_id = v_uid) THEN
    RAISE EXCEPTION '仅教师可改判难度';
  END IF;

  WITH done AS (
    UPDATE exam_bank
       SET difficulty = manual_difficulty,
           difficulty_source = 'manual',
           updated_at = now()
     WHERE difficulty_source = 'measured' AND manual_difficulty IS NOT NULL
    RETURNING 1
  )
  SELECT count(*) INTO v_restored FROM done;

  RETURN jsonb_build_object('restored', v_restored);
END $$;
