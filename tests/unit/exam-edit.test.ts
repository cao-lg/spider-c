import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EDIT_TYPE_CN, EDIT_TYPE_ORDER, FALLBACK_POINTS, defaultPointsForType, questionMeta, summarizePaper,
} from '../../src/lib/exam-edit.ts';
import type { ExamQuestion } from '../../src/lib/exam-data.ts';

const q = (id: string, type: ExamQuestion['type'], points: number): ExamQuestion => ({
  id, type, points, prompt: '题干',
});

test('改题辅助:六种题型标签齐全,兜底分值与数据库 CASE 一致', () => {
  assert.deepEqual(EDIT_TYPE_ORDER, ['choice', 'truefalse', 'multi', 'fill', 'short', 'code']);
  for (const t of EDIT_TYPE_ORDER) assert.ok(EDIT_TYPE_CN[t]);
  assert.deepEqual(FALLBACK_POINTS, { choice: 1, truefalse: 1, multi: 2, fill: 2, short: 10, code: 10 });
});

test('默认分值:沿用同题型在卷面中最常用的分值', () => {
  const paper: ExamQuestion[] = [q('a', 'choice', 1), q('b', 'choice', 1), q('c', 'choice', 3), q('d', 'code', 10)];
  assert.equal(defaultPointsForType(paper, 'choice'), 1);
  assert.equal(defaultPointsForType(paper, 'code'), 10);
  // 卷面没有该题型时退回兜底
  assert.equal(defaultPointsForType(paper, 'fill'), 2);
  assert.equal(defaultPointsForType([], 'short'), 10);
});

test('题干元信息:可查到单元、知识点与难度', () => {
  const meta = questionMeta('exm-z3-u1-c01');
  assert.ok(meta);
  assert.equal(meta.unitId, 'unit-1');
  assert.match(meta.unitLabel, /单元1/);
  assert.equal(meta.objectiveId, '01-environment-1');
  assert.ok(meta.objectiveText.length > 0);
  assert.ok(meta.difficulty === 1 || meta.difficulty === 2 || meta.difficulty === 3);
  assert.ok(meta.difficultyLabel.length > 0);
  // 线上旧题/不存在的题不抛错
  assert.equal(questionMeta('__not_exists__'), null);
});

test('卷面汇总:题数、满分与难度构成', () => {
  const paper: ExamQuestion[] = [q('exm-z3-u1-c01', 'choice', 1), q('exm-z3-u1-t01', 'truefalse', 2), q('exm-01-m1', 'multi', 2)];
  const sum = summarizePaper(paper);
  assert.equal(sum.count, 3);
  assert.equal(sum.totalPoints, 5);
  assert.equal(sum.mix[1] + sum.mix[2] + sum.mix[3], 3);
  assert.deepEqual(summarizePaper([]), { count: 0, totalPoints: 0, mix: { 1: 0, 2: 0, 3: 0 } });
});
