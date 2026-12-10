// Keeps a native messaging port to the host open, reconnecting with
// exponential backoff whenever it drops (host not installed, host crashed,
// host exited because another instance owns the socket, ...).

export interface PortLike {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(cb: (message: unknown) => void): void };
  onDisconnect: { addListener(cb: () => void): void };
}

export interface NativeConnectionOptions {
  hostName: string;
  connect: (hostName: string) => PortLike;
  onMessage: (message: unknown, port: PortLike) => void;
  /** The port opened (true) or dropped (false). */
  onStateChange?: (connected: boolean) => void;
  /** Read after a disconnect, e.g. chrome.runtime.lastError?.message. */
  lastError?: () => string | undefined;
  log?: (...args: unknown[]) => void;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  now?: () => number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  /** A port that stays up this long resets the backoff. */
  stableAfterMs?: number;
}

export class NativeConnection {
  private port: PortLike | null = null;
  private timer: unknown = null;
  private delayMs: number;
  private connectedAt = 0;
  private stopped = false;
  private readonly opts: Required<Omit<NativeConnectionOptions, "lastError" | "onStateChange">> &
    Pick<NativeConnectionOptions, "lastError" | "onStateChange">;

  constructor(options: NativeConnectionOptions) {
    this.opts = {
      log: () => {},
      setTimer: (cb, ms) => setTimeout(cb, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      now: () => Date.now(),
      initialDelayMs: 1000,
      maxDelayMs: 30_000,
      stableAfterMs: 10_000,
      ...options,
    };
    this.delayMs = this.opts.initialDelayMs;
  }

  get connected(): boolean {
    return this.port !== null;
  }

  /** Current backoff delay; exposed for tests. */
  get nextDelayMs(): number {
    return this.delayMs;
  }

  start(): void {
    this.stopped = false;
    if (!this.port && this.timer === null) this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) this.opts.clearTimer(this.timer);
    this.timer = null;
    const port = this.port;
    this.port = null;
    port?.disconnect();
    if (port) this.opts.onStateChange?.(false);
  }

  /** Send to the host. Returns false if there is no open port. */
  send(message: unknown): boolean {
    if (!this.port) return false;
    this.port.postMessage(message);
    return true;
  }

  private connect(): void {
    this.timer = null;
    let port: PortLike;
    try {
      port = this.opts.connect(this.opts.hostName);
    } catch (err) {
      this.opts.log("connectNative threw", err);
      this.scheduleReconnect();
      return;
    }
    this.port = port;
    this.connectedAt = this.opts.now();
    port.onMessage.addListener((message) => this.opts.onMessage(message, port));
    this.opts.onStateChange?.(true);
    port.onDisconnect.addListener(() => {
      if (this.port !== port) return;
      this.port = null;
      this.opts.log("native host disconnected", this.opts.lastError?.());
      this.opts.onStateChange?.(false);
      if (this.opts.now() - this.connectedAt >= this.opts.stableAfterMs) {
        this.delayMs = this.opts.initialDelayMs;
      }
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = this.delayMs;
    this.delayMs = Math.min(this.delayMs * 2, this.opts.maxDelayMs);
    this.opts.log(`reconnecting in ${delay} ms`);
    this.timer = this.opts.setTimer(() => this.connect(), delay);
  }
}
