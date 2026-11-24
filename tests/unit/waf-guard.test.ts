import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeJsonForWaf } from '../../src/lib/waf-guard.ts';

/** 模拟服务端 JSON.parse:转义片段还原为原字符 */
function roundTrip(value: unknown): unknown {
  const json = JSON.stringify(value);
  const escaped = escapeJsonForWaf(json);
  return JSON.parse(escaped);
}

test('转义后仍是合法 JSON,且解析后与原文逐字节一致', () => {
  const payload = {
    paper: [
      {
        id: 'q-1',
        prompt: '接口返回 {"data": {"list": [{"id": 1}]}};用 <code>obj["data"]</code> 取值',
        options: ['a | b & c', "it's fine", 'f"string"'],
        check: 'assert "{{x}}" not in s\nassert f({1: 2}) == 2',
        starter: 'marker = "<script"',
      },
    ],
    plain: 42,
    flag: true,
    nil: null,
  };
  assert.deepEqual(roundTrip(payload), payload);
});

test('WAF 敏感字面量在转义后的 HTTP body 中不再出现(仅检查字符串值内部)', () => {
  const payload = { text: '<script>alert(1)</script> {"a":1} {{x}} a|b && c `cmd` $var (x);y=z' };
  const body = escapeJsonForWaf(JSON.stringify(payload));
  // 取字符串值部分(去掉外层结构 {"text":" 与 "}),里面不应残留敏感字面量
  const valuePart = body.slice('{"text":"'.length, -'"}'.length);
  for (const literal of ['<script', 'alert(', '{"', '{{', '|b', '&&', '`cmd`', '$var', '(x);']) {
    assert.ok(!valuePart.includes(literal), `字符串值内不应含字面量: ${literal}`);
  }
  // 但服务端解析后原文完整保留
  assert.equal(JSON.parse(body).text, payload.text);
});

test('转义不破坏 JSON 结构:字符串外的括号、冒号、逗号原样', () => {
  const body = escapeJsonForWaf(JSON.stringify({ a: [1, 2], b: { c: 'x<y' } }));
  assert.ok(body.startsWith('{"a":[1,2],"b":{"c":"x'));
  assert.ok(body.endsWith('"}}'));
  assert.deepEqual(JSON.parse(body), { a: [1, 2], b: { c: 'x<y' } });
});

test('已含反斜杠转义序列的文本不被二次破坏', () => {
  const value = { s: '路径 C:\\temp\\new 与换行 \n 制表 \t 以及 \"引号\"' };
  assert.deepEqual(roundTrip(value), value);
});

test('真实题库组卷请求体经转义后可无损还原', async () => {
  const { buildVariants } = await import('../../src/lib/exam-data.ts');
  const plan = { choice: 20, truefalse: 10, multi: 5, fill: 5, short: 0, code: 2 };
  const pts = { choice: 1, truefalse: 1, multi: 2, fill: 2, short: 10, code: 25 };
  const built = buildVariants('', 42, 1, plan, 3, pts);
  const payload = { paper: built.variants[0].paper, variants: built.variants, objective: built.objective };
  const body = escapeJsonForWaf(JSON.stringify(payload));
  assert.deepEqual(JSON.parse(body), payload, '服务端解析后必须与原始试卷完全一致');
  // 确认敏感特征确实被消除
  assert.ok(!body.includes('<code>'), 'body 中不应出现 <code> 字面量');
  assert.ok(!body.includes('{{'), 'body 中不应出现 {{ 字面量');
});

test('仅对云端数据面写请求转义:读请求/OAuth/LLM 不受影响', async () => {
  const { shouldEscape } = await import('../../src/lib/waf-guard.ts');
  const endpoint = 'https://crawler-course.app.workbuddy.host';
  const dbWrite = `${endpoint}/.cloud/database/rest/exams`;
  const dbRpc = `${endpoint}/.cloud/database/rest/rpc/exam_start`;
  const body = JSON.stringify({ x: '<y>' });

  assert.equal(shouldEscape(dbWrite, { method: 'POST', body, headers: { 'content-type': 'application/json' } }), true);
  assert.equal(shouldEscape(dbRpc, { method: 'POST', body, headers: { 'content-type': 'application/json' } }), true);
  assert.equal(shouldEscape(`${endpoint}/.cloud/database/rest/exams`, { method: 'PATCH', body }), true);
  // 读请求无 body
  assert.equal(shouldEscape(`${endpoint}/.cloud/database/rest/exams?select=*`, { method: 'GET' }), false);
  // OAuth / LLM 域名
  assert.equal(shouldEscape('https://www.workbuddy.cn/v2/as/genie-baas/oauth/token', { method: 'POST', body }), false);
  assert.equal(shouldEscape(`${endpoint}/.cloud/llm/chat/completions`, { method: 'POST', body }), false);
});
