/**
 * 考试正式化 · 客户端规则镜像（与服务端 RPC 同口径）
 *
 * 这些规则真正在服务端 exam_start / submit_exam / exam_feedback / exam_monitor
 * 强制执行；本模块用于前端展示一致、脚本核对与单元测试，避免"服务端一套、页面另一套"。
 */

/** 是否允许开考：attempts <= maxAttempts + grantedExtra */
export function canStartAttempt(attempts: number, maxAttempts: number, grantedExtra = 0): boolean {
  const cap = Math.max(1, maxAttempts || 1) + Math.max(0, grantedExtra || 0);
  return attempts <= cap;
}

/** 及格线分数（四舍五入到分） */
export function passLine(totalScore: number, passPct = 60): number {
  return Math.round((totalScore * Math.max(0, Math.min(100, passPct))) / 100);
}

/** 是否及格 */
export function isPass(score: number, totalScore: number, passPct = 60): boolean {
  return score >= passLine(totalScore, passPct);
}

export type RevealMode = 'after_submit' | 'after_explain' | 'scheduled' | 'never';

/**
 * 逐题对错是否应对学生可见。
 * - after_submit ：交卷即可见对错(不含答案与解析)
 * - after_explain：交卷即可见对错 + 正确答案 + 解析
 * - scheduled    ：到 revealAt 才可见(未设置时间视为不可见),可见范围含答案解析
 * - never        ：永不公布
 */
export function canRevealItems(mode: RevealMode | string, revealAt: string | null | undefined, nowMs: number): boolean {
  if (mode === 'never') return false;
  if (mode === 'scheduled') {
    if (!revealAt) return false;
    const t = new Date(revealAt).getTime();
    return Number.isFinite(t) && nowMs >= t;
  }
  return true; // after_submit / after_explain 及未知值维持现状
}

/** 在逐题对错可见的前提下,是否同时公布正确答案与解析(与服务端 exam_feedback 同口径) */
export function canRevealExplanation(mode: RevealMode | string, revealAt: string | null | undefined, nowMs: number): boolean {
  if (mode === 'after_explain') return true;
  if (mode === 'scheduled') return canRevealItems(mode, revealAt, nowMs);
  return false;
}

/** 公布时机可读文案（学生端 / 教师端共用） */
export function revealText(mode: RevealMode | string, revealAt?: string | null): string {
  if (mode === 'never') return '暂不公布(只给分)';
  if (mode === 'scheduled') {
    if (!revealAt) return '解析按教师设定时间公布';
    return `解析将于 ${new Date(revealAt).toLocaleString('zh-CN')} 公布`;
  }
  if (mode === 'after_explain') return '交卷后公布对错与解析';
  return '交卷后只公布对错(不含解析)';
}

/**
 * 监考"需留意"判定：切屏(tabSwitches 或 focusLoss)>=3，或超过 60 秒无心跳。
 * 仅作答中有效；这是关注提示，不是违规认定。
 */
export function needsAttention(args: {
  status: string;
  tabSwitches: number;
  focusLoss: number;
  lastSeenAt: string;
  nowMs: number;
}): boolean {
  if (args.status !== 'in_progress') return false;
  if (args.tabSwitches >= 3 || args.focusLoss >= 3) return true;
  const seen = new Date(args.lastSeenAt).getTime();
  return Number.isFinite(seen) && args.nowMs - seen > 60_000;
}
