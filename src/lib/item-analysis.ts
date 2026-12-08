/**
 * 实测题目分析口径 —— 正确率(p 值) / 区分度(D 值)。
 *
 * 与 `docs/exam-item-analysis.sql` 一一对应,改动阈值时要同时改 SQL 和这里的
 * 常量(单测里有一条漂移守卫会检查 SQL 文本)。
 *
 *   p 值 = 平均得分率(越高越容易),n ≥ 10 才显示;
 *   D 值 = 总分前 27% 学生的平均得分率 − 后 27% 学生的平均得分率,
 *          n ≥ 20 才计算,否则宁可不报;
 *   p → 难度:p ≥ 0.75 基础 / 0.40 ≤ p < 0.75 进阶 / p < 0.40 挑战。
 *
 * 这是**测量**,与 `difficulty.ts` 里的先验规则不是一回事:
 * 先验回答"这道题大概多难",实测回答"这批学生做出来有多难"。
 * 样本不足时实测值不可信,界面必须显示"样本不足"而不是一个看似精确的数字。
 */
import type { Difficulty } from './difficulty';

export const MIN_N_P = 10;
export const MIN_N_D = 20;
export const P_BASE = 0.75;
export const P_ADVANCED = 0.40;
export const D_TOP_RATIO = 0.27;

export interface ItemStat {
  id: string;
  type: string;
  unitId: string | null;
  difficulty: number | null;
  manualDifficulty: number | null;
  /** prior / measured / manual */
  source: string | null;
  n: number;
  p: number | null;
  fullRate: number | null;
  d: number | null;
  examCount: number;
  suggest: Difficulty | null;
  prompt: string;
}

/** p 值映射成三档难度,方向与先验规则相反(p 越高越容易) */
export function pToDifficulty(p: number): Difficulty {
  if (!Number.isFinite(p)) return 2;
  return p >= P_BASE ? 1 : p >= P_ADVANCED ? 2 : 3;
}

export function pReady(n: number): boolean {
  return n >= MIN_N_P;
}

/** D 值在样本不足时不能计算,返回 false 让界面显示"样本不足" */
export function dReady(n: number): boolean {
  return n >= MIN_N_D;
}

/** D 值的教育测量常用判读口径 */
export function discriminationLabel(d: number | null | undefined): string {
  if (d == null || !Number.isFinite(d)) return '样本不足';
  if (d >= 0.4) return '很好';
  if (d >= 0.3) return '良好';
  if (d >= 0.2) return '尚可';
  return '偏低';
}

export function formatRate(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${Math.round(value * 100)}%`;
}

export function formatD(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return value.toFixed(2);
}

export const SOURCE_LABEL: Record<string, string> = {
  prior: '先验',
  measured: '实测',
  manual: '人工',
};
