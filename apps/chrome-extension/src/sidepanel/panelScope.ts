/**
 * The window this panel belongs to.
 *
 * The panel document is created for the window that was active at that
 * moment, so the id is captured once and stays correct even when the user
 * focuses another window later.
 *
 * Every message the worker broadcasts reaches all open panels, so the panel
 * uses this scope to ignore the messages that are about another window.
 */
let panelWindowId: number | undefined;

export function setPanelWindowId(windowId: number | undefined): void {
  panelWindowId = windowId;
}

export function getPanelWindowId(): number | undefined {
  return panelWindowId;
}

/** Whether a message about the given window is meant for this panel. */
export function servesWindow(windowId: number): boolean {
  return panelWindowId !== undefined && panelWindowId === windowId;
}
