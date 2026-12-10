#!/usr/bin/env node
// `npm run release`: package a release into dist-release/.
//
//   hermes-chrome-control-<version>.tar.gz            extension + bundled host and MCP server + installers
//   hermes-chrome-control-extension-<version>.zip     the unpacked Chrome extension only
//   hermes-chrome-control-firefox-<version>.zip       the Firefox add-on, unsigned
//   hermes-chrome-control-firefox-<version>.xpi       the Firefox add-on signed by Mozilla (--sign-firefox)
//   updates.json                                       Firefox's update manifest for the signed add-on
//   install.sh, uninstall.sh                           the installers, for curl | bash
//   SHA256SUMS                                         checksums of all of the above
//
// Options: --no-build (package the existing dist/ folders), --out DIR,
// --sign-firefox (sign the add-on as unlisted on addons.mozilla.org with
// web-ext and the AMO_JWT_ISSUER / AMO_JWT_SECRET API key; without the key it
// says why and packages the rest).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const repoRoot = resolve(import.meta.dirname, "..");
const { values } = parseArgs({
  options: {
    "no-build": { type: "boolean", default: false },
    out: { type: "string", default: join(repoRoot, "dist-release") },
    "sign-firefox": { type: "boolean", default: false },
  },
});
const outDir = resolve(values.out);

/** Firefox's update manifest for a self-hosted add-on. */
function firefoxUpdates(id, version, link, hash) {
  return {
    addons: {
      [id]: { updates: [{ version, update_link: link, update_hash: `sha256:${hash}` }] },
    },
  };
}

const readJson = (path) => JSON.parse(readFileSync(join(repoRoot, path), "utf8"));

// Every version string must agree: the tag, the installers and the extension card all show it.
const version = readJson("package.json").version;
const versions = {
  "package.json": version,
  "shared/package.json": readJson("shared/package.json").version,
  "extension/package.json": readJson("extension/package.json").version,
  "native-host/package.json": readJson("native-host/package.json").version,
  "mcp-server/package.json": readJson("mcp-server/package.json").version,
  "extension/manifest.json": readJson("extension/manifest.json").version,
};
const mismatched = Object.entries(versions).filter(([, v]) => v !== version);
if (mismatched.length > 0) {
  throw new Error(`version mismatch (expected ${version}): ${mismatched.map(([f, v]) => `${f}=${v}`).join(", ")}`);
}
const tag = process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : undefined;
if (tag && tag !== `v${version}`) throw new Error(`tag ${tag} does not match package version ${version}`);

if (!values["no-build"]) execFileSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "inherit" });

const dists = {
  extension: join(repoRoot, "extension/dist/chrome"),
  firefox: join(repoRoot, "extension/dist/firefox"),
  host: join(repoRoot, "native-host/dist/main.js"),
  mcp: join(repoRoot, "mcp-server/dist/main.js"),
};
for (const path of Object.values(dists)) {
  if (!existsSync(path)) throw new Error(`missing ${path}; run npm run build (or drop --no-build)`);
}

// Source maps stay out of the release; drop the comments that point at them.
const stripSourceMap = (code) => code.replace(/\n\/\/# sourceMappingURL=\S+\s*$/, "\n");

function copyBundle(from, to) {
  writeFileSync(to, stripSourceMap(readFileSync(from, "utf8")));
  chmodSync(to, 0o755);
}

function copyExtension(from, to) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    if (name.endsWith(".map")) continue;
    if (statSync(src).isDirectory()) copyExtension(src, join(to, name));
    else if (name.endsWith(".js")) writeFileSync(join(to, name), stripSourceMap(readFileSync(src, "utf8")));
    else cpSync(src, join(to, name));
  }
}

const WEB_EXT = "web-ext@10.9.0";
const repo = process.env.GITHUB_REPOSITORY ?? "sudipnext/hermes-chrome-control";

/**
 * Sign the Firefox add-on folder on AMO (unlisted: Mozilla signs it, nothing
 * is listed). Returns the signed .xpi's path, or undefined with the reason
 * printed when there is no API key.
 */
function signFirefox(sourceDir, artifactsDir) {
  const issuer = process.env.AMO_JWT_ISSUER;
  const secret = process.env.AMO_JWT_SECRET;
  if (!issuer || !secret) {
    const why =
      "no signed Firefox add-on (.xpi) in this release: the AMO_JWT_ISSUER / AMO_JWT_SECRET secrets aren't set. " +
      "Create an API key at https://addons.mozilla.org/developers/addon/api/key/ and add both as repository secrets; " +
      "the unsigned zip only loads as a temporary add-on.";
    console.log(process.env.GITHUB_ACTIONS ? `::warning::${why}` : `warning: ${why}`);
    return undefined;
  }
  mkdirSync(artifactsDir, { recursive: true });
  execFileSync(
    "npx",
    [
      "--yes",
      WEB_EXT,
      "sign",
      "--channel=unlisted",
      `--source-dir=${sourceDir}`,
      `--artifacts-dir=${artifactsDir}`,
      "--approval-timeout=900000",
      "--no-input",
    ],
    // The key goes through the environment, never the command line.
    { cwd: repoRoot, stdio: "inherit", env: { ...process.env, WEB_EXT_API_KEY: issuer, WEB_EXT_API_SECRET: secret } },
  );
  const xpi = readdirSync(artifactsDir).find((f) => f.endsWith(".xpi"));
  if (!xpi) throw new Error(`web-ext sign finished without an .xpi in ${artifactsDir}`);
  return join(artifactsDir, xpi);
}

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

const name = `hermes-chrome-control-${version}`;
const stage = mkdtempSync(join(tmpdir(), "hcc-release-"));
try {
  const pkg = join(stage, name);
  mkdirSync(pkg);
  // Chrome's build keeps the folder name installs load from.
  copyExtension(dists.extension, join(pkg, "extension"));
  copyExtension(dists.firefox, join(pkg, "extension-firefox"));
  copyBundle(dists.host, join(pkg, "native-host.js"));
  copyBundle(dists.mcp, join(pkg, "mcp-server.js"));
  for (const file of ["install.sh", "uninstall.sh"]) {
    cpSync(join(repoRoot, file), join(pkg, file));
    chmodSync(join(pkg, file), 0o755);
  }
  cpSync(join(repoRoot, "LICENSE"), join(pkg, "LICENSE"));
  cpSync(join(repoRoot, "README.md"), join(pkg, "README.md"));
  writeFileSync(join(pkg, "VERSION"), `${version}\n`);

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const tarball = join(outDir, `${name}.tar.gz`);
  const zip = join(outDir, `hermes-chrome-control-extension-${version}.zip`);
  const firefoxZip = join(outDir, `hermes-chrome-control-firefox-${version}.zip`);
  execFileSync("tar", ["-czf", tarball, "-C", stage, name]);
  execFileSync("zip", ["-qrX", zip, "."], { cwd: join(pkg, "extension") });
  execFileSync("zip", ["-qrX", firefoxZip, "."], { cwd: join(pkg, "extension-firefox") });
  for (const file of ["install.sh", "uninstall.sh"]) {
    cpSync(join(repoRoot, file), join(outDir, file));
    chmodSync(join(outDir, file), 0o755);
  }

  const assets = [tarball, zip, firefoxZip, join(outDir, "install.sh"), join(outDir, "uninstall.sh")];

  if (values["sign-firefox"]) {
    const signed = signFirefox(join(pkg, "extension-firefox"), join(stage, "signed"));
    if (signed) {
      const geckoId = JSON.parse(readFileSync(join(pkg, "extension-firefox/manifest.json"), "utf8")).browser_specific_settings.gecko.id;
      const xpiName = `hermes-chrome-control-firefox-${version}.xpi`;
      const xpi = join(outDir, xpiName);
      cpSync(signed, xpi);
      // Firefox checks the manifest's update_url (releases/latest) for this.
      const updates = join(outDir, "updates.json");
      writeFileSync(updates, `${JSON.stringify(firefoxUpdates(geckoId, version, `https://github.com/${repo}/releases/download/v${version}/${xpiName}`, sha256(xpi)), null, 2)}\n`);
      assets.push(xpi, updates);
    }
  }

  const sums = assets.map((file) => `${sha256(file)}  ${basename(file)}`);
  writeFileSync(join(outDir, "SHA256SUMS"), sums.join("\n") + "\n");

  console.log(`release ${version} in ${outDir}:`);
  for (const file of [...assets, join(outDir, "SHA256SUMS")]) {
    console.log(`  ${basename(file)} (${statSync(file).size} bytes)`);
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
