/**
 * Mode Privat TEE mirror (issue #59).
 *
 * The service worker asks the panel about the toggle in the very tick the
 * user changes it, so the mirror has to be updated synchronously — before
 * React re-renders. The e2e suite proves the panel answers with the current
 * toggle; this suite proves the recording itself does not wait for a render.
 */
import { describe, expect, it } from "vitest";
import {
  applyTeeToggle,
  isPrivateModeActive,
  setPrivateModeActive,
} from "../src/sidepanel/privateModeState.js";

describe("mode privat tee mirror", () => {
  it("records the toggle before React re-renders", () => {
    setPrivateModeActive(false);

    let mirrorAtRender: boolean | undefined;
    applyTeeToggle(true, {
      setPrivateModeTee: () => {
        mirrorAtRender = isPrivateModeActive();
      },
      clearPending: () => undefined,
    });

    // The mirror already holds the new value when the panel re-renders.
    expect(mirrorAtRender).toBe(true);
    expect(isPrivateModeActive()).toBe(true);
  });

  it("clears the staged payload only when private mode is enabled", () => {
    setPrivateModeActive(false);
    const cleared: boolean[] = [];
    const effects = {
      setPrivateModeTee: () => undefined,
      clearPending: () => {
        cleared.push(true);
      },
    };

    applyTeeToggle(true, effects);
    applyTeeToggle(false, effects);

    expect(cleared).toEqual([true]);
    expect(isPrivateModeActive()).toBe(false);
  });
});
