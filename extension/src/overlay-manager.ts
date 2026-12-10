// Service-worker side of the in-page overlay (src/overlay.ts): injects it
// into controlled tabs, forwards pointer events and agent state to it, and
// hides it while a screenshot is captured.
import {
  OVERLAY_STATE_MESSAGE_TYPE,
  type ApprovalRequest,
  OVERLAY_VISIBILITY_MESSAGE_TYPE,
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
  async hide(tabId: number): Promise<() => void> {
    const injected = this.injected.get(tabId);
    if (!injected) return () => {};
    const hide: OverlayVisibilityMessage = { type: OVERLAY_VISIBILITY_MESSAGE_TYPE, visible: false };
    // An injection still under way (it waits for the document to be idle,
    // which a pending navigation can hold up) must not hold up the capture.
    await Promise.race([
      injected.then((ok) => ok && this.api.send(tabId, hide).catch(() => {})),
      new Promise((r) => setTimeout(r, HIDE_TIMEOUT_MS)),
    ]);
    return () => {
      const show: OverlayVisibilityMessage = { type: OVERLAY_VISIBILITY_MESSAGE_TYPE, visible: true };
      void this.api.send(tabId, show).catch(() => {});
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
