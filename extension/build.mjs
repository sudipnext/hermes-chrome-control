import { copyFile, cp, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = dirname(fileURLToPath(import.meta.url));
const outdir = join(root, "dist");

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });

const common = {
  bundle: true,
  platform: "browser",
  target: "chrome116",
  sourcemap: "linked",
  logLevel: "warning",
};

await Promise.all([
  esbuild.build({ ...common, entryPoints: [join(root, "src/service-worker.ts")], outfile: join(outdir, "service-worker.js"), format: "esm" }),
  // Injected with chrome.scripting.executeScript({ files }): a classic script.
  // The control bar's 16 px icon is inlined as SVG markup: a data: or
  // extension URL image could be refused by the page's CSP (img-src).
  esbuild.build({
    ...common,
    entryPoints: [join(root, "src/overlay.ts")],
    outfile: join(outdir, "overlay.js"),
    format: "iife",
    loader: { ".svg": "text" },
  }),
  esbuild.build({ ...common, entryPoints: [join(root, "popup/popup.ts")], outfile: join(outdir, "popup.js"), format: "esm" }),
]);

await copyFile(join(root, "manifest.json"), join(outdir, "manifest.json"));
await copyFile(join(root, "popup/popup.html"), join(outdir, "popup.html"));
// Rendered by `npm run icons` and committed: the build only copies them.
await cp(join(root, "icons"), join(outdir, "icons"), { recursive: true, filter: (src) => !src.endsWith(".svg") });
console.log(`extension built to ${outdir}`);
