// 学习数据存储层:localStorage 持久化 + 响应式更新 + 导出/导入
//
// schemaVersion 2 变更:
//   + concepts  概念题作答记录
//   + mistakes  错题本(按题目去重留痕)
// 迁移策略:v1 数据不丢弃,补齐新字段后升版(见 migrate)。

import type {
  Attempt,
  BehaviorEvent,
  BehaviorType,
  LearningData,
  LessonProgress,
  MistakeRecord,
  RecordKind,
} from './types';
import { masteryFromAttempts } from './scoring';
import { defaultData, migrate, SCHEMA_VERSION } from './schema';
import { BEHAVIOR_LIMIT, mergeLearningData } from './merge';

const STORAGE_KEY = `crawler-course:v${SCHEMA_VERSION}`;
const LEGACY_KEYS = ['crawler-course:v1'];

type Listener = () => void;

function readStorage(): LearningData {
  if (typeof localStorage === 'undefined') return defaultData();
  try {
    const legacy = LEGACY_KEYS.map((k) => localStorage.getItem(k)).find(Boolean) ?? null;
    const raw = localStorage.getItem(STORAGE_KEY) ?? legacy;
    if (!raw) return defaultData();
    return migrate(JSON.parse(raw)) ?? defaultData();
  } catch {
    return defaultData();
  }
}

let data: LearningData = defaultData();
let loaded = false;
const listeners = new Set<Listener>();

function ensureLoaded() {
  if (!loaded) {
    data = readStorage();
    loaded = true;
  }
}

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch (e) {
    console.warn('保存学习数据失败:', e);
  }
}

function notify() {
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
      /* ignore */
    }
  });
}

function mutate(fn: () => void) {
  ensureLoaded();
  fn();
  persist();
  notify();
}

/** 追加一条行为事件(在已有 mutate 内调用,避免嵌套 persist / notify) */
function pushBehavior(d: LearningData, type: BehaviorType, payload: Record<string, unknown>) {
  const list = d.behaviors ?? (d.behaviors = []);
  list.push({ ts: Date.now(), type, payload });
  if (list.length > BEHAVIOR_LIMIT) list.splice(0, list.length - BEHAVIOR_LIMIT);
}

function attemptsMap(d: LearningData, kind: RecordKind): Record<string, Attempt[]> {
  switch (kind) {
    case 'exercise':
      return d.exercises;
    case 'practice':
      return d.practice;
    case 'concept':
      return d.concepts;
    default:
      return d.unitTests;
  }
}

export const store = {
  /** 当前数据快照 */
  getData(): LearningData {
    ensureLoaded();
    return data;
  },

  /** 订阅变更 */
  subscribe(fn: Listener): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },

  /** 设置学员昵称 */
  setProfile(name: string) {
    mutate(() => {
      data.profile.name = name;
    });
  },

  /**
   * 写入匿名学号/班级。开启云同步后调用,好处是此后导出的离线备份自带身份,
   * 教师做阶段 0 汇总时不必再逐份手填 —— 两条路径自然打通。
   */
  setRoster(studentId: string, classId: string) {
    mutate(() => {
      data.roster = { studentId, classId };
    });
  },

  /** 记录课程访问(自动标记 in_progress 并设为"当前课程"以归因掌握度) */
  recordLessonVisit(lessonId: string) {
    mutate(() => {
      const p = data.lessons[lessonId] ?? { status: 'in_progress' as const, mastery: 0 };
      if (p.status === 'not_started') p.status = 'in_progress';
      p.lastVisitedAt = Date.now();
      data.lessons[lessonId] = p;
      this.pendingLesson = lessonId;
      pushBehavior(data, 'lesson_visit', { lessonId });
    });
  },

  /** 标记课程完成 */
  recordLessonCompleted(lessonId: string) {
    mutate(() => {
      const p = data.lessons[lessonId] ?? { status: 'completed' as const, mastery: 0 };
      p.status = 'completed';
      p.completedAt = Date.now();
      p.lastVisitedAt = Date.now();
      data.lessons[lessonId] = p;
      pushBehavior(data, 'lesson_complete', { lessonId });
    });
  },

  /** 记录一次练习/测试成绩;只有能确定归属课程的作答才会更新掌握度 */
  recordAttempt(kind: RecordKind, id: string, attempt: Attempt, skills: string[] = []) {
    mutate(() => {
      const map = attemptsMap(data, kind);
      const list = map[id] ?? [];
      list.push({ ...attempt, skills });
      map[id] = list;
      pushBehavior(data, 'attempt', { kind, id, ratio: attempt.ratio, lessonId: attempt.lessonId });

      // 掌握度归因规则(2026-12 修订):
      //   1) 只认"确定属于哪一课"的证据 —— 当前正在学的课,或作答自带的课。
      //   2) 单元测/综合测试不直接改课程掌握度:它们能同时命中 6 门课,
      //      把整卷得分摊给所有含该技能的课,会让"目标达成"看起来虚高。
      //      这类成绩单独记在 unitTests 里,由报告单列展示。
      //   3) 合并方式改为滑动平均(旧值 0.5 + 本次 0.5),而不是 Math.max ——
      //      只升不降会让退步永远不可见,掌握度就不再是"当前状态"。
      const target = this.pendingLesson ?? attempt.lessonId;
      if (!target) return;
      const fresh = masteryFromAttempts(list);
      const prev = data.lessons[target];
      const p: LessonProgress = prev ?? { status: 'in_progress' as const, mastery: 0 };
      p.mastery = prev ? Math.round((0.5 * p.mastery + 0.5 * fresh) * 100) / 100 : fresh;
      data.lessons[target] = p;
    });
  },

  /**
   * 概念题批量作答留痕:一次提交里答错的题进入错题本,答对的题标记为已消除。
   * 与 recordAttempt 分开,是因为错题本的粒度是"题",不是"卷"。
   */
  recordConceptOutcome(
    lessonId: string,
    outcomes: {
      qid: string;
      correct: boolean;
      given: string;
      misconception?: string;
    }[],
  ) {
    mutate(() => {
      const now = Date.now();
      const correctCount = outcomes.filter((o) => o.correct).length;
      pushBehavior(data, 'concept_answer', {
        lessonId,
        correct: correctCount,
        wrong: outcomes.length - correctCount,
        qids: outcomes.map((o) => o.qid),
      });
      for (const o of outcomes) {
        if (o.correct) {
          const rec = data.mistakes[o.qid];
          if (rec) {
            rec.resolvedAt = now;
            rec.lastWrongAt = rec.lastWrongAt; // 保留历史错误时间,便于统计"曾经错过"
          }
          continue;
        }
        const rec: MistakeRecord = data.mistakes[o.qid] ?? {
          qid: o.qid,
          lessonId,
          wrongCount: 0,
          firstWrongAt: now,
          lastWrongAt: now,
          lastGiven: o.given,
        };
        rec.wrongCount += 1;
        rec.lastWrongAt = now;
        rec.lastGiven = o.given;
        rec.misconception = o.misconception;
        rec.lessonId = lessonId;
        rec.resolvedAt = undefined;
        data.mistakes[o.qid] = rec;
      }
    });
  },

  /** 手动清除某题的错题记录(学生确认已掌握) */
  clearMistake(qid: string) {
    mutate(() => {
      delete data.mistakes[qid];
    });
  },

  /** 未消除的错题列表(按最近错误时间倒序,排序交给调用方) */
  getOpenMistakes(): MistakeRecord[] {
    ensureLoaded();
    return Object.values(data.mistakes).filter((m) => !m.resolvedAt);
  },

  /** 手动关联"当前课程"用于掌握度归因 */
  set pendingLesson(lessonId: string | undefined) {
    (data as { pendingLesson?: string }).pendingLesson = lessonId;
  },
  get pendingLesson(): string | undefined {
    return (data as { pendingLesson?: string }).pendingLesson;
  },

  getLessonProgress(lessonId: string): LessonProgress {
    ensureLoaded();
    return data.lessons[lessonId] ?? { status: 'not_started', mastery: 0 };
  },

  getAttempts(kind: RecordKind, id: string): Attempt[] {
    ensureLoaded();
    return attemptsMap(data, kind)[id] ?? [];
  },

  /** 记录一条学习行为(埋点)。只写本机,不上传任何服务器。 */
  track(type: BehaviorType, payload: Record<string, unknown> = {}) {
    mutate(() => pushBehavior(data, type, payload));
  },

  /** 读取行为日志(按时间升序) */
  getBehaviors(): BehaviorEvent[] {
    ensureLoaded();
    return data.behaviors ?? [];
  },

  /** 重置全部学习数据 */
  resetAll() {
    mutate(() => {
      data = defaultData();
    });
  },

  /** 导出为 JSON 字符串(剔除内部临时字段) */
  exportJSON(): string {
    ensureLoaded();
    const clone = { ...data, pendingLesson: undefined };
    return JSON.stringify(clone, null, 2);
  },

  /** 导入 JSON;mode = 'replace' | 'merge' */
  importJSON(text: string, mode: 'replace' | 'merge'): { ok: boolean; error?: string } {
    try {
      const parsed = migrate(JSON.parse(text));
      if (!parsed) return { ok: false, error: '文件格式或版本不兼容' };
      mutate(() => {
        // 合并口径抽到 lib/merge.ts:教师端离线汇总与云端同步用的是同一套规则,
        // 否则「学生端看到的记录」和「教师报告里的记录」会对不上。
        data = mode === 'replace' ? parsed : mergeLearningData(data, parsed);
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: `解析失败:${e instanceof Error ? e.message : String(e)}` };
    }
  },
};

/** 浏览器端加载存储(module 初始化) */
if (typeof window !== 'undefined') {
  store.getData();
}
