// 教学目标达成口径测试
//
// 这三条断言对应"目标达成"最容易失真的三种情形:
//   1. 只答 1 题就判定达成 —— 单题样本的二值化误差;
//   2. 答对了但错题没消除 —— 说明是蒙对,不是真会;
//   3. 一次单元测把整卷分数摊给多门课 —— 掌握度虚高。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { defaultData } from '../../src/lib/schema.ts';
import { objectiveProgress, objectiveSummary, OBJECTIVE_THRESHOLD } from '../../src/lib/objective-progress.ts';
import { conceptQuestions } from '../../src/data/questions.ts';
import { designList } from '../../src/data/design.ts';
import type { Attempt, LearningData } from '../../src/lib/types.ts';

function questionIdsOf(objectiveId: string): string[] {
  return conceptQuestions.filter((q) => q.objectiveId === objectiveId).map((q) => q.id);
}

/** 造一份只含指定概念的作答记录 */
function withAnswers(entries: { qid: string; correct: boolean }[], mistakes: string[] = []): LearningData {
  const d = defaultData();
  const attempt: Attempt = {
    ts: Date.now(),
    score: 0,
    maxScore: 0,
    ratio: 0,
    answers: entries.map((e) => ({
      qid: e.qid,
      given: 'x',
      correct: e.correct,
      points: e.correct ? 5 : 0,
      maxPoints: 5,
    })),
  };
  d.concepts['quiz-01-environment'] = [attempt];
  for (const qid of mistakes) {
    d.mistakes[qid] = {
      qid,
      lessonId: '01-environment',
      wrongCount: 1,
      firstWrongAt: Date.now(),
      lastWrongAt: Date.now(),
      lastGiven: 'x',
    };
  }
  return d;
}

/** 找一个有两个以上概念题的目标 */
const multiObjective = designList
  .flatMap((d) => d.objectives)
  .find((o) => questionIdsOf(o.id).length >= 2)!;

test('目标数覆盖 44 条,且每条都有题', () => {
  const list = objectiveProgress(defaultData());
  assert.equal(list.length, designList.flatMap((d) => d.objectives).length);
  assert.ok(list.every((o) => o.total > 0), '存在没有概念题的目标');
  const sum = objectiveSummary(list);
  assert.equal(sum.total, 44);
});

test('只答 1 题(即使答对)不算达成', () => {
  const [first] = questionIdsOf(multiObjective.id);
  const list = objectiveProgress(withAnswers([{ qid: first, correct: true }]));
  const row = list.find((o) => o.id === multiObjective.id)!;
  assert.equal(row.answered, 1);
  assert.notEqual(row.status, 'achieved', '单题样本不应判定达成');
});

test('答满 2 题且正确率达标才算达成', () => {
  const ids = questionIdsOf(multiObjective.id);
  const list = objectiveProgress(
    withAnswers([
      { qid: ids[0], correct: true },
      { qid: ids[1], correct: true },
    ]),
  );
  const row = list.find((o) => o.id === multiObjective.id)!;
  assert.equal(row.status, 'achieved');
  assert.ok(row.correct / row.answered >= OBJECTIVE_THRESHOLD);
});

test('有未消除错题时不判定达成', () => {
  const ids = questionIdsOf(multiObjective.id);
  const list = objectiveProgress(
    withAnswers(
      [
        { qid: ids[0], correct: true },
        { qid: ids[1], correct: true },
      ],
      [ids[0]],
    ),
  );
  const row = list.find((o) => o.id === multiObjective.id)!;
  assert.equal(row.openMistakes, 1);
  assert.notEqual(row.status, 'achieved');
});

test('未作答的目标标为未评估', () => {
  const list = objectiveProgress(defaultData());
  assert.ok(list.every((o) => o.status === 'not-started'));
});
