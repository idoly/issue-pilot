import { flush } from "solid-js";

/**
 * Saving disables a list's row actions and a reload can drop the row, so the focus a dialog or confirm hands
 * back may end on the page body. Put it on the same row's first enabled action, else on the list region; focus
 * the person already moved elsewhere is left alone.
 */
export function returnFocusToList(region: HTMLElement | undefined, rowKey?: string): void {
  flush();
  const active = document.activeElement;
  if (!region?.isConnected || (active && active !== document.body)) return;
  const row = rowKey === undefined ? undefined : [...region.querySelectorAll<HTMLElement>("[data-row-key]")].find((element) => element.dataset.rowKey === rowKey);
  (row?.querySelector<HTMLElement>("button:not(:disabled)") ?? region).focus({ preventScroll: true });
}
