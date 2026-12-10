import { copyFile, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = dirname(fileURLToPath(import.meta.url));
const outdir = join(root, "dist");

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });

await esbuild.build({
  entryPoints: [join(root, "src/service-worker.ts")],
  outfile: join(outdir, "service-worker.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "chrome116",
  sourcemap: "linked",
  logLevel: "warning",
});

await copyFile(join(root, "manifest.json"), join(outdir, "manifest.json"));
console.log(`extension built to ${outdir}`);
