/**
 * 生成题库难度回填 SQL。
 *
 * 难度值来自 `src/lib/difficulty.ts` 的先验规则(经 export-question-bank.ts 写入
 * docs/question-bank.json),本脚本只负责把它转成一条可执行的 SQL,避免在 SQL 里
 * 复刻一套判档逻辑——那样两处规则迟早会漂移。
 *
 * 用法:node scripts/emit-difficulty-sql.ts   → 生成 docs/exam-difficulty.sql
 */
import fs from 'node:fs';
import path from 'node:path';

interface Row {
  id: string;
  difficulty?: number;
}

const rows = JSON.parse(fs.readFileSync(path.resolve('docs/question-bank.json'), 'utf8')) as Row[];
const pairs: [string, number][] = rows
  .filter((r) => r.difficulty === 1 || r.difficulty === 2 || r.difficulty === 3)
  .map((r) => [r.id, r.difficulty as number]);
if (pairs.length !== rows.length) {
  throw new Error(`有 ${rows.length - pairs.length} 道题缺少难度,请先运行 export-question-bank.ts`);
}

const dist: Record<number, number> = { 1: 0, 2: 0, 3: 0 };
for (const [, d] of pairs) dist[d] += 1;

const sql = `/*
 * 题库难度分档(2026-12)
 *
 * 三档:1 基础 / 2 进阶 / 3 挑战。取值由 src/lib/difficulty.ts 的先验规则给出
 * (认知层级 + 作答方式),回填数据与 docs/question-bank.json 逐题一致。
 *
 * 为什么要独立成列,而不是组卷时用 level+type 现算:
 *  - 教师能在题库管理页改判(先验规则会误判,人工判断优先);
 *  - 组卷要按档位分配配额,列上有索引才能稳定走索引;
 *  - 阶段 4 拿到真实作答数据后,可直接用实测难度覆盖,前端不用改。
 *
 * 单语句迁移,mode=migrate。
 */
ALTER TABLE exam_bank ADD COLUMN IF NOT EXISTS difficulty smallint;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'exam_bank_difficulty_range'
  ) THEN
    ALTER TABLE exam_bank
      ADD CONSTRAINT exam_bank_difficulty_range CHECK (difficulty BETWEEN 1 AND 3);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS exam_bank_type_difficulty_idx
  ON exam_bank (type, difficulty, unit_id);

-- 回填:${pairs.length} 道题(基础 ${dist[1]} / 进阶 ${dist[2]} / 挑战 ${dist[3]})
UPDATE exam_bank b
   SET difficulty = v.d
  FROM jsonb_to_recordset('${JSON.stringify(pairs)}'::jsonb) AS v(id text, d smallint)
 WHERE b.id = v.id;

-- 回填后自检:不应有未标难度的题
SELECT count(*) FILTER (WHERE difficulty IS NULL) AS unlabeled,
       count(*) FILTER (WHERE difficulty = 1) AS easy,
       count(*) FILTER (WHERE difficulty = 2) AS medium,
       count(*) FILTER (WHERE difficulty = 3) AS hard
  FROM exam_bank;
`;

const target = path.resolve('docs/exam-difficulty.sql');
fs.writeFileSync(target, sql, 'utf8');
console.log(`已生成 ${target}:${pairs.length} 题(基础 ${dist[1]} / 进阶 ${dist[2]} / 挑战 ${dist[3]})`);
