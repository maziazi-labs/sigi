chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "sigi-verify-selection",
    title: "Verify selection with Sigi",
    contexts: ["selection"],
  });
  chrome.contextMenus.create({
    id: "sigi-verify-image",
    title: "Verify image with Sigi",
    contexts: ["image"],
  });
  chrome.contextMenus.create({
    id: "sigi-verify-link",
    title: "Verify link with Sigi",
    contexts: ["link"],
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (tab?.id !== undefined) {
    // Must be called synchronously inside user gesture without preceding await
    void chrome.sidePanel.open({ tabId: tab.id });
  }
  const pending = {
    type:
      info.menuItemId === "sigi-verify-image"
        ? "image"
        : info.menuItemId === "sigi-verify-link"
          ? "url"
          : "text",
    text: info.selectionText,
    url: info.linkUrl,
    media_url: info.srcUrl,
    ts: Date.now(),
  };
  void chrome.storage.session.set({ sigi_pending_verification: pending });
});

chrome.action.onClicked.addListener((tab) => {
  if (tab.id !== undefined) {
    void chrome.sidePanel.open({ tabId: tab.id });
  }
});
