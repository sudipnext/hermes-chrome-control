import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultSocketPath, nodeSocketPathSystem, runtimeDir, type SocketPathSystem } from "../src/socket-path.js";

type Stat = ReturnType<SocketPathSystem["stat"]>;
const dir = (uid: number, mode: number): Stat => ({ isDirectory: () => true, uid, mode: 0o040000 | mode });

/** A fake system: uid 1000, the given paths, /tmp as tmpdir. */
function system(paths: Record<string, Stat>, uid: number | null = 1000) {
  const made: string[] = [];
  const sys: SocketPathSystem = {
    uid: () => uid ?? undefined,
    stat: (p) => paths[p],
    tmpdir: () => "/tmp",
    mkdirPrivate: (p) => void made.push(p),
  };
  return { sys, made };
}

describe("defaultSocketPath", () => {
  it("prefers HERMES_CHROME_CONTROL_SOCKET over everything", () => {
    const { sys } = system({ "/run/user/1000": dir(1000, 0o700) });
    expect(defaultSocketPath({ HERMES_CHROME_CONTROL_SOCKET: "/x.sock", XDG_RUNTIME_DIR: "/xdg" }, sys)).toBe("/x.sock");
  });

  it("uses XDG_RUNTIME_DIR when set, without checking it", () => {
    const { sys } = system({});
    expect(defaultSocketPath({ XDG_RUNTIME_DIR: "/xdg" }, sys)).toBe("/xdg/hermes-chrome-control.sock");
  });

  it("without XDG_RUNTIME_DIR, uses /run/user/<uid>: the path the native host gets from Chrome", () => {
    const { sys, made } = system({ "/run/user/1000": dir(1000, 0o700) });
    expect(defaultSocketPath({ HOME: "/home/u", PATH: "/usr/bin" }, sys)).toBe("/run/user/1000/hermes-chrome-control.sock");
    expect(made).toEqual([]);
  });

  it.each([
    ["missing", {}],
    ["owned by someone else", { "/run/user/1000": dir(0, 0o700) }],
    ["group-writable", { "/run/user/1000": dir(1000, 0o770) }],
    ["world-writable", { "/run/user/1000": dir(1000, 0o777) }],
    ["not a directory (a symlink or file)", { "/run/user/1000": { isDirectory: () => false, uid: 1000, mode: 0o120777 } }],
  ])("falls back to a private dir in /tmp when /run/user/<uid> is %s", (_what, paths) => {
    const { sys, made } = system(paths as Record<string, Stat>);
    expect(defaultSocketPath({}, sys)).toBe("/tmp/hermes-chrome-control-1000/hermes-chrome-control.sock");
    expect(made).toEqual(["/tmp/hermes-chrome-control-1000"]);
  });

  it("skips /run/user where there is no uid", () => {
    const { sys } = system({}, null);
    expect(runtimeDir({}, sys)).toBeUndefined();
    expect(defaultSocketPath({}, sys)).toBe("/tmp/hermes-chrome-control-user/hermes-chrome-control.sock");
  });

  it("HERMES_CHROME_CONTROL_RUN_USER_BASE moves /run/user (tests)", () => {
    const { sys } = system({ "/base/1000": dir(1000, 0o700) });
    expect(runtimeDir({ HERMES_CHROME_CONTROL_RUN_USER_BASE: "/base" }, sys)).toBe("/base/1000");
  });
});

describe("nodeSocketPathSystem", () => {
  let base: string | undefined;
  afterEach(() => base && rmSync(base, { recursive: true, force: true }));

  it("accepts a real private directory and rejects a group-writable one", () => {
    const uid = process.getuid?.();
    if (uid === undefined) return;
    base = mkdtempSync(join(tmpdir(), "hcc-run-user-"));
    const own = join(base, String(uid));
    nodeSocketPathSystem.mkdirPrivate(own);
    expect(statSync(own).mode & 0o777).toBe(0o700);
    const env = { HERMES_CHROME_CONTROL_RUN_USER_BASE: base };
    expect(defaultSocketPath(env)).toBe(join(own, "hermes-chrome-control.sock"));
    chmodSync(own, 0o770);
    expect(runtimeDir(env)).toBeUndefined();
  });
});
