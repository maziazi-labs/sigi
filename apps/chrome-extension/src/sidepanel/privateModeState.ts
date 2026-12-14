/**
 * Mode Privat TEE lives in React state only, so the toggle leaves no trace in
 * `chrome.storage.*`.
 *
 * The module-level mirror exists because the service worker asks the panel
 * whether private mode is on, and that answer has to reflect the toggle as it
 * is *now*. A `useEffect` that copies the React state into a ref runs one
 * render behind, so a context-menu click in the same tick as enabling private
 * mode would be answered with the previous value and the worker would stage a
 * payload the user believes is private.
 *
 * The change handler therefore updates this mirror synchronously, before React
 * re-renders.
 */
let privateModeActive = false;

/** Whether Mode Privat TEE is currently on in this panel. */
export function isPrivateModeActive(): boolean {
  return privateModeActive;
}

/** Records the new toggle value, in the same tick the user changed it. */
export function setPrivateModeActive(next: boolean): void {
  privateModeActive = next;
}
