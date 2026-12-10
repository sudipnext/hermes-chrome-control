import { chmod, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = dirname(fileURLToPath(import.meta.url));
const outdir = join(root, "dist");
const outfile = join(outdir, "main.js");

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });

// One self-contained file: the host must start without node_modules lookups.
// The shebang comes from src/main.ts; esbuild keeps it on the first line.
await esbuild.build({
  entryPoints: [join(root, "src/main.ts")],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  sourcemap: "linked",
  logLevel: "warning",
});

await chmod(outfile, 0o755);
console.log(`native host built to ${outfile}`);
