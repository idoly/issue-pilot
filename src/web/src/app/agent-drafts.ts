import { createSignal, type Accessor } from "solid-js";

import { createAgentMessageId } from "../data/client";

export interface AgentDraftImage {
  file: File;
  url: string;
}

export interface SubmittedAgentMessage {
  sessionVersion: string;
  id: string;
  text: string;
  message: string;
  images: AgentDraftImage[];
}

interface AgentDraftRecord {
  issueId: string;
  viewers: number;
  aborting: boolean;
  submitted?: SubmittedAgentMessage;
  text: string;
  images: AgentDraftImage[];
  error: string;
  /** A message from this record is in flight; remounted panels must show it and must not resend. */
  sending: boolean;
}

export function revokeImages(images: readonly AgentDraftImage[]): void {
  for (const image of images) URL.revokeObjectURL(image.url);
}

/**
 * Application-scoped drafts and send failures, keyed by Issue. Panel navigation and per-Issue
 * remounts must not discard unsent work; identity changes clear everything via `clearAll`.
 */
export class AgentDraftStore {
  viewId = createAgentMessageId();
  private readonly records = new Map<string, AgentDraftRecord>();
  private readonly version = createSignal(0);
  readonly revision: Accessor<number> = this.version[0];
  private readonly setVersion = this.version[1];

  get(issueId: string): AgentDraftRecord {
    let record = this.records.get(issueId);
    if (!record) {
      record = { issueId, viewers: 0, aborting: false, text: "", images: [], error: "", sending: false };
      this.records.set(issueId, record);
    }
    return record;
  }

  isCurrent(issueId: string, record: AgentDraftRecord): boolean {
    return this.records.get(issueId) === record;
  }

  /** Unsent text, images or an in-flight send would be lost on reload. */
  hasPending(): boolean {
    for (const record of this.records.values()) if (record.submitted || record.text.trim().length > 0 || record.images.length) return true;
    return false;
  }

  /** Closing an editor releases only empty records. A late send or abort may outlive its last viewer. */
  observe(record: AgentDraftRecord): () => void {
    record.viewers++;
    return () => {
      record.viewers--;
      this.release(record);
    };
  }

  private release(record: AgentDraftRecord): void {
    if (record.viewers || record.aborting || record.submitted || record.text || record.images.length || record.error) return;
    if (this.isCurrent(record.issueId, record)) this.records.delete(record.issueId);
  }

  changed(record: AgentDraftRecord): void {
    if (!record.viewers) this.release(record);
    else if (this.isCurrent(record.issueId, record)) this.setVersion((value) => value + 1);
  }

  clearAll(): void {
    this.viewId = createAgentMessageId();
    this.dispose();
    this.setVersion((value) => value + 1);
  }

  dispose(): void {
    for (const record of this.records.values()) {
      revokeImages(record.images);
      if (record.submitted) revokeImages(record.submitted.images);
    }
    this.records.clear();
  }
}
