// 学习行为埋点的 schema / 合并规则测试

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { defaultData, migrate } from '../../src/lib/schema.ts';
import { BEHAVIOR_LIMIT, mergeBehaviors, mergeLearningData } from '../../src/lib/merge.ts';

test('defaultData 包含空的行为日志', () => {
  const d = defaultData();
  assert.deepEqual(d.behaviors, []);
});

test('v1 数据升级后补齐 behaviors,不丢原有成绩', () => {
  const m = migrate({
    schemaVersion: 1,
    profile: { name: '小明', createdAt: 1 },
    practice: { 'ex-06-level1': [{ ts: 10, score: 8, maxScore: 10, ratio: 0.8 }] },
  });
  assert.ok(m);
  assert.deepEqual(m.behaviors, []);
  assert.equal(m.practice['ex-06-level1'].length, 1);
});

test('已有 behaviors 在迁移与合并中保留且不修改入参', () => {
  const input = {
    schemaVersion: 2,
    behaviors: [{ ts: 100, type: 'lesson_visit', payload: { lessonId: '01-environment' } }],
  };
  const snapshot = JSON.stringify(input);
  const m = migrate(input);
  assert.ok(m);
  assert.equal(m.behaviors.length, 1);
  assert.equal(JSON.stringify(input), snapshot);

  const base = defaultData();
  base.behaviors = [{ ts: 200, type: 'page_view', payload: { path: '/report/' } }];
  const merged = mergeLearningData(base, m);
  assert.equal(merged.behaviors.length, 2);
  assert.deepEqual(merged.behaviors.map((b) => b.ts), [100, 200]);
});

test('mergeBehaviors 按 ts 去重、升序并限制容量', () => {
  const a = Array.from({ length: 900 }, (_, i) => ({
    ts: i + 1,
    type: 'page_view' as const,
    payload: { path: '/a' },
  }));
  // 重复 ts=500 应去重;ts=5 因超出保留窗口而被裁剪
  const b = [
    { ts: 500, type: 'lesson_visit' as const, payload: { lessonId: 'x' } },
    { ts: 5, type: 'lesson_visit' as const, payload: { lessonId: 'old' } },
  ];
  const out = mergeBehaviors(a, b);
  assert.equal(out.length, BEHAVIOR_LIMIT);
  assert.equal(out.filter((x) => x.ts === 500).length, 1);
  assert.equal(out.filter((x) => x.ts === 5).length, 0);
  assert.equal(out[0].ts, 101);
  assert.equal(out[out.length - 1].ts, 900);
});
