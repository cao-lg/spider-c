/**
 * 课程健康度审计(临时工具):
 * 从 course / design / questions / tasks / exam-questions 五个数据源统计
 * 「目标—内容—练习—评价」的覆盖与对齐情况,输出可直接阅读的 Markdown。
 *
 * 运行:node scripts/audit-curriculum.ts
 */
import { lessons, units, unitTests, courseTests, skillDomains } from '../src/data/course.ts';
import { designList } from '../src/data/design.ts';
import { conceptQuestions } from '../src/data/questions.ts';
import { allLessonTasks, lessonTaskList, lessonTasks, unitTestTasks, courseTestTasks } from '../src/data/tasks.ts';
import { examQuestions } from '../src/data/exam-questions.ts';
import { examQuestionsExtra } from '../src/data/exam-questions-extra.ts';
import { examQuestionsExtra2 } from '../src/data/exam-questions-extra2.ts';

const ALL = [...conceptQuestions, ...examQuestions, ...examQuestionsExtra, ...examQuestionsExtra2];
const objectives = designList.flatMap((d) => d.objectives.map((o) => ({ ...o, lessonId: d.lessonId })));

function pct(a: number, b: number): string {
  return b === 0 ? '—' : `${Math.round((a / b) * 100)}%`;
}

console.log('# 课程健康度审计\n');
console.log(`课程 ${lessons.length} 节 / 单元 ${units.length} 个 / 单元测 ${unitTests.length} 套 / 综合测试 ${courseTests.length} 套`);
console.log(`设计卡 ${designList.length} 张 / 教学目标 ${objectives.length} 条 / 概念题 ${conceptQuestions.length} 道 / 考试题库 ${ALL.length} 道\n`);

// ── 1. 逐课覆盖 ───────────────────────────────────────────────
console.log('## 1. 逐课：目标 · 概念题 · 实操 · 靶站\n');
console.log('| 课 | 时长 | 目标数 | 概念题 | 目标覆盖 | 实操任务 | 靶站 | 时间轴合计 |');
console.log('|---|---|---|---|---|---|---|---|');
const uncoveredObjectives: string[] = [];
for (const lesson of lessons) {
  const design = designList.find((d) => d.lessonId === lesson.id);
  const objs = design?.objectives ?? [];
  const quiz = conceptQuestions.filter((q) => q.lessonId === lesson.id);
  const covered = objs.filter((o) => conceptQuestions.some((q) => q.objectiveId === o.id));
  for (const o of objs) {
    const n = conceptQuestions.filter((q) => q.objectiveId === o.id).length;
    if (n === 0) uncoveredObjectives.push(`${lesson.id} :: ${o.id} (${o.statement.slice(0, 24)}…)`);
  }
  const timeline = (design?.timeline ?? []).reduce((s, b) => s + b.min, 0);
  const drift = timeline !== lesson.duration ? `⚠ ${timeline}/${lesson.duration}` : `${timeline}`;
  console.log(
    `| ${lesson.id} | ${lesson.duration} | ${objs.length} | ${quiz.length} | ${covered.length}/${objs.length} (${pct(covered.length, objs.length)}) | ${lessonTaskList(lesson.id).length > 0 ? '有' : '✗ 无'} | ${lesson.practiceTarget ? '有' : '—'} | ${drift} |`,
  );
}

// ── 2. 目标覆盖盲区 ───────────────────────────────────────────
console.log(`\n## 2. 目标覆盖盲区\n`);
console.log(`- 完全没有任何概念题覆盖的目标:**${uncoveredObjectives.length} / ${objectives.length}**`);
for (const u of uncoveredObjectives.slice(0, 30)) console.log(`  - ${u}`);

// ── 3. 认知层级分布 ───────────────────────────────────────────
console.log('\n## 3. 认知层级（Bloom）分布\n');
const bloomName: Record<string, string> = { remember: '记忆', understand: '理解', apply: '应用', analyze: '分析' };
const objBloom: Record<string, number> = {};
const quizBloom: Record<string, number> = {};
for (const o of objectives) objBloom[o.bloom] = (objBloom[o.bloom] ?? 0) + 1;
for (const q of conceptQuestions) if (q.level) quizBloom[q.level] = (quizBloom[q.level] ?? 0) + 1;
console.log('| 层级 | 教学目标 | 概念题 |');
console.log('|---|---|---|');
for (const k of ['remember', 'understand', 'apply', 'analyze']) {
  console.log(`| ${bloomName[k]} | ${objBloom[k] ?? 0} | ${quizBloom[k] ?? 0} |`);
}

// ── 4. 概念题元数据完备性 ─────────────────────────────────────
console.log('\n## 4. 概念题元数据完备性\n');
const noObj = conceptQuestions.filter((q) => !q.objectiveId);
const noLevel = conceptQuestions.filter((q) => !q.level);
const noAnchor = conceptQuestions.filter((q) => !q.anchor);
const noMisc = conceptQuestions.filter((q) => !q.misconception);
const noExpl = conceptQuestions.filter((q) => !q.explanation);
const choiceNoFb = conceptQuestions.filter(
  (q) => (q.type === 'choice' || q.type === 'multi') && (q.optionFeedback ?? []).length !== (q.options ?? []).length,
);
console.log(`| 项目 | 缺失数 | 占比 |`);
console.log(`|---|---|---|`);
console.log(`| 未关联目标 objectiveId | ${noObj.length} | ${pct(noObj.length, conceptQuestions.length)} |`);
console.log(`| 未标认知层级 level | ${noLevel.length} | ${pct(noLevel.length, conceptQuestions.length)} |`);
console.log(`| 未标课内锚点 anchor | ${noAnchor.length} | ${pct(noAnchor.length, conceptQuestions.length)} |`);
console.log(`| 未标误区 misconception | ${noMisc.length} | ${pct(noMisc.length, conceptQuestions.length)} |`);
console.log(`| 无解析 explanation | ${noExpl.length} | ${pct(noExpl.length, conceptQuestions.length)} |`);
console.log(`| 选择题诊断反馈不全 | ${choiceNoFb.length} | ${pct(choiceNoFb.length, conceptQuestions.filter((q) => q.type === 'choice' || q.type === 'multi').length)} |`);

// ── 5. 单元：目标 · 概念题 · 单元测 ───────────────────────────
console.log('\n## 5. 单元级覆盖\n');
console.log('| 单元 | 课时 | 目标数 | 概念题 | 单元测实操题 | 单元测总分 |');
console.log('|---|---|---|---|---|---|');
for (const unit of units) {
  const unitLessons = lessons.filter((l) => l.unitId === unit.id);
  const objCount = designList
    .filter((d) => unitLessons.some((l) => l.id === d.lessonId))
    .reduce((s, d) => s + d.objectives.length, 0);
  const quizCount = conceptQuestions.filter((q) => q.unitId === unit.id).length;
  const testId = unitTests.find((t) => t.unitId === unit.id)?.id ?? '';
  const tasks = unitTestTasks[testId] ?? [];
  const score = tasks.reduce((s, t) => s + t.maxScore, 0);
  console.log(`| ${unit.id} ${unit.title} | ${unitLessons.length} | ${objCount} | ${quizCount} | ${tasks.length} | ${score} |`);
}

// ── 6. 考试题库矩阵 ───────────────────────────────────────────
console.log('\n## 6. 考试题库：题型 × 单元\n');
const types = ['choice', 'truefalse', 'multi', 'fill', 'short', 'code'] as const;
const tName: Record<string, string> = { choice: '单选', truefalse: '判断', multi: '多选', fill: '填空', short: '简答', code: '编程' };
console.log(`| 单元 | ${types.map((t) => tName[t]).join(' | ')} | 合计 |`);
console.log(`|---|${types.map(() => '---').join('|')}|---|`);
for (const unit of units) {
  const cells = types.map((t) => ALL.filter((q) => q.unitId === unit.id && q.type === t).length);
  console.log(`| ${unit.id} | ${cells.join(' | ')} | ${cells.reduce((a, b) => a + b, 0)} |`);
}
const allCells = types.map((t) => ALL.filter((q) => q.type === t).length);
console.log(`| **合计** | ${allCells.join(' | ')} | ${ALL.length} |`);
const unassigned = ALL.filter((q) => !units.some((u) => u.id === q.unitId));
console.log(`\n- 单元归属无效的题:${unassigned.length} 道`);

// ── 7. 综合测试 ───────────────────────────────────────────────
console.log('\n## 7. 综合测试（10 套）\n');
console.log('| 套 | 题数 | 总分 | 技能覆盖 |');
console.log('|---|---|---|---|');
for (const t of courseTests) {
  const tasks = courseTestTasks[t.id] ?? [];
  const score = tasks.reduce((s, x) => s + x.maxScore, 0);
  const skills = Array.from(new Set(tasks.flatMap((x) => x.skills))).join('、') || '—';
  console.log(`| ${t.id} ${t.topic} | ${tasks.length} | ${score} | ${skills} |`);
}

// ── 8. 技能维度覆盖 ───────────────────────────────────────────
console.log('\n## 8. 技能维度覆盖\n');
console.log('| 技能 | 课时数 | 概念题数 | 实操任务数 |');
console.log('|---|---|---|---|');
for (const skill of skillDomains) {
  const lessonN = lessons.filter((l) => l.skills.includes(skill)).length;
  const quizN = conceptQuestions.filter((q) => (q.skills ?? []).includes(skill)).length;
  const taskN = allLessonTasks().filter((t) => t.skills.includes(skill)).length;
  console.log(`| ${skill} | ${lessonN} | ${quizN} | ${taskN} |`);
}

// ── 9. 结论性计数 ─────────────────────────────────────────────
console.log('\n## 9. 关键计数\n');
console.log(`- 教学目标:${objectives.length} 条,其中 0 覆盖 ${uncoveredObjectives.length} 条`);
console.log(`- 概念题:${conceptQuestions.length} 道,其中未关联目标 ${noObj.length} 道`);
console.log(`- 课内实操任务:${allLessonTasks().length} 个(覆盖 ${Object.keys(lessonTasks).length}/${lessons.length} 课)`);
console.log(`- 单元测实操:${Object.values(unitTestTasks).reduce((s, a) => s + a.length, 0)} 个`);
console.log(`- 综合测试实操:${Object.values(courseTestTasks).reduce((s, a) => s + a.length, 0)} 个`);
console.log(`- 有靶站的课:${lessons.filter((l) => l.practiceTarget).length}/${lessons.length}`);
