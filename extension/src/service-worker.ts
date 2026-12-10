import {
  CONTROL_MESSAGE_TYPE,
  ErrorCodes,
  HERMES_GROUP_TITLE,
  MethodError,
  NATIVE_HOST_NAME,
  type ControlMessage,
  type ControlStatus,
} from "@hermes-chrome-control/shared";
import { AgentControl, STOPPED_MESSAGE } from "./control.js";
import { DebuggerSessions, type DebuggerApi } from "./debugger.js";
import { createHandlers, dispatch } from "./handlers.js";
import { InputController } from "./input.js";
import { NativeConnection } from "./native-connection.js";
import { OverlayManager } from "./overlay-manager.js";
import { PageReader } from "./page-reader.js";
import { HERMES_GROUP_COLOR, TabController } from "./tabs.js";

const log = (...args: unknown[]) => console.log("[hermes]", ...args);

/** The glow stays on this long after the last request, so it doesn't flicker between calls. */
const ACTIVE_LINGER_MS = 3_000;

const tabs = new TabController(chrome);

let lastActivity = 0;
let lingerTimer: ReturnType<typeof setTimeout> | undefined;
const isActive = () => control.state.pending > 0 || Date.now() - lastActivity < ACTIVE_LINGER_MS;

const overlay = new OverlayManager(
  {
    inject: async (tabId) => {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["overlay.js"] });
    },
    send: (tabId, message) => chrome.tabs.sendMessage(tabId, message),
  },
  () => ({ active: isActive(), paused: control.state.paused }),
  log,
);

const sessions = new DebuggerSessions(chrome.debugger as unknown as DebuggerApi, {
  log,
  onAttached: (tabId) => overlay.add(tabId),
  onEnded: (tabId) => overlay.remove(tabId),
  onDetached: (tabId, reason) => {
    forgetTab(tabId);
    if (reason === "canceled_by_user") log(`debugging of tab ${tabId} canceled by the user`);
  },
});
const reader = new PageReader(tabs, sessions);
const input = new InputController(tabs, sessions, {
  refs: reader,
  notifyPointer: (tabId, message) => overlay.pointer(tabId, message),
  hideOverlay: (tabId) => overlay.hide(tabId),
});

const control = new AgentControl({
  onStop: async () => {
    // Nothing reattaches until the agent has been told about the Stop.
    sessions.block(new MethodError(ErrorCodes.StoppedByUser, STOPPED_MESSAGE));
    await sessions.detachAll();
  },
  onStopReported: () => sessions.unblock(),
  onChange: () => {
    lastActivity = Date.now();
    overlay.broadcast();
    updateBadge();
    clearTimeout(lingerTimer);
    lingerTimer = setTimeout(() => overlay.broadcast(), ACTIVE_LINGER_MS + 50);
  },
});

function forgetTab(tabId: number): void {
  input.forget(tabId);
  reader.forget(tabId);
}

// Detach when a tab leaves the Hermes group; forget closed tabs (Chrome
// detaches those itself). A new document needs the overlay injected again.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "loading") overlay.navigated(tabId);
  if (change.status === "complete" && overlay.isControlled(tabId)) void overlay.ensure(tabId);
  if (change.groupId === undefined || !sessions.isAttached(tabId)) return;
  void tabs.isHermesGroup(change.groupId).then((inGroup) => {
    if (inGroup) return;
    forgetTab(tabId);
    return sessions.detach(tabId);
  });
});
chrome.tabs.onRemoved.addListener((tabId) => {
  sessions.forget(tabId);
  overlay.forget(tabId);
  forgetTab(tabId);
});
// Renaming or removing the group itself also takes its tabs out of Hermes
// control. The Hermes group keeps its colour.
chrome.tabGroups.onUpdated.addListener((group) => {
  if (group.title === HERMES_GROUP_TITLE && group.color !== HERMES_GROUP_COLOR) {
    chrome.tabGroups.update(group.id, { color: HERMES_GROUP_COLOR }).catch(() => {});
  }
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

let connected = false;

function updateBadge(): void {
  const [text, color, title] = !connected
    ? ["off", "#80868b", "Hermes: disconnected"]
    : control.state.paused
      ? ["||", "#f9ab00", "Hermes: paused"]
      : ["on", "#188038", "Hermes: connected"];
  void chrome.action.setBadgeText({ text }).catch(() => {});
  void chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  void chrome.action.setTitle({ title }).catch(() => {});
}

const connection = new NativeConnection({
  hostName: NATIVE_HOST_NAME,
  connect: (name) => chrome.runtime.connectNative(name),
  lastError: () => chrome.runtime.lastError?.message,
  log,
  onStateChange: (up) => {
    connected = up;
    updateBadge();
  },
  onMessage: (message, port) => {
    void control.run(message, (m) => dispatch(handlers, m)).then((response) => {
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

async function controlStatus(): Promise<ControlStatus> {
  const { tabs: list } = await tabs.list().catch(() => ({ tabs: [] }));
  return {
    connected,
    ...control.state,
    tabs: list.map((t) => ({ id: t.id, title: t.title, url: t.url, attached: sessions.isAttached(t.id) })),
  };
}

// Stop / Pause / Resume / status from the control bar and the popup.
chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;
  const m = message as Partial<ControlMessage> | null;
  if (m?.type !== CONTROL_MESSAGE_TYPE) return;
  void (async () => {
    if (m.action === "stop") {
      log("stopped by the user");
      await control.stop();
    } else if (m.action === "pause") control.pause();
    else if (m.action === "resume") control.resume();
    sendResponse(await controlStatus());
  })();
  return true;
});

updateBadge();

// An open native messaging port keeps the MV3 service worker alive, so one
// connection attempt per worker start is enough; the backoff loop handles drops.
connection.start();

chrome.runtime.onStartup.addListener(() => connection.start());
chrome.runtime.onInstalled.addListener(() => connection.start());
