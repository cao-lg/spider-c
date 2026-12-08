// 实测题目分析:阈值口径与 SQL 实现的漂移守卫
// 运行:npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  D_TOP_RATIO, MIN_N_D, MIN_N_P, P_ADVANCED, P_BASE,
  dReady, discriminationLabel, formatD, formatRate, pReady, pToDifficulty,
} from '../../src/lib/item-analysis.ts';

const sql = readFileSync(new URL('../../docs/exam-item-analysis.sql', import.meta.url), 'utf8');

test('p 值映射成难度:门槛处归低难度一侧', () => {
  assert.equal(pToDifficulty(1), 1);
  assert.equal(pToDifficulty(0.75), 1);
  assert.equal(pToDifficulty(0.7499), 2);
  assert.equal(pToDifficulty(0.4), 2);
  assert.equal(pToDifficulty(0.3999), 3);
  assert.equal(pToDifficulty(0), 3);
  // 非数字不应当崩溃,给中间档并等待人工复核
  assert.equal(pToDifficulty(Number.NaN), 2);
});

test('样本门槛:p 值 10 份、D 值 20 份', () => {
  assert.equal(MIN_N_P, 10);
  assert.equal(MIN_N_D, 20);
  assert.equal(pReady(9), false);
  assert.equal(pReady(10), true);
  assert.equal(dReady(19), false);
  assert.equal(dReady(20), true);
});

test('区分度判读与格式化:样本不足不显示数字', () => {
  assert.equal(discriminationLabel(null), '样本不足');
  assert.equal(discriminationLabel(undefined), '样本不足');
  assert.equal(discriminationLabel(0.45), '很好');
  assert.equal(discriminationLabel(0.35), '良好');
  assert.equal(discriminationLabel(0.25), '尚可');
  assert.equal(discriminationLabel(0.1), '偏低');
  assert.equal(formatRate(null), '—');
  assert.equal(formatRate(0.8333), '83%');
  assert.equal(formatD(null), '—');
  assert.equal(formatD(0.7), '0.70');
});

test('SQL 与 TS 的阈值不能漂移', () => {
  // 读取统计(建议难度)
  assert.ok(sql.includes(`s.n >= ${MIN_N_P} AND s.p IS NOT NULL`), 'SQL 建议难度样本门槛与 MIN_N_P 不一致');
  assert.ok(sql.includes(`s.p >= ${P_BASE.toFixed(2)}`), 'SQL 基础档门槛与 P_BASE 不一致');
  assert.ok(sql.includes(`s.p >= ${P_ADVANCED.toFixed(2)}`), 'SQL 进阶档门槛与 P_ADVANCED 不一致');
  // 写回难度
  assert.ok(sql.includes(`v_rec.p >= ${P_BASE.toFixed(2)}`), 'SQL 应用难度基础档门槛漂移');
  assert.ok(sql.includes(`v_rec.p >= ${P_ADVANCED.toFixed(2)}`), 'SQL 应用难度进阶档门槛漂移');
  assert.ok(sql.includes(`v_min := GREATEST(1, LEAST(100, COALESCE(p_min_n, ${MIN_N_P})))`), 'SQL 默认最小样本数漂移');
  // 高低分组
  assert.ok(sql.includes(`n >= ${MIN_N_D} AND rn_desc <= ceil(n * ${D_TOP_RATIO})`), 'SQL D 值样本门槛或分组比例漂移');
  assert.ok(sql.includes(`n >= ${MIN_N_D} AND rn_asc  <= ceil(n * ${D_TOP_RATIO})`), 'SQL 低分组门槛漂移');
});

test('SQL 判分支持四种 mode,且 set 比较的括号不能丢', () => {
  // any / keyword / ratio 是显式分支,set 作为 ELSE 兜底
  for (const mode of ["'any'", "'keyword'", "'ratio'"]) {
    assert.ok(sql.includes(`v_mode = ${mode}`), `SQL 缺少 ${mode} 判分分支`);
  }
  assert.ok(sql.includes("IF jsonb_typeof((p_rule->'answer')) = 'array'"), 'SQL 缺少 set 判分兜底分支');
  // Postgres 里 -> 与 @> 同优先级且左结合,不写括号会被解析成
  // (p_given @> p_rule) -> 'answer',运行时报 "operator does not exist: boolean -> unknown"。
  assert.ok(
    sql.includes("(p_rule->'answer') @> p_given AND p_given @> (p_rule->'answer')"),
    'set 判分的 @> 两侧必须给 (p_rule->\'answer\') 加括号',
  );
});

test('实测难度不会覆盖人工基线', () => {
  assert.ok(
    sql.includes('manual_difficulty = COALESCE(manual_difficulty, difficulty)'),
    '应用实测难度时必须保留人工基线',
  );
  assert.ok(
    sql.includes("difficulty = manual_difficulty"),
    '还原时必须从人工基线取值',
  );
  assert.ok(
    sql.includes("WHERE difficulty_source = 'measured' AND manual_difficulty IS NOT NULL"),
    '还原只能作用于实测改判过的题',
  );
});
