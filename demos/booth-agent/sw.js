// The only job of the service worker: open the side panel when the toolbar icon is clicked.
// All agent work happens in the panel page (sidepanel.js), which stays open while it runs.
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});
