import { spawn } from "node:child_process";
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ErrorCodes,
  LineDecoder,
  MethodError,
  NativeMessageDecoder,
  encodeLine,
  encodeNativeMessage,
} from "@hermes-chrome-control/shared";
import { startHost, type Host } from "../src/host.js";
import { HostAlreadyRunningError, removeStaleSocket } from "../src/socket.js";

/** Plays the extension's side of the native messaging pipe. */
class FakeExtension {
  readonly toHost = new PassThrough();
  readonly fromHost = new PassThrough();
  private readonly decoder = new NativeMessageDecoder();
  private readonly queue: unknown[] = [];
  private waiters: Array<(m: unknown) => void> = [];

  constructor() {
    this.fromHost.on("data", (chunk: Buffer) => {
      for (const m of this.decoder.push(chunk)) {
        const waiter = this.waiters.shift();
        if (waiter) waiter(m);
        else this.queue.push(m);
      }
    });
  }

  next(): Promise<any> {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  send(message: unknown) {
    this.toHost.write(encodeNativeMessage(message));
  }
}

class Client {
  private readonly decoder = new LineDecoder();
  private readonly queue: unknown[] = [];
  private waiters: Array<(m: unknown) => void> = [];
  closed: Promise<void>;

  constructor(readonly socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      for (const m of this.decoder.push(chunk)) {
        const waiter = this.waiters.shift();
        if (waiter) waiter(m);
        else this.queue.push(m);
      }
    });
    this.closed = new Promise((resolve) => socket.on("close", () => resolve()));
  }

  static connect(path: string): Promise<Client> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(path, () => resolve(new Client(socket)));
      socket.once("error", reject);
    });
  }

  next(): Promise<any> {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  send(message: unknown) {
    this.socket.write(encodeLine(message));
  }
}

let dir: string;
let socketPath: string;
let ext: FakeExtension;
let host: Host;
const logs: string[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hcc-host-"));
  socketPath = join(dir, "host.sock");
  ext = new FakeExtension();
  host = await startHost({
    socketPath,
    input: ext.toHost,
    output: ext.fromHost,
    log: (...args) => logs.push(args.map(String).join(" ")),
  });
});

afterEach(async () => {
  await host.close("test done");
  rmSync(dir, { recursive: true, force: true });
});

describe("native host relay", () => {
  it("creates the socket with mode 0600", () => {
    const stat = lstatSync(socketPath);
    expect(stat.isSocket()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it("relays a request to the extension and the response back under the client's id", async () => {
    const client = await Client.connect(socketPath);
    client.send({ id: "abc", method: "ping", params: { x: 1 } });
    const forwarded = await ext.next();
    expect(forwarded).toMatchObject({ method: "ping", params: { x: 1 } });
    expect(typeof forwarded.id).toBe("number");
    ext.send({ id: forwarded.id, result: { pong: true, version: "0.1.0" } });
    expect(await client.next()).toEqual({ id: "abc", result: { pong: true, version: "0.1.0" } });
    client.socket.destroy();
  });

  it("matches out-of-order responses by id", async () => {
    const client = await Client.connect(socketPath);
    client.send({ id: 1, method: "a" });
    client.send({ id: 2, method: "b" });
    const a = await ext.next();
    const b = await ext.next();
    ext.send({ id: b.id, result: "B" });
    ext.send({ id: a.id, error: { code: "x", message: "A failed" } });
    expect(await client.next()).toEqual({ id: 2, result: "B" });
    expect(await client.next()).toEqual({ id: 1, error: { code: "x", message: "A failed" } });
    client.socket.destroy();
  });

  it("answers extension requests through onExtensionRequest, keeping MethodError codes", async () => {
    await host.close("restart with a handler");
    ext = new FakeExtension();
    host = await startHost({
      socketPath,
      input: ext.toHost,
      output: ext.fromHost,
      log: () => {},
      onExtensionRequest: async (method, params) => {
        if (method === "bidi.connect") return { available: true, params };
        throw new MethodError(ErrorCodes.BidiUnavailable, "no endpoint");
      },
    });
    ext.send({ id: "ext-1", method: "bidi.connect", params: { a: 1 } });
    expect(await ext.next()).toEqual({ id: "ext-1", result: { available: true, params: { a: 1 } } });
    ext.send({ id: "ext-2", method: "bidi.locate", params: {} });
    expect(await ext.next()).toEqual({ id: "ext-2", error: { code: ErrorCodes.BidiUnavailable, message: "no endpoint" } });
  });

  it("forwards extension events to the connected client", async () => {
    const client = await Client.connect(socketPath);
    client.send({ id: 0, method: "noop" }); // make sure the server has registered the client
    await ext.next();
    ext.send({ event: "tab-updated", data: { tabId: 4 } });
    expect(await client.next()).toEqual({ event: "tab-updated", data: { tabId: 4 } });
    client.socket.destroy();
  });

  it("rejects a second client while one is connected", async () => {
    const first = await Client.connect(socketPath);
    first.send({ id: 0, method: "noop" });
    await ext.next();
    const second = await Client.connect(socketPath);
    expect(await second.next()).toEqual({
      event: "error",
      data: { code: "busy", message: "another client is already connected" },
    });
    await second.closed;
    first.socket.destroy();
    await first.closed;
    // The slot frees up once the first client leaves.
    const third = await Client.connect(socketPath);
    third.send({ id: 5, method: "ping" });
    const req = await ext.next();
    ext.send({ id: req.id, result: { pong: true } });
    expect(await third.next()).toEqual({ id: 5, result: { pong: true } });
    third.socket.destroy();
  });

  it("does not deliver a departed client's response to the next client", async () => {
    const first = await Client.connect(socketPath);
    first.send({ id: 1, method: "slow" });
    const slow = await ext.next();
    first.socket.destroy();
    await first.closed;
    await new Promise((r) => setTimeout(r, 20));
    const second = await Client.connect(socketPath);
    second.send({ id: 1, method: "ping" });
    const ping = await ext.next();
    ext.send({ id: slow.id, result: "stale" });
    ext.send({ id: ping.id, result: "fresh" });
    expect(await second.next()).toEqual({ id: 1, result: "fresh" });
    second.socket.destroy();
  });

  it("answers an oversized request with message_too_large instead of forwarding it", async () => {
    const client = await Client.connect(socketPath);
    client.send({ id: 3, method: "big", params: "x".repeat(1024 * 1024) });
    const reply = await client.next();
    expect(reply.id).toBe(3);
    expect(reply.error.code).toBe("message_too_large");
    client.socket.destroy();
  });

  it("fails pending requests and removes the socket when the extension disconnects", async () => {
    const client = await Client.connect(socketPath);
    client.send({ id: 9, method: "slow" });
    await ext.next();
    ext.toHost.end();
    await host.closed;
    expect(await client.next()).toMatchObject({ id: 9, error: { code: "extension_disconnected" } });
    expect(() => lstatSync(socketPath)).toThrow();
  });
});

describe("removeStaleSocket", () => {
  let d: string;
  beforeEach(() => (d = mkdtempSync(join(tmpdir(), "hcc-stale-"))));
  afterEach(() => rmSync(d, { recursive: true, force: true }));

  it("removes a socket nobody listens on", async () => {
    const path = join(d, "s.sock");
    // Simulate a crash: a process listens, then dies without cleaning up.
    const child = spawn(process.execPath, [
      "-e",
      `require("net").createServer().listen(${JSON.stringify(path)}, () => console.log("up"))`,
    ]);
    await new Promise((r) => child.stdout.once("data", r));
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    expect(lstatSync(path).isSocket()).toBe(true);
    await removeStaleSocket(path);
    expect(() => lstatSync(path)).toThrow();
  });

  it("refuses when a live host answers", async () => {
    const path = join(d, "s.sock");
    const server = createServer();
    await new Promise<void>((r) => server.listen(path, () => r()));
    await expect(removeStaleSocket(path)).rejects.toBeInstanceOf(HostAlreadyRunningError);
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("refuses to delete a regular file", async () => {
    const path = join(d, "s.sock");
    writeFileSync(path, "not a socket");
    await expect(removeStaleSocket(path)).rejects.toThrow(/not a socket/);
  });
});
