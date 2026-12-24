// 共享题目作答面板 —— 错题本「就地重练」与补救页「原题/变式练习」共用
//
// 判分口径与 Quiz.astro 一致:
//   fill -> normalizeAnswer 后任一可接受答案命中;
//   multi -> 集合相等,少选/多选都算错;
//   单选/判断 -> 选中值与答案首位比较。
// 答错时给出 optionDiagnosis(错在哪),答对后写入 concepts 留痕并消除对应错题。

import { store } from '../lib/store.ts';
import { answersMatch, multiAnswersMatch, optionDiagnosis } from '../lib/scoring.ts';
import type { ConceptQuestion } from '../data/questions.ts';
import { safeQuestionHtml } from '../lib/question-html.ts';

export interface QuestionPanelOptions {
  /** 面板顶部的操作提示;缺省按题型给一句话 */
  hint?: string;
  /** 答对后的成功文案 */
  successText?: string;
  /** 提交按钮文案 */
  submitText?: string;
  /** 答错后的回调:只更新统计,不要重建面板,否则诊断文字会被冲掉 */
  onWrong?: () => void;
}

/** 内联作答面板:调用方负责把它挂到 DOM 上,并在 onDone 里重渲染自己的列表 */
export function questionPanel(
  q: ConceptQuestion,
  onDone: () => void,
  options: QuestionPanelOptions = {},
): HTMLElement {
  const box = document.createElement('div');
  box.className = 'retry-box';

  const tip = document.createElement('p');
  tip.className = 'retry-tip';
  tip.textContent =
    options.hint ??
    (q.type === 'multi'
      ? '不看解析,把正确项全部选出来再提交:'
      : q.type === 'fill'
        ? '不看解析,先自己填一次:'
        : '不看解析,先自己再选一次:');
  box.appendChild(tip);

  const opts = document.createElement('div');
  opts.className = 'retry-opts';

  const feedback = document.createElement('p');
  feedback.className = 'retry-feedback';
  feedback.setAttribute('role', 'status');

  const lock = () => {
    opts.querySelectorAll('button, input').forEach((x) => {
      (x as HTMLButtonElement | HTMLInputElement).disabled = true;
    });
  };

  /** 统一收口:答对记一次 resolved,答错记一次失败并给诊断 */
  const submit = (given: string, correct: boolean, wrongEl?: HTMLElement) => {
    if (correct) {
      feedback.className = 'retry-feedback ok';
      feedback.textContent = options.successText ?? '✔ 对了。这道题已从错题本移除。';
      lock();
      // 先让学生看到正反馈,再落库触发重渲染
      window.setTimeout(() => {
        store.recordConceptOutcome(q.lessonId, [{ qid: q.id, correct: true, given }]);
        onDone();
      }, 750);
      return;
    }
    store.recordConceptOutcome(q.lessonId, [
      { qid: q.id, correct: false, given, misconception: q.misconception },
    ]);
    feedback.className = 'retry-feedback bad';
    feedback.textContent = `✘ ${optionDiagnosis(q, given) ?? '再看一眼题干里的关键词。'}`;
    wrongEl?.classList.add('wrong');
    options.onWrong?.();
  };

  // 填空:输入框 + 提交
  if (q.type === 'fill') {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'retry-input';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = '在此输入答案';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'retry-opt retry-submit';
    btn.textContent = options.submitText ?? '提交';
    btn.addEventListener('click', () => {
      const given = input.value.trim();
      if (!given) return;
      submit(given, answersMatch(given, q.accept ?? q.answer));
    });
    opts.appendChild(input);
    opts.appendChild(btn);
    box.appendChild(opts);
    box.appendChild(feedback);
    return box;
  }

  // 多选:复选按钮 + 提交,集合相等才算对
  if (q.type === 'multi') {
    const picked = new Set<string>();
    (q.options ?? []).forEach((opt, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'retry-opt';
      b.innerHTML = `<span class="retry-mark">${String.fromCharCode(65 + i)}</span><span>${safeQuestionHtml(opt)}</span>`;
      b.addEventListener('click', () => {
        const key = String(i);
        if (picked.has(key)) {
          picked.delete(key);
          b.classList.remove('picked');
        } else {
          picked.add(key);
          b.classList.add('picked');
        }
      });
      opts.appendChild(b);
    });
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'retry-opt retry-submit';
    btn.textContent = options.submitText ?? '提交作答';
    btn.addEventListener('click', () => {
      if (picked.size === 0) return;
      const given = [...picked].sort((a, b) => Number(a) - Number(b)).join(',');
      submit(given, multiAnswersMatch(given, q.answer));
    });
    opts.appendChild(btn);
    box.appendChild(opts);
    box.appendChild(feedback);
    return box;
  }

  // 单选/判断:点一次即判定
  const choices: [string, string][] =
    q.type === 'truefalse'
      ? [
          ['T', '正确'],
          ['F', '错误'],
        ]
      : (q.options ?? []).map((opt, i) => [String(i), opt]);

  choices.forEach(([value, html], i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'retry-opt';
    b.innerHTML = `<span class="retry-mark">${q.type === 'truefalse' ? (value === 'T' ? '✓' : '✕') : String.fromCharCode(65 + i)}</span><span>${safeQuestionHtml(html)}</span>`;
    b.addEventListener('click', () => {
      submit(value, value === q.answer[0], b);
    });
    opts.appendChild(b);
  });

  box.appendChild(opts);
  box.appendChild(feedback);
  return box;
}
