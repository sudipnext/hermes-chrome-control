// Framing for the two transports.
//
// Native messaging: each message is UTF-8 JSON preceded by its byte length as a
// 32-bit unsigned integer in native byte order (little-endian on every platform
// we run on). Chrome rejects host->extension messages over 1 MB.
//
// Unix socket: newline-delimited JSON. JSON.stringify never emits a raw newline,
// so "\n" is an unambiguous separator.

/** Chrome's limit for a single message from the native host to the extension. */
export const NATIVE_MAX_OUTGOING_BYTES = 1024 * 1024;

/**
 * Upper bound we accept for a message from the extension to the host. Chrome
 * allows much larger messages in that direction; this keeps a corrupt length
 * prefix from making us buffer gigabytes.
 */
export const NATIVE_MAX_INCOMING_BYTES = 64 * 1024 * 1024;

/** Upper bound for one line on the socket. */
export const SOCKET_MAX_LINE_BYTES = 64 * 1024 * 1024;

export class FrameTooLargeError extends Error {
  constructor(
    readonly size: number,
    readonly limit: number,
  ) {
    super(`message of ${size} bytes exceeds the ${limit} byte limit`);
    this.name = "FrameTooLargeError";
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Chunks received but not yet consumed. Joins them only when a whole message
 * is available, so a large message arriving in many chunks is copied once
 * instead of once per chunk.
 */
class ByteQueue {
  private chunks: Uint8Array[] = [];
  length = 0;

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.length += chunk.length;
  }

  /** Remove and return the first `n` bytes (n <= length). */
  take(n: number): Uint8Array {
    const all = this.flatten();
    const head = all.subarray(0, n);
    const rest = all.subarray(n);
    this.chunks = rest.length > 0 ? [rest] : [];
    this.length = rest.length;
    return head;
  }

  /** The first `n` bytes without consuming them (n <= length). */
  peek(n: number): Uint8Array {
    const first = this.chunks[0];
    if (first && first.length >= n) return first.subarray(0, n);
    return this.flatten().subarray(0, n);
  }

  /** Index of `byte` searching from `from` within the queued bytes, or -1. */
  indexOf(byte: number, from: number): number {
    let base = 0;
    for (const chunk of this.chunks) {
      if (from < base + chunk.length) {
        const i = chunk.indexOf(byte, Math.max(0, from - base));
        if (i !== -1) return base + i;
      }
      base += chunk.length;
    }
    return -1;
  }

  private flatten(): Uint8Array {
    if (this.chunks.length === 1) return this.chunks[0]!;
    const out = new Uint8Array(this.length);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    this.chunks = this.length > 0 ? [out] : [];
    return out;
  }
}

/** Encode one message as a native messaging frame. Throws FrameTooLargeError over `limit`. */
export function encodeNativeMessage(
  message: unknown,
  limit: number = NATIVE_MAX_OUTGOING_BYTES,
): Uint8Array {
  const body = encoder.encode(JSON.stringify(message));
  if (body.length > limit) throw new FrameTooLargeError(body.length, limit);
  const frame = new Uint8Array(4 + body.length);
  new DataView(frame.buffer).setUint32(0, body.length, true);
  frame.set(body, 4);
  return frame;
}

/**
 * Incremental decoder for native messaging frames. Feed it chunks in arrival
 * order; it returns every message completed so far. A frame whose declared
 * length is over `limit` throws FrameTooLargeError; the stream can't be
 * resynchronised after that, so the caller should close it.
 */
export class NativeMessageDecoder {
  private readonly queue = new ByteQueue();
  private expected: number | null = null;

  constructor(private readonly limit: number = NATIVE_MAX_INCOMING_BYTES) {}

  push(chunk: Uint8Array): unknown[] {
    this.queue.push(chunk);
    const messages: unknown[] = [];
    for (;;) {
      if (this.expected === null) {
        if (this.queue.length < 4) break;
        const header = this.queue.peek(4);
        const size = new DataView(header.buffer, header.byteOffset, 4).getUint32(0, true);
        if (size > this.limit) throw new FrameTooLargeError(size, this.limit);
        this.queue.take(4);
        this.expected = size;
      }
      if (this.queue.length < this.expected) break;
      const body = this.queue.take(this.expected);
      this.expected = null;
      messages.push(JSON.parse(decoder.decode(body)));
    }
    return messages;
  }

  /** Bytes received but not yet part of a complete frame. */
  get pending(): number {
    return this.queue.length + (this.expected === null ? 0 : 4);
  }
}

/** Encode one message as a socket line (JSON + "\n"). */
export function encodeLine(message: unknown, limit: number = SOCKET_MAX_LINE_BYTES): Uint8Array {
  const body = encoder.encode(JSON.stringify(message) + "\n");
  if (body.length - 1 > limit) throw new FrameTooLargeError(body.length - 1, limit);
  return body;
}

const NEWLINE = 0x0a;

/**
 * Incremental decoder for newline-delimited JSON. Blank lines are skipped. A
 * line (complete or still buffering) over `limit` bytes throws
 * FrameTooLargeError.
 */
export class LineDecoder {
  private readonly queue = new ByteQueue();

  constructor(private readonly limit: number = SOCKET_MAX_LINE_BYTES) {}

  push(chunk: Uint8Array): unknown[] {
    // Bytes already queued hold no newline, so only scan the new chunk.
    let searchFrom = this.queue.length;
    this.queue.push(chunk);
    const messages: unknown[] = [];
    let index = this.queue.indexOf(NEWLINE, searchFrom);
    while (index !== -1) {
      if (index > this.limit) throw new FrameTooLargeError(index, this.limit);
      const line = decoder.decode(this.queue.take(index + 1).subarray(0, index)).trim();
      if (line !== "") messages.push(JSON.parse(line));
      searchFrom = 0;
      index = this.queue.indexOf(NEWLINE, searchFrom);
    }
    if (this.queue.length > this.limit) {
      throw new FrameTooLargeError(this.queue.length, this.limit);
    }
    return messages;
  }

  get pending(): number {
    return this.queue.length;
  }
}
