/**
 * 考试答题用代码编辑器（CodeMirror 6 + Python 语法）。
 *
 * 为什么把它单独抽出来而不是复用 code-editor.ts:
 *  - exam 页面需要「撑满右侧答题区」的编辑器，CodeMirror 自身处理滚动、行号、
 *    括号匹配、自动缩进、撤销栈与中文输入法，行为比自绘高亮层稳定；
 *  - 答题守卫会拦截文档级 copy/paste/selectstart，编辑器只需暴露 getValue/setValue，
 *    由 exam-client 统一对接判分与心跳备份。
 */
import { basicSetup } from 'codemirror';
import { EditorView, keymap } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { python } from '@codemirror/lang-python';
import { indentUnit } from '@codemirror/language';
import { indentWithTab } from '@codemirror/commands';

export interface ExamCodeEditorOptions {
  /** 宿主容器（.exam-code-editor-host） */
  parent: HTMLElement;
  value: string;
  label?: string;
  /** 文档内容变化（用于刷新"已作答"标识） */
  onChange?: () => void;
  /** Ctrl/Cmd + Enter 触发"运行并判分" */
  onRun?: () => void;
}

export interface ExamCodeEditor {
  getValue(): string;
  setValue(v: string): void;
  focus(): void;
  /** 容器由隐藏变可见后重新测量（避免在 hidden fieldset 里初始化时尺寸为 0） */
  refresh(): void;
  destroy(): void;
}

const examCodeTheme = EditorView.theme({
  '&': {
    height: '100%',
    fontSize: '14px',
    backgroundColor: 'var(--surface)',
    color: 'var(--text)',
  },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    lineHeight: '1.65',
    overflow: 'auto',
  },
  '.cm-content': {
    padding: '0.5rem 0',
    caretColor: 'var(--primary)',
  },
  '.cm-line': {
    padding: '0 0.75rem 0 0.5rem',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--surface-2)',
    color: 'var(--text-3)',
    border: 'none',
    borderRight: '1px solid var(--border)',
  },
  '.cm-activeLine': {
    backgroundColor: 'color-mix(in srgb, var(--primary) 6%, transparent)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'color-mix(in srgb, var(--primary) 9%, transparent)',
    color: 'var(--text-2)',
  },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': {
    backgroundColor: 'color-mix(in srgb, var(--primary) 22%, transparent)',
  },
  '.cm-matchingBracket': {
    backgroundColor: 'color-mix(in srgb, var(--success) 20%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--success) 55%, transparent)',
  },
  '.cm-tooltip': {
    border: '1px solid var(--border)',
    borderRadius: '6px',
    backgroundColor: 'var(--surface)',
    color: 'var(--text)',
  },
});

export function createExamCodeEditor(opts: ExamCodeEditorOptions): ExamCodeEditor {
  const view = new EditorView({
    parent: opts.parent,
    state: EditorState.create({
      doc: opts.value,
      extensions: [
        basicSetup,
        python(),
        EditorState.tabSize.of(4),
        indentUnit.of('    '),
        examCodeTheme,
        EditorView.contentAttributes.of({
          'aria-label': opts.label ?? 'Python 代码编辑器',
          spellcheck: 'false',
          autocapitalize: 'off',
          autocomplete: 'off',
        }),
        keymap.of([{ key: 'Mod-Enter', run: () => { opts.onRun?.(); return true; } }]),
        keymap.of([indentWithTab]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) opts.onChange?.();
        }),
      ],
    }),
  });

  return {
    getValue: () => view.state.doc.toString(),
    setValue: (v: string) => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: v } });
    },
    focus: () => view.focus(),
    refresh: () => view.requestMeasure(),
    destroy: () => view.destroy(),
  };
}
