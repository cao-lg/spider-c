// 课程数据完整性测试 —— 保证"教—学—评"三者不脱节
//
// 这些断言看起来琐碎,但每一条都对应一类真实事故:
//   · 答案索引越界 → 学生怎么选都错(静默)
//   · 错误选项没有诊断 → 学生只知道错了,不知道错在哪
//   · 目标没有题覆盖 → "教了但不评",教师无法判断是否达成
//   · 时间轴合计与课时不符 → 备课稿没法直接拿去用

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { lessons, units, skillDomains } from '../../src/data/course.ts';
import { conceptQuestions, misconceptionLabels, pickUnitConceptQuestions } from '../../src/data/questions.ts';
import { lessonDesigns, designList } from '../../src/data/design.ts';
import { lessonTaskList, allLessonTasks, lessonTasks } from '../../src/data/tasks.ts';

const lessonIds = new Set(lessons.map((l) => l.id));
const unitIds = new Set(units.map((u) => u.id));

test('题目 id 唯一', () => {
  const seen = new Set<string>();
  for (const q of conceptQuestions) {
    assert.ok(!seen.has(q.id), `重复题目 id: ${q.id}`);
    seen.add(q.id);
  }
});

test('每道题都归属存在的课程与单元,且二者一致', () => {
  for (const q of conceptQuestions) {
    assert.ok(lessonIds.has(q.lessonId), `${q.id} 的 lessonId 不存在: ${q.lessonId}`);
    assert.ok(unitIds.has(q.unitId), `${q.id} 的 unitId 不存在: ${q.unitId}`);
    const lesson = lessons.find((l) => l.id === q.lessonId)!;
    assert.equal(q.unitId, lesson.unitId, `${q.id} 的单元与课程所属单元不一致`);
  }
});

test('选择题答案索引合法且选项不重复', () => {
  for (const q of conceptQuestions.filter((x) => x.type === 'choice')) {
    const opts = q.options ?? [];
    assert.ok(opts.length >= 2 && opts.length <= 4, `${q.id} 选项数量异常: ${opts.length}`);
    const idx = Number(q.answer[0]);
    assert.ok(Number.isInteger(idx) && idx >= 0 && idx < opts.length, `${q.id} 答案索引越界: ${idx}`);
    assert.equal(new Set(opts).size, opts.length, `${q.id} 存在重复选项`);
  }
});

test('选择题的每个错误选项都必须有诊断反馈', () => {
  for (const q of conceptQuestions.filter((x) => x.type === 'choice')) {
    const opts = q.options ?? [];
    const fb = q.optionFeedback ?? [];
    assert.equal(fb.length, opts.length, `${q.id} 的 optionFeedback 数量与选项不一致`);
    const correct = Number(q.answer[0]);
    fb.forEach((text, i) => {
      if (i === correct) return;
      assert.ok(
        typeof text === 'string' && text.trim().length >= 8,
        `${q.id} 第 ${i} 个错误选项缺少诊断文本(诊断性评价的核心资产)`,
      );
    });
  }
});

test('判断题与填空题有可匹配的答案', () => {
  for (const q of conceptQuestions.filter((x) => x.type !== 'choice')) {
    assert.ok(q.answer.length > 0 && q.answer.every((a) => a.trim().length > 0), `${q.id} 答案为空`);
    if (q.type === 'truefalse') {
      assert.ok(['T', 'F'].includes(q.answer[0]), `${q.id} 判断题答案应为 T/F`);
    }
  }
});

test('多选题:至少 2 个正确项,每个错误选项都有诊断', () => {
  const multis = conceptQuestions.filter((q) => q.type === 'multi');
  assert.ok(multis.length >= 20, `多选题只有 ${multis.length} 道,不足以覆盖分析层目标`);
  for (const q of multis) {
    const opts = q.options ?? [];
    assert.ok(opts.length >= 3, `${q.id} 选项少于 3 个`);
    assert.ok(q.answer.length >= 2, `${q.id} 正确项少于 2 个`);
    assert.equal(new Set(q.answer).size, q.answer.length, `${q.id} 正确项重复`);
    for (const a of q.answer) {
      const i = Number(a);
      assert.ok(Number.isInteger(i) && i >= 0 && i < opts.length, `${q.id} 答案索引越界: ${a}`);
    }
    assert.equal((q.optionFeedback ?? []).length, opts.length, `${q.id} 诊断数量与选项不一致`);
    opts.forEach((_, i) => {
      if (q.answer.includes(String(i))) return;
      assert.ok((q.optionFeedback?.[i] ?? '').trim().length >= 8, `${q.id} 第 ${i} 个错误选项缺少诊断`);
    });
  }
});

test('填空题:accept 至少一个非空答案', () => {
  const fills = conceptQuestions.filter((q) => q.type === 'fill');
  assert.ok(fills.length >= 8, `填空题只有 ${fills.length} 道`);
  for (const q of fills) {
    const accept = q.accept ?? q.answer;
    assert.ok(accept.length > 0 && accept.every((a) => String(a).trim().length > 0), `${q.id} accept 为空`);
  }
});

test('每道题都有解析与课内锚点', () => {
  for (const q of conceptQuestions) {
    assert.ok((q.explanation ?? '').length >= 15, `${q.id} 缺少解析`);
    assert.ok((q.anchor ?? '').length >= 2, `${q.id} 缺少 anchor(答错后回看哪一节)`);
  }
});

test('误区标签全部登记了中文名', () => {
  for (const q of conceptQuestions) {
    if (!q.misconception) continue;
    assert.ok(
      misconceptionLabels[q.misconception],
      `${q.id} 使用了未登记的误区标签: ${q.misconception}`,
    );
  }
});

test('题目的 objectiveId 必须在设计层存在', () => {
  const ids = new Set(designList.flatMap((d) => d.objectives.map((o) => o.id)));
  for (const q of conceptQuestions) {
    if (!q.objectiveId) continue;
    assert.ok(ids.has(q.objectiveId), `${q.id} 指向不存在的目标: ${q.objectiveId}`);
  }
});

test('题目的 skills 取值必须在技能维度内', () => {
  const domains = new Set<string>(skillDomains);
  for (const q of conceptQuestions) {
    for (const s of q.skills ?? []) {
      assert.ok(domains.has(s), `${q.id} 含未知技能维度: ${s}`);
    }
  }
});

test('每门课至少 2 道概念题(保证课内检查点有内容)', () => {
  for (const lesson of lessons) {
    const n = conceptQuestions.filter((q) => q.lessonId === lesson.id).length;
    assert.ok(n >= 2, `${lesson.id} 只有 ${n} 道概念题`);
  }
});

test('每门课都有教学设计卡', () => {
  for (const lesson of lessons) {
    assert.ok(lessonDesigns[lesson.id], `${lesson.id} 缺少教学设计卡`);
  }
});

test('每个目标都被至少一种评价覆盖(概念题或实操任务)', () => {
  for (const d of designList) {
    for (const o of d.objectives) {
      const concept = conceptQuestions.filter((q) => q.objectiveId === o.id).length;
      const task = lessonTaskList(d.lessonId).length > 0;
      assert.ok(concept > 0 || task, `${o.id} 既无概念题也无实操任务覆盖——"教了但不评"`);
    }
  }
});

test('时间轴合计必须等于课时时长(备课稿可直接使用)', () => {
  for (const d of designList) {
    const lesson = lessons.find((l) => l.id === d.lessonId)!;
    const total = d.timeline.reduce((s, t) => s + t.min, 0);
    assert.equal(total, lesson.duration, `${d.lessonId} 时间轴合计 ${total} 分钟,课时 ${lesson.duration} 分钟`);
  }
});

test('先修关系指向存在的课程,且不自指', () => {
  for (const d of designList) {
    for (const p of d.prerequisites) {
      assert.ok(lessonIds.has(p), `${d.lessonId} 的先修课程不存在: ${p}`);
      assert.notEqual(p, d.lessonId, `${d.lessonId} 不能以自己为先修`);
    }
  }
});

test('先修关系无环(否则排课无解)', () => {
  const graph = new Map(designList.map((d) => [d.lessonId, d.prerequisites]));
  const state = new Map<string, 0 | 1 | 2>();

  const visit = (id: string, path: string[]): void => {
    const st = state.get(id) ?? 0;
    if (st === 1) {
      assert.fail(`先修关系出现环: ${[...path, id].join(' → ')}`);
    }
    if (st === 2) return;
    state.set(id, 1);
    for (const p of graph.get(id) ?? []) {
      if (graph.has(p)) visit(p, [...path, id]);
    }
    state.set(id, 2);
  };

  for (const d of designList) visit(d.lessonId, []);
});

test('每个目标的表述是可观测的行为动词,不用"理解/掌握"', () => {
  const banned = /\b(理解|掌握|熟悉|了解|体会)\b/;
  for (const o of designList.flatMap((d) => d.objectives)) {
    assert.ok(!banned.test(o.statement), `${o.id} 用了不可测动词: ${o.statement}`);
  }
});

test('每课都有驱动性问题与迁移问题', () => {
  for (const d of designList) {
    assert.ok(d.driving.length >= 8, `${d.lessonId} 驱动性问题太短`);
    assert.ok(d.transfer.length >= 8, `${d.lessonId} 迁移问题太短`);
    assert.ok(d.pitfalls.length >= 2, `${d.lessonId} 至少列 2 个课堂误区`);
  }
});


// ── 单元概念卷抽题(按目标分层) ───────────────────────────────
// 旧实现把整单元题目全出(19–31 题),标称 15–20 分钟根本做不完;
// 新实现必须做到:每个目标至少 1 题、总量可控、同一份题库结果稳定可复现。
test('单元概念卷:每个目标至少 1 题,且总量受控', () => {
  for (const unit of units) {
    const picked = pickUnitConceptQuestions(unit.id, 10);
    const lessonIdsOfUnit = new Set(lessons.filter((l) => l.unitId === unit.id).map((l) => l.id));
    const objectives = designList
      .filter((d) => lessonIdsOfUnit.has(d.lessonId))
      .flatMap((d) => d.objectives.map((o) => o.id));
    const covered = new Set(picked.map((q) => q.objectiveId));
    for (const oid of objectives) {
      assert.ok(covered.has(oid), `${unit.id} 的目标 ${oid} 没有被抽到`);
    }
    assert.ok(
      picked.length <= Math.max(10, objectives.length),
      `${unit.id} 抽了 ${picked.length} 题,超出上限`,
    );
    // 题量与课时时长要匹配:概念题 5 分一题,量太大就做不完
    assert.ok(picked.length <= 12, `${unit.id} 概念卷 ${picked.length} 题过多`);
  }
});

test('单元概念卷:同一题库多次抽题结果一致(可复现)', () => {
  const a = pickUnitConceptQuestions('unit-1', 10).map((q) => q.id);
  const b = pickUnitConceptQuestions('unit-1', 10).map((q) => q.id);
  assert.deepEqual(a, b);
  assert.equal(new Set(a).size, a.length, '抽题结果不应重复');
});

test('单元概念卷:卷面按课时先后排序', () => {
  const picked = pickUnitConceptQuestions('unit-2', 10);
  const lessonsOrder = lessons.map((l) => l.id);
  const seq = picked.map((q) => lessonsOrder.indexOf(q.lessonId));
  assert.deepEqual(seq, [...seq].sort((x, y) => x - y), '卷面应按课时顺序排列');
});

// ── 课内任务结构:一课可以有多个步骤任务 ──────────────────────────

test('课内任务 id 全局唯一', () => {
  const seen = new Set<string>();
  for (const t of allLessonTasks()) {
    assert.ok(!seen.has(t.id), `任务 id 重复:${t.id}`);
    seen.add(t.id);
  }
});

test('多步骤课的每一步都带步骤序号,且各自可独立判分', () => {
  for (const entry of Object.values(lessonTasks)) {
    const list = Array.isArray(entry) ? entry : [entry];
    if (list.length < 2) continue;
    list.forEach((t, i) => {
      assert.ok(t.title.includes(`步骤 ${i + 1}/${list.length}`), `${t.id} 标题缺少「步骤 ${i + 1}/${list.length}」`);
      assert.ok(t.starter.trim().length > 0, `${t.id} 缺少 starter`);
      assert.ok(t.check.trim().length > 0, `${t.id} 缺少 check`);
      assert.ok(t.maxScore > 0, `${t.id} 分值非法`);
    });
  }
});

test('结课项目:三步合计 20 分,与拆分前一致', () => {
  const steps = lessonTaskList('13-final-project');
  assert.equal(steps.length, 3, '结课项目应为三步交付');
  assert.equal(
    steps.reduce((s, t) => s + t.maxScore, 0),
    20,
    '三步合计应保持 20 分',
  );
  // 第 1 步必须落库、第 2 步必须续爬、第 3 步必须过合规——三步各管一件事
  assert.ok(steps[0].check.includes('pragma index_list'), '步骤 1 应校验主键/唯一约束');
  assert.ok(steps[1].check.includes('run.log') || steps[1].check.includes('LOG_PATH'), '步骤 2 应校验运行日志');
  assert.ok(steps[2].check.includes('allowed_private'), '步骤 3 应校验 robots 判定');
});
