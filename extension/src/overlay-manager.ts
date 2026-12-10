// Service-worker side of the in-page overlay (src/overlay.ts): injects it
// into controlled tabs, forwards pointer events and agent state to it, hides
// it while a screenshot is captured, and lets the agent's own mouse events
// through the control bar.
import {
  OVERLAY_PASSTHROUGH_MESSAGE_TYPE,
  OVERLAY_STATE_MESSAGE_TYPE,
  type ApprovalRequest,
  OVERLAY_VISIBILITY_MESSAGE_TYPE,
  type OverlayPassthroughMessage,
  type OverlayStateMessage,
  type OverlayVisibilityMessage,
  type PointerMessage,
} from "@hermes-chrome-control/shared";

export interface OverlayApi {
  /** Run the overlay content script in the tab's top frame. */
  inject(tabId: number): Promise<void>;
  /** chrome.tabs.sendMessage; rejects when the tab has no listener. */
  send(tabId: number, message: unknown): Promise<unknown>;
}

export interface OverlayState {
  active: boolean;
  paused: boolean;
  approval: ApprovalRequest | null;
  allowAllSites: boolean;
}

/** How long to wait for the overlay to confirm it is hidden before capturing anyway. */
const HIDE_TIMEOUT_MS = 500;

export class OverlayManager {
  /** Tabs with an injection done or under way, per document (cleared on navigation). */
  private readonly injected = new Map<number, Promise<boolean>>();
  /** Tabs that should carry the overlay (the debugger is attached). */
  private readonly controlled = new Set<number>();

  constructor(
    private readonly api: OverlayApi,
    private readonly state: (tabId: number) => OverlayState,
    private readonly log: (...args: unknown[]) => void = () => {},
  ) {}

  isControlled(tabId: number): boolean {
    return this.controlled.has(tabId);
  }

  /** The tab came under control: inject now. */
  add(tabId: number): void {
    this.controlled.add(tabId);
    void this.ensure(tabId);
  }

  /** Control ended: remove the overlay from the page. */
  remove(tabId: number): void {
    if (!this.controlled.delete(tabId)) return;
    const had = this.injected.has(tabId);
    this.injected.delete(tabId);
    if (had) void this.api.send(tabId, this.stateMessage(tabId, false)).catch(() => {});
  }

  /** The tab closed. */
  forget(tabId: number): void {
    this.controlled.delete(tabId);
    this.injected.delete(tabId);
  }

  /** The tab started loading a new document: the old overlay is gone. */
  navigated(tabId: number): void {
    this.injected.delete(tabId);
  }

  /** Inject the overlay unless this document already has it. Resolves to whether it is there. */
  ensure(tabId: number): Promise<boolean> {
    if (!this.controlled.has(tabId)) return Promise.resolve(false);
    let done = this.injected.get(tabId);
    if (!done) {
      done = this.api
        .inject(tabId)
        .then(async () => {
          await this.api.send(tabId, this.stateMessage(tabId, true)).catch(() => {});
          return true;
        })
        .catch((err: unknown) => {
          // chrome:// pages, the Web Store, a navigation racing the injection.
          this.log("overlay injection failed", tabId, err instanceof Error ? err.message : err);
          if (this.injected.get(tabId) === done) this.injected.delete(tabId);
          return false;
        });
      this.injected.set(tabId, done);
    }
    return done;
  }

  pointer(tabId: number, message: PointerMessage): void {
    void this.ensure(tabId).then((ok) => ok && this.api.send(tabId, message).catch(() => {}));
  }

  /**
   * Hide the overlay for a screenshot. Resolves once the page confirmed (or
   * after a short timeout) to a function that shows it again.
   */
  hide(tabId: number): Promise<() => void> {
    const message = (visible: boolean): OverlayVisibilityMessage => ({ type: OVERLAY_VISIBILITY_MESSAGE_TYPE, visible });
    return this.toggle(tabId, message(false), message(true));
  }

  /**
   * Let the agent's mouse events through the control bar while they are
   * dispatched. Resolves once the page confirmed (or after a short timeout)
   * to a function that makes the bar clickable again.
   */
  passthrough(tabId: number): Promise<() => void> {
    const message = (passthrough: boolean): OverlayPassthroughMessage => ({
      type: OVERLAY_PASSTHROUGH_MESSAGE_TYPE,
      passthrough,
    });
    return this.toggle(tabId, message(true), message(false));
  }

  private async toggle(tabId: number, on: unknown, off: unknown): Promise<() => void> {
    const injected = this.injected.get(tabId);
    if (!injected) return () => {};
    // An injection still under way (it waits for the document to be idle,
    // which a pending navigation can hold up) must not hold up the action.
    let sent = false;
    let restored = false;
    await Promise.race([
      injected.then(async (ok) => {
        // Too late: the action is over, and an "on" now would never be undone.
        if (!ok || restored) return;
        sent = true;
        await this.api.send(tabId, on).catch(() => {});
      }),
      new Promise((r) => setTimeout(r, HIDE_TIMEOUT_MS)),
    ]);
    return () => {
      restored = true;
      if (sent) void this.api.send(tabId, off).catch(() => {});
    };
  }

  /** Push the current state to every overlay. */
  broadcast(): void {
    for (const [tabId, injected] of this.injected) {
      void injected.then((ok) => ok && this.api.send(tabId, this.stateMessage(tabId, true)).catch(() => {}));
    }
  }

  private stateMessage(tabId: number, controlled: boolean): OverlayStateMessage {
    return { type: OVERLAY_STATE_MESSAGE_TYPE, controlled, ...this.state(tabId) };
  }
}
