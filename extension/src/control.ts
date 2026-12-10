// Stop and Pause. Every request from the agent goes through AgentControl.run:
//
// - Pause holds new requests (they wait, queued) until Resume; requests
//   already running finish.
// - Stop answers every running and queued request with stopped_by_user,
//   clears a pause, and runs the onStop hook (the service worker detaches the
//   debugger from all tabs there). The next request after a Stop also fails
//   with stopped_by_user, so an agent that was between calls learns about it;
//   the one after that runs normally.
import {
  ErrorCodes,
  Methods,
  errorResponse,
  isRequest,
  type Response,
} from "@hermes-chrome-control/shared";

/** Methods that never touch a page: not held by Pause or failed by Stop. */
const EXEMPT = new Set<string>([Methods.Ping]);

export const STOPPED_MESSAGE =
  "stopped by user: the user pressed Stop in Chrome, ending Hermes's control of the browser. " +
  "Don't retry on your own; ask the user how to continue.";

export interface AgentControlState {
  paused: boolean;
  /** Requests running or waiting on a pause. */
  pending: number;
}

export interface AgentControlOptions {
  /** Runs once per Stop, after pending requests were answered. */
  onStop?: () => void | Promise<void>;
  /** After the stop report was delivered and requests run normally again. */
  onStopReported?: () => void;
  /** Pause, resume, or the pending count changed. */
  onChange?: (state: AgentControlState) => void;
}

interface Pending {
  id: string | number;
  method: string;
  settle: (response: Response) => void;
}

export class AgentControl {
  private paused = false;
  private stopUnreported = false;
  private readonly pending = new Set<Pending>();
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly options: AgentControlOptions = {}) {}

  get state(): AgentControlState {
    return { paused: this.paused, pending: this.pending.size };
  }

  /**
   * Run one message through `exec` (the dispatcher), subject to Stop and
   * Pause. Non-requests go straight through.
   */
  async run(message: unknown, exec: (message: unknown) => Promise<Response | null>): Promise<Response | null> {
    if (!isRequest(message) || EXEMPT.has(message.method)) return exec(message);
    const { id, method } = message;
    if (this.stopUnreported) {
      this.stopUnreported = false;
      this.options.onStopReported?.();
      return errorResponse(id, ErrorCodes.StoppedByUser, STOPPED_MESSAGE);
    }
    let settled = false;
    let resolve!: (response: Response) => void;
    const outcome = new Promise<Response>((r) => (resolve = r));
    const settle = (response: Response) => {
      if (settled) return;
      settled = true;
      resolve(response);
    };
    const entry: Pending = { id, method, settle };
    this.pending.add(entry);
    this.changed();
    try {
      if (this.paused) {
        await new Promise<void>((release) => this.waiting.push(release));
        // Stop answered this request while it waited: don't run it.
        if (settled) return await outcome;
      }
      void exec(message).then(
        (response) => settle(response ?? errorResponse(id, ErrorCodes.Internal, "no response")),
        (err: unknown) => settle(errorResponse(id, ErrorCodes.Internal, String(err))),
      );
      return await outcome;
    } finally {
      this.pending.delete(entry);
      this.changed();
    }
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.changed();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    for (const release of this.waiting.splice(0)) release();
    this.changed();
  }

  async stop(): Promise<void> {
    this.stopUnreported = true;
    this.paused = false;
    for (const entry of this.pending) {
      entry.settle(
        errorResponse(entry.id, ErrorCodes.StoppedByUser, `${STOPPED_MESSAGE} (${entry.method} was cancelled)`),
      );
    }
    // Waiters see their outcome settled and return without running.
    for (const release of this.waiting.splice(0)) release();
    this.changed();
    await this.options.onStop?.();
  }

  private changed(): void {
    this.options.onChange?.(this.state);
  }
}
