// 自适应补救清单客户端
//
// 只做一件事:把 buildRemediationPlans 的输出渲染成可执行三步。
// 排序、选题、难度自适应都在 src/lib/remediation.ts,这里有单测兜底;
// 本文件只负责呈现与把作答接回共享面板,不重新实现任何教学判定。

import { store } from '../lib/store.ts';
import {
  buildRemediationPlans,
  remediationSummary,
  type RemediationPlan,
  type RemediationSeverity,
} from '../lib/remediation.ts';
import { questionPanel } from './question-panel.ts';
import { BLOOM_LABEL } from '../lib/types.ts';

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );
}

function plain(s: string): string {
  return s.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

const SEVERITY_LABEL: Record<RemediationSeverity, string> = {
  high: '优先补',
  medium: '接着补',
  low: '顺带补',
};

function renderSummary() {
  const sum = remediationSummary(buildRemediationPlans(store.getData()));
  const box = el('remediation-summary');
  box.innerHTML =
    `<span class="objective-chip ${sum.high > 0 ? 'partial' : 'achieved'}">高优先 ${sum.high}</span>` +
    `<span class="objective-chip partial">待补救目标 ${sum.objectives}</span>` +
    `<span class="objective-chip not-started">未消除错题 ${sum.openMistakes}</span>` +
    `<span class="objective-chip total">可用变式 ${sum.variants}</span>`;
  return sum;
}

function planCard(plan: RemediationPlan, index: number): HTMLElement {
  const card = document.createElement('article');
  card.className = 'remediation-card';
  card.id = `plan-${plan.objectiveId}`;
  card.innerHTML =
    `<header class="remediation-head">` +
    `<span class="remediation-priority ${plan.severity}">${index + 1}. ${SEVERITY_LABEL[plan.severity]}</span>` +
    `<div class="remediation-head-text">` +
    `<h2>${esc(plan.statement)}</h2>` +
    `<p class="remediation-meta">${esc(plan.unitTitle)} · ${esc(plan.lessonTitle)} · ${BLOOM_LABEL[plan.bloom]} · ${esc(plan.reason)}</p>` +
    `</div></header>` +
    `<ol class="remediation-steps"></ol>`;

  const ol = card.querySelector<HTMLOListElement>('.remediation-steps')!;
  plan.steps.forEach((step) => {
    const li = document.createElement('li');
    li.className = `remediation-step kind-${step.kind}`;
    li.innerHTML =
      `<div class="remediation-step-head">` +
      `<span class="remediation-step-title">${esc(step.title)}</span>` +
      `</div><p class="remediation-step-detail">${esc(step.detail)}</p>` +
      `<div class="remediation-step-actions"></div><div class="remediation-step-panel"></div>`;

    const actions = li.querySelector<HTMLElement>('.remediation-step-actions')!;
    const holder = li.querySelector<HTMLElement>('.remediation-step-panel')!;
    if (step.href) {
      const link = document.createElement('a');
      link.className = 'btn sm';
      link.href = step.href;
      link.textContent = '打开课文 →';
      actions.appendChild(link);
    }
    if (step.question) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn sm primary';
      btn.textContent = step.kind === 'retry' ? '重练这道错题' : '做这道变式题';
      if (step.question.prompt) {
        const preview = document.createElement('p');
        preview.className = 'remediation-q-preview';
        preview.textContent = plain(step.question.prompt);
        li.insertBefore(preview, actions);
      }
      btn.addEventListener('click', () => {
        holder.innerHTML = '';
        holder.appendChild(
          questionPanel(step.question!, () => render(), {
            hint:
              step.kind === 'transfer'
                ? '变式题:不看解析,先自己作答;答对会重新计算这条目标。'
                : '原题重练:不看解析,再答一次;答对即从错题本移除。',
            successText: '✔ 答对了。这条目标的达成度已重新计算。',
            onWrong: () => renderSummary(),
          }),
        );
        btn.disabled = true;
      });
      actions.appendChild(btn);
    }
    ol.appendChild(li);
  });
  return card;
}

function render() {
  const plans = buildRemediationPlans(store.getData());
  const sum = renderSummary();
  el('remediation-empty').hidden = sum.objectives > 0;
  const list = el('remediation-list');
  list.innerHTML = '';
  plans.forEach((plan, i) => list.appendChild(planCard(plan, i)));
}

// 与错题本一致:不订阅全局变更,答错时只刷新统计,避免诊断文字被重建冲掉。
render();
