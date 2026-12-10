// Chrome: page work over the DevTools protocol (chrome.debugger). Trusted
// input, the accessibility tree, Page.captureScreenshot, JavaScript dialogs.
import { Events, type MethodError } from "@hermes-chrome-control/shared";
import { DebuggerSessions, DialogInterrupt, type DebuggerApi } from "./debugger.js";
import type { Driver, DriverContext } from "./driver.js";
import { InputController } from "./input.js";
import { PageReader } from "./page-reader.js";
import { PageScripts } from "./scripting.js";

/** How long an action waits for its post-action dialog probe. */
const AFTER_ACTION_PROBE_MS = 1_500;

export interface CdpDriverApi {
  debugger: unknown;
  tabs: { get(tabId: number): Promise<{ status?: string }> };
}

export class CdpDriver implements Driver {
  readonly browser = "chrome" as const;
  readonly inputMode = "trusted" as const;
  readonly unsupported = new Map<string, MethodError>();
  readonly input: InputController;
  readonly reader: PageReader;
  readonly scripts: PageScripts;
  private readonly sessions: DebuggerSessions;

  constructor(api: CdpDriverApi, ctx: DriverContext) {
    const { tabs, overlay, emit, log } = ctx;
    this.sessions = new DebuggerSessions(api.debugger as DebuggerApi, {
      log,
      pageEvents: true,
      onDialog: (tabId, info) => {
        if (info) log(`dialog opened in tab ${tabId}: ${info.type}`);
        emit(info ? Events.DialogOpened : Events.DialogClosed, info ?? { tabId });
      },
      onAttached: (tabId) => overlay.add(tabId),
      isLoading: async (tabId) => (await api.tabs.get(tabId)).status === "loading",
      onEnded: (tabId) => overlay.remove(tabId),
      onDetached: (tabId, reason) => {
        this.forgetState(tabId);
        if (reason === "canceled_by_user") log(`debugging of tab ${tabId} canceled by the user`);
      },
    });
    this.reader = new PageReader(tabs, this.sessions);
    this.input = new InputController(tabs, this.sessions, {
      refs: this.reader,
      notifyPointer: (tabId, message) => overlay.pointer(tabId, message),
      hideOverlay: (tabId) => overlay.hide(tabId),
      passOverlay: (tabId) => overlay.passthrough(tabId),
    });
    this.scripts = new PageScripts(tabs, this.sessions);
  }

  private forgetState(tabId: number): void {
    this.input.forget(tabId);
    this.reader.forget(tabId);
  }

  isAttached(tabId: number): boolean {
    return this.sessions.isAttached(tabId);
  }

  beforePageWork(tabId: number): Promise<unknown> {
    return this.sessions.ready(tabId);
  }

  async afterAction(tabId: number): Promise<void> {
    const open = this.sessions.dialog(tabId);
    if (open) throw new DialogInterrupt(open);
    if (!this.sessions.isAttached(tabId)) return;
    // Catches a dialog the action's handlers opened. Bounded: if the action
    // started a navigation, the probe waits for it to commit.
    const probe = this.sessions.send(tabId, "Runtime.evaluate", { expression: "0" });
    await Promise.race([probe, new Promise((r) => setTimeout(r, AFTER_ACTION_PROBE_MS))]);
  }

  async release(tabId: number): Promise<void> {
    if (!this.sessions.isAttached(tabId)) return;
    this.forgetState(tabId);
    await this.sessions.detach(tabId);
  }

  forget(tabId: number): void {
    this.sessions.forget(tabId);
    this.forgetState(tabId);
  }

  async stop(stopped: MethodError): Promise<void> {
    // Nothing reattaches until the agent has been told about the Stop.
    this.sessions.block(stopped);
    await this.sessions.detachAll();
  }

  stopReported(): void {
    this.sessions.unblock();
  }
}
