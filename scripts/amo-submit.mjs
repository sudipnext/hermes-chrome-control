#!/usr/bin/env node
// `npm run amo:submit`: submit the Firefox add-on as a *listed* version on
// addons.mozilla.org (AMO) and update its listing, through the AMO API v5.
// Run by .github/workflows/amo-submit.yml; the AMO_JWT_ISSUER /
// AMO_JWT_SECRET API key comes from the environment only.
//
//   1. build extension/dist/firefox-amo (no update_url, no source maps) and zip it
//   2. zip the source (`git archive`) for the reviewers
//   3. update the listing from docs/amo/listing.md, the privacy policy
//      (docs/amo/privacy-policy.md) and, if the listing has none yet, the
//      screenshots in docs/amo/screenshots/
//   4. upload the add-on on the listed channel and wait for validation
//   5. create the version (PUT /addons/addon/{guid}/) with the MIT license and
//      docs/amo/reviewer-notes.md (<= 3000 characters; the full guide is
//      reviewer-guide.md) as approval notes, then attach the source
//   6. print the version's review status and what is left to do by hand
//      (also to $GITHUB_STEP_SUMMARY)
//
// The listed version is the release's x.y.z plus a 4th part, the listed
// revision (0.2.2 -> 0.2.2.1; AMO_LISTED_REVISION=N to resubmit a release):
// AMO version numbers are unique across channels, and release.yml already
// signs x.y.z as the unlisted (self-hosted) add-on.
//
// A listed version is signed only after Mozilla reviews it, so "awaiting
// review" is success. Running it again for a version that is already on AMO
// skips the upload and only updates the listing.
//
// Options: --dry-run (build, zip and print what would be sent, also to
// <out>/dry-run.json; no key needed),
// --no-build, --out DIR (default dist-amo/), --source-ref REF (default HEAD).
import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { amoListedVersion } from "../extension/build.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const AMO_SITE = process.env.AMO_BASE_URL ?? "https://addons.mozilla.org";
const API = `${AMO_SITE}/api/v5/addons/`;

/** The fenced ```text block under each `## Heading` of a listing doc. */
export function parseListing(markdown) {
  const fields = {};
  const re = /^## (.+)\n[\s\S]*?^```text\n([\s\S]*?)^```$/gm;
  for (const m of markdown.matchAll(re)) fields[m[1].trim()] = m[2].replace(/\n$/, "");
  return fields;
}

/** AMO rejects version approval notes longer than this. */
export const AMO_APPROVAL_NOTES_MAX = 3000;

/** A Markdown doc as plain text for AMO (which shows text, not Markdown): drop the H1 title. */
export function plainDoc(markdown) {
  return markdown.replace(/^# .*\n+/, "").trim();
}

/** Everything sent to AMO, read from docs/amo/. */
export function loadListing(root = repoRoot) {
  const docs = join(root, "docs/amo");
  const f = parseListing(readFileSync(join(docs, "listing.md"), "utf8"));
  const need = ["Name", "Slug", "Summary", "Description", "Categories", "Homepage", "Support URL", "License"];
  const missing = need.filter((k) => !f[k]);
  if (missing.length > 0) throw new Error(`docs/amo/listing.md is missing: ${missing.join(", ")}`);
  if (f.Summary.length > 250) throw new Error(`the AMO summary is ${f.Summary.length} characters; the limit is 250`);
  if (f.Slug.length > 30) throw new Error(`the AMO slug is ${f.Slug.length} characters; the limit is 30`);
  const shotsDir = join(docs, "screenshots");
  const screenshots = existsSync(shotsDir)
    ? readdirSync(shotsDir)
        .filter((n) => /\.(png|jpe?g)$/i.test(n))
        .sort()
        .map((n) => join(shotsDir, n))
    : [];
  const captions = Object.fromEntries(
    (f["Screenshot captions"] ?? "")
      .split("\n")
      .map((line) => line.match(/^(\S+):\s*(.+)$/))
      .filter(Boolean)
      .map((m) => [m[1], m[2]]),
  );
  const approvalNotes = plainDoc(readFileSync(join(docs, "reviewer-notes.md"), "utf8"));
  if ([...approvalNotes].length > AMO_APPROVAL_NOTES_MAX) {
    throw new Error(
      `docs/amo/reviewer-notes.md is ${[...approvalNotes].length} characters; AMO's limit is ${AMO_APPROVAL_NOTES_MAX} (put the details in reviewer-guide.md)`,
    );
  }
  return {
    name: f.Name,
    slug: f.Slug,
    summary: f.Summary,
    description: f.Description,
    categories: f.Categories.split("\n").map((c) => c.trim()).filter(Boolean),
    homepage: f.Homepage,
    supportUrl: f["Support URL"],
    license: f.License,
    privacyPolicy: plainDoc(readFileSync(join(docs, "privacy-policy.md"), "utf8")),
    approvalNotes,
    icon: join(root, "extension/icons/icon-128.png"),
    screenshots: screenshots.map((path) => ({ path, caption: captions[basename(path)] })),
  };
}

/** An AMO API JWT (HS256), signed with node:crypto. */
export function amoJwt(issuer, secret, now = Math.floor(Date.now() / 1000)) {
  const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
  const body = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ iss: issuer, jti: randomUUID(), iat: now, exp: now + 120 })}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

class AmoError extends Error {
  constructor(method, path, status, body) {
    super(`${method} ${path} -> HTTP ${status}: ${typeof body === "string" ? body : JSON.stringify(body)}`);
    this.status = status;
    this.body = body;
  }
}

function client(issuer, secret) {
  return async function amo(method, path, body) {
    const url = path.startsWith("http") ? path : `${API}${path}`;
    for (let attempt = 1; ; attempt++) {
      const headers = { Authorization: `JWT ${amoJwt(issuer, secret)}`, Accept: "application/json" };
      const init = { method, headers };
      if (body instanceof FormData) init.body = body;
      else if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      const res = await fetch(url, init);
      const text = await res.text();
      let data;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = text.slice(0, 500);
      }
      // AMO throttles bursts (429) and has the odd 5xx: wait and retry.
      if ((res.status === 429 || res.status >= 500) && attempt < 5) {
        const wait = Number(res.headers.get("retry-after")) || 10 * attempt;
        console.log(`${method} ${path}: HTTP ${res.status}, retrying in ${wait}s`);
        await new Promise((r) => setTimeout(r, wait * 1000));
        continue;
      }
      if (!res.ok) throw new AmoError(method, path, res.status, data);
      return data;
    }
  };
}

const fileField = (path) => new File([readFileSync(path)], basename(path));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readVersion() {
  const read = (p) => JSON.parse(readFileSync(join(repoRoot, p), "utf8")).version;
  const version = read("package.json");
  const manifest = read("extension/manifest.json");
  if (manifest !== version) throw new Error(`version mismatch: package.json ${version}, extension/manifest.json ${manifest}`);
  return version;
}

async function main() {
  const { values } = parseArgs({
    options: {
      "dry-run": { type: "boolean", default: false },
      "no-build": { type: "boolean", default: false },
      out: { type: "string", default: join(repoRoot, "dist-amo") },
      "source-ref": { type: "string", default: "HEAD" },
    },
  });
  const release = readVersion();
  const version = amoListedVersion(release, process.env.AMO_LISTED_REVISION || 1);
  const listing = loadListing();
  const outDir = resolve(values.out);
  const summaryLines = [];
  const say = (line = "") => {
    console.log(line);
    summaryLines.push(line);
  };
  const manual = [];

  if (!values["no-build"]) execFileSync("npm", ["run", "build:amo"], { cwd: repoRoot, stdio: "inherit" });
  const addonDir = join(repoRoot, "extension/dist/firefox-amo");
  const manifest = JSON.parse(readFileSync(join(addonDir, "manifest.json"), "utf8"));
  if (manifest.browser_specific_settings?.gecko?.update_url) throw new Error(`${addonDir} has an update_url; AMO rejects it in listed versions`);
  if (manifest.version !== version) throw new Error(`${addonDir} is version ${manifest.version}, expected ${version}; rebuild (with the same AMO_LISTED_REVISION)`);
  if (manifest.name !== listing.name) throw new Error(`manifest name "${manifest.name}" != listing name "${listing.name}"`);
  const guid = manifest.browser_specific_settings.gecko.id;

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const xpi = join(outDir, `hermes-chrome-control-firefox-amo-${version}.xpi`);
  const sourceZip = join(outDir, `hermes-chrome-control-source-${release}.zip`);
  execFileSync("zip", ["-qrX", xpi, "."], { cwd: addonDir });
  execFileSync("git", ["archive", "--format=zip", `--prefix=hermes-chrome-control-${release}/`, "-o", sourceZip, values["source-ref"]], { cwd: repoRoot });
  console.log(`add-on ${xpi} (${statSync(xpi).size} bytes), source ${sourceZip} (${statSync(sourceZip).size} bytes)`);

  const metadata = {
    name: listing.name,
    slug: listing.slug,
    summary: listing.summary,
    description: listing.description,
    categories: listing.categories,
    homepage: listing.homepage,
    support_url: listing.supportUrl,
  };
  if (values["dry-run"]) {
    const { approvalNotes, privacyPolicy, screenshots, icon } = listing;
    const plan = { guid, release, version, xpi, sourceZip, manifest, metadata, license: listing.license, approvalNotes, privacyPolicy, screenshots, icon };
    writeFileSync(join(outDir, "dry-run.json"), `${JSON.stringify(plan, null, 2)}\n`);
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  const issuer = process.env.AMO_JWT_ISSUER;
  const secret = process.env.AMO_JWT_SECRET;
  if (!issuer || !secret) throw new Error("AMO_JWT_ISSUER and AMO_JWT_SECRET must be set (or pass --dry-run)");
  const amo = client(issuer, secret);
  const addonPath = `addon/${encodeURIComponent(guid)}/`;

  const addon = await amo("GET", addonPath);
  const locale = addon.default_locale || "en-US";
  const translated = (text) => ({ [locale]: text });
  const body = {
    ...metadata,
    name: translated(metadata.name),
    summary: translated(metadata.summary),
    description: translated(metadata.description),
    homepage: translated(metadata.homepage),
    support_url: translated(metadata.support_url),
  };
  console.log(`add-on ${guid}: id ${addon.id}, slug ${addon.slug}, status ${addon.status}, default locale ${locale}`);

  /** PUT/PATCH the listing; on a 400, drop the fields AMO refused (listed for the summary) and retry. */
  async function sendListing(method, extra = {}) {
    let fields = { ...body };
    for (;;) {
      try {
        return await amo(method, addonPath, { ...fields, ...extra });
      } catch (err) {
        const refused = err instanceof AmoError && err.status === 400 && typeof err.body === "object" ? Object.keys(err.body).filter((k) => k in fields) : [];
        if (refused.length === 0) throw err;
        for (const key of refused) {
          manual.push(`${key}: AMO refused ${JSON.stringify(fields[key])}: ${JSON.stringify(err.body[key])}`);
          delete fields[key];
        }
        console.log(`AMO refused ${refused.map((k) => `${k} (${JSON.stringify(err.body[k])})`).join(", ")}; retrying without`);
      }
    }
  }

  // The listing first: it doesn't depend on the version, and a listed version
  // needs a complete listing.
  await sendListing("PATCH");
  say("Updated the listing (name, slug, summary, description, categories, homepage, support URL).");

  try {
    await amo("PATCH", `${addonPath}eula_policy/`, { privacy_policy: translated(listing.privacyPolicy) });
    say("Set the privacy policy.");
  } catch (err) {
    manual.push(`privacy policy: paste docs/amo/privacy-policy.md (${err.message})`);
  }

  // The listing's icon is separate from the manifest's icons on AMO.
  try {
    const form = new FormData();
    form.set("icon", new File([readFileSync(listing.icon)], basename(listing.icon), { type: "image/png" }));
    await amo("PATCH", addonPath, form);
    say(`Set the listing icon (${basename(listing.icon)}).`);
  } catch (err) {
    manual.push(`icon: upload extension/icons/icon-128.png (${err.message})`);
  }

  const after = await amo("GET", addonPath);
  if ((after.previews ?? []).length > 0) {
    say(`The listing already has ${after.previews.length} screenshots; left as they are.`);
  } else {
    let n = 0;
    for (const [position, shot] of listing.screenshots.entries()) {
      const form = new FormData();
      form.set("image", fileField(shot.path));
      form.set("position", String(position));
      try {
        await amo("POST", `${addonPath}previews/`, form);
        if (shot.caption) {
          const added = (await amo("GET", addonPath)).previews.find((p) => p.position === position);
          if (added) await amo("PATCH", `${addonPath}previews/${added.id}/`, { caption: translated(shot.caption) }).catch(() => {});
        }
        n++;
      } catch (err) {
        manual.push(`screenshot ${basename(shot.path)}: upload it by hand (${err.message})`);
      }
    }
    say(`Uploaded ${n} of ${listing.screenshots.length} screenshots.`);
  }

  const versions = await amo("GET", `${addonPath}versions/?filter=all_with_unlisted&page_size=50`);
  let current = versions.results.find((v) => v.version === version);
  let blocked;
  if (current && current.channel !== "listed") {
    // AMO version numbers are unique across channels. release.yml signs x.y.z
    // (unlisted) and listed versions are x.y.z.N, so this takes a manual upload
    // of x.y.z.N as unlisted; a higher revision gets past it.
    blocked = `Version ${version} is already on AMO in the ${current.channel} channel (id ${current.id}), and AMO version numbers are unique across channels, so it can't be uploaded as listed. Nothing was submitted. Run again with a higher listed revision (AMO_LISTED_REVISION / the workflow's revision input).`;
    say(blocked);
  } else if (current) {
    say(`Version ${version} is already on AMO (listed, id ${current.id}): skipping the upload.`);
  } else {
    const form = new FormData();
    form.set("channel", "listed");
    form.set("upload", fileField(xpi));
    const { uuid } = await amo("POST", "upload/", form);
    console.log(`upload ${uuid}: waiting for validation`);
    let upload;
    for (const started = Date.now(); ; await sleep(5000)) {
      upload = await amo("GET", `upload/${uuid}/`);
      if (upload.processed) break;
      if (Date.now() - started > 15 * 60_000) throw new Error(`validation of upload ${uuid} timed out`);
    }
    const messages = upload.validation?.messages ?? [];
    for (const m of messages) console.log(`validation ${m.type}: ${m.message}${m.file ? ` (${m.file}${m.line ? `:${m.line}` : ""})` : ""}`);
    if (!upload.valid) throw new Error(`AMO validation failed:\n${JSON.stringify(upload.validation, null, 2)}`);
    const { errors = 0, warnings = 0, notices = 0 } = upload.validation ?? {};
    say(`Validation passed: ${errors} errors, ${warnings} warnings, ${notices} notices.`);

    const created = await amo("PUT", addonPath, {
      version: { upload: uuid, license: listing.license, approval_notes: listing.approvalNotes },
    });
    current = created.version;
    say(`Created listed version ${version} (id ${current.id}).`);
  }

  if (!blocked) {
    // The source code for the reviewers (the bundle isn't minified, but it is bundled).
    if (!current.source) {
      const form = new FormData();
      form.set("source", fileField(sourceZip));
      await amo("PATCH", `${addonPath}versions/${current.id}/`, form);
      say(`Attached the source code (${basename(sourceZip)}).`);
    }
    if (current.license?.slug !== listing.license) {
      try {
        await amo("PATCH", `${addonPath}versions/${current.id}/`, { license: listing.license });
      } catch (err) {
        manual.push(`license: set ${listing.license} (${err.message})`);
      }
    }
  }

  const final = await amo("GET", addonPath);
  const slug = final.slug;
  say();
  say(`Add-on status: ${final.status}`);
  if (!blocked) {
    const v = await amo("GET", `${addonPath}versions/${current.id}/`);
    say(`Version ${v.version} (listed): file status ${v.file?.status ?? "?"}${v.file?.status === "unreviewed" ? " (awaiting review)" : ""}`);
    say(`This version: ${v.edit_url ?? `${AMO_SITE}/developers/addon/${slug}/versions/${v.id}`}`);
  }
  say(`AMO page: ${AMO_SITE}/firefox/addon/${slug}/ (public once a listed version is approved)`);
  say(`Developer hub: ${AMO_SITE}/developers/addon/${slug}/edit`);
  if (manual.length > 0) {
    say();
    say("Fill in on the developer hub:");
    for (const m of manual) say(`- ${m}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## AMO listed submission ${version} (release ${release})\n\n${summaryLines.join("\n\n")}\n`);
  }
  if (blocked) throw new Error(blocked);
}

if (process.argv[1] === import.meta.filename) {
  await main();
}
