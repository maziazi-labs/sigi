import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { isPrivateModeQuery } from "../lib/privateModeProtocol.js";
import { getPanelWindowId, setPanelWindowId } from "./panelScope.js";
import { respondToPrivateModeQuery } from "./privateModeResponder.js";
import { isPrivateModeActive } from "./privateModeState.js";
import "./styles.css";

declare global {
  interface Window {
    /**
     * Reads the Mode Privat TEE mirror of this panel.
     *
     * The e2e suite uses it to read the toggle in the very tick the user
     * changed it — the guarantee the service worker relies on when it asks
     * about private mode in the middle of a context-menu gesture.
     */
    __sigiPrivateModeActive?: () => boolean;
  }
}

window.__sigiPrivateModeActive = isPrivateModeActive;

void chrome.windows
  .getCurrent()
  .then((current) => {
    setPanelWindowId(current?.id);
  })
  .catch(() => undefined);

/**
 * The service worker asks this panel whether Mode Privat TEE is on before it
 * stages a context-menu payload. The listener is registered before React
 * renders, so a panel that was just opened by the same gesture can answer
 * right away.
 */
chrome.runtime.onMessage.addListener((message: unknown) => {
  if (!isPrivateModeQuery(message)) return false;

  void respondToPrivateModeQuery(message, {
    windowId: getPanelWindowId(),
    servedTabId: async () => {
      const windowId = getPanelWindowId();
      if (windowId === undefined) return undefined;
      const tabs = await chrome.tabs.query({
        active: true,
        windowId,
      });
      return tabs[0]?.id;
    },
    send: (payload) => chrome.runtime.sendMessage(payload),
  }).catch(() => undefined);

  return false;
});

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(<App />);
}
