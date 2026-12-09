import { createEffect, onCleanup, untrack } from "solid-js";
import { createSourceModel, monaco, sourceEditorOptions } from "./monaco";
import { sourceLanguage } from "./source-language";

/** Where to put the cursor when a file opens: a position, or none to return to the file's last view. */
export type SourceReveal = { line?: number; column?: number; length?: number; focus: boolean };
export function SourceText(props: {
  path: string;
  /** Identifies the file across repositories; its view state is kept under this key. Defaults to the path. */
  viewKey?: string;
  /** Cursor and scroll per file for this session, owned by the caller so they outlive this editor. */
  viewStates?: Map<string, unknown>;
  value: string;
  readonly: boolean;
  /** Shown by Monaco when the user types into a read-only editor. */
  readOnlyMessage?: string;
  reveal?: SourceReveal;
  onInput: (value: string) => void;
  onSave: () => void;
  onPosition: (line: number, column: number) => void;
}) {
  // oxlint-disable-next-line no-unassigned-vars -- Solid assigns this binding through the JSX ref attribute.
  let container!: HTMLDivElement;
  let code: monaco.editor.IStandaloneCodeEditor | undefined, model: monaco.editor.ITextModel | undefined;
  let key = "",
    viewStates: Map<string, unknown> | undefined,
    reveal: SourceReveal | undefined,
    synchronizing = false;
  const subscriptions: monaco.IDisposable[] = [];
  const keepView = () => {
    const state = code?.saveViewState();
    if (key && state) viewStates?.set(key, state);
  };
  createEffect(
    () => ({
      path: props.path,
      key: props.viewKey ?? props.path,
      viewStates: props.viewStates,
      value: props.value,
      readonly: props.readonly,
      readOnlyMessage: props.readOnlyMessage,
      reveal: props.reveal,
    }),
    (value) => {
      if (!code) {
        code = monaco.editor.create(container, { ...sourceEditorOptions, model: null });
        subscriptions.push(
          code.onDidChangeModelContent(() =>
            untrack(() => {
              if (!synchronizing && model) props.onInput(model.getValue(monaco.editor.EndOfLinePreference.LF, true));
            }),
          ),
          code.onDidChangeCursorPosition((event) => untrack(() => props.onPosition(event.position.lineNumber, event.position.column))),
        );
        code.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => untrack(props.onSave));
      }
      synchronizing = true;
      try {
        viewStates = value.viewStates;
        const switched = !model || key !== value.key;
        if (!model || key !== value.key) {
          keepView();
          const previous = model;
          model = createSourceModel(value.path, value.value);
          key = value.key;
          code.setModel(model);
          previous?.dispose();
        } else if (model.getValue(monaco.editor.EndOfLinePreference.LF, true) !== value.value) {
          // A refreshed file keeps the reader's cursor and scroll position.
          const view = code.saveViewState();
          model.setValue(value.value);
          if (view) code.restoreViewState(view);
        }
        const language = sourceLanguage(value.path, value.value);
        if (model.getLanguageId() !== language) monaco.editor.setModelLanguage(model, language);
        code.updateOptions({ readOnly: value.readonly, ...(value.readOnlyMessage ? { readOnlyMessage: { value: value.readOnlyMessage } } : {}), ariaLabel: `Code content ${value.path}` });
        if (value.reveal && value.reveal !== reveal) {
          reveal = value.reveal;
          let line: number, column: number;
          if (reveal.line === undefined) {
            // A file opened again returns to its last view; one already open keeps the current view.
            const saved = switched ? viewStates?.get(key) : undefined;
            if (saved) code.restoreViewState(saved as monaco.editor.ICodeEditorViewState);
            ({ lineNumber: line, column } = code.getPosition() ?? { lineNumber: 1, column: 1 });
          } else {
            const start = model.validatePosition({ lineNumber: reveal.line ?? 1, column: reveal.column ?? 1 });
            const end = model.getPositionAt(model.getOffsetAt(start) + (reveal.length ?? 0));
            code.setSelection(new monaco.Selection(start.lineNumber, start.column, end.lineNumber, end.column));
            code.revealPositionInCenterIfOutsideViewport(start);
            ({ lineNumber: line, column } = end);
          }
          // Only a pointer choice moves focus; keyboard navigation in a list keeps its place.
          if (reveal.focus) code.focus();
          untrack(() => props.onPosition(line, column));
        }
      } finally {
        synchronizing = false;
      }
    },
  );
  onCleanup(() => {
    keepView();
    for (const subscription of subscriptions) subscription.dispose();
    code?.dispose();
    model?.dispose();
  });
  return <div ref={container} class="source-monaco-editor" />;
}
