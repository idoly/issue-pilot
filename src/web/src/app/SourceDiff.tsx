import { createEffect, createSignal, onCleanup } from "solid-js";
import { Portal } from "@solidjs/web";
import { sharedConfig } from "../../../../issue-pilot.config.ts";
import { Button } from "../ui";
import { createSourceModel, monaco, sourceEditorOptions } from "./monaco";

export function SourceDiff(props: { value: { path: string; before: string; after: string }; toolbar: HTMLElement; onOpen: () => void; disabled: boolean }) {
  // oxlint-disable-next-line no-unassigned-vars -- Solid assigns this binding through the JSX ref attribute.
  let container!: HTMLDivElement;
  let code: monaco.editor.IStandaloneDiffEditor | undefined, models: monaco.editor.IDiffEditorModel | undefined;
  let current: typeof props.value | undefined, changed: monaco.IDisposable | undefined;
  const [counts, setCounts] = createSignal({ added: 0, removed: 0, changes: 0 });
  // Only changed regions with a few lines of context by default; unchanged runs stay expandable in place.
  const [changesOnly, setChangesOnly] = createSignal(true);
  // A newly opened comparison starts at its first change once Monaco has computed the diff.
  let revealFirst = false;
  const hiddenRegions = (enabled: boolean) => ({ enabled, contextLineCount: 3, minimumLineCount: 3, revealLineCount: 20 });
  createEffect(
    () => ({ value: props.value, changesOnly: changesOnly() }),
    (state) => {
      if (!code) {
        code = monaco.editor.createDiffEditor(container, {
          ...sourceEditorOptions,
          readOnly: true,
          originalEditable: false,
          // Side by side where it fits; Monaco switches to the inline view on narrow screens.
          renderSideBySide: true,
          useInlineViewWhenSpaceIsLimited: true,
          hideUnchangedRegions: hiddenRegions(state.changesOnly),
          maxComputationTime: sharedConfig.web.sourceDiffMs,
          // The change counts and Previous/Next locate changes; the ruler only added a grey band.
          renderOverviewRuler: false,
          renderMarginRevertIcon: false,
          ariaLabel: "Code diff",
        });
        changed = code.onDidUpdateDiff(() => {
          let added = 0,
            removed = 0;
          const changes = code!.getLineChanges() ?? [];
          for (const change of changes) {
            if (change.modifiedStartLineNumber) added += change.modifiedEndLineNumber - change.modifiedStartLineNumber + 1;
            if (change.originalStartLineNumber) removed += change.originalEndLineNumber - change.originalStartLineNumber + 1;
          }
          setCounts({ added, removed, changes: changes.length });
          if (revealFirst && changes.length) {
            revealFirst = false;
            code!.revealFirstDiff();
          }
        });
      }
      code.updateOptions({ hideUnchangedRegions: hiddenRegions(state.changesOnly) });
      if (current !== state.value) {
        const previous = models;
        models = { original: createSourceModel(state.value.path, state.value.before), modified: createSourceModel(state.value.path, state.value.after) };
        current = state.value;
        revealFirst = true;
        code.setModel(models);
        previous?.original.dispose();
        previous?.modified.dispose();
      }
    },
  );
  onCleanup(() => {
    changed?.dispose();
    code?.dispose();
    models?.original.dispose();
    models?.modified.dispose();
  });
  return (
    <div class="source-monaco-diff" role="region" aria-label="Code diff">
      <Portal mount={props.toolbar}>
        <div class="source-diff-summary">
          <span class="added">+{counts().added}</span>
          <span class="removed">−{counts().removed}</span>
          <div>
            <Button size="small" type="text" title="Previous change" disabled={!counts().changes} onClick={() => code?.goToDiff("previous")}>
              Previous
            </Button>
            <Button size="small" type="text" title={`${counts().changes} changes`} disabled={!counts().changes} onClick={() => code?.goToDiff("next")}>
              Next
            </Button>
            <Button size="small" type="text" aria-pressed={changesOnly() ? "true" : "false"} title="Collapse unchanged lines" onClick={() => setChangesOnly((value) => !value)}>
              Changes only
            </Button>
            <Button size="small" type="text" disabled={props.disabled} onClick={props.onOpen}>
              Open file
            </Button>
          </div>
        </div>
      </Portal>
      <div ref={container} class="source-monaco-editor" />
    </div>
  );
}
