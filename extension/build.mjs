// Builds the extension twice from one source:
//   dist/chrome/   the MV3 service-worker build (CDP driver)
//   dist/firefox/  the MV3 event-page build (DOM driver), gecko id, no debugger
import { copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, "dist");

/** Firefox add-on ID; matches GECKO_ID in shared/src/protocol.ts. */
const GECKO_ID = "hermes-chrome-control@sudipnext.github.io";
/** tabGroups (title, colour) arrived in Firefox 139. */
const FIREFOX_MIN_VERSION = "139.0";
/** Written by `npm run release -- --sign-firefox` and attached to every release. */
const FIREFOX_UPDATE_URL = "https://github.com/sudipnext/hermes-chrome-control/releases/latest/download/updates.json";

/** The Firefox manifest, derived from the Chrome one so the two can't drift. */
export function firefoxManifest(chrome) {
  const { key: _key, minimum_chrome_version: _min, background: _bg, ...rest } = chrome;
  return {
    ...rest,
    name: chrome.name.replace("Chrome Control", "Control for Firefox"),
    action: { ...chrome.action, default_title: chrome.action.default_title.replace("Chrome Control", "Control for Firefox") },
    // No chrome.debugger in Firefox.
    permissions: chrome.permissions.filter((p) => p !== "debugger"),
    background: { scripts: ["background.js"] },
    browser_specific_settings: {
      gecko: {
        id: GECKO_ID,
        strict_min_version: FIREFOX_MIN_VERSION,
        // Nothing leaves the machine except to the local native host.
        data_collection_permissions: { required: ["none"] },
        // The signed add-on updates itself from the latest GitHub Release.
        update_url: FIREFOX_UPDATE_URL,
      },
    },
  };
}

const common = {
  bundle: true,
  platform: "browser",
  sourcemap: "linked",
  logLevel: "warning",
};

async function build(browser) {
  const outdir = join(dist, browser);
  await mkdir(outdir, { recursive: true });
  const target = browser === "chrome" ? "chrome116" : "firefox139";
  const background =
    browser === "chrome"
      ? { entryPoints: [join(root, "src/service-worker.ts")], outfile: join(outdir, "service-worker.js"), format: "esm" }
      : // A classic event-page script.
        { entryPoints: [join(root, "src/background-firefox.ts")], outfile: join(outdir, "background.js"), format: "iife" };
  await Promise.all([
    esbuild.build({ ...common, target, ...background }),
    // Injected with scripting.executeScript({ files }): a classic script.
    // The control bar's 16 px icon is inlined as SVG markup: a data: or
    // extension URL image could be refused by the page's CSP (img-src).
    esbuild.build({
      ...common,
      target,
      entryPoints: [join(root, "src/overlay.ts")],
      outfile: join(outdir, "overlay.js"),
      format: "iife",
      loader: { ".svg": "text" },
    }),
    esbuild.build({ ...common, target, entryPoints: [join(root, "popup/popup.ts")], outfile: join(outdir, "popup.js"), format: "esm" }),
    // Firefox's page agent (read_page and synthetic input), injected like the overlay.
    ...(browser === "firefox"
      ? [esbuild.build({ ...common, target, entryPoints: [join(root, "src/dom-agent.ts")], outfile: join(outdir, "dom-agent.js"), format: "iife" })]
      : []),
  ]);
  const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
  const out = browser === "chrome" ? manifest : firefoxManifest(manifest);
  await writeFile(join(outdir, "manifest.json"), `${JSON.stringify(out, null, 2)}\n`);
  await copyFile(join(root, "popup/popup.html"), join(outdir, "popup.html"));
  // Rendered by `npm run icons` and committed: the build only copies them.
  await cp(join(root, "icons"), join(outdir, "icons"), { recursive: true, filter: (src) => !src.endsWith(".svg") });
  console.log(`extension (${browser}) built to ${outdir}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await rm(dist, { recursive: true, force: true });
  await Promise.all([build("chrome"), build("firefox")]);
}
