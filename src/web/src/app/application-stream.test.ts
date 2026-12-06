import { afterEach, expect, it, vi } from "vitest";
import { EventSourceMock } from "../test-setup";
import { createApplicationStream, type ApplicationStreamListener } from "./application-stream";

const sources = () => EventSourceMock.instances.filter((source) => source.url === "/api/events");
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  EventSourceMock.instances.length = 0;
});

it("delivers ready, pushed summaries and statistics activity, and reconnects instead of skipping an unreadable frame", () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const stream = createApplicationStream(undefined, 1_000, 45_000);
  const listener = { ready: vi.fn<() => void>(), issues: vi.fn<NonNullable<ApplicationStreamListener["issues"]>>(), workspaceStats: vi.fn<() => void>() } satisfies ApplicationStreamListener;
  stream.subscribe(listener);
  const first = sources().at(-1)!;
  first.emit("ready", {});
  first.emit("issues", { changed: [{ id: "ISSUE-1", revision: "r1" }], removed: ["ISSUE-2"] });
  first.emit("workspace_stats", {});
  expect(listener.ready).toHaveBeenCalledOnce();
  expect(listener.issues).toHaveBeenCalledWith({ changed: [{ id: "ISSUE-1", revision: "r1" }], removed: ["ISSUE-2"] });
  expect(listener.workspaceStats).toHaveBeenCalledOnce();

  first.emit("issues", { changed: [{ id: 1 }], removed: [] });
  expect(first.closed).toBe(true);
  expect(listener.issues).toHaveBeenCalledOnce();
  // Frames from the replaced connection are ignored.
  first.emit("ready", {});
  expect(listener.ready).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1_000);
  expect(sources()).toHaveLength(2);
  sources().at(-1)!.emit("ready", {});
  expect(listener.ready).toHaveBeenCalledTimes(2);

  // A silent connection (no heartbeat) is replaced too.
  vi.advanceTimersByTime(45_000);
  expect(sources().at(-1)!.closed).toBe(true);
  stream.dispose();
  vi.advanceTimersByTime(60_000);
  expect(sources()).toHaveLength(2);
  hidden.mockRestore();
});

it("releases the connection while the page is hidden and reconnects on return", () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const stream = createApplicationStream();
  const ready = vi.fn<() => void>();
  stream.subscribe({ ready });
  const first = sources().at(-1)!;
  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(first.closed).toBe(true);
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  document.dispatchEvent(new Event("visibilitychange"));
  expect(sources()).toHaveLength(2);
  sources().at(-1)!.emit("ready", {});
  expect(ready).toHaveBeenCalledOnce();
  stream.dispose();
  expect(sources().at(-1)!.closed).toBe(true);
  hidden.mockRestore();
});

it("reports pushes live only between a connection's ready and its loss", () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const stream = createApplicationStream(undefined, 1_000, 45_000);
  const liveChange = vi.fn<(live: boolean) => void>();
  stream.subscribe({ liveChange });
  expect(stream.live()).toBe(false);
  sources().at(-1)!.emit("ready", {});
  expect(stream.live()).toBe(true);
  sources()
    .at(-1)!
    .emit("issues", { changed: [{ id: 1 }], removed: [] });
  expect(stream.live()).toBe(false);
  vi.advanceTimersByTime(1_000);
  expect(stream.live()).toBe(false);
  sources().at(-1)!.emit("ready", {});
  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(stream.live()).toBe(false);
  expect(liveChange.mock.calls.map(([live]) => live)).toEqual([true, false, true, false]);
  stream.dispose();
  hidden.mockRestore();
});
