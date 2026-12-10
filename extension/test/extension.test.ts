import { describe, expect, it } from "vitest";
import { createHandlers, dispatch } from "../src/handlers.js";
import { NativeConnection, type PortLike } from "../src/native-connection.js";

describe("dispatch", () => {
  const handlers = createHandlers({ version: "1.2.3" });

  it("answers ping with pong, the version and the Allow all sites setting", async () => {
    expect(await dispatch(handlers, { id: 1, method: "ping" })).toEqual({
      id: 1,
      result: { pong: true, version: "1.2.3", allowAllSites: false },
    });
    const on = createHandlers({ version: "1.2.3", allowAllSites: async () => true });
    expect(await dispatch(on, { id: 2, method: "ping" })).toMatchObject({ result: { allowAllSites: true } });
  });

  it("returns method_not_found for unknown methods", async () => {
    expect(await dispatch(handlers, { id: "x", method: "nope" })).toEqual({
      id: "x",
      error: { code: "method_not_found", message: "unknown method: nope" },
    });
  });

  it("turns handler exceptions into internal_error", async () => {
    const failing = new Map([["boom", () => { throw new Error("kaput"); }]]);
    expect(await dispatch(failing, { id: 2, method: "boom" })).toEqual({
      id: 2,
      error: { code: "internal_error", message: "kaput" },
    });
  });

  it("ignores messages that are not requests", async () => {
    expect(await dispatch(handlers, { event: "hello" })).toBeNull();
    expect(await dispatch(handlers, "junk")).toBeNull();
  });
});

class FakePort implements PortLike {
  messageListeners: Array<(m: unknown) => void> = [];
  disconnectListeners: Array<() => void> = [];
  sent: unknown[] = [];
  onMessage = { addListener: (cb: (m: unknown) => void) => this.messageListeners.push(cb) };
  onDisconnect = { addListener: (cb: () => void) => this.disconnectListeners.push(cb) };
  postMessage(m: unknown) { this.sent.push(m); }
  disconnect() {}
  drop() { for (const cb of this.disconnectListeners) cb(); }
  receive(m: unknown) { for (const cb of this.messageListeners) cb(m); }
}

function harness() {
  let now = 0;
  const timers: Array<{ cb: () => void; ms: number }> = [];
  const ports: FakePort[] = [];
  const received: unknown[] = [];
  const conn = new NativeConnection({
    hostName: "com.example.host",
    connect: () => {
      const p = new FakePort();
      ports.push(p);
      return p;
    },
    onMessage: (m) => received.push(m),
    setTimer: (cb, ms) => { timers.push({ cb, ms }); return timers.length; },
    clearTimer: () => {},
    now: () => now,
    initialDelayMs: 1000,
    maxDelayMs: 8000,
    stableAfterMs: 10_000,
  });
  return {
    conn, ports, timers, received,
    advance: (ms: number) => { now += ms; },
    fireLastTimer: () => timers[timers.length - 1]!.cb(),
  };
}

describe("NativeConnection", () => {
  it("connects on start and forwards messages", () => {
    const h = harness();
    h.conn.start();
    expect(h.ports).toHaveLength(1);
    h.ports[0]!.receive({ id: 1, method: "ping" });
    expect(h.received).toEqual([{ id: 1, method: "ping" }]);
    expect(h.conn.send({ hi: 1 })).toBe(true);
    expect(h.ports[0]!.sent).toEqual([{ hi: 1 }]);
  });

  it("reconnects with doubling backoff capped at the max", () => {
    const h = harness();
    h.conn.start();
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      h.ports[h.ports.length - 1]!.drop();
      expect(h.conn.connected).toBe(false);
      expect(h.conn.send({})).toBe(false);
      delays.push(h.timers[h.timers.length - 1]!.ms);
      h.fireLastTimer();
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 8000, 8000]);
    expect(h.ports).toHaveLength(7);
  });

  it("resets the backoff after a connection stays up", () => {
    const h = harness();
    h.conn.start();
    h.ports[0]!.drop();
    h.fireLastTimer();
    h.ports[1]!.drop();
    h.fireLastTimer();
    expect(h.conn.nextDelayMs).toBe(4000);
    h.advance(10_000);
    h.ports[2]!.drop();
    expect(h.timers[h.timers.length - 1]!.ms).toBe(1000);
  });

  it("stops reconnecting after stop()", () => {
    const h = harness();
    h.conn.start();
    h.conn.stop();
    h.ports[0]!.drop();
    expect(h.timers).toHaveLength(0);
  });
});
