import { describe, expect, it } from "vitest";
import { ErrorCodes } from "@hermes-chrome-control/shared";
import { DebuggerSessions, type DebuggeeLike, type DebuggerApi } from "../src/debugger.js";

/**
 * A debugger that behaves like Chrome with a navigation pending: renderer-side
 * commands (Runtime.evaluate) wait until the navigation ends, browser-side ones
 * answer at once, and Page.stopLoading ends it when `stoppable`.
 */
class PendingNavDebugger implements DebuggerApi {
  readonly commands: string[] = [];
  pending = false;
  stoppable = true;
  private readonly waiting: Array<() => void> = [];
  onDetach = { addListener: () => {}, removeListener: () => {} };

  async attach(): Promise<void> {}
  async detach(): Promise<void> {}

  async sendCommand(_target: DebuggeeLike, method: string): Promise<unknown> {
    this.commands.push(method);
    if (method === "Page.stopLoading") {
      if (this.stoppable) this.commit();
      return {};
    }
    if (method === "Runtime.evaluate" && this.pending) await new Promise<void>((r) => this.waiting.push(r));
    return { result: { value: 0 } };
  }

  commit(): void {
    this.pending = false;
    for (const r of this.waiting.splice(0)) r();
  }
}

const fast = { readyWaitMs: 30, readyRetryMs: 30 };

describe("DebuggerSessions.ready", () => {
  it("returns at once when the page answers", async () => {
    const api = new PendingNavDebugger();
    const sessions = new DebuggerSessions(api, fast);
    expect(await sessions.ready(1)).toEqual({ stoppedLoading: false });
    expect(api.commands).toEqual(["Runtime.evaluate"]);
  });

  it("waits for a navigation that commits in time without stopping it", async () => {
    const api = new PendingNavDebugger();
    api.pending = true;
    const sessions = new DebuggerSessions(api, { readyWaitMs: 1_000, readyRetryMs: 30 });
    setTimeout(() => api.commit(), 20);
    expect(await sessions.ready(1)).toEqual({ stoppedLoading: false });
    expect(api.commands).not.toContain("Page.stopLoading");
  });

  it("stops a navigation that never commits, then answers", async () => {
    const api = new PendingNavDebugger();
    api.pending = true;
    const sessions = new DebuggerSessions(api, { ...fast, isLoading: async () => true });
    expect(await sessions.ready(1)).toEqual({ stoppedLoading: true });
    expect(api.commands).toEqual(["Runtime.evaluate", "Page.stopLoading"]);
  });

  it("fails with page_unresponsive when stopping doesn't help", async () => {
    const api = new PendingNavDebugger();
    api.pending = true;
    api.stoppable = false;
    const sessions = new DebuggerSessions(api, { ...fast, isLoading: async () => true });
    await expect(sessions.ready(1)).rejects.toMatchObject({
      code: ErrorCodes.PageUnresponsive,
      message: expect.stringMatching(/even after stopping/),
    });
  });

  it("doesn't stop loading when the tab isn't loading (a stuck script)", async () => {
    const api = new PendingNavDebugger();
    api.pending = true;
    const sessions = new DebuggerSessions(api, { ...fast, isLoading: async () => false });
    await expect(sessions.ready(1)).rejects.toMatchObject({
      code: ErrorCodes.PageUnresponsive,
      message: expect.stringMatching(/script may be stuck/),
    });
    expect(api.commands).not.toContain("Page.stopLoading");
  });
});
