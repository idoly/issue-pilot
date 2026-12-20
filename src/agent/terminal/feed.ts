import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { RunEvent } from "../events.ts";
import { ConversationProjection } from "./projection.ts";
import type { PiPty } from "./pty.ts";

const imageMarker = (part: ImageContent): ImageContent => ({ type: "image", mimeType: part.mimeType, data: "" });
const content = (parts: (TextContent | ImageContent)[]) => parts.map((part) => (part.type === "image" ? imageMarker(part) : part));

// The CLI draws only text. Never keep a second copy of attachments, tool metadata or
// hidden SDK entries in a pending ticket, and never mutate the Web replay or journal.
function terminalEvent({ event }: RunEvent): RunEvent["event"] | undefined {
  switch (event.type) {
    case "issue_user":
      return event.images ? { ...event, images: event.images.map(imageMarker) } : event;
    case "issue_status":
    case "issue_run_state":
    case "agent_start":
    case "issue_user_delivery":
    case "message_update":
    case "tool_execution_start":
      return event;
    case "message_start":
      return event.message.role === "assistant" ? event : undefined;
    case "message_end": {
      const { message } = event;
      if (message.role === "toolResult") {
        const { details: _details, nestedCalls: _nested, ...rest } = message;
        return { ...event, message: { ...rest, content: content(message.content) } };
      }
      if (message.role === "custom")
        return message.display ? { ...event, message: { ...message, content: typeof message.content === "string" ? message.content : content(message.content) } } : undefined;
      if (message.role === "assistant" || message.role === "branchSummary" || message.role === "compactionSummary") return event;
      return;
    }
    case "entry_appended": {
      const { entry } = event;
      if (entry.type === "branch_summary") return event;
      if (entry.type === "custom_message" && entry.display) return { ...event, entry: { ...entry, content: typeof entry.content === "string" ? entry.content : content(entry.content) } };
      return;
    }
    case "tool_execution_update": {
      const { details: _details, ...result } = event.partialResult;
      return { ...event, partialResult: { ...result, content: content(result.content) } };
    }
    case "tool_execution_end": {
      const { details: _details, nestedCalls: _nested, ...result } = event.result;
      return { ...event, result: { ...result, content: content(result.content) } };
    }
  }
}

interface Display {
  draft: string;
  cols: number;
  rows: number;
  dark: boolean;
}

/** An SSE snapshot owns one terminal ticket. Its replay and live events share the
 * stream's deduplication, first-binding control and termination, with no file reader. */
export class TerminalFeed {
  readonly id = crypto.randomUUID();
  private replay: ConversationProjection | undefined = new ConversationProjection();
  private pty: PiPty | undefined;
  private dispose: (() => void) | undefined;
  private running: boolean;
  private lastError: string | null;
  readonly issueId: string;
  readonly subject: string;
  version: string;
  constructor(issueId: string, subject: string, version: string, running: boolean, lastError: string | null) {
    this.issueId = issueId;
    this.subject = subject;
    this.version = version;
    this.running = running;
    this.lastError = lastError;
  }
  push(source: RunEvent) {
    if (!this.pty && !this.replay) return;
    if (source.event.type === "session_reset") {
      this.close();
      return;
    }
    const event = terminalEvent(source);
    if (!event) return;
    const frame = event === source.event ? source : { ...source, event };
    if (this.pty) this.pty.send({ type: "event", event: frame });
    else if (this.replay) {
      if (event.type === "issue_run_state") this.running = event.state !== "idle";
      if (event.type === "agent_start" || event.type === "issue_status") this.lastError = event.type === "issue_status" && event.status === "error" ? (event.lastError ?? "agent_run_failed") : null;
      this.replay.apply(frame);
    }
  }
  listen(dispose: () => void) {
    this.dispose = dispose;
  }
  mount(pty: PiPty, request: Display) {
    if (!this.replay) throw new Error("terminal_feed_closed");
    this.pty = pty;
    pty.resize(request.cols, request.rows);
    const entries = this.replay.snapshot();
    this.replay = undefined;
    const mount = { type: "mount", id: this.id, running: this.running, lastError: this.lastError, draft: request.draft, dark: request.dark };
    // A single entry can be large. Do not join an entire history into one IPC line.
    function* replay() {
      for (const entry of entries) yield { type: "history", entries: [entry] };
      yield mount;
    }
    pty.sendReplay(replay());
  }
  close() {
    this.replay = undefined;
    this.pty = undefined;
    const release = this.dispose;
    this.dispose = undefined;
    release?.();
  }
}
