import { fireEvent, screen } from "@solidjs/testing-library";
import { flush } from "solid-js";
import type { AgentFooterStats, AgentRunState, IssueStatus } from "../data/client";
import { EventSourceMock } from "../test-setup";
export const composer = () => screen.findByLabelText<HTMLTextAreaElement>("发送给 Agent");
export const inputDraft = (editor: HTMLTextAreaElement, value: string) => fireEvent.input(editor, { target: { value } });
export const pasteImages = (editor: HTMLTextAreaElement, files: File[]) => fireEvent.paste(editor, { clipboardData: { files } });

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
  return { agent: { provider: "", model: "", thinkingLevel: "" }, footer: emptyFooter, sessionVersion: "unbound", issueRevision: "revision-1", ...fields };
}

export function ready(runState: AgentRunState = "idle") {
  const source = EventSourceMock.instances.at(-1)!;
  source.emit("snapshot_ready", snapshot({ runState, issueStatus: "open" }));
  flush();
}
