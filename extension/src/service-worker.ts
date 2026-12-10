import { NATIVE_HOST_NAME } from "@hermes-chrome-control/shared";
import { DebuggerSessions, type DebuggerApi } from "./debugger.js";
import { createHandlers, dispatch } from "./handlers.js";
import { InputController } from "./input.js";
import { NativeConnection } from "./native-connection.js";
import { PageReader } from "./page-reader.js";
import { TabController } from "./tabs.js";

const log = (...args: unknown[]) => console.log("[hermes]", ...args);

const tabs = new TabController(chrome);

const sessions = new DebuggerSessions(chrome.debugger as unknown as DebuggerApi, {
  log,
  onDetached: (tabId, reason) => {
    forgetTab(tabId);
    if (reason === "canceled_by_user") log(`debugging of tab ${tabId} canceled by the user`);
  },
});
const reader = new PageReader(tabs, sessions);
const input = new InputController(tabs, sessions, {
  refs: reader,
  // The overlay content script (if present) draws the pointer; without one
  // there is no receiver and the message is dropped.
  notifyPointer: (tabId, message) => {
    chrome.tabs.sendMessage(tabId, message).catch(() => {});
  },
});

function forgetTab(tabId: number): void {
  input.forget(tabId);
  reader.forget(tabId);
}

// Detach when a tab leaves the Hermes group; forget closed tabs (Chrome
// detaches those itself).
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.groupId === undefined || !sessions.isAttached(tabId)) return;
  void tabs.isHermesGroup(change.groupId).then((inGroup) => {
    if (inGroup) return;
    forgetTab(tabId);
    return sessions.detach(tabId);
  });
});
chrome.tabs.onRemoved.addListener((tabId) => {
  sessions.forget(tabId);
  forgetTab(tabId);
});
// Renaming or removing the group itself also takes its tabs out of Hermes control.
chrome.tabGroups.onUpdated.addListener((group) => {
  void (async () => {
    if (await tabs.isHermesGroup(group.id)) return;
    for (const tab of await chrome.tabs.query({ groupId: group.id })) {
      if (tab.id !== undefined && sessions.isAttached(tab.id)) {
        forgetTab(tab.id);
        await sessions.detach(tab.id);
      }
    }
  })();
});

const handlers = createHandlers({
  version: chrome.runtime.getManifest().version,
  tabs,
  input,
  reader,
});

const connection = new NativeConnection({
  hostName: NATIVE_HOST_NAME,
  connect: (name) => chrome.runtime.connectNative(name),
  lastError: () => chrome.runtime.lastError?.message,
  log,
  onMessage: (message, port) => {
    void dispatch(handlers, message).then((response) => {
      if (!response) return;
      try {
        port.postMessage(response);
      } catch (err) {
        // The port closed while the handler ran; the requester gets
        // extension_disconnected from the host.
        log("could not post response", err);
      }
    });
  },
});

// An open native messaging port keeps the MV3 service worker alive, so one
// connection attempt per worker start is enough; the backoff loop handles drops.
connection.start();

chrome.runtime.onStartup.addListener(() => connection.start());
chrome.runtime.onInstalled.addListener(() => connection.start());
