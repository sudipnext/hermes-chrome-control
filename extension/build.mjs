// Builds the extension from one source:
//   dist/chrome/       the MV3 service-worker build (CDP driver)
//   dist/firefox/      the MV3 event-page build (DOM driver), gecko id, no
//                      debugger; self-hosted: updates itself from GitHub Releases
//   dist/firefox-amo/  `node build.mjs --amo-listed` only: the same add-on for
//                      the addons.mozilla.org listing (no update_url, which AMO
//                      rejects in listed versions; no source maps, so the folder
//                      is exactly what goes into the uploaded .xpi). Its
//                      version has a 4th part, the listed revision (0.2.2 ->
//                      0.2.2.1; AMO_LISTED_REVISION=N for a resubmission):
//                      AMO version numbers are unique across channels, and the
//                      release's x.y.z is already the signed unlisted add-on
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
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

/** The add-on's name in Firefox and on addons.mozilla.org (Chrome keeps "Hermes Chrome Control"). */
export const FIREFOX_NAME = "Browser Control for Hermes Agent";
const FIREFOX_DESCRIPTION = 'Lets Hermes Agent drive Firefox, in the "Hermes" tab group only. Needs the Hermes native host from the installer.';
const HOMEPAGE = "https://github.com/sudipnext/hermes-chrome-control";

/**
 * The listed (addons.mozilla.org) version of release `version`: x.y.z.N. AMO
 * version numbers are unique across channels and release.yml signs x.y.z as
 * the unlisted (self-hosted) add-on, so the listed one takes a 4th part, the
 * listed revision: 1, or 2+ to resubmit the same release.
 */
export function amoListedVersion(version, revision = 1) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`expected an x.y.z release version, got "${version}"`);
  const n = Number(revision);
  if (!Number.isInteger(n) || n < 1 || n > 999) throw new Error(`the listed revision must be an integer 1-999, got "${revision}"`);
  return `${version}.${n}`;
}

/**
 * The Firefox manifest, derived from the Chrome one so the two can't drift.
 * `listed: true` is the addons.mozilla.org build: AMO updates listed add-ons
 * itself and rejects an update_url, and the version gets the listed revision.
 */
export function firefoxManifest(chrome, { listed = false, revision = 1 } = {}) {
  const { key: _key, minimum_chrome_version: _min, background: _bg, ...rest } = chrome;
  return {
    ...rest,
    version: listed ? amoListedVersion(chrome.version, revision) : chrome.version,
    name: FIREFOX_NAME,
    description: FIREFOX_DESCRIPTION,
    homepage_url: HOMEPAGE,
    action: { ...chrome.action, default_title: FIREFOX_NAME },
    // No chrome.debugger in Firefox.
    permissions: chrome.permissions.filter((p) => p !== "debugger"),
    background: { scripts: ["background.js"] },
    browser_specific_settings: {
      gecko: {
        id: GECKO_ID,
        strict_min_version: FIREFOX_MIN_VERSION,
        // Nothing leaves the machine except to the local native host.
        data_collection_permissions: { required: ["none"] },
        // The self-hosted add-on updates itself from the latest GitHub Release.
        ...(listed ? {} : { update_url: FIREFOX_UPDATE_URL }),
      },
    },
  };
}

/** @param {"chrome" | "firefox" | "firefox-amo"} variant */
async function build(variant) {
  const browser = variant === "chrome" ? "chrome" : "firefox";
  const listed = variant === "firefox-amo";
  const outdir = join(dist, variant);
  const common = {
    bundle: true,
    platform: "browser",
    sourcemap: listed ? false : "linked",
    logLevel: "warning",
  };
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
  const out = browser === "chrome" ? manifest : firefoxManifest(manifest, { listed, revision: process.env.AMO_LISTED_REVISION || 1 });
  await writeFile(join(outdir, "manifest.json"), `${JSON.stringify(out, null, 2)}\n`);
  const popup = await readFile(join(root, "popup/popup.html"), "utf8");
  await writeFile(join(outdir, "popup.html"), browser === "chrome" ? popup : popup.replace(/<title>[^<]*<\/title>/, `<title>${FIREFOX_NAME}</title>`));
  // Rendered by `npm run icons` and committed: the build only copies them.
  await cp(join(root, "icons"), join(outdir, "icons"), { recursive: true, filter: (src) => !src.endsWith(".svg") });
  console.log(`extension (${variant}) built to ${outdir}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--amo-listed")) {
    await rm(join(dist, "firefox-amo"), { recursive: true, force: true });
    await build("firefox-amo");
  } else {
    await rm(dist, { recursive: true, force: true });
    await Promise.all([build("chrome"), build("firefox")]);
  }
}
