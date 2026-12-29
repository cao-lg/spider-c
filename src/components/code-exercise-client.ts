// 爬虫学堂 · <py-code-exercise> 自定义元素
// 在 CodeRunner 基础上加入自动判题:
// 学生代码运行后,自动追加隐藏的校验代码;校验通过打印 PASS 标记并计分。

import type { RecordKind } from '../lib/types';
import { buildAttempt } from '../lib/scoring';
import { store } from '../lib/store';
import { runPython, type OutputChunk } from './runner-runtime';
import { createCodeEditor, type CodeEditor } from './code-editor';

const PASS_MARK = '__GRADE__PASS';
const FAIL_MARK = '__GRADE__FAIL:';

/**
 * 防硬编码的 Python 前缀校验。
 * 学生源码以 JSON 字符串注入 __STUDENT_SRC__,规则注入 __GUARD_RULES__。
 * 用 ast 检查:凡是 guard 声明的变量,必须至少有一处赋值右值来自规则的
 * 属性/函数(如 r.status_code、soup.select);若全部是字面量/凭空构造则判失败。
 * 这样"写死 status=200""伪造 rows=[...]"都无法蒙混过关。
 * 无 guard 规则时本段为空操作,不影响原有判分。
 */
const GUARD_PY_DEF = `
import ast as _ce_ast, json as _ce_json
def _ce_anti_hardcode(src, rules):
    if not rules:
        return
    try:
        tree = _ce_ast.parse(src)
    except SyntaxError:
        return  # 语法错误交给正常执行流程去报错,不在此误判
    assigns = {}
    for node in _ce_ast.walk(tree):
        if isinstance(node, _ce_ast.Assign):
            for tgt in node.targets:
                if isinstance(tgt, _ce_ast.Name):
                    assigns.setdefault(tgt.id, []).append(node.value)
        elif isinstance(node, _ce_ast.AugAssign) and isinstance(node.target, _ce_ast.Name):
            assigns.setdefault(node.target.id, []).append(node.value)
        elif isinstance(node, _ce_ast.AnnAssign) and isinstance(node.target, _ce_ast.Name):
            assigns.setdefault(node.target.id, []).append(node.value)
    for var, allowed in rules.items():
        vals = assigns.get(var, [])
        ok = False
        for value in vals:
            names = set()
            for n in _ce_ast.walk(value):
                if isinstance(n, _ce_ast.Attribute):
                    names.add(n.attr)
                elif isinstance(n, _ce_ast.Call):
                    if isinstance(n.func, _ce_ast.Name):
                        names.add(n.func.id)
                    elif isinstance(n.func, _ce_ast.Attribute):
                        names.add(n.func.attr)
            if any(a in names for a in allowed):
                ok = True
                break
        if not ok:
            raise AssertionError(
                "变量 " + var + " 必须真实获取(应通过 " + "/".join(allowed) +
                " 得到),不能写死固定值或凭空构造"
            )
`;

class PyCodeExercise extends HTMLElement {
  /** 题目 id。不能叫 id:会遮蔽 HTMLElement.id */
  private exerciseId = '';
  /** 卡片标题。注意不能叫 title:会遮蔽 HTMLElement.title 属性 */
  private heading = '代码练习';
  /** 完整题干(HTML,显示在代码区外,不含参考答案) */
  private question = '';
  private starter = '';
  private check = '';
  private hint = '';
  private hintSteps: string[] = [];
  private explanation = '';
  private guard: Record<string, string[]> = {};
  private skills: string[] = [];
  private maxScore = 10;
  private recordKey: RecordKind = 'exercise';
  private lessonId = '';
  /** starter 中 # TODO 占位符的初始数量(检测学生是否动过手) */
  private starterTodoCount = 0;

  private editor!: CodeEditor;
  private runBtn!: HTMLButtonElement;
  private resetBtn!: HTMLButtonElement;
  private consoleEl!: HTMLElement;
  private statusEl!: HTMLElement;
  private feedbackEl!: HTMLElement;

  connectedCallback() {
    if (this.dataset.built) return;
    this.dataset.built = '1';
    this.readConfig();
    this.build();
  }

  private readConfig() {
    const attr = (k: string) => this.getAttribute(k) ?? '';
    this.exerciseId = attr('data-id');
    this.heading = attr('data-title') || '代码练习';
    this.question = this.decode(attr('data-question'));
    this.starter = this.decode(attr('data-starter'));
    this.check = this.decode(attr('data-check'));
    this.hint = this.decode(attr('data-hint'));
    this.explanation = this.decode(attr('data-explanation'));
    try {
      const g = JSON.parse(attr('data-guard') || '{}');
      this.guard = g && typeof g === 'object' && !Array.isArray(g) ? g : {};
    } catch {
      this.guard = {};
    }
    const stepsRaw = this.decode(attr('data-hint-steps') || '[]');
    try {
      this.hintSteps = Array.isArray(stepsRaw) ? stepsRaw.filter((s) => typeof s === 'string') : [];
    } catch {
      this.hintSteps = [];
    }
    this.skills = (this.getAttribute('data-skills') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    this.maxScore = parseInt(attr('data-max-score') || '10', 10) || 10;
    this.recordKey = (attr('data-record-key') as RecordKind) || 'exercise';
    this.lessonId = attr('data-lesson');
    this.starterTodoCount = (this.starter.match(/#\s*TODO\b/g) ?? []).length;
  }

  private decode(s: string): string {
    try {
      return JSON.parse(s);
    } catch {
      return s;
    }
  }

  private build() {
    this.innerHTML = '';

    const root = document.createElement('div');
    root.className = 'code-exercise';

    // 头部
    const head = document.createElement('div');
    head.className = 'code-exercise-head';
    const titleEl = document.createElement('span');
    titleEl.className = 'code-exercise-title';
    titleEl.textContent = this.heading;
    head.appendChild(titleEl);
    const scoreTag = document.createElement('span');
    scoreTag.className = 'code-exercise-score';
    scoreTag.textContent = `通过得 ${this.maxScore} 分`;
    head.appendChild(scoreTag);
    root.appendChild(head);

    // 题干区(代码区外,完整题目说明;不包含答案)
    if (this.question) {
      const q = document.createElement('div');
      q.className = 'ce-question';
      q.innerHTML = this.question;
      root.appendChild(q);
    }

    // 任务前提示:刻意练习引导
    if (this.starterTodoCount > 0) {
      const prompt = document.createElement('div');
      prompt.className = 'ce-prompt';
      prompt.innerHTML =
        `<strong>🎯 学习节奏</strong>:` +
        `① 先想清楚思路 → ② 填入 <code># TODO</code> 处 → ③ 点击「运行并判题」`;
      root.appendChild(prompt);
    }

    // 运行器外壳
    const runner = document.createElement('div');
    runner.className = 'py-runner';

    const rhead = document.createElement('div');
    rhead.className = 'py-runner-head';
    const rtitle = document.createElement('span');
    rtitle.className = 'py-runner-title';
    rtitle.textContent = '编写你的代码,然后点「运行并判题」';
    rhead.appendChild(rtitle);
    const actions = document.createElement('div');
    actions.className = 'py-runner-actions';
    this.resetBtn = document.createElement('button');
    this.resetBtn.className = 'btn sm py-runner-reset';
    this.resetBtn.textContent = '重置';
    actions.appendChild(this.resetBtn);
    this.runBtn = document.createElement('button');
    this.runBtn.className = 'btn primary sm py-runner-run';
    this.runBtn.textContent = '▶ 运行并判题';
    actions.appendChild(this.runBtn);
    rhead.appendChild(actions);
    runner.appendChild(rhead);

    this.editor = createCodeEditor({
      value: this.starter,
      label: `${this.heading} 代码编辑器`,
      onRun: () => void this.run(),
      minRows: 6,
      // 以题目 id 为键持久化草稿:刷新/重登自动恢复学生已写代码
      draftKey: `exercise:${this.exerciseId}`,
    });
    runner.appendChild(this.editor.element);

    this.consoleEl = document.createElement('div');
    this.consoleEl.className = 'py-runner-console';
    this.consoleEl.style.display = 'none';
    runner.appendChild(this.consoleEl);

    this.statusEl = document.createElement('div');
    this.statusEl.className = 'py-runner-status';
    this.statusEl.textContent = '完成练习后点击「运行并判题」自动评分。';
    runner.appendChild(this.statusEl);

    root.appendChild(runner);

    // 反馈区
    this.feedbackEl = document.createElement('div');
    this.feedbackEl.className = 'code-exercise-feedback';
    this.feedbackEl.hidden = true;
    root.appendChild(this.feedbackEl);

    this.appendChild(root);
    this.bind();
  }

  private bind() {
    this.runBtn.addEventListener('click', () => void this.run());
    this.resetBtn.addEventListener('click', () => {
      this.editor.setValue(this.starter);
      this.editor.clearDraft(); // 彻底清除该题草稿,重置后刷新也不会回退到旧草稿
      this.consoleEl.style.display = 'none';
      this.consoleEl.textContent = '';
      this.statusEl.textContent = '已重置为初始代码。';
      this.feedbackEl.hidden = true;
    });
  }

  private log(text: string, isError = false) {
    this.consoleEl.style.display = 'block';
    const line = document.createElement('div');
    if (isError) line.className = 'err';
    line.textContent = text;
    this.consoleEl.appendChild(line);
    this.consoleEl.scrollTop = this.consoleEl.scrollHeight;
  }

  private setStatus(t: string) {
    this.statusEl.textContent = t;
  }

  private showFeedback(kind: 'pass' | 'fail' | 'error', title: string, detail: string) {
    this.feedbackEl.hidden = false;
    this.feedbackEl.className = `code-exercise-feedback ${kind}`;
    this.feedbackEl.innerHTML = '';
    const h = document.createElement('strong');
    h.textContent = title;
    this.feedbackEl.appendChild(h);
    const d = document.createElement('div');
    d.className = 'ce-detail';
    d.textContent = detail;
    this.feedbackEl.appendChild(d);

    // 分步提示(优先)或单条提示
    const steps = this.hintSteps.length > 0 ? this.hintSteps : (this.hint ? [this.hint] : []);
    if (steps.length > 0 && kind !== 'pass') {
      const hintBox = document.createElement('div');
      hintBox.className = 'ce-hint-box';
      const label = document.createElement('div');
      label.className = 'ce-hint-label';
      label.textContent = '💡 提示(按顺序思考,不要急于看完整答案)';
      hintBox.appendChild(label);
      const ol = document.createElement('ol');
      ol.className = 'ce-hint-steps';
      steps.forEach((step, i) => {
        const li = document.createElement('li');
        li.textContent = step;
        li.dataset.idx = String(i);
        // 前 1 步自动展开;其余折叠
        li.classList.add('ce-hint-step');
        if (i > 0) li.classList.add('ce-hint-collapsed');
        const btn = document.createElement('button');
        btn.className = 'btn xs ce-hint-reveal';
        btn.textContent = i === 0 ? '查看' : `展开第 ${i + 1} 步`;
        btn.addEventListener('click', () => {
          li.classList.remove('ce-hint-collapsed');
          btn.disabled = true;
          btn.textContent = '已展开';
        });
        li.appendChild(btn);
        ol.appendChild(li);
      });
      hintBox.appendChild(ol);
      this.feedbackEl.appendChild(hintBox);
    }

    if (this.explanation && kind === 'pass') {
      const ex = document.createElement('div');
      ex.className = 'ce-explanation';
      const label = document.createElement('strong');
      label.textContent = '🎉 解题思路';
      ex.appendChild(label);
      const txt = document.createElement('p');
      txt.textContent = this.explanation;
      ex.appendChild(txt);
      this.feedbackEl.appendChild(ex);
    }

    this.feedbackEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  private async run() {
    const student = this.editor.getValue();
    // 防硬编码:注入学生源码与规则(JSON 字符串,Python 兼容其转义),AST 校验放在最前面。
    // 校验失败抛 AssertionError,由下方 except 统一打印为 __GRADE__FAIL。
    const hasGuard = Object.keys(this.guard).length > 0;
    // 函数定义与数据注入放在学生代码前(仅定义,不执行校验);校验调用放进 try 内,
    // 这样硬编码被拦截时会打印 __GRADE__FAIL,走"未通过"反馈而非"运行出错"。
    const guardPrefix = hasGuard
      ? `${GUARD_PY_DEF}\n` +
        `__STUDENT_SRC__ = ${JSON.stringify(student)}\n` +
        `__GUARD_RULES__ = ${JSON.stringify(JSON.stringify(this.guard))}\n`
      : '';
    const guardCall = hasGuard ? '    _ce_anti_hardcode(__STUDENT_SRC__, _ce_json.loads(__GUARD_RULES__))\n' : '';
    const full = `${guardPrefix}${student}\n\n# ==== 自动判题(隐藏) ====\ntry:\n${guardCall}    ${this.check
      .split('\n')
      .join('\n    ')}\n    print("${PASS_MARK}")\nexcept Exception as __ce_err__:\n    print("${FAIL_MARK}", __ce_err__)`;

    this.runBtn.disabled = true;
    this.resetBtn.disabled = true;
    this.consoleEl.style.display = 'block';
    this.consoleEl.textContent = '';
    this.feedbackEl.hidden = true;
    this.setStatus('运行中…');

    // 用对象持有,避免 TS 在闭包赋值后仍把变量收窄为 null
    const grade: { current: { pass: boolean; message: string } | null } = { current: null };
    const start = performance.now();

    const result = await runPython(full, {
      onStatus: (s) => this.setStatus(s),
      onOutput: (c: OutputChunk) => {
        this.log(c.text, c.isError);
        if (!c.isError) {
          if (c.text.includes(PASS_MARK)) grade.current = { pass: true, message: '' };
          const failIdx = c.text.indexOf(FAIL_MARK);
          if (failIdx >= 0) {
            grade.current = { pass: false, message: c.text.slice(failIdx + FAIL_MARK.length).trim() };
          }
        }
      },
    });

    this.runBtn.disabled = false;
    this.resetBtn.disabled = false;

    store.track('code_run', {
      lesson: this.lessonId,
      id: this.exerciseId,
      ok: result.ok && !!grade.current?.pass,
      kind: result.ok ? 'grade' : 'error',
      durationMs: Math.round(performance.now() - start),
    });

    if (!result.ok) {
      this.setStatus('✘ 代码运行出错,请检查后重试');
      this.showFeedback('error', '运行出错', result.error ?? '未知错误');
      return;
    }

    if (grade.current?.pass) {
      const attempt = buildAttempt(this.maxScore, this.maxScore, { passed: true });
      store.recordAttempt(this.recordKey, this.exerciseId, attempt, this.skills);
      if (this.lessonId) store.recordLessonCompleted(this.lessonId);
      this.setStatus(`✔ 通过!用时 ${((performance.now() - start) / 1000).toFixed(1)} 秒,获得 ${this.maxScore} 分`);
      this.showFeedback('pass', `✔ 通过,获得 ${this.maxScore} 分`, '全部校验用例通过。');
    } else if (grade.current) {
      const attempt = buildAttempt(0, this.maxScore, { passed: false });
      store.recordAttempt(this.recordKey, this.exerciseId, attempt, this.skills);
      this.setStatus('✘ 未通过校验,请检查输出与要求');
      this.showFeedback('fail', '✘ 未通过', grade.current.message || '校验未通过,请对照题目要求检查。');
    } else {
      this.setStatus('⚠ 未检测到自动判题标记,请确认代码执行了完整流程');
      this.showFeedback('fail', '⚠ 无法自动判定', '校验代码未能执行完成,请检查是否有异常或死循环。');
    }
  }
}

customElements.define('py-code-exercise', PyCodeExercise);
