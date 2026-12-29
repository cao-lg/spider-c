// 学习中心客户端逻辑:汇总 store 数据并渲染统计、进度、图表与数据管理

import { store } from '../lib/store';
import { migrate } from '../lib/schema';
import { units, lessons, unitTests, courseTests, skillDomains, totalLessons } from '../data/course';
import { pct as pctOf } from '../lib/scoring';
import { gradeLevel, BLOOM_LABEL } from '../lib/types';
import { objectiveProgress, objectiveSummary } from '../lib/objective-progress';
import { buildRemediationPlans, remediationSummary, type RemediationSeverity } from '../lib/remediation';
import type { ObjectiveProgress } from '../lib/objective-progress';
import type { Attempt, BehaviorEvent, LearningData, RecordKind } from '../lib/types';

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function fmtDate(ts: number): string {
  return new Date(ts).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function allAttempts(d: LearningData): { kind: RecordKind; id: string; attempt: Attempt }[] {
  const out: { kind: RecordKind; id: string; attempt: Attempt }[] = [];
  const maps: Record<RecordKind, Record<string, Attempt[]>> = {
    exercise: d.exercises,
    practice: d.practice,
    unitTest: d.unitTests,
    concept: d.concepts,
  };
  for (const kind of Object.keys(maps) as RecordKind[]) {
    for (const [id, list] of Object.entries(maps[kind] ?? {})) {
      for (const attempt of list ?? []) out.push({ kind, id, attempt });
    }
  }
  return out;
}

function resolveTitle(kind: RecordKind, id: string): string {
  if (kind === 'unitTest') {
    const ct = courseTests.find((x) => id.startsWith(`course-test-${x.id}-`));
    if (ct) {
      const tail = id.replace(`course-test-${ct.id}-`, '');
      return `${ct.title} · 实操${tail.replace(/^t/, '#')}`;
    }
    const t = unitTests.find((x) => id === x.id || id.startsWith(x.id + '-'));
    if (t) {
      const suffix = id.replace(t.id + '-', '');
      return suffix ? `${t.title} · 实操${suffix.replace(/^t/, '#')}` : t.title;
    }
    return id;
  }
  if (kind === 'concept') {
    const raw = id.replace(/^quiz-/, '');
    const isExtra = raw.endsWith('-extra');
    const slug = isExtra ? raw.slice(0, -'-extra'.length) : raw;
    const lesson = lessons.find((l) => l.id === slug);
    if (lesson) return `${lesson.title} · ${isExtra ? '课后巩固' : '概念检查点'}`;
    const unitTest = unitTests.find((t) => t.unitId === slug);
    if (unitTest) return `${unitTest.title} · 概念卷`;
    return `${slug} · 概念卷`;
  }
  if (kind === 'exercise') {
    const slug = id.replace(/^quiz-/, '');
    const lesson = lessons.find((l) => l.id === slug);
    if (lesson) return `${lesson.title} · 小测`;
  }
  if (kind === 'practice') {
    for (const lesson of lessons) {
      const prefix = `ex-${lesson.order.toString().padStart(2, '0')}`;
      if (id.startsWith(prefix)) return `${lesson.title} · 代码实战`;
    }
  }
  return id;
}

function skillValues(d: LearningData): number[] {
  return skillDomains.map((skill) => {
    const ls = lessons.filter((l) => (l.skills ?? []).includes(skill));
    if (ls.length === 0) return 0;
    return Math.max(...ls.map((l) => d.lessons[l.id]?.mastery ?? 0));
  });
}

function fillProfile(d: LearningData) {
  el<HTMLInputElement>('profile-name').value = d.profile.name ?? '';
}

function bindProfile() {
  const input = el<HTMLInputElement>('profile-name');
  const save = () => {
    store.setProfile(input.value.trim());
    fillProfile(store.getData());
  };
  el('profile-save').addEventListener('click', save);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      save();
      input.blur();
    }
  });
}

function renderStats(d: LearningData) {
  const completed = lessons.filter((l) => d.lessons[l.id]?.status === 'completed').length;
  const attempts = allAttempts(d);
  const ratios = attempts.map((a) => a.attempt.ratio ?? 0);
  const avg = ratios.length ? Math.round((ratios.reduce((s, r) => s + r, 0) / ratios.length) * 100) : 0;

  let unitBestSum = 0;
  let unitBestN = 0;
  for (const t of unitTests) {
    const lists: Attempt[][] = [];
    for (const [key, list] of Object.entries(d.unitTests ?? {})) {
      if (key === t.id || key.startsWith(t.id + '-')) lists.push(list);
    }
    const all = lists.flat();
    if (all.length === 0) continue;
    const best = [...all].sort((a, b) => b.ratio - a.ratio)[0];
    unitBestSum += best.ratio ?? 0;
    unitBestN += 1;
  }
  const unitBest = unitBestN ? Math.round((unitBestSum / unitBestN) * 100) : 0;

  el('stat-lessons').textContent = `${completed} / ${totalLessons}`;
  el('stat-attempts').textContent = String(attempts.length);
  el('stat-avg').textContent = `${avg}%`;
  el('stat-unit').textContent = unitBestN ? `${unitBest}%` : '—';

  // 概念题单独统计:与代码实战分开看,避免"会跑代码但说不清原理"
  const concept = allAttempts(d).filter((x) => x.kind === 'concept');
  const conceptEl = document.getElementById('stat-concept');
  if (conceptEl) {
    if (concept.length === 0) {
      conceptEl.textContent = '—';
    } else {
      const avgRatio =
        concept.reduce((s, x) => s + (x.attempt.ratio ?? 0), 0) / concept.length;
      conceptEl.textContent = `${Math.round(avgRatio * 100)}%`;
    }
  }

  const empty = attempts.length === 0 && completed === 0;
  el('report-empty').hidden = !empty;
}

function renderUnitProgress(d: LearningData) {
  const wrap = el('unit-progress');
  wrap.innerHTML = '';
  for (const unit of units) {
    const ls = lessons.filter((l) => l.unitId === unit.id);
    const done = ls.filter((l) => d.lessons[l.id]?.status === 'completed').length;
    const ratio = ls.length ? done / ls.length : 0;

    const card = document.createElement('div');
    card.className = 'report-card unit-progress';

    const head = document.createElement('div');
    head.className = 'unit-progress-head';
    const title = document.createElement('span');
    title.className = 'unit-progress-title';
    title.textContent = `单元 ${unit.number} · ${unit.title}`;
    head.appendChild(title);
    const num = document.createElement('span');
    num.className = 'unit-progress-num';
    num.textContent = `${done} / ${ls.length} 课`;
    head.appendChild(num);
    card.appendChild(head);

    const track = document.createElement('div');
    track.className = 'progress-track';
    const fill = document.createElement('div');
    fill.className = 'progress-fill';
    fill.style.width = `${Math.round(ratio * 100)}%`;
    track.appendChild(fill);
    card.appendChild(track);

    const chips = document.createElement('div');
    chips.className = 'lesson-chips';
    for (const l of ls) {
      const chip = document.createElement('a');
      const p = d.lessons[l.id];
      const status = p?.status ?? 'not_started';
      chip.className = `lesson-chip status-${status}`;
      chip.href = `/tutorials/${l.slug}/`;
      chip.textContent = `${l.order}. ${l.title}`;
      chip.title = status === 'completed' ? '已完成' : status === 'in_progress' ? '学习中' : '未开始';
      chips.appendChild(chip);
    }
    card.appendChild(chips);
    wrap.appendChild(card);
  }
}

function renderRadar(d: LearningData) {
  const values = skillValues(d);
  const cx = 180;
  const cy = 150;
  const R = 105;
  const n = skillDomains.length;
  const pt = (i: number, v: number) => {
    const angle = (-90 + (360 / n) * i) * (Math.PI / 180);
    const r = R * v;
    return { x: cx + r * Math.cos(angle), y: cy - r * Math.sin(angle) };
  };

  let svg = `<svg viewBox="0 0 360 300" role="img" aria-label="技能掌握度雷达图">`;
  // 背景同心环
  for (const frac of [0.25, 0.5, 0.75, 1]) {
    const pts = skillDomains.map((_, i) => pt(i, frac));
    svg += `<polygon points="${pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}" fill="none" stroke="var(--border)" stroke-width="1"${frac === 1 ? ' stroke-dasharray="none"' : ''}/>`;
  }
  // 轴线 + 标签
  for (let i = 0; i < n; i++) {
    const outer = pt(i, 1);
    const label = pt(i, 1.28);
    svg += `<line x1="${cx}" y1="${cy}" x2="${outer.x.toFixed(1)}" y2="${outer.y.toFixed(1)}" stroke="var(--border)" stroke-width="1"/>`;
    svg += `<text x="${label.x.toFixed(1)}" y="${label.y.toFixed(1)}" text-anchor="middle" dominant-baseline="middle" font-size="13" fill="var(--text-2)">${esc(skillDomains[i])}</text>`;
  }
  // 数据多边形
  const hasData = values.some((v) => v > 0.01);
  if (hasData) {
    const dataPts = values.map((v, i) => pt(i, Math.min(1, Math.max(0, v))));
    svg += `<polygon points="${dataPts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}" fill="var(--primary)" fill-opacity="0.22" stroke="var(--primary)" stroke-width="2"/>`;
    for (const p of dataPts) {
      svg += `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3" fill="var(--primary)"/>`;
    }
  } else {
    svg += `<text x="${cx}" y="${cy}" text-anchor="middle" dominant-baseline="middle" font-size="13" fill="var(--text-3)">暂无数据</text>`;
  }
  svg += '</svg>';
  el('radar-chart').innerHTML = svg;
  el('radar-hint').textContent = hasData
    ? '掌握度由各课程练习得分加权得出(指数滑动平均)。'
    : '完成课程练习后,这里会绘制你的技能分布。';
}

function renderTrend(d: LearningData) {
  const pts = allAttempts(d)
    .map((x) => x.attempt)
    .sort((a, b) => a.ts - b.ts);
  const wrap = el('trend-chart');
  if (pts.length === 0) {
    wrap.innerHTML = `<p class="report-empty-text">完成作答后,这里会展示得分率随时间的变化曲线。</p>`;
    return;
  }

  const W = 560;
  const H = 210;
  const padL = 34;
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const x = (i: number) => padL + (i * (W - padL - padR)) / Math.max(1, pts.length - 1);
  const y = (r: number) => padT + (1 - r) * (H - padT - padB);

  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="成绩趋势图">`;
  for (const frac of [0, 0.5, 1]) {
    const yy = y(frac);
    svg += `<line x1="${padL}" y1="${yy}" x2="${W - padR}" y2="${yy}" stroke="var(--border)" stroke-width="1"/>`;
    svg += `<text x="${padL - 6}" y="${yy + 4}" text-anchor="end" font-size="11" fill="var(--text-3)">${Math.round(frac * 100)}%</text>`;
  }
  // 折线
  const line = pts.map((p, i) => `${x(i).toFixed(1)},${y(p.ratio ?? 0).toFixed(1)}`).join(' ');
  svg += `<polyline points="${line}" fill="none" stroke="var(--primary)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  // 数据点 + 日期标签
  const step = Math.max(1, Math.ceil(pts.length / 8));
  pts.forEach((p, i) => {
    svg += `<circle cx="${x(i).toFixed(1)}" cy="${y(p.ratio ?? 0).toFixed(1)}" r="3" fill="var(--surface)" stroke="var(--primary)" stroke-width="2"/>`;
    if (i % step === 0 || i === pts.length - 1) {
      svg += `<text x="${x(i).toFixed(1)}" y="${H - 8}" text-anchor="middle" font-size="11" fill="var(--text-3)">${new Date(p.ts).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })}</text>`;
    }
  });
  svg += '</svg>';
  wrap.innerHTML = svg;
}

function renderRecent(d: LearningData) {
  const list = el('recent-list');
  list.innerHTML = '';
  const recent = allAttempts(d)
    .sort((a, b) => b.attempt.ts - a.attempt.ts)
    .slice(0, 8);
  if (recent.length === 0) {
    const li = document.createElement('li');
    li.className = 'recent-item recent-empty';
    li.textContent = '暂无作答记录。';
    list.appendChild(li);
    return;
  }
  for (const { kind, id, attempt } of recent) {
    const li = document.createElement('li');
    li.className = 'recent-item';
    const per = pctOf(attempt.score, attempt.maxScore);
    const level = gradeLevel(per);
    const tag =
      kind === 'exercise'
        ? '小测'
        : kind === 'practice'
          ? attempt.passed
            ? '实战 · 通过'
            : '实战'
          : kind === 'concept'
            ? '概念'
            : '单元测';
    li.innerHTML =
      `<span class="recent-date">${fmtDate(attempt.ts)}</span>` +
      `<span class="recent-title">${esc(resolveTitle(kind, id))}</span>` +
      `<span class="recent-tag">${tag}</span>` +
      `<span class="recent-score">${attempt.score}/${attempt.maxScore} 分 · ` +
      `<span class="quiz-grade grade-${level.letter}">${level.letter}</span></span>`;
    list.appendChild(li);
  }
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function summarize(data: LearningData) {
  const lessonsDone = Object.values(data.lessons ?? {}).filter((l) => l.status === 'completed').length;
  const attempts = allAttempts(data).length;
  const mistakes = Object.keys(data.mistakes ?? {}).length;
  return { lessonsDone, attempts, mistakes };
}

function bindDataActions() {
  const fileInput = el<HTMLInputElement>('import-file');
  const modeBox = el('import-mode');
  const fileInfo = el('import-file-info');
  const msg = el('data-msg');
  let pending: { text: string; name: string } | null = null;

  const resetImport = () => {
    pending = null;
    fileInput.value = '';
    modeBox.hidden = true;
    fileInfo.textContent = '';
  };

  const fail = (reason: string) => {
    resetImport();
    msg.textContent = `导入失败:${reason}`;
  };

  el('btn-export').addEventListener('click', () => {
    try {
      const blob = new Blob([store.exportJSON()], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `crawler-course-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      msg.textContent = '已导出备份文件,请保存到安全的位置。';
    } catch (err) {
      msg.textContent = `导出失败:${err instanceof Error ? err.message : '浏览器拒绝了下载'}`;
    }
  });

  // 这一句以前漏了:按钮只把「导入方式」区块显示出来,却从不唤起文件选择器,
  // 于是用户除了看到一行提示文字,什么也做不了 —— 表现就是「点了没反应」。
  el('btn-import').addEventListener('click', () => {
    resetImport();
    msg.textContent = '请选择之前导出的 .json 备份文件。';
    fileInput.click();
  });

  el('btn-import-cancel').addEventListener('click', () => {
    resetImport();
    msg.textContent = '已取消导入,本机数据未改动。';
  });

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) {
      resetImport();
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      fail('这个文件不是 JSON,可能选错了文件。');
      return;
    }
    // 用与 store 相同的迁移逻辑预检,避免用户点了「确认导入」才知道文件不兼容
    const data = migrate(parsed);
    if (!data) {
      fail('文件结构无法识别,可能不是本课程的备份,或来自更新的版本。');
      return;
    }
    const s = summarize(data);
    if (s.lessonsDone + s.attempts + s.mistakes === 0) {
      fail('这个备份里没有任何学习记录,导入不会带来任何变化。');
      return;
    }
    pending = { text: JSON.stringify(parsed), name: file.name };
    fileInfo.innerHTML =
      `<strong>${esc(file.name)}</strong> · ${fmtSize(file.size)} · ` +
      `含 ${s.lessonsDone} 课完成记录、${s.attempts} 条作答、${s.mistakes} 道错题`;
    modeBox.hidden = false;
    msg.textContent = '已读取备份,请选择导入方式后点击「确认导入」。';
  });

  el('btn-import-go').addEventListener('click', () => {
    if (!pending) {
      msg.textContent = '请先选择备份文件。';
      return;
    }
    const picked = document.querySelector<HTMLInputElement>('input[name="import-mode"]:checked');
    const mode: 'merge' | 'replace' = picked?.value === 'replace' ? 'replace' : 'merge';
    const { text, name } = pending;
    const res = store.importJSON(text, mode);
    if (!res.ok) {
      msg.textContent = `导入失败:${res.error ?? '未知错误'}`;
      return;
    }
    const s = summarize(store.getData());
    msg.textContent =
      `导入成功(${mode === 'merge' ? '合并' : '覆盖'},来自 ${name}):` +
      `当前共 ${s.lessonsDone} 课完成记录、${s.attempts} 条作答、${s.mistakes} 道错题。`;
    resetImport();
    fillProfile(store.getData());
  });

  el('btn-reset').addEventListener('click', () => {
    if (window.confirm('确定要清空全部学习数据吗?此操作不可撤销。建议先导出备份。')) {
      store.resetAll();
      resetImport();
      fillProfile(store.getData());
      msg.textContent = '已清空全部学习数据。';
    }
  });
}


const OBJECTIVE_STATUS_LABEL: Record<ObjectiveProgress['status'], string> = {
  achieved: '已达成',
  partial: '待巩固',
  'not-started': '未评估',
};

/** 教学目标达成清单:按课分组,未达成的给出回看锚点 */
function renderObjectives(d: LearningData) {
  const box = el('objective-progress');
  if (!box) return;
  const list = objectiveProgress(d);
  const sum = objectiveSummary(list);

  const summary = el('objective-summary');
  if (summary) {
    summary.innerHTML =
      `<span class="objective-chip achieved">已达成 ${sum.achieved}</span>` +
      `<span class="objective-chip partial">待巩固 ${sum.partial}</span>` +
      `<span class="objective-chip not-started">未评估 ${sum.notStarted}</span>` +
      `<span class="objective-chip total">共 ${sum.total} 条目标</span>`;
  }

  const groups = new Map<string, ObjectiveProgress[]>();
  for (const o of list) {
    const arr = groups.get(o.lessonId) ?? [];
    arr.push(o);
    groups.set(o.lessonId, arr);
  }

  box.innerHTML = [...groups.values()]
    .map((items) => {
      const first = items[0];
      const done = items.filter((i) => i.status === 'achieved').length;
      const rows = items
        .map((o) => {
          const count = o.total > 0 ? `${o.correct}/${o.total}` : '—';
          const anchor =
            o.status === 'achieved' || !o.anchor
              ? ''
              : `<span class="objective-anchor">回看「${esc(o.anchor)}」</span>`;
          const openMistakes = o.openMistakes ? ` · 待清除 ${o.openMistakes} 题` : '';
          return (
            `<li class="objective-row status-${o.status}">` +
            `<span class="objective-chip ${o.status}">${OBJECTIVE_STATUS_LABEL[o.status]}</span>` +
            `<span class="objective-text">${esc(o.statement)}</span>` +
            `<span class="objective-meta">${BLOOM_LABEL[o.bloom]} · 答对 ${count}${openMistakes}</span>` +
            anchor +
            `</li>`
          );
        })
        .join('');
      return (
        `<details class="objective-lesson"${done < items.length ? ' open' : ''}>` +
        `<summary>${esc(first.lessonTitle)} <span class="objective-lesson-meta">${done}/${items.length} 达成 · ${esc(first.unitTitle)}</span></summary>` +
        `<ul class="objective-rows">${rows}</ul>` +
        `<p class="objective-link"><a href="/tutorials/${first.lessonSlug}/">回看本课 →</a></p>` +
        `</details>`
      );
    })
    .join('');
}

const REMEDIATION_LABEL: Record<RemediationSeverity, string> = {
  high: '优先补',
  medium: '接着补',
  low: '顺带补',
};

/** 学习中心的补救摘要:只放前三条,完整三步在 /remediation/ */
function renderRemediation(d: LearningData) {
  const summaryBox = el('report-remediation-summary');
  if (!summaryBox) return;
  const plans = buildRemediationPlans(d, { limit: 3 });
  const sum = remediationSummary(plans);
  summaryBox.innerHTML =
    `<span class="objective-chip ${sum.high > 0 ? 'partial' : 'achieved'}">高优先 ${sum.high}</span>` +
    `<span class="objective-chip partial">待补救目标 ${sum.objectives}</span>` +
    `<span class="objective-chip not-started">未消除错题 ${sum.openMistakes}</span>`;
  el('report-remediation-preview').innerHTML =
    plans.length === 0
      ? '<p class="report-hint">当前没有需要补救的目标 —— 继续保持。</p>'
      : plans
          .map(
            (p) =>
              `<div class="remediation-mini">` +
              `<span class="remediation-priority ${p.severity}">${REMEDIATION_LABEL[p.severity]}</span>` +
              `<span class="remediation-mini-text"><strong>${esc(p.statement)}</strong>` +
              `<span class="remediation-meta">${esc(p.reason)}</span></span>` +
              `<span class="remediation-mini-steps">回看 → 重练 → 变式</span>` +
              `</div>`,
          )
          .join('');
}

function behaviorText(e: BehaviorEvent): string {
  const p = e.payload ?? {};
  const lessonName = (id: unknown) => lessons.find((l) => l.id === id)?.title ?? String(id ?? '');
  switch (e.type) {
    case 'page_view':
      return `浏览页面 ${String(p.path ?? '')}`;
    case 'lesson_visit':
      return `学习课程《${lessonName(p.lessonId)}》`;
    case 'lesson_complete':
      return `完成课程《${lessonName(p.lessonId)}》`;
    case 'code_run':
      return `运行代码 · ${p.ok ? '通过' : '未通过'}${p.lessonId ? ` · 《${lessonName(p.lessonId)}》` : ''}`;
    case 'concept_answer':
      return `概念题作答 · 对 ${p.correct ?? 0} / 错 ${p.wrong ?? 0}`;
    case 'attempt':
      return `提交作答 · ${String(p.kind ?? '')} · 得分率 ${Math.round(Number(p.ratio ?? 0) * 100)}%`;
    default:
      return e.type;
  }
}

function renderBehavior(d: LearningData) {
  const summary = el('behavior-summary');
  const wrap = el('behavior-timeline');
  const evs = [...(d.behaviors ?? [])].sort((a, b) => a.ts - b.ts);
  if (evs.length === 0) {
    summary.innerHTML = '';
    wrap.innerHTML = '<li class="recent-empty">还没有行为记录。开始浏览课程或作答后,这里会显示学习轨迹。</li>';
    return;
  }
  const days = new Set(evs.map((e) => new Date(e.ts).toLocaleDateString('zh-CN'))).size;
  const counts: Record<string, number> = {};
  for (const e of evs) counts[e.type] = (counts[e.type] ?? 0) + 1;
  summary.innerHTML =
    `<span class="beh-stat"><strong>${evs.length}</strong> 条行为</span>` +
    `<span class="beh-stat"><strong>${days}</strong> 个活跃日</span>` +
    `<span class="beh-stat"><strong>${counts.code_run ?? 0}</strong> 次代码运行</span>` +
    `<span class="beh-stat"><strong>${counts.concept_answer ?? 0}</strong> 次概念题作答</span>`;
  const icon: Record<string, string> = {
    page_view: '◻',
    lesson_visit: '▸',
    lesson_complete: '✓',
    code_run: '⌘',
    concept_answer: '?',
    attempt: '◆',
  };
  wrap.innerHTML = evs
    .slice(-20)
    .reverse()
    .map(
      (e) =>
        `<li><span class="beh-icon">${icon[e.type] ?? '•'}</span>` +
        `<span class="beh-time">${fmtDate(e.ts)}</span>` +
        `<span class="beh-text">${esc(behaviorText(e))}</span></li>`,
    )
    .join('');
}

function renderAll() {
  const d = store.getData();
  renderStats(d);
  renderUnitProgress(d);
  renderObjectives(d);
  renderRemediation(d);
  renderRadar(d);
  renderTrend(d);
  renderRecent(d);
  renderBehavior(d);
}

fillProfile(store.getData());
bindProfile();
bindDataActions();
renderAll();
store.subscribe(renderAll);
