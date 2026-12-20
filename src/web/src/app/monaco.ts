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
import { isDarkScheme, tokenColor } from "../ui/token-color";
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
const themeTokens = [
  "canvas",
  "surface",
  "sunken",
  "hover",
  "border",
  "border-strong",
  "text",
  "text-2",
  "text-3",
  "accent",
  "accent-soft",
  "accent-text",
  "ok",
  "ok-soft",
  "fail",
  "fail-soft",
  "wait",
  "wait-soft",
  "cat-1",
  "cat-2",
  "cat-3",
  "cat-4",
  "cat-5",
] as const;
const applyEditorTheme = () => {
  const dark = isDarkScheme();
  const colors = {} as Record<(typeof themeTokens)[number], string>;
  for (const name of themeTokens) {
    const value = tokenColor(`--${name}`, dark);
    // Without CSS custom properties (tests, an unsupported engine) keep Monaco's own readable themes.
    if (!value) return monaco.editor.setTheme(dark ? "vs-dark" : "vs");
    colors[name] = value;
  }
  const keyword = tokenColor("--syntax-keyword", dark);
  const string = tokenColor("--syntax-string", dark) ?? colors.ok;
  const type = tokenColor("--syntax-type", dark) ?? colors["cat-2"];
  const number = tokenColor("--syntax-number", dark) ?? colors["cat-5"];
  const fn = tokenColor("--syntax-function", dark) ?? colors["accent-text"];
  monaco.editor.defineTheme("issue-pilot", {
    base: dark ? "vs-dark" : "vs",
    // Built-in language-specific rules (e.g. string.value.json) outrank generic palette rules.
    inherit: !keyword,
    rules: [
      { token: "comment", foreground: colors["text-3"].slice(1), fontStyle: "italic" },
      { token: "keyword", foreground: (keyword ?? colors["cat-3"]).slice(1) },
      { token: "string", foreground: string.slice(1) },
      ...(keyword
        ? [
            { token: "string.key.json", foreground: colors["cat-2"].slice(1) },
            { token: "keyword.json", foreground: number.slice(1) },
            { token: "invalid", foreground: colors.fail.slice(1) },
            { token: "emphasis", fontStyle: "italic" },
            { token: "strong", fontStyle: "bold" },
            { token: "attribute.value", foreground: string.slice(1) },
            { token: "variable", foreground: colors["cat-4"].slice(1) },
            { token: "metatag", foreground: keyword.slice(1) },
            { token: "key", foreground: type.slice(1) },
          ]
        : []),
      { token: "number", foreground: number.slice(1) },
      { token: "constant", foreground: colors["cat-4"].slice(1) },
      { token: "type", foreground: type.slice(1) },
      { token: "function", foreground: fn.slice(1) },
      { token: "tag", foreground: colors.accent.slice(1) },
      { token: "attribute.name", foreground: colors.wait.slice(1) },
      { token: "regexp", foreground: colors["cat-1"].slice(1) },
      { token: "operator", foreground: colors["text-2"].slice(1) },
      { token: "delimiter", foreground: colors["text-2"].slice(1) },
    ],
    colors: {
      "editor.background": colors.sunken,
      "editor.foreground": colors.text,
      "editorCursor.foreground": colors.accent,
      "editor.lineHighlightBackground": colors.hover,
      "editor.selectionBackground": colors["accent-soft"],
      "editor.inactiveSelectionBackground": colors["accent-soft"],
      "editorLineNumber.foreground": colors["text-3"],
      "editorLineNumber.activeForeground": colors["text-2"],
      "editorGutter.background": colors.sunken,
      "editorIndentGuide.background1": colors.border,
      "editorIndentGuide.activeBackground1": colors["border-strong"],
      "editorError.foreground": colors.fail,
      "editorWarning.foreground": colors.wait,
      "editorInfo.foreground": colors.accent,
      "editorWidget.foreground": colors.text,
      "editorWidget.background": colors.surface,
      "editorWidget.border": colors.border,
      "editorHoverWidget.background": colors.surface,
      "editorHoverWidget.border": colors.border,
      "editorOverviewRuler.border": colors.border,
      "diffEditor.insertedTextBackground": colors["ok-soft"],
      "diffEditor.removedTextBackground": colors["fail-soft"],
      "editorGutter.addedBackground": colors.ok,
      "editorGutter.deletedBackground": colors.fail,
      "editorGutter.modifiedBackground": colors.accent,
      // Tint the line less than the edited characters, without stacking two saturated overlays.
      "diffEditor.insertedLineBackground": colors["ok-soft"] + "99",
      "diffEditor.removedLineBackground": colors["fail-soft"] + "99",
      "diffEditorGutter.insertedLineBackground": colors["ok-soft"],
      "diffEditorGutter.removedLineBackground": colors["fail-soft"],
      "diffEditor.border": colors.border,
      "diffEditor.diagonalFill": colors.border,
      "diffEditor.unchangedRegionBackground": colors.surface,
    },
  });
  monaco.editor.setTheme("issue-pilot");
};
applyEditorTheme();
new MutationObserver(applyEditorTheme).observe(document.documentElement, { attributes: true, attributeFilter: ["data-color-scheme", "data-brand"] });
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyEditorTheme);
export { monaco };
