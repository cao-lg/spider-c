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
import { conceptQuestions } from '../../src/data/questions.ts';
import { lessons } from '../../src/data/course.ts';
import { buildPaper, buildVariants, assignVariant, hashSeed, seededShuffle, variantLabel, gradeQuestion, countQuestionsByType, chunkArray, splitCheckPoints, codeRatioValue, DEFAULT_POINTS_BY_TYPE } from '../../src/lib/exam-data.ts';

const extQuestions = [...examQuestions, ...examQuestionsExtra, ...examQuestionsExtra2];
const EXT_TYPES = ['multi', 'fill', 'short', 'code'] as const;
const ALL_TYPES = ['choice', 'truefalse', ...EXT_TYPES] as const;

test('六种题型齐备,且每种都有题目', () => {
  const all = [...conceptQuestions, ...extQuestions];
  const counts = Object.fromEntries(ALL_TYPES.map((t) => [t, 0])) as Record<string, number>;
  for (const q of all) counts[q.type] = (counts[q.type] ?? 0) + 1;
  for (const t of ALL_TYPES) assert.ok(counts[t] > 0, `题型 ${t} 没有题目`);
});

test('全库题号唯一,总量达到正式考试规模(>=280)', () => {
  const all = [...conceptQuestions, ...extQuestions];
  const ids = all.map((q) => q.id);
  assert.equal(new Set(ids).size, ids.length, '存在重复题号');
  assert.ok(all.length >= 280, `题库总量仅 ${all.length},不足以支撑多套不重复试卷`);
  const codeCount = all.filter((q) => q.type === 'code').length;
  assert.ok(codeCount >= 40, `编程题仅 ${codeCount} 道`);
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
  const codeQuestions = [...examQuestions, ...examQuestionsExtra, ...examQuestionsExtra2].filter((q) => q.type === 'code');
  assert.ok(codeQuestions.length >= 40);
  for (const q of codeQuestions) {
    const pts = splitCheckPoints(q.check);
    assert.ok(pts.length >= 2, `${q.id} 仅有 ${pts.length} 个评分点,无法体现部分得分`);
  }
});

test('题库内容不含触发云端 WAF 的字面量', () => {
  const all = [...conceptQuestions, ...examQuestions, ...examQuestionsExtra, ...examQuestionsExtra2];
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
    conceptQuestions.length + examQuestions.length + examQuestionsExtra.length + examQuestionsExtra2.length;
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
    conceptQuestions.length + examQuestions.length + examQuestionsExtra.length + examQuestionsExtra2.length;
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
