// The addons.mozilla.org (listed) build and submission plan: the listed add-on
// has no update_url (AMO rejects it) and no source maps, the self-hosted one
// keeps updating from GitHub Releases, and the listing in docs/amo/ fits AMO's
// limits. No network and no AMO key: `amo-submit.mjs --dry-run`.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { repoRoot } from "./harness.js";

const dist = join(repoRoot, "extension/dist");
const readManifest = (dir: string) => JSON.parse(readFileSync(join(dist, dir, "manifest.json"), "utf8"));
const version = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version as string;
const NAME = "Browser Control for Hermes Agent";

function files(dir: string, prefix = ""): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(dir, join(prefix, e.name)) : [join(prefix, e.name)],
  );
}

describe("Firefox builds", () => {
  beforeAll(() => {
    execFileSync(process.execPath, [join(repoRoot, "extension/build.mjs"), "--amo-listed"], { stdio: "pipe" });
  });

  it("names the add-on for AMO in both Firefox builds and leaves Chrome's name alone", () => {
    for (const dir of ["firefox", "firefox-amo"]) {
      const m = readManifest(dir);
      expect(m.name).toBe(NAME);
      expect(m.action.default_title).toBe(NAME);
      expect(m.description.length).toBeLessThanOrEqual(132);
      expect(readFileSync(join(dist, dir, "popup.html"), "utf8")).toContain(`<title>${NAME}</title>`);
    }
    expect(readManifest("chrome").name).toBe("Hermes Chrome Control");
  });

  it("versions the listed build x.y.z.1 and keeps x.y.z for the self-hosted and Chrome builds", () => {
    // AMO version numbers are unique across channels; release.yml signs x.y.z unlisted.
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(readManifest("firefox").version).toBe(version);
    expect(readManifest("chrome").version).toBe(version);
    expect(readManifest("firefox-amo").version).toBe(`${version}.1`);
  });

  it("keeps update_url in the self-hosted build only", () => {
    expect(readManifest("firefox").browser_specific_settings.gecko.update_url).toBe(
      "https://github.com/sudipnext/hermes-chrome-control/releases/latest/download/updates.json",
    );
    const listed = readManifest("firefox-amo");
    expect(listed.browser_specific_settings.gecko).not.toHaveProperty("update_url");
    expect(JSON.stringify(listed)).not.toContain("update_url");
    // Otherwise the same add-on.
    const { update_url: _u, ...gecko } = readManifest("firefox").browser_specific_settings.gecko;
    expect(listed.browser_specific_settings.gecko).toEqual(gecko);
    expect(listed.permissions).toEqual(readManifest("firefox").permissions);
  });

  it("ships the listed build without source maps, so the folder is the .xpi", () => {
    const listed = files(join(dist, "firefox-amo"));
    expect(listed.filter((f) => f.endsWith(".map"))).toEqual([]);
    for (const f of listed.filter((f) => f.endsWith(".js"))) {
      expect(readFileSync(join(dist, "firefox-amo", f), "utf8"), f).not.toContain("sourceMappingURL");
    }
    expect(listed.sort()).toEqual(files(join(dist, "firefox")).filter((f) => !f.endsWith(".map")).sort());
  });

  it("takes the listed revision from AMO_LISTED_REVISION and refuses a bad one", () => {
    const build = (revision: string) =>
      execFileSync(process.execPath, [join(repoRoot, "extension/build.mjs"), "--amo-listed"], {
        stdio: "pipe",
        env: { ...process.env, AMO_LISTED_REVISION: revision },
      });
    try {
      build("2");
      expect(readManifest("firefox-amo").version).toBe(`${version}.2`);
      expect(() => build("0")).toThrow(/listed revision must be an integer 1-999/);
      expect(() => build("1.5")).toThrow(/listed revision must be an integer 1-999/);
    } finally {
      build("1");
    }
    expect(readManifest("firefox-amo").version).toBe(`${version}.1`);
  });
});

describe("AMO submission plan (amo-submit.mjs --dry-run)", () => {
  const out = mkdtempSync(join(tmpdir(), "hcc-amo-"));
  let plan: {
    guid: string;
    release: string;
    version: string;
    xpi: string;
    sourceZip: string;
    metadata: Record<string, unknown> & { name: string; summary: string; description: string; categories: string[] };
    license: string;
    approvalNotes: string;
    privacyPolicy: string;
    screenshots: Array<{ path: string; caption?: string }>;
    icon: string;
  };

  beforeAll(() => {
    execFileSync(process.execPath, [join(repoRoot, "scripts/amo-submit.mjs"), "--dry-run", "--no-build", "--out", out], { stdio: "pipe" });
    plan = JSON.parse(readFileSync(join(out, "dry-run.json"), "utf8"));
  });
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it("submits this release's listed build as x.y.z.1", () => {
    expect(plan.guid).toBe("hermes-chrome-control@sudipnext.github.io");
    expect(plan.release).toBe(version);
    expect(plan.version).toBe(`${version}.1`);
    expect(plan.xpi).toMatch(new RegExp(`firefox-amo-${version.replaceAll(".", "\\.")}\\.1\\.xpi$`));
    const listing = execFileSync("unzip", ["-Z1", plan.xpi], { encoding: "utf8" }).trim().split("\n").filter((f) => !f.endsWith("/"));
    expect(listing.sort()).toEqual(files(join(dist, "firefox-amo")).sort());
    const zipped = JSON.parse(execFileSync("unzip", ["-p", plan.xpi, "manifest.json"], { encoding: "utf8" }));
    expect(zipped.browser_specific_settings.gecko).not.toHaveProperty("update_url");
    expect(zipped.version).toBe(`${version}.1`);
    expect(existsSync(plan.sourceZip)).toBe(true);
    expect(execFileSync("unzip", ["-Z1", plan.sourceZip], { encoding: "utf8" })).toContain(`hermes-chrome-control-${version}/extension/build.mjs`);
  });

  it("fills the listing within AMO's limits", () => {
    const m = plan.metadata;
    expect(m.name).toBe(NAME);
    expect(m.slug).toBe("browser-control-hermes-agent");
    expect(String(m.slug).length).toBeLessThanOrEqual(30);
    expect(m.summary.length).toBeGreaterThan(50);
    expect(m.summary.length).toBeLessThanOrEqual(250);
    expect(m.description).toContain("releases/latest/download/install.sh | bash");
    expect(m.description).toMatch(/Hermes Agent/);
    expect(m.description).toMatch(/Allow all sites/);
    expect(m.categories).toEqual(["other"]);
    expect(m.homepage).toBe("https://github.com/sudipnext/hermes-chrome-control");
    expect(m.support_url).toBe("https://github.com/sudipnext/hermes-chrome-control/issues");
    expect(plan.license).toBe("MIT");
    expect(plan.privacyPolicy).toMatch(/collects no data/);
    expect(plan.approvalNotes).toContain("npm run build:amo");
    expect(plan.approvalNotes).toContain("extension/dist/firefox-amo/");
    // AMO rejects longer approval notes with HTTP 400 (seen on the first v0.2.2 submission).
    expect([...plan.approvalNotes].length).toBeLessThanOrEqual(3000);
    expect(plan.approvalNotes).toContain("docs/amo/reviewer-guide.md");
    expect(existsSync(join(repoRoot, "docs/amo/reviewer-guide.md"))).toBe(true);
  });

  it("uses the manifest's 128 px icon as the listing icon", () => {
    expect(plan.icon).toBe(join(repoRoot, "extension/icons/icon-128.png"));
    const png = readFileSync(plan.icon);
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([128, 128]);
  });

  it("uploads the committed screenshots with captions", () => {
    expect(plan.screenshots.length).toBeGreaterThanOrEqual(2);
    for (const shot of plan.screenshots) {
      expect(existsSync(shot.path)).toBe(true);
      expect(shot.caption, shot.path).toBeTruthy();
    }
  });
});
