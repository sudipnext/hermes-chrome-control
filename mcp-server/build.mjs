import { chmod, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = dirname(fileURLToPath(import.meta.url));
const outdir = join(root, "dist");
const outfile = join(outdir, "main.js");

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });

// One self-contained file (MCP SDK included), so Hermes can start it with a
// plain `node dist/main.js`. The shebang comes from src/main.ts.
await esbuild.build({
  entryPoints: [join(root, "src/main.ts")],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  sourcemap: "linked",
  logLevel: "warning",
  // Some bundled CommonJS dependencies call require() on node built-ins.
  banner: { js: 'import { createRequire as __hccCreateRequire } from "node:module"; const require = __hccCreateRequire(import.meta.url);' },
});

await chmod(outfile, 0o755);
console.log(`mcp server built to ${outfile}`);
