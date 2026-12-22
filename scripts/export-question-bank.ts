/**
 * 把前端题库导出为可在数据库组卷时直接使用的 JSON。
 *
 * 每一行包含：
 *  - paper_base     : 下发给学生的题目快照（不含 points，点数由组卷 RPC 按题型写入）
 *  - objective_base : 教师端判分规则（同样不含 points）
 *  - raw            : 原始题目，仅供审计/迁移，不参与判分
 *
 * 这样 SQL 组卷函数只需复制 JSON 子对象并写一个 points 字段，
 * 不必在 SQL 里复刻 splitCheckPoints 等前端逻辑，避免两端行为漂移。
 *
 * 注意:此脚本只用于首次导入/全量重建。题库管理页上线后,exam_bank 表是运行时权威;
 * 重新导入会覆盖教师在页面上做的修改,除非确实要回滚到源码题库,否则不要重复执行。
 */
import fs from 'node:fs';
import path from 'node:path';
import { conceptQuestions } from '../src/data/questions.ts';
import { examQuestions } from '../src/data/exam-questions.ts';
import { examQuestionsExtra } from '../src/data/exam-questions-extra.ts';
import { examQuestionsExtra2 } from '../src/data/exam-questions-extra2.ts';
import { examQuestionsExtra3 } from '../src/data/exam-questions-extra3.ts';
import { examQuestionsExtra4 } from '../src/data/exam-questions-extra4.ts';
import { splitCheckPoints } from '../src/lib/check-points.ts';
import { estimateDifficulty } from '../src/lib/difficulty.ts';

const all = [
  ...conceptQuestions,
  ...examQuestions,
  ...examQuestionsExtra,
  ...examQuestionsExtra2,
  ...examQuestionsExtra3,
  ...examQuestionsExtra4,
];

const rows = all.map((question) => {
  const q = question as any;
  const type = String(q.type);
  const difficulty = estimateDifficulty({ type, level: q.level });
  const paperBase: Record<string, unknown> = {
    id: q.id,
    type,
    prompt: q.prompt,
  };
  if (q.options) paperBase.options = q.options;
  if (q.accept) paperBase.accept = [...q.accept];
  if (q.keywords) paperBase.keywords = [...q.keywords];
  if (q.starter) paperBase.starter = q.starter;
  if (q.check) {
    paperBase.check = q.check;
    const checkPoints = splitCheckPoints(q.check);
    if (checkPoints.length > 1) paperBase.codeChecks = checkPoints;
  }

  const objective: Record<string, unknown> = {
    mode: 'set',
    answer: [...(q.answer ?? [])],
  };
  if (type === 'fill') {
    objective.mode = 'any';
    objective.answer = [...(q.accept ?? q.answer ?? [])];
  } else if (type === 'short') {
    objective.mode = 'keyword';
    objective.answer = [...(q.keywords ?? q.answer ?? [])];
  } else if (type === 'code') {
    const checkPoints = splitCheckPoints(q.check);
    if (checkPoints.length > 1) {
      objective.mode = 'ratio';
      objective.answer = [String(checkPoints.length)];
    } else {
      objective.mode = 'set';
      objective.answer = ['PASS'];
    }
  }

  return {
    id: q.id,
    unit_id: q.unitId ?? '',
    lesson_id: q.lessonId ?? '',
    type,
    objective_id: q.objectiveId ?? null,
    level: q.level ?? null,
    // 难度三档(1 基础 / 2 进阶 / 3 挑战),由 difficulty.ts 的先验规则推出;
    // 入库后以数据库中的值为准,教师可在题库管理页改判。
    difficulty: difficulty.difficulty,
    difficulty_reason: difficulty.reason,
    paper_base: paperBase,
    objective_base: objective,
    raw: q,
  };
});

const ids = new Set<string>();
for (const row of rows) {
  if (ids.has(row.id)) throw new Error(`题库出现重复题号: ${row.id}`);
  ids.add(row.id);
}

const target = path.resolve('docs/question-bank.json');
fs.writeFileSync(target, `${JSON.stringify(rows, null, 2)}\n`, 'utf8');

// 云端导入用的小块：只保留组卷必需字段，且每个文件缩进换行，便于逐块读取与写入。
const chunkDir = path.resolve('docs/question-bank-chunks');
fs.mkdirSync(chunkDir, { recursive: true });
for (const file of fs.readdirSync(chunkDir)) {
  if (file.endsWith('.json')) fs.unlinkSync(path.join(chunkDir, file));
}
const CHUNK = 20;
for (let i = 0; i < rows.length; i += CHUNK) {
  const slice = rows.slice(i, i + CHUNK).map(({ raw: _raw, ...row }) => row);
  const file = path.join(chunkDir, `chunk-${String(i / CHUNK + 1).padStart(2, '0')}.json`);
  fs.writeFileSync(file, `${JSON.stringify(slice, null, 2)}\n`, 'utf8');
}
console.log(`已导出 ${rows.length} 道题 -> ${target}；导入分块 ${Math.ceil(rows.length / CHUNK)} 个 -> ${chunkDir}`);
