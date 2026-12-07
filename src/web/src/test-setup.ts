import { OBSERVE, type DiagnosticEvent } from "solid-js";
import { afterEach, beforeEach, vi } from "vitest";
import { resetMonacoTestState } from "./test-monaco";
vi.mock("./app/monaco", async () => (await import("./test-monaco")).monacoMock);
// Solid's dev diagnostics are defects to repair, not noise: a test that raises a warn or error code fails.
const diagnostics: DiagnosticEvent[] = [];
OBSERVE?.diagnostics.subscribe((event) => {
  if (event.severity !== "info") diagnostics.push(event);
});
afterEach(() => {
  const found = diagnostics.splice(0);
  if (found.length) throw new Error(`Solid diagnostics:\n${found.map((event) => `${event.message}${event.ownerPath ? ` in ${event.ownerPath.join(" › ")}` : ""}`).join("\n")}`);
});
beforeEach(() => {
  resetMonacoTestState();
  // jsdom resolves relative URLs against http://localhost:3000, where a real service may be listening.
  // Unmocked requests must fail immediately instead of reaching it; tests that need fetch stub it themselves.
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      throw new TypeError(`unmocked_fetch:${input instanceof Request ? input.url : String(input)}`);
    }),
  );
});

class ResizeObserverMock implements ResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

export class EventSourceMock extends EventTarget {
  static instances: EventSourceMock[] = [];
  /** Lets a test file answer each new connection as the server would; see serveIssueSnapshots. */
  static connected: ((source: EventSourceMock) => void) | undefined;
  readonly url: string;
  closed = false;
  closeCalls = 0;

  constructor(url: string | URL) {
    super();
    this.url = String(url);
    EventSourceMock.instances.push(this);
    EventSourceMock.connected?.(this);
  }

  emit(type: string, data?: unknown): void {
    this.dispatchEvent(data === undefined ? new Event(type) : new MessageEvent(type, { data: JSON.stringify(data) }));
  }

  close(): void {
    this.closeCalls += 1;
    this.closed = true;
  }
}

Object.defineProperty(window, "matchMedia", {
  configurable: true,
  value(query: string): MediaQueryList {
    return Object.assign(new EventTarget(), {
      media: query,
      matches: false,
      onchange: null,
      addListener() {},
      removeListener() {},
    }) as MediaQueryList;
  },
});
Object.defineProperty(globalThis, "ResizeObserver", { value: ResizeObserverMock, configurable: true });
Object.defineProperty(globalThis, "EventSource", { value: EventSourceMock, configurable: true });
Object.defineProperty(HTMLElement.prototype, "scrollTo", { value() {}, configurable: true });
// jsdom has no layout; menu keyboard scrolling and active-item focus are covered in Chromium.
if (!Element.prototype.scrollIntoView) Object.defineProperty(Element.prototype, "scrollIntoView", { value() {}, configurable: true, writable: true });
// jsdom hides [popover] in its UA sheet but has no Popover or Web Animations API.
// Exercise mounted/open parts here; the real top layer is verified in Chromium.
if (!("showPopover" in HTMLElement.prototype)) {
  const style = document.createElement("style");
  style.textContent = "[popover][data-open]:not([hidden]) { display: block; }";
  document.head.append(style);
}
if (!Element.prototype.getAnimations) Object.defineProperty(Element.prototype, "getAnimations", { configurable: true, value: () => [] });
// jsdom does not implement modal dialogs. Native focus, inertness and Escape are tested in Chromium.
Object.assign(HTMLDialogElement.prototype, {
  showModal(this: HTMLDialogElement) {
    this.open = true;
  },
  close(this: HTMLDialogElement) {
    this.open = false;
  },
});
