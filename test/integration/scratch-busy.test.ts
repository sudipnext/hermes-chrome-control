import { createConnection } from "node:net";
import { it } from "vitest";
import { LineDecoder, encodeLine } from "@hermes-chrome-control/shared";
import { TestBrowser } from "./harness.js";
function request(socketPath: string, message: unknown): Promise<unknown> {
  return new Promise((res, rej) => {
    const socket = createConnection(socketPath, () => socket.write(encodeLine(message)));
    const d = new LineDecoder();
    socket.on("data", (c: Buffer) => { const [f] = d.push(c); if (f === undefined) return; socket.destroy(); res(f); });
    socket.on("error", rej);
  });
}
it("busy race", async () => {
  const b = new TestBrowser("busy"); b.install(); b.launch(); await b.waitForSocket();
  const seen: Record<string, number> = {};
  for (let i = 0; i < 300; i++) { const r = JSON.stringify(await request(b.socketPath, { id: i, method: "ping" })).replace(/\d+/g, "N"); seen[r] = (seen[r] ?? 0) + 1; }
  console.log(seen); await b.dispose();
}, 120000);
