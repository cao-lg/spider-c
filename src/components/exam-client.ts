/**
 * 在线考试 · 学生端。
 *
 * 安全约定:
 * - 页面只渲染 exams.paper(题目快照),里面没有答案、解析或误区标签。
 * - 判分走数据库 RPC submit_exam,答案表 exam_keys 对学生不可见;前端不计算分数。
 * - 一次提交由数据库唯一约束 + RPC 双重保证,提交后行被 RLS 锁死。
 */
import { cloud, currentSession, onAuthChange, isTeacher, errorMessage } from '../lib/cloud';
import type { CloudSessionData } from '../lib/cloud';
import { onProfileChange } from '../lib/profile';
import type { ExamQuestion } from '../lib/exam-data';
import { answerValuesFor, codeRatioValue, CODE_PASS, CODE_FAIL, hashSeed, seededShuffle, questionExplanation } from '../lib/exam-data';
import { runPython } from './runner-runtime';
import { passLine as computePassLine, revealText } from '../lib/exam-formality';
import { createExamCodeEditor, type ExamCodeEditor } from './exam-code-editor';
import { safeQuestionHtml } from '../lib/question-html';

interface ExamRow {
  id: number;
  code: string;
  title: string;
  class_id: string | null;
  paper: ExamQuestion[];
  /** 列表用:题量与卷面总分(exam_list 派生,列表不再下发整份 paper) */
  questionCount?: number;
  totalScore?: number;
  duration_min: number;
  opens_at: string | null;
  closes_at: string | null;
  created_at: string;
  shuffle_questions?: boolean;
  shuffle_options?: boolean;
  /** ABC 平行卷:该场考试的套数(1=单卷,>1=多套)。实际卷由 exam_start 下发。 */
  variantCount?: number;
  /** 场次制度字段(正式化) */
  pass_pct?: number;
  exam_kind?: 'comp' | 'final' | string;
  reveal_mode?: 'after_submit' | 'after_explain' | 'scheduled' | 'never' | string;
  paper_mode?: 'ABC' | 'single' | string;
  max_attempts?: number;
}

/** exam_start / exam_heartbeat 返回的服务器权威状态 */
interface SessionState {
  status: 'in_progress' | 'none' | 'force_submitted' | 'reset' | 'submitted';
  message?: string;
  /** 本次作答会话的开始时间(服务端 started_at)。用于校验本地草稿是否属于本次会话 */
  startedAt?: string;
  endsAt?: string;
  serverNow?: string;
  attempts?: number;
  broadcastMsg?: string | null;
  broadcastAt?: string | null;
  /** ABC 卷:服务端按 uid 分配后下发的该考生试卷 */
  paper?: ExamQuestion[];
  variant?: string;
  variantIndex?: number;
  variantCount?: number;
  focusLoss?: number;
  maxFocusLoss?: number;
  tabSwitches?: number;
  /** 续答:服务端心跳备份的已作答原文 */
  answers?: Record<string, string[]>;
  maxAttempts?: number;
  grantedExtra?: number;
  passPct?: number;
  examKind?: string;
  revealMode?: 'after_submit' | 'after_explain' | 'scheduled' | 'never' | string;
  paperMode?: string;
  sections?: Record<string, unknown>;
}

interface SubmissionRow {
  exam_id: number;
  score: number | null;
  submitted_at: string | null;
  focus_loss_count: number;
  duration_sec: number | null;
  pass?: boolean | null;
  variant?: string | null;
  answers?: Record<string, string[]>;
}

/** 服务端逐题回看:对错与得分;允许公布答案/解析时附带 answer / mode / explanation */
interface FeedbackItem {
  id: string;
  correct: boolean;
  points: number;
  earned: number;
  /** 参考答案(choice/multi 为选项索引,truefalse 为 T/F,fill 为可接受答案,short 为关键词) */
  answer?: string[];
  /** 判分模式 */
  mode?: string;
  /** 解析快照(可能为空,前端会用公开题库解析兜底) */
  explanation?: string;
}

interface FeedbackResult {
  score: number | null;
  totalScore: number | null;
  items: FeedbackItem[];
  /** 答案发布模式:never/scheduled 下服务端不返回逐题对错 */
  revealMode?: 'after_submit' | 'after_explain' | 'scheduled' | 'never' | string;
  message?: string;
  /** 是否已公布逐题对错 */
  revealed?: boolean;
  /** 是否已公布正确答案与解析 */
  showAnswer?: boolean;
  /** 考生实际拿到的平行卷别 */
  variant?: string | null;
  /** 考生本人卷面(脱敏,不含答案/解析/判分脚本) */
  paper?: ExamQuestion[];
  /** 考生作答原文 */
  answers?: Record<string, string[]>;
}

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`缺少元素 #${id}`);
  return node as T;
}

function msg(text: string, kind: 'info' | 'error' = 'info'): void {
  const node = el('exam-run-msg');
  node.textContent = text;
  node.dataset.kind = kind;
}

let session: CloudSessionData = null;
let exams: ExamRow[] = [];
let submissions = new Map<number, SubmissionRow>();
let active: ExamRow | null = null;
/** 打开规则弹层前的触发按钮，关闭后把键盘焦点还回去 */
let lastRulesTrigger: HTMLElement | null = null;
/** 没有班级 / 学号 / 姓名,交卷成绩无法归属到本人,因此不允许开考。 */
let profileBound = false;
/** 当前考生档案:答题界面顶部显示姓名与学号 */
let studentName = '';
let studentNo = '';
let studentClass = '';
/** 编程题 CodeMirror 实例(qid → editor),渲染新卷时销毁重建 */
const codeEditors = new Map<string, ExamCodeEditor>();
let endsAt = 0;
let timer: number | null = null;
let focusLoss = 0;
/** 独立切屏计数(与 blur 区分):visibilitychange 隐藏时累加,用于教师"需留意"标注 */
let tabSwitchCount = 0;
/** 切屏强交阈值(0=不自动强交,仅记录),由 exam_start 下发 */
let maxFocusLoss = 0;
/** 监考:心跳定时器、服务器时间偏移、服务器权威结束时间、广播去重 */
let heartbeatTimer: number | null = null;
/** 上次成功心跳的答案快照:答案未变化时不回传完整 answers(含代码原文),避免每轮重写 JSONB */
let lastHeartbeatAnswers: string | null = null;
let statePollTimer: number | null = null;
let serverOffsetMs = 0; // 服务器时间 - 本地时间
let lastBroadcastAt: string | null = null;
/** 当前显示的题目/选项乱序映射(仅显示层,提交值仍为原始 id/索引) */
let displayPaper: ExamQuestion[] = [];
let optionOrder = new Map<string, number[]>();

function switchTab(name: 'student' | 'teacher'): void {
  document.querySelectorAll<HTMLButtonElement>('[data-exam-tab]').forEach((button) => {
    const on = button.dataset.examTab === name;
    button.classList.toggle('active', on);
    button.setAttribute('aria-selected', String(on));
  });
  el('exam-student').hidden = name !== 'student';
  el('exam-teacher').hidden = name !== 'teacher';
}

/** 答题全屏模式:隐藏站点导航 / 页眉页脚 / 页面说明，只保留考试本身。 */
function setExamFocus(on: boolean): void {
  document.body.classList.toggle('exam-running', on);
}

function showList(): void {
  closeRules(false);
  active = null;
  setExamFocus(false);
  if (timer !== null) window.clearInterval(timer);
  timer = null;
  stopHeartbeat();
  exitExamGuards();
  destroyCodeEditors();
  msg('');
  el('exam-runner').hidden = true;
  el('exam-result').hidden = true;
  el('exam-list-view').hidden = false;
}

type ExamWindowState = { key: 'open' | 'upcoming' | 'closed'; label: string; detail: string };

/** 开放/截止窗口的可读状态与倒计时提示 */
function examWindowState(exam: ExamRow): ExamWindowState {
  const now = Date.now();
  if (exam.opens_at && now < new Date(exam.opens_at).getTime()) {
    return { key: 'upcoming', label: '未开放', detail: `未开始 · ${new Date(exam.opens_at).toLocaleString('zh-CN')} 开放` };
  }
  if (exam.closes_at && now > new Date(exam.closes_at).getTime()) {
    return { key: 'closed', label: '已截止', detail: `已截止 · ${new Date(exam.closes_at).toLocaleString('zh-CN')}` };
  }
  if (exam.closes_at) {
    const left = new Date(exam.closes_at).getTime() - now;
    const mins = Math.floor(left / 60000);
    const detail =
      mins >= 60 ? `开放中 · 距截止约 ${Math.floor(mins / 60)} 小时 ${mins % 60} 分钟` : `开放中 · 距截止约 ${mins} 分钟`;
    return { key: 'open', label: '可参加', detail };
  }
  return { key: 'open', label: '可参加', detail: '开放中 · 不限截止' };
}

function inWindow(exam: ExamRow): boolean {
  return examWindowState(exam).key === 'open';
}

/** 场次类型标签 */
function kindLabel(exam: ExamRow): string {
  return exam.exam_kind === 'final' ? '期末考试' : '综合测验';
}

/** 卷别标签 */
function paperModeLabel(exam: ExamRow): string {
  const vc = exam.variantCount ?? 1;
  if (exam.paper_mode === 'single' || vc <= 1) return '单卷';
  return `${vc} 套平行卷(按学号分配)`;
}

/** 答案公布时机文案(共享口径) */
function revealLabel(exam: ExamRow): string {
  return revealText(exam.reveal_mode ?? 'after_submit');
}

const CALENDAR_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 11h18"/></svg>';
const RULE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>';

/**
 * 考试列表:每场考试一张「准考证」式卡片(编号导轨 + 参数标签 + 操作区)。
 * 规则确认不再插在列表下方,而是独立的居中弹层(见 showRules),列表再长也不会点不到。
 */
function renderList(classId: string): void {
  const box = el('exam-list');
  const count = document.getElementById('exam-list-count');
  const visible = exams.filter((e) => !e.class_id || !classId || e.class_id === classId);
  const openCount = visible.filter((e) => !submissions.get(e.id) && profileBound && inWindow(e)).length;
  const doneCount = visible.filter((e) => submissions.get(e.id)).length;
  if (count) {
    count.textContent =
      visible.length === 0
        ? '暂无考试安排'
        : `共 ${visible.length} 场 · ${openCount} 场可参加${doneCount ? ` · ${doneCount} 场已交卷` : ''}`;
  }
  if (visible.length === 0) {
    box.innerHTML = `<div class="exam-empty">
      <div class="exam-empty-mark" aria-hidden="true">${CALENDAR_ICON}</div>
      <h3>暂时没有可参加的考试</h3>
      <p>教师发布试卷后会出现在这里；也可以稍后点「刷新列表」。</p>
    </div>`;
    return;
  }
  box.innerHTML = visible
    .map((exam, index) => {
      const done = submissions.get(exam.id);
      const state = examWindowState(exam);
      const n = exam.questionCount ?? exam.paper?.length ?? 0;
      const full = exam.totalScore ?? (exam.paper ?? []).reduce((s, q) => s + q.points, 0);
      const passLine = computePassLine(full, exam.pass_pct ?? 60);
      const ruleBits = [paperModeLabel(exam), `最多 ${exam.max_attempts ?? 1} 次`, revealLabel(exam), state.detail];
      let statusKey: string;
      let statusLabel: string;
      let action = '';
      if (done) {
        statusKey = 'done';
        statusLabel = '已交卷';
        const passTag =
          done.pass === true ? '<span class="exam-pass">及格</span>' : done.pass === false ? '<span class="exam-fail">未及格</span>' : '';
        action = `<div class="exam-result-line">
          <span class="exam-result-score"><strong>${done.score ?? '-'}</strong> 分 ${passTag}</span>
          <button class="btn sm" type="button" data-exam-review="${exam.id}">查看回看</button>
        </div>`;
      } else if (!profileBound) {
        statusKey = 'locked';
        statusLabel = '待绑定';
        action = `<a class="btn sm" href="/account/">先绑定档案</a>
          <span class="exam-action-hint">绑定班级、学号、姓名后即可开考</span>`;
      } else if (state.key !== 'open') {
        statusKey = state.key;
        statusLabel = state.label;
        action = `<span class="exam-closed-note">${escape(state.detail)}</span>`;
      } else {
        statusKey = 'open';
        statusLabel = '可参加';
        action = `<button class="btn primary exam-enter-btn" type="button" data-exam-rules="${exam.id}">查看规则
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
          </button>
          <span class="exam-action-hint">先阅读规则，确认后进入考试</span>`;
      }
      return `<article class="exam-card" data-status="${statusKey}">
        <div class="exam-card-rail" aria-hidden="true">
          <span class="exam-card-no">${String(index + 1).padStart(2, '0')}</span>
          <span class="exam-card-state">${escape(statusLabel)}</span>
        </div>
        <div class="exam-card-main">
          <div class="exam-card-head">
            <h3 class="exam-card-title">${escape(exam.title)}</h3>
            <span class="exam-kind-tag">${escape(kindLabel(exam))}</span>
          </div>
          <p class="exam-card-code">${escape(exam.code)}</p>
          <ul class="exam-meta" aria-label="考试参数">
            <li><span>题量</span><strong>${n} 题</strong></li>
            <li><span>时长</span><strong>${exam.duration_min} 分钟</strong></li>
            <li><span>满分</span><strong>${full} 分</strong></li>
            <li><span>及格线</span><strong>${passLine} 分</strong></li>
          </ul>
          <p class="exam-rule-bits">${ruleBits.map((b) => escape(b)).join(' · ')}</p>
        </div>
        <div class="exam-card-action">${action}</div>
      </article>`;
    })
    .join('');
  box.querySelectorAll<HTMLButtonElement>('[data-exam-rules]').forEach((button) => {
    button.addEventListener('click', () => {
      const found = exams.find((e) => String(e.id) === button.dataset.examRules);
      if (found) showRules(found);
    });
  });
  box.querySelectorAll<HTMLButtonElement>('[data-exam-review]').forEach((button) => {
    button.addEventListener('click', () => {
      const found = exams.find((e) => String(e.id) === button.dataset.examReview);
      if (!found) return;
      el('exam-list-view').hidden = true;
      void showFeedback(found, submissions.get(found.id)?.answers);
    });
  });
}

/** 关闭规则弹层并恢复焦点 */
function closeRules(restoreFocus = true): void {
  const box = document.getElementById('exam-rules');
  if (!box || box.hidden) return;
  box.hidden = true;
  box.innerHTML = '';
  document.body.classList.remove('exam-modal-open');
  if (restoreFocus && lastRulesTrigger && document.contains(lastRulesTrigger)) lastRulesTrigger.focus();
  lastRulesTrigger = null;
}

/**
 * 规则确认弹层:固定居中、内容区独立滚动、底部按钮常驻。
 * 无论考试列表有多少场,弹层都出现在视口正中,不会「点了没反应」。
 */
function showRules(exam: ExamRow): void {
  const box = el('exam-rules');
  const n = exam.questionCount ?? exam.paper?.length ?? 0;
  const full = exam.totalScore ?? (exam.paper ?? []).reduce((s, q) => s + q.points, 0);
  const passLine = computePassLine(full, exam.pass_pct ?? 60);
  const groups: { title: string; rows: { key: string; value: string; wide?: boolean }[] }[] = [
    {
      title: '场次信息',
      rows: [
        {
          key: '考生',
          value: `${studentName || '—'} · 学号 ${studentNo || '—'}${studentClass ? ` · ${studentClass}` : ''}`,
          wide: true,
        },
        { key: '考试类型', value: kindLabel(exam) },
        { key: '题量与满分', value: `${n} 题 · 满分 ${full} 分` },
        { key: '及格线', value: `${passLine} 分（${exam.pass_pct ?? 60}%），达到即为及格` },
        { key: '卷别', value: paperModeLabel(exam) },
        { key: '作答次数', value: `本场最多 ${exam.max_attempts ?? 1} 次，次数用尽需教师授权补考` },
      ],
    },
    {
      title: '时间与解析',
      rows: [
        { key: '答题时长', value: `${exam.duration_min} 分钟，以服务器时间计时，时间到自动交卷`, wide: true },
        { key: '开放时间', value: exam.opens_at ? new Date(exam.opens_at).toLocaleString('zh-CN') : '不限' },
        { key: '截止时间', value: exam.closes_at ? new Date(exam.closes_at).toLocaleString('zh-CN') : '不限' },
        { key: '解析公布', value: revealLabel(exam) },
      ],
    },
    {
      title: '作答与监考',
      rows: [
        { key: '作答保存', value: '作答实时备份到云端，中途刷新或关闭页面可续答；交卷后不可修改', wide: true },
        {
          key: '防作弊',
          value: '答题中锁定全屏、禁用复制粘贴；切屏/离焦会被记录，达到阈值系统按已答自动交卷。切屏记录仅作提示留痕，不作为违规认定',
          wide: true,
        },
      ],
    },
  ];
  lastRulesTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  box.innerHTML = `<div class="exam-rules-dialog" role="document" tabindex="-1">
    <header class="exam-rules-head">
      <div class="exam-rules-head-main">
        <span class="exam-rules-kicker">考试规则确认</span>
        <h3 id="exam-rules-title">${escape(exam.title)}</h3>
        <p class="exam-rules-meta">${escape(exam.code)} · ${n} 题 · ${exam.duration_min} 分钟 · 及格 ${passLine} 分</p>
      </div>
      <button type="button" class="exam-rules-close" id="exam-rules-x" aria-label="关闭规则">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>
      </button>
    </header>
    <div class="exam-rules-body" tabindex="0">
      ${groups
        .map(
          (group) => `<section class="exam-rules-group">
            <h4>${escape(group.title)}</h4>
            <dl class="exam-rules-list">
              ${group.rows
                .map(
                  (row) =>
                    `<div class="exam-rules-row${row.wide ? ' is-wide' : ''}"><dt>${escape(row.key)}</dt><dd>${escape(row.value)}</dd></div>`,
                )
                .join('')}
            </dl>
          </section>`,
        )
        .join('')}
      <p class="exam-rules-note">${RULE_ICON}<span>点击「确认并进入考试」即表示你已阅读并同意以上规则，点击后开始计时。</span></p>
    </div>
    <footer class="exam-rules-foot">
      <button id="exam-rules-cancel" type="button" class="btn">返回列表</button>
      <button id="exam-rules-go" type="button" class="btn primary">确认并进入考试</button>
    </footer>
  </div>`;
  box.hidden = false;
  document.body.classList.add('exam-modal-open');
  box.querySelector<HTMLElement>('.exam-rules-dialog')?.focus();
  box.querySelector<HTMLButtonElement>('#exam-rules-go')?.addEventListener('click', () => {
    closeRules(false);
    void startExam(exam);
  });
  box.querySelector<HTMLButtonElement>('#exam-rules-cancel')?.addEventListener('click', () => closeRules());
  box.querySelector<HTMLButtonElement>('#exam-rules-x')?.addEventListener('click', () => closeRules());
}

function escape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 学生作答(值数组)转成回看可读 HTML;学生自己输入的文本一律转义,题库选项里的受信 <code> 保留。 */
function givenHtml(q: ExamQuestion, given: string[] | undefined): string {
  if (!given || given.length === 0 || given.every((v) => !String(v ?? '').trim())) {
    return '<span class="exam-fb-empty">未作答</span>';
  }
  if (q.type === 'truefalse') {
    return given.map((v) => escape(v === 'T' ? '正确' : v === 'F' ? '错误' : v)).join('、');
  }
  if (q.type === 'choice' || q.type === 'multi') {
    return given
      .map((v) => {
        const i = Number(v);
        return Number.isInteger(i) && i >= 0 && i < (q.options?.length ?? 0) ? safeQuestionHtml(q.options![i]) : escape(v);
      })
      .join('、');
  }
  if (q.type === 'code') {
    // answers 形如 ['PASS:k/n'|'PASS'|'', 'code:源码']
    const passRaw = String(given[0] ?? '').trim();
    const m = passRaw.match(/^(?:PASS:)?(\d+)\/(\d+)$/i);
    let text = !passRaw
      ? '未运行判分'
      : m
        ? `通过 ${m[1]}/${m[2]} 个评分点`
        : '已提交代码(已通过判分)';
    const codePart = given.find((v) => v.startsWith('code:'));
    const code = codePart ? codePart.slice(5) : '';
    if (code.trim()) text += `<pre class="exam-fb-code"><code>${escape(code)}</code></pre>`;
    return text;
  }
  // fill / short:显示学生自己填写的内容(必须转义)
  return escape(given[0] || '未作答');
}

/** 正确答案(判分参考答案)转成可读 HTML */
function correctLabels(q: ExamQuestion, item: FeedbackItem): string {
  const ans = item.answer ?? [];
  if (q.type === 'choice' || q.type === 'multi') {
    return ans
      .map((v) => {
        const i = Number(v);
        return Number.isInteger(i) && q.options?.[i] ? safeQuestionHtml(q.options[i]) : escape(v);
      })
      .join('、');
  }
  if (q.type === 'truefalse') {
    return ans.map((v) => (v === 'T' || v === '0' ? '正确' : v === 'F' || v === '1' ? '错误' : escape(v))).join('、');
  }
  if (q.type === 'fill' || q.type === 'short') {
    return ans.map((v) => `<code>${escape(v)}</code>`).join(' / ');
  }
  if (q.type === 'code') {
    if (item.mode === 'ratio' && ans[0]) return `通过全部 ${escape(ans[0])} 个评分点(按通过比例给分)`;
    return '通过全部评分点';
  }
  return escape(ans.join(' / '));
}

function correctLabelTitle(q: ExamQuestion): string {
  if (q.type === 'fill') return '参考答案(任一可接受答案)';
  if (q.type === 'short') return '参考要点(命中任一关键词即可)';
  if (q.type === 'code') return '判分要求';
  return '正确答案';
}

/** 允许看解析时:把选项列表渲染出来,标出正确项与学生所选 */
function reviewOptionsHtml(q: ExamQuestion, item: FeedbackItem, given: string[] | undefined): string {
  if (!(q.type === 'choice' || q.type === 'multi' || q.type === 'truefalse')) return '';
  const labels = q.type === 'truefalse' ? ['正确', '错误'] : (q.options ?? []);
  const correctIdx = new Set(
    (item.answer ?? []).map((v) => {
      if (q.type !== 'truefalse') return String(v);
      if (v === 'T' || v === '0') return '0';
      if (v === 'F' || v === '1') return '1';
      return v;
    }),
  );
  const pickedIdx = new Set(
    (given ?? []).map((v) => (q.type === 'truefalse' ? (v === 'T' ? '0' : v === 'F' ? '1' : v) : String(v))),
  );
  return `<ul class="exam-fb-opts">${labels
    .map((text, i) => {
      const isCorrect = correctIdx.has(String(i));
      const isPicked = pickedIdx.has(String(i));
      const cls = [isCorrect ? 'is-correct' : '', isPicked ? 'is-picked' : '', isPicked && !isCorrect ? 'is-wrong' : '']
        .filter(Boolean)
        .join(' ');
      const tags = [isCorrect ? '正确答案' : '', isPicked ? '你的选择' : ''].filter(Boolean).join(' · ');
      return `<li class="${cls}"><span class="exam-fb-opt-text">${safeQuestionHtml(text)}</span>${tags ? `<span class="exam-fb-opt-tag">${tags}</span>` : ''}</li>`;
    })
    .join('')}</ul>`;
}

/**
 * 拉取并渲染逐题回看。核心:服务端 exam_feedback 返回考生本人平行卷的脱敏题面、
 * 作答原文、逐题对错;reveal_mode 允许时再返回正确答案与解析(答案来自 exam_keys 快照)。
 * 不再依赖答题时的 displayPaper / exam.paper,刷新后或从列表进入都能正常回看。
 */
async function showFeedback(exam: ExamRow, answersOverride?: Record<string, string[]>): Promise<void> {
  const resultBox = el('exam-result');
  setExamFocus(false);
  resultBox.hidden = false;
  resultBox.innerHTML = '<h2>逐题回看</h2><p class="report-hint">正在加载判分明细…</p>';
  const { data, error } = await cloud.database.rpc('exam_feedback', { p_exam_id: exam.id });
  const bindBack = (): void => {
    resultBox.querySelectorAll<HTMLButtonElement>('[data-fb-back]').forEach((button) => {
      button.addEventListener('click', () => {
        showList();
        void refresh();
      });
    });
  };
  if (error) {
    resultBox.innerHTML = `<h2>逐题回看</h2><p class="report-hint" data-kind="error">加载失败:${escape(errorMessage(error))}</p><div class="btn-row"><button class="btn sm" type="button" data-fb-back>返回列表</button></div>`;
    bindBack();
    return;
  }
  const fb = (Array.isArray(data) ? data[0] : data) as FeedbackResult | null;
  const items = fb?.items ?? [];
  // 受控模式(never / scheduled 未到点):只显示总分与提示
  if (items.length === 0) {
    resultBox.innerHTML = `<h2>成绩查询</h2>
      <p>本场得分 <strong>${fb?.score ?? '-'}</strong> / ${fb?.totalScore ?? '-'}</p>
      <p class="report-hint" data-kind="info">${escape(fb?.message || '本场逐题回看暂未公布,请留意教师通知。')}</p>
      <div class="btn-row"><button class="btn sm" type="button" data-fb-back>返回列表</button></div>`;
    bindBack();
    return;
  }
  // 题面优先用服务端下发的考生本人卷面(ABC 卷各不同);旧版 RPC 无 paper 时回退
  const paper = (fb?.paper && fb.paper.length > 0 ? fb.paper : (exam.paper ?? [])) as ExamQuestion[];
  const answers = fb?.answers && Object.keys(fb.answers).length > 0 ? fb.answers : (answersOverride ?? {});
  const byId = new Map(items.map((it) => [it.id, it]));
  const showAnswer = fb?.showAnswer === true;
  const typeLabel: Record<string, string> = {
    choice: '单选',
    truefalse: '判断',
    multi: '多选',
    fill: '填空',
    short: '简答',
    code: '编程',
  };
  const rows = paper
    .map((q, i) => {
      const it = byId.get(q.id);
      if (!it) return '';
      const correct = it.correct === true;
      const earned = it.earned ?? 0;
      const partial = earned > 0 && !correct;
      const given = answers[q.id];
      const haveAnswer = showAnswer && Array.isArray(it.answer);
      const explanation = showAnswer ? ((it.explanation ?? '').trim() || questionExplanation(q.id)) : '';
      return `<li class="exam-fb-item" data-correct="${correct}" data-partial="${partial}" data-qid="${escape(q.id)}">
        <div class="exam-fb-head">
          <span class="exam-fb-no">第 ${i + 1} 题</span>
          <span class="exam-fb-type">${typeLabel[q.type] ?? '题目'}</span>
          <span class="exam-fb-mark">${correct ? '✓ 正确' : partial ? '◐ 部分得分' : '✗ 错误'}</span>
          <span class="exam-fb-score">${earned} / ${q.points} 分</span>
        </div>
        <div class="exam-fb-prompt">${safeQuestionHtml(q.prompt)}</div>
        ${haveAnswer ? reviewOptionsHtml(q, it, given) : ''}
        <div class="exam-fb-given"><span class="exam-fb-label">你的作答:</span>${givenHtml(q, given)}</div>
        ${
          haveAnswer
            ? `<div class="exam-fb-explain">
                <div class="exam-fb-answer"><strong>${correctLabelTitle(q)}:</strong>${correctLabels(q, it)}</div>
                <div class="exam-fb-expl"><strong>解析:</strong>${explanation ? safeQuestionHtml(explanation) : '本题暂无文字解析。'}</div>
              </div>`
            : ''
        }
      </li>`;
    })
    .filter(Boolean);
  const right = items.filter((it) => it.correct).length;
  const hint = showAnswer
    ? '已公布正确答案与解析:可取消勾选「显示答案解析」只看对错,或勾选「只看未全对题」快速复习。'
    : (fb?.message || '本场仅公布对错与得分,不展示正确答案与解析。');
  const toolbar = showAnswer
    ? `<div class="exam-fb-tools">
        <label class="exam-check"><input id="exam-fb-show-ans" type="checkbox" checked /> 显示答案解析</label>
        <label class="exam-check"><input id="exam-fb-only-wrong" type="checkbox" /> 只看未全对题</label>
      </div>`
    : '';
  resultBox.innerHTML = `<div class="exam-fb-top">
      <h2>逐题回看 · ${escape(exam.title)}</h2>
      <button class="btn sm" type="button" data-fb-back>返回列表</button>
    </div>
    <p class="exam-fb-summary">本场得分 <strong>${fb?.score ?? '-'}</strong> / ${fb?.totalScore ?? '-'} · 答对 ${right} / ${items.length} 题${fb?.variant ? ` · ${escape(fb.variant)} 卷` : ''}</p>
    <p class="report-hint">${escape(hint)}</p>
    ${toolbar}
    <ol class="exam-fb-list">${rows.join('')}</ol>
    <div class="btn-row"><button class="btn sm" type="button" data-fb-back>返回列表</button></div>`;
  bindBack();
  const ansToggle = resultBox.querySelector<HTMLInputElement>('#exam-fb-show-ans');
  const wrongToggle = resultBox.querySelector<HTMLInputElement>('#exam-fb-only-wrong');
  const applyToggles = (): void => {
    const showExpl = ansToggle ? ansToggle.checked : false;
    const onlyWrong = wrongToggle ? wrongToggle.checked : false;
    resultBox.querySelectorAll<HTMLElement>('.exam-fb-item').forEach((li) => {
      li.hidden = onlyWrong && li.dataset.correct === 'true';
      li.querySelectorAll<HTMLElement>('.exam-fb-explain').forEach((ex) => {
        ex.hidden = !showExpl;
      });
    });
  };
  ansToggle?.addEventListener('change', applyToggles);
  wrongToggle?.addEventListener('change', applyToggles);
  applyToggles();
}

/** 编程题判分状态: pass/total 为该生通过的评分点数,老卷 total=1 */
const codeState = new Map<string, { code: string; pass: number; total: number; grading: boolean }>();
/** 判分结果缓存:同一题、同一份代码再次点「运行并判分」时直接复用,不再跑一遍 Pyodide。 */
const codeGradeCache = new Map<string, { code: string; passed: number; total: number; message: string; kind: 'ok' | 'bad' }>();

/** 转义 HTML,保证题目/选项里的 <code> 等原样渲染 */
function escapeForPrompt(value: string): string {
  // prompt/options 里含 <code> 等受信标签,这里只转义引号,其余保留以渲染富文本。
  return value;
}

/**
 * 稳定乱序:以 examId+uid+题号 为种子,同一考生重进顺序一致。
 * 这样心跳云端备份的题目与屏幕显示始终对应,刷新不会换序,申诉也可复现。
 */
function shuffled<T>(arr: T[], seed?: number): T[] {
  if (seed !== undefined) return seededShuffle(arr, seed);
  // 兜底:无种子时用时间随机(正常开考路径都会传种子)
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function renderOptions(q: ExamQuestion, index: number): string {
  if (q.type === 'truefalse') {
    const pair = [
      { value: 'T', label: '正确' },
      { value: 'F', label: '错误' },
    ];
    // 判断题也可乱序:打乱显示,value 保持 T/F 不变
    const order = optionOrder.get(q.id);
    const shown = order ? order.map((i) => pair[i]) : pair;
    return shown
      .map(
        (o) =>
          `<label class="exam-option"><input type="radio" name="${escape(q.id)}" value="${o.value}" /> <span>${o.label}</span></label>`,
      )
      .join('');
  }
  if (q.type === 'multi' || q.type === 'choice') {
    const order = optionOrder.get(q.id) ?? (q.options ?? []).map((_, i) => i);
    const inputType = q.type === 'multi' ? 'checkbox' : 'radio';
    return order
      .map(
        (i) =>
          `<label class="exam-option"><input type="${inputType}" name="${escape(q.id)}" value="${String(i)}" /> <span>${safeQuestionHtml(q.options?.[i] ?? '')}</span></label>`,
      )
      .join('');
  }
  if (q.type === 'fill') {
    return `<div class="exam-fill"><input type="text" name="${escape(q.id)}" autocomplete="off" placeholder="填写答案" /></div>`;
  }
  if (q.type === 'short') {
    return `<div class="exam-fill"><textarea name="${escape(q.id)}" rows="2" placeholder="简要作答(需包含关键词)" ></textarea></div>`;
  }
  if (q.type === 'code') {
    // 隐藏域承载判分结果;编辑器宿主由 CodeMirror 挂载
    return `<div class="exam-code">
      <input type="hidden" name="${escape(q.id)}" data-code-pass value="" />
      <div class="exam-code-editor-host" data-code-host="${escape(q.id)}"></div>
      <div class="exam-code-actions">
        <button type="button" class="btn sm primary" data-code-run="${escape(q.id)}">运行并判分</button>
        <span class="exam-code-status" data-code-status="${escape(q.id)}">未判分</span>
        <span class="report-hint">共 ${q.codeChecks?.length ?? 1} 个评分点 · Ctrl+Enter 运行</span>
      </div>
    </div>`;
  }
  return '';
}

/** 当前显示的题号(0-based)。每次只显示一题,由题号导航 / 上一题 / 下一题切换。 */
let currentQuestion = 0;

const TYPE_LABEL: Record<string, string> = {
  choice: '单选题',
  truefalse: '判断题',
  multi: '多选题',
  fill: '填空题',
  short: '简答题',
  code: '编程题',
};

/** 读取某道编程题当前编辑器内容(CodeMirror 为主,老结构 textarea 兜底) */
function getCodeValue(form: HTMLFormElement, qid: string): string {
  const editor = codeEditors.get(qid);
  if (editor) return editor.getValue();
  return form.querySelector<HTMLTextAreaElement>(`textarea[name="${escape(qid)}"]`)?.value ?? '';
}

/** 回填某道编程题的代码内容 */
function setCodeValue(form: HTMLFormElement, qid: string, value: string): void {
  const editor = codeEditors.get(qid);
  if (editor) {
    editor.setValue(value);
    return;
  }
  const area = form.querySelector<HTMLTextAreaElement>(`textarea[name="${escape(qid)}"]`);
  if (area) area.value = value;
}

function destroyCodeEditors(): void {
  for (const editor of codeEditors.values()) {
    try { editor.destroy(); } catch { /* 容器已移除时忽略 */ }
  }
  codeEditors.clear();
}

/**
 * 单题作答区:一次只显示一题。
 * 左侧「题目信息」由 #exam-q-info 渲染;右侧答题区只放这一题的作答控件。
 * 所有题的 fieldset 仍一次性渲染进表单(收集答案、心跳备份、续答恢复口径不变),
 * 但同一时刻只有当前题可见。
 */
function renderQuestions(exam: ExamRow, paperOverride?: ExamQuestion[], savedAnswers?: Record<string, string[]>): void {
  const form = el<HTMLFormElement>('exam-form');
  destroyCodeEditors();
  codeState.clear();
  codeGradeCache.clear();
  // ABC 卷:优先用 exam_start 按 uid 下发的那套卷;老考试无下发则用 exams.paper。
  const paper = paperOverride && paperOverride.length > 0 ? paperOverride : (exam.paper ?? []);
  const uid = session?.user?.id ?? '';
  const baseSeed = hashSeed(`order:${exam.id}:${uid}`);
  // 题目/选项乱序:稳定种子,同一考生重进顺序一致;只改显示顺序,判分按 q.id 与选项原文。
  displayPaper = exam.shuffle_questions ? shuffled(paper, baseSeed) : [...paper];
  optionOrder = new Map();
  if (exam.shuffle_options) {
    for (const q of paper) {
      const optSeed = hashSeed(`opt:${exam.id}:${uid}:${q.id}`);
      if (q.type === 'choice' || q.type === 'multi') {
        optionOrder.set(q.id, shuffled((q.options ?? []).map((_, i) => i), optSeed));
      } else if (q.type === 'truefalse') {
        optionOrder.set(q.id, shuffled([0, 1], optSeed));
      }
    }
  }
  form.innerHTML = displayPaper
    .map((q, index) => {
      const label = TYPE_LABEL[q.type] ?? '题目';
      return `<fieldset class="exam-question" data-qindex="${index}" data-qtype="${escape(q.type)}"${index === 0 ? '' : ' hidden'}>
        <legend class="sr-only">第 ${index + 1} 题 · ${label} · ${q.points} 分</legend>
        ${renderOptions(q, index)}
      </fieldset>`;
    })
    .join('');

  // 编程题挂载 CodeMirror 编辑器
  form.querySelectorAll<HTMLElement>('[data-code-host]').forEach((host) => {
    const qid = host.dataset.codeHost as string;
    const q = displayPaper.find((item) => item.id === qid);
    const index = displayPaper.findIndex((item) => item.id === qid);
    const editor = createExamCodeEditor({
      parent: host,
      value: q?.starter ?? '',
      label: `第 ${index + 1} 题 Python 代码编辑器`,
      onChange: () => { updateNavState(); scheduleDraftSave(); },
      onRun: () => void runCodeQuestion(qid),
    });
    codeEditors.set(qid, editor);
  });

  // 绑定编程题"运行并判分"事件
  form.querySelectorAll<HTMLButtonElement>('[data-code-run]').forEach((button) => {
    button.addEventListener('click', () => void runCodeQuestion(button.dataset.codeRun as string));
  });

  // 题号导航 + 单题切换 + 已做标识
  buildQuestionNav();
  // 用属性赋值而非 addEventListener,重开考试重建表单时不会叠加监听。
  form.oninput = () => { updateNavState(); scheduleDraftSave(); };
  form.onchange = () => { updateNavState(); scheduleDraftSave(); };
  currentQuestion = 0;
  showQuestion(0);

  // 续答:刷新/关闭页面重进时,用服务端心跳备份的答案回填表单
  if (savedAnswers && Object.keys(savedAnswers).length > 0) {
    restoreAnswers(savedAnswers);
  }
  // 回填后立刻落一份本地草稿,保证"刚进来又刷新"也不会丢
  saveDraft();
  updateNavState();
}

/** 左侧「题目信息」:当前题的题号 / 题型 / 分值 / 题干 */
function renderQuestionInfo(): void {
  const box = document.getElementById('exam-q-info');
  if (!box) return;
  const q = displayPaper[currentQuestion];
  if (!q) {
    box.innerHTML = '<p class="report-hint">本卷暂无题目</p>';
    return;
  }
  const label = TYPE_LABEL[q.type] ?? '题目';
  box.innerHTML = `<div class="exam-q-meta">
      <span class="exam-q-no">第 ${currentQuestion + 1} 题</span>
      <span class="exam-q-type">${label}</span>
      <span class="exam-q-points">${q.points} 分</span>
    </div>
    <div class="exam-prompt">${safeQuestionHtml(q.prompt)}</div>`;
  box.parentElement?.scrollTo({ top: 0 });
}

/** 渲染左侧题号导航按钮(已做/未做/当前题的状态由 updateNavState / showQuestion 维护) */
function buildQuestionNav(): void {
  const nav = document.getElementById('exam-nav');
  if (!nav) return;
  nav.innerHTML = displayPaper
    .map((_, i) => `<button type="button" class="exam-nav-btn" data-nav-index="${i}" aria-label="第 ${i + 1} 题">${i + 1}</button>`)
    .join('');
  nav.onclick = (event) => {
    const target = event.target as HTMLElement | null;
    const button = target?.closest<HTMLButtonElement>('[data-nav-index]');
    if (!button) return;
    showQuestion(Number(button.dataset.navIndex), true);
  };
}

/** 单题是否已作答(用于题号导航的已做标识与交卷前提醒) */
function isAnswered(q: ExamQuestion, form: HTMLFormElement): boolean {
  if (q.type === 'fill' || q.type === 'short') {
    const input = form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${escape(q.id)}"]`);
    return Boolean(input && input.value.trim());
  }
  if (q.type === 'code') {
    const state = codeState.get(q.id);
    if (state && (state.pass > 0 || state.grading)) return true;
    const value = getCodeValue(form, q.id).trim();
    return value.length > 0 && value !== (q.starter ?? '').trim();
  }
  return Boolean(form.querySelector(`input[name="${escape(q.id)}"]:checked`));
}

function countAnswered(): number {
  const form = document.getElementById('exam-form') as HTMLFormElement | null;
  if (!form) return 0;
  let n = 0;
  for (const q of displayPaper) if (isAnswered(q, form)) n += 1;
  return n;
}

/** 刷新题号导航的「已做」高亮、已答计数与分页信息 */
function updateNavState(): void {
  const form = document.getElementById('exam-form') as HTMLFormElement | null;
  if (!form) return;
  let answered = 0;
  document.querySelectorAll<HTMLButtonElement>('#exam-nav [data-nav-index]').forEach((button, i) => {
    const q = displayPaper[i];
    const ok = q ? isAnswered(q, form) : false;
    if (ok) answered += 1;
    button.classList.toggle('is-answered', ok);
    button.setAttribute('aria-label', `第 ${i + 1} 题,${ok ? '已作答' : '未作答'}`);
    button.title = ok ? '已作答' : '未作答';
  });
  const progress = document.getElementById('exam-progress');
  if (progress) progress.textContent = `已答 ${answered} / ${displayPaper.length}`;
  updatePagerInfo(answered);
}

function updatePagerInfo(answered = countAnswered()): void {
  const node = document.getElementById('exam-pager-info');
  if (!node) return;
  const total = displayPaper.length;
  if (total === 0) {
    node.textContent = '本卷暂无题目';
    return;
  }
  const last = currentQuestion === total - 1 ? ' · 已是最后一题' : '';
  node.textContent = `第 ${currentQuestion + 1} / ${total} 题 · 已答 ${answered} / ${total}${last}`;
}

/** 切换当前显示的题目:只显示这一题,并同步题号导航与上一题/下一题按钮状态 */
function showQuestion(index: number, scroll = false): void {
  if (displayPaper.length === 0) {
    updatePagerInfo(0);
    return;
  }
  const next = Math.max(0, Math.min(displayPaper.length - 1, index));
  const wasCurrent = next === currentQuestion;
  currentQuestion = next;
  const form = document.getElementById('exam-form') as HTMLFormElement | null;
  form?.querySelectorAll<HTMLFieldSetElement>('.exam-question').forEach((fieldset, i) => {
    fieldset.hidden = i !== next;
    if (i === next && !wasCurrent) fieldset.scrollTop = 0;
  });
  renderQuestionInfo();
  const visibleQ = displayPaper[next];
  if (visibleQ?.type === 'code') codeEditors.get(visibleQ.id)?.refresh();
  const prev = document.getElementById('exam-prev') as HTMLButtonElement | null;
  const nextBtn = document.getElementById('exam-next') as HTMLButtonElement | null;
  if (prev) prev.disabled = next === 0;
  if (nextBtn) nextBtn.disabled = next === displayPaper.length - 1;
  document.querySelectorAll<HTMLButtonElement>('#exam-nav [data-nav-index]').forEach((button) => {
    const on = Number(button.dataset.navIndex) === next;
    button.classList.toggle('is-current', on);
    if (on) {
      button.setAttribute('aria-current', 'step');
      // 横向题号条:把当前题号滚进可视范围
      const nav = button.parentElement;
      if (nav) {
        const left = button.offsetLeft - nav.clientWidth / 2 + button.offsetWidth / 2;
        nav.scrollTo({ left: Math.max(0, left), behavior: 'smooth' });
      }
    } else button.removeAttribute('aria-current');
  });
  updatePagerInfo();
}

/** 把服务端备份的作答回填到当前表单(仅学生自己的答案,不涉及正确答案) */
function restoreAnswers(saved: Record<string, string[]>): void {
  const form = el<HTMLFormElement>('exam-form');
  for (const q of displayPaper) {
    const values = saved[q.id];
    if (!values || values.length === 0) continue;
    if (q.type === 'code') {
      const hidden = form.querySelector<HTMLInputElement>(`input[name="${escape(q.id)}"][data-code-pass]`);
      const codePart = values.find((v) => v.startsWith('code:'));
      const passPart = values.find((v) => /^(PASS|PASS:)/.test(v));
      if (codePart) setCodeValue(form, q.id, codePart.slice(5));
      if (hidden && passPart) {
        hidden.value = passPart;
        const status = form.querySelector<HTMLElement>(`[data-code-status="${escape(q.id)}"]`);
        if (status) { status.textContent = '已恢复上次判分结果'; status.dataset.kind = 'info'; }
        // 恢复 codeState,避免续答后判分状态丢失
        const m = passPart.match(/(\d+)\/(\d+)/);
        codeState.set(q.id, { code: getCodeValue(form, q.id), pass: m ? Number(m[1]) : 1, total: m ? Number(m[2]) : 1, grading: false });
      }
    } else if (q.type === 'fill' || q.type === 'short') {
      const input = form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${escape(q.id)}"]`);
      if (input) input.value = values[0] ?? '';
    } else {
      for (const v of values) {
        const input = form.querySelector<HTMLInputElement>(`input[name="${escape(q.id)}"][value="${CSS.escape(v)}"]`);
        if (input) input.checked = true;
      }
    }
  }
}

/** 单次运行判分的标记行(由合并脚本输出,客户端解析) */
const CHECK_RESULT_MARK = '__CHECK_RESULT__';
const CHECK_FAIL_MARK = '__CHECK_FAIL__';

/**
 * 把学生代码 + 全部评分点拼成**一份** Python 脚本:学生代码只执行一次,
 * 每个评分点在独立的 globals 副本里 exec,失败被捕获并打印标记,不会中断后续评分点。
 * 避免原本逐个评分点重复启动 Pyodide(2~3 次串行执行 = 学生代码被反复跑)。
 */
function buildCheckHarness(code: string, checks: string[]): string {
  const checksLiteral = JSON.stringify(checks);
  return `${code}

# ==== 判分脚手架(自动生成) ====
__exam_cks__ = ${checksLiteral}
__exam_g0__ = dict(globals())
__exam_passed__ = 0
for __exam_i__, __exam_src__ in enumerate(__exam_cks__):
    try:
        __exam_g__ = dict(__exam_g0__)
        exec(compile(__exam_src__, '<check%d>' % (__exam_i__ + 1), 'exec'), __exam_g__)
        __exam_passed__ += 1
    except BaseException as __exam_e__:
        print('${CHECK_FAIL_MARK}' + ('评分点%d: %s: %s' % (__exam_i__ + 1, type(__exam_e__).__name__, __exam_e__)))
print('${CHECK_RESULT_MARK}%d/%d' % (__exam_passed__, len(__exam_cks__)))
`;
}

/**
 * 运行某道编程题:一次运行内逐评分点判分,统计通过数。
 * 新卷(codeChecks>1)提交 PASS:k/n 由服务端按比例给分;老卷仍是 PASS/空。
 */
async function runCodeQuestion(qid: string): Promise<void> {
  const form = el<HTMLFormElement>('exam-form');
  if (!codeEditors.has(qid) && !form.querySelector(`textarea[name="${escape(qid)}"]`)) return;
  const status = form.querySelector<HTMLElement>(`[data-code-status="${escape(qid)}"]`);
  const btn = form.querySelector<HTMLButtonElement>(`[data-code-run="${escape(qid)}"]`);
  const hidden = form.querySelector<HTMLInputElement>(`input[name="${escape(qid)}"][data-code-pass]`);
  // ABC 卷:按考生实际拿到的那套卷取题,不能用主卷 exams.paper
  const question = displayPaper.find((q) => q.id === qid);

  const code = getCodeValue(form, qid);
  const ratioMode = Boolean(question?.codeChecks && question.codeChecks.length > 1);
  const checks: string[] = ratioMode
    ? question!.codeChecks!
    : question?.check?.trim() ? [question.check] : [];
  const total = checks.length || 1;
  // 同一份代码重复点「运行并判分」:直接复用上次结果,不再启动解释器
  const cached = codeGradeCache.get(qid);
  if (cached && cached.code === code && cached.total === total) {
    if (hidden) hidden.value = ratioMode
      ? codeRatioValue(cached.passed, total)
      : (checks.length > 0 && cached.passed === total ? CODE_PASS : '');
    codeState.set(qid, { code, pass: cached.passed, total, grading: false });
    if (status) { status.textContent = `${cached.message} · 代码未改动,复用上次判分`; status.dataset.kind = cached.kind; }
    updateNavState();
    return;
  }
  codeState.set(qid, { code, pass: 0, total, grading: true });
  updateNavState();
  if (status) { status.textContent = checks.length > 1 ? `判分中… 0/${total}` : '判分中…'; status.dataset.kind = 'info'; }
  if (btn) btn.disabled = true;

  let passed = 0;
  let lastError = '';
  try {
    if (checks.length > 0) {
      // 一次运行跑完全部评分点(原本是 for 循环串行 N 次,每次都重跑学生代码)
      const script = buildCheckHarness(code, checks);
      let out = '';
      const result = await runPython(script, {
        timeout: 20000 + (checks.length - 1) * 10000,
        onOutput: (c) => { if (c.text) out += c.text; },
      });
      const lines = out.split(/\r?\n/);
      const resultLine = lines.find((l) => l.startsWith(CHECK_RESULT_MARK));
      const failLines = lines.filter((l) => l.startsWith(CHECK_FAIL_MARK));
      if (resultLine) {
        const m = /^(\d+)\/(\d+)/.exec(resultLine.slice(CHECK_RESULT_MARK.length).trim());
        if (m) passed = Number(m[1]);
      }
      if (failLines.length > 0) {
        lastError = failLines[0].slice(CHECK_FAIL_MARK.length).trim().slice(0, 120);
      } else if (!resultLine) {
        // 学生代码在判分脚手架之前就抛错(语法错误/模块级异常),没有结果标记
        const plain = lines
          .filter((l) => !l.startsWith(CHECK_RESULT_MARK) && !l.startsWith(CHECK_FAIL_MARK))
          .join('\n')
          .trim();
        lastError = (plain || result.error || '').slice(-120);
      }
    }
  } catch (error) {
    lastError = `判分异常:${error instanceof Error ? error.message : String(error)}`;
  }

  if (hidden) hidden.value = ratioMode
    ? codeRatioValue(passed, total)
    : (checks.length > 0 && passed === total ? CODE_PASS : '');
  codeState.set(qid, { code, pass: passed, total, grading: false });
  const allPass = checks.length > 0 && passed === total;
  const message = ratioMode
    ? `${passed}/${total} 个评分点通过${allPass ? ' · 全部通过' : lastError ? ` · ${lastError}` : ''}`
    : allPass ? '已通过判分' : (lastError || '未通过,请检查代码');
  const kind: 'ok' | 'bad' = allPass ? 'ok' : 'bad';
  codeGradeCache.set(qid, { code, passed, total, message, kind });
  if (status) { status.textContent = message; status.dataset.kind = kind; }
  if (btn) btn.disabled = false;
  updateNavState();
}

function updateTimer(): void {
  const left = Math.max(0, endsAt - serverNow());
  const mm = Math.floor(left / 60000);
  const ss = Math.floor((left % 60000) / 1000);
  el('exam-timer').textContent = `剩余 ${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  if (left <= 0 && timer !== null) {
    window.clearInterval(timer);
    timer = null;
    msg('时间到,正在自动交卷…');
    void submitExam(true);
  }
}

async function startExam(exam: ExamRow): Promise<void> {
  msg('正在进入考试…');
  const { data, error } = await cloud.database.rpc('exam_start', { p_exam_id: exam.id });
  if (error) {
    msg(`无法开考:${errorMessage(error)}`, 'error');
    return;
  }
  const state = (Array.isArray(data) ? data[0] : data) as SessionState | null;
  if (!state || state.status !== 'in_progress') {
    msg(state?.message ?? '无法开考,请刷新后重试。', 'error');
    return;
  }

  // 用服务端制度字段刷新本地场次信息(及格线/类型/卷别/公布时机以服务端为准)
  active = {
    ...exam,
    pass_pct: state.passPct ?? exam.pass_pct,
    exam_kind: state.examKind ?? exam.exam_kind,
    reveal_mode: state.revealMode ?? exam.reveal_mode,
    paper_mode: state.paperMode ?? exam.paper_mode,
    max_attempts: state.maxAttempts ?? exam.max_attempts,
  };
  focusLoss = state.focusLoss ?? 0;
  tabSwitchCount = state.tabSwitches ?? focusLoss;
  maxFocusLoss = state.maxFocusLoss ?? 0;
  // 用服务器时间校准,避免本地改时间延长考试。
  serverOffsetMs = state.serverNow ? new Date(state.serverNow).getTime() - Date.now() : 0;
  endsAt = state.endsAt ? new Date(state.endsAt).getTime() : Date.now() + Math.max(1, exam.duration_min) * 60000;
  lastBroadcastAt = state.broadcastAt ?? null;
  if (state.broadcastMsg) showBroadcast(state.broadcastMsg);

  // 本次会话标识 + 本地草稿:服务端心跳 60s 一次,刷新/崩溃时用草稿补上最后一次心跳之后的作答。
  sessionStartedAt = state.startedAt ?? '';
  const serverAnswers = state.answers ?? {};
  const draftAnswers = loadDraft(exam.id, sessionStartedAt);
  const restoredAnswers = draftAnswers ? mergeDraft(serverAnswers, draftAnswers) : serverAnswers;

  el('exam-list-view').hidden = true;
  el('exam-result').hidden = true;
  el('exam-runner').hidden = false;
  el('exam-run-title').textContent = exam.title;
  // 顶部信息栏:考试名称 / 题量满分 / 姓名 / 学号 / 倒计时
  const paperList = state.paper && state.paper.length > 0 ? state.paper : (exam.paper ?? []);
  const fullScore = paperList.reduce((sum, q) => sum + (Number(q.points) || 0), 0);
  const variantNote = (state.variantCount ?? 1) > 1 ? ` · ${state.variant} 卷(共 ${state.variantCount} 套)` : '';
  el('exam-run-meta').textContent = `共 ${paperList.length} 题 · 满分 ${fullScore} 分${variantNote}`;
  el('exam-run-name').textContent = studentName || '未填写';
  el('exam-run-no').textContent = studentNo || '未填写';
  // ABC 卷:用服务端按 uid 下发的那套卷渲染(老卷回退 exams.paper);answers 用于续答回填
  renderQuestions(active, state.paper, restoredAnswers);
  setExamFocus(true);

  updateTimer();
  timer = window.setInterval(updateTimer, 1000);
  startHeartbeat();
  enterExamGuards();
  const hasRestored = Object.values(restoredAnswers).some(
    (vals) => (vals ?? []).some((v) => typeof v === 'string' && v && !/^code:\s*$/.test(v)),
  );
  const resumed = hasRestored ? (draftAnswers ? '已恢复上次作答(含本机未同步草稿)。' : '已恢复上次作答。') : '';
  // 状态提示只保留必要信息(恢复作答 / 错误),不再整段说明占用答题空间。
  msg(resumed);
  window.scrollTo({ top: 0 });
}

/** 服务器权威时间(ms) */
function serverNow(): number {
  return Date.now() + serverOffsetMs;
}

/** 心跳间隔:60s(原 15s)。服务端在线判定阈值已放宽到 150s,允许两轮丢失。 */
const HEARTBEAT_MS = 60000;

/** 心跳:每 60 秒上报作答原文、进度与切屏次数,并接收教师指令。
 *  降级为 60s 是为了控制数据库资源点消耗;服务端在线判定阈值相应放宽到 150s。 */
function startHeartbeat(): void {
  stopHeartbeat();
  lastHeartbeatAnswers = null;
  heartbeatTimer = window.setInterval(() => void beat(), HEARTBEAT_MS);
}

/** 暂停心跳但不丢答案快照。 */
function pauseHeartbeat(): void {
  if (heartbeatTimer !== null) { window.clearInterval(heartbeatTimer); heartbeatTimer = null; }
}

/** 从暂停恢复:重新起定时器并立刻补一次心跳(上报切屏、恢复在线)。 */
function resumeHeartbeat(): void {
  if (!active || !session || heartbeatTimer !== null) return;
  heartbeatTimer = window.setInterval(() => void beat(), HEARTBEAT_MS);
  void beat();
}

function stopHeartbeat(): void {
  if (heartbeatTimer !== null) { window.clearInterval(heartbeatTimer); heartbeatTimer = null; }
  lastHeartbeatAnswers = null;
}

async function beat(): Promise<void> {
  if (!active || !session) return;
  const answers = collectAnswers(active);
  const serialized = JSON.stringify(answers);
  const changed = serialized !== lastHeartbeatAnswers;
  const { data, error } = await cloud.database.rpc('exam_heartbeat', {
    p_exam_id: active.id,
    // 答案没变时传 null:服务端保留已有 answers,不重写大体积 JSONB
    p_answers: changed ? answers : null,
    p_answer_count: Object.values(answers).filter((v) => v.length > 0).length,
    p_focus_loss: focusLoss,
    p_tab_switches: tabSwitchCount,
  });
  if (error) return; // 心跳失败不影响作答,下次重试
  if (changed) lastHeartbeatAnswers = serialized;
  const state = (Array.isArray(data) ? data[0] : data) as SessionState | null;
  if (!state) return;
  if (state.serverNow) {
    serverOffsetMs = new Date(state.serverNow).getTime() - Date.now();
  }
  if (state.status !== 'in_progress') {
    handleServerEnd(state);
    return;
  }
  if (state.endsAt) endsAt = new Date(state.endsAt).getTime();
  if (typeof state.maxFocusLoss === 'number') maxFocusLoss = state.maxFocusLoss;
  if (typeof state.focusLoss === 'number') {
    focusLoss = Math.max(focusLoss, state.focusLoss);
    // 接近阈值时明确警示(还剩 1 次),让学生知道后果
    if (maxFocusLoss > 0 && focusLoss === maxFocusLoss - 1) {
      msg(`警告:已切屏 ${focusLoss} 次,再切屏 ${maxFocusLoss - focusLoss} 次系统将自动交卷!`, 'error');
    }
  }
  if (typeof state.tabSwitches === 'number') tabSwitchCount = Math.max(tabSwitchCount, state.tabSwitches);
  if (state.broadcastAt && state.broadcastAt !== lastBroadcastAt) {
    lastBroadcastAt = state.broadcastAt;
    if (state.broadcastMsg) showBroadcast(state.broadcastMsg);
  }
}

/** 收集当前答题框的答案(与提交同口径,但不包含判分动作)。按该生实际卷面题号收集。 */
function collectAnswers(_exam: ExamRow): Record<string, string[]> {
  const form = el<HTMLFormElement>('exam-form');
  const out: Record<string, string[]> = {};
  for (const q of displayPaper) {
    if (q.type === 'code') {
      const hidden = form.querySelector<HTMLInputElement>(`input[name="${escape(q.id)}"][data-code-pass]`);
      const pass = hidden?.value ?? '';
      const code = getCodeValue(form, q.id);
      out[q.id] = pass ? [pass, `code:${code}`] : ['', `code:${code}`];
    } else {
      out[q.id] = answerValuesFor(q.type, q.id, form);
    }
  }
  return out;
}

// ── 本地作答草稿 ────────────────────────────────────────────────────────────
/**
 * 服务端心跳 60s 一次,刷新/崩溃/手机杀进程会丢掉"最后一次心跳之后"的作答(最多 60s)。
 * 这里在每次作答变化时把当前作答快照存到 localStorage,重进考试时与服务端备份合并:
 *   · 只存学生自己的作答,不含正确答案或解析;
 *   · 按 examId+uid 存,并记录服务端 startedAt —— 教师重置次数/重新开考后 startedAt 变化,旧草稿自动丢弃;
 *   · 交卷成功或服务端已结束(强交/重置)时清除。
 */
const DRAFT_PREFIX = 'cc-exam-draft-v1:';
/** 本次作答会话的 startedAt(来自 exam_start),草稿用它判断是否仍是同一场作答 */
let sessionStartedAt = '';
let draftTimer: number | null = null;

function draftKey(examId: number): string {
  return `${DRAFT_PREFIX}${examId}:${session?.user?.id ?? ''}`;
}

function saveDraft(): void {
  if (!active || !session || !displayPaper.length) return;
  try {
    window.localStorage.setItem(
      draftKey(active.id),
      JSON.stringify({ startedAt: sessionStartedAt, savedAt: Date.now(), answers: collectAnswers(active) }),
    );
  } catch { /* 隐私模式/配额满:忽略,不影响作答 */ }
}

/** 作答变化后延迟写入,避免每敲一个字符就写一次 localStorage */
function scheduleDraftSave(): void {
  if (!active) return;
  if (draftTimer !== null) window.clearTimeout(draftTimer);
  draftTimer = window.setTimeout(() => { draftTimer = null; saveDraft(); }, 600);
}

function clearDraft(examId: number): void {
  if (draftTimer !== null) { window.clearTimeout(draftTimer); draftTimer = null; }
  try { window.localStorage.removeItem(draftKey(examId)); } catch { /* ignore */ }
}

/** 读取并校验草稿:必须是同一场作答(startedAt 一致)且未过期 */
function loadDraft(examId: number, startedAt: string): Record<string, string[]> | null {
  try {
    const raw = window.localStorage.getItem(draftKey(examId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { startedAt?: string; savedAt?: number; answers?: Record<string, string[]> };
    if (!parsed.answers) return null;
    if (startedAt && parsed.startedAt && parsed.startedAt !== startedAt) {
      clearDraft(examId); // 旧作答(已被重置/重新开考)的草稿,丢弃
      return null;
    }
    if (parsed.savedAt && Date.now() - parsed.savedAt > 12 * 3600 * 1000) {
      clearDraft(examId);
      return null;
    }
    return parsed.answers;
  } catch { return null; }
}

/** 草稿优先:草稿里有内容的题用草稿,其余保留服务端备份(跨设备续答不丢) */
function mergeDraft(server: Record<string, string[]> | undefined, draft: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = { ...(server ?? {}) };
  for (const [qid, values] of Object.entries(draft)) {
    if (!Array.isArray(values)) continue;
    const hasContent = values.some((v) => typeof v === 'string' && v && !/^code:\s*$/.test(v));
    if (hasContent) out[qid] = values;
  }
  return out;
}

// ── 防作弊守卫(浏览器端只能提高成本,无法绝对阻止) ─────────────────────────
let guardsOn = false;
const blockCtx = (e: Event) => e.preventDefault();
/** 代码编辑器内允许拖选文本(便于修改自己的代码);复制/剪切仍被全局拦截。 */
const blockSelect = (e: Event): void => {
  const target = e.target as HTMLElement | null;
  if (target && typeof target.closest === 'function' && target.closest('.exam-code-editor-host')) return;
  e.preventDefault();
};
const onBlur = () => { if (active && guardsOn) focusLoss += 1; };
const onVisibility = () => {
  if (!active) return;
  if (document.hidden) {
    if (guardsOn) { focusLoss += 1; tabSwitchCount += 1; }
    // 切到后台/即将离开:先把当前作答落到本机草稿(心跳已暂停,草稿负责兜底)
    saveDraft();
    // 页面切到后台:暂停心跳。挂着标签页不操作时不再定时打数据库。
    pauseHeartbeat();
  } else {
    // 回到前台:恢复心跳并立刻补一次,把刚才的切屏次数上报,并让监考重新判定在线。
    resumeHeartbeat();
  }
};
const onFullscreenChange = () => {
  // 学生主动退出全屏视为一次切屏(不强制作弊判定,只记录)
  if (guardsOn && !document.fullscreenElement && active) focusLoss += 1;
};

function enterExamGuards(): void {
  if (guardsOn) return;
  guardsOn = true;
  document.addEventListener('contextmenu', blockCtx);
  document.addEventListener('copy', blockCtx);
  document.addEventListener('cut', blockCtx);
  document.addEventListener('paste', blockCtx);
  document.addEventListener('selectstart', blockSelect);
  document.addEventListener('dragstart', blockCtx);
  window.addEventListener('blur', onBlur);
  document.addEventListener('visibilitychange', onVisibility);
  document.addEventListener('fullscreenchange', onFullscreenChange);
  // 尝试锁定全屏;被浏览器/用户拒绝也不阻断考试。
  const root = document.documentElement;
  if (root.requestFullscreen && !document.fullscreenElement) {
    void root.requestFullscreen().catch(() => { /* 用户或策略拒绝 */ });
  }
}

function exitExamGuards(): void {
  if (!guardsOn) return;
  guardsOn = false;
  document.removeEventListener('contextmenu', blockCtx);
  document.removeEventListener('copy', blockCtx);
  document.removeEventListener('cut', blockCtx);
  document.removeEventListener('paste', blockCtx);
  document.removeEventListener('selectstart', blockSelect);
  document.removeEventListener('dragstart', blockCtx);
  window.removeEventListener('blur', onBlur);
  document.removeEventListener('visibilitychange', onVisibility);
  document.removeEventListener('fullscreenchange', onFullscreenChange);
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => { /* ignore */ });
}

function showBroadcast(text: string): void {
  window.alert(`教师通知:${text}`);
}

function handleServerEnd(state: SessionState): void {
  stopHeartbeat();
  if (timer !== null) { window.clearInterval(timer); timer = null; }
  exitExamGuards();
  // 服务端已结束本次作答(强交/交卷/重置):本地草稿不再有效
  if (active) clearDraft(active.id);
  const message = state.message ?? '本场考试已结束';
  if (state.status === 'reset') {
    // 教师允许重做:回列表,学生可重新开考
    window.alert(`${message}`);
    showList();
    void refresh();
  } else {
    // 被强交/结束:交卷结果由服务端落库,提示回列表查看
    window.alert(`${message}。成绩已记录,返回列表可查看逐题回看。`);
    showList();
    void refresh();
  }
}

async function submitExam(auto = false): Promise<void> {
  if (!active || !session) return;
  if (!profileBound) {
    msg('尚未绑定班级 / 学号 / 姓名,成绩无法归属。请先到「我的档案」保存,再刷新本页。', 'error');
    return;
  }
  if (!auto) {
    const revealNote = revealLabel(active);
    const form = document.getElementById('exam-form') as HTMLFormElement | null;
    const unanswered = form ? displayPaper.filter((q) => !isAnswered(q, form)).length : 0;
    const missingNote = unanswered > 0 ? `\n还有 ${unanswered} 题未作答!` : '\n全部题目已作答。';
    if (!window.confirm(`确定要交卷吗?${missingNote}\n交卷后不能修改答案。\n本场解析:${revealNote}。`)) return;
  }
  const button = el<HTMLButtonElement>('exam-submit');
  button.disabled = true;

  const answers = collectAnswers(active);
  const elapsed = Math.round((serverNow() - (endsAt - Math.max(1, active.duration_min) * 60000)) / 1000);
  const { data, error } = await cloud.database.rpc('submit_exam', {
    p_exam_id: active.id,
    p_answers: answers,
    p_duration_sec: Math.max(0, elapsed),
    p_focus_loss: focusLoss,
  });

  button.disabled = false;
  if (error) {
    msg(`交卷失败:${errorMessage(error)}`, 'error');
    return;
  }

  if (timer !== null) window.clearInterval(timer);
  timer = null;
  stopHeartbeat();
  exitExamGuards();
  destroyCodeEditors();
  setExamFocus(false);
  clearDraft(active.id); // 已交卷:本地草稿清理
  const result = (Array.isArray(data) ? data[0] : data) as { score?: number; totalScore?: number; pass?: boolean; passPct?: number } | null;
  el('exam-runner').hidden = true;
  el('exam-result').hidden = false;
  const passTag = result?.pass === true
    ? '<span class="exam-pass">已及格</span>'
    : result?.pass === false ? '<span class="exam-fail">未及格</span>' : '';
  el('exam-result').innerHTML = `<h2>交卷完成</h2><p>本场得分 <strong>${result?.score ?? '-'}</strong> / ${result?.totalScore ?? '-'} ${passTag}</p><p class="report-hint">切屏 ${focusLoss} 次。正在生成逐题回看…</p>`;
  // 交卷后立即拉取逐题明细;传本次作答原文供回放
  void showFeedback(active, answers);
}

async function refresh(): Promise<void> {
  if (!session) return;
  try {
  const uid = session.user.id;
  const [examResult, subResult, profileResult] = await Promise.all([
    // 列表走 exam_list RPC:只返回列表需要的字段 + 派生的题量/总分/套数,
    // 不再下发整份 paper(约 9KB/场)与 variants(约 27KB/场)——8 场考试可省约 290KB/次刷新。
    cloud.database.rpc('exam_list'),
    // 列表只需要成绩与交卷元信息,不拉 answers(答题原文体积最大)
    cloud.database.from('exam_submissions').select('exam_id, score, submitted_at, focus_loss_count, duration_sec').eq('owner_id', uid),
    cloud.database.from('student_profiles').select('class_id, student_no, real_name').eq('owner_id', uid).maybeSingle(),
  ]);

  const profile = (!profileResult.error && profileResult.data ? profileResult.data : null) as
    | { class_id?: string | null; student_no?: string | null; real_name?: string | null }
    | null;
  profileBound = Boolean(profile);
  studentClass = profile?.class_id?.trim() ?? '';
  studentName = profile?.real_name?.trim() ?? '';
  studentNo = profile?.student_no?.trim() ?? '';
  const warn = el('exam-profile-warn');
  warn.hidden = profileBound;
  if (!warn.hidden) {
    // 固定模板,不含任何用户数据;保留直达档案页的链接。
    warn.innerHTML = profileResult.error
      ? '档案状态读取失败,暂时不能开考。请检查网络后点「刷新列表」重试。'
      : '还没有绑定班级 / 学号 / 姓名,暂时不能开考。请先到 <a href="/account/">我的档案</a> 保存,再回本页刷新列表。';
  }
  if (examResult.error) {
    el('exam-list-msg').textContent = `读取考试列表失败:${errorMessage(examResult.error)}`;
    exams = [];
  } else {
    // RPC 返回 jsonb 数组:兼容 [数组] 与数组两种包裹形态
    const raw = examResult.data as unknown;
    const list = Array.isArray(raw)
      ? (raw.length === 1 && Array.isArray(raw[0]) ? raw[0] : raw)
      : raw && typeof raw === 'object' ? [raw] : [];
    exams = list as ExamRow[];
    el('exam-list-msg').textContent = subResult.error ? `读取交卷记录失败:${errorMessage(subResult.error)}` : '';
  }
  submissions = new Map(((subResult.data ?? []) as SubmissionRow[]).map((row) => [row.exam_id, row]));
  // 已交卷的场次不再需要本地草稿,顺手清掉残留
  for (const id of submissions.keys()) clearDraft(id);
  renderList(studentClass);
  } catch (error) {
    el('exam-list-msg').textContent = `加载失败:${errorMessage(error, '请检查网络后刷新')}`;
  }
}

let lastRefreshAt = 0;

/**
 * 教师发布新试卷时,学生页面可能还停在旧列表。切回标签页、窗口获得焦点、
 * 点「刷新列表」以及教师端派发的 exam-list-changed 都会重新拉取。
 * 答题过程中不刷新,避免重建列表打断作答;3 秒内的重复触发合并为一次。
 */
function refreshIfIdle(force = false): void {
  if (!session || active) return;
  const now = Date.now();
  if (!force && now - lastRefreshAt < 3000) return;
  lastRefreshAt = now;
  void refresh();
}

function render(next: CloudSessionData): void {
  session = next;
  el('exam-locked').hidden = Boolean(next);
  el('exam-student-body').hidden = !next;
  const teacherTab = document.querySelector<HTMLButtonElement>('[data-exam-tab="teacher"]');
  if (teacherTab) teacherTab.hidden = true;
  if (!next) {
    switchTab('student');
    return;
  }
  void isTeacher(next).then((teacher) => {
    if (teacher && teacherTab) teacherTab.hidden = false;
  });
  refreshIfIdle(true);
}

document.querySelectorAll<HTMLButtonElement>('[data-exam-tab]').forEach((button) => {
  button.addEventListener('click', () => {
    const name: 'student' | 'teacher' = button.dataset.examTab === 'teacher' ? 'teacher' : 'student';
    switchTab(name);
    if (name === 'student') refreshIfIdle(true);
  });
});
el<HTMLButtonElement>('exam-submit').addEventListener('click', () => void submitExam());
el<HTMLButtonElement>('exam-back').addEventListener('click', showList);
el<HTMLButtonElement>('exam-prev').addEventListener('click', () => showQuestion(currentQuestion - 1, true));
el<HTMLButtonElement>('exam-next').addEventListener('click', () => showQuestion(currentQuestion + 1, true));
el<HTMLButtonElement>('exam-refresh').addEventListener('click', () => {
  el('exam-list-msg').textContent = '正在刷新考试列表…';
  refreshIfIdle(true);
});

// 规则弹层：点遮罩或按 Esc 关闭；Tab 在弹层内循环，避免焦点跑回背后的长列表。
const rulesModal = el('exam-rules');
rulesModal.addEventListener('click', (event) => {
  if (event.target === rulesModal) closeRules();
});
document.addEventListener('keydown', (event) => {
  if (rulesModal.hidden) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeRules();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusables = Array.from(
    rulesModal.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((node) => node.offsetParent !== null);
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const current = document.activeElement;
  if (event.shiftKey && (current === first || current === rulesModal.firstElementChild)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && current === last) {
    event.preventDefault();
    first.focus();
  }
});

// 同一页面里教师发布 / 停止发布试卷后,学生端列表立刻同步。
window.addEventListener('exam-list-changed', () => refreshIfIdle(true));

document.addEventListener('visibilitychange', () => {
  // 切屏计数由考试守卫 onVisibility 统一处理(仅答题中累加),这里只负责列表刷新。
  if (!document.hidden && !active) refreshIfIdle();
});
window.addEventListener('focus', () => refreshIfIdle());

// 离开页面(刷新/关闭/跳转)时落草稿:心跳可能正好还没轮到,草稿负责兜底。
window.addEventListener('pagehide', () => { if (active) saveDraft(); });
window.addEventListener('beforeunload', () => { if (active) saveDraft(); });

// 在档案页保存 / 删除档案后回到本页时,立即重判能否开考。
onProfileChange(() => refreshIfIdle(true));

onAuthChange(render);
void currentSession().then(render);
