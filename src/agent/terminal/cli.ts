// This entry point runs only inside the empty, offline terminal namespace. The Pi CLI
// owns the TTY, fullscreen layout, scrolling and editing. It never opens an Issue file.
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { main, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Container, Editor, matchesKey, type TUI } from "@earendil-works/pi-tui";
import type { RunEvent } from "../events.ts";
import { ConversationProjection, type ConversationEntry } from "./projection.ts";
import { PiTranscript, plainText } from "./transcript.ts";

type Command =
  | { type: "history"; entries: ConversationEntry[] }
  | { type: "redraw" }
  | { type: "mount"; id: string; running: boolean; lastError: string | null; draft: string; dark: boolean }
  | { type: "event"; event: RunEvent }
  | { type: "draft"; text: string }
  | { type: "theme"; dark: boolean }
  | { type: "accepted"; accepted: boolean };

const display: ExtensionFactory = (pi) => {
  // Silence the CLI's interactive login prompt without supplying any provider, credentials or route.
  pi.registerVirtualModel({
    provider: "issue-pilot",
    id: "managed",
    name: "Issue Pilot",
    route() {
      throw new Error("terminal_display_only");
    },
  });
  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) throw new Error("interactive_terminal_required");
    const socket = connect("/run/issue-pilot.sock");
    socket.on("close", () => process.exit(0));
    const send = (message: object) => socket.write(JSON.stringify(message) + "\n");
    const transcript = new PiTranscript();
    ctx.ui.setHeader(() => transcript);
    ctx.ui.setFooter(() => new Container());
    let ui: TUI;
    let id = "";
    let pending = false;
    let editor: Editor;
    let projection = new ConversationProjection();
    let history: ConversationEntry[] = [];
    let running = false;
    let lastError: string | null = null;
    let frame: NodeJS.Timeout | undefined;
    function paint(force = false) {
      clearTimeout(frame);
      frame = undefined;
      transcript.update(projection.snapshot(), ui, { running, lastError });
      if (force) ui.renderNow(true);
      else ui.requestRender();
    }
    // Use Pi's editor, NOT CustomEditor's application shortcuts. Neither Enter nor
    // a slash/! prefix can reach the CLI's own prompt loop, external editor or shell.
    class IssueEditor extends Editor {
      override setAutocompleteProvider() {}
      override handleInput(data: string) {
        if (!id || pending) return;
        if (matchesKey(data, "ctrl+o")) {
          transcript.toggleTools();
          return;
        }
        if (matchesKey(data, "escape")) {
          send({ type: "interrupt", id });
          return;
        }
        // In a legacy PTY Pi accepts LF as both Enter and Ctrl+J. Preserve native newline precedence.
        if (data !== "\n" && matchesKey(data, "enter")) {
          pending = true;
          send({ type: "submit", id, text: this.getExpandedText() });
          return;
        }
        super.handleInput(data);
      }
    }
    ctx.ui.setEditorComponent((tui, theme) => {
      ui = tui;
      editor = new IssueEditor(tui, theme);
      editor.disableSubmit = true;
      return editor;
    });
    let restoring = false;
    function restore(text: string) {
      restoring = true;
      try {
        if (editor.getExpandedText() !== text) editor.setText(plainText(text));
      } finally {
        restoring = false;
      }
    }
    editor!.onChange = () => {
      if (id && !restoring) send({ type: "draft", id, text: editor.getExpandedText() });
    };
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    lines.on("line", (line) => {
      // Only the server writes this socket. Browser frames are parsed separately.
      const command = JSON.parse(line) as Command;
      switch (command.type) {
        case "history":
          history.push(...command.entries);
          return;
        case "redraw":
          paint(true);
          return;
        case "mount":
          pending = false;
          id = command.id;
          projection = new ConversationProjection(history);
          history = [];
          running = command.running;
          lastError = command.lastError;
          restore(command.draft);
          ctx.ui.setTheme(command.dark ? "dark" : "light");
          // IPC and PTY output are distinct pipes. Wait for the server to start forwarding before drawing.
          send({ type: "mounted", id });
          return;
        case "event": {
          const { event } = command.event;
          if (event.type === "issue_run_state") running = event.state !== "idle";
          if (event.type === "agent_start" || event.type === "issue_status") lastError = event.type === "issue_status" && event.status === "error" ? (event.lastError ?? "agent_run_failed") : null;
          projection.apply(command.event);
          frame ??= setTimeout(paint, 16);
          return;
        }
        case "theme":
          ctx.ui.setTheme(command.dark ? "dark" : "light");
          break;
        case "draft":
          restore(command.text);
          break;
        case "accepted":
          if (pending && command.accepted) {
            editor.addToHistory(editor.getExpandedText());
            restore("");
          }
          pending = false;
          break;
      }
      ui.requestRender();
    });
    send({ type: "ready" });
  });
};

await main(
  [
    "--offline",
    "--no-session",
    "--no-approve",
    "--no-tools",
    "--no-extensions",
    "--no-skills",
    "--no-context-files",
    "--no-mcp",
    "--no-prompt-templates",
    "--no-themes",
    "--model",
    "issue-pilot/managed",
    "--tui-mode",
    "fullscreen",
  ],
  { extensionFactories: [{ name: "issue", factory: display, hidden: true }] },
);
