import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, findUnsafeTags, safeQuestionHtml } from '../../src/lib/question-html.ts';

test('safeQuestionHtml 保留 <code> 等白名单标签,并去掉属性', () => {
  assert.equal(safeQuestionHtml('用 <code>r.text</code> 看正文'), '用 <code>r.text</code> 看正文');
  assert.equal(safeQuestionHtml('<code class="x" onclick="y()">a &lt; b</code>'), '<code>a &lt; b</code>');
  assert.equal(safeQuestionHtml('第一行<br/>第二行'), '第一行<br>第二行');
});

test('safeQuestionHtml 把历史题干里的原始标签转义成可见文本', () => {
  const headBody = safeQuestionHtml('HTML 文档里 <head> 与 <body> 通常是什么关系?');
  assert.equal(headBody, 'HTML 文档里 &lt;head&gt; 与 &lt;body&gt; 通常是什么关系?');

  const tree = safeQuestionHtml('在 HTML 树中,<div><span>价格</span></div> 里 span 与 div 的关系是?');
  assert.equal(tree, '在 HTML 树中,&lt;div&gt;&lt;span&gt;价格&lt;/span&gt;&lt;/div&gt; 里 span 与 div 的关系是?');

  const resp = safeQuestionHtml('print(r) 只显示 <Response [200]> 这样的摘要');
  assert.equal(resp, 'print(r) 只显示 &lt;Response [200]&gt; 这样的摘要');
});

test('safeQuestionHtml 不改动已转义实体与普通比较符', () => {
  assert.equal(safeQuestionHtml('把 <span> 当成标签'), '把 &lt;span&gt; 当成标签');
  assert.equal(safeQuestionHtml('<code>&lt;head&gt;</code> 与 <code>&lt;body&gt;</code>'), '<code>&lt;head&gt;</code> 与 <code>&lt;body&gt;</code>');
  assert.equal(safeQuestionHtml('1 < 2 且 3 > 2'), '1 < 2 且 3 > 2');
});

test('findUnsafeTags 报告不在白名单内的原始标签', () => {
  assert.deepEqual(findUnsafeTags('HTML 文档里 <head> 与 <body> 通常是什么关系?'), ['<head>', '<body>']);
  assert.deepEqual(findUnsafeTags('用 <code>r.text</code> 与 <strong>粗体</strong>'), []);
  assert.deepEqual(findUnsafeTags('在 HTML 树中,<div><span>价格</span></div>'), ['<div>', '<span>', '</span>', '</div>']);
});

test('escapeHtml 转义全部 HTML 特殊字符', () => {
  assert.equal(escapeHtml('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
});
