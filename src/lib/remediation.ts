// 自适应补救推荐 —— 错题 → 目标 → 补救题
//
// 教学逻辑(为什么这样排):
//   1. 只在"有证据表明没学会"的目标上推荐:未消除错题,或至少 2 题作答且正确率不达标。
//      未评估的目标不需要补救,已达成的目标不占用学生的注意力。
//   2. 排序不是按时间倒序,而是按「错题热度 × 错题数量 × 正确率缺口 × 误区聚集」综合分,
//      其中热度沿用错题本的 reviewPriority(错得多 + 放得久),保证"又错又久"的先补。
//   3. 补救路径固定三步:回看锚点 → 重练原题 → 同目标变式。
//      变式题排除未消除错题,优先没做过的、其次曾经错过但已消除的,最后才是已答对的;
//      错得严重时不加难度(难度上限=错题难度),错得轻时允许上一档迁移题。
//   4. 全部是本地计算:不上传、不需要登录,离线可用。
//
// 与 objective-progress 的口径一致:达成阈值、每题最近一次作答、未消除错题才算障碍。

import { conceptQuestions, misconceptionLabel, type ConceptQuestion } from '../data/questions.ts';
import { estimateDifficulty, difficultyLabel, type Difficulty } from './difficulty.ts';
import { objectiveProgress, OBJECTIVE_THRESHOLD, type ObjectiveProgress } from './objective-progress.ts';
import { reviewPriority } from './scoring.ts';
import type { BloomLevel, LearningData, MistakeRecord, QuestionAnswer } from './types.ts';

export type RemediationKind = 'relearn' | 'retry' | 'transfer';
export type RemediationSeverity = 'high' | 'medium' | 'low';

export interface RemediationStep {
  kind: RemediationKind;
  title: string;
  detail: string;
  /** 有 qid 的步骤可以内联作答;relearn 步骤只有 href */
  qid?: string;
  question?: ConceptQuestion;
  href?: string;
}

export interface RemediationPlan {
  objectiveId: string;
  statement: string;
  bloom: BloomLevel;
  lessonId: string;
  lessonTitle: string;
  lessonSlug: string;
  unitTitle: string;
  anchor?: string;
  status: ObjectiveProgress['status'];
  answered: number;
  correct: number;
  total: number;
  ratio: number;
  openMistakes: MistakeRecord[];
  /** 0-1,越大越该先补 */
  priority: number;
  severity: RemediationSeverity;
  reason: string;
  steps: RemediationStep[];
}

export interface RemediationOptions {
  now?: number;
  /** 最多展示几条目标,默认 5 */
  limit?: number;
  /** 每条目标最多几道变式题,默认 2 */
  maxVariants?: number;
  /** 注入用:学生端走真实数据,单测走合成数据 */
  progress?: ObjectiveProgress[];
  questions?: ConceptQuestion[];
}

export interface RemediationSummary {
  objectives: number;
  openMistakes: number;
  variants: number;
  high: number;
}

/** 每题最近一次作答(与 objective-progress 同口径) */
function latestAnswers(d: LearningData): Map<string, QuestionAnswer> {
  const map = new Map<string, QuestionAnswer>();
  const entries: { ts: number; answers: QuestionAnswer[] }[] = [];
  for (const list of Object.values(d.concepts ?? {})) {
    for (const a of list ?? []) entries.push({ ts: a.ts ?? 0, answers: a.answers ?? [] });
  }
  entries.sort((a, b) => a.ts - b.ts);
  for (const e of entries) for (const ans of e.answers) map.set(ans.qid, ans);
  return map;
}

/**
 * 综合优先级:错题热度 42% + 错题数量 23% + 正确率缺口 25% + 误区聚集 10%。
 * 拆成独立函数,便于单测逐项核对权重,也便于教师解释"为什么先推这一条"。
 */
export function computePriority(args: {
  mistakes: MistakeRecord[];
  ratio: number;
  misconceptionCount: number;
  now: number;
}): number {
  const heat = args.mistakes.reduce(
    (mx, m) => Math.max(mx, reviewPriority(m.wrongCount, m.lastWrongAt, args.now, m.resolvedAt)),
    0,
  );
  const load = Math.min(1, args.mistakes.length / 2);
  const gap = Math.max(0, OBJECTIVE_THRESHOLD - args.ratio) / OBJECTIVE_THRESHOLD;
  const cluster = Math.min(1, Math.max(0, args.misconceptionCount) / 3);
  const score = 0.42 * heat + 0.23 * load + 0.25 * gap + 0.1 * cluster;
  return Math.round(Math.min(1, Math.max(0, score)) * 1000) / 1000;
}

function severityOf(priority: number): RemediationSeverity {
  if (priority >= 0.55) return 'high';
  if (priority >= 0.3) return 'medium';
  return 'low';
}

/** 该目标的错题里,最集中的误区标签覆盖了多少道(全局口径) */
function misconceptionCount(d: LearningData, mistakes: MistakeRecord[]): number {
  const global = new Map<string, number>();
  for (const m of Object.values(d.mistakes ?? {})) {
    if (m.resolvedAt || !m.misconception) continue;
    global.set(m.misconception, (global.get(m.misconception) ?? 0) + 1);
  }
  let max = 0;
  for (const m of mistakes) {
    if (m.misconception) max = Math.max(max, global.get(m.misconception) ?? 0);
  }
  return max;
}

function shortPrompt(prompt: string, max = 42): string {
  const plain = prompt.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  return plain.length > max ? `${plain.slice(0, max)}…` : plain;
}

/**
 * 变式题筛选:严格不超过难度上限(错得重时不加难度),
 * 排序为「没做过 > 曾经错过已消除 > 已答对 > 难度由低到高」,末位按 id 固定。
 */
export function selectVariants(args: {
  questions: ConceptQuestion[];
  objectiveId: string;
  answers: Map<string, QuestionAnswer>;
  exclude: Set<string>;
  ceiling: Difficulty;
  limit: number;
}): ConceptQuestion[] {
  const rank = (q: ConceptQuestion) => {
    const difficulty = estimateDifficulty(q).difficulty;
    const last = args.answers.get(q.id);
    return {
      exposure: !last ? 0 : last.correct ? 2 : 1,
      difficulty,
      id: q.id,
    };
  };
  return args.questions
    .filter(
      (q) =>
        q.objectiveId === args.objectiveId &&
        !args.exclude.has(q.id) &&
        estimateDifficulty(q).difficulty <= args.ceiling,
    )
    .sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      if (ra.exposure !== rb.exposure) return ra.exposure - rb.exposure;
      if (ra.difficulty !== rb.difficulty) return ra.difficulty - rb.difficulty;
      return ra.id.localeCompare(rb.id);
    })
    .slice(0, args.limit);
}

function buildReason(p: ObjectiveProgress, mistakes: MistakeRecord[], ratio: number): string {
  const parts: string[] = [];
  if (mistakes.length > 0) parts.push(`${mistakes.length} 道未消除错题`);
  if (p.answered > 0) parts.push(`答对 ${p.correct}/${p.answered}(${Math.round(ratio * 100)}%)`);
  const tags = [...new Set(mistakes.map((m) => m.misconception).filter(Boolean))] as string[];
  if (tags.length > 0) parts.push(`误区「${tags.map((t) => misconceptionLabel(t)).join('、')}」`);
  return parts.join(' · ') || '目标已作答但未达标';
}

/** 生成全部补救计划(已排序、已限量) */
export function buildRemediationPlans(
  d: LearningData,
  options: RemediationOptions = {},
): RemediationPlan[] {
  const now = options.now ?? Date.now();
  const limit = options.limit ?? 5;
  const maxVariants = options.maxVariants ?? 2;
  const questions = options.questions ?? conceptQuestions;
  const progress = options.progress ?? objectiveProgress(d);
  const answers = latestAnswers(d);
  const byId = new Map(questions.map((q) => [q.id, q]));

  const plans: RemediationPlan[] = [];
  for (const p of progress) {
    if (p.status === 'achieved' || p.status === 'not-started' || p.total === 0) continue;
    const mistakes = p.openMistakes > 0
      ? questions
          .filter((q) => q.objectiveId === p.id)
          .map((q) => d.mistakes?.[q.id])
          .filter((m): m is MistakeRecord => Boolean(m) && !m!.resolvedAt)
      : [];
    const ratio = p.answered > 0 ? p.correct / p.answered : 0;
    const hasGap = p.answered >= 2 && ratio < OBJECTIVE_THRESHOLD;
    if (mistakes.length === 0 && !hasGap) continue;

    const priority = computePriority({
      mistakes,
      ratio,
      misconceptionCount: misconceptionCount(d, mistakes),
      now,
    });
    const severity = severityOf(priority);
    const severe = ratio < 0.5 || mistakes.length >= 2 || mistakes.some((m) => m.wrongCount >= 2);
    const maxWrongDifficulty = mistakes.reduce<number>((mx, m) => {
      const q = byId.get(m.qid);
      return q ? Math.max(mx, estimateDifficulty(q).difficulty) : mx;
    }, 1) as Difficulty;
    const ceiling: Difficulty = severe ? maxWrongDifficulty : 3;
    const variants = selectVariants({
      questions,
      objectiveId: p.id,
      answers,
      exclude: new Set(mistakes.map((m) => m.qid)),
      ceiling,
      limit: maxVariants,
    });

    const steps: RemediationStep[] = [];
    steps.push({
      kind: 'relearn',
      title: p.anchor ? `回看「${p.anchor}」` : `回看「${p.lessonTitle}」`,
      detail: severe
        ? '先读这一节,把概念补全再做题;同一误区堆题靠盲目刷题补不上。'
        : '卡住时再回看这一节,先自己尝试作答。',
      href: `/tutorials/${p.lessonSlug}/`,
    });
    for (const m of mistakes.slice(0, 2)) {
      const q = byId.get(m.qid);
      steps.push({
        kind: 'retry',
        title: q ? `重练:${shortPrompt(q.prompt)}` : `重练错题 ${m.qid}`,
        detail: `错 ${m.wrongCount} 次${m.misconception ? ` · 误区「${misconceptionLabel(m.misconception)}」` : ''}`,
        qid: m.qid,
        question: q,
      });
    }
    if (variants.length > 0) {
      for (const q of variants) {
        steps.push({
          kind: 'transfer',
          title: `变式:${shortPrompt(q.prompt)}`,
          detail: `${difficultyLabel(estimateDifficulty(q).difficulty)} · 同目标另一道题,用来检验是不是真会了`,
          qid: q.id,
          question: q,
        });
      }
    } else {
      steps.push({
        kind: 'transfer',
        title: '本目标暂无可用的同目标变式题',
        detail: '先重练上面的原题,再回看锚点;等题库补齐后这里会自动出现变式。',
      });
    }

    plans.push({
      objectiveId: p.id,
      statement: p.statement,
      bloom: p.bloom,
      lessonId: p.lessonId,
      lessonTitle: p.lessonTitle,
      lessonSlug: p.lessonSlug,
      unitTitle: p.unitTitle,
      anchor: p.anchor,
      status: p.status,
      answered: p.answered,
      correct: p.correct,
      total: p.total,
      ratio,
      openMistakes: mistakes,
      priority,
      severity,
      reason: buildReason(p, mistakes, ratio),
      steps,
    });
  }

  return plans
    .sort((a, b) => b.priority - a.priority || a.objectiveId.localeCompare(b.objectiveId))
    .slice(0, limit);
}

export function remediationSummary(plans: RemediationPlan[]): RemediationSummary {
  return {
    objectives: plans.length,
    openMistakes: plans.reduce((s, p) => s + p.openMistakes.length, 0),
    variants: plans.reduce(
      (s, p) => s + p.steps.filter((step) => step.kind === 'transfer' && step.question).length,
      0,
    ),
    high: plans.filter((p) => p.severity === 'high').length,
  };
}
