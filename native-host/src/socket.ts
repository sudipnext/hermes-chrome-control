import { chmodSync, lstatSync, statSync, unlinkSync } from "node:fs";
import { createConnection, type Server } from "node:net";

export { defaultSocketPath } from "@hermes-chrome-control/shared/socket-path";

export class HostAlreadyRunningError extends Error {
  constructor(readonly socketPath: string) {
    super(`another native host is already listening on ${socketPath}`);
    this.name = "HostAlreadyRunningError";
  }
}

function probe(path: string): Promise<"live" | "stale"> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve("live");
    });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNREFUSED" || err.code === "ENOENT") resolve("stale");
      else reject(err);
    });
  });
}

/**
 * Remove a socket file left behind by a host that died without cleaning up.
 * Refuses to touch anything that isn't a socket, and throws
 * HostAlreadyRunningError if a live host still answers on it.
 */
export async function removeStaleSocket(path: string): Promise<void> {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (!stat.isSocket()) throw new Error(`${path} exists and is not a socket; not removing it`);
  if ((await probe(path)) === "live") throw new HostAlreadyRunningError(path);
  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

export interface ListeningSocket {
  server: Server;
  /** Close the server and unlink the socket file if it is still ours. */
  close(): Promise<void>;
}

/** Listen on a unix socket readable and writable by the owner only (0600). */
export async function listenUnixSocket(path: string, server: Server): Promise<ListeningSocket> {
  await removeStaleSocket(path);
  // The umask covers the window between bind() and chmod().
  const previousUmask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } finally {
    process.umask(previousUmask);
  }
  chmodSync(path, 0o600);
  const ino = statSync(path).ino;

  let closed: Promise<void> | null = null;
  return {
    server,
    close() {
      closed ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Node unlinks the socket on close; this covers the case where it
        // doesn't, without removing a socket another host has since created.
        try {
          if (statSync(path).ino === ino) unlinkSync(path);
        } catch {
          // Already gone.
        }
      });
      return closed;
    },
  };
}
