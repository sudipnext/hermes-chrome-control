import { describe, expect, it } from "vitest";
import {
  FrameTooLargeError,
  LineDecoder,
  NATIVE_MAX_OUTGOING_BYTES,
  NativeMessageDecoder,
  encodeLine,
  encodeNativeMessage,
} from "../src/framing.js";

const concatAll = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
};

describe("native messaging framing", () => {
  it("prefixes the UTF-8 body with its little-endian byte length", () => {
    const frame = encodeNativeMessage({ id: 1, method: "ping", text: "é" });
    const body = new TextEncoder().encode(JSON.stringify({ id: 1, method: "ping", text: "é" }));
    expect(frame.length).toBe(4 + body.length);
    expect(new DataView(frame.buffer).getUint32(0, true)).toBe(body.length);
    expect(frame.subarray(4)).toEqual(body);
  });

  it("round-trips a single frame", () => {
    const decoder = new NativeMessageDecoder();
    expect(decoder.push(encodeNativeMessage({ id: "a", result: { ok: true } }))).toEqual([
      { id: "a", result: { ok: true } },
    ]);
    expect(decoder.pending).toBe(0);
  });

  it("reassembles a frame split one byte at a time, including the header", () => {
    const frame = encodeNativeMessage({ event: "hello", data: "wörld" });
    const decoder = new NativeMessageDecoder();
    const out: unknown[] = [];
    for (let i = 0; i < frame.length; i++) out.push(...decoder.push(frame.subarray(i, i + 1)));
    expect(out).toEqual([{ event: "hello", data: "wörld" }]);
    expect(decoder.pending).toBe(0);
  });

  it("splits several frames merged into one chunk, keeping a partial tail", () => {
    const a = encodeNativeMessage({ id: 1, method: "a" });
    const b = encodeNativeMessage({ id: 2, method: "b" });
    const c = encodeNativeMessage({ id: 3, method: "c" });
    const all = concatAll([a, b, c]);
    const cut = a.length + b.length + 3;
    const decoder = new NativeMessageDecoder();
    expect(decoder.push(all.subarray(0, cut))).toEqual([
      { id: 1, method: "a" },
      { id: 2, method: "b" },
    ]);
    expect(decoder.pending).toBe(3);
    expect(decoder.push(all.subarray(cut))).toEqual([{ id: 3, method: "c" }]);
  });

  it("handles a large message arriving in many chunks", () => {
    const big = { id: 9, result: { data: "x".repeat(3 * 1024 * 1024) } };
    const frame = encodeNativeMessage(big, Number.MAX_SAFE_INTEGER);
    const decoder = new NativeMessageDecoder();
    const out: unknown[] = [];
    for (let i = 0; i < frame.length; i += 65536) {
      out.push(...decoder.push(frame.subarray(i, i + 65536)));
    }
    expect(out).toEqual([big]);
  });

  it("refuses to encode a host->extension message over 1 MB", () => {
    const tooBig = { id: 1, result: "x".repeat(NATIVE_MAX_OUTGOING_BYTES) };
    expect(() => encodeNativeMessage(tooBig)).toThrow(FrameTooLargeError);
    // Exactly at the limit is fine.
    const overhead = JSON.stringify({ id: 1, result: "" }).length;
    const atLimit = { id: 1, result: "x".repeat(NATIVE_MAX_OUTGOING_BYTES - overhead) };
    expect(encodeNativeMessage(atLimit).length).toBe(4 + NATIVE_MAX_OUTGOING_BYTES);
  });

  it("rejects a frame whose declared length is over the incoming limit", () => {
    const decoder = new NativeMessageDecoder(100);
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, 101, true);
    expect(() => decoder.push(header)).toThrow(FrameTooLargeError);
  });
});

describe("socket line framing", () => {
  it("encodes JSON followed by a newline", () => {
    expect(new TextDecoder().decode(encodeLine({ id: 1, method: "ping" }))).toBe(
      '{"id":1,"method":"ping"}\n',
    );
  });

  it("escapes newlines inside strings so they never split a message", () => {
    const decoder = new LineDecoder();
    expect(decoder.push(encodeLine({ text: "a\nb" }))).toEqual([{ text: "a\nb" }]);
  });

  it("reassembles a line split across chunks", () => {
    const line = encodeLine({ id: 7, result: { pong: true, version: "0.1.0" } });
    const decoder = new LineDecoder();
    const out: unknown[] = [];
    for (let i = 0; i < line.length; i += 5) out.push(...decoder.push(line.subarray(i, i + 5)));
    expect(out).toEqual([{ id: 7, result: { pong: true, version: "0.1.0" } }]);
    expect(decoder.pending).toBe(0);
  });

  it("splits merged lines, skips blank lines and keeps a partial tail", () => {
    const decoder = new LineDecoder();
    const chunk = new TextEncoder().encode('{"id":1}\n\n{"id":2}\r\n{"id":');
    expect(decoder.push(chunk)).toEqual([{ id: 1 }, { id: 2 }]);
    expect(decoder.pending).toBe(6);
    expect(decoder.push(new TextEncoder().encode("3}\n"))).toEqual([{ id: 3 }]);
  });

  it("keeps multi-byte characters split across chunks intact", () => {
    const line = encodeLine({ text: "😀" });
    const decoder = new LineDecoder();
    const splitAt = line.indexOf(0xf0) + 2; // middle of the emoji
    expect(decoder.push(line.subarray(0, splitAt))).toEqual([]);
    expect(decoder.push(line.subarray(splitAt))).toEqual([{ text: "😀" }]);
  });

  it("rejects an oversized line, complete or still buffering", () => {
    expect(() => new LineDecoder(10).push(new TextEncoder().encode('"' + "x".repeat(20) + '"\n'))).toThrow(
      FrameTooLargeError,
    );
    expect(() => new LineDecoder(10).push(new TextEncoder().encode("x".repeat(11)))).toThrow(
      FrameTooLargeError,
    );
    expect(() => encodeLine({ s: "x".repeat(20) }, 10)).toThrow(FrameTooLargeError);
  });
});
