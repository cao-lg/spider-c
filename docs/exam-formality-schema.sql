/*
 * 考试系统正式化 · 阶段 0 数据模型扩展（2026-12）
 *
 * 全部 ADD COLUMN IF NOT EXISTS / CREATE TABLE IF NOT EXISTS，可重复执行。
 * 只加列加表，不改既有判分口径、不删任何数据、不动既有 exams.kind（线上 6 场均为 'exam'）。
 * 每条语句单独执行，mode=migrate；应用 wbapp_pIWtA1s824YYLh2DRPG7Ck。
 *
 * 字段落位说明：
 * - 计划中的 exam_kind 独立新增（comp/final），不复用旧的 kind，避免语义冲突。
 * - paper_mode: 'ABC' / 'single'，决定 exam_start 分卷逻辑。
 * - reveal_mode: 'after_submit' / 'scheduled' / 'never'，控制 exam_feedback 公布范围。
 * - exam_sessions.attempts 已存在（默认 1，教师 reset 时 +1）作为"已用次数"；
 *   attempt_granted_by 存教师补考授权人，配合 max_attempts 在 exam_start 校验。
 * - exam_proctor_events 为 server-only 日志表：开 RLS、不建 policy、不 grant 给
 *   anon/authenticated，仅通过 SECURITY DEFINER RPC 写入与教师读取。
 */

-- ① exams：场次制度字段 -----------------------------------------------------
ALTER TABLE public.exams ADD COLUMN IF NOT EXISTS pass_pct smallint NOT NULL DEFAULT 60;
ALTER TABLE public.exams ADD COLUMN IF NOT EXISTS exam_kind text NOT NULL DEFAULT 'comp';
ALTER TABLE public.exams ADD COLUMN IF NOT EXISTS reveal_mode text NOT NULL DEFAULT 'after_submit';
ALTER TABLE public.exams ADD COLUMN IF NOT EXISTS reveal_at timestamptz;
ALTER TABLE public.exams ADD COLUMN IF NOT EXISTS anti_cheat jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.exams ADD COLUMN IF NOT EXISTS paper_mode text NOT NULL DEFAULT 'ABC';
ALTER TABLE public.exams ADD COLUMN IF NOT EXISTS sections jsonb;

-- ② exam_sessions：监考与分卷字段 -------------------------------------------
ALTER TABLE public.exam_sessions ADD COLUMN IF NOT EXISTS tab_switches integer NOT NULL DEFAULT 0;
ALTER TABLE public.exam_sessions ADD COLUMN IF NOT EXISTS auto_submitted boolean NOT NULL DEFAULT false;
ALTER TABLE public.exam_sessions ADD COLUMN IF NOT EXISTS variant text;
ALTER TABLE public.exam_sessions ADD COLUMN IF NOT EXISTS variant_index integer;
ALTER TABLE public.exam_sessions ADD COLUMN IF NOT EXISTS attempt_granted_by text;

-- ③ exam_submissions：成绩交付字段 -----------------------------------------
ALTER TABLE public.exam_submissions ADD COLUMN IF NOT EXISTS pass boolean;
ALTER TABLE public.exam_submissions ADD COLUMN IF NOT EXISTS variant text;
ALTER TABLE public.exam_submissions ADD COLUMN IF NOT EXISTS auto_submitted boolean NOT NULL DEFAULT false;
ALTER TABLE public.exam_submissions ADD COLUMN IF NOT EXISTS retake_authorized_by text;

-- ④ 教师处置事件表（server-only） -------------------------------------------
CREATE TABLE IF NOT EXISTS public.exam_proctor_events (
  id          bigserial PRIMARY KEY,
  exam_id     bigint      NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  owner_id    text,                       -- 涉事学生；全体广播时为 null
  kind        text        NOT NULL,       -- force_submit / extend / broadcast / reset / grant / end / auto_submit
  detail      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  actor       text        NOT NULL,       -- 操作教师 uid；自动交卷为 'system'
  created_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.exam_proctor_events ENABLE ROW LEVEL SECURITY;
-- 刻意不建 policy、不 GRANT 给 anon/authenticated：仅 SECURITY DEFINER RPC 可读写。
CREATE INDEX IF NOT EXISTS idx_proctor_events_exam ON public.exam_proctor_events (exam_id, created_at DESC);

-- ⑤ 旧场次回填（默认值已覆盖，这里仅统一口径，幂等） -----------------------
UPDATE public.exams SET pass_pct=60, exam_kind='comp', reveal_mode='after_submit', paper_mode='ABC'
 WHERE pass_pct IS NULL OR exam_kind IS NULL OR reveal_mode IS NULL OR paper_mode IS NULL;
