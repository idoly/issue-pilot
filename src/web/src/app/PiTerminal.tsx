import { createEffect, createSignal, Show } from "solid-js";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { isDarkScheme, tokenColor } from "../ui/token-color";
import { coarsePointer } from "./model";
import "@xterm/xterm/css/xterm.css";

interface TerminalProps {
  issueId: string;
  channel?: string;
  viewId: string;
  draft: string;
  readonly: boolean;
  bindSubmit: (send: (() => void) | undefined) => void;
  onDraft: (text: string) => void;
  onSubmit: () => boolean;
  onInterrupt: () => void;
  onImages: (files: File[]) => void;
  reconnect: () => void;
}

function attach(host: HTMLDivElement, props: TerminalProps, channel: string, ready: (value: boolean) => void, failed: (message: string) => void) {
  const url = new URL("/api/issues/" + encodeURIComponent(props.issueId) + "/terminal", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url);
  const term = new Terminal({ scrollback: 0, allowProposedApi: false, fontSize: 14, lineHeight: 1.15, fontFamily: 'Consolas, "Liberation Mono", monospace', scrollOnUserInput: false });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(host);
  term.textarea?.setAttribute("aria-label", "Pi 终端输入");
  let mounted = false;
  let active = true;
  let draft = props.draft;
  const current = () => active && props.channel === channel;
  const send = (frame: object) => {
    if (current() && mounted && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
  };
  const dimensions = () => ({ cols: term.cols, rows: term.rows });
  const fitPanel = () => {
    if (host.clientWidth && host.clientHeight) fit.fit();
  };
  fitPanel();
  const size = new ResizeObserver(fitPanel);
  size.observe(host);
  term.onResize(() => send({ type: "resize", ...dimensions() }));
  function theme() {
    const dark = isDarkScheme();
    const foreground = tokenColor("--text", dark) ?? (dark ? "#ffffff" : "#000000");
    const background = tokenColor("--canvas", dark) ?? (dark ? "#000000" : "#ffffff");
    term.options.theme = { foreground, background, cursor: foreground, cursorAccent: background };
    send({ type: "theme", dark });
  }
  theme();
  const colors = new MutationObserver(theme);
  colors.observe(host.ownerDocument.documentElement, { attributes: true, attributeFilter: ["data-brand", "data-color-scheme"] });
  const scheme = window.matchMedia("(prefers-color-scheme: dark)");
  scheme.addEventListener("change", theme);
  function input(text: string) {
    if (!props.readonly) send({ type: "input", text });
  }
  term.onData((text) => {
    if (text.startsWith("\x1b[<")) return send({ type: "input", text }); // Pi owns scrolling, even in read-only mode.
    if (text.startsWith("\x1b") && /^(?:\[[?\d;]*[Rcnt]|\])/.test(text.slice(1))) return;
    input(text === "\r" && coarsePointer() ? "\n" : text);
  });
  term.attachCustomKeyEventHandler((event) => {
    if (event.isComposing || event.keyCode === 229) return false;
    if ((event.key === "Enter" && event.shiftKey) || (event.ctrlKey && event.key === "o")) {
      if (event.type === "keydown") {
        event.preventDefault();
        if (event.key === "Enter") input("\n");
        else send({ type: "input", text: "\x0f" });
      }
      return false;
    }
    return true;
  });
  const paste = (event: ClipboardEvent) => {
    event.stopPropagation();
    event.preventDefault();
    if (!mounted || !current() || props.readonly || !event.clipboardData) return;
    const files = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith("image/"));
    if (files.length) props.onImages(files);
    const text = event.clipboardData
      .getData("text/plain")
      .replace(/\r\n?/g, "\n")
      .replace(/[^\t\n\x20-\x7e\u00a0-\uffff]/g, "");
    if (text) input("\x1b[200~" + text + "\x1b[201~");
  };
  host.addEventListener("paste", paste, true);
  let touchY: number | undefined;
  const start = (event: TouchEvent) => {
    touchY = event.touches.length === 1 ? event.touches[0].clientY : undefined;
  };
  const move = (event: TouchEvent) => {
    if (touchY === undefined || event.touches.length !== 1) return;
    const current = event.touches[0].clientY;
    const lines = Math.trunc((touchY - current) / 16);
    if (!lines) return;
    event.preventDefault();
    touchY -= lines * 16;
    // Feed native SGR wheel events, not arrow keys (which edit the draft).
    send({ type: "input", text: (lines < 0 ? "\x1b[<64;1;1M" : "\x1b[<65;1;1M").repeat(Math.abs(lines)) });
  };
  host.addEventListener("touchstart", start, { passive: true });
  host.addEventListener("touchmove", move, { passive: false });
  socket.onopen = () => {
    if (!current()) return socket.close();
    draft = props.draft;
    socket.send(JSON.stringify({ type: "attach", id: channel, view: props.viewId, draft, dark: isDarkScheme(), ...dimensions() }));
  };
  socket.onmessage = ({ data }) => {
    if (!current()) return;
    const message: unknown = JSON.parse(data);
    if (!message || typeof message !== "object" || !("type" in message)) return socket.close();
    if (message.type === "output" && "text" in message && typeof message.text === "string") {
      if (mounted) term.write(message.text);
      return;
    }
    if (!("id" in message) || message.id !== channel) return;
    if (message.type === "mounted") {
      mounted = true;
      // The CLI may already have entered the alternate screen on an earlier attachment.
      term.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?2004h");
      ready(true);
      send({ type: "resize", ...dimensions() });
      props.bindSubmit(() => input("\r"));
      return;
    }
    if (!mounted) return;
    if (message.type === "interrupt") {
      if (!props.readonly) props.onInterrupt();
      return;
    }
    if (!("text" in message) || typeof message.text !== "string") return;
    if (!props.readonly) {
      draft = message.text;
      props.onDraft(draft);
    }
    if (message.type === "submit") {
      const accepted = !props.readonly && props.onSubmit();
      if (accepted) draft = "";
      send({ type: "accepted", accepted });
    }
  };
  socket.onclose = (event) => {
    if (!current()) return;
    mounted = false;
    ready(false);
    props.bindSubmit(undefined);
    failed(event.code === 4002 ? "终端正在使用中" : "Pi 终端连接已断开");
  };
  return {
    restore(text: string) {
      if (mounted && draft !== text) {
        draft = text;
        send({ type: "draft", text });
      }
    },
    dispose() {
      active = false;
      socket.onopen = socket.onmessage = socket.onclose = null;
      socket.close();
      scheme.removeEventListener("change", theme);
      colors.disconnect();
      size.disconnect();
      host.removeEventListener("paste", paste, true);
      host.removeEventListener("touchstart", start);
      host.removeEventListener("touchmove", move);
      term.dispose();
    },
  };
}

export default function PiTerminal(props: TerminalProps) {
  // oxlint-disable-next-line no-unassigned-vars -- Solid assigns this binding through the JSX ref attribute.
  let host!: HTMLDivElement;
  let terminal: ReturnType<typeof attach> | undefined;
  const [ready, setReady] = createSignal(false);
  const [error, setError] = createSignal("");
  createEffect(
    () => props.channel,
    (channel) => {
      setReady(false);
      setError("");
      if (!channel) {
        props.bindSubmit(undefined);
        return;
      }
      terminal = attach(host, props, channel, setReady, setError);
      return () => {
        terminal?.dispose();
        terminal = undefined;
      };
    },
  );
  createEffect(
    () => props.draft,
    (draft) => terminal?.restore(draft),
  );
  return (
    <>
      <div class="pi-terminal" data-ready={ready() ? "true" : "false"} ref={host} />
      <Show when={!ready()}>
        <div class="pi-terminal-state" role="status">
          {error() || "正在连接 Pi 终端…"}
          <Show when={error()}>
            <button type="button" onClick={() => props.reconnect()}>
              重新连接
            </button>
          </Show>
        </div>
      </Show>
    </>
  );
}
