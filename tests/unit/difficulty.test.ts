// 难度分档与卷面难度配额:保证「三套卷难度一致」这条结论有测试兜着
// 运行:npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DIFFICULTY_RATIO,
  difficultyMix,
  difficultyQuota,
  estimateDifficulty,
  formatMix,
  type Difficulty,
  type DifficultyMix,
} from '../../src/lib/difficulty.ts';
import { conceptQuestions } from '../../src/data/questions.ts';
import { examQuestions } from '../../src/data/exam-questions.ts';
import { examQuestionsExtra } from '../../src/data/exam-questions-extra.ts';
import { examQuestionsExtra2 } from '../../src/data/exam-questions-extra2.ts';

const pool = [...conceptQuestions, ...examQuestions, ...examQuestionsExtra, ...examQuestionsExtra2] as {
  id: string;
  type: string;
  level?: string;
}[];

test('难度随认知层级单调不降', () => {
  const order = ['remember', 'understand', 'apply', 'analyze'];
  for (const type of ['choice', 'truefalse', 'fill', 'multi', 'short', 'code']) {
    const scores = order.map((level) => estimateDifficulty({ type, level }).score);
    for (let i = 1; i < scores.length; i += 1) {
      assert.ok(scores[i] >= scores[i - 1], `${type} 的层级难度出现倒挂:${order.join(' < ')}`);
    }
  }
});

test('同层级下作答负担越重,难度不低于更轻的题型', () => {
  const ladder = ['truefalse', 'choice', 'fill', 'multi', 'short', 'code'];
  for (const level of ['remember', 'understand', 'apply', 'analyze']) {
    const scores = ladder.map((type) => estimateDifficulty({ type, level }).score);
    for (let i = 1; i < scores.length; i += 1) {
      assert.ok(scores[i] >= scores[i - 1], `${level} 下题型难度倒挂:${ladder.join(' < ')}`);
    }
  }
});

test('题库每道题都能分档,且三档都有量', () => {
  for (const q of pool) {
    const { difficulty, reason } = estimateDifficulty(q);
    assert.ok([1, 2, 3].includes(difficulty), `${q.id} 难度越界:${difficulty}`);
    assert.ok(reason.length > 0, `${q.id} 缺少难度理由`);
  }
  const mix = difficultyMix(pool);
  for (const d of [1, 2, 3] as const) {
    assert.ok(mix[d] >= 20, `题库「${formatMix(mix)}」中第 ${d} 档只有 ${mix[d]} 题,不足以分层抽题`);
  }
  assert.equal(mix[1] + mix[2] + mix[3], pool.length);
});

test('配额之和等于题量,且不超过各档容量', () => {
  const capacity: DifficultyMix = { 1: 10, 2: 20, 3: 6 };
  for (const count of [1, 3, 5, 10, 20, 30]) {
    const quota = difficultyQuota(count, capacity);
    const sum = quota[1] + quota[2] + quota[3];
    assert.equal(sum, count, `题量 ${count} 的配额合计应为 ${count},实际 ${sum}`);
    for (const d of [1, 2, 3] as const) {
      assert.ok(quota[d] >= 0, `配额出现负数:${JSON.stringify(quota)}`);
      assert.ok(quota[d] <= capacity[d], `题量 ${count} 的第 ${d} 档配额 ${quota[d]} 超过容量 ${capacity[d]}`);
    }
  }
});

test('容量不足时按容量封顶,不虚报', () => {
  const capacity: DifficultyMix = { 1: 0, 2: 3, 3: 1 };
  const quota = difficultyQuota(10, capacity);
  assert.equal(quota[1], 0, '容量为 0 的档不应分到题');
  assert.equal(quota[3], 1);
  assert.equal(quota[2], 3);
});

test('默认配题(20/10/10/5/0/4、3 套)的难度配额与线上组卷结果一致', () => {
  // 容量 = 题库各档题数(不按套数折算),取自 2026-12 实际题库快照
  const capacities: Record<string, DifficultyMix> = {
    choice: { 1: 33, 2: 55, 3: 0 },
    truefalse: { 1: 16, 2: 20, 3: 0 },
    multi: { 1: 0, 2: 23, 3: 38 },
    fill: { 1: 26, 2: 22, 3: 2 },
    code: { 1: 0, 2: 0, 3: 40 },
  };
  const plan: Record<string, number> = { choice: 20, truefalse: 10, multi: 10, fill: 5, code: 4 };
  const total: DifficultyMix = { 1: 0, 2: 0, 3: 0 };
  for (const [type, count] of Object.entries(plan)) {
    const quota = difficultyQuota(count, capacities[type]);
    for (const d of [1, 2, 3] as const) total[d] += quota[d];
  }
  // exam_build_variants 在线上对同一份题库返回 difficultyPlan = 12 / 28 / 9
  assert.deepEqual(total, { 1: 12, 2: 28, 3: 9 } satisfies DifficultyMix);
});

test('SQL 组卷函数里的难度配比与前端常量一致(防止两端漂移)', () => {
  const sql = readFileSync(new URL('../../docs/exam-build-variants-v3.sql', import.meta.url), 'utf8');
  const match = sql.match(/v_ratio numeric\[\] := ARRAY\[([\d.]+),\s*([\d.]+),\s*([\d.]+)\]/);
  assert.ok(match, '组卷函数里找不到 v_ratio 定义');
  const sqlRatio = [Number(match![1]), Number(match![2]), Number(match![3])];
  const expected = [DIFFICULTY_RATIO[1], DIFFICULTY_RATIO[2], DIFFICULTY_RATIO[3]];
  assert.deepEqual(sqlRatio, expected, 'SQL 与 difficulty.ts 的难度配比不一致');

  // 组卷函数必须真的按难度分档抽题,否则配额只是摆设
  assert.ok(sql.includes('difficulty = v_d'), '组卷函数没有按 difficulty 过滤');
  assert.ok(sql.includes("'mix', v_mix"), '组卷函数没有把实际难度构成落库');
});

test('难度标签可读', () => {
  assert.equal(formatMix({ 1: 12, 2: 28, 3: 9 }), '基础 12 · 进阶 28 · 挑战 9');
});
