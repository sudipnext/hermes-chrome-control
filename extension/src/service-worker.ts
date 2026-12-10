import {
  APPROVAL_DECISION_MESSAGE_TYPE,
  CONTROL_MESSAGE_TYPE,
  ErrorCodes,
  Events,
  HERMES_GROUP_TITLE,
  MethodError,
  NATIVE_HOST_NAME,
  StorageKeys,
  type ApprovalDecisionMessage,
  type ControlMessage,
  type ControlStatus,
  type Event as ProtocolEvent,
} from "@hermes-chrome-control/shared";
import { AgentControl, STOPPED_MESSAGE } from "./control.js";
import { DebuggerSessions, DialogInterrupt, type DebuggerApi } from "./debugger.js";
import { createHandlers, dispatch } from "./handlers.js";
import { InputController } from "./input.js";
import { NativeConnection } from "./native-connection.js";
import { OverlayManager } from "./overlay-manager.js";
import { PageReader } from "./page-reader.js";
import { PageScripts } from "./scripting.js";
import { SiteGuard, gateHandlers } from "./site-guard.js";
import { HERMES_GROUP_COLOR, TabController } from "./tabs.js";

const log = (...args: unknown[]) => console.log("[hermes]", ...args);

/** The glow stays on this long after the last request, so it doesn't flicker between calls. */
const ACTIVE_LINGER_MS = 3_000;
/** How long an action waits for its post-action dialog probe. */
const AFTER_ACTION_PROBE_MS = 1_500;

const tabs = new TabController(chrome);

/** Mirror of the user's "Allow all sites" setting, for the badge and the control bar. */
let allowAllSites = false;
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
  (tabId) => ({ active: isActive(), paused: control.state.paused, approval: guard.pendingFor(tabId), allowAllSites }),
  log,
);

const guard = new SiteGuard({
  local: chrome.storage.local,
  session: chrome.storage.session,
  // The prompt lives in the control bar, so the tab needs the overlay.
  showPrompt: (tabId) => overlay.add(tabId),
  // A refused prompt on a tab Hermes never attached to (Deny, timeout, Stop)
  // leaves nothing for the control bar to show: take it down rather than
  // claim Hermes is controlling the tab.
  onSettled: (tabId, approved) => {
    if (!approved && !sessions.isAttached(tabId) && !guard.pendingFor(tabId)) overlay.remove(tabId);
  },
  onChange: () => {
    overlay.broadcast();
    updateBadge();
  },
});

/** Tell the MCP server about something that happened in a tab. */
function emit(event: string, data: unknown): void {
  const message: ProtocolEvent = { event, data };
  try {
    connection.send(message);
  } catch (err) {
    log("could not send event", event, err);
  }
}

const sessions = new DebuggerSessions(chrome.debugger as unknown as DebuggerApi, {
  log,
  pageEvents: true,
  onDialog: (tabId, info) => {
    if (info) log(`dialog opened in tab ${tabId}: ${info.type}`);
    emit(info ? Events.DialogOpened : Events.DialogClosed, info ?? { tabId });
  },
  onAttached: (tabId) => overlay.add(tabId),
  isLoading: async (tabId) => (await chrome.tabs.get(tabId)).status === "loading",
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
  passOverlay: (tabId) => overlay.passthrough(tabId),
});
const scripts = new PageScripts(tabs, sessions);

const control = new AgentControl({
  onStop: async () => {
    // Nothing reattaches until the agent has been told about the Stop.
    const stopped = new MethodError(ErrorCodes.StoppedByUser, STOPPED_MESSAGE);
    sessions.block(stopped);
    // "Allow once" and "Deny" last until Stop.
    await guard.reset(stopped);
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
  guard.forgetTab(tabId, new MethodError(ErrorCodes.TabNotFound, `tab ${tabId} closed while waiting for site approval`));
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

const handlers = gateHandlers(
  createHandlers({
    version: chrome.runtime.getManifest().version,
    allowAllSites: () => guard.allowAllSites(),
    tabs,
    input,
    reader,
    scripts,
  }),
  guard,
  tabs,
  {
    beforePageWork: (tabId) => sessions.ready(tabId),
    afterAction: async (tabId) => {
      const open = sessions.dialog(tabId);
      if (open) throw new DialogInterrupt(open);
      if (!sessions.isAttached(tabId)) return;
      // Catches a dialog the action's handlers opened. Bounded: if the action
      // started a navigation, the probe waits for it to commit.
      const probe = sessions.send(tabId, "Runtime.evaluate", { expression: "0" });
      await Promise.race([probe, new Promise((r) => setTimeout(r, AFTER_ACTION_PROBE_MS))]);
    },
  },
);

let connected = false;

function updateBadge(): void {
  const [text, color, title] = !connected
    ? ["off", "#80868b", "Hermes: disconnected"]
    : guard.pending().length > 0
      ? ["?", "#1a73e8", "Hermes: waiting for you to allow a site"]
      : control.state.paused
      ? ["||", "#f9ab00", "Hermes: paused"]
      : allowAllSites
        ? ["all", "#c5221f", "Hermes: connected · all sites allowed"]
        : ["on", "#188038", "Hermes: connected"];
  const icon = !connected ? "off" : allowAllSites ? "all" : "icon";
  void chrome.action.setIcon({ path: { 16: `icons/${icon}-16.png`, 32: `icons/${icon}-32.png` } }).catch(() => {});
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
    approvals: guard.pending(),
  };
}

// Stop / Pause / Resume / status from the control bar and the popup.
chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;
  const decision = message as Partial<ApprovalDecisionMessage> | null;
  if (decision?.type === APPROVAL_DECISION_MESSAGE_TYPE) {
    const { id, decision: answer } = decision;
    if (typeof id !== "string" || (answer !== "once" && answer !== "always" && answer !== "deny")) return;
    void (async () => {
      const known = await guard.decide(id, answer);
      if (known) log(`site approval ${id}: ${answer}`);
      sendResponse(await controlStatus());
    })();
    return true;
  }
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

// "Allow all sites" is switched in the popup only; the agent can't write it.
function applyAllowAllSites(on: boolean): void {
  if (on === allowAllSites) return;
  allowAllSites = on;
  log(`allow all sites: ${on ? "on" : "off"}`);
  // Actions waiting on a prompt go ahead.
  if (on) guard.approvePending();
  updateBadge();
  overlay.broadcast();
}
chrome.storage.onChanged.addListener((changes, area) => {
  const change = changes[StorageKeys.AllowAllSites];
  if (area === "local" && change) applyAllowAllSites(change.newValue === true);
});
void guard.allowAllSites().then(applyAllowAllSites, () => {});

updateBadge();

// An open native messaging port keeps the MV3 service worker alive, so one
// connection attempt per worker start is enough; the backoff loop handles drops.
connection.start();

chrome.runtime.onStartup.addListener(() => connection.start());
chrome.runtime.onInstalled.addListener(() => connection.start());
