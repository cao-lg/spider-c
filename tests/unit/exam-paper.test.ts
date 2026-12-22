// 正式考试题库与组卷测试 —— 保证"题型齐全 + 单元覆盖 + 配比可靠 + 判分对齐"
//
// 这些断言对应的真实事故:
//   · 编程题 0 道 → 试卷里永远没有编程题,"有编程题"成为空话
//   · unitId 全写 unit-1 → 按单元组卷时其他单元抽不到多/填/简/编
//   · 配比不生效 → 教师勾了编程 2 道,抽出来却是 0 道
//   · objective 规则与题型错配 → 填空/简答/编程判分静默出错

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { examQuestions } from '../../src/data/exam-questions.ts';
import { examQuestionsExtra } from '../../src/data/exam-questions-extra.ts';
import { examQuestionsExtra2 } from '../../src/data/exam-questions-extra2.ts';
import { examQuestionsExtra3 } from '../../src/data/exam-questions-extra3.ts';
import { examQuestionsExtra4 } from '../../src/data/exam-questions-extra4.ts';
import { conceptQuestions } from '../../src/data/questions.ts';
import { lessons, skillDomains } from '../../src/data/course.ts';
import { designList } from '../../src/data/design.ts';
import {
  buildPaper,
  buildVariants,
  assignVariant,
  hashSeed,
  seededShuffle,
  variantLabel,
  gradeQuestion,
  countQuestionsByType,
  countQuestionsByDifficulty,
  chunkArray,
  splitCheckPoints,
  codeRatioValue,
  DEFAULT_POINTS_BY_TYPE,
  ALL_QUESTIONS,
  filterExamPool,
  matchesPoolFilter,
  questionSkills,
  textMatchesKeyword,
  objectiveOptions,
  skillOptions,
  type ExamPoolFilter,
} from '../../src/lib/exam-data.ts';

const extQuestions = [
  ...examQuestions,
  ...examQuestionsExtra,
  ...examQuestionsExtra2,
  ...examQuestionsExtra3,
  ...examQuestionsExtra4,
];
const EXAM_TOTAL = conceptQuestions.length + extQuestions.length;
const EXT_TYPES = ['multi', 'fill', 'short', 'code'] as const;
const ALL_TYPES = ['choice', 'truefalse', ...EXT_TYPES] as const;

test('六种题型齐备,且每种都有题目', () => {
  const all = [...conceptQuestions, ...extQuestions];
  const counts = Object.fromEntries(ALL_TYPES.map((t) => [t, 0])) as Record<string, number>;
  for (const q of all) counts[q.type] = (counts[q.type] ?? 0) + 1;
  for (const t of ALL_TYPES) assert.ok(counts[t] > 0, `题型 ${t} 没有题目`);
});

test('全库题号唯一,总量达到正式考试规模(>=460)', () => {
  const all = [...conceptQuestions, ...extQuestions];
  const ids = all.map((q) => q.id);
  assert.equal(new Set(ids).size, ids.length, '存在重复题号');
  assert.equal(all.length, EXAM_TOTAL, '测试用的题库口径应与 ALL_QUESTIONS 一致');
  assert.ok(all.length >= 460, `题库总量仅 ${all.length},不足以支撑多套不重复试卷`);
  const codeCount = all.filter((q) => q.type === 'code').length;
  assert.ok(codeCount >= 50, `编程题仅 ${codeCount} 道`);
  // 每个单元都要有六种题型,单单元组卷才不会被逼到只有客观题
  for (const unit of ['unit-1', 'unit-2', 'unit-3', 'unit-4', 'unit-5']) {
    const inUnit = all.filter((q) => (q as { unitId?: string }).unitId === unit);
    for (const t of ALL_TYPES) {
      assert.ok(inUnit.some((q) => q.type === t), `${unit} 缺少 ${t} 题型`);
    }
    assert.ok(inUnit.length >= 80, `${unit} 仅 ${inUnit.length} 题,不足以支撑平行卷`);
  }
});

test('扩展题库:每单元齐备四种题型,且编程题总量 >= 10', () => {
  const units = ['unit-1', 'unit-2', 'unit-3', 'unit-4', 'unit-5'];
  for (const u of units) {
    const inUnit = extQuestions.filter((q) => q.unitId === u);
    for (const t of EXT_TYPES) {
      assert.ok(inUnit.some((q) => q.type === t), `${u} 缺少 ${t} 题型`);
    }
  }
  const codeCount = extQuestions.filter((q) => q.type === 'code').length;
  assert.ok(codeCount >= 10, `编程题只有 ${codeCount} 道,不足以防短期重复`);
});

test('扩展题 unitId 与课程定义的 lesson 归属一致(不再全部落在 unit-1)', () => {
  const unitOfLesson = new Map(lessons.map((l) => [l.id, l.unitId]));
  for (const q of extQuestions) {
    const expectUnit = unitOfLesson.get(q.lessonId);
    assert.ok(expectUnit, `${q.id} 的 lessonId=${q.lessonId} 不存在于课程定义`);
    assert.equal(q.unitId, expectUnit, `${q.id} 的 unitId=${q.unitId} 应为 ${expectUnit}`);
  }
});

test('编程题均带 starter 与 check,multi 带 options,填空/简答带判分字段', () => {
  for (const q of extQuestions) {
    if (q.type === 'code') {
      assert.ok(q.starter && q.check, `${q.id} 编程题缺 starter/check`);
    } else if (q.type === 'multi') {
      assert.ok(q.options && q.options.length >= 2 && q.answer && q.answer.length >= 1, `${q.id} 多选题字段不全`);
      for (const a of q.answer!) assert.ok(Number(a) < q.options!.length, `${q.id} 答案索引越界`);
    } else if (q.type === 'fill') {
      assert.ok(q.accept && q.accept.length >= 1, `${q.id} 填空题缺 accept`);
    } else if (q.type === 'short') {
      assert.ok(q.keywords && q.keywords.length >= 1, `${q.id} 简答题缺 keywords`);
    }
  }
});

test('题型配比:编程题必入选,且各题型数量符合配额', () => {
  const plan = { choice: 0, truefalse: 0, multi: 1, fill: 1, short: 0, code: 2 };
  const built = buildPaper('', 10, 10, plan);
  const typeCount = Object.fromEntries(ALL_TYPES.map((t) => [t, 0])) as Record<string, number>;
  for (const q of built.paper) typeCount[q.type] += 1;
  assert.ok(typeCount.code >= 2, `编程题应至少 2 道,实际 ${typeCount.code}`);
  assert.ok(typeCount.multi >= 1, `多选题应至少 1 道,实际 ${typeCount.multi}`);
  assert.ok(typeCount.fill >= 1, `填空题应至少 1 道,实际 ${typeCount.fill}`);
  assert.equal(built.paper.length, 10, '总题量应补齐到 10');
});

test('按单元组卷 + 编程配比:unit-4 也能抽到编程题', () => {
  const built = buildPaper('unit-4', 6, 10, { code: 2 });
  assert.equal(built.paper.length, 6);
  const code = built.paper.filter((q) => q.type === 'code');
  assert.ok(code.length >= 2, `unit-4 应至少抽到 2 道编程题,实际 ${code.length}`);
  for (const q of built.paper) assert.equal((q as { starter?: string }).starter !== undefined, q.type === 'code');
});

test('objective 判分规则与题型对齐', () => {
  const built = buildPaper('', 40, 5, { code: 10, multi: 10, fill: 10, short: 10 });
  for (const q of built.paper) {
    const rule = built.objective[q.id];
    assert.ok(rule, `${q.id} 缺 objective 规则`);
    if (q.type === 'fill') assert.equal(rule.mode, 'any', `${q.id} 填空应为 any`);
    else if (q.type === 'short') assert.equal(rule.mode, 'keyword', `${q.id} 简答应为 keyword`);
    else if (q.type === 'code') {
      // 多评分点编程题走 ratio(按通过点比例给分),单评分点仍走 set
      assert.ok(rule.mode === 'ratio' || rule.mode === 'set', `${q.id} 编程题判分模式异常`);
      if (rule.mode === 'set') assert.deepEqual(rule.answer, ['PASS'], `${q.id} 编程题答案应为 PASS`);
      else assert.ok(Number(rule.answer[0]) >= 2, `${q.id} ratio 规则应声明评分点数`);
    } else assert.equal(rule.mode, 'set', `${q.id} 客观题应为 set`);
  }
});

// ── 正式考试:稳定分卷 + ABC 平行卷 ──────────────────────────────

test('稳定分卷:同一 examId+uid 永远同一套,且分布覆盖多套', () => {
  const examId = 42;
  const uid = 'wu:test-user-xyz';
  for (let i = 0; i < 20; i += 1) {
    assert.equal(assignVariant(examId, uid, 3), assignVariant(examId, uid, 3), '分卷必须可复现');
  }
  // 一批 uid 应能覆盖到多套卷(不全部落在一起)
  const seen = new Set<number>();
  for (let i = 0; i < 200; i += 1) seen.add(assignVariant(examId, `u${i}`, 3));
  assert.ok(seen.size >= 2, `3 套卷只覆盖到 ${seen.size} 套,分卷哈希有问题`);
  assert.deepEqual([0, 1, 2].map(variantLabel), ['A', 'B', 'C']);
});

test('稳定洗牌:同一 seed 结果一致,不同 seed 结果不同', () => {
  const arr = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.deepEqual(seededShuffle(arr, 123), seededShuffle(arr, 123));
  assert.notDeepEqual(seededShuffle(arr, 123), seededShuffle(arr, 456));
  assert.equal(hashSeed('abc'), hashSeed('abc'));
  assert.notEqual(hashSeed('abc'), hashSeed('abd'));
});

test('ABC 平行卷:生成3套结构一致、题目跨套不重复、objective合并完整', () => {
  const plan = { choice: 2, truefalse: 1, multi: 1, fill: 1, short: 1, code: 1 };
  const built = buildVariants('', 8, 10, plan, 3);
  assert.equal(built.variants.length, 3, '应生成 3 套卷');
  for (const v of built.variants) {
    assert.equal(v.paper.length, 8, `${v.label} 题量应为 8`);
    assert.equal(v.questionIds.length, 8);
  }
  // 跨套题目 ID 不重复(题库 284 题足够支撑 3×8)
  const allIds = built.variants.flatMap((v) => v.questionIds);
  assert.equal(new Set(allIds).size, allIds.length, '三套卷之间存在重复题目');
  // 每套每道题都能在合并 objective 找到判分规则
  for (const v of built.variants) {
    for (const q of v.paper) {
      assert.ok(built.objective[q.id], `${v.label}/${q.id} 缺判分规则`);
    }
  }
  assert.equal(built.total, 80, '每套满分应为 8×10=80');
});

// ── 教师导出逐题对错的共享判分口径(与服务端 set/any/keyword 一致) ──

test('gradeQuestion:set 集合相等判分(顺序无关)', () => {
  const rule = { mode: 'set' as const, answer: ['1', '3'], points: 5 };
  assert.deepEqual(gradeQuestion(rule, ['1', '3']), { correct: true, earned: 5 });
  assert.deepEqual(gradeQuestion(rule, ['3', '1']), { correct: true, earned: 5 });
  assert.deepEqual(gradeQuestion(rule, ['1']), { correct: false, earned: 0 });
  assert.deepEqual(gradeQuestion(rule, ['1', '2', '3']), { correct: false, earned: 0 });
});

test('gradeQuestion:any 命中任一可接受答案(大小写/空白不敏感)', () => {
  const rule = { mode: 'any' as const, answer: ['requests', 'beautifulsoup'], points: 5 };
  assert.equal(gradeQuestion(rule, [' Requests ']).correct, true);
  assert.equal(gradeQuestion(rule, ['BEAUTIFULSOUP']).correct, true);
  assert.equal(gradeQuestion(rule, ['numpy']).correct, false);
  assert.equal(gradeQuestion(rule, []).correct, false);
});

test('gradeQuestion:keyword 包含任一关键词即得分', () => {
  const rule = { mode: 'keyword' as const, answer: ['未找到', '不存在'], points: 5 };
  assert.equal(gradeQuestion(rule, ['服务器返回未找到错误']).correct, true);
  assert.equal(gradeQuestion(rule, ['资源不存在']).correct, true);
  assert.equal(gradeQuestion(rule, ['请求超时']).correct, false);
});

// ── 按题型分值 & 编程题部分得分 ──

test('按题型分值组卷:paper/objective 的题目分值各不相同,总分按题求和', () => {
  const pointsByType = { choice: 5, truefalse: 4, multi: 8, fill: 6, short: 10, code: 25 };
  const plan = { choice: 1, truefalse: 1, multi: 1, fill: 1, short: 1, code: 1 };
  const built = buildPaper('', 6, 1, plan, pointsByType);
  assert.equal(built.paper.length, 6);
  for (const q of built.paper) {
    assert.equal(q.points, pointsByType[q.type], `${q.id}/${q.type} 分值应为 ${pointsByType[q.type]}`);
    assert.equal(built.objective[q.id].points, pointsByType[q.type], `${q.id} 判分规则分值不一致`);
  }
  assert.equal(built.total, built.paper.reduce((s, q) => s + q.points, 0));
  assert.ok(built.total > 6 * 5, '编程题高分值应显著抬高总分');
});

test('编程题默认分值为其他题型的数倍', () => {
  const p = DEFAULT_POINTS_BY_TYPE;
  assert.ok(p.code >= p.choice * 3, '编程题默认分值应至少是单选题的 3 倍');
  assert.ok(p.code >= p.short * 2, '编程题默认分值应至少是简答题的 2 倍');
});

test('splitCheckPoints:按 assert 行拆分评分点,前置变量并入对应断言', () => {
  const check = `assert 'x' in globals(), "需要 x"\nassert x == 1, "x 应为 1"\nprepare = 2\nassert prepare == 2, "prepare 应为 2"`;
  const pts = splitCheckPoints(check);
  assert.equal(pts.length, 3);
  assert.ok(pts[2].includes('prepare = 2'), '前置行应并入紧随的断言');
  assert.deepEqual(splitCheckPoints(''), []);
});

test('全部编程题都有至少 2 个可独立运行的评分点', () => {
  const codeQuestions = [...examQuestions, ...examQuestionsExtra, ...examQuestionsExtra2, ...examQuestionsExtra3, ...examQuestionsExtra4].filter((q) => q.type === 'code');
  assert.ok(codeQuestions.length >= 50);
  for (const q of codeQuestions) {
    const pts = splitCheckPoints(q.check);
    assert.ok(pts.length >= 2, `${q.id} 仅有 ${pts.length} 个评分点,无法体现部分得分`);
  }
});

test('题库内容不含触发云端 WAF 的字面量', () => {
  const all = [...conceptQuestions, ...extQuestions];
  const dangerous = [/<script/i, /eval\s*\(/i, /\bDROP\s+TABLE\b/i];
  for (const q of all) {
    const text = [q.prompt, ...(q.options ?? []), q.starter, q.check].filter(Boolean).join('\n');
    for (const re of dangerous) {
      assert.ok(!re.test(text), `${q.id} 含可能触发 WAF 的字面量:${re}`);
    }
  }
});

test('gradeQuestion:ratio 按评分点通过比例给分', () => {
  const rule = { mode: 'ratio' as const, answer: ['4'], points: 20 };
  assert.deepEqual(gradeQuestion(rule, [codeRatioValue(4, 4)]), { correct: true, earned: 20 });
  assert.deepEqual(gradeQuestion(rule, [codeRatioValue(3, 4)]), { correct: false, earned: 15 });
  assert.deepEqual(gradeQuestion(rule, [codeRatioValue(1, 4)]), { correct: false, earned: 5 });
  assert.deepEqual(gradeQuestion(rule, [codeRatioValue(0, 4)]), { correct: false, earned: 0 });
  assert.deepEqual(gradeQuestion(rule, ['FAIL']), { correct: false, earned: 0 });
});

test('组卷后编程题为 ratio 规则且携带 codeChecks,老卷 set 仍可由服务端兼容', () => {
  const built = buildPaper('', 1, 1, { code: 1 }, { code: 25 });
  const q = built.paper[0];
  assert.equal(q.type, 'code');
  assert.equal(q.points, 25);
  assert.ok(q.codeChecks && q.codeChecks.length >= 2, '应携带多个评分点供前端逐点判分');
  assert.equal(built.objective[q.id].mode, 'ratio');
  assert.equal(built.objective[q.id].answer[0], String(q.codeChecks!.length));
});

// ── 各题型题库可用量统计 ──
test('countQuestionsByType:全部范围统计各题型,合计等于题库总量', () => {
  const all = countQuestionsByType('');
  const sum = Object.values(all).reduce((a, b) => a + b, 0);
  const expected =
    conceptQuestions.length +
    examQuestions.length +
    examQuestionsExtra.length +
    examQuestionsExtra2.length +
    examQuestionsExtra3.length +
    examQuestionsExtra4.length;
  assert.equal(sum, expected, `题库合计应为 ${expected} 题`);
  assert.ok(all.code >= 40, '编程题应至少 40 道');
  assert.ok(all.choice >= 60, '单选题应至少 60 道');
});

test('countQuestionsByType:单个单元只统计该单元题目', () => {
  const all = countQuestionsByType('');
  const one = countQuestionsByType('unit-1');
  const oneSum = Object.values(one).reduce((a, b) => a + b, 0);
  assert.ok(oneSum > 0 && oneSum < all.choice + all.code, '单单元题量应大于0且小于全库');
  const none = countQuestionsByType('__not_exist__');
  assert.deepEqual(none, { choice: 0, truefalse: 0, multi: 0, fill: 0, short: 0, code: 0 });
});


// ── 分块写入:把整卷切成小块规避 WAF 体积阈值 ──
test('chunkArray:按大小切块,不丢题不重复,末块可不足', () => {
  const xs = Array.from({ length: 44 }, (_, i) => i);
  const chunks = chunkArray(xs, 16);
  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks.map((c) => c.length), [16, 16, 12]);
  assert.deepEqual(chunks.flat(), xs, '切块后重新拼接必须与原数组完全一致');
  assert.deepEqual(chunkArray([], 16), []);
  assert.deepEqual(chunkArray([1, 2, 3], 10), [[1, 2, 3]]);
});

test('每套卷分块后每块体积都低于网关阈值(按用户44题配置实测)', () => {
  const plan = { choice: 10, truefalse: 10, multi: 10, fill: 10, short: 0, code: 4 };
  const pts = { choice: 1, truefalse: 1, multi: 2, fill: 2, short: 10, code: 10 };
  const built = buildVariants('', 44, 1, plan, 3, pts);
  const objFor = (paper: { id: string }[]) => {
    const o: Record<string, unknown> = {};
    for (const q of paper) if (built.objective[q.id]) o[q.id] = built.objective[q.id];
    return o;
  };
  const bytes = (o: unknown) => Buffer.byteLength(escapeJsonForWafForTest(JSON.stringify(o)));
  const LIMIT = 16 * 1024;
  // 每套卷的每一块单独估算请求体(复刻 exam_append_variant_chunk 参数)
  for (const v of built.variants) {
    for (const part of chunkArray(v.paper, 16)) {
      const body = { p_exam_id: 999, p_label: v.label, p_paper: part, p_objective: objFor(part) };
      assert.ok(bytes(body) < LIMIT, `${v.label} 卷一块 ${(bytes(body)/1024).toFixed(1)}KB 应低于 ${LIMIT/1024}KB`);
    }
  }
  // A→B→C 顺序写入后恰好三套,下标与卷别一致
  assert.deepEqual(built.variants.map((v) => v.label), ['A', 'B', 'C']);
});

test('默认49题/100分配置:主卷 insert 为空,每块8题均远低于网关阈值', () => {
  const plan = { choice: 20, truefalse: 10, multi: 10, fill: 5, short: 0, code: 4 };
  const pts = { choice: 1, truefalse: 1, multi: 2, fill: 2, short: 10, code: 10 };
  const built = buildVariants('', 49, 1, plan, 3, pts);
  assert.equal(built.variants.length, 3);
  assert.equal(built.variants[0].paper.length, 49);
  assert.equal(built.total, 100);
  const bytes = (o: unknown) => Buffer.byteLength(escapeJsonForWafForTest(JSON.stringify(o)));
  // 主卷 insert 只带元数据 + 空 paper,彻底避开体积阈值
  assert.ok(bytes({ code: 'unit1-quiz-01', paper: [], variants: null, published: false }) < 1024);
  for (const v of built.variants) {
    const parts = chunkArray(v.paper, 8);
    assert.equal(parts.length, 7);
    for (const part of parts) {
      const o: Record<string, unknown> = {};
      for (const q of part) if (built.objective[q.id]) o[q.id] = built.objective[q.id];
      const body = { p_exam_id: 999, p_label: v.label, p_paper: part, p_objective: o };
      assert.ok(bytes(body) < 8 * 1024, `${v.label} 卷一块 ${(bytes(body)/1024).toFixed(1)}KB 应低于 8KB`);
    }
  }
});

test('题库导出文件可供数据库组卷:题号唯一、快照不含答案、判分规则完整', () => {
  const rows = JSON.parse(readFileSync(new URL('../../docs/question-bank.json', import.meta.url), 'utf8')) as Record<string, any>[];
  const expected =
    conceptQuestions.length +
    examQuestions.length +
    examQuestionsExtra.length +
    examQuestionsExtra2.length +
    examQuestionsExtra3.length +
    examQuestionsExtra4.length;
  assert.equal(rows.length, expected, '导出文件必须覆盖源码题库全部题目');
  assert.equal(new Set(rows.map((r) => r.id)).size, expected, '题号必须唯一');
  const modes = new Set(['set', 'any', 'keyword', 'ratio']);
  for (const row of rows) {
    const paper = row.paper_base as Record<string, unknown>;
    const objective = row.objective_base as Record<string, unknown>;
    assert.equal(paper.id, row.id);
    assert.equal(paper.type, row.type);
    assert.ok(typeof paper.prompt === 'string' && paper.prompt.length > 0);
    assert.ok(!('answer' in paper), `${row.id} 的卷面快照不能包含答案`);
    assert.ok(!('explanation' in paper), `${row.id} 的卷面快照不能包含解析`);
    assert.ok(modes.has(String(objective.mode)), `${row.id} 判分模式非法`);
    assert.ok(Array.isArray(objective.answer), `${row.id} 判分答案必须是数组`);
    assert.ok(!('points' in paper) && !('points' in objective), `${row.id} 分值应由组卷 RPC 按题型写入`);
  }
});

// ── 抽题范围筛选:多单元 / 知识点 / 技能点 / 排除关键词 ──────────────

test('filterExamPool:多选单元等于各单元并集,空数组视为全部', () => {
  const u1 = filterExamPool({ units: ['unit-1'] });
  const u2 = filterExamPool({ units: ['unit-2'] });
  const both = filterExamPool({ units: ['unit-1', 'unit-2'] });
  assert.equal(both.length, u1.length + u2.length, '多选单元应取并集');
  assert.ok(both.every((q) => q.unitId === 'unit-1' || q.unitId === 'unit-2'));
  assert.equal(filterExamPool({ units: [] }).length, ALL_QUESTIONS.length);
  assert.equal(filterExamPool().length, ALL_QUESTIONS.length);
  // 五个单元都选 = 全库
  const allFive = filterExamPool({ units: ['unit-1', 'unit-2', 'unit-3', 'unit-4', 'unit-5'] });
  assert.equal(allFive.length, ALL_QUESTIONS.length);
});

test('filterExamPool:知识点包含 / 排除,且与单元条件取交集', () => {
  const only = filterExamPool({ objectives: ['04-beautifulsoup-1', '04-beautifulsoup-2'] });
  assert.ok(only.length > 0);
  assert.ok(only.every((q) => q.objectiveId === '04-beautifulsoup-1' || q.objectiveId === '04-beautifulsoup-2'));

  const excluded = filterExamPool({ excludeObjectives: ['01-environment-1'] });
  assert.equal(excluded.length, ALL_QUESTIONS.filter((q) => q.objectiveId !== '01-environment-1').length);
  assert.ok(excluded.every((q) => q.objectiveId !== '01-environment-1'));

  // 只考单元二,但要排除解析里的某个知识点
  const intersect = filterExamPool({ units: ['unit-2'], excludeObjectives: ['04-beautifulsoup-1'] });
  assert.ok(intersect.length > 0);
  assert.ok(intersect.every((q) => q.unitId === 'unit-2' && q.objectiveId !== '04-beautifulsoup-1'));
});

test('filterExamPool:技能点按"题目自身 ∪ 所属课程"判定,可只考也可排除', () => {
  const parse = filterExamPool({ skills: ['解析'] });
  assert.ok(parse.length > 0);
  assert.ok(parse.every((q) => questionSkills(q).includes('解析')));
  assert.ok(parse.some((q) => q.lessonId === '04-beautifulsoup'));
  assert.ok(!parse.some((q) => q.lessonId === '11-anti-crawling' && !questionSkills(q).includes('解析')));

  const noParse = filterExamPool({ excludeSkills: ['解析'] });
  assert.ok(noParse.every((q) => !questionSkills(q).includes('解析')));

  // 联合筛选:单元三 + 只考"存储"技能 → 只剩 JSON/存储课与综合项目里的题
  const storage = filterExamPool({ units: ['unit-3'], skills: ['存储'] });
  assert.ok(storage.length > 0);
  assert.ok(storage.every((q) => q.unitId === 'unit-3' && questionSkills(q).includes('存储')));
  assert.ok(storage.every((q) => q.lessonId === '09-json-and-storage'));

  const both = filterExamPool({ skills: ['解析', '分页'] });
  assert.ok(both.every((q) => {
    const s = questionSkills(q);
    return s.includes('解析') || s.includes('分页');
  }));
});

test('排除关键词:ASCII 整词匹配(re 不误杀 requests),中文按子串,命中即剔除', () => {
  // 整词语义
  assert.equal(textMatchesKeyword('用 re.findall 提取', 're'), true);
  assert.equal(textMatchesKeyword('import re', 're'), true);
  assert.equal(textMatchesKeyword('requests 发送请求', 're'), false);
  assert.equal(textMatchesKeyword('return response', 're'), false);
  assert.equal(textMatchesKeyword('用正则表达式提取', '正则'), true);
  assert.equal(textMatchesKeyword('不用正则也能解析', '正则'), true);

  const noRe = filterExamPool({ excludeKeywords: ['re'] });
  assert.ok(noRe.length < ALL_QUESTIONS.length, '应剔除含 re 的题');
  assert.ok(noRe.every((q) => !/textMatches/.test('')));
  // 依赖 requests 的题不能被误杀
  assert.ok(noRe.some((q) => q.id === 'exm-03-f1'), '含 requests 的题不应被 re 误杀');
  // re.findall 编程题应被剔除
  assert.ok(!noRe.some((q) => q.id === 'exm-y2-c05'));
  // 与其它条件叠加
  const noReUnit2 = filterExamPool({ units: ['unit-2'], excludeKeywords: ['re', '正则'] });
  assert.ok(noReUnit2.length > 0 && noReUnit2.length < ALL_QUESTIONS.filter((q) => q.unitId === 'unit-2').length);
});

test('buildPaper / buildVariants 只在筛选后的题池里抽题', () => {
  const filter: ExamPoolFilter = { units: ['unit-2', 'unit-3'], excludeKeywords: ['re'], excludeObjectives: ['05-xpath-3'] };
  const pool = filterExamPool(filter);
  const allowed = new Set(pool.map((q) => q.id));
  const built = buildPaper('', 12, 5, { choice: 4, multi: 3, fill: 2, code: 2 }, undefined, filter);
  assert.equal(built.paper.length, 12);
  for (const q of built.paper) {
    assert.ok(allowed.has(q.id), `${q.id} 不在筛选后的题池中`);
  }
  // 卷面快照不带 unitId/objectiveId,题池内已有单元与知识点约束
  assert.ok(pool.every((q) => (q.unitId === 'unit-2' || q.unitId === 'unit-3') && q.objectiveId !== '05-xpath-3'));
  const variants = buildVariants('', 10, 5, { choice: 3, multi: 2, fill: 2, code: 2 }, 3, undefined, filter);
  assert.equal(variants.variants.length, 3);
  for (const v of variants.variants) {
    for (const q of v.paper) assert.ok(allowed.has(q.id), `${v.label}/${q.id} 越出筛选池`);
  }
  // countQuestionsByType / ByDifficulty 与筛选一致
  const counts = countQuestionsByType('', filter);
  const sum = Object.values(counts).reduce((a, b) => a + b, 0);
  assert.equal(sum, pool.length);
  const diff = countQuestionsByDifficulty('', filter);
  const diffSum = Object.values(diff).reduce((a, m) => a + m[1] + m[2] + m[3], 0);
  assert.equal(diffSum, pool.length);
});

test('筛选面板选项:知识点覆盖全部教学目标且按单元排序,技能点为五个维度', () => {
  const objs = objectiveOptions();
  const expected = designList.reduce((n, d) => n + d.objectives.length, 0);
  assert.equal(objs.length, expected);
  assert.equal(new Set(objs.map((o) => o.id)).size, expected);
  const unitOrder = ['unit-1', 'unit-2', 'unit-3', 'unit-4', 'unit-5'];
  const seq = objs.map((o) => unitOrder.indexOf(o.unitId));
  assert.ok(seq.every((v, i) => i === 0 || v >= seq[i - 1]), '知识点应按单元顺序排列');
  assert.deepEqual(skillOptions(), [...skillDomains]);
  // 每个知识点都至少能筛出 1 道题
  for (const o of objs) {
    assert.ok(matchesPoolFilter(ALL_QUESTIONS.find((q) => q.objectiveId === o.id)!, { objectives: [o.id] }));
    assert.ok(ALL_QUESTIONS.some((q) => q.objectiveId === o.id), `知识点 ${o.id} 没有对应题目`);
  }
});

// 与生产一致的转义估算(内联,避免测试依赖 fetch 环境)
function escapeJsonForWafForTest(json: string): string {
  const bad = new Set(['<', '>', '{', '}', '|', '&', '`', '$', '(', ')', ';', '=', "'", '"']);
  let out = '', inStr = false;
  for (let i = 0; i < json.length; i++) {
    const ch = json[i];
    if (!inStr) { out += ch; if (ch === '"') inStr = true; continue; }
    if (ch === '\\') { out += ch; i += 1; if (i < json.length) out += json[i]; continue; }
    if (ch === '"') { inStr = false; out += ch; continue; }
    out += bad.has(ch) ? `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}` : ch;
  }
  return out;
}
