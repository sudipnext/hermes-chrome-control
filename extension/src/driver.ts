// The browser-specific half of the extension. The shared core (handlers,
// site guard, Stop/Pause, overlay, tab group, badge, native connection) runs
// the same in every browser; a Driver does the page work:
//   CdpDriver (Chrome): chrome.debugger / CDP, trusted input.
//   DomDriver (Firefox): scripting.executeScript and tabs.captureVisibleTab.
import type { BrowserName, InputMode, MethodError } from "@hermes-chrome-control/shared";
import type { InputHandlers, ReaderHandlers, ScriptHandlers } from "./handlers.js";
import type { OverlayManager } from "./overlay-manager.js";
import type { TabController } from "./tabs.js";

export interface DriverContext {
  tabs: TabController;
  overlay: OverlayManager;
  /** Tell the MCP server about something that happened (dialogs). */
  emit(event: string, data: unknown): void;
  /** Ask the native host something (Firefox: trusted input over WebDriver BiDi). */
  hostRequest(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
  log(...args: unknown[]): void;
}

export interface Driver {
  readonly browser: BrowserName;
  /** How input reaches pages right now (Firefox: synthetic until WebDriver BiDi works). */
  readonly inputMode: InputMode;
  /** Why input is synthetic, or where trusted input comes from. */
  readonly inputNote?: string;
  /**
   * Check again how input will reach pages (status, popup), waiting at most
   * `waitMs` for the answer: after that, what's known now.
   */
  probeInput?(waitMs: number): Promise<{ inputMode: InputMode; inputNote?: string }>;
  readonly input: InputHandlers;
  readonly reader: ReaderHandlers;
  readonly scripts: ScriptHandlers;
  /**
   * Methods this driver can't do yet. They answer at once with an error
   * naming the browser, before any approval prompt.
   */
  readonly unsupported: ReadonlyMap<string, MethodError>;
  /** Hermes holds the tab (CDP attached, or page work done in Firefox): the control bar stays. */
  isAttached(tabId: number): boolean;
  /** Before a read or an approved action: make sure the page can answer. */
  beforePageWork(tabId: number): Promise<unknown>;
  /** After an action: throws DialogInterrupt if the action opened a dialog. */
  afterAction(tabId: number): Promise<void>;
  /** The tab left the Hermes group: let go of it. */
  release(tabId: number): Promise<void>;
  /** The tab closed. */
  forget(tabId: number): void;
  /** Stop: refuse page work with `stopped` until stopReported, and let go of every tab. */
  stop(stopped: MethodError): Promise<void>;
  stopReported(): void;
}
