// 概念题判分与诊断反馈
//
// 职责划分:
//   组件(Quiz.astro)负责"呈现",本文件负责"判定 + 诊断 + 留痕"。
//   诊断文本来自每个选项的 data-fb —— 学生看到的是"你为什么错",而不是"答案是 B"。
//
// 留痕策略:
//   一次提交 = 一条 Attempt(ratio 用于掌握度滑动平均);
//   同时把答错的题写入错题本,答对的题标记为已消除。

import { answersMatch, buildAttempt, pct } from '../lib/scoring';
import { safeQuestionHtml } from '../lib/question-html';
import { store } from '../lib/store';
import type { QuestionAnswer } from '../lib/types';

interface QState {
  el: HTMLFieldSetElement;
  id: string;
  type: string;
  points: number;
  answers: string[];
  lessonId: string;
  misconception: string;
  explanation: string;
  anchor: string;
  skills: string[];
}

function readQuestions(root: HTMLElement): QState[] {
  return Array.from(root.querySelectorAll<HTMLFieldSetElement>('.quiz-q')).map((el) => {
    let answers: string[] = [];
    try {
      const parsed = JSON.parse(el.dataset.answers ?? '[]');
      if (Array.isArray(parsed)) answers = parsed.map(String);
    } catch {
      answers = [];
    }
    return {
      el,
      id: el.dataset.qid ?? '',
      type: el.dataset.type ?? 'choice',
      points: Number(el.dataset.points ?? 0),
      answers,
      lessonId: el.dataset.lesson ?? '',
      misconception: el.dataset.misconception ?? '',
      explanation: el.dataset.expl ?? '',
      anchor: el.dataset.anchor ?? '',
      skills: (el.dataset.skills ?? '').split(',').filter(Boolean),
    };
  });
}

function givenValue(q: QState): string {
  if (q.type === 'fill') {
    const input = q.el.querySelector<HTMLInputElement>('.quiz-fill input');
    return input?.value ?? '';
  }
  if (q.type === 'multi') {
    // 多选:多个值用逗号拼成一条,和单选的 "0" / "1" 保持同一种数据结构
    const checked = Array.from(q.el.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked'));
    return checked
      .map((i) => i.value)
      .sort((a, b) => Number(a) - Number(b))
      .join(',');
  }
  const checked = q.el.querySelector<HTMLInputElement>('input[type="radio"]:checked');
  return checked?.value ?? '';
}

/** 多选判分用集合相等:顺序无关,少选/多选都算错 */
function sameSet(given: string, accepted: string[]): boolean {
  const g = new Set(given.split(',').map((s) => s.trim()).filter(Boolean));
  const a = new Set(accepted.map((s) => String(s).trim()).filter(Boolean));
  if (g.size !== a.size) return false;
  for (const v of a) if (!g.has(v)) return false;
  return true;
}

function isCorrect(q: QState, given: string): boolean {
  if (!given) return false;
  if (q.type === 'choice') return q.answers[0] === given;
  if (q.type === 'multi') return sameSet(given, q.answers);
  return answersMatch(given, q.answers);
}

/** 取所选选项上的诊断文本(单选/判断/多选均有) */
function pickedFeedback(q: QState, given: string): string {
  if (q.type !== 'choice' && q.type !== 'multi') return '';
  const values = q.type === 'multi' ? given.split(',').filter(Boolean) : [given];
  return values
    .map((v) => q.el.querySelector<HTMLElement>(`.quiz-opt[data-opt="${v}"]`)?.dataset.fb?.trim() ?? '')
    .filter(Boolean)
    .join(' ');
}

/** 多选漏选了哪些正确项,用于"你可能漏掉"的提示 */
function missedOptions(q: QState, given: string): string {
  if (q.type !== 'multi') return '';
  const picked = new Set(given.split(',').filter(Boolean));
  return q.answers
    .filter((a) => !picked.has(a))
    .map((a) => {
      const label = q.el.querySelector<HTMLElement>(`.quiz-opt[data-opt="${a}"] .quiz-opt-text`);
      const letter = String.fromCharCode(65 + Number(a));
      return `${letter}. ${label?.textContent?.trim() ?? ''}`;
    })
    .join(';');
}

/** 从 DOM 里取正确选项的可见文本(选项内容只在服务端渲染的 HTML 里) */
function correctText(q: QState): string {
  if (q.type === 'choice') {
    const label = q.el.querySelector<HTMLElement>(`.quiz-opt[data-opt="${q.answers[0]}"] .quiz-opt-text`);
    return label?.textContent?.trim() || '—';
  }
  if (q.type === 'multi') {
    return q.answers
      .map((a) => {
        const label = q.el.querySelector<HTMLElement>(`.quiz-opt[data-opt="${a}"] .quiz-opt-text`);
        return `${String.fromCharCode(65 + Number(a))}. ${label?.textContent?.trim() ?? ''}`;
      })
      .join(';');
  }
  if (q.type === 'truefalse') {
    return q.answers[0] === 'T' ? '正确' : '错误';
  }
  return q.answers[0] ?? '—';
}

function renderFeedback(q: QState, given: string, correct: boolean) {
  const box = q.el.querySelector<HTMLElement>('[data-quiz-fb]');
  if (!box) return;
  box.hidden = false;
  box.className = `quiz-fb ${correct ? 'ok' : 'bad'}`;
  box.innerHTML = '';

  const head = document.createElement('div');
  head.className = 'quiz-fb-head';
  head.textContent = correct ? '✔ 正确' : '✘ 再想想';
  box.appendChild(head);

  if (!correct) {
    const picked = pickedFeedback(q, given);
    if (picked) {
      const diag = document.createElement('p');
      diag.className = 'quiz-fb-diag';
      diag.innerHTML = `<strong>诊断:</strong>${safeQuestionHtml(picked)}`;
      box.appendChild(diag);
    } else if (!given) {
      const skip = document.createElement('p');
      skip.className = 'quiz-fb-diag';
      skip.textContent = '还没有作答。先凭理解选一个,错了比空着更有价值。';
      box.appendChild(skip);
    }

    const missed = missedOptions(q, given);
    if (missed) {
      const note = document.createElement('p');
      note.className = 'quiz-fb-diag';
      note.innerHTML = `<strong>漏选:</strong>${safeQuestionHtml(missed)}`;
      box.appendChild(note);
    }

    const ans = document.createElement('p');
    ans.className = 'quiz-fb-answer';
    ans.textContent = `正确答案:${correctText(q)}`;
    box.appendChild(ans);
  }

  if (q.explanation) {
    const ex = document.createElement('p');
    ex.className = 'quiz-fb-expl';
    ex.innerHTML = `<strong>解析:</strong>${safeQuestionHtml(q.explanation)}`;
    box.appendChild(ex);
  }

  if (!correct && q.anchor) {
    const a = document.createElement('p');
    a.className = 'quiz-fb-anchor';
    a.textContent = `↩ 回看本课「${q.anchor}」`;
    box.appendChild(a);
  }
}

function updateProgress(root: HTMLElement, states: QState[], correctIds: Set<string>) {
  const badge = root.querySelector<HTMLElement>('[data-quiz-progress]');
  if (badge) {
    badge.textContent = `${correctIds.size} / ${states.length} 已答对`;
  }
}

function clearFeedback(q: QState) {
  const box = q.el.querySelector<HTMLElement>('[data-quiz-fb]');
  if (box) {
    box.hidden = true;
    box.innerHTML = '';
  }
  q.el.classList.remove('is-correct', 'is-wrong');
  q.el.querySelectorAll('.quiz-opt').forEach((l) => l.classList.remove('picked', 'is-answer'));
}

function initQuiz(root: HTMLElement) {
  const quizId = root.dataset.quizId ?? 'quiz';
  const states = readQuestions(root);
  const form = root.querySelector<HTMLFormElement>('[data-quiz-form]');
  const summary = root.querySelector<HTMLElement>('[data-quiz-summary]');
  const submitBtn = root.querySelector<HTMLButtonElement>('[data-quiz-submit]');
  const resetBtn = root.querySelector<HTMLButtonElement>('[data-quiz-reset]');
  /** 已答对的题(重做单题后仍保留,用于进度显示) */
  const correctIds = new Set<string>();

  updateProgress(root, states, correctIds);

  // 选中态:单选/多选变化时高亮
  root.addEventListener('change', (ev) => {
    const input = ev.target as HTMLInputElement;
    if (!input) return;
    const fieldset = input.closest('.quiz-q');
    if (input.type === 'radio') {
      fieldset?.querySelectorAll('.quiz-opt').forEach((l) => l.classList.remove('picked'));
      input.closest('.quiz-opt')?.classList.add('picked');
    } else if (input.type === 'checkbox') {
      input.closest('.quiz-opt')?.classList.toggle('picked', input.checked);
    }
  });

  form?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    let score = 0;
    const maxScore = states.reduce((s, q) => s + q.points, 0);
    const outcomes: { qid: string; correct: boolean; given: string; misconception?: string }[] = [];
    // 逐题作答明细(教师端「目标达成矩阵」的直接证据)。
    // 旧版只存卷面总分,教师无法回答「哪个目标没达成」;这里补齐,
    // 未作答的题不记入明细(空着不等于有错误认知,也不等于做对了)。
    const details: QuestionAnswer[] = [];

    for (const q of states) {
      const given = givenValue(q);
      const ok = isCorrect(q, given);
      if (ok) score += q.points;
      q.el.classList.toggle('is-correct', ok);
      q.el.classList.toggle('is-wrong', !ok);
      if (ok) correctIds.add(q.id);
      else correctIds.delete(q.id);

      // 标出正确选项,便于对照
      q.el.querySelectorAll<HTMLElement>('.quiz-opt').forEach((l) => {
        const val = l.dataset.opt ?? '';
        const isAns = q.type === 'choice' ? val === q.answers[0] : q.answers.includes(val);
        l.classList.toggle('is-answer', isAns);
      });

      renderFeedback(q, given, ok);
      // 未作答不算"错题":空着不等于有错误认知,不该污染错题本
      if (given) {
        outcomes.push({
          qid: q.id,
          correct: ok,
          given,
          misconception: ok ? undefined : q.misconception || undefined,
        });
        details.push({
          qid: q.id,
          given,
          correct: ok,
          points: ok ? q.points : 0,
          maxPoints: q.points,
        });
      }
    }

    updateProgress(root, states, correctIds);

    const ratio = maxScore > 0 ? score / maxScore : 0;
    const attempt = buildAttempt(score, maxScore, {
      answers: details,
      skills: [...new Set(states.flatMap((q) => q.skills))],
      lessonId: states.length > 0 && states.every((q) => q.lessonId === states[0].lessonId)
        ? states[0].lessonId
        : undefined,
    });
    store.recordAttempt('concept', quizId, attempt, attempt.skills ?? []);

    // 错题本按"题"留痕,课程归属取题目自身的 lessonId
    for (const q of states) {
      const o = outcomes.find((x) => x.qid === q.id);
      if (!o) continue;
      store.recordConceptOutcome(q.lessonId, [o]);
    }

    if (summary) {
      const level = ratio >= 0.9 ? '很稳' : ratio >= 0.65 ? '基本掌握' : '需要回看';
      summary.textContent = `本次 ${score} / ${maxScore} 分(${pct(score, maxScore)}%)· ${level}`;
      summary.hidden = false;
    }
    if (submitBtn) submitBtn.textContent = '再次提交';

    const firstWrong = root.querySelector<HTMLElement>('.quiz-q.is-wrong');
    if (firstWrong) firstWrong.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });

  resetBtn?.addEventListener('click', () => {
    for (const q of states) {
      clearFeedback(q);
      q.el.querySelectorAll<HTMLInputElement>('input').forEach((i) => {
        if (i.type === 'radio' || i.type === 'checkbox') i.checked = false;
        else i.value = '';
      });
    }
    correctIds.clear();
    updateProgress(root, states, correctIds);
    if (summary) {
      summary.textContent = '';
      summary.hidden = true;
    }
    if (submitBtn) submitBtn.textContent = '提交作答';
  });
}

for (const root of Array.from(document.querySelectorAll<HTMLElement>('[data-quiz]'))) {
  initQuiz(root);
}
