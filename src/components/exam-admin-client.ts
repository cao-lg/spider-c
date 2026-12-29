/**
 * 在线考试 · 教师端(组卷 / 发布 / 成绩册)。
 *
 * 权限完全由数据库 RLS 决定:非白名单用户即使打开了这一屏,exams 的写入与
 * exam_keys 的读取都会被拒绝,前端只负责把错误说清楚。
 */
import { cloud, currentSession, onAuthChange, isTeacher, errorMessage } from '../lib/cloud';
import type { CloudSessionData } from '../lib/cloud';
import { gradeQuestion, countQuestionsByType, countQuestionsByDifficulty, splitCheckPoints, objectiveOptions, skillOptions, unitOptions, type ExamTypePlan, type ExamPointsPlan, type ExamQuestionType, type ExamPoolFilter, type ObjectiveRule } from '../lib/exam-data';
import { lessons } from '../data/course';
import type { ExamQuestion } from '../lib/exam-data';
import { difficultyQuota, formatMix, type DifficultyMix } from '../lib/difficulty';
import { EDIT_TYPE_ORDER, defaultPointsForType, questionMeta, summarizePaper } from '../lib/exam-edit';
import { revealText } from '../lib/exam-formality';
import { highlightPython } from './code-editor';
import { safeQuestionHtml } from '../lib/question-html';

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

// ── 抽题筛选(单元多选 / 知识点 / 技能点 / 排除关键词)────────────────────
const lessonTitleMap = new Map(lessons.map((l) => [l.id, l.title]));

/** 解析排除关键词输入:中英文逗号、分号、顿号、空白都作为分隔符,自动去重。 */
function parseKeywords(raw: string): string[] {
  const seen = new Set<string>();
  for (const part of raw.split(/[\s,，;；、]+/u)) {
    const k = part.trim();
    if (k) seen.add(k);
  }
  return [...seen];
}

/** 读取当前筛选条件;空条件不下发(等价不限制)。 */
function readPoolFilter(): ExamPoolFilter {
  const units = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="exam-pool-unit"]:checked')).map((i) => i.value);
  const objectives = Array.from(document.querySelectorAll<HTMLInputElement>('[data-obj-include]:checked')).map((i) => i.dataset.objInclude as string);
  const excludeObjectives = Array.from(document.querySelectorAll<HTMLInputElement>('[data-obj-exclude]:checked')).map((i) => i.dataset.objExclude as string);
  const skills = Array.from(document.querySelectorAll<HTMLInputElement>('[data-skill-include]:checked')).map((i) => i.dataset.skillInclude as string);
  const excludeSkills = Array.from(document.querySelectorAll<HTMLInputElement>('[data-skill-exclude]:checked')).map((i) => i.dataset.skillExclude as string);
  const excludeKeywords = parseKeywords(el<HTMLInputElement>('exam-exclude-keywords').value);
  const filter: ExamPoolFilter = {};
  if (units.length > 0) filter.units = units;
  if (objectives.length > 0) filter.objectives = objectives;
  if (excludeObjectives.length > 0) filter.excludeObjectives = excludeObjectives;
  if (skills.length > 0) filter.skills = skills;
  if (excludeSkills.length > 0) filter.excludeSkills = excludeSkills;
  if (excludeKeywords.length > 0) filter.excludeKeywords = excludeKeywords;
  return filter;
}

/** 渲染并绑定筛选控件:知识点 / 技能点每行「只考 / 排除」互斥,任一变化都重新统计可用题量。 */
function initPoolFilters(): void {
  const mutualRow = (input: HTMLInputElement): void => {
    const row = input.closest('.exam-tri-row');
    if (!row) return;
    row.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((box) => {
      if (box !== input) box.checked = false;
    });
  };

  const objBox = document.getElementById('exam-pool-objectives');
  if (objBox) {
    objBox.innerHTML = objectiveOptions()
      .map((o) => {
        const lesson = lessonTitleMap.get(o.lessonId) ?? o.lessonId;
        const searchText = `${o.statement} ${lesson} ${o.id}`.toLowerCase();
        return `<div class="exam-tri-row" data-obj-row="${escape(o.id)}" data-obj-text="${escape(searchText)}">
          <span class="exam-tri-label"><span class="exam-tri-text">${escape(o.statement)}</span><small class="report-hint">${escape(lesson)}</small></span>
          <label class="exam-tri-opt"><input type="checkbox" data-obj-include="${escape(o.id)}" /><span>只考</span></label>
          <label class="exam-tri-opt"><input type="checkbox" data-obj-exclude="${escape(o.id)}" /><span>排除</span></label>
        </div>`;
      })
      .join('');
    objBox.addEventListener('change', (event) => {
      const input = event.target as HTMLInputElement;
      if (input.type !== 'checkbox') return;
      mutualRow(input);
      syncPlanSummary();
    });
  }

  const search = document.getElementById('exam-obj-search') as HTMLInputElement | null;
  if (search && objBox) {
    search.addEventListener('input', () => {
      const kw = search.value.trim().toLowerCase();
      objBox.querySelectorAll<HTMLElement>('.exam-tri-row').forEach((row) => {
        row.hidden = Boolean(kw) && !(row.dataset.objText ?? '').includes(kw);
      });
    });
  }

  const skillBox = document.getElementById('exam-pool-skills');
  if (skillBox) {
    skillBox.innerHTML = skillOptions()
      .map((s) => `<div class="exam-tri-row" data-skill-row="${escape(s)}">
        <span class="exam-tri-label"><span class="exam-tri-text">${escape(s)}</span></span>
        <label class="exam-tri-opt"><input type="checkbox" data-skill-include="${escape(s)}" /><span>只考</span></label>
        <label class="exam-tri-opt"><input type="checkbox" data-skill-exclude="${escape(s)}" /><span>排除</span></label>
      </div>`)
      .join('');
    skillBox.addEventListener('change', (event) => {
      const input = event.target as HTMLInputElement;
      if (input.type !== 'checkbox') return;
      mutualRow(input);
      syncPlanSummary();
    });
  }

  const unitBox = document.getElementById('exam-pool-units');
  unitBox?.addEventListener('change', () => syncPlanSummary());
  const setAllUnits = (checked: boolean): void => {
    unitBox?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((box) => {
      box.checked = checked;
    });
    syncPlanSummary();
  };
  el('exam-unit-all').addEventListener('click', () => setAllUnits(true));
  el('exam-unit-clear').addEventListener('click', () => setAllUnits(false));
  el<HTMLInputElement>('exam-exclude-keywords').addEventListener('input', () => syncPlanSummary());
}

/** 按题型实时汇总「题数 × 每题分值」,并展示各题型题库可用量,避免超配。 */
function syncPlanSummary(): void {
  const filter = readPoolFilter();
  const available = countQuestionsByType('', filter);
  const byDifficulty = countQuestionsByDifficulty('', filter);
  const allAvailable = countQuestionsByType('', undefined);
  const poolTotal = PLAN_TYPES.reduce((sum, type) => sum + available[type], 0);
  const allTotal = PLAN_TYPES.reduce((sum, type) => sum + allAvailable[type], 0);
  const poolNode = document.getElementById('exam-pool-summary');
  if (poolNode) {
    poolNode.textContent = poolTotal === 0
      ? '当前筛选条件下没有可用题目,请放宽单元 / 知识点 / 技能点范围或减少排除关键词。'
      : `当前筛选可用 ${poolTotal} 题${poolTotal === allTotal ? '(全站题池)' : ` / 全站 ${allTotal} 题`}。`;
    poolNode.dataset.kind = poolTotal === 0 ? 'error' : '';
  }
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
    .select('id, code, title, class_id, paper, duration_min, published, created_at, shuffle_questions, shuffle_options, opens_at, closes_at, variants, max_focus_loss, pass_pct, exam_kind, reveal_mode, reveal_at, paper_mode, max_attempts')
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
  box.innerHTML = `<table class="design-table"><thead><tr><th>标题 / 代号</th><th>班级</th><th>题量</th><th>难度构成</th><th>时长</th><th>防作弊</th><th>开放窗口</th><th>解析公布</th><th>状态</th><th>操作</th></tr></thead><tbody>${examRows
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
        <td>
          <span class="exam-reveal-label">${escape(revealText(row.reveal_mode ?? 'after_submit', row.reveal_at))}</span><br />
          <button type="button" class="btn sm" data-exam-reveal="${row.id}">解析设置</button>
        </td>
        <td>${row.published ? '<span class="exam-published">已发布</span>' : '草稿'}</td>
        <td>
          <div class="exam-row-actions">
            <button type="button" class="btn sm" data-exam-edit="${row.id}">编辑题目</button>
            <button type="button" class="btn sm" data-exam-preview="${row.id}">预览试卷</button>
            <button type="button" class="btn sm" data-exam-toggle="${row.id}">${row.published ? '停止发布' : '发布'}</button>
            <button type="button" class="btn sm danger" data-exam-delete="${row.id}">删除</button>
          </div>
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
  box.querySelectorAll<HTMLButtonElement>('[data-exam-edit]').forEach((button) => {
    button.addEventListener('click', () => void openEditor(Number(button.dataset.examEdit)));
  });
  box.querySelectorAll<HTMLButtonElement>('[data-exam-reveal]').forEach((button) => {
    button.addEventListener('click', () => openRevealModal(Number(button.dataset.examReveal)));
  });
  box.querySelectorAll<HTMLButtonElement>('[data-exam-delete]').forEach((button) => {
    button.addEventListener('click', () => void openDeleteModal(Number(button.dataset.examDelete)));
  });
}

/** 删除考试前的关联数据核对与不可恢复确认 */
let deleteExamId: number | null = null;
let deleteBusy = false;
const ACTIVE_SESSION_WINDOW_MS = 30 * 60 * 1000;

function closeDeleteModal(): void {
  deleteExamId = null;
  deleteBusy = false;
  el('exam-delete-modal').hidden = true;
  el<HTMLInputElement>('exam-delete-force').checked = false;
  el('exam-delete-force-wrap').hidden = true;
  msg('exam-delete-msg', '');
}

function statCard(value: number, label: string, alert = false): string {
  return `<div class="exam-delete-stat"><strong${alert ? ' class="is-alert"' : ''}>${value}</strong><span>${label}</span></div>`;
}

async function openDeleteModal(id: number): Promise<void> {
  const row = examRows.find((r) => r.id === id);
  if (!row) return;
  deleteExamId = id;
  deleteBusy = false;
  el<HTMLInputElement>('exam-delete-force').checked = false;
  el('exam-delete-force-wrap').hidden = true;
  el('exam-delete-target').innerHTML = `确定删除「${escape(row.title)}」吗？<small>${escape(row.code)} · ${row.published ? '已发布' : '草稿'} · ${row.paper?.length ?? 0} 题</small>`;
  el('exam-delete-warn').textContent = '此操作不可撤销：考试本身，以及该场考试的全部交卷成绩、作答记录、答案快照、监考留痕会一并删除；题目分析统计将随之重建。若只是不想让学生看见，请使用「停止发布」。';
  el('exam-delete-stats').innerHTML = '<p class="report-hint">正在核对关联数据…</p>';
  msg('exam-delete-msg', '');
  el('exam-delete-modal').hidden = false;

  const [subs, sessions, keys] = await Promise.all([
    cloud.database.from('exam_submissions').select('id').eq('exam_id', id),
    cloud.database.from('exam_sessions').select('status, last_seen_at').eq('exam_id', id),
    cloud.database.from('exam_keys').select('exam_id').eq('exam_id', id),
  ]);
  if (deleteExamId !== id) return; // 弹层已关闭，丢弃过期结果
  const sessRows = (sessions.data ?? []) as { status?: string; last_seen_at?: string | null }[];
  const active = sessRows.filter(
    (s) => s.status === 'in_progress' && s.last_seen_at && Date.now() - new Date(s.last_seen_at).getTime() < ACTIVE_SESSION_WINDOW_MS,
  ).length;
  el('exam-delete-stats').innerHTML = [
    statCard((subs.data ?? []).length, '交卷成绩', (subs.data ?? []).length > 0),
    statCard(sessRows.length, '作答会话'),
    statCard(active, '近 30 分钟仍在作答', active > 0),
    statCard((keys.data ?? []).length, '答案快照'),
  ].join('');
  if (active > 0) {
    el('exam-delete-force-wrap').hidden = false;
    el('exam-delete-warn').textContent = `仍有 ${active} 名学生正在作答。建议先在「监考」页结束考试或等待超时，再回来删除；确需强制清理时勾选下方选项。`;
  }
  if (subs.error || sessions.error || keys.error) {
    msg('exam-delete-msg', `关联数据核对不完整:${errorMessage(subs.error ?? sessions.error ?? keys.error)}`, 'error');
  }
}

async function confirmDelete(): Promise<void> {
  const id = deleteExamId;
  if (id === null || deleteBusy) return;
  deleteBusy = true;
  const button = el<HTMLButtonElement>('exam-delete-confirm');
  button.disabled = true;
  button.textContent = '正在删除…';
  msg('exam-delete-msg', '');
  try {
    const { data, error } = await cloud.database.rpc('exam_delete', {
      p_exam_id: id,
      p_force: el<HTMLInputElement>('exam-delete-force').checked,
    });
    if (error) {
      msg('exam-delete-msg', errorMessage(error), 'error');
      return;
    }
    const result = data as { message?: string; deletedSubmissions?: number } | null;
    closeDeleteModal();
    msg('exam-create-msg', result?.message ?? '考试已删除', 'info');
    await loadExams();
    window.dispatchEvent(new Event('exam-list-changed'));
  } catch (err) {
    msg('exam-delete-msg', errorMessage(err), 'error');
  } finally {
    deleteBusy = false;
    button.disabled = false;
    button.textContent = '确认删除';
  }
}

/** ISO 时间转 datetime-local 输入框值(本地时间) */
function toLocalInput(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

let revealExamId: number | null = null;

/** 打开发试卷的「解析设置」弹层:决定学生交卷后能否看对错 / 正确答案 / 解析 */
function openRevealModal(id: number): void {
  const row = examRows.find((r) => r.id === id);
  if (!row) return;
  revealExamId = id;
  const mode = row.reveal_mode || 'after_submit';
  el('exam-reveal-exam').textContent = `「${row.title}」(${row.code})`;
  el<HTMLSelectElement>('exam-reveal-mode').value = mode;
  const at = el<HTMLInputElement>('exam-reveal-at');
  at.value = toLocalInput(row.reveal_at);
  at.disabled = mode !== 'scheduled';
  msg('exam-reveal-msg', '');
  el('exam-reveal-modal').hidden = false;
}

function closeRevealModal(): void {
  el('exam-reveal-modal').hidden = true;
  revealExamId = null;
}

async function saveRevealModal(): Promise<void> {
  if (revealExamId == null) return;
  const mode = el<HTMLSelectElement>('exam-reveal-mode').value;
  const atRaw = el<HTMLInputElement>('exam-reveal-at').value;
  const revealAt = mode === 'scheduled' && atRaw ? new Date(atRaw).toISOString() : null;
  if (mode === 'scheduled' && !revealAt) {
    msg('exam-reveal-msg', '选择了"定时公布",请填写公布时间。', 'error');
    return;
  }
  const button = el<HTMLButtonElement>('exam-reveal-save');
  button.disabled = true;
  const { error } = await cloud.database
    .from('exams')
    .update({ reveal_mode: mode, reveal_at: revealAt })
    .eq('id', revealExamId)
    .select('id');
  button.disabled = false;
  if (error) {
    msg('exam-reveal-msg', `保存失败:${errorMessage(error)}`, 'error');
    return;
  }
  await loadExams();
  window.dispatchEvent(new Event('exam-list-changed'));
  closeRevealModal();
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
        opts = `<ul class="preview-opts">${(q.options ?? []).map((o) => `<li>${safeQuestionHtml(o)}</li>`).join('')}</ul>`;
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
      return `<fieldset class="exam-question"><legend>第 ${i + 1} 题 · ${typeLabel[q.type] ?? q.type} · ${q.points} 分</legend><div class="exam-prompt">${safeQuestionHtml(q.prompt)}</div>${opts}</fieldset>`;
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

// ── 编辑题目(移除 / 替换 / 添加)──────────────────────────────────
/** 候选题(exam_bank_pick 返回) */
interface PickRow {
  id: string;
  type: ExamQuestionType;
  unitId?: string | null;
  lessonId?: string | null;
  objectiveId?: string | null;
  difficulty?: number | null;
  skills?: string[] | null;
  prompt: string;
  options?: string[] | null;
  accept?: string[] | null;
  keywords?: string[] | null;
  starter?: string | null;
  mode?: string | null;
  answer?: string[] | null;
}

interface PickerState {
  mode: 'add' | 'replace';
  /** replace 时被替换的题 id */
  qid?: string;
  type: string;
  unit: string;
  keyword: string;
  offset: number;
}

interface EditorState {
  examId: number;
  variant: number;
  /** 已有考生开考或交卷 → 卷面锁定,仅可查看 */
  locked: boolean;
  picker: PickerState | null;
}

interface PaperSet {
  label: string;
  paper: ExamQuestion[];
  meta?: VariantMeta;
}

const PICK_PAGE = 20;
let editor: EditorState | null = null;
let editorSeq = 0;
let pickerRows: PickRow[] = [];
let pickerTotal = 0;
let pickerKwTimer: number | null = null;

function editMsg(text: string, kind: 'info' | 'error' = 'info'): void {
  msg('exam-edit-msg', text, kind);
}

function rpcObject(data: unknown): Record<string, unknown> | null {
  if (Array.isArray(data)) return (data[0] as Record<string, unknown>) ?? null;
  return data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
}

/** 单卷(paper)或平行卷(variants[].paper)统一成若干套,便于按套展示与改题 */
function paperSetsOf(exam: ExamAdminRow): PaperSet[] {
  const variants = variantMetas(exam);
  if (variants) {
    return variants.map((v, i) => ({
      label: v.label ?? String.fromCharCode(65 + i),
      paper: Array.isArray(v.paper) ? v.paper : [],
      meta: v,
    }));
  }
  return [{ label: 'A', paper: Array.isArray(exam.paper) ? exam.paper : [] }];
}

function editorExam(): ExamAdminRow | null {
  if (!editor) return null;
  return examRows.find((r) => r.id === editor?.examId) ?? null;
}

/** 候选题的答案摘要(教师视图,只用于挑选时判断) */
function pickAnswerText(row: PickRow): string {
  const ans = Array.isArray(row.answer) ? row.answer : [];
  if (row.mode === 'any') return `可接受:${ans.join(' / ')}`;
  if (row.mode === 'keyword') return `关键词:${ans.join(' / ')}`;
  if (row.mode === 'ratio') return `${ans[0] ?? 1} 个评分点(比例给分)`;
  if (row.type === 'truefalse') {
    return `答案:${ans.map((v) => (v === 'T' ? '正确' : v === 'F' ? '错误' : String(v))).join(' / ')}`;
  }
  const labels = ans.map((v) => {
    const i = Number(v);
    const opt = Number.isInteger(i) && row.options?.[i] ? row.options[i].replace(/<[^>]+>/g, '') : String(v);
    return opt;
  });
  return `答案:${labels.join(' / ')}`;
}

/** 打开改题弹层;先查是否已有考生开考 / 交卷(有则锁定卷面,仅可查看) */
async function openEditor(examId: number): Promise<void> {
  const exam = examRows.find((r) => r.id === examId);
  if (!exam) return;
  editorSeq += 1;
  const seq = editorSeq;
  editor = { examId, variant: 0, locked: false, picker: null };
  pickerRows = [];
  pickerTotal = 0;
  el('exam-edit-modal').hidden = false;
  editMsg('');
  renderEditor();
  const [sess, subs] = await Promise.all([
    cloud.database.from('exam_sessions').select('owner_id').eq('exam_id', examId).limit(1),
    cloud.database.from('exam_submissions').select('owner_id').eq('exam_id', examId).limit(1),
  ]);
  if (!editor || editorSeq !== seq) return;
  if (!sess.error && !subs.error) {
    editor.locked = Boolean((sess.data && sess.data.length) || (subs.data && subs.data.length));
    if (editor.locked) editor.picker = null;
    renderEditor();
  }
}

function closeEditor(): void {
  editor = null;
  editorSeq += 1;
  pickerRows = [];
  pickerTotal = 0;
  if (pickerKwTimer !== null) {
    window.clearTimeout(pickerKwTimer);
    pickerKwTimer = null;
  }
  el('exam-edit-modal').hidden = true;
}

function updatePickerVisibility(): void {
  const box = el('exam-edit-picker');
  box.hidden = !editor?.picker;
  if (editor?.picker) box.dataset.mode = editor.picker.mode;
}

/** 渲染改题弹层的卷别标签、说明与题目列表 */
function renderEditor(): void {
  const exam = editorExam();
  if (!editor || !exam) return;
  const sets = paperSetsOf(exam);
  if (editor.variant >= sets.length) editor.variant = 0;
  const set = sets[editor.variant];

  el('exam-edit-title').textContent = `编辑题目 · ${exam.title}`;
  const tabs = el('exam-edit-variant-tabs');
  tabs.innerHTML = sets.length > 1
    ? sets.map((s, i) => `<button type="button" class="btn sm${i === editor!.variant ? ' primary' : ''}" data-edit-variant="${i}">${escape(s.label)} 卷</button>`).join('')
    : '';
  tabs.hidden = sets.length <= 1;
  tabs.querySelectorAll<HTMLButtonElement>('[data-edit-variant]').forEach((b) => {
    b.addEventListener('click', () => {
      if (!editor) return;
      editor.variant = Number(b.dataset.editVariant);
      editor.picker = null;
      updatePickerVisibility();
      renderEditor();
    });
  });

  const addBtn = el<HTMLButtonElement>('exam-edit-add');
  addBtn.disabled = editor.locked;
  const sum = summarizePaper(set.paper);
  const notes = [
    sets.length > 1 ? `正在编辑 ${set.label} 卷(平行卷共 ${sets.length} 套,各套单独改题)` : '单卷',
    `${sum.count} 题`,
    `满分 ${sum.totalPoints} 分`,
  ];
  if (editor.locked) notes.push('已有考生开考或交卷 → 卷面已锁定,仅可查看,不能移除 / 替换 / 添加题目');
  const note = el('exam-edit-note');
  note.textContent = notes.join(' · ');
  note.dataset.kind = editor.locked ? 'error' : '';

  const body = el('exam-edit-body');
  if (set.paper.length === 0) {
    body.innerHTML = '<p class="report-hint">这套卷还没有题目,点右上角「添加题目」从题库选题。</p>';
    updatePickerVisibility();
    return;
  }
  body.innerHTML = `<ol class="exam-edit-list">${set.paper.map((q, i) => {
    const meta = questionMeta(q.id);
    const tags = [meta?.unitLabel, meta?.difficultyLabel, meta?.objectiveText]
      .filter((t): t is string => Boolean(t))
      .map((t) => `<span class="exam-edit-tag">${escape(t)}</span>`)
      .join('');
    let extra = '';
    if (q.type === 'choice' || q.type === 'multi') {
      extra = `<ul class="exam-edit-opts">${(q.options ?? []).map((o) => `<li>${safeQuestionHtml(o)}</li>`).join('')}</ul>`;
    } else if (q.type === 'code') {
      const checks = q.codeChecks?.length ? q.codeChecks : splitCheckPoints(q.check ?? '');
      extra = `<p class="report-hint exam-edit-extra">评分点 ${checks.length} 个 · 部分通过按比例给分</p>`;
    } else if (q.type === 'fill') {
      extra = `<p class="report-hint exam-edit-extra">可接受答案:${escape((q.accept ?? []).join(' / '))}</p>`;
    } else if (q.type === 'short') {
      extra = `<p class="report-hint exam-edit-extra">关键词:${escape((q.keywords ?? []).join(' / '))}</p>`;
    }
    return `<li class="exam-edit-item">
      <span class="exam-edit-no">${i + 1}</span>
      <div class="exam-edit-main">
        <div class="exam-edit-item-head">
          <span class="exam-edit-type">${TYPE_CN[q.type] ?? q.type}</span>
          <strong class="exam-edit-points">${q.points} 分</strong>
          ${tags}
          <code class="exam-edit-id">${escape(q.id)}</code>
        </div>
        <div class="exam-edit-prompt">${safeQuestionHtml(q.prompt)}</div>
        ${extra}
      </div>
      <div class="exam-edit-actions">
        <button type="button" class="btn sm" data-edit-replace="${escape(q.id)}"${editor!.locked ? ' disabled' : ''}>替换</button>
        <button type="button" class="btn sm danger" data-edit-remove="${escape(q.id)}"${editor!.locked ? ' disabled' : ''}>移除</button>
      </div>
    </li>`;
  }).join('')}</ol>`;

  body.querySelectorAll<HTMLButtonElement>('[data-edit-replace]').forEach((b) => {
    b.addEventListener('click', () => openPicker('replace', b.dataset.editReplace as string));
  });
  body.querySelectorAll<HTMLButtonElement>('[data-edit-remove]').forEach((b) => {
    b.addEventListener('click', () => void removeFromPaper(b.dataset.editRemove as string));
  });
  updatePickerVisibility();
}

/** 初始化候选题筛选控件(题型 / 单元下拉) */
function initEditPickerControls(): void {
  el<HTMLSelectElement>('exam-edit-pick-type').innerHTML =
    '<option value="">全部题型</option>' +
    EDIT_TYPE_ORDER.map((t) => `<option value="${t}">${TYPE_CN[t]}</option>`).join('');
  el<HTMLSelectElement>('exam-edit-pick-unit').innerHTML =
    '<option value="">全部单元</option>' +
    unitOptions().filter((u) => u.id).map((u) => `<option value="${escape(u.id)}">${escape(u.label)}</option>`).join('');

  el<HTMLSelectElement>('exam-edit-pick-type').addEventListener('change', () => {
    if (!editor?.picker) return;
    editor.picker.type = el<HTMLSelectElement>('exam-edit-pick-type').value;
    editor.picker.offset = 0;
    void loadPicker();
  });
  el<HTMLSelectElement>('exam-edit-pick-unit').addEventListener('change', () => {
    if (!editor?.picker) return;
    editor.picker.unit = el<HTMLSelectElement>('exam-edit-pick-unit').value;
    editor.picker.offset = 0;
    void loadPicker();
  });
  el<HTMLInputElement>('exam-edit-pick-kw').addEventListener('input', () => {
    if (!editor?.picker) return;
    if (pickerKwTimer !== null) window.clearTimeout(pickerKwTimer);
    pickerKwTimer = window.setTimeout(() => {
      pickerKwTimer = null;
      if (!editor?.picker) return;
      editor.picker.keyword = el<HTMLInputElement>('exam-edit-pick-kw').value.trim();
      editor.picker.offset = 0;
      void loadPicker();
    }, 280);
  });
  el('exam-edit-pick-prev').addEventListener('click', () => {
    if (!editor?.picker) return;
    editor.picker.offset = Math.max(0, editor.picker.offset - PICK_PAGE);
    void loadPicker();
  });
  el('exam-edit-pick-next').addEventListener('click', () => {
    if (!editor?.picker) return;
    editor.picker.offset += PICK_PAGE;
    void loadPicker();
  });
  el('exam-edit-picker-close').addEventListener('click', () => {
    if (!editor) return;
    editor.picker = null;
    updatePickerVisibility();
  });
}

/** 打开候选题面板:replace 仅同题型(分值沿用原题),add 可选题型并追加到卷末 */
function openPicker(mode: 'add' | 'replace', qid?: string): void {
  const exam = editorExam();
  if (!editor || !exam || editor.locked) return;
  const set = paperSetsOf(exam)[editor.variant];
  const old = qid ? set.paper.find((q) => q.id === qid) : undefined;
  if (mode === 'replace' && !old) return;
  const type = mode === 'replace' ? old!.type : '';
  editor.picker = { mode, qid, type, unit: '', keyword: '', offset: 0 };

  const typeSel = el<HTMLSelectElement>('exam-edit-pick-type');
  typeSel.value = type;
  typeSel.disabled = mode === 'replace';
  el<HTMLSelectElement>('exam-edit-pick-unit').value = '';
  el<HTMLInputElement>('exam-edit-pick-kw').value = '';
  const pts = el<HTMLInputElement>('exam-edit-pick-points');
  pts.value = mode === 'replace' ? String(old!.points) : '';
  pts.placeholder = mode === 'replace'
    ? `沿用原题 ${old!.points} 分`
    : '留空:按同题型常用分值';
  el('exam-edit-picker-title').textContent = mode === 'replace'
    ? `替换第 ${set.paper.findIndex((q) => q.id === qid) + 1} 题 · 只显示${TYPE_CN[old!.type]}题`
    : `添加题目到 ${set.label} 卷(追加到卷末)`;
  updatePickerVisibility();
  void loadPicker();
}

/** 读取候选题(exam_bank_pick:排除当前卷已有题)并渲染 */
async function loadPicker(): Promise<void> {
  const exam = editorExam();
  if (!editor?.picker || !exam) return;
  const seq = editorSeq;
  const st = editor.picker;
  st.type = el<HTMLSelectElement>('exam-edit-pick-type').value;
  st.unit = el<HTMLSelectElement>('exam-edit-pick-unit').value;
  st.keyword = el<HTMLInputElement>('exam-edit-pick-kw').value.trim();
  const set = paperSetsOf(exam)[editor.variant];
  const list = el('exam-edit-picker-list');
  const hint = el('exam-edit-picker-hint');
  hint.textContent = '正在读取候选题…';
  hint.dataset.kind = '';
  list.innerHTML = '';
  const { data, error } = await cloud.database.rpc('exam_bank_pick', {
    p_type: st.type || null,
    p_unit: st.unit || null,
    p_keyword: st.keyword || null,
    p_exclude: set.paper.map((q) => q.id),
    p_limit: PICK_PAGE,
    p_offset: st.offset,
  });
  if (!editor || editorSeq !== seq || !editor.picker) return;
  if (error) {
    pickerRows = [];
    pickerTotal = 0;
    hint.textContent = `读取候选题失败:${errorMessage(error)}`;
    hint.dataset.kind = 'error';
    renderPickerList();
    return;
  }
  const r = rpcObject(data);
  pickerRows = Array.isArray(r?.items) ? (r!.items as PickRow[]) : [];
  pickerTotal = Number(r?.total) || 0;
  renderPickerList();
}

function renderPickerList(): void {
  const exam = editorExam();
  if (!editor?.picker || !exam) return;
  const st = editor.picker;
  const set = paperSetsOf(exam)[editor.variant];
  const list = el('exam-edit-picker-list');
  const hint = el('exam-edit-picker-hint');
  const scope = st.mode === 'replace'
    ? `替换 ${set.label} 卷第 ${set.paper.findIndex((q) => q.id === st.qid) + 1} 题 · 只列${TYPE_CN[st.type as ExamQuestionType] ?? st.type}题`
    : `添加到 ${set.label} 卷 · 已排除本卷已有题`;
  hint.dataset.kind = '';
  hint.textContent = `${scope} · 共 ${pickerTotal} 道可选`;

  const prev = el<HTMLButtonElement>('exam-edit-pick-prev');
  const next = el<HTMLButtonElement>('exam-edit-pick-next');
  prev.disabled = st.offset <= 0;
  next.disabled = st.offset + PICK_PAGE >= pickerTotal;
  el('exam-edit-pick-page').textContent = pickerTotal > 0
    ? `第 ${st.offset + 1}–${Math.min(st.offset + PICK_PAGE, pickerTotal)} 题`
    : '';

  if (pickerRows.length === 0) {
    list.innerHTML = '<p class="report-hint">没有符合条件的候选题,换个题型 / 单元或关键词再试。</p>';
    return;
  }
  list.innerHTML = pickerRows.map((row) => {
    const meta = questionMeta(row.id);
    const tags = [TYPE_CN[row.type] ?? row.type, meta?.unitLabel, meta?.difficultyLabel, meta?.objectiveText]
      .filter((t): t is string => Boolean(t))
      .map((t) => `<span class="exam-edit-tag">${escape(t)}</span>`)
      .join('');
    const opts = row.type === 'choice' || row.type === 'multi'
      ? `<ul class="exam-edit-opts">${(row.options ?? []).map((o) => `<li>${safeQuestionHtml(o)}</li>`).join('')}</ul>`
      : '';
    const starter = row.type === 'code' && row.starter
      ? `<pre class="exam-edit-starter"><code>${highlightPython(row.starter)}</code></pre>`
      : '';
    const ans = row.mode ? `<p class="exam-edit-ans">${escape(pickAnswerText(row))}</p>` : '';
    return `<div class="exam-edit-cand">
      <div class="exam-edit-cand-main">
        <div class="exam-edit-item-head">${tags}<code class="exam-edit-id">${escape(row.id)}</code></div>
        <div class="exam-edit-prompt">${safeQuestionHtml(row.prompt)}</div>
        ${opts}${starter}${ans}
      </div>
      <div class="exam-edit-cand-side">
        <button type="button" class="btn sm primary" data-edit-pick="${escape(row.id)}">${st.mode === 'add' ? '添加此题' : '替换为此题'}</button>
      </div>
    </div>`;
  }).join('');
  list.querySelectorAll<HTMLButtonElement>('[data-edit-pick]').forEach((b) => {
    b.addEventListener('click', () => void applyPick(b.dataset.editPick as string));
  });
}

/** 调用改卷 RPC,返回 {ok, message} */
async function rpcEdit(params: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const { data, error } = await cloud.database.rpc('exam_paper_edit', params);
  if (error) return { ok: false, message: errorMessage(error) };
  const r = rpcObject(data);
  return { ok: true, message: String(r?.message ?? '已保存') };
}

/** 改卷成功后的统一刷新:重新拉取试卷,保持编辑弹层打开 */
async function refreshEditorAfterEdit(): Promise<void> {
  const seq = editorSeq;
  await loadExams();
  if (!editor || editorSeq !== seq) return;
  renderEditor();
  updatePickerVisibility();
}

async function removeFromPaper(qid: string): Promise<void> {
  const exam = editorExam();
  if (!editor || !exam || editor.locked) return;
  const set = paperSetsOf(exam)[editor.variant];
  const idx = set.paper.findIndex((q) => q.id === qid);
  if (idx < 0) return;
  if (set.paper.length <= 1) {
    editMsg('试卷至少保留 1 道题,不能移除最后一题;如需清空请直接删除考试。', 'error');
    return;
  }
  const q = set.paper[idx];
  const ok = window.confirm(
    `确定从 ${set.label} 卷移除第 ${idx + 1} 题(${TYPE_CN[q.type]} · ${q.points} 分)吗?\n\n移除后该题分值从满分中扣除,答案规则一并删除;保存后立即生效。`,
  );
  if (!ok) return;
  editMsg('正在移除题目…');
  const res = await rpcEdit({
    p_exam_id: editor.examId,
    p_variant_index: editor.variant,
    p_action: 'remove',
    p_qid: qid,
  });
  if (!res.ok) {
    editMsg(`移除失败:${res.message}`, 'error');
    return;
  }
  editMsg(`${res.message}。`);
  await refreshEditorAfterEdit();
}

async function applyPick(newQid: string): Promise<void> {
  if (!editor?.picker || editor.locked) return;
  const exam = editorExam();
  if (!exam) return;
  const p = editor.picker;
  const ptsRaw = el<HTMLInputElement>('exam-edit-pick-points').value.trim();
  const ptsNum = ptsRaw ? Math.round(Number(ptsRaw)) : null;
  if (ptsRaw && (!Number.isFinite(ptsNum) || (ptsNum as number) < 1 || (ptsNum as number) > 100)) {
    editMsg('分值需为 1–100 的整数。', 'error');
    return;
  }
  // 添加且未填分值:按同题型在卷面中的常用分值预先填入(实际口径以数据库为准)
  if (p.mode === 'add' && ptsNum == null) {
    const row = pickerRows.find((r) => r.id === newQid);
    const set = paperSetsOf(exam)[editor.variant];
    if (row) {
      const suggested = defaultPointsForType(set.paper, row.type);
      editMsg(`正在添加题目(${TYPE_CN[row.type]} · 默认沿用 ${suggested} 分)…`);
    } else {
      editMsg('正在添加题目…');
    }
  } else {
    editMsg(p.mode === 'add' ? '正在添加题目…' : '正在替换题目…');
  }
  const res = await rpcEdit(p.mode === 'add'
    ? {
        p_exam_id: editor.examId,
        p_variant_index: editor.variant,
        p_action: 'add',
        p_new_qid: newQid,
        p_points: ptsNum,
        p_position: null,
      }
    : {
        p_exam_id: editor.examId,
        p_variant_index: editor.variant,
        p_action: 'replace',
        p_qid: p.qid,
        p_new_qid: newQid,
        p_points: ptsNum,
      });
  if (!res.ok) {
    editMsg(`${p.mode === 'add' ? '添加' : '替换'}失败:${res.message}`, 'error');
    return;
  }
  if (editor) editor.picker = null;
  updatePickerVisibility();
  editMsg(`${res.message}。`);
  await refreshEditorAfterEdit();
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
  const filter = readPoolFilter();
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
  const poolAvailable = countQuestionsByType('', filter);
  if (PLAN_TYPES.reduce((sum, type) => sum + poolAvailable[type], 0) === 0) {
    msg('exam-create-msg', '当前筛选条件下没有可用题目,请放宽单元 / 知识点 / 技能点范围或减少排除关键词。', 'error');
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
    p_unit_id: '',
    p_plan: plan,
    p_points: pointsByType,
    p_variant_count: variantCount,
    p_filter: filter,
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
        poolCount?: number;
      }
    | undefined;
  const covered = Number(built?.objectivesCovered ?? 0);
  const coverNote = covered > 0 ? `,覆盖 ${covered} 个教学目标` : '';
  const mixNote = built?.difficultyPlan ? `;难度 ${mixText(built.difficultyPlan)}` : '';
  const poolNote = built?.poolCount != null ? `;本次筛选可用题池 ${built.poolCount} 题` : '';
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
        ? `已发布:${variantCount} 套平行卷(考生按 uid 自动分配),每套 ${count} 题,满分 ${fullScore} 分${coverNote}${mixNote}${alignNote}${objNote}${poolNote}。`
        : `已发布:${count} 题,满分 ${fullScore} 分${coverNote}${mixNote}${poolNote}。`,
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
  // 监考名单 10s 拉取一次:4s 轮询在 46 人同时考试时会放大数据库读次数
  if (on) monitorTimer = window.setInterval(() => void loadMonitor(), 10000);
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
// 抽题范围/筛选变化会改变各题型可用题数,重新汇总提示由 initPoolFilters 内绑定。
el<HTMLSelectElement>('exam-new-variants').addEventListener('change', syncPlanSummary);
// 答案公布方式:仅"定时公布"时启用时间输入
el<HTMLSelectElement>('exam-new-reveal').addEventListener('change', () => {
  const scheduled = el<HTMLSelectElement>('exam-new-reveal').value === 'scheduled';
  const at = el<HTMLInputElement>('exam-new-reveal-at');
  at.disabled = !scheduled;
});
initPoolFilters();
syncPlanSummary();

el<HTMLButtonElement>('exam-create').addEventListener('click', () => void createExam());
el<HTMLButtonElement>('exam-grade-load').addEventListener('click', () => void loadGrades());
el<HTMLButtonElement>('exam-grade-csv').addEventListener('click', exportCsv);
el<HTMLButtonElement>('exam-grade-answers-csv').addEventListener('click', exportAnswersCsv);
el<HTMLButtonElement>('exam-preview-close').addEventListener('click', () => { el('exam-preview-modal').hidden = true; });
el('exam-preview-modal').addEventListener('click', (e) => {
  if (e.target === el('exam-preview-modal')) el('exam-preview-modal').hidden = true;
});
// 编辑题目弹层
initEditPickerControls();
el('exam-edit-close').addEventListener('click', closeEditor);
el('exam-edit-add').addEventListener('click', () => openPicker('add'));
el('exam-edit-modal').addEventListener('click', (e) => {
  if (e.target === el('exam-edit-modal')) closeEditor();
});
// 解析设置弹层
el<HTMLSelectElement>('exam-reveal-mode').addEventListener('change', () => {
  const scheduled = el<HTMLSelectElement>('exam-reveal-mode').value === 'scheduled';
  el<HTMLInputElement>('exam-reveal-at').disabled = !scheduled;
});
el('exam-reveal-close').addEventListener('click', closeRevealModal);
el('exam-reveal-save').addEventListener('click', () => void saveRevealModal());
el('exam-reveal-modal').addEventListener('click', (e) => {
  if (e.target === el('exam-reveal-modal')) closeRevealModal();
});
// 删除考试弹层
el('exam-delete-close').addEventListener('click', closeDeleteModal);
el('exam-delete-cancel').addEventListener('click', closeDeleteModal);
el('exam-delete-confirm').addEventListener('click', () => void confirmDelete());
el('exam-delete-modal').addEventListener('click', (e) => {
  if (e.target === el('exam-delete-modal')) closeDeleteModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !el('exam-delete-modal').hidden) closeDeleteModal();
});
bindProctor();

onAuthChange(render);
void currentSession().then(render);
