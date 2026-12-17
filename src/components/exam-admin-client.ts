/**
 * 在线考试 · 教师端(组卷 / 发布 / 成绩册)。
 *
 * 权限完全由数据库 RLS 决定:非白名单用户即使打开了这一屏,exams 的写入与
 * exam_keys 的读取都会被拒绝,前端只负责把错误说清楚。
 */
import { cloud, currentSession, onAuthChange, isTeacher, errorMessage } from '../lib/cloud';
import type { CloudSessionData } from '../lib/cloud';
import { gradeQuestion, countQuestionsByType, countQuestionsByDifficulty, splitCheckPoints, type ExamTypePlan, type ExamPointsPlan, type ExamQuestionType, type ObjectiveRule } from '../lib/exam-data';
import type { ExamQuestion } from '../lib/exam-data';
import { difficultyQuota, formatMix, type DifficultyMix } from '../lib/difficulty';
import { highlightPython } from './code-editor';

interface ExamAdminRow {
  id: number;
  code: string;
  title: string;
  class_id: string | null;
  paper: ExamQuestion[];
  duration_min: number;
  published: boolean;
  created_at: string;
  shuffle_questions?: boolean;
  shuffle_options?: boolean;
  opens_at?: string | null;
  closes_at?: string | null;
  variants?: unknown[] | null;
  max_focus_loss?: number;
  pass_pct?: number;
  exam_kind?: string;
  reveal_mode?: string;
  reveal_at?: string | null;
  paper_mode?: string;
  max_attempts?: number;
}

/** 组卷时随 variants 一并落库的元信息(旧卷没有,按缺失处理) */
interface VariantMeta {
  label?: string;
  paper?: ExamQuestion[];
  mix?: Record<string, number> | null;
  objectives?: number;
  repeat?: number;
}

function variantMetas(row: ExamAdminRow): VariantMeta[] | null {
  const list = row.variants;
  if (!Array.isArray(list) || list.length === 0) return null;
  return list as VariantMeta[];
}

/** 「基础 13 / 进阶 28 / 挑战 8」 */
function mixText(mix?: Record<string, number> | null): string {
  if (!mix) return '—';
  const easy = Number(mix['1'] ?? 0);
  const medium = Number(mix['2'] ?? 0);
  const hard = Number(mix['3'] ?? 0);
  if (!easy && !medium && !hard) return '—';
  return `基础 ${easy} / 进阶 ${medium} / 挑战 ${hard}`;
}

/** 三套卷的难度构成是否完全一致(A/B/C 等值的直接判据) */
function mixesAligned(metas: VariantMeta[] | null): boolean | null {
  if (!metas || metas.length < 2) return null;
  const first = JSON.stringify(metas[0].mix ?? null);
  if (first === 'null') return null;
  return metas.every((m) => JSON.stringify(m.mix ?? null) === first);
}

interface MonitorRow {
  ownerId: string;
  classId: string;
  studentNo: string;
  realName: string;
  status: string;
  answerCount: number;
  focusLoss: number;
  tabSwitches?: number;
  autoSubmitted?: boolean;
  variant?: string | null;
  attention?: boolean;
  attempts: number;
  extendedSec: number;
  startedAt: string;
  lastSeenAt: string;
  online: boolean;
  submitted: boolean;
  score: number | null;
}

interface GradeRow {
  exam_id: number;
  owner_id: string;
  class_id: string;
  student_no: string;
  score: number | null;
  submitted_at: string | null;
  duration_sec: number | null;
  focus_loss_count: number;
  answers?: Record<string, string[]>;
}

/** 教师端逐题回看:从客观题规则还原出的对错明细 */
interface GradeItem {
  qid: string;
  given: string;
  correct: boolean;
  earned: number;
  points: number;
}

interface AnswerKey {
  objective: Record<string, ObjectiveRule>;
}

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`缺少元素 #${id}`);
  return node as T;
}

function msg(id: string, text: string, kind: 'info' | 'error' = 'info'): void {
  const node = el(id);
  node.textContent = text;
  node.dataset.kind = kind;
}

const PLAN_TYPES: ExamQuestionType[] = ['choice', 'truefalse', 'multi', 'fill', 'short', 'code'];

const TYPE_CN: Record<ExamQuestionType, string> = {
  choice: '单选', truefalse: '判断', multi: '多选', fill: '填空', short: '简答', code: '编程',
};

/** 云端 WAF 拦截返回的是整页 HTML,不是正常 JSON 错误。 */
function isWafBlocked(error: unknown): boolean {
  const raw = error && typeof error === 'object' && 'message' in error
    ? (error as { message?: unknown }).message
    : '';
  const text = typeof raw === 'string' ? raw : '';
  return /^\s*<!doctype\s+html/i.test(text) || /^\s*<html[\s>]/i.test(text);
}

/** 按题型实时汇总「题数 × 每题分值」,并展示各题型题库可用量,避免超配。 */
function syncPlanSummary(): void {
  const unitId = el<HTMLSelectElement>('exam-new-unit')?.value ?? '';
  const available = countQuestionsByType(unitId);
  const byDifficulty = countQuestionsByDifficulty(unitId);
  const variants = Math.max(1, Math.min(5, Number(el<HTMLSelectElement>('exam-new-variants')?.value) || 1));
  const mix: DifficultyMix = { 1: 0, 2: 0, 3: 0 };
  const tight: string[] = [];
  let totalCount = 0;
  let totalPoints = 0;
  for (const type of PLAN_TYPES) {
    const count = Math.max(0, Math.round(Number(el<HTMLInputElement>(`plan-${type}`).value) || 0));
    const points = Math.max(0, Math.round(Number(el<HTMLInputElement>(`pts-${type}`).value) || 0));
    const sub = document.querySelector<HTMLElement>(`[data-plan-sub="${type}"]`);
    if (sub) sub.textContent = `${count * points} 分`;
    const avail = document.querySelector<HTMLElement>(`[data-plan-avail="${type}"]`);
    if (avail) {
      avail.textContent = `题库 ${available[type]} 题`;
      avail.dataset.over = count > available[type] ? '1' : '0';
    }
    if (count > 0) {
      // 与数据库同一算法:按题库实际容量分配 25/50/25,不按套数折算(否则题量会被压缩)
      const quota = difficultyQuota(count, byDifficulty[type]);
      for (const d of [1, 2, 3] as const) mix[d] += quota[d];
      if (count * variants > available[type]) tight.push(`${TYPE_CN[type]} ${available[type]}/${count * variants}`);
    }
    totalCount += count;
    totalPoints += count * points;
  }
  el('exam-plan-summary').textContent = `合计 ${totalCount} 题 · 满分 ${totalPoints} 分`;
  const mixNode = document.getElementById('exam-plan-diff');
  if (mixNode) {
    const sum = mix[1] + mix[2] + mix[3];
    const short = totalCount - sum;
    const notes: string[] = [];
    if (short > 0) notes.push(`题库分层不足,约 ${short} 题会降级抽题`);
    if (tight.length) notes.push(`${variants} 套共需 ${totalCount * variants} 题,但${tight.join('、')} —— 会跨卷重复出题`);
    mixNode.textContent = sum
      ? `预计每套难度:${formatMix(mix)}${variants > 1 ? '(A/B/C 同一配方)' : ''}${notes.length ? `;${notes.join(';')}` : ''}`
      : '';
    mixNode.dataset.kind = notes.length ? 'warn' : '';
  }
}

function escape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

let session: CloudSessionData = null;
let examRows: ExamAdminRow[] = [];
let gradeRows: GradeRow[] = [];
let nameByOwner = new Map<string, string>();
let gradeExam: ExamAdminRow | null = null;
/** 当前考试的答案规则(教师 RLS 可读),用于逐题还原对错;加载失败则导出不含对错 */
let gradeKey: AnswerKey | null = null;

async function loadExams(): Promise<void> {
  const { data, error } = await cloud.database
    .from('exams')
    .select('id, code, title, class_id, paper, duration_min, published, created_at, shuffle_questions, shuffle_options, opens_at, closes_at, variants, max_focus_loss')
    .order('created_at', { ascending: false });
  if (error) {
    el('exam-admin-list').innerHTML = `<p class="report-hint">读取失败:${escape(errorMessage(error))}</p>`;
    return;
  }
  examRows = (data ?? []) as ExamAdminRow[];
  renderExamList();
  renderGradeSelect();
}

function renderExamList(): void {
  const box = el('exam-admin-list');
  if (examRows.length === 0) {
    box.innerHTML = '<p class="report-hint">还没有试卷,用上面的表单创建第一场。</p>';
    return;
  }
  box.innerHTML = `<table class="design-table"><thead><tr><th>标题 / 代号</th><th>班级</th><th>题量</th><th>难度构成</th><th>时长</th><th>防作弊</th><th>开放窗口</th><th>状态</th><th>操作</th></tr></thead><tbody>${examRows
    .map((row) => {
      const vcount = Array.isArray(row.variants) && row.variants.length > 1 ? `${row.variants.length}套ABC卷` : '单卷';
      const focus = row.max_focus_loss && row.max_focus_loss > 0 ? `切屏>${row.max_focus_loss}强交` : '';
      const ac = [vcount, row.shuffle_questions ? '题乱序' : '', row.shuffle_options ? '选项乱序' : '', focus].filter(Boolean).join(' / ');
      const metas = variantMetas(row);
      const aligned = mixesAligned(metas);
      const diffCell = metas?.[0]?.mix
        ? `${escape(mixText(metas[0].mix))}${aligned === false ? ' <span class="exam-diff-warn">各套不一致</span>' : aligned ? ' <span class="exam-diff-ok">A/B/C 一致</span>' : ''}`
        : '<span class="report-hint">未标</span>';
      const windowLabel = row.opens_at || row.closes_at
        ? `${row.opens_at ? escape(new Date(row.opens_at).toLocaleString('zh-CN')) : '不限'} ~ ${row.closes_at ? escape(new Date(row.closes_at).toLocaleString('zh-CN')) : '不限'}`
        : '不限';
      return `<tr>
        <td><strong>${escape(row.title)}</strong><br /><span class="report-hint">${escape(row.code)}</span></td>
        <td>${escape(row.class_id ?? '全部')}</td>
        <td>${row.paper?.length ?? 0}</td>
        <td class="report-hint">${diffCell}</td>
        <td>${row.duration_min} 分钟</td>
        <td>${ac}</td>
        <td class="report-hint">${windowLabel}</td>
        <td>${row.published ? '<span class="exam-published">已发布</span>' : '草稿'}</td>
        <td>
          <button type="button" class="btn sm" data-exam-preview="${row.id}">预览试卷</button>
          <button type="button" class="btn sm" data-exam-toggle="${row.id}">${row.published ? '停止发布' : '发布'}</button>
        </td>
      </tr>`;
    })
    .join('')}</tbody></table>`;
  box.querySelectorAll<HTMLButtonElement>('[data-exam-toggle]').forEach((button) => {
    button.addEventListener('click', () => void togglePublish(Number(button.dataset.examToggle)));
  });
  box.querySelectorAll<HTMLButtonElement>('[data-exam-preview]').forEach((button) => {
    button.addEventListener('click', () => openPreview(Number(button.dataset.examPreview)));
  });
}

/** 当前预览的答案规则(教师 RLS 可读);仅在勾选「显示答案」时加载 */
let previewKey: AnswerKey | null = null;
let previewSetIndex = 0;

/**
 * 试卷预览:卷面只读渲染,ABC 可切换;勾选后显示教师专属答案与判分规则。
 * 编程题用站内零依赖的 Python 高亮器渲染初始代码,并列出全部评分点。
 */
async function openPreview(examId: number): Promise<void> {
  const exam = examRows.find((r) => r.id === examId);
  if (!exam) return;
  const variants = Array.isArray(exam.variants) && exam.variants.length > 0 ? exam.variants : null;
  const sets: { label: string; paper: ExamQuestion[]; meta?: VariantMeta }[] = variants
    ? (variants as VariantMeta[]).map((v, i) => ({
        label: v.label ?? String.fromCharCode(65 + i),
        paper: v.paper ?? [],
        meta: v,
      }))
    : [{ label: 'A', paper: (exam.paper ?? []) as ExamQuestion[] }];

  const modal = el('exam-preview-modal');
  const title = el('exam-preview-title');
  const tabs = el('exam-preview-tabs');
  const body = el('exam-preview-body');
  const answerToggle = el<HTMLInputElement>('exam-preview-answer');
  answerToggle.checked = false;
  previewKey = null;
  previewSetIndex = 0;
  title.textContent = `试卷预览 · ${exam.title}`;
  tabs.innerHTML = sets.length > 1
    ? sets.map((s, i) => `<button type="button" class="btn sm ${i === 0 ? 'primary' : ''}" data-preview-set="${i}">${escape(s.label)} 卷</button>`).join('')
    : '';
  tabs.hidden = sets.length <= 1;

  const loadKey = async (): Promise<void> => {
    if (previewKey || !answerToggle.checked) return;
    const { data, error } = await cloud.database
      .from('exam_keys')
      .select('objective')
      .eq('exam_id', examId)
      .maybeSingle();
    if (!error && data && typeof data === 'object') {
      previewKey = { objective: ((data as { objective?: unknown }).objective as AnswerKey['objective']) ?? {} };
    }
  };

  /** 教师视角的答案与判分口径学生端一律看不到 */
  const answerBlock = (q: ExamQuestion): string => {
    if (!answerToggle.checked) return '';
    const rule = previewKey?.objective?.[q.id];
    if (!rule) return '<p class="preview-answer">答案规则加载失败或该卷答案为空。</p>';
    const list = (values: string[]) => values.map((v) => `<code>${escape(String(v))}</code>`).join(' ');
    let text = '';
    if (q.type === 'fill') {
      text = `可接受答案(忽略大小写与首尾空白):${list(rule.answer ?? [])}`;
    } else if (q.type === 'short') {
      text = `命中任一关键词即得分:${list(rule.answer ?? [])}`;
    } else if (q.type === 'code') {
      const checks = q.codeChecks?.length ? q.codeChecks : splitCheckPoints(q.check);
      const expected = Math.max(1, Number(rule.answer?.[0]) || checks.length);
      text = `<p class="preview-answer">按评分点比例给分:${checks.length} 个采分点,通过 ${expected}/${checks.length} 得满分 ${q.points} 分。</p>
        <ol class="preview-checks">${checks.map((c) => `<li><code>${escape(c)}</code></li>`).join('')}</ol>`;
    } else {
      const labels = (rule.answer ?? []).map((v) => {
        if (q.type === 'truefalse') return v === 'T' ? '正确' : v === 'F' ? '错误' : String(v);
        const idx = Number(v);
        return Number.isInteger(idx) && q.options?.[idx] ? q.options[idx] : String(v);
      });
      text = `正确答案:${list(labels)}(选项需全部选中才得分)`;
    }
    return `<div class="preview-answer">${text}</div>`;
  };

  const render = (idx: number) => {
    previewSetIndex = idx;
    const set = sets[idx];
    const typeLabel: Record<string, string> = { choice: '单选', truefalse: '判断', multi: '多选', fill: '填空', short: '简答', code: '编程' };
    const total = set.paper.reduce((s, q) => s + (Number(q.points) || 0), 0);
    const parts = set.paper.map((q, i) => {
      let opts = '';
      if (q.type === 'choice' || q.type === 'multi') {
        opts = `<ul class="preview-opts">${(q.options ?? []).map((o) => `<li>${o}</li>`).join('')}</ul>`;
      } else if (q.type === 'truefalse') {
        opts = '<ul class="preview-opts"><li>正确</li><li>错误</li></ul>';
      } else if (q.type === 'code') {
        const pointCount = q.codeChecks?.length ?? splitCheckPoints(q.check).length ?? 1;
        const source = (q.starter ?? '').replace(/\n$/, '');
        const lines = source ? source.split('\n') : [];
        const numbered = lines.length
          ? lines.map((line, n) => `<span class="preview-code-line"><span class="preview-code-no">${n + 1}</span><span class="preview-code-src">${highlightPython(line) || ' '}</span></span>`).join('')
          : '<span class="preview-code-line"><span class="preview-code-no">1</span><span class="preview-code-src">（本题无预置代码）</span></span>';
        opts = `<div class="preview-code-head"><strong>初始代码 · Python</strong><span>${pointCount} 个评分点 · ${q.points} 分 · 部分通过按比例给分</span></div>
          <pre class="preview-code"><code>${numbered}</code></pre>${answerBlock(q)}`;
      } else if (q.type === 'fill') {
        opts = `<p class="report-hint">填空作答 · 忽略大小写与首尾空白</p>${answerBlock(q)}`;
      } else {
        opts = `<p class="report-hint">简答作答 · 命中关键词即得分</p>${answerBlock(q)}`;
      }
      if (!opts.includes('preview-answer')) opts += answerBlock(q);
      return `<fieldset class="exam-question"><legend>第 ${i + 1} 题 · ${typeLabel[q.type] ?? q.type} · ${q.points} 分</legend><div class="exam-prompt">${q.prompt}</div>${opts}</fieldset>`;
    });
    body.innerHTML = `<p class="report-hint">${set.paper.length} 题 · 满分 ${total} 分 · ${escape(set.label)} 卷${
      set.meta?.mix ? ` · 难度 ${escape(mixText(set.meta.mix))}` : ''
    }${set.meta?.objectives ? ` · 覆盖 ${set.meta.objectives} 个教学目标` : ''}${
      set.meta?.repeat ? ` · 与其它套重复 ${set.meta.repeat} 题` : ''
    }${answerToggle.checked ? ' · 教师视图(含答案)' : ' · 学生视角(不含答案)'}</p>${parts.join('')}`;
    tabs.querySelectorAll<HTMLButtonElement>('[data-preview-set]').forEach((b) => {
      b.classList.toggle('primary', Number(b.dataset.previewSet) === idx);
    });
  };
  render(0);
  tabs.querySelectorAll<HTMLButtonElement>('[data-preview-set]').forEach((b) => {
    b.onclick = () => render(Number(b.dataset.previewSet));
  });
  answerToggle.onchange = () => {
    void loadKey().then(() => render(previewSetIndex));
  };
  modal.hidden = false;
}

function renderGradeSelect(): void {
  const opts =
    '<option value="">选择考试</option>' +
    examRows
      .map((row) => `<option value="${row.id}">${escape(row.title)} (${escape(row.class_id ?? '全部')})</option>`)
      .join('');
  el<HTMLSelectElement>('exam-grade-select').innerHTML = opts;
  el<HTMLSelectElement>('exam-proctor-select').innerHTML = opts;
}

async function togglePublish(id: number): Promise<void> {
  const row = examRows.find((e) => e.id === id);
  if (!row) return;
  const { error } = await cloud.database
    .from('exams')
    .update({ published: !row.published })
    .eq('id', id)
    .select('id');
  if (error) {
    msg('exam-create-msg', `切换发布状态失败:${errorMessage(error)}`, 'error');
    return;
  }
  await loadExams();
  window.dispatchEvent(new Event('exam-list-changed'));
}

async function createExam(): Promise<void> {
  const title = el<HTMLInputElement>('exam-new-title').value.trim();
  const code = el<HTMLInputElement>('exam-new-code').value.trim();
  const classId = el<HTMLSelectElement>('exam-new-class').value;
  const unitId = el<HTMLSelectElement>('exam-new-unit').value;
  const plan: ExamTypePlan = {};
  const pointsByType: ExamPointsPlan = {};
  for (const type of PLAN_TYPES) {
    plan[type] = Math.max(0, Math.round(Number(el<HTMLInputElement>(`plan-${type}`).value) || 0));
    pointsByType[type] = Math.max(1, Math.round(Number(el<HTMLInputElement>(`pts-${type}`).value) || 0));
  }
  const count = PLAN_TYPES.reduce((sum, type) => sum + (plan[type] ?? 0), 0);
  const duration = Number(el<HTMLInputElement>('exam-new-duration').value);
  const shuffleQ = el<HTMLInputElement>('exam-new-shuffle-q').checked;
  const shuffleO = el<HTMLInputElement>('exam-new-shuffle-o').checked;
  // ABC 平行卷套数(1=单卷);切屏强交阈值(0=不限)
  const variantCount = Math.max(1, Math.min(5, Number(el<HTMLInputElement>('exam-new-variants').value) || 1));
  const maxFocusLoss = Math.max(0, Number(el<HTMLInputElement>('exam-new-max-focus').value) || 0);
  const opensRaw = el<HTMLInputElement>('exam-new-opens').value;
  const closesRaw = el<HTMLInputElement>('exam-new-closes').value;
  const opens = opensRaw ? new Date(opensRaw).toISOString() : null;
  const closes = closesRaw ? new Date(closesRaw).toISOString() : null;
  // 场次制度配置(正式化)
  const examKind = el<HTMLSelectElement>('exam-new-kind').value === 'final' ? 'final' : 'comp';
  const passPct = Math.max(0, Math.min(100, Number(el<HTMLInputElement>('exam-new-pass-pct').value) || 0));
  const maxAttempts = Math.max(1, Math.min(20, Number(el<HTMLInputElement>('exam-new-max-attempts').value) || 1));
  const revealMode = el<HTMLSelectElement>('exam-new-reveal').value;
  const revealAtRaw = el<HTMLInputElement>('exam-new-reveal-at').value;
  const revealAt = revealMode === 'scheduled' && revealAtRaw ? new Date(revealAtRaw).toISOString() : null;
  const paperMode = variantCount > 1 ? 'ABC' : 'single';

  if (!title || !/^[a-z0-9-]{3,24}$/i.test(code)) {
    msg('exam-create-msg', '请填写标题,代号用 3-24 位字母、数字或连字符。', 'error');
    return;
  }
  if (count < 1 || !Number.isFinite(duration) || duration < 1) {
    msg('exam-create-msg', '至少为一种题型填写题数,时长也要是正整数。', 'error');
    return;
  }
  if (revealMode === 'scheduled' && !revealAt) {
    msg('exam-create-msg', '选择了"定时公布",请填写解析公布时间。', 'error');
    return;
  }

  const isMulti = variantCount > 1;
  const fullScore = PLAN_TYPES.reduce((sum, type) => sum + (plan[type] ?? 0) * (pointsByType[type] ?? 0), 0);

  const button = el<HTMLButtonElement>('exam-create');
  button.disabled = true;
  msg('exam-create-msg', isMulti ? `正在创建 ${variantCount} 套平行卷草稿…` : '正在创建草稿…');

  // 题库已入云端 exam_bank 表：浏览器只发题型配额与分值，组卷完全在数据库内完成。
  // 请求体只有几百字节，题目正文不再经过 WAF，也不需要任何分块写入。
  const duplicateCodeError = (text: string): boolean => /23505|duplicate key value/i.test(text);
  const usedCodes = new Set<string>();
  const codeRows = await cloud.database.from('exams').select('code');
  if (!codeRows.error && Array.isArray(codeRows.data)) {
    for (const row of codeRows.data as { code?: string }[]) {
      if (row.code) usedCodes.add(row.code.toLowerCase());
    }
  }
  const makeUniqueCode = (base: string): string => {
    for (let i = 2; i < 1000; i += 1) {
      const suffix = `-${i}`;
      const candidate = `${base.slice(0, 24 - suffix.length)}${suffix}`;
      if (!usedCodes.has(candidate.toLowerCase())) {
        usedCodes.add(candidate.toLowerCase());
        return candidate;
      }
    }
    const suffix = `-${Date.now().toString(36).slice(-5)}`;
    const candidate = `${base.slice(0, 24 - suffix.length)}${suffix}`;
    usedCodes.add(candidate.toLowerCase());
    return candidate;
  };
  let examCode = code;
  if (usedCodes.has(examCode.toLowerCase())) {
    examCode = makeUniqueCode(code);
    msg('exam-create-msg', `考试代号 ${code} 已存在,已自动改用 ${examCode}。`);
  } else {
    usedCodes.add(examCode.toLowerCase());
  }

  const examPayload = () => ({
    code: examCode,
    title,
    kind: 'exam',
    class_id: classId || null,
    paper: [] as ExamQuestion[],
    duration_min: duration,
    shuffle_questions: shuffleQ,
    shuffle_options: shuffleO,
    opens_at: opens,
    closes_at: closes,
    max_attempts: maxAttempts,
    max_focus_loss: maxFocusLoss,
    pass_pct: passPct,
    exam_kind: examKind,
    reveal_mode: revealMode,
    reveal_at: revealAt,
    paper_mode: paperMode,
    variants: null,
    published: false,
  });

  let created = await cloud.database.from('exams').insert(examPayload()).select('id');
  // 并发/旧代号冲突:不把数据库原始错误抛给老师,自动换新代号重试。
  if (created.error && duplicateCodeError(errorMessage(created.error))) {
    examCode = makeUniqueCode(code);
    msg('exam-create-msg', `考试代号已被占用,已自动改用 ${examCode} 重试…`);
    created = await cloud.database.from('exams').insert(examPayload()).select('id');
  }
  if (created.error && isWafBlocked(created.error)) {
    created = await cloud.database.from('exams').insert(examPayload()).select('id');
  }

  if (created.error || !Array.isArray(created.data) || created.data.length === 0) {
    button.disabled = false;
    msg('exam-create-msg', `创建失败:${errorMessage(created.error, '可能被权限策略拒绝')}`, 'error');
    return;
  }

  const examId = (created.data[0] as { id: number }).id;
  msg('exam-create-msg', '正在由数据库抽取题目并写入卷面…');
  const build = await cloud.database.rpc('exam_build_variants', {
    p_exam_id: examId,
    p_unit_id: unitId,
    p_plan: plan,
    p_points: pointsByType,
    p_variant_count: variantCount,
  });

  if (build.error) {
    button.disabled = false;
    msg('exam-create-msg', `组卷失败,试卷保持草稿:${errorMessage(build.error)}(可删除后重试)`, 'error');
    await loadExams();
    return;
  }

  // 组卷 RPC 会回报"覆盖了多少个教学目标、三套卷的难度构成是否一致",
  // 直接写进成功提示,教师不必再人工数题就能判断这套卷考了什么、ABC 是否可比。
  const built = (Array.isArray(build.data) ? build.data[0] : build.data) as
    | {
        objectivesCovered?: number;
        difficultyPlan?: Record<string, number>;
        variantMix?: { label?: string; mix?: Record<string, number>; objectives?: number; repeat?: number }[];
        balanced?: boolean;
      }
    | undefined;
  const covered = Number(built?.objectivesCovered ?? 0);
  const coverNote = covered > 0 ? `,覆盖 ${covered} 个教学目标` : '';
  const mixNote = built?.difficultyPlan ? `;难度 ${mixText(built.difficultyPlan)}` : '';
  const alignNote = built?.variantMix && built.variantMix.length > 1
    ? built.balanced
      ? '(A/B/C 完全一致)'
      : `(各套不一致:${built.variantMix.map((v) => `${v.label ?? '?'} 套 ${mixText(v.mix)}`).join('、')})`
    : '';
  const objNote = built?.variantMix && built.variantMix.length > 1
    ? `;目标覆盖 ${built.variantMix.map((v) => `${v.label ?? '?'} ${Number(v.objectives ?? 0)}`).join(' / ')}`
    : '';

  const published = await cloud.database.from('exams').update({ published: true }).eq('id', examId).select('id');
  button.disabled = false;
  msg(
    'exam-create-msg',
    published.error
      ? `试卷已创建但发布失败:${errorMessage(published.error)}`
      : isMulti
        ? `已发布:${variantCount} 套平行卷(考生按 uid 自动分配),每套 ${count} 题,满分 ${fullScore} 分${coverNote}${mixNote}${alignNote}${objNote}。`
        : `已发布:${count} 题,满分 ${fullScore} 分${coverNote}${mixNote}。`,
    published.error ? 'error' : 'info',
  );
  await loadExams();
  window.dispatchEvent(new Event('exam-list-changed'));
}

async function loadGrades(): Promise<void> {
  const id = Number(el<HTMLSelectElement>('exam-grade-select').value);
  gradeExam = examRows.find((r) => r.id === id) ?? null;
  if (!gradeExam) {
    msg('exam-grade-msg', '请先选择一场考试。', 'error');
    return;
  }
  const [subs, profiles, keyRes] = await Promise.all([
    cloud.database
      .from('exam_submissions')
      .select('exam_id, owner_id, class_id, student_no, score, submitted_at, duration_sec, focus_loss_count, answers')
      .eq('exam_id', id)
      .order('score', { ascending: false }),
    cloud.database.from('student_profiles').select('owner_id, real_name'),
    cloud.database.from('exam_keys').select('objective').eq('exam_id', id),
  ]);
  if (subs.error || profiles.error) {
    msg('exam-grade-msg', `读取失败:${errorMessage(subs.error ?? profiles.error)}`, 'error');
    return;
  }
  gradeRows = (subs.data ?? []) as GradeRow[];
  nameByOwner = new Map(((profiles.data ?? []) as { owner_id: string; real_name: string }[]).map((p) => [p.owner_id, p.real_name]));
  // 答案规则仅教师可读;取不到时仍可导出答案原文,只是不含对错列
  const keyRow = (keyRes.data ?? []) as { objective: Record<string, ObjectiveRule> }[];
  gradeKey = keyRow.length > 0 ? { objective: keyRow[0].objective ?? {} } : null;
  renderGradeTable();
  msg('exam-grade-msg', `共 ${gradeRows.length} 条答卷。${gradeKey ? '可导出逐题明细。' : '未取到答案规则,逐题对错列将留空。'}`);
}

function renderGradeTable(): void {
  const box = el('exam-grade-table');
  if (gradeRows.length === 0) {
    box.innerHTML = '<p class="report-hint">还没有人交卷。</p>';
    return;
  }
  const full = (gradeExam?.paper ?? []).reduce((sum, q) => sum + q.points, 0);
  box.innerHTML = `<table class="design-table"><thead><tr><th>班级</th><th>学号</th><th>姓名</th><th>得分</th><th>满分</th><th>用时</th><th>切屏</th><th>提交时间</th></tr></thead><tbody>${gradeRows
    .map(
      (row) => `<tr>
        <td>${escape(row.class_id)}</td>
        <td>${escape(row.student_no)}</td>
        <td>${escape(nameByOwner.get(row.owner_id) ?? '—')}</td>
        <td><strong>${row.score ?? '-'}</strong></td>
        <td>${full}</td>
        <td>${row.duration_sec != null ? `${Math.round(row.duration_sec / 60)} 分` : '—'}</td>
        <td>${row.focus_loss_count}</td>
        <td>${row.submitted_at ? escape(new Date(row.submitted_at).toLocaleString('zh-CN')) : '—'}</td>
      </tr>`,
    )
    .join('')}</tbody></table>`;
}

function exportCsv(): void {
  if (gradeRows.length === 0 || !gradeExam) {
    msg('exam-grade-msg', '请先加载一场有答卷的考试。', 'error');
    return;
  }
  const full = (gradeExam.paper ?? []).reduce((sum, q) => sum + q.points, 0);
  const rows = [
    ['考试', gradeExam.title],
    [],
    ['班级', '学号', '姓名', '得分', '满分', '用时(秒)', '切屏次数', '提交时间'],
    ...gradeRows.map((r) => [
      r.class_id,
      r.student_no,
      nameByOwner.get(r.owner_id) ?? '',
      String(r.score ?? ''),
      String(full),
      String(r.duration_sec ?? ''),
      String(r.focus_loss_count),
      r.submitted_at ?? '',
    ]),
  ];
  const csv = '\ufeff' + rows.map((r) => r.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${gradeExam.code}-成绩册.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

/** 导出完整答卷:每个学生每道题一行,含学生答案原文与对错(由教师可读的答案规则还原) */
function exportAnswersCsv(): void {
  if (gradeRows.length === 0 || !gradeExam) {
    msg('exam-grade-msg', '请先加载一场有答卷的考试。', 'error');
    return;
  }
  const typeByQid = new Map<string, string>();
  for (const q of (gradeExam.paper ?? []) as ExamQuestion[]) typeByQid.set(q.id, q.type);
  const typeLabel: Record<string, string> = {
    choice: '单选', truefalse: '判断', multi: '多选', fill: '填空', short: '简答', code: '编程',
  };
  const cell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows: (string | number)[][] = [
    ['考试', gradeExam.title, '导出时间', new Date().toLocaleString('zh-CN')],
    [],
    ['班级', '学号', '姓名', '题号', '题型', '学生答案', '得分', '满分', '是否正确', '提交时间'],
  ];
  for (const r of gradeRows) {
    const answers = r.answers ?? {};
    const qids = Object.keys(answers);
    // 优先按卷面题序列出,再补答卷里多出的题(如历史卷)
    const ordered = [
      ...(gradeExam.paper ?? []).map((q) => q.id).filter((id) => qids.includes(id)),
      ...qids.filter((id) => !typeByQid.has(id)),
    ];
    for (const qid of ordered) {
      const raw = answers[qid] ?? [];
      let shown = '';
      if (qid && Array.isArray(raw)) {
        const first = String(raw[0] ?? '');
        // 编程题存 [PASS/FAIL, code:...]:展示判分结果与代码
        const codePart = raw.find((v) => String(v).startsWith('code:'));
        shown = codePart ? `${first} | ${String(codePart).slice(5)}` : raw.join(' / ');
      }
      const rule = gradeKey?.objective?.[qid];
      const graded = rule ? gradeQuestion(rule, Array.isArray(raw) ? raw : []) : null;
      rows.push([
        r.class_id, r.student_no, nameByOwner.get(r.owner_id) ?? '', qid,
        typeLabel[typeByQid.get(qid) ?? ''] ?? '', shown,
        graded ? String(graded.earned) : '', rule ? String(rule.points) : '',
        graded ? (graded.correct ? '对' : '错') : '', r.submitted_at ?? '',
      ]);
    }
  }
  const csv = '\ufeff' + rows.map((r) => r.map(cell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${gradeExam.code}-完整答卷.csv`;
  link.click();
  URL.revokeObjectURL(url);
  msg('exam-grade-msg', `已导出 ${gradeRows.length} 名学生的逐题答卷明细。`);
}

// ── 实时监考 ─────────────────────────────────────────────────
let monitorTimer: number | null = null;

function proctorMsg(text: string, kind: 'info' | 'error' = 'info'): void {
  msg('exam-proctor-msg', text, kind);
}

async function loadMonitor(): Promise<void> {
  const id = Number(el<HTMLSelectElement>('exam-proctor-select').value);
  if (!id) {
    el('exam-proctor-list').innerHTML = '<p class="report-hint">请先选择一场考试。</p>';
    return;
  }
  const { data, error } = await cloud.database.rpc('exam_monitor', { p_exam_id: id });
  if (error) {
    proctorMsg(`读取监考状态失败:${errorMessage(error)}`, 'error');
    return;
  }
  const rows = (Array.isArray(data) ? data : []) as MonitorRow[];
  const exam = examRows.find((r) => r.id === id);
  const total = exam?.paper?.length ?? 0;
  const statusLabel: Record<string, string> = {
    in_progress: '作答中', force_submitted: '已强交', reset: '待重做', submitted: '已交卷',
  };
  const attentionNote = `<p class="exam-proctor-notice">「需留意」仅在切屏 ≥3 次或超过 60 秒无心跳时提示,仅供教师关注,<strong>不作为违规认定</strong>;学生切到后台答题时会暂时读不到心跳,属正常现象。</p>`;
  el('exam-proctor-list').innerHTML = rows.length === 0
    ? attentionNote + '<p class="report-hint">还没有学生进入这场考试。</p>'
    : attentionNote + `<table class="design-table"><thead><tr><th>状态</th><th>班级 / 学号</th><th>姓名</th><th>进度</th><th>切屏/关注</th><th>第几次</th><th>卷别</th><th>最近心跳</th><th>操作</th></tr></thead><tbody>${rows
        .map((r) => {
          const heart = r.lastSeenAt ? new Date(r.lastSeenAt).toLocaleTimeString('zh-CN') : '—';
          const tabs = r.tabSwitches ?? r.focusLoss;
          const attentionTag = r.attention ? '<span class="exam-mon-attention">需留意</span>' : '';
          const autoTag = r.autoSubmitted ? '<span class="exam-mon-auto">自动交卷</span>' : '';
          return `<tr data-owner="${escape(r.ownerId)}"${r.attention ? ' data-attention="1"' : ''}>
            <td><span class="exam-mon-status" data-status="${r.status}">${statusLabel[r.status] ?? r.status}</span> ${r.online ? '<span class="exam-mon-online">●在线</span>' : '<span class="exam-mon-offline">离线</span>'}${attentionTag}${autoTag}</td>
            <td>${escape(r.classId)} / ${escape(r.studentNo)}</td>
            <td>${escape(r.realName || '—')}</td>
            <td>${r.answerCount} / ${total}${r.submitted && r.score != null ? ` · ${r.score}分` : ''}</td>
            <td>${tabs}</td>
            <td>${r.attempts}</td>
            <td>${escape(r.variant ?? '—')}</td>
            <td class="report-hint">${heart}</td>
            <td><div class="btn-row exam-mon-actions">
              ${r.status === 'in_progress' ? `<button type="button" class="btn sm" data-mon-force="${escape(r.ownerId)}">强制交卷</button>` : ''}
              <button type="button" class="btn sm" data-mon-reset="${escape(r.ownerId)}">允许重做</button>
              <button type="button" class="btn sm" data-mon-grant="${escape(r.ownerId)}" title="增加一次补考机会,不清空当前答卷">授权补考+1</button>
              ${r.status === 'in_progress' ? `<button type="button" class="btn sm" data-mon-extend="${escape(r.ownerId)}">+5分</button>` : ''}
            </div></td>
          </tr>`;
        })
        .join('')}</tbody></table>`;
  bindMonitorActions();
  const attentionCount = rows.filter((r) => r.attention).length;
  proctorMsg(`共 ${rows.length} 名学生 · ${rows.filter((r) => r.online).length} 人在线${attentionCount ? ` · ${attentionCount} 人需留意(仅提示,非违规)` : ''}。`);
}

function bindMonitorActions(): void {
  const id = Number(el<HTMLSelectElement>('exam-proctor-select').value);
  el('exam-proctor-list').querySelectorAll<HTMLButtonElement>('[data-mon-force]').forEach((b) => {
    b.addEventListener('click', () => {
      const owner = b.dataset.monForce as string;
      if (!window.confirm('强制交卷将按该生当前已答内容判分,确定吗?')) return;
      void cloud.database.rpc('exam_force_submit', { p_exam_id: id, p_owner_id: owner }).then(({ data, error }) => {
        if (error) { proctorMsg(`强交失败:${errorMessage(error)}`, 'error'); return; }
        const r = (Array.isArray(data) ? data[0] : data) as { score: number; totalScore: number } | null;
        proctorMsg(`已强制交卷,得分 ${r?.score ?? '-'} / ${r?.totalScore ?? '-'}。`);
        void loadMonitor();
      });
    });
  });
  el('exam-proctor-list').querySelectorAll<HTMLButtonElement>('[data-mon-reset]').forEach((b) => {
    b.addEventListener('click', () => {
      const owner = b.dataset.monReset as string;
      if (!window.confirm('允许重做会清除该生旧答卷与成绩,学生可重新作答。确定吗?')) return;
      void cloud.database.rpc('exam_reset_attempt', { p_exam_id: id, p_owner_id: owner }).then(({ error }) => {
        if (error) { proctorMsg(`重置失败:${errorMessage(error)}`, 'error'); return; }
        proctorMsg('已允许重做,学生刷新列表后可重新开考。');
        void loadMonitor();
      });
    });
  });
  el('exam-proctor-list').querySelectorAll<HTMLButtonElement>('[data-mon-extend]').forEach((b) => {
    b.addEventListener('click', () => {
      const owner = b.dataset.monExtend as string;
      void cloud.database.rpc('exam_extend', { p_exam_id: id, p_owner_id: owner, p_seconds: 300 }).then(({ error }) => {
        if (error) { proctorMsg(`延长失败:${errorMessage(error)}`, 'error'); return; }
        proctorMsg('已为该生延长 5 分钟。');
        void loadMonitor();
      });
    });
  });
  el('exam-proctor-list').querySelectorAll<HTMLButtonElement>('[data-mon-grant]').forEach((b) => {
    b.addEventListener('click', () => {
      const owner = b.dataset.monGrant as string;
      if (!window.confirm('授权补考将为该生增加 1 次作答机会(不清空当前答卷),确定吗?')) return;
      void cloud.database.rpc('exam_grant_attempt', { p_exam_id: id, p_owner_id: owner, p_count: 1 }).then(({ error }) => {
        if (error) { proctorMsg(`授权失败:${errorMessage(error)}`, 'error'); return; }
        proctorMsg('已为该生增加 1 次补考机会。');
        void loadMonitor();
      });
    });
  });
}

/** 教师查看处置事件留痕(强交/延时/广播/重做/补考授权/自动交卷/结束) */
async function loadEvents(): Promise<void> {
  const id = Number(el<HTMLSelectElement>('exam-proctor-select').value);
  const box = el('exam-events-box');
  if (!id) { box.innerHTML = '<p class="report-hint">请先选择一场考试。</p>'; box.hidden = false; return; }
  box.hidden = false;
  box.innerHTML = '<p class="report-hint">正在加载事件日志…</p>';
  const { data, error } = await cloud.database.rpc('exam_events_list', { p_exam_id: id });
  if (error) { box.innerHTML = `<p class="report-hint" data-kind="error">加载失败:${escape(errorMessage(error))}</p>`; return; }
  const rows = (Array.isArray(data) ? data : []) as {
    ownerId: string | null; kind: string; detail: Record<string, unknown>; actor: string; createdAt: string;
  }[];
  const kindLabel: Record<string, string> = {
    force_submit: '强制交卷', extend: '延长时长', broadcast: '广播提示', reset: '允许重做',
    grant: '授权补考', auto_submit: '自动交卷', end: '结束考试',
  };
  box.innerHTML = rows.length === 0
    ? '<p class="report-hint">暂无处置事件。</p>'
    : `<table class="design-table"><thead><tr><th>时间</th><th>事件</th><th>学生</th><th>详情</th><th>操作人</th></tr></thead><tbody>${rows
        .map((r) => `<tr>
          <td class="report-hint">${r.createdAt ? new Date(r.createdAt).toLocaleString('zh-CN') : '—'}</td>
          <td>${kindLabel[r.kind] ?? escape(r.kind)}</td>
          <td>${r.ownerId ? escape(r.ownerId.slice(0, 8)) : '全体'}</td>
          <td class="report-hint">${escape(JSON.stringify(r.detail ?? {}))}</td>
          <td>${r.actor === 'system' ? '系统' : escape(r.actor.slice(0, 8))}</td>
        </tr>`).join('')}</tbody></table>`;
}

function bindProctor(): void {
  el<HTMLSelectElement>('exam-proctor-select').addEventListener('change', () => {
    el('exam-events-box').hidden = true;
    void loadMonitor();
  });
  el('exam-proctor-refresh').addEventListener('click', () => void loadMonitor());
  el('exam-events-btn').addEventListener('click', () => void loadEvents());
  el<HTMLInputElement>('exam-proctor-auto').addEventListener('change', (e) => {
    syncMonitorTimer((e.target as HTMLInputElement).checked);
  });
  el('exam-broadcast-send').addEventListener('click', () => {
    const id = Number(el<HTMLSelectElement>('exam-proctor-select').value);
    const text = el<HTMLInputElement>('exam-broadcast-msg').value.trim();
    if (!id || !text) { proctorMsg('请选择考试并输入广播内容。', 'error'); return; }
    void cloud.database.rpc('exam_broadcast', { p_exam_id: id, p_message: text }).then(({ data, error }) => {
      if (error) { proctorMsg(`广播失败:${errorMessage(error)}`, 'error'); return; }
      const r = (Array.isArray(data) ? data[0] : data) as { affected: number } | null;
      proctorMsg(`已向 ${r?.affected ?? 0} 名学生广播。`);
    });
  });
  el('exam-extend-all').addEventListener('click', () => {
    const id = Number(el<HTMLSelectElement>('exam-proctor-select').value);
    if (!id) { proctorMsg('请先选择考试。', 'error'); return; }
    void cloud.database.rpc('exam_extend', { p_exam_id: id, p_owner_id: null, p_seconds: 300 }).then(({ data, error }) => {
      if (error) { proctorMsg(`延长失败:${errorMessage(error)}`, 'error'); return; }
      const r = (Array.isArray(data) ? data[0] : data) as { affected: number } | null;
      proctorMsg(`已为 ${r?.affected ?? 0} 名学生延长 5 分钟。`);
      void loadMonitor();
    });
  });
  el('exam-end-btn').addEventListener('click', () => {
    const id = Number(el<HTMLSelectElement>('exam-proctor-select').value);
    if (!id) { proctorMsg('请先选择考试。', 'error'); return; }
    if (!window.confirm('结束考试后所有学生将无法继续作答,且不可恢复。确定吗?')) return;
    void cloud.database.rpc('exam_end', { p_exam_id: id }).then(({ error }) => {
      if (error) { proctorMsg(`结束失败:${errorMessage(error)}`, 'error'); return; }
      proctorMsg('已结束考试。');
      void loadMonitor();
      void loadExams();
    });
  });
}

function syncMonitorTimer(on: boolean): void {
  if (monitorTimer !== null) { window.clearInterval(monitorTimer); monitorTimer = null; }
  if (on) monitorTimer = window.setInterval(() => void loadMonitor(), 4000);
}

function render(next: CloudSessionData): void {
  session = next;
  const allowed = Boolean(next);
  el('exam-admin-locked').hidden = false;
  el('exam-admin-body').hidden = true;
  if (!allowed || !session) return;
  void isTeacher(session).then(async (teacher) => {
    if (!teacher) return;
    el('exam-admin-locked').hidden = true;
    el('exam-admin-body').hidden = false;
    await loadExams();
  });
}

for (const type of PLAN_TYPES) {
  el<HTMLInputElement>(`plan-${type}`).addEventListener('input', syncPlanSummary);
  el<HTMLInputElement>(`pts-${type}`).addEventListener('input', syncPlanSummary);
}
// 抽题范围变化会改变各题型可用题数,重新汇总提示。
el<HTMLSelectElement>('exam-new-unit').addEventListener('change', syncPlanSummary);
el<HTMLSelectElement>('exam-new-variants').addEventListener('change', syncPlanSummary);
// 答案公布方式:仅"定时公布"时启用时间输入
el<HTMLSelectElement>('exam-new-reveal').addEventListener('change', () => {
  const scheduled = el<HTMLSelectElement>('exam-new-reveal').value === 'scheduled';
  const at = el<HTMLInputElement>('exam-new-reveal-at');
  at.disabled = !scheduled;
});
syncPlanSummary();

el<HTMLButtonElement>('exam-create').addEventListener('click', () => void createExam());
el<HTMLButtonElement>('exam-grade-load').addEventListener('click', () => void loadGrades());
el<HTMLButtonElement>('exam-grade-csv').addEventListener('click', exportCsv);
el<HTMLButtonElement>('exam-grade-answers-csv').addEventListener('click', exportAnswersCsv);
el<HTMLButtonElement>('exam-preview-close').addEventListener('click', () => { el('exam-preview-modal').hidden = true; });
el('exam-preview-modal').addEventListener('click', (e) => {
  if (e.target === el('exam-preview-modal')) el('exam-preview-modal').hidden = true;
});
bindProctor();

onAuthChange(render);
void currentSession().then(render);
