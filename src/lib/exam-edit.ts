/**
 * 试卷改题(教师端「编辑题目」)的前端辅助:题目元信息、默认分值、卷面汇总。
 *
 * 真正的移除 / 替换 / 添加在数据库 RPC `exam_paper_edit` 内完成(卷面是快照,
 * 同时要维护 exam_keys 的判分规则);本模块只提供展示所需的口径与默认值,
 * 与数据库 exam_paper_edit 的兜底分值保持一致。
 */
import { ALL_QUESTIONS, objectiveOptions, unitOptions, type ExamQuestion, type ExamQuestionType } from './exam-data.ts';
import { difficultyLabel, estimateDifficulty, type DifficultyMix } from './difficulty.ts';

export const EDIT_TYPE_CN: Record<ExamQuestionType, string> = {
  choice: '单选', truefalse: '判断', multi: '多选', fill: '填空', short: '简答', code: '编程',
};

export const EDIT_TYPE_ORDER: ExamQuestionType[] = ['choice', 'truefalse', 'multi', 'fill', 'short', 'code'];

/** 添加题目且未指定分值时的兜底(与数据库 exam_paper_edit 的 CASE 一致) */
export const FALLBACK_POINTS: Record<ExamQuestionType, number> = {
  choice: 1, truefalse: 1, multi: 2, fill: 2, short: 10, code: 10,
};

export interface QuestionMeta {
  unitId: string;
  unitLabel: string;
  lessonId: string;
  objectiveId: string;
  objectiveText: string;
  difficulty: number | null;
  difficultyLabel: string;
}

const unitLabelById = new Map(unitOptions().filter((u) => u.id).map((u) => [u.id, u.label]));
const objectiveById = new Map(objectiveOptions().map((o) => [o.id, o]));
const META = new Map<string, QuestionMeta>();

for (const raw of ALL_QUESTIONS as unknown as {
  id: string; type?: string; level?: string; unitId?: string; lessonId?: string; objectiveId?: string;
}[]) {
  const obj = raw.objectiveId ? objectiveById.get(raw.objectiveId) : undefined;
  const unitId = raw.unitId ?? obj?.unitId ?? '';
  let difficulty: number | null = null;
  try {
    const d = estimateDifficulty({ type: raw.type, level: raw.level });
    if (d.difficulty >= 1 && d.difficulty <= 3) difficulty = d.difficulty;
  } catch {
    difficulty = null;
  }
  META.set(raw.id, {
    unitId,
    unitLabel: unitLabelById.get(unitId) ?? unitId,
    lessonId: raw.lessonId ?? obj?.lessonId ?? '',
    objectiveId: raw.objectiveId ?? '',
    objectiveText: obj?.statement ?? '',
    difficulty,
    difficultyLabel: difficulty ? difficultyLabel(difficulty) : '未标',
  });
}

/** 按题目 id 取单元 / 难度 / 知识点等展示信息(题库快照可能来自线上,查不到返回 null) */
export function questionMeta(id: string): QuestionMeta | null {
  return META.get(id) ?? null;
}

/** 新题默认分值:同题型在现有卷面中最常用的分值;没有同题型则用兜底 */
export function defaultPointsForType(paper: ExamQuestion[], type: ExamQuestionType): number {
  const counts = new Map<number, number>();
  for (const q of paper) {
    if (q.type !== type) continue;
    const p = Number(q.points);
    if (Number.isFinite(p) && p > 0) counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  let best: number | null = null;
  let bestCount = -1;
  for (const [p, n] of counts) {
    if (n > bestCount) {
      best = p;
      bestCount = n;
    }
  }
  return best ?? FALLBACK_POINTS[type];
}

export interface PaperEditSummary {
  count: number;
  totalPoints: number;
  mix: DifficultyMix;
}

/** 卷面汇总:题数、满分、难度构成(难度取本地题库口径,用于改题后的即时提示) */
export function summarizePaper(paper: ExamQuestion[]): PaperEditSummary {
  const mix: DifficultyMix = { 1: 0, 2: 0, 3: 0 };
  let totalPoints = 0;
  for (const q of paper) {
    totalPoints += Number(q.points) || 0;
    const d = questionMeta(q.id)?.difficulty;
    if (d === 1 || d === 2 || d === 3) mix[d] += 1;
  }
  return { count: paper.length, totalPoints, mix };
}
