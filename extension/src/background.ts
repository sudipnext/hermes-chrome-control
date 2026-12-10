// The browser-agnostic background: native connection, handler table, site
// guard, Stop/Pause, overlay, the Hermes tab group and the toolbar badge.
// The entry points (background-chrome.ts, background-firefox.ts) pass in
// their browser's API object and a Driver for the page work.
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
  isErrorResponse,
  isResponse,
} from "@hermes-chrome-control/shared";
import { AgentControl, STOPPED_MESSAGE } from "./control.js";
import type { Driver, DriverContext } from "./driver.js";
import { createHandlers, dispatch } from "./handlers.js";
import { NativeConnection } from "./native-connection.js";
import { OverlayManager } from "./overlay-manager.js";
import { SiteGuard, gateHandlers } from "./site-guard.js";
import { HERMES_GROUP_COLOR, TabController, type ChromeLike } from "./tabs.js";

/** The glow stays on this long after the last request, so it doesn't flicker between calls. */
const ACTIVE_LINGER_MS = 3_000;
/**
 * Ping (the status tool) waits this long at most for the trusted input check:
 * a quick answer (session open, nothing listening on localhost) is reported
 * at once; a slow one doesn't hold the ping up, and a later ping reports it.
 */
const PING_INPUT_WAIT_MS = 250;
/** The popup's wait for the same check. */
const POPUP_INPUT_WAIT_MS = 1_000;

/** The extension API object: `chrome` in Chrome, `browser` in Firefox (same shape, promise-based). */
export type ExtensionApi = typeof chrome;

export function startBackground(api: ExtensionApi, createDriver: (ctx: DriverContext) => Driver): void {
  const log = (...args: unknown[]) => console.log("[hermes]", ...args);

  const tabs = new TabController(api as unknown as ChromeLike);

  /** Mirror of the user's "Allow all sites" setting, for the badge and the control bar. */
  let allowAllSites = false;
  let lastActivity = 0;
  let lingerTimer: ReturnType<typeof setTimeout> | undefined;
  const isActive = () => control.state.pending > 0 || Date.now() - lastActivity < ACTIVE_LINGER_MS;

  const overlay = new OverlayManager(
    {
      inject: async (tabId) => {
        await api.scripting.executeScript({ target: { tabId }, files: ["overlay.js"] });
      },
      send: (tabId, message) => api.tabs.sendMessage(tabId, message),
    },
    (tabId) => ({ active: isActive(), paused: control.state.paused, approval: guard.pendingFor(tabId), allowAllSites }),
    log,
  );

  /** Tell the MCP server about something that happened in the browser. */
  function emit(event: string, data: unknown): void {
    const message: ProtocolEvent = { event, data };
    try {
      connection.send(message);
    } catch (err) {
      log("could not send event", event, err);
    }
  }

  // Requests to the native host (Firefox's trusted input). Their ids are
  // strings, so they can't collide with the host's numeric request ids.
  let nextHostId = 1;
  const hostPending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  function hostRequest(method: string, params?: unknown, timeoutMs = 10_000): Promise<unknown> {
    const id = `ext-${nextHostId++}`;
    return new Promise((resolve, reject) => {
      if (!connection.send({ id, method, params })) {
        reject(new MethodError(ErrorCodes.ExtensionDisconnected, "the native host is not connected"));
        return;
      }
      const timer = setTimeout(() => {
        hostPending.delete(id);
        reject(new MethodError(ErrorCodes.Timeout, `${method}: no answer from the native host within ${timeoutMs} ms`));
      }, timeoutMs);
      hostPending.set(id, { resolve, reject, timer });
    });
  }
  /** A response to one of our host requests: settle it. False for anything else. */
  function settleHostRequest(message: unknown): boolean {
    if (!isResponse(message) || typeof message.id !== "string") return false;
    const waiter = hostPending.get(message.id);
    if (!waiter) return false;
    hostPending.delete(message.id);
    clearTimeout(waiter.timer);
    if (isErrorResponse(message)) waiter.reject(new MethodError(message.error.code, message.error.message));
    else waiter.resolve(message.result);
    return true;
  }
  function dropHostRequests(): void {
    for (const [id, waiter] of hostPending) {
      clearTimeout(waiter.timer);
      // It was sent: it may have run.
      waiter.reject(new MethodError(ErrorCodes.Internal, "the native host disconnected before answering"));
      hostPending.delete(id);
    }
  }

  const driver = createDriver({ tabs, overlay, emit, hostRequest, log });

  const guard = new SiteGuard({
    local: api.storage.local,
    session: api.storage.session,
    // The prompt lives in the control bar, so the tab needs the overlay.
    showPrompt: (tabId) => overlay.add(tabId),
    // A refused prompt on a tab Hermes never attached to (Deny, timeout, Stop)
    // leaves nothing for the control bar to show: take it down rather than
    // claim Hermes is controlling the tab.
    onSettled: (tabId, approved) => {
      if (!approved && !driver.isAttached(tabId) && !guard.pendingFor(tabId)) overlay.remove(tabId);
    },
    onChange: () => {
      overlay.broadcast();
      updateBadge();
    },
  });

  const control = new AgentControl({
    onStop: async () => {
      const stopped = new MethodError(ErrorCodes.StoppedByUser, STOPPED_MESSAGE);
      // "Allow once" and "Deny" last until Stop.
      await Promise.all([driver.stop(stopped), guard.reset(stopped)]);
    },
    onStopReported: () => driver.stopReported(),
    onChange: () => {
      lastActivity = Date.now();
      overlay.broadcast();
      updateBadge();
      clearTimeout(lingerTimer);
      lingerTimer = setTimeout(() => overlay.broadcast(), ACTIVE_LINGER_MS + 50);
    },
  });

  // Let go of a tab when it leaves the Hermes group; forget closed tabs. A
  // new document needs the overlay injected again.
  api.tabs.onUpdated.addListener((tabId, change) => {
    if (change.status === "loading") overlay.navigated(tabId);
    if (change.status === "complete" && overlay.isControlled(tabId)) void overlay.ensure(tabId);
    if (change.groupId === undefined || !driver.isAttached(tabId)) return;
    void tabs.isHermesGroup(change.groupId).then((inGroup) => (inGroup ? undefined : driver.release(tabId)));
  });
  api.tabs.onRemoved.addListener((tabId) => {
    guard.forgetTab(tabId, new MethodError(ErrorCodes.TabNotFound, `tab ${tabId} closed while waiting for site approval`));
    driver.forget(tabId);
    overlay.forget(tabId);
  });
  // Renaming or removing the group itself also takes its tabs out of Hermes
  // control. The Hermes group keeps its colour.
  api.tabGroups.onUpdated.addListener((group) => {
    if (group.title === HERMES_GROUP_TITLE && group.color !== HERMES_GROUP_COLOR) {
      api.tabGroups.update(group.id, { color: HERMES_GROUP_COLOR }).catch(() => {});
    }
    void (async () => {
      if (await tabs.isHermesGroup(group.id)) return;
      for (const tab of await api.tabs.query({ groupId: group.id })) {
        if (tab.id !== undefined && driver.isAttached(tab.id)) await driver.release(tab.id);
      }
    })();
  });

  // User activity: with Chrome and Firefox both connected, the MCP server
  // defaults to the browser the user touched last.
  const userActivity = () => emit(Events.UserActivity, { at: Date.now() });
  api.windows.onFocusChanged.addListener((windowId) => {
    if (windowId !== api.windows.WINDOW_ID_NONE) userActivity();
  });
  api.tabs.onActivated.addListener(() => userActivity());

  const handlers = gateHandlers(
    createHandlers({
      version: api.runtime.getManifest().version,
      browser: driver.browser,
      inputMode: driver.inputMode,
      ...(driver.probeInput ? { inputStatus: () => driver.probeInput!(PING_INPUT_WAIT_MS) } : {}),
      allowAllSites: () => guard.allowAllSites(),
      tabs,
      input: driver.input,
      reader: driver.reader,
      scripts: driver.scripts,
    }),
    guard,
    tabs,
    {
      beforePageWork: (tabId) => driver.beforePageWork(tabId),
      afterAction: (tabId) => driver.afterAction(tabId),
    },
  );
  // Not supported in this browser: answer before any gate or prompt.
  for (const [method, error] of driver.unsupported) {
    handlers.set(method, () => {
      throw error;
    });
  }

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
    void api.action.setIcon({ path: { 16: `icons/${icon}-16.png`, 32: `icons/${icon}-32.png` } }).catch(() => {});
    void api.action.setBadgeText({ text }).catch(() => {});
    void api.action.setBadgeBackgroundColor({ color }).catch(() => {});
    void api.action.setTitle({ title }).catch(() => {});
  }

  const connection = new NativeConnection({
    hostName: NATIVE_HOST_NAME,
    connect: (name) => api.runtime.connectNative(name),
    lastError: () => api.runtime.lastError?.message,
    log,
    onStateChange: (up) => {
      connected = up;
      if (!up) dropHostRequests();
      updateBadge();
    },
    onMessage: (message, port) => {
      if (settleHostRequest(message)) return;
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
    // Firefox: is trusted input (WebDriver BiDi) available? Don't hold the popup up for long.
    const input = driver.probeInput ? await driver.probeInput(POPUP_INPUT_WAIT_MS).catch(() => undefined) : undefined;
    const inputNote = input ? input.inputNote : driver.inputNote;
    const { tabs: list } = await tabs.list().catch(() => ({ tabs: [] }));
    return {
      connected,
      ...control.state,
      tabs: list.map((t) => ({ id: t.id, title: t.title, url: t.url, attached: driver.isAttached(t.id) })),
      approvals: guard.pending(),
      inputMode: input?.inputMode ?? driver.inputMode,
      ...(inputNote ? { inputNote } : {}),
    };
  }

  // Stop / Pause / Resume / status from the control bar and the popup.
  api.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (sender.id !== api.runtime.id) return;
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
  api.storage.onChanged.addListener((changes, area) => {
    const change = changes[StorageKeys.AllowAllSites];
    if (area === "local" && change) applyAllowAllSites(change.newValue === true);
  });
  void guard.allowAllSites().then(applyAllowAllSites, () => {});

  updateBadge();

  // An open native messaging port keeps the background alive, so one
  // connection attempt per start is enough; the backoff loop handles drops.
  connection.start();

  api.runtime.onStartup.addListener(() => connection.start());
  api.runtime.onInstalled.addListener(() => connection.start());
}
