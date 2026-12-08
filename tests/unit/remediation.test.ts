// 自适应补救推荐测试
//
// 守住四条教学口径:
//   1. 只推有证据没学会的目标(未消除错题 / 正确率缺口),不打扰已达成和未评估目标;
//   2. 变式必须是同目标、排除未消除错题,且优先没做过的题;
//   3. 错得严重时不加难度,错得轻时允许挑战题迁移;
//   4. 排序可解释、结果可复现。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { defaultData } from '../../src/lib/schema.ts';
import {
  buildRemediationPlans,
  computePriority,
  remediationSummary,
  selectVariants,
  type RemediationPlan,
} from '../../src/lib/remediation.ts';
import type { ObjectiveProgress } from '../../src/lib/objective-progress.ts';
import type { ConceptQuestion } from '../../src/data/questions.ts';
import type { LearningData, QuestionAnswer } from '../../src/lib/types.ts';

const NOW = 1_800_000_000_000;

function q(id: string, objectiveId: string, type: ConceptQuestion['type'] = 'choice', level: ConceptQuestion['level'] = 'understand'): ConceptQuestion {
  return {
    id,
    lessonId: 'lesson-a',
    unitId: 'unit-1',
    objectiveId,
    type,
    level,
    points: 5,
    skills: [],
    prompt: `题干-${id}`,
    options: ['选项一', '选项二'],
    answer: ['0'],
    explanation: '解析',
    anchor: '二、关键小节',
  };
}

function progress(
  id: string,
  over: Partial<ObjectiveProgress> = {},
): ObjectiveProgress {
  return {
    id,
    statement: `目标 ${id}`,
    bloom: 'understand',
    lessonId: 'lesson-a',
    lessonTitle: '第一课',
    lessonSlug: '01-first',
    unitTitle: '单元一',
    total: 3,
    answered: 3,
    correct: 1,
    openMistakes: 1,
    needed: 2,
    anchor: '二、关键小节',
    status: 'partial',
    ...over,
  };
}

function answers(...rows: [string, boolean][]): Map<string, QuestionAnswer> {
  return new Map(
    rows.map(([qid, correct]) => [
      qid,
      { qid, given: '0', correct, points: correct ? 5 : 0, maxPoints: 5 },
    ]),
  );
}

function addMistake(d: LearningData, qid: string, wrongCount = 1, daysAgo = 0, misconception?: string) {
  d.mistakes[qid] = {
    qid,
    lessonId: 'lesson-a',
    wrongCount,
    firstWrongAt: NOW - daysAgo * 86400000,
    lastWrongAt: NOW - daysAgo * 86400000,
    lastGiven: '1',
    misconception,
  };
}

function build(
  p: ObjectiveProgress[],
  questions: ConceptQuestion[],
  d: LearningData,
  limit = 5,
): RemediationPlan[] {
  return buildRemediationPlans(d, { progress: p, questions, now: NOW, limit });
}

test('已达成和未评估目标不推荐', () => {
  const qs = [q('a-1', 'obj-a'), q('a-2', 'obj-a')];
  const plans = build(
    [
      progress('obj-a', { status: 'achieved', openMistakes: 0, correct: 3 }),
      progress('obj-b', { status: 'not-started', answered: 0, openMistakes: 0, correct: 0 }),
    ],
    qs,
    defaultData(),
  );
  assert.deepEqual(plans, []);
});

test('有未消除错题时:回看 → 原题重练 → 同目标变式', () => {
  const qs = [q('a-1', 'obj-a'), q('a-2', 'obj-a'), q('a-3', 'obj-a')];
  const d = defaultData();
  addMistake(d, 'a-1', 1, 1, 'mis-1');
  const [plan] = build([progress('obj-a')], qs, d);
  assert.ok(plan, '应生成补救计划');
  assert.deepEqual(
    plan.steps.map((s) => s.kind),
    ['relearn', 'retry', 'transfer', 'transfer'],
  );
  assert.equal(plan.steps[0].href, '/tutorials/01-first/');
  assert.equal(plan.steps[1].qid, 'a-1');
  const variants = plan.steps.filter((s) => s.kind === 'transfer').map((s) => s.qid);
  assert.deepEqual(variants, ['a-2', 'a-3'], '变式必须排除未消除错题');
  assert.match(plan.reason, /1 道未消除错题/);
  assert.match(plan.reason, /误区/);
});

test('正确率缺口但无错题记录(如导入数据)也会推荐', () => {
  const qs = [q('a-1', 'obj-a'), q('a-2', 'obj-a')];
  const d = defaultData();
  d.concepts['imported'] = [
    {
      ts: NOW,
      score: 0,
      maxScore: 0,
      ratio: 0,
      answers: [
        { qid: 'a-1', given: '1', correct: false, points: 0, maxPoints: 5 },
        { qid: 'a-2', given: '1', correct: false, points: 0, maxPoints: 5 },
      ],
    },
  ];
  const [plan] = build(
    [progress('obj-a', { openMistakes: 0, correct: 0, total: 2, answered: 2 })],
    qs,
    d,
  );
  assert.ok(plan);
  assert.equal(plan.ratio, 0);
  assert.match(plan.reason, /答对 0\/2\(0%\)/);
});

test('变式排序:没做过 > 曾错已消除 > 已答对', () => {
  const qs = [q('b-1', 'obj-b'), q('b-2', 'obj-b'), q('b-3', 'obj-b')];
  const picked = selectVariants({
    questions: qs,
    objectiveId: 'obj-b',
    answers: answers(['b-2', false], ['b-3', true]),
    exclude: new Set<string>(),
    ceiling: 3,
    limit: 3,
  });
  assert.deepEqual(picked.map((x) => x.id), ['b-1', 'b-2', 'b-3']);
});

test('错得严重时变式难度不超过错题;错得轻时允许挑战题', () => {
  const qs = [
    q('c-1', 'obj-c', 'choice', 'understand'), // 基础
    q('c-2', 'obj-c', 'choice', 'analyze'), // 挑战
  ];
  const d = defaultData();
  addMistake(d, 'c-1', 2, 2, 'mis-x');
  const severe = build([progress('obj-c', { total: 2, answered: 2 })], qs, d)[0];
  const severeVariants = severe.steps.filter((s) => s.kind === 'transfer');
  assert.equal(severeVariants.length, 1);
  assert.equal(severeVariants[0].question, undefined, '错题是基础档,不加难度且无合规变式时如实说明');
  const strict = selectVariants({
    questions: qs,
    objectiveId: 'obj-c',
    answers: new Map(),
    exclude: new Set(['c-1']),
    ceiling: 1,
    limit: 2,
  });
  assert.deepEqual(strict, [], '超过难度上限的题不应作为补救题');
  const mild = selectVariants({
    questions: qs,
    objectiveId: 'obj-c',
    answers: new Map(),
    exclude: new Set(['c-1']),
    ceiling: 3,
    limit: 2,
  });
  assert.deepEqual(mild.map((x) => x.id), ['c-2']);
});

test('同目标没有变式题时如实说明,不编造题目', () => {
  const qs = [q('d-1', 'obj-d')];
  const d = defaultData();
  addMistake(d, 'd-1');
  const [plan] = build([progress('obj-d', { total: 1, answered: 1 })], qs, d);
  const last = plan.steps[plan.steps.length - 1];
  assert.equal(last.kind, 'transfer');
  assert.equal(last.question, undefined);
  assert.match(last.title, /暂无可用的同目标变式题/);
});

test('优先级:错得多 + 放得久 + 正确率低的目标排前面', () => {
  const qs = [
    q('e-1', 'obj-e'), q('e-2', 'obj-e'),
    q('f-1', 'obj-f'), q('f-2', 'obj-f'),
  ];
  const d = defaultData();
  addMistake(d, 'e-1', 3, 10, 'shared');
  addMistake(d, 'f-1', 1, 0, 'other');
  const plans = build(
    [
      progress('obj-e', { openMistakes: 1, correct: 0 }),
      progress('obj-f', { openMistakes: 1, correct: 1 }),
    ],
    qs,
    d,
  );
  assert.equal(plans[0].objectiveId, 'obj-e');
  assert.ok(plans[0].priority > plans[1].priority);
  assert.equal(plans[0].severity, 'high');
});

test('computePriority 权重边界可核对', () => {
  const empty = computePriority({ mistakes: [], ratio: 0.6, misconceptionCount: 0, now: NOW });
  assert.equal(empty, 0);
  assert.equal(
    computePriority({ mistakes: [], ratio: 0, misconceptionCount: 0, now: NOW }),
    0.25,
  );
  assert.equal(
    computePriority({ mistakes: [], ratio: 0, misconceptionCount: 10, now: NOW }),
    0.35,
  );
});

test('限量与摘要按展示结果统计', () => {
  const qs = [q('g-1', 'obj-g'), q('g-2', 'obj-g')];
  const d = defaultData();
  addMistake(d, 'g-1');
  const plans = build([progress('obj-g')], qs, d, 1);
  assert.equal(plans.length, 1);
  const sum = remediationSummary(plans);
  assert.equal(sum.objectives, 1);
  assert.equal(sum.openMistakes, 1);
  assert.equal(sum.variants, 1);
});

test('相同输入重复生成结果完全一致', () => {
  const qs = [q('h-1', 'obj-h'), q('h-2', 'obj-h')];
  const d = defaultData();
  addMistake(d, 'h-1', 2, 3);
  const a = build([progress('obj-h')], qs, d);
  const b = build([progress('obj-h')], qs, d);
  assert.deepEqual(a, b);
});
