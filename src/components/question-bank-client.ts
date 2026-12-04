/**
 * 题库管理(教师端):分页检索 exam_bank,编辑卷面题干、答案与编程题评分点。
 * 所有读写走 SECURITY DEFINER RPC,学生无法直接访问 exam_bank 表。
 */
import { cloud, currentSession, onAuthChange, isTeacher, errorMessage } from '../lib/cloud';
import type { CloudSessionData } from '../lib/cloud';
import { splitCheckPoints } from '../lib/check-points';
import { difficultyLabel, estimateDifficulty } from '../lib/difficulty';

type QuestionType = 'choice' | 'truefalse' | 'multi' | 'fill' | 'short' | 'code';

interface BankRow {
  id: string;
  unitId: string | null;
  lessonId: string | null;
  type: QuestionType;
  objectiveId: string | null;
  level: string | null;
  difficulty: number | null;
  paperBase: {
    prompt?: string;
    options?: string[];
    accept?: string[];
    keywords?: string[];
    starter?: string;
    check?: string;
    codeChecks?: string[];
  };
  objectiveBase: { mode?: string; answer?: string[]; points?: number };
}

const TYPE_LABEL: Record<QuestionType, string> = {
  choice: '单选',
  truefalse: '判断',
  multi: '多选',
  fill: '填空',
  short: '简答',
  code: '编程',
};

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`缺少元素 #${id}`);
  return node as T;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function say(text: string, kind: 'info' | 'error' = 'info'): void {
  const node = el('qb-msg');
  node.textContent = text;
  node.dataset.kind = kind;
}

function editorSay(text: string, kind: 'info' | 'error' = 'info'): void {
  const node = el('qb-save-msg');
  node.textContent = text;
  node.dataset.kind = kind;
}

function rpcObject(data: unknown): Record<string, unknown> | null {
  if (Array.isArray(data)) return (data[0] as Record<string, unknown>) ?? null;
  return data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
}

let session: CloudSessionData = null;
let rows: BankRow[] = [];
let total = 0;
let offset = 0;
const PAGE = 20;
let editing: BankRow | null = null;

async function load(): Promise<void> {
  const type = el<HTMLSelectElement>('qb-type').value;
  const unit = el<HTMLSelectElement>('qb-unit').value;
  const keyword = el<HTMLInputElement>('qb-keyword').value.trim();
  const difficulty = el<HTMLSelectElement>('qb-difficulty').value;
  say('正在读取题库…');
  const { data, error } = await cloud.database.rpc('exam_bank_list', {
    p_type: type,
    p_unit: unit,
    p_keyword: keyword,
    p_difficulty: difficulty ? Number(difficulty) : null,
    p_limit: PAGE,
    p_offset: offset,
  });
  if (error) {
    say(`读取失败:${errorMessage(error)}`, 'error');
    return;
  }
  const result = rpcObject(data);
  rows = (result?.items as BankRow[]) ?? [];
  total = Number(result?.total) || 0;
  renderList();
  say(`共 ${total} 题,当前显示 ${offset + 1}–${Math.min(offset + PAGE, total)}。`);
}

function answerSummary(row: BankRow): string {
  const rule = row.objectiveBase ?? {};
  const answers = rule.answer ?? [];
  if (rule.mode === 'ratio') return `${answers[0] ?? 1} 个评分点 · 部分给分`;
  if (rule.mode === 'any') return `可接受:${answers.join(' / ')}`;
  if (rule.mode === 'keyword') return `关键词:${answers.join(' / ')}`;
  if (row.type === 'truefalse') return answers.map((v) => (v === 'T' ? '正确' : '错误')).join('');
  return answers
    .map((v) => {
      const i = Number(v);
      return Number.isInteger(i) && row.paperBase?.options?.[i] ? row.paperBase.options[i] : v;
    })
    .join(' / ');
}

function renderList(): void {
  const body = el('qb-list');
  if (rows.length === 0) {
    body.innerHTML = '<p class="report-hint">没有匹配的题目。</p>';
  } else {
    body.innerHTML = `<table class="qb-table"><thead><tr><th>题号</th><th>题型</th><th>难度</th><th>单元</th><th>题干</th><th>答案 / 判分</th><th>操作</th></tr></thead><tbody>${rows
      .map((row) => {
        const prompt = String(row.paperBase?.prompt ?? '').replace(/<[^>]+>/g, '');
        const count = row.paperBase?.codeChecks?.length ?? (row.paperBase?.check ? splitCheckPoints(row.paperBase.check).length : 0);
        return `<tr>
          <td><code>${escapeHtml(row.id)}</code></td>
          <td>${TYPE_LABEL[row.type] ?? row.type}</td>
          <td><span class="qb-diff qb-diff-${row.difficulty ?? 0}" title="${escapeHtml(estimateDifficulty(row).reason)}">${difficultyLabel(row.difficulty)}</span></td>
          <td>${escapeHtml(row.unitId ?? '—')}</td>
          <td class="qb-prompt" title="${escapeHtml(prompt)}">${escapeHtml(prompt.slice(0, 70))}${prompt.length > 70 ? '…' : ''}${row.type === 'code' ? `<span class="qb-badge">${count} 个评分点</span>` : ''}</td>
          <td class="qb-answer">${escapeHtml(answerSummary(row).slice(0, 80))}</td>
          <td><button type="button" class="btn sm" data-qb-edit="${escapeHtml(row.id)}">编辑</button></td>
        </tr>`;
      })
      .join('')}</tbody></table>`;
  }
  el('qb-total').textContent = `${total} 题`;
  el<HTMLButtonElement>('qb-prev').disabled = offset <= 0;
  el<HTMLButtonElement>('qb-next').disabled = offset + PAGE >= total;
  body.querySelectorAll<HTMLButtonElement>('[data-qb-edit]').forEach((button) => {
    button.onclick = () => openEditor(String(button.dataset.qbEdit));
  });
}

/** 选择题/多选题的正确答案勾选区 */
function renderChoices(options: string[], selected: string[]): void {
  const box = el('qb-answer-choices');
  box.innerHTML = options
    .map((opt, i) => `<label class="qb-choice"><input type="checkbox" value="${i}" ${selected.includes(String(i)) ? 'checked' : ''} /> <span>${escapeHtml(opt.slice(0, 60))}</span></label>`)
    .join('');
}

function closeEditor(): void {
  el('qb-editor-modal').hidden = true;
  editing = null;
}

function openEditor(id: string): void {
  const row = rows.find((r) => r.id === id);
  if (!row) return;
  editing = row;
  const type = row.type;
  el('qb-editor-modal').hidden = false;
  el('qb-edit-title').textContent = `编辑题目 · ${row.id} · ${TYPE_LABEL[type] ?? type}`;
  el<HTMLTextAreaElement>('qb-prompt').value = row.paperBase?.prompt ?? '';
  el<HTMLInputElement>('qb-points').value = String(row.objectiveBase?.points ?? 10);
  const estimate = estimateDifficulty(row);
  el<HTMLSelectElement>('qb-difficulty-edit').value = String(row.difficulty ?? estimate.difficulty);
  el('qb-difficulty-hint').textContent = `自动推断:${estimate.reason} → ${difficultyLabel(estimate.difficulty)}(可人工改判,先验规则会误判)`;

  el<HTMLTextAreaElement>('qb-explanation').value = '';
  el('qb-options-row').hidden = true;
  el('qb-answer-row').hidden = true;
  el('qb-truefalse-row').hidden = true;
  el('qb-accept-row').hidden = true;
  el('qb-keywords-row').hidden = true;
  el('qb-code-row').hidden = true;
  editorSay('');

  if (type === 'choice' || type === 'multi') {
    const options = row.paperBase?.options ?? [];
    el('qb-options-row').hidden = false;
    el<HTMLTextAreaElement>('qb-options').value = options.join('\n');
    el('qb-answer-row').hidden = false;
    renderChoices(options, row.objectiveBase?.answer ?? []);
  } else if (type === 'truefalse') {
    el('qb-truefalse-row').hidden = false;
    const value = row.objectiveBase?.answer?.[0] ?? 'T';
    el<HTMLInputElement>(`qb-tf-${value.toLowerCase()}`).checked = true;
  } else if (type === 'fill') {
    el('qb-accept-row').hidden = false;
    el<HTMLTextAreaElement>('qb-accept').value = (row.paperBase?.accept ?? row.objectiveBase?.answer ?? []).join('\n');
  } else if (type === 'short') {
    el('qb-keywords-row').hidden = false;
    el<HTMLTextAreaElement>('qb-keywords').value = (row.paperBase?.keywords ?? row.objectiveBase?.answer ?? []).join('\n');
  } else if (type === 'code') {
    el('qb-code-row').hidden = false;
    el<HTMLTextAreaElement>('qb-starter').value = row.paperBase?.starter ?? '';
    el<HTMLTextAreaElement>('qb-check').value = row.paperBase?.check ?? '';
    updateCheckCount();
  }
}

function lines(id: string): string[] {
  return el<HTMLTextAreaElement>(id)
    .value.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function updateCheckCount(): void {
  const checks = splitCheckPoints(el<HTMLTextAreaElement>('qb-check').value);
  el('qb-check-count').textContent = `${checks.length} 个评分点 · ${checks.length > 1 ? '按通过比例给分' : '全通过才得分'}`;
}

async function save(): Promise<void> {
  if (!editing) return;
  const type = editing.type;
  const prompt = el<HTMLTextAreaElement>('qb-prompt').value.trim();
  if (!prompt) { editorSay('题干不能为空。', 'error'); return; }
  let options: string[] = [];
  let answer: string[] = [];
  let accept: string[] = [];
  let keywords: string[] = [];
  let starter = '';
  let check = '';
  let codeChecks: string[] = [];

  if (type === 'choice' || type === 'multi') {
    options = lines('qb-options');
    if (options.length < 2) { editorSay('至少填写两个选项。', 'error'); return; }
    answer = Array.from(el('qb-answer-choices').querySelectorAll<HTMLInputElement>('input:checked')).map((n) => n.value);
    if (answer.length === 0) { editorSay('请勾选正确答案。', 'error'); return; }
    if (type === 'choice' && answer.length > 1) { editorSay('单选题只能勾一个正确答案。', 'error'); return; }
  } else if (type === 'truefalse') {
    answer = [el<HTMLInputElement>('qb-tf-true').checked ? 'T' : 'F'];
  } else if (type === 'fill') {
    accept = lines('qb-accept');
    if (!accept.length) { editorSay('至少填写一个可接受答案。', 'error'); return; }
  } else if (type === 'short') {
    keywords = lines('qb-keywords');
    if (!keywords.length) { editorSay('至少填写一个关键词。', 'error'); return; }
  } else if (type === 'code') {
    starter = el<HTMLTextAreaElement>('qb-starter').value;
    check = el<HTMLTextAreaElement>('qb-check').value.trim();
    if (!check) { editorSay('判分断言不能为空。', 'error'); return; }
    codeChecks = splitCheckPoints(check);
  }

  editorSay('正在保存…');
  const { error } = await cloud.database.rpc('exam_bank_save', {
    p_id: editing.id,
    p_prompt: prompt,
    p_options: options,
    p_accept: accept,
    p_keywords: keywords,
    p_starter: starter,
    p_check: check,
    p_code_checks: codeChecks,
    p_answer: answer,
    p_explanation: el<HTMLTextAreaElement>('qb-explanation').value,
    p_points: Number(el<HTMLInputElement>('qb-points').value) || 10,
    p_level: editing.level ?? '',
    p_difficulty: Number(el<HTMLSelectElement>('qb-difficulty-edit').value) || null,
    p_objective_id: editing.objectiveId ?? '',
    p_lesson_id: editing.lessonId ?? '',
  });
  if (error) { editorSay(`保存失败:${errorMessage(error)}`, 'error'); return; }
  editorSay('已保存。新创建的考试将使用新题目;已发布/已组卷的考试保留原卷快照。');
  closeEditor();
  await load();
}

function bind(): void {
  el('qb-search').addEventListener('click', () => { offset = 0; void load(); });
  el<HTMLInputElement>('qb-keyword').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { offset = 0; void load(); }
  });
  el('qb-prev').addEventListener('click', () => { offset = Math.max(0, offset - PAGE); void load(); });
  el('qb-next').addEventListener('click', () => { offset += PAGE; void load(); });
  el<HTMLTextAreaElement>('qb-options').addEventListener('change', () => {
    renderChoices(lines('qb-options'), []);
  });
  el<HTMLTextAreaElement>('qb-check').addEventListener('input', updateCheckCount);
  el('qb-save').addEventListener('click', () => void save());
  el('qb-cancel').addEventListener('click', closeEditor);
  el('qb-close').addEventListener('click', closeEditor);
  el('qb-editor-modal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeEditor();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeEditor();
  });
}

function renderAuth(next: CloudSessionData): void {
  session = next;
  const allowed = Boolean(next);
  el('qb-locked').hidden = allowed;
  el('qb-body').hidden = !allowed;
  el('qb-editor-modal').hidden = true;
  editing = null;
  if (!allowed) return;
  void isTeacher(next).then((teacher) => {
    el('qb-locked').hidden = teacher;
    el('qb-body').hidden = !teacher;
    if (teacher) void load();
  });
}

bind();
onAuthChange(renderAuth);
void currentSession().then(renderAuth);
