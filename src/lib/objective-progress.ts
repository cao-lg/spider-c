// 学生端「教学目标达成」计算
//
// 与教师端 class-report.objectiveEvidence 保持同一套判定口径:
//   1) 以「每道题最近一次作答」为准,不用历史最好成绩;
//   2) 至少 2 道题有作答(题库不足 2 题的以题库上限为准)才算"证据充分";
//   3) 正确率 ≥ 0.6 且该目标没有未消除的错题,才算达成。
// 差异只在呈现:教师看的是班级聚合,学生看的是"我哪条目标没达成、该回哪一节"。

import { designList } from '../data/design.ts';
import { conceptQuestions } from '../data/questions.ts';
import { getLessonById, getUnit } from '../data/course.ts';
import type { BloomLevel, LearningData, QuestionAnswer } from './types';

/** 达成阈值:与教师端 RETEACH_THRESHOLD 同值,避免两端结论打架 */
export const OBJECTIVE_THRESHOLD = 0.6;

export type ObjectiveStatus = 'achieved' | 'partial' | 'not-started';

export interface ObjectiveProgress {
  id: string;
  statement: string;
  bloom: BloomLevel;
  lessonId: string;
  lessonTitle: string;
  lessonSlug: string;
  unitTitle: string;
  /** 该目标在概念题库里的题数 */
  total: number;
  /** 有作答记录的题数 */
  answered: number;
  correct: number;
  /** 该目标下未消除的错题数 */
  openMistakes: number;
  /** 达成所需的最少作答题数 */
  needed: number;
  anchor?: string;
  status: ObjectiveStatus;
}

function latestAnswers(d: LearningData): Map<string, QuestionAnswer> {
  const map = new Map<string, QuestionAnswer>();
  const entries: { ts: number; answers: QuestionAnswer[] }[] = [];
  for (const list of Object.values(d.concepts ?? {})) {
    for (const a of list ?? []) entries.push({ ts: a.ts ?? 0, answers: a.answers ?? [] });
  }
  // 按时间升序覆盖,最终留下每题最近一次作答
  entries.sort((a, b) => a.ts - b.ts);
  for (const e of entries) for (const ans of e.answers) map.set(ans.qid, ans);
  return map;
}

export function objectiveProgress(d: LearningData): ObjectiveProgress[] {
  const answers = latestAnswers(d);
  const mistakes = Object.values(d.mistakes ?? {});
  const out: ObjectiveProgress[] = [];

  for (const design of designList) {
    const lesson = getLessonById(design.lessonId);
    for (const objective of design.objectives) {
      const qs = conceptQuestions.filter((q) => q.objectiveId === objective.id);
      const answeredList = qs.map((q) => answers.get(q.id)).filter((a): a is QuestionAnswer => Boolean(a));
      const open = mistakes.filter((m) => !m.resolvedAt && qs.some((q) => q.id === m.qid)).length;
      const correct = answeredList.filter((a) => a.correct).length;
      const needed = Math.min(2, qs.length);
      const ratio = answeredList.length > 0 ? correct / answeredList.length : 0;
      const achieved = answeredList.length >= needed && needed > 0 && ratio >= OBJECTIVE_THRESHOLD && open === 0;

      out.push({
        id: objective.id,
        statement: objective.statement,
        bloom: objective.bloom,
        lessonId: design.lessonId,
        lessonTitle: lesson?.title ?? design.lessonId,
        lessonSlug: lesson?.slug ?? design.lessonId,
        unitTitle: lesson ? getUnit(lesson.unitId).title : '',
        total: qs.length,
        answered: answeredList.length,
        correct,
        openMistakes: open,
        needed,
        anchor: qs[0]?.anchor,
        status: achieved ? 'achieved' : answeredList.length === 0 ? 'not-started' : 'partial',
      });
    }
  }
  return out;
}

export function objectiveSummary(list: ObjectiveProgress[]): {
  achieved: number;
  partial: number;
  notStarted: number;
  total: number;
} {
  return {
    achieved: list.filter((o) => o.status === 'achieved').length,
    partial: list.filter((o) => o.status === 'partial').length,
    notStarted: list.filter((o) => o.status === 'not-started').length,
    total: list.length,
  };
}
