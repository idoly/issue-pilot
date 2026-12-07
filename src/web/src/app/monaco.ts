import * as monaco from "monaco-editor/editor/editor.api.js";
// oxlint-disable-next-line import/default -- Vite generates the default worker constructor for the ?worker import.
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import "monaco-editor/editor/browser/coreCommands.js";
import "monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching.js";
import "monaco-editor/editor/contrib/clipboard/browser/clipboard.js";
import "monaco-editor/editor/contrib/contextmenu/browser/contextmenu.js";
import "monaco-editor/editor/contrib/find/browser/findController.js";
import "monaco-editor/editor/contrib/folding/browser/folding.js";
import "monaco-editor/editor/contrib/hover/browser/hoverContribution.js";
import "monaco-editor/editor/contrib/links/browser/links.js";
import "monaco-editor/editor/contrib/readOnlyMessage/browser/contribution.js";
import "monaco-editor/editor/contrib/stickyScroll/browser/stickyScrollContribution.js";
import "monaco-editor/editor/contrib/unicodeHighlighter/browser/unicodeHighlighter.js";
import "monaco-editor/editor/standalone/browser/quickAccess/standaloneGotoLineQuickAccess.js";
import "monaco-editor/languages/definitions/javascript/register.js";
import "monaco-editor/languages/definitions/typescript/register.js";
import "monaco-editor/languages/definitions/css/register.js";
import "monaco-editor/languages/definitions/html/register.js";
import "monaco-editor/languages/definitions/xml/register.js";
import "monaco-editor/languages/definitions/sql/register.js";
import "monaco-editor/languages/definitions/java/register.js";
import "monaco-editor/languages/definitions/python/register.js";
import "monaco-editor/languages/definitions/shell/register.js";
import "monaco-editor/languages/definitions/yaml/register.js";
import "monaco-editor/languages/definitions/markdown/register.js";
import { createTokenizationSupport } from "monaco-editor/languages/features/json/tokenization.js";
import { computedColorToHex } from "../ui/color";
import { sourceIndentation } from "./source-editor-settings";
import { sourceLanguage } from "./source-language";

declare global {
  interface Window {
    MonacoEnvironment?: monaco.Environment;
  }
}
window.MonacoEnvironment = { getWorker: () => new EditorWorker() };
// JSON needs the bundled tokenizer, not the language-service worker (which also loads all editor contributions).
monaco.languages.register({ id: "json", extensions: [".json"], aliases: ["JSON", "json"], mimetypes: ["application/json"] });
monaco.languages.setTokensProvider("json", createTokenizationSupport(true));
monaco.languages.setLanguageConfiguration("json", {
  wordPattern: /(-?\d*\.\d\w*)|([^[{\]}:",\s]+)/g,
  comments: { lineComment: "//", blockComment: ["/*", "*/"] },
  brackets: [
    ["{", "}"],
    ["[", "]"],
  ],
  autoClosingPairs: [
    { open: "{", close: "}", notIn: ["string"] },
    { open: "[", close: "]", notIn: ["string"] },
    { open: '"', close: '"', notIn: ["string"] },
  ],
});
let modelId = 0;
export const createSourceModel = (path: string, text: string) =>
  monaco.editor.createModel(text, sourceLanguage(path, text), monaco.Uri.from({ scheme: "inmemory", path: `/issue-pilot/${++modelId}/${path}` }));
// The occurrence highlighter leaves a cancelled delay unhandled when this version replaces a model.
export const sourceEditorOptions = {
  theme: "issue-pilot",
  automaticLayout: true,
  fontFamily: 'Consolas, "Droid Sans Mono", monospace',
  fontSize: 14,
  lineHeight: 19,
  minimap: { enabled: false },
  lineNumbersMinChars: 3,
  scrollBeyondLastLine: false,
  padding: { top: 0, bottom: 0 },
  scrollbar: { verticalScrollbarSize: 14, horizontalScrollbarSize: 14, useShadows: false },
  renderLineHighlight: "all",
  renderWhitespace: "none",
  wordWrap: "off",
  glyphMargin: true,
  editContext: false,
  unicodeHighlight: { ambiguousCharacters: false },
  stickyScroll: { enabled: false },
  occurrencesHighlight: "off",
  ...sourceIndentation,
} satisfies monaco.editor.IStandaloneEditorConstructionOptions;
const syntax: Record<"light" | "dark", monaco.editor.ITokenThemeRule[]> = {
  light: [
    { token: "comment", foreground: "6E7781" },
    { token: "keyword", foreground: "CF222E" },
    { token: "string", foreground: "0A3069" },
    { token: "number", foreground: "0550AE" },
    { token: "type", foreground: "953800" },
    { token: "type.identifier", foreground: "953800" },
    { token: "tag", foreground: "116329" },
    { token: "attribute.name", foreground: "0550AE" },
  ],
  dark: [
    { token: "comment", foreground: "8B949E" },
    { token: "keyword", foreground: "FF7B72" },
    { token: "string", foreground: "A5D6FF" },
    { token: "number", foreground: "79C0FF" },
    { token: "type", foreground: "FFA657" },
    { token: "type.identifier", foreground: "FFA657" },
    { token: "tag", foreground: "7EE787" },
    { token: "attribute.name", foreground: "79C0FF" },
  ],
};

// Monaco themes take hex only; resolve the application's tokens through a probe element and
// redefine the theme whenever the color scheme or brand on <html> changes.
const probe = document.createElement("span");
probe.hidden = true;
document.body.append(probe);
const resolve = (color: string, fallback: string) => {
  probe.style.color = color;
  return computedColorToHex(getComputedStyle(probe).color) ?? fallback;
};
const withAlpha = (color: string, percent: number) => {
  probe.style.color = color;
  const hex = computedColorToHex(getComputedStyle(probe).color);
  return hex
    ? `${hex}${Math.round((percent / 100) * 255)
        .toString(16)
        .padStart(2, "0")}`
    : "#00000000";
};
function applyEditorTheme(): void {
  const scheme = resolve("light-dark(rgb(0 0 0), rgb(255 255 255))", "#000000") === "#ffffff" ? "dark" : "light";
  const surface = resolve("var(--surface)", scheme === "dark" ? "#131b20" : "#ffffff");
  const text = resolve("var(--text)", scheme === "dark" ? "#e2eaef" : "#152027");
  monaco.editor.defineTheme("issue-pilot", {
    base: scheme === "dark" ? "vs-dark" : "vs",
    inherit: true,
    rules: [{ token: "", foreground: text.slice(1) }, ...syntax[scheme]],
    colors: {
      "editor.background": surface,
      "editor.foreground": text,
      "editorGutter.background": surface,
      "editorLineNumber.foreground": resolve("var(--text-3)", "#85939c"),
      "editorLineNumber.activeForeground": text,
      "editor.selectionBackground": withAlpha("var(--accent)", 28),
      "editor.lineHighlightBackground": withAlpha("var(--text)", 5),
      "editor.lineHighlightBorder": "#00000000",
      "editorWidget.background": surface,
      "editorWidget.border": resolve("var(--border)", "#dfe6eb"),
      focusBorder: resolve("var(--accent)", "#0f6283"),
      // Changed lines must stand out from the surface in both schemes: the soft tokens alone were nearly invisible.
      "diffEditor.insertedLineBackground": withAlpha("var(--ok)", 16),
      "diffEditor.removedLineBackground": withAlpha("var(--fail)", 16),
      "diffEditor.insertedTextBackground": withAlpha("var(--ok)", 35),
      "diffEditor.removedTextBackground": withAlpha("var(--fail)", 35),
      "diffEditorGutter.insertedLineBackground": withAlpha("var(--ok)", 24),
      "diffEditorGutter.removedLineBackground": withAlpha("var(--fail)", 24),
      "diffEditorOverview.insertedForeground": withAlpha("var(--ok)", 70),
      "diffEditorOverview.removedForeground": withAlpha("var(--fail)", 70),
    },
  });
  monaco.editor.setTheme("issue-pilot");
}
applyEditorTheme();
new MutationObserver(applyEditorTheme).observe(document.documentElement, { attributes: true, attributeFilter: ["data-color-scheme", "data-brand"] });
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyEditorTheme);
export { monaco };
