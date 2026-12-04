/**
 * 题目难度分档 —— 三档「基础 / 进阶 / 挑战」。
 *
 * 这是**先验估计**,不是实测难度系数(p 值)。在没有学生作答数据之前,
 * 只能用「认知层级 × 作答方式」这两个可核对的维度推断:
 *
 *   难度分 = 作答方式基础分 + 认知层级偏移
 *     truefalse 1 / choice 1 / fill 2 / multi 3 / short 3 / code 4
 *     remember 0 / understand +1 / apply +2 / analyze +3
 *     总分 ≤2 → 基础;3–4 → 进阶;≥5 → 挑战
 *
 * 为什么这样定(而不是直接拿 Bloom 层级当难度):
 *  - 同样标 `understand`,判断题只要认出一个说法对不对,编程题却要写出可运行的代码,
 *    认知层级相同但难度差得远,作答方式必须参与计算;
 *  - 反过来,同样是单选,"analyze" 的题要逐项比对,比 "remember" 的题明显更难,
 *    所以层级偏移也要参与。
 * 两条维度都单调:同题型内层级越高不会更简单,同层级内作答负担越重不会更简单。
 *
 * 局限:这是判断,不是测量。等阶段 4 有了真实作答数据(答对率、区分度),
 * 应当用实测值覆盖本模块的估计,并保留人工改判入口(题库管理页可改)。
 */

export type Difficulty = 1 | 2 | 3;

export const DIFFICULTY_LABELS: Record<Difficulty, string> = {
  1: '基础',
  2: '进阶',
  3: '挑战',
};

/** 三档在卷面中的目标配比(基础 / 进阶 / 挑战) */
export const DIFFICULTY_RATIO: Record<Difficulty, number> = { 1: 0.25, 2: 0.5, 3: 0.25 };

/** 教师端显示的短标签,如「进阶」 */
export function difficultyLabel(value: number | null | undefined): string {
  if (value === 1 || value === 2 || value === 3) return DIFFICULTY_LABELS[value];
  return '未标';
}

/** 作答方式基础分:越需要"自己产出"越高 */
const TYPE_BASE: Record<string, number> = {
  truefalse: 1,
  choice: 1,
  fill: 2,
  multi: 3,
  short: 3,
  code: 4,
};

/** 认知层级偏移:越需要迁移和分析越高 */
const LEVEL_OFFSET: Record<string, number> = {
  remember: 0,
  understand: 1,
  apply: 2,
  analyze: 3,
};

export interface DifficultyEstimate {
  difficulty: Difficulty;
  /** 原始分,便于解释与调参 */
  score: number;
  /** 一句人能看懂的理由,如「多选 + 应用」 */
  reason: string;
}

const LEVEL_CN: Record<string, string> = {
  remember: '记忆',
  understand: '理解',
  apply: '应用',
  analyze: '分析',
};

const TYPE_CN: Record<string, string> = {
  truefalse: '判断',
  choice: '单选',
  fill: '填空',
  multi: '多选',
  short: '简答',
  code: '编程',
};

/**
 * 估算一道题的难度。缺 level 时按 understand 处理并标注,不静默给最低档。
 */
export function estimateDifficulty(q: { type?: string | null; level?: string | null }): DifficultyEstimate {
  const type = String(q.type ?? '');
  const level = String(q.level ?? '');
  const base = TYPE_BASE[type];
  if (base === undefined) throw new Error(`未知题型无法估难度:${type}`);
  const hasLevel = LEVEL_OFFSET[level] !== undefined;
  const offset = hasLevel ? LEVEL_OFFSET[level] : LEVEL_OFFSET.understand;
  const score = base + offset;
  const difficulty: Difficulty = score <= 2 ? 1 : score <= 4 ? 2 : 3;
  const reason = `${TYPE_CN[type]} + ${hasLevel ? LEVEL_CN[level] : '理解(未标层级)'}`;
  return { difficulty, score, reason };
}

export type DifficultyMix = Record<Difficulty, number>;

export function emptyMix(): DifficultyMix {
  return { 1: 0, 2: 0, 3: 0 };
}

/** 统计一组题的难度分布 */
export function difficultyMix(list: { type?: string | null; level?: string | null }[]): DifficultyMix {
  const mix = emptyMix();
  for (const q of list) mix[estimateDifficulty(q).difficulty] += 1;
  return mix;
}

/** 「基础 12 · 进阶 28 · 挑战 9」 */
export function formatMix(mix: DifficultyMix): string {
  return (['1', '2', '3'] as const)
    .map((k) => `${DIFFICULTY_LABELS[Number(k) as Difficulty]} ${mix[Number(k) as Difficulty] ?? 0}`)
    .join(' · ');
}

/**
 * 从一个题型的题量与各档可用量,算出三档配额(最大余数 + 容量上限)。
 * 与 `exam_build_variants` 内的分配逻辑保持一致,仅用于教师端提示与单测。
 *
 * @param count      该题型要出的题数
 * @param capacity   该题型三档各自可用题数(已按可重复次数折算)
 */
export function difficultyQuota(count: number, capacity: DifficultyMix): DifficultyMix {
  const quota = emptyMix();
  if (count <= 0) return quota;
  let left = count;
  // 先按比例铺底,不超过容量
  for (const key of [1, 2, 3] as const) {
    const ideal = Math.floor(count * DIFFICULTY_RATIO[key]);
    quota[key] = Math.min(ideal, capacity[key]);
    left -= quota[key];
  }
  // 余数按「离目标比例最远、且还有容量」的顺序补齐
  while (left > 0) {
    let pick: Difficulty | 0 = 0;
    let bestNeed = -Infinity;
    let bestRoom = -1;
    for (const key of [1, 2, 3] as const) {
      const room = capacity[key] - quota[key];
      if (room <= 0) continue;
      const need = count * DIFFICULTY_RATIO[key] - quota[key];
      if (need > bestNeed || (need === bestNeed && room > bestRoom)) {
        bestNeed = need;
        bestRoom = room;
        pick = key;
      }
    }
    if (!pick) break; // 三档容量都不够,剩下的留空,由调用方处理
    quota[pick] += 1;
    left -= 1;
  }
  return quota;
}
