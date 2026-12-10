import { describe, expect, it } from "vitest";
import { MethodError } from "@hermes-chrome-control/shared";
import { DebuggerSessions, type DebuggeeLike, type DebuggerApi, type DetachListener } from "../src/debugger.js";
import { imageDimensions } from "../src/image-size.js";

class FakeDebugger implements DebuggerApi {
  readonly attached = new Set<number>();
  attachCalls = 0;
  attachError: string | undefined;
  readonly commands: Array<[number, string]> = [];
  private readonly listeners = new Set<DetachListener>();
  onDetach = {
    addListener: (cb: DetachListener) => void this.listeners.add(cb),
    removeListener: (cb: DetachListener) => void this.listeners.delete(cb),
  };

  async attach(target: DebuggeeLike): Promise<void> {
    this.attachCalls++;
    await Promise.resolve();
    if (this.attachError) throw new Error(this.attachError);
    this.attached.add(target.tabId!);
  }

  async detach(target: DebuggeeLike): Promise<void> {
    this.attached.delete(target.tabId!);
    for (const l of this.listeners) l(target, "target_closed");
  }

  async sendCommand(target: DebuggeeLike, method: string): Promise<unknown> {
    if (!this.attached.has(target.tabId!)) throw new Error("Debugger is not attached to the tab");
    this.commands.push([target.tabId!, method]);
    return { ok: method };
  }

  /** Chrome detaching on its own (user cancel, tab closed). */
  external(tabId: number, reason: string): void {
    this.attached.delete(tabId);
    for (const l of this.listeners) l({ tabId }, reason);
  }
}

describe("DebuggerSessions", () => {
  it("attaches once per tab, even for concurrent commands", async () => {
    const api = new FakeDebugger();
    const sessions = new DebuggerSessions(api);
    const results = await Promise.all([sessions.send(1, "A"), sessions.send(1, "B"), sessions.send(2, "C")]);
    expect(results).toEqual([{ ok: "A" }, { ok: "B" }, { ok: "C" }]);
    expect(api.attachCalls).toBe(2);
    expect(sessions.isAttached(1)).toBe(true);
  });

  it("reports a user cancel once, then reattaches on the next call", async () => {
    const api = new FakeDebugger();
    const detached: Array<[number, string]> = [];
    const sessions = new DebuggerSessions(api, { onDetached: (t, r) => detached.push([t, r]) });
    await sessions.send(1, "A");
    api.external(1, "canceled_by_user");
    expect(detached).toEqual([[1, "canceled_by_user"]]);
    expect(sessions.isAttached(1)).toBe(false);
    const err = await sessions.send(1, "B").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MethodError);
    expect((err as MethodError).code).toBe("debugger_canceled");
    expect(api.attachCalls).toBe(1); // no silent reattach
    await sessions.send(1, "C");
    expect(api.attachCalls).toBe(2);
  });

  it("does not report its own detach", async () => {
    const api = new FakeDebugger();
    const detached: unknown[] = [];
    const sessions = new DebuggerSessions(api, { onDetached: (...a) => detached.push(a) });
    await sessions.send(1, "A");
    await sessions.detach(1);
    expect(detached).toEqual([]);
    expect(sessions.isAttached(1)).toBe(false);
    await sessions.detach(1); // no-op
  });

  it("turns attach failures into debugger_unavailable", async () => {
    const api = new FakeDebugger();
    api.attachError = "Another debugger is already attached to the tab with id: 1.";
    const sessions = new DebuggerSessions(api);
    const err = (await sessions.send(1, "A").catch((e: unknown) => e)) as MethodError;
    expect(err.code).toBe("debugger_unavailable");
    expect(err.message).toMatch(/Another debugger/);
  });

  it("reports a tab that went away mid-command", async () => {
    const api = new FakeDebugger();
    const sessions = new DebuggerSessions(api);
    await sessions.send(1, "A");
    api.external(1, "target_closed");
    // The session is gone, so the next call reattaches (tab still exists in the fake).
    await sessions.send(1, "B");
    expect(api.attachCalls).toBe(2);
  });

  it("detaches every tab, reports session ends, and refuses to attach while blocked", async () => {
    const api = new FakeDebugger();
    const events: string[] = [];
    const sessions = new DebuggerSessions(api, {
      onAttached: (t) => events.push(`attach ${t}`),
      onEnded: (t) => events.push(`end ${t}`),
    });
    await Promise.all([sessions.send(1, "A"), sessions.send(2, "B")]);
    sessions.block(new MethodError("stopped_by_user", "stopped by user"));
    await sessions.detachAll();
    expect(api.attached.size).toBe(0);
    expect(sessions.attachedTabs()).toEqual([]);
    expect(events.sort()).toEqual(["attach 1", "attach 2", "end 1", "end 2"]);
    const err = (await sessions.send(1, "C").catch((e: unknown) => e)) as MethodError;
    expect(err.code).toBe("stopped_by_user");
    expect(api.attachCalls).toBe(2);
    sessions.unblock();
    await sessions.send(1, "C");
    expect(api.attachCalls).toBe(3);
  });
});

describe("imageDimensions", () => {
  const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));

  it("reads PNG width and height", () => {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];
    png.push(0, 0, 0x06, 0x20, 0, 0, 0x03, 0x72, 8, 2, 0, 0, 0); // 1568 x 882
    expect(imageDimensions(b64(png))).toEqual({ width: 1568, height: 882 });
  });

  it("reads JPEG width and height past an APP segment", () => {
    const jpeg = [0xff, 0xd8];
    jpeg.push(0xff, 0xe0, 0, 6, 1, 2, 3, 4); // APP0, length 6
    jpeg.push(0xff, 0xc0, 0, 11, 8, 0x01, 0xe0, 0x02, 0x80, 3, 0, 0, 0, 0); // SOF0: 480 x 640
    expect(imageDimensions(b64(jpeg))).toEqual({ width: 640, height: 480 });
  });

  it("returns undefined for other data", () => {
    expect(imageDimensions(b64([1, 2, 3, 4, 5, 6]))).toBeUndefined();
  });
});
