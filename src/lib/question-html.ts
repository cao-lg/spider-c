/**
 * 题库富文本的安全渲染。
 *
 * 题库(prompt / options / explanation / optionFeedback)允许极少量展示标签(如 <code>),
 * 其余内容一律按纯文本显示。历史数据与教师手工录入里出现过未转义的
 * `<head>`、`<div><span>价格</span></div>`、`<Response [200]>`、`<span>`,
 * 直接被 innerHTML 解析后会消失,学生看到的题干就成了「HTML 文档里 与 通常是什么关系?」。
 *
 * 这里统一做白名单过滤:
 * - 白名单标签去掉全部属性后保留(只留标签本身);
 * - 其余形如标签的片段一律转义成可见文本,旧快照也能立即正确显示;
 * - 文本节点原样保留(数据源里已写成 &lt; &gt; 的实体会正常渲染)。
 */
export const RICH_TAGS = ['code', 'b', 'strong', 'em', 'i', 'br', 'sub', 'sup', 'pre', 'kbd', 'mark'] as const;
const ALLOWED = new Set<string>(RICH_TAGS);
/** 匹配一个完整的「像 HTML 标签」的片段,例如 <head>、</div>、<a href="x">。 */
const TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9]*(?:\s[^<>]*)?\/?>/g;
const TAG_PARTS_RE = /^<(\/?)([a-zA-Z][a-zA-Z0-9]*)(?:\s[^<>]*)?(\/?)>$/;

export function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 把题库富文本转成可安全写入 innerHTML 的 HTML 片段。 */
export function safeQuestionHtml(value: string): string {
  const raw = String(value ?? '');
  return raw.replace(TAG_RE, (tag) => {
    const parts = TAG_PARTS_RE.exec(tag);
    if (!parts) return escapeHtml(tag);
    const name = parts[2].toLowerCase();
    if (!ALLOWED.has(name)) return escapeHtml(tag);
    if (parts[1]) return `</${name}>`;
    return name === 'br' ? '<br>' : `<${name}>`;
  });
}

/** 找出文本里不在白名单内的「原始标签」,供构建期校验与单测使用。 */
export function findUnsafeTags(value: string): string[] {
  const raw = String(value ?? '');
  const found: string[] = [];
  for (const match of raw.matchAll(TAG_RE)) {
    const parts = TAG_PARTS_RE.exec(match[0]);
    if (!parts) continue;
    const name = parts[2].toLowerCase();
    if (!ALLOWED.has(name)) found.push(match[0]);
  }
  return found;
}
