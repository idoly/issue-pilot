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
// The editor uses the application's monospace stack, so code reads the same as in the rest of the page.
const monoFont = getComputedStyle(document.documentElement).getPropertyValue("--mono-font").trim() || "monospace";
// The occurrence highlighter leaves a cancelled delay unhandled when this version replaces a model.
export const sourceEditorOptions = {
  automaticLayout: true,
  fontFamily: monoFont,
  fontSize: 13,
  lineHeight: 20,
  minimap: { enabled: false },
  lineNumbersMinChars: 3,
  scrollBeyondLastLine: false,
  padding: { top: 8, bottom: 0 },
  scrollbar: { verticalScrollbarSize: 14, horizontalScrollbarSize: 14, useShadows: false },
  renderLineHighlight: "line",
  renderWhitespace: "none",
  wordWrap: "off",
  glyphMargin: false,
  editContext: false,
  unicodeHighlight: { ambiguousCharacters: false },
  stickyScroll: { enabled: true, maxLineCount: 3 },
  occurrencesHighlight: "off",
  tabSize: 4,
  insertSpaces: true,
} satisfies monaco.editor.IStandaloneEditorConstructionOptions;
// Monaco's built-in themes, chosen by the page's light or dark scheme; the application does not restyle the editor.
const probe = document.createElement("span");
probe.hidden = true;
probe.style.color = "light-dark(rgb(0 0 0), rgb(255 255 255))";
document.body.append(probe);
const applyEditorTheme = () => monaco.editor.setTheme(getComputedStyle(probe).color === "rgb(255, 255, 255)" ? "vs-dark" : "vs");
applyEditorTheme();
// Monaco measures glyphs once; a web font that finishes loading later would leave the cursor misplaced.
void document.fonts
  .load(`13px ${monoFont}`)
  .then(() => document.fonts.ready)
  .then(() => monaco.editor.remeasureFonts());
new MutationObserver(applyEditorTheme).observe(document.documentElement, { attributes: true, attributeFilter: ["data-color-scheme"] });
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyEditorTheme);
export { monaco };
