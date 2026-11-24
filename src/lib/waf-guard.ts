/**
 * 云端安全网关(WAF)误伤防护。
 *
 * 背景:组卷时 exams.paper / variants 里的题干、选项、Python 代码文本含
 * `<code>` 标签、JSON 样例 `{"data":...}`、`{{}}`、`|`、`&` 等字符,
 * 腾讯云 WAF 会把这些当成 XSS / SQLi / 模板注入特征,直接返回 403 整页 HTML,
 * 导致整场组卷失败。题库越大、平行卷越多,命中概率越高,靠清理个别字面量
 * 无法根治。
 *
 * 原理:JSON 标准允许用 `\uXXXX` 表示一个字符,服务端 JSON.parse 后**完全还原**。
 * 因此只要在**请求体层面**把字符串值里的敏感字符转成 `\uXXXX` 转义序列,
 * WAF 看到的 HTTP body 里就没有 `<script` / `{"` / `{{` / `|` 等字面特征,
 * 而服务端存进数据库的仍是原文 —— 读取端(学生渲染 / 教师预览 / 导出 / 判分)
 * 一律零改动。
 *
 * 仅作用于发往云端 REST 数据面的写请求(POST/PATCH/PUT),读请求与其它域名
 * (OAuth / LLM)不受影响。转义是纯编码变换,不改变语义、不改变字段结构。
 */

/** 需要转义的字符:覆盖 WAF 常见的 XSS / SQLi / 模板注入 / 命令注入特征。 */
const WAF_CHARS = new Set([
  '<', '>', '{', '}', '|', '&', '`', '$',
  '(', ')', ';', '=', "'", '"',
]);

/**
 * 把一个字符转成 JSON 文本里的 `\uXXXX` 转义片段(返回 6 个真实字符)。
 * 该片段写进 JSON 文本后,服务端 JSON.parse 会还原成原字符。
 * 必须在**已序列化的 JSON 文本**上替换,不能在对象层面替换
 * (否则 JSON.stringify 会把反斜杠再转义一次,变成字面 `\u003c` 文本)。
 */
function escapeChar(ch: string): string {
  return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
}

/**
 * 在 JSON 文本层面转义字符串值中的敏感字符。
 *
 * JSON 文本形如:{"prompt":"接口返回 <code>{\"data\":...}"}
 * 状态机只处理**字符串字面量内部**的字符:
 *  - 遇到反斜杠转义序列(\" \\ \n \uXXXX 等)原样保留,避免破坏 JSON 结构
 *  - 遇到敏感字符替换为 \uXXXX(仍是合法 JSON 转义,服务端解析后还原)
 *  - 结构字符({ } : , [ ] 等)在字符串外,一律不动
 */
export function escapeJsonForWaf(json: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < json.length; i += 1) {
    const ch = json[i];
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }
    // 字符串内部:处理转义序列
    if (ch === '\\') {
      // 复制反斜杠及其后的一个字符(\uXXXX 的后续 4 位会随循环原样复制)
      out += ch;
      i += 1;
      if (i < json.length) out += json[i];
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    out += WAF_CHARS.has(ch) ? escapeChar(ch) : ch;
  }
  return out;
}

/** 判断是否需要对这次请求的 body 做转义:仅云端数据面的写请求。 */
export function shouldEscape(input: RequestInfo | URL, init?: RequestInit): boolean {
  if (!init?.body || typeof init.body !== 'string') return false;
  const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (method !== 'POST' && method !== 'PATCH' && method !== 'PUT') return false;
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  // 只处理 JSON 写请求;避免误伤 FormData / 文件流式上传。
  const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  const contentType = headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('json') && typeof init.body === 'string') {
    // SDK 的 PostgREST 请求带 application/json;若确实没有但 body 是 JSON 对象文本,
    // 仍允许(以 { 或 [ 开头),避免漏掉。
    const trimmed = init.body.trimStart();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
  }
  // 只发往云端数据面:SDK 路径形如 /.cloud/database/rest[/rpc/xxx]。
  // OAuth relay(www.workbuddy.cn) / LLM 域名不发到这个前缀,不受影响。
  return /^https?:\/\//.test(url) && url.includes('/.cloud/database/rest');
}

/**
 * 包一层 fetch,对云端写请求的 JSON body 做 WAF 安全转义。
 * 用法:createWorkBuddyCloud({ ..., fetch: wafSafeFetch })
 */
export function createWafSafeFetch(base: typeof globalThis.fetch = globalThis.fetch): typeof globalThis.fetch {
  return function wafSafeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (!shouldEscape(input, init)) return base(input, init);
    const body = init!.body as string;
    const escaped = escapeJsonForWaf(body);
    return base(input, { ...init, body: escaped });
  };
}
