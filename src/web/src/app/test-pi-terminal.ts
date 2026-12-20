import { fireEvent, screen } from "@solidjs/testing-library";
import { createEffect, flush } from "solid-js";
import type { AgentFooterStats, AgentRunState, IssueStatus } from "../data/client";
import { EventSourceMock } from "../test-setup";
import type PiTerminal from "./PiTerminal";

type Props = Parameters<typeof PiTerminal>[0];

// jsdom exercises the panel through the PTY boundary, not a substitute editor.
export default function TestPiTerminal(props: Props) {
  const host = Object.assign(document.createElement("div"), { terminal: props });
  host.dataset.testid = "pi-terminal";
  createEffect(
    () => props.channel,
    (channel) => {
      props.bindSubmit(
        channel
          ? () => {
              if (!props.readonly) props.onSubmit();
            }
          : undefined,
      );
    },
  );
  return host;
}

export async function terminal() {
  const host = await screen.findByTestId("pi-terminal");
  return (host as ReturnType<typeof TestPiTerminal>).terminal;
}

export function openRecord() {
  fireEvent.click(screen.getByRole("button", { name: "会话记录" }));
  return screen.findByRole("dialog", { name: "会话记录" });
}

const emptyFooter: AgentFooterStats = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  costSource: null,
  latestCacheHitRate: null,
  contextPercent: null,
  contextWindow: 0,
  autoCompact: true,
};

/** A complete snapshot_ready payload. */
export function snapshot(fields: {
  agent?: { provider: string; model: string; thinkingLevel: string };
  footer?: AgentFooterStats;
  runState: AgentRunState;
  issueStatus: IssueStatus;
  issueRevision?: string;
}) {
  return { terminalId: crypto.randomUUID(), agent: { provider: "", model: "", thinkingLevel: "" }, footer: emptyFooter, sessionVersion: "unbound", issueRevision: "revision-1", ...fields };
}

export function ready(runState: AgentRunState = "idle") {
  const source = EventSourceMock.instances.at(-1)!;
  source.emit("snapshot_ready", snapshot({ runState, issueStatus: "open" }));
  flush();
}
