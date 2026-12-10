// chrome.debugger sessions, one per tab, attached on first use. Only tabs the
// caller has already checked are in the Hermes group get here; a tab that
// leaves the group, or closes, is detached.
//
// When the user clicks Cancel on Chrome's "is debugging this browser" banner,
// Chrome detaches with reason "canceled_by_user". We don't reattach behind
// their back: the next command for that tab fails with debugger_canceled, and
// only a later call (the agent retrying on purpose) attaches again.
import { ErrorCodes, MethodError } from "@hermes-chrome-control/shared";

export const CDP_VERSION = "1.3";

export interface DebuggeeLike {
  tabId?: number;
}

interface EventLike<F> {
  addListener(cb: F): void;
  removeListener(cb: F): void;
}

export type DetachListener = (source: DebuggeeLike, reason: string) => void;

export interface DebuggerApi {
  attach(target: DebuggeeLike, requiredVersion: string): Promise<void>;
  detach(target: DebuggeeLike): Promise<void>;
  sendCommand(target: DebuggeeLike, method: string, params?: object): Promise<unknown>;
  onDetach: EventLike<DetachListener>;
}

export interface DebuggerSessionsOptions {
  /** Called when a session ends for a reason other than our own detach. */
  onDetached?: (tabId: number, reason: string) => void;
  /** A session started. */
  onAttached?: (tabId: number) => void;
  /** A session ended, for any reason (including our own detach). */
  onEnded?: (tabId: number) => void;
  log?: (...args: unknown[]) => void;
}

export class DebuggerSessions {
  private readonly attached = new Set<number>();
  /** When each session was attached (ms since epoch). */
  private readonly attachedAt = new Map<number, number>();
  private readonly attaching = new Map<number, Promise<void>>();
  /** Tabs whose session the user canceled, not yet reported to the agent. */
  private readonly canceled = new Set<number>();
  /** Tabs we are detaching ourselves, so onDetach doesn't treat it as external. */
  private readonly detaching = new Set<number>();
  /** While set, attaching fails with this error (the user pressed Stop). */
  private blocked: MethodError | null = null;

  private readonly onDetach: DetachListener = (source, reason) => {
    const tabId = source.tabId;
    if (tabId === undefined) return;
    const was = this.attached.delete(tabId);
    if (this.detaching.has(tabId)) return;
    if (was) this.options.onEnded?.(tabId);
    if (reason === "canceled_by_user") this.canceled.add(tabId);
    this.options.onDetached?.(tabId, reason);
  };

  constructor(
    private readonly api: DebuggerApi,
    private readonly options: DebuggerSessionsOptions = {},
  ) {
    api.onDetach.addListener(this.onDetach);
  }

  isAttached(tabId: number): boolean {
    return this.attached.has(tabId);
  }

  attachedTabs(): number[] {
    return [...this.attached];
  }

  /** Refuse to attach (throwing `error`) until unblock(); sessions already attached stay. */
  block(error: MethodError): void {
    this.blocked = error;
  }

  unblock(): void {
    this.blocked = null;
  }

  /** Milliseconds since this tab's session was attached (Infinity if unknown). */
  attachedFor(tabId: number): number {
    const at = this.attachedAt.get(tabId);
    return at === undefined ? Number.POSITIVE_INFINITY : Date.now() - at;
  }

  /** Attach to the tab unless already attached. */
  async ensureAttached(tabId: number): Promise<void> {
    if (this.canceled.has(tabId)) {
      this.canceled.delete(tabId);
      throw new MethodError(
        ErrorCodes.DebuggerCanceled,
        `the user canceled debugging of tab ${tabId} (Cancel on Chrome's debugging banner), so Hermes stopped ` +
          "controlling it. Ask the user before trying again; the next call will reattach.",
      );
    }
    if (this.attached.has(tabId)) return;
    if (this.blocked) throw this.blocked;
    const pending = this.attaching.get(tabId);
    if (pending) return pending;
    const attach = this.api
      .attach({ tabId }, CDP_VERSION)
      .then(() => {
        this.attached.add(tabId);
        this.attachedAt.set(tabId, Date.now());
        this.options.onAttached?.(tabId);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        // Already attached by us (e.g. the worker restarted and lost its state).
        if (/already attached/i.test(message) && !/another/i.test(message)) {
          this.attached.add(tabId);
          this.options.onAttached?.(tabId);
          return;
        }
        throw new MethodError(ErrorCodes.DebuggerUnavailable, `cannot attach the debugger to tab ${tabId}: ${message}`);
      })
      .finally(() => this.attaching.delete(tabId));
    this.attaching.set(tabId, attach);
    return attach;
  }

  /** Send a CDP command, attaching first if needed. */
  async send<T = unknown>(tabId: number, method: string, params?: object): Promise<T> {
    await this.ensureAttached(tabId);
    try {
      return (await this.api.sendCommand({ tabId }, method, params)) as T;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!this.attached.has(tabId)) {
        // Detached mid-command (tab closed, user canceled).
        if (this.canceled.has(tabId)) return this.send(tabId, method, params);
        throw new MethodError(ErrorCodes.TabNotFound, `tab ${tabId} went away during ${method}: ${message}`);
      }
      throw new MethodError(ErrorCodes.Internal, `${method} failed: ${message}`);
    }
  }

  /** Detach if attached. Never throws. */
  async detach(tabId: number): Promise<void> {
    this.canceled.delete(tabId);
    if (!this.attached.has(tabId)) return;
    this.attached.delete(tabId);
    this.detaching.add(tabId);
    try {
      await this.api.detach({ tabId });
    } catch (err) {
      this.options.log?.("detach failed", tabId, err);
    } finally {
      this.detaching.delete(tabId);
      this.options.onEnded?.(tabId);
    }
  }

  /** Detach from every tab. Never throws. */
  async detachAll(): Promise<void> {
    await Promise.all(this.attachedTabs().map((tabId) => this.detach(tabId)));
  }

  /** The tab closed: Chrome detaches by itself; forget it. */
  forget(tabId: number): void {
    if (this.attached.delete(tabId)) this.options.onEnded?.(tabId);
    this.canceled.delete(tabId);
  }

  dispose(): void {
    this.api.onDetach.removeListener(this.onDetach);
  }
}
