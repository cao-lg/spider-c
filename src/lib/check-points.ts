/**
 * 把编程题的隐藏 check 拆成独立评分点:每个顶层 assert 算一个采分点。
 * 前置的非断言行(变量准备等)并入紧随其后的断言,保证每段都能独立运行。
 * 供组卷、学生判分与题库编辑共用,避免三处算法漂移。
 */
export function splitCheckPoints(check?: string): string[] {
  if (!check?.trim()) return [];
  const points: string[] = [];
  let pending: string[] = [];
  for (const line of check.split(/\r?\n/)) {
    if (/^\s*assert\b/.test(line)) {
      const prefix = pending.length ? `${pending.join('\n')}\n` : '';
      points.push(`${prefix}${line}`);
      pending = [];
    } else if (line.trim()) {
      pending.push(line);
    }
  }
  if (pending.length) {
    if (points.length) points[points.length - 1] += `\n${pending.join('\n')}`;
    else points.push(pending.join('\n'));
  }
  return points.length > 0 ? points : [check];
}
