import { applicationParameters } from "../configuration/parameters.ts";
import { removePendingAttachments, stageAttachment, type PendingAttachment } from "../workspace/attachments.ts";
import type { DingtalkAttachment } from "../mcp/dingtalk.ts";
import { DomainError } from "../domain/errors.ts";
import type { ImportProvider } from "./contracts.ts";
import { DingtalkError } from "../mcp/dingtalk.ts";

/** Only download signed URLs from the configured DingTalk attachment storage hosts. Never forward MCP credentials. */
export async function downloadDingtalkAttachments(stateRoot: string, files: DingtalkAttachment[], signal: AbortSignal, request: typeof fetch = fetch): Promise<PendingAttachment[]> {
  return downloadImportAttachments(
    stateRoot,
    "dingtalk",
    files.map((file) => ({
      ...file,
      download: () => {
        const url = new URL(file.url);
        if (url.protocol !== "https:" || url.username || url.password || url.port || !applicationParameters().dingtalkAttachmentHosts.includes(url.hostname))
          throw new DingtalkError("dingtalk_attachment_host_not_allowed");
        return request(url, { signal, redirect: "error" });
      },
    })),
    signal,
  );
}

export interface ImportAttachment {
  fileName: string;
  size: number;
  download: () => Promise<Response>;
}

export async function downloadImportAttachments(stateRoot: string, provider: ImportProvider, files: ImportAttachment[], signal: AbortSignal) {
  const cleanupFailed = provider + "_attachment_cleanup_failed";
  const pending: PendingAttachment[] = [];
  try {
    for (const file of files) {
      signal.throwIfAborted();
      const downloadFailed = (cause?: unknown) => new DomainError(provider + "_attachment_download_failed", "upstream", { cause });
      const response = await file.download().catch((error: unknown) => {
        throw downloadFailed(error);
      });
      if (!response.body) throw downloadFailed();
      // Own the response before filesystem setup; staging can fail before it starts iterating chunks.
      const reader = response.body.getReader();
      async function* chunks() {
        let received = 0;
        while (true) {
          signal.throwIfAborted();
          const { done, value } = await reader.read().catch((error: unknown) => {
            throw downloadFailed(error);
          });
          if (done) return;
          // Stop at the declared size instead of staging an unbounded replacement object.
          received += value.byteLength;
          if (received > file.size) throw new DomainError(provider + "_attachment_size_changed", "conflict");
          yield value;
        }
      }
      const failures: unknown[] = [];
      try {
        if (!response.ok) throw downloadFailed();
        const staged = await stageAttachment(stateRoot, file.fileName, response.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream", chunks());
        pending.push(staged);
        signal.throwIfAborted();
        if (staged.size !== file.size) throw new DomainError(provider + "_attachment_size_changed", "conflict");
      } catch (error) {
        failures.push(error);
      }
      try {
        await reader.cancel();
      } catch (error) {
        // An errored stream rejects cancel with its original read error (possibly wrapped above); that is not a second failure.
        if (!failures.some((failure) => failure === error || (failure instanceof DomainError && failure.cause === error)))
          throw new Error(cleanupFailed, { cause: new AggregateError([...failures, error]) });
      } finally {
        reader.releaseLock();
      }
      if (failures.length) throw failures[0];
    }
    return pending;
  } catch (error) {
    let failure = error;
    if (error instanceof Error && ["attachment_staging_cleanup_failed", cleanupFailed].includes(error.message)) failure = new Error(cleanupFailed, { cause: error });
    else if (signal.aborted) failure = signal.reason;
    try {
      await removePendingAttachments(pending, [failure]);
    } catch (cleanup) {
      throw new Error(cleanupFailed, { cause: cleanup });
    }
    throw failure;
  }
}
