// 目录一致性校验 —— npm run build 前自动执行(prebuild)
//
// 为什么需要它:
//   课程元数据有两处来源 —— src/data/course.ts(全站导航/报告用)与每篇 mdx 的 frontmatter
//   (Astro 内容集合用)。两者一旦漂移,典型症状是"导航写 40 分钟、正文写 45 分钟"、
//   "改了标题但侧边栏没变",而构建仍然通过。这类错误只能靠机器比对。
//
// 运行:node scripts/check-catalog.ts(无需编译,Node 原生剥离类型)

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { lessons, units, unitTests, courseTests } from '../src/data/course.ts';
import { lessonTasks, lessonTaskList, allLessonTasks, unitTestTasks } from '../src/data/tasks.ts';
import { conceptQuestions, misconceptionLabels } from '../src/data/questions.ts';
import { designList } from '../src/data/design.ts';
import { examQuestions } from '../src/data/exam-questions.ts';
import { examQuestionsExtra } from '../src/data/exam-questions-extra.ts';
import { examQuestionsExtra2 } from '../src/data/exam-questions-extra2.ts';
import { examQuestionsExtra3 } from '../src/data/exam-questions-extra3.ts';
import { examQuestionsExtra4 } from '../src/data/exam-questions-extra4.ts';
import { difficultyLabel, difficultyMix, estimateDifficulty } from '../src/lib/difficulty.ts';
import { findUnsafeTags } from '../src/lib/question-html.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const errors: string[] = [];
const warnings: string[] = [];

function fail(msg: string) {
  errors.push(msg);
}

function warn(msg: string) {
  warnings.push(msg);
}

type FrontMatter = Record<string, string | string[]>;

/** 只解析本项目用到的 YAML 子集:key: scalar 与 key:\n  - item */
function parseFrontMatter(text: string, file: string): FrontMatter {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) {
    fail(`${file}: 缺少 frontmatter`);
    return {};
  }
  const out: FrontMatter = {};
  let currentKey = '';
  for (const rawLine of m[1].split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const listItem = line.match(/^\s+-\s+(.*)$/);
    if (listItem) {
      const arr = (out[currentKey] as string[]) ?? [];
      arr.push(stripQuotes(listItem[1]));
      out[currentKey] = arr;
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    currentKey = kv[1];
    const value = kv[2].trim();
    out[currentKey] = value === '' ? [] : stripQuotes(value);
  }
  return out;
}

function stripQuotes(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

// ── 1. mdx 与 course.ts 的一一对应 ─────────────────────────────
// 元数据已在 v2 收敛到 course.ts,mdx 只保留 id。这里校验:
//   文件存在且命名一致、id 有效、正文非空、不再出现重复的元数据字段。
const tutorialDir = join(root, 'src/content/tutorials');
const files = readdirSync(tutorialDir).filter((f) => f.endsWith('.mdx'));
const seen = new Set<string>();
const METADATA_KEYS = ['title', 'slug', 'unitId', 'order', 'duration', 'summary', 'goals'];

for (const file of files) {
  const text = readFileSync(join(tutorialDir, file), 'utf8');
  const fm = parseFrontMatter(text, file);
  const id = String(fm.id ?? '');
  const lesson = lessons.find((l) => l.id === id);
  if (!lesson) {
    fail(`${file}: frontmatter id="${id}" 在 course.ts 中不存在`);
    continue;
  }
  if (seen.has(id)) fail(`${file}: id "${id}" 重复出现`);
  seen.add(id);

  if (file !== `${id}.mdx`) {
    fail(`${file}: 文件名必须与 id 一致(应为 ${id}.mdx)`);
  }

  for (const key of Object.keys(fm)) {
    if (key === 'id') continue;
    if (METADATA_KEYS.includes(key)) {
      fail(`${file}: frontmatter 里不应再写 "${key}" —— 元数据的唯一来源是 course.ts`);
    } else {
      warnings.push(`${file}: 未使用的 frontmatter 字段 "${key}"`);
    }
  }

  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  if (body.trim().length < 200) {
    fail(`${file}: 正文过短(${body.trim().length} 字符),可能内容丢失`);
  }
}

for (const lesson of lessons) {
  if (!seen.has(lesson.id)) fail(`course.ts 中的课程 ${lesson.id} 缺少对应的 mdx 正文`);
}

// ── 2. 任务与题目的引用完整性 ──────────────────────────────────
const lessonIds = new Set(lessons.map((l) => l.id));
const unitIds = new Set(units.map((u) => u.id));

const taskIds = new Set<string>();
for (const key of Object.keys(lessonTasks)) {
  if (!lessonIds.has(key)) fail(`tasks.ts 中的 lessonTasks['${key}'] 没有对应课程`);
  const list = lessonTaskList(key);
  if (list.length === 0) fail(`课程 ${key} 的任务列表为空`);
  // 分层步骤要能按序号读:多任务课的标题必须带「步骤 k/n」
  if (list.length > 1) {
    list.forEach((t, i) => {
      if (!t.title.includes(`步骤 ${i + 1}/${list.length}`)) {
        fail(`多任务课 ${key} 的第 ${i + 1} 个任务标题应含「步骤 ${i + 1}/${list.length}」`);
      }
    });
  }
  for (const t of list) {
    if (taskIds.has(t.id)) fail(`任务 id 重复:${t.id}`);
    taskIds.add(t.id);
    if (!t.starter?.trim()) fail(`任务 ${t.id} 缺少 starter`);
    if (!t.check?.trim()) fail(`任务 ${t.id} 缺少 check 判分逻辑`);
    if (!(t.maxScore > 0)) fail(`任务 ${t.id} 的 maxScore 非法`);
  }
}

for (const key of Object.keys(unitTestTasks)) {
  const testId = unitTests.find((t) => t.id === key);
  if (!testId) fail(`tasks.ts 中的 unitTestTasks['${key}'] 没有对应单元测试`);
  if ((unitTestTasks[key] ?? []).length === 0) fail(`单元测试 ${key} 没有任何实操题`);
}

// ── 3. 概念题与设计层 ─────────────────────────────────────────
const objectiveIds = new Set(designList.flatMap((d) => d.objectives.map((o) => o.id)));

for (const q of conceptQuestions) {
  if (!lessonIds.has(q.lessonId)) fail(`题目 ${q.id} 指向不存在的课程 ${q.lessonId}`);
  if (!unitIds.has(q.unitId)) fail(`题目 ${q.id} 指向不存在的单元 ${q.unitId}`);
  if (q.objectiveId && !objectiveIds.has(q.objectiveId)) {
    fail(`题目 ${q.id} 指向不存在的目标 ${q.objectiveId}`);
  }
  if (q.type === 'choice') {
    const opts = q.options ?? [];
    const idx = Number(q.answer[0]);
    if (!Number.isInteger(idx) || idx < 0 || idx >= opts.length) {
      fail(`题目 ${q.id} 答案索引越界`);
    }
    if ((q.optionFeedback ?? []).length !== opts.length) {
      fail(`题目 ${q.id} 诊断反馈数量与选项不一致`);
    }
  }
  if (q.type === 'multi') {
    // 多选按集合判分:正确项至少 2 个,且每个"错误选项"都要写诊断,
    // 否则学生多选了也只会看到"正确答案是…",失去诊断价值。
    const opts = q.options ?? [];
    if (opts.length < 3) fail(`多选题 ${q.id} 至少需要 3 个选项`);
    if (q.answer.length < 2) fail(`多选题 ${q.id} 的正确项少于 2 个,应改用单选`);
    if ((q.optionFeedback ?? []).length !== opts.length) {
      fail(`多选题 ${q.id} 诊断反馈数量与选项不一致`);
    }
    for (const a of q.answer) {
      const idx = Number(a);
      if (!Number.isInteger(idx) || idx < 0 || idx >= opts.length) fail(`多选题 ${q.id} 答案索引越界:${a}`);
    }
    for (let i = 0; i < opts.length; i += 1) {
      if (q.answer.includes(String(i))) continue;
      if (!(q.optionFeedback?.[i] ?? '').trim()) {
        fail(`多选题 ${q.id} 的第 ${String.fromCharCode(65 + i)} 项是错误选项,但缺少诊断反馈`);
      }
    }
  }
  if (q.type === 'fill') {
    const accept = q.accept ?? q.answer;
    if (!accept || accept.length === 0 || accept.some((a) => !String(a).trim())) {
      fail(`填空题 ${q.id} 缺少可接受答案(accept)`);
    }
  }
  if (q.misconception && !misconceptionLabels[q.misconception]) {
    fail(`题目 ${q.id} 使用未登记的误区标签 ${q.misconception}`);
  }
}

// ── 3b. 目标覆盖:每个目标至少 1 道概念题或 1 个课内实操 ──────────
// 这条以前只写在注释里,代码没实现:新增目标后没人给它出题,构建照样通过。
const lessonOfObjective = new Map<string, string>();
for (const d of designList) {
  for (const o of d.objectives) lessonOfObjective.set(o.id, d.lessonId);
}
const conceptByObjective = new Map<string, number>();
for (const q of conceptQuestions) {
  if (!q.objectiveId) continue;
  conceptByObjective.set(q.objectiveId, (conceptByObjective.get(q.objectiveId) ?? 0) + 1);
}
for (const [objectiveId, lessonId] of lessonOfObjective) {
  const hasConcept = (conceptByObjective.get(objectiveId) ?? 0) > 0;
  const hasTask = lessonTaskList(lessonId).length > 0;
  if (!hasConcept && !hasTask) {
    fail(`目标 ${objectiveId} 既没有概念题,也没有课内实操任务,无法评价`);
  }
}

// 课内检查点是「必做 3 题 + 课后巩固」,题量不足 3 题会退化成整卷必做
for (const lesson of lessons) {
  const n = conceptQuestions.filter((q) => q.lessonId === lesson.id).length;
  if (n < 3) fail(`课程 ${lesson.id} 只有 ${n} 道概念题,不足课内检查点要求的 3 题`);
}
// 单元概念卷按目标分层抽题,题库太薄会抽不满
for (const unit of units) {
  const n = conceptQuestions.filter((q) => q.unitId === unit.id).length;
  if (n < 10) fail(`单元 ${unit.id} 只有 ${n} 道概念题,不足以支撑单元概念卷抽题`);
}

// 题型与认知层级匹配:标为"分析"的目标不能只用单选/判断题评价。
// 单选只要认出关键词就能选对,测不到"同时判断多个命题";多选/填空才要求自己产出判断。
const analyticObjectives = new Set(
  designList.flatMap((d) => d.objectives.filter((o) => o.bloom === 'analyze').map((o) => o.id)),
);
const nonChoiceObjectives = new Set(
  conceptQuestions.filter((q) => q.type === 'multi' || q.type === 'fill').map((q) => q.objectiveId ?? ''),
);
for (const objectiveId of analyticObjectives) {
  if (!nonChoiceObjectives.has(objectiveId)) {
    fail(`分析层目标 ${objectiveId} 只有单选/判断题,题型与认知层级不匹配`);
  }
}

// ── 3c. 时间轴与先修关系 ──────────────────────────────────────
// 「时间轴合计 = 课时时长」也是文档写了但没校验的一条:改课时忘改设计卡,课时就不自洽。
// 注意 lesson.order 是"单元内序号"(每单元从 1 开始),先修比较必须用全站顺序。
const lessonSeq = new Map(lessons.map((l, i) => [l.id, i]));
for (const d of designList) {
  const lesson = lessons.find((l) => l.id === d.lessonId);
  if (!lesson) continue;
  const sum = d.timeline.reduce((s, b) => s + b.min, 0);
  if (sum !== lesson.duration) {
    fail(`设计卡 ${d.lessonId} 时间轴合计 ${sum} 分钟,与课时 ${lesson.duration} 分钟不一致`);
  }
  if (d.timeline.some((b) => !(b.min > 0))) {
    fail(`设计卡 ${d.lessonId} 存在非正的环节时长`);
  }
  for (const pre of d.prerequisites) {
    const target = lessons.find((l) => l.id === pre);
    if (!target) {
      fail(`设计卡 ${d.lessonId} 的先修课 ${pre} 不存在`);
      continue;
    }
    if ((lessonSeq.get(pre) ?? 0) >= (lessonSeq.get(d.lessonId) ?? 0)) {
      fail(`设计卡 ${d.lessonId} 的先修课 ${pre} 排在本课之后,先修关系失效`);
    }
  }
}

// ── 3d. 考试题库:目标标注与可抽题池覆盖 ────────────────────────
// 组卷虽按题型配额抽题,但「这个目标考试里到底考没考」必须可回答:
// 每道扩展题都要有 objectiveId,每个目标在可抽题池里至少要有一题。
const examExtras = [
  ...examQuestions,
  ...examQuestionsExtra,
  ...examQuestionsExtra2,
  ...examQuestionsExtra3,
  ...examQuestionsExtra4,
];
const examIds = new Set<string>();
for (const q of examExtras) {
  if (examIds.has(q.id)) fail(`考试题 ${q.id} 重复`);
  examIds.add(q.id);
  if (!lessonIds.has(q.lessonId)) fail(`考试题 ${q.id} 指向不存在的课程 ${q.lessonId}`);
  if (!unitIds.has(q.unitId)) fail(`考试题 ${q.id} 指向不存在的单元 ${q.unitId}`);
  if (!q.objectiveId) fail(`考试题 ${q.id} 缺少 objectiveId,组卷约束与目标报告都会漏掉它`);
  else if (!objectiveIds.has(q.objectiveId)) fail(`考试题 ${q.id} 指向不存在的目标 ${q.objectiveId}`);
}
if (conceptQuestions.some((q) => !q.objectiveId)) {
  fail('存在未关联 objectiveId 的概念题');
}
const poolObjectives = new Set<string>();
for (const q of conceptQuestions) if (q.objectiveId) poolObjectives.add(q.objectiveId);
for (const q of examExtras) if (q.objectiveId) poolObjectives.add(q.objectiveId);
for (const objectiveId of lessonOfObjective.keys()) {
  if (!poolObjectives.has(objectiveId)) fail(`目标 ${objectiveId} 在正式考试可抽题池里没有任何题`);
}

// ── 3e. 难度分档:每题可归类,且每个单元三档都不为空 ──────────────
// 组卷按「基础 25% / 进阶 50% / 挑战 25%」分配配额;若某个单元整档为空,
// 单元卷就只能靠降级抽题,A/B/C 的难度构成会当场散掉。
const poolAll = [...conceptQuestions, ...examExtras];
const diffByUnit = new Map<string, Record<1 | 2 | 3, number>>();
for (const q of poolAll) {
  const { difficulty } = estimateDifficulty({ type: q.type, level: q.level });
  const unitId = (q as { unitId?: string }).unitId ?? '';
  const bucket = diffByUnit.get(unitId) ?? { 1: 0, 2: 0, 3: 0 };
  bucket[difficulty] += 1;
  diffByUnit.set(unitId, bucket);
}
for (const unit of units) {
  const bucket = diffByUnit.get(unit.id);
  if (!bucket) {
    fail(`单元 ${unit.id} 没有任何题可估难度`);
    continue;
  }
  for (const d of [1, 2, 3] as const) {
    if (bucket[d] < 8) {
      warn(`单元 ${unit.id} 的「${difficultyLabel(d)}」只有 ${bucket[d]} 题,单元卷按难度分层抽题时会降级`);
    }
  }
}
const diffTotal = difficultyMix(poolAll.map((q) => ({ type: q.type, level: q.level })));
if (diffTotal[1] + diffTotal[2] + diffTotal[3] !== poolAll.length) {
  fail('难度分档统计与题库总量不符');
}

// ── 3f. 试题题干质量:截断/占位/空位不清在构建期拦截 ──────────────
// 真实事故:填空题干写成 `requests.get(url, ______=..., timeout=10)`,
// 卷面上只剩一个孤零零的 "..."。学生看不出要填什么,题干本身就是残缺的。
// 这里对可进考卷的全部题干统一硬校验,新增题写残了构建直接失败。
const PROMPT_BAD_PATTERNS: [RegExp, string][] = [
  [/\.\.\.|…/, '含省略号(.../…),题干疑似不完整,请把省略处写清楚'],
  [/TODO|待补|待完善|此处省略/, '含占位/待补字样'],
];
for (const q of poolAll) {
  const prompt = String((q as { prompt?: string }).prompt ?? '');
  const trimmed = prompt.trim();
  if (!trimmed) {
    fail(`试题 ${q.id} 题干为空`);
    continue;
  }
  if (trimmed.length < 8) fail(`试题 ${q.id} 题干过短(${trimmed.length} 字),不足以构成完整设问`);
  for (const [re, why] of PROMPT_BAD_PATTERNS) {
    if (re.test(prompt)) fail(`试题 ${q.id} 题干${why}`);
  }
  const openCode = (prompt.match(/<code>/g) ?? []).length;
  const closeCode = (prompt.match(/<\/code>/g) ?? []).length;
  if (openCode !== closeCode) fail(`试题 ${q.id} 题干 <code> 标签不配对(${openCode}/${closeCode})`);
  // 题库内容会以 innerHTML 渲染:只允许 <code> 等白名单内联标签。
  // 真实事故:题干写成 `HTML 文档里 <head> 与 <body> 通常是什么关系?`,
  // 浏览器把 <head>/<body> 当真实标签吞掉,学生看到的是「HTML 文档里 与 通常是什么关系?」。
  // 这里在构建期拦截,要求写成 &lt;head&gt; 或 <code>&lt;head&gt;</code>。
  const displayFields: [string, string][] = [['题干', prompt]];
  const qAny = q as { options?: unknown; explanation?: unknown; optionFeedback?: unknown };
  if (Array.isArray(qAny.options)) qAny.options.forEach((opt, i) => displayFields.push([`选项 ${i + 1}`, String(opt ?? '')]));
  if (typeof qAny.explanation === 'string') displayFields.push(['解析', qAny.explanation]);
  if (Array.isArray(qAny.optionFeedback)) {
    qAny.optionFeedback.forEach((fb, i) => displayFields.push([`选项诊断 ${i + 1}`, String(fb ?? '')]));
  }
  for (const [field, text] of displayFields) {
    const unsafe = [...new Set(findUnsafeTags(text))];
    if (unsafe.length > 0) {
      fail(`试题 ${q.id} ${field}含未转义的原始标签 ${unsafe.join(' ')}，请改写成 &lt;…&gt; 或放进 <code>&lt;…&gt;</code>`);
    }
  }
  if (/[，,、；;：:]\s*$/.test(trimmed)) fail(`试题 ${q.id} 题干以逗号/分号/冒号结尾,疑似被截断`);
  if (!/[?？。.!！）)\]>`"”]$/.test(trimmed)) fail(`试题 ${q.id} 题干结尾缺少标点,疑似被截断`);
  if (q.type === 'fill' && !/_{2,}|（\s*）|\(\s*\)/.test(prompt)) {
    fail(`试题 ${q.id} 是填空题但题干没有空位(______)`);
  }
  if ((q.type === 'choice' || q.type === 'multi') && (q.options ?? []).length < 2) {
    fail(`试题 ${q.id} 选项不足 2 个`);
  }
  if ((q.type === 'choice' || q.type === 'multi') && new Set(q.options ?? []).size !== (q.options ?? []).length) {
    fail(`试题 ${q.id} 存在重复选项`);
  }
  if (q.type === 'multi' && (q.answer ?? []).length < 2) {
    fail(`试题 ${q.id} 多选题正确项少于 2 个`);
  }
}

// ── 4. 靶站文件是否真实存在 ───────────────────────────────────
const practiceDir = join(root, 'public');
const targets = [
  ...lessons.filter((l) => l.practiceTarget).map((l) => l.practiceTarget as string),
  ...courseTests.map((t) => t.practicePath),
];
for (const target of targets) {
  const path = join(practiceDir, target.replace(/\.html$/, ''), 'index.html');
  const alt = join(practiceDir, target);
  if (!existsSync(path) && !existsSync(alt)) {
    fail(`靶站路径不存在:${target}(找不到 ${path})`);
  }
}

// ── 教师学情数据链路完整性 ───────────────────────────────────
// 这些文件被误删时,静态构建仍会成功,但教师报告或云同步会静默失效 ——
// 属于「构建通过、功能没了」的事故,只能靠机器逐个点名。
// 数据后端已从 Cloudflare D1/Pages Functions 迁到 WorkBuddy 云(Postgres):
//   教师/学生都用微信登录,云客户端是 src/lib/cloud.ts,身份白名单在服务端 teacher_roles。
const teacherChainFiles = [
  'src/pages/teacher.astro',
  'src/components/teacher-client.ts',
  'src/pages/account.astro',
  'src/components/account-client.ts',
  'src/lib/cloud.ts',
  'src/lib/cloud-config.ts',
  'src/lib/class-report.ts',
  'src/lib/merge.ts',
  'src/lib/demo-data.ts',
  'src/lib/profile.ts',
];
for (const f of teacherChainFiles) {
  if (!existsSync(join(root, f))) fail(`教师数据链路缺少关键文件:${f}`);
}

// ── 汇总 ─────────────────────────────────────────────────────
const courseTestTargets = courseTests.length;
const taskCount = Object.values(unitTestTasks).reduce((s, arr) => s + arr.length, 0);

if (warnings.length > 0) {
  console.log('\n⚠ 警告:');
  for (const w of warnings) console.log(`  - ${w}`);
}

if (errors.length > 0) {
  console.error('\n✗ 目录校验失败:');
  for (const e of errors) console.error(`  - ${e}`);
  console.error(`\n共 ${errors.length} 处问题,已阻止构建。\n`);
  process.exit(1);
}

console.log(
  `✓ 目录校验通过:${lessons.length} 课 / ${units.length} 单元 / ${unitTests.length} 单元测 / ` +
    `${courseTestTargets} 套综合测试 / ${conceptQuestions.length} 道概念题 / ` +
    `${allLessonTasks().length + taskCount} 个实操任务 / ${designList.length} 张设计卡 / ` +
    `教师数据链路 ${teacherChainFiles.length} 个文件齐备`,
);
