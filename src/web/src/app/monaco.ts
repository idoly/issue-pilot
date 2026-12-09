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
// The design's five eye-friendly palettes drive Monaco too: the sunken surface instead of pure white,
// tertiary text for comments, and the categorical/status hues for syntax marks.
const probe = document.createElement("span");
probe.hidden = true;
probe.style.color = "light-dark(rgb(0 0 0), rgb(255 255 255))";
document.body.append(probe);
const isDarkScheme = () => getComputedStyle(probe).color === "rgb(255, 255, 255)";
// Chrome serializes the oklch tokens as lab(); a 1x1 canvas converts any CSS color to sRGB channels.
const colorCanvas = document.createElement("canvas");
colorCanvas.width = 1;
colorCanvas.height = 1;
const colorContext = colorCanvas.getContext("2d", { willReadFrequently: true });
function tokenColor(name: string, dark: boolean): string | null {
  if (!colorContext) return null;
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!raw) return null;
  // A custom property may still expose its light-dark() pair; otherwise it already holds the used color.
  const value = raw.startsWith("light-dark(") ? raw.slice("light-dark(".length, -1).split(",")[dark ? 1 : 0]?.trim() : raw;
  if (!value) return null;
  colorContext.clearRect(0, 0, 1, 1);
  colorContext.fillStyle = value;
  colorContext.fillRect(0, 0, 1, 1);
  const [red, green, blue, alpha] = colorContext.getImageData(0, 0, 1, 1).data;
  return alpha ? `#${[red, green, blue].map((channel) => channel.toString(16).padStart(2, "0")).join("")}` : null;
}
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
  monaco.editor.defineTheme("issue-pilot", {
    base: dark ? "vs-dark" : "vs",
    inherit: true,
    rules: [
      { token: "comment", foreground: colors["text-3"].slice(1), fontStyle: "italic" },
      { token: "keyword", foreground: colors["cat-3"].slice(1) },
      { token: "string", foreground: colors.ok.slice(1) },
      { token: "number", foreground: colors["cat-5"].slice(1) },
      { token: "constant", foreground: colors["cat-4"].slice(1) },
      { token: "type", foreground: colors["cat-2"].slice(1) },
      { token: "type.identifier", foreground: colors["cat-2"].slice(1) },
      { token: "function", foreground: colors["accent-text"].slice(1) },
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
      "editorWidget.background": colors.surface,
      "editorWidget.border": colors.border,
      "editorHoverWidget.background": colors.surface,
      "editorHoverWidget.border": colors.border,
      "editorOverviewRuler.border": colors.border,
      "diffEditor.insertedTextBackground": colors["ok-soft"],
      "diffEditor.removedTextBackground": colors["fail-soft"],
      "diffEditor.insertedLineBackground": colors["ok-soft"],
      "diffEditor.removedLineBackground": colors["fail-soft"],
      "diffEditor.diagonalFill": colors.border,
      "diffEditor.unchangedRegionBackground": colors.surface,
    },
  });
  monaco.editor.setTheme("issue-pilot");
};
applyEditorTheme();
// Monaco measures glyphs once; a web font that finishes loading later would leave the cursor misplaced.
void document.fonts
  .load(`13px ${monoFont}`)
  .then(() => document.fonts.ready)
  .then(() => monaco.editor.remeasureFonts());
new MutationObserver(applyEditorTheme).observe(document.documentElement, { attributes: true, attributeFilter: ["data-color-scheme", "data-brand"] });
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyEditorTheme);
export { monaco };
