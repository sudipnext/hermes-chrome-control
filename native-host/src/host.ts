import { createServer, type Socket } from "node:net";
import type { Readable, Writable } from "node:stream";
import {
  ErrorCodes,
  FrameTooLargeError,
  LineDecoder,
  NativeMessageDecoder,
  encodeLine,
  encodeNativeMessage,
  errorResponse,
  isEvent,
  isRequest,
  isResponse,
  MethodError,
  type RequestId,
} from "@hermes-chrome-control/shared";
import type { Logger } from "./log.js";
import { listenUnixSocket, type ListeningSocket } from "./socket.js";

export interface HostOptions {
  socketPath: string;
  /** More sockets answering like socketPath (the pre-0.2.0 Chrome path). */
  aliasPaths?: string[];
  /** Native messaging input from Chrome (process.stdin). */
  input: Readable;
  /** Native messaging output to Chrome (process.stdout). */
  output: Writable;
  log: Logger;
  /**
   * Requests the extension sends to the host (Firefox: trusted input over
   * WebDriver BiDi). A MethodError's code reaches the extension as-is.
   */
  onExtensionRequest?: (method: string, params: unknown) => Promise<unknown>;
}

export interface Host {
  socketPath: string;
  /** Resolves once the host has shut down (extension gone or close() called). */
  closed: Promise<void>;
  close(reason?: string): Promise<void>;
}

interface Pending {
  client: Socket;
  clientId: RequestId;
}

/**
 * Relay between one socket client and the extension.
 *
 * Requests from the client are forwarded under host-assigned ids, so a client
 * that reconnects can't receive a response meant for its predecessor; responses
 * are mapped back to the client's own id. Events from the extension go to
 * whichever client is connected. Only one client at a time: a second one gets
 * a `busy` error event and is disconnected.
 */
export async function startHost(options: HostOptions): Promise<Host> {
  const { input, output, log, socketPath } = options;
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let client: Socket | null = null;

  const sendToClient = (socket: Socket, message: unknown) => {
    if (socket.destroyed) return;
    try {
      socket.write(encodeLine(message));
    } catch (err) {
      log("dropping message to client:", err);
    }
  };

  const sendToExtension = (message: unknown) => {
    output.write(encodeNativeMessage(message));
  };

  const handleClientMessage = (socket: Socket, message: unknown) => {
    if (!isRequest(message)) {
      log("ignoring non-request from client:", message);
      if (typeof message === "object" && message !== null && "id" in message) {
        const id = (message as { id: unknown }).id;
        if (typeof id === "string" || typeof id === "number") {
          sendToClient(socket, errorResponse(id, ErrorCodes.InvalidRequest, "expected {id, method, params}"));
        }
      }
      return;
    }
    const hostId = nextId++;
    const forwarded = { id: hostId, method: message.method, params: message.params };
    try {
      sendToExtension(forwarded);
    } catch (err) {
      const code = err instanceof FrameTooLargeError ? ErrorCodes.MessageTooLarge : ErrorCodes.Internal;
      sendToClient(socket, errorResponse(message.id, code, (err as Error).message));
      return;
    }
    pending.set(hostId, { client: socket, clientId: message.id });
  };

  const handleExtensionMessage = (message: unknown) => {
    if (isResponse(message)) {
      const entry = typeof message.id === "number" ? pending.get(message.id) : undefined;
      if (!entry) {
        log("response for unknown or abandoned request:", message.id);
        return;
      }
      pending.delete(message.id as number);
      sendToClient(entry.client, { ...message, id: entry.clientId });
    } else if (isEvent(message)) {
      if (client) sendToClient(client, message);
    } else if (isRequest(message)) {
      const { id, method, params } = message;
      const handler = options.onExtensionRequest;
      if (!handler) {
        sendToExtension(errorResponse(id, ErrorCodes.MethodNotFound, `unknown host method: ${method}`));
        return;
      }
      void handler(method, params).then(
        (result) => sendToExtension({ id, result: result ?? null }),
        (err: unknown) => {
          const code = err instanceof MethodError ? err.code : ErrorCodes.Internal;
          sendToExtension(errorResponse(id, code, err instanceof Error ? err.message : String(err)));
        },
      );
    } else {
      log("ignoring malformed message from extension:", message);
    }
  };

  const onConnection = (socket: Socket) => {
    if (client) {
      log("rejecting second client");
      sendToClient(socket, {
        event: "error",
        data: { code: "busy", message: "another client is already connected" },
      });
      socket.end();
      return;
    }
    client = socket;
    log("client connected");
    const decoder = new LineDecoder();
    socket.on("data", (chunk: Buffer) => {
      let messages: unknown[];
      try {
        messages = decoder.push(chunk);
      } catch (err) {
        log("bad data from client, disconnecting:", err);
        sendToClient(socket, {
          event: "error",
          data: { code: ErrorCodes.InvalidRequest, message: (err as Error).message },
        });
        socket.end();
        return;
      }
      for (const message of messages) handleClientMessage(socket, message);
    });
    socket.on("error", (err) => log("client socket error:", err));
    socket.on("close", () => {
      log("client disconnected");
      for (const [id, entry] of pending) if (entry.client === socket) pending.delete(id);
      if (client === socket) client = null;
    });
  };
  const server = createServer(onConnection);

  const listening = await listenUnixSocket(socketPath, server);
  log("listening on", socketPath);
  // Aliases share the one-client slot. One that can't be taken (an older
  // host still holds it) is skipped: the main socket is what counts.
  const aliases: ListeningSocket[] = [];
  for (const alias of options.aliasPaths ?? []) {
    try {
      aliases.push(await listenUnixSocket(alias, createServer(onConnection)));
      log("also listening on", alias);
    } catch (err) {
      log(`not listening on alias ${alias}:`, err instanceof Error ? err.message : err);
    }
  }

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => (resolveClosed = resolve));
  let closing: Promise<void> | null = null;

  const close = (reason = "closed") => {
    closing ??= (async () => {
      log("shutting down:", reason);
      for (const [, entry] of pending) {
        sendToClient(
          entry.client,
          errorResponse(entry.clientId, ErrorCodes.ExtensionDisconnected, `native host shutting down: ${reason}`),
        );
      }
      pending.clear();
      if (client) {
        const socket = client;
        socket.end();
        // Let the error responses flush; don't wait on a client that never closes.
        setTimeout(() => socket.destroy(), 1000).unref();
      }
      input.off("data", onInput);
      await Promise.all([listening.close(), ...aliases.map((a) => a.close())]);
      resolveClosed();
    })();
    return closing;
  };

  const nativeDecoder = new NativeMessageDecoder();
  const onInput = (chunk: Buffer) => {
    let messages: unknown[];
    try {
      messages = nativeDecoder.push(chunk);
    } catch (err) {
      log("corrupt native messaging stream:", err);
      void close("corrupt input from extension");
      return;
    }
    for (const message of messages) handleExtensionMessage(message);
  };
  input.on("data", onInput);
  // Chrome closes stdin when the extension disconnects the port.
  input.once("end", () => void close("extension disconnected"));
  input.once("error", (err) => void close(`stdin error: ${String(err)}`));

  return { socketPath, closed, close };
}
