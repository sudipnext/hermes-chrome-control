import { describe, expect, it } from "vitest";
import { ErrorCodes, Methods, MethodError, StorageKeys } from "@hermes-chrome-control/shared";
import { DialogInterrupt } from "../src/debugger.js";
import type { Handler } from "../src/handlers.js";
import { SiteGuard, gateHandlers, type StorageArea } from "../src/site-guard.js";

class MemoryStorage implements StorageArea {
  data: Record<string, unknown> = {};
  async get(key: string) {
    return key in this.data ? { [key]: structuredClone(this.data[key]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, structuredClone(items));
  }
  async remove(key: string) {
    delete this.data[key];
  }
}

function setup(timeoutMs = 1_000) {
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  let changes = 0;
  const prompted: number[] = [];
  const settled: Array<[number, boolean, number]> = [];
  const guard: SiteGuard = new SiteGuard({
    local,
    session,
    timeoutMs,
    onChange: () => changes++,
    showPrompt: (tabId) => prompted.push(tabId),
    onSettled: (tabId, approved) => settled.push([tabId, approved, guard.pending().length]),
  });
  const urls = new Map<number, string>([[1, "https://example.com/page"]]);
  const tabs = {
    resolveTab: async (tabId: unknown) => {
      const id = typeof tabId === "number" ? tabId : 1;
      return { id, url: urls.get(id) ?? "about:blank" };
    },
  };
  const calls: string[] = [];
  const handler =
    (name: string): Handler =>
    async (params) => {
      calls.push(name);
      return { ran: name, params };
    };
  const raw = new Map<string, Handler>([
    [Methods.Ping, handler("ping")],
    [Methods.TabsList, handler("list")],
    [Methods.Screenshot, handler("screenshot")],
    [Methods.ReadPage, handler("read")],
    [Methods.Click, handler("click")],
    [Methods.Evaluate, handler("js")],
    [Methods.Dialog, handler("dialog")],
    [
      Methods.Navigate,
      async (params) => {
        calls.push("navigate");
        const url = (params as { url: string }).url;
        return { tab: { id: 1, url: url.includes("redirect") ? "https://bank.example/" : url } };
      },
    ],
  ]);
  const gated = gateHandlers(raw, guard, tabs);
  const run = async (method: string, params?: unknown): Promise<unknown> => gated.get(method)!(params);
  return { guard, local, session, urls, calls, run, raw, gated, tabs, prompted, settled, changes: () => changes };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("SiteGuard", () => {
  it("lets reads and ungated methods through without asking", async () => {
    const t = setup();
    await t.run(Methods.Ping);
    await t.run(Methods.TabsList);
    await t.run(Methods.Screenshot, {});
    await t.run(Methods.ReadPage, {});
    expect(t.calls).toEqual(["ping", "list", "screenshot", "read"]);
    expect(t.guard.pending()).toEqual([]);
  });

  it("holds an action on a new origin until the user allows it once", async () => {
    const t = setup();
    const click = t.run(Methods.Click, { x: 1, y: 1 });
    await tick();
    expect(t.calls).toEqual([]);
    const [request] = t.guard.pending();
    expect(request).toMatchObject({ tabId: 1, origin: "https://example.com", action: "click" });
    expect(t.guard.pendingFor(1)).toEqual(request);
    expect(t.prompted).toEqual([1]);
    expect(await t.guard.decide(request!.id, "once")).toBe(true);
    await expect(click).resolves.toMatchObject({ ran: "click" });
    expect(t.session.data[StorageKeys.SessionDecisions]).toEqual({ "https://example.com": "once" });
    // Allowed now: no second prompt.
    await t.run(Methods.Evaluate, { code: "1" });
    expect(t.calls).toEqual(["click", "js"]);
    expect(t.guard.pending()).toEqual([]);
  });

  it("shares one prompt between concurrent actions on the same origin", async () => {
    const t = setup();
    const a = t.run(Methods.Click, {});
    const b = t.run(Methods.Evaluate, {});
    await tick();
    expect(t.guard.pending()).toHaveLength(1);
    await t.guard.decide(t.guard.pending()[0]!.id, "always");
    await Promise.all([a, b]);
    expect(t.local.data[StorageKeys.ApprovedSites]).toEqual({ "https://example.com": "always" });
  });

  it("fails the action with site_denied on Deny, and keeps denying without asking", async () => {
    const t = setup();
    const click = t.run(Methods.Click, {});
    await tick();
    await t.guard.decide(t.guard.pending()[0]!.id, "deny");
    await expect(click).rejects.toMatchObject({ code: ErrorCodes.SiteDenied });
    await expect(t.run(Methods.Click, {})).rejects.toMatchObject({ code: ErrorCodes.SiteDenied });
    expect(t.guard.pending()).toEqual([]);
    expect(t.calls).toEqual([]);
  });

  it("reports each prompt as it settles, approved or refused, after it left pending", async () => {
    const t = setup(20);
    const allowed = t.run(Methods.Click, {});
    await tick();
    await t.guard.decide(t.guard.pending()[0]!.id, "once");
    await allowed;
    t.urls.set(2, "https://other.example/");
    const denied = t.run(Methods.Click, { tabId: 2 }).catch((e: unknown) => e);
    await tick();
    await t.guard.decide(t.guard.pending()[0]!.id, "deny");
    expect(await denied).toMatchObject({ code: ErrorCodes.SiteDenied });
    t.urls.set(3, "https://slow.example/");
    expect(await t.run(Methods.Click, { tabId: 3 }).catch((e: unknown) => e)).toMatchObject({
      code: ErrorCodes.ApprovalTimeout,
    });
    // [tabId, approved, prompts still pending when it was reported]
    expect(t.settled).toEqual([
      [1, true, 0],
      [2, false, 0],
      [3, false, 0],
    ]);
  });

  it("times out with an error about waiting for user approval", async () => {
    const t = setup(20);
    const err = (await t.run(Methods.Click, {}).catch((e: unknown) => e)) as MethodError;
    expect(err.code).toBe(ErrorCodes.ApprovalTimeout);
    expect(err.message).toMatch(/waiting for user approval to act on https:\/\/example\.com/);
    expect(t.guard.pending()).toEqual([]);
  });

  it("reset (Stop) fails prompts and forgets once/deny but keeps always", async () => {
    const t = setup();
    t.urls.set(2, "https://other.example/");
    await t.local.set({ [StorageKeys.ApprovedSites]: { "https://kept.example": "always" } });
    await t.session.set({ [StorageKeys.SessionDecisions]: { "https://other.example": "deny" } });
    const click = t.run(Methods.Click, {});
    await tick();
    await t.guard.reset(new MethodError(ErrorCodes.StoppedByUser, "stopped"));
    await expect(click).rejects.toMatchObject({ code: ErrorCodes.StoppedByUser });
    expect(t.session.data[StorageKeys.SessionDecisions]).toBeUndefined();
    expect(await t.guard.decision("https://kept.example")).toBe("always");
    expect(await t.guard.decision("https://other.example")).toBeUndefined();
  });

  it("needs no approval on blank pages", async () => {
    const t = setup();
    t.urls.set(1, "about:blank");
    await t.run(Methods.Click, {});
    expect(t.calls).toEqual(["click"]);
  });

  it("refuses everything on a blocked page, before asking", async () => {
    const t = setup();
    t.urls.set(1, "https://www.paypal.com/checkout");
    for (const method of [Methods.Screenshot, Methods.ReadPage, Methods.Click, Methods.Evaluate]) {
      const err = (await t.run(method, {}).catch((e: unknown) => e)) as MethodError;
      expect(err.code).toBe(ErrorCodes.SiteBlocked);
      expect(err.message).toMatch(/paypal\.com.*blocklist.*\(payments\)/);
    }
    expect(t.calls).toEqual([]);
    expect(t.guard.pending()).toEqual([]);
  });

  it("refuses navigating to a blocked URL and reports a redirect onto one", async () => {
    const t = setup();
    await t.local.set({ [StorageKeys.Blocklist]: ["bank.example"] });
    const err = (await t.run(Methods.Navigate, { url: "https://bank.example/login" }).catch((e: unknown) => e)) as MethodError;
    expect(err.code).toBe(ErrorCodes.SiteBlocked);
    expect(err.message).toMatch(/^opening https:\/\/bank\.example\/login is refused/);
    expect(t.calls).toEqual([]);
    await expect(t.run(Methods.Navigate, { url: "https://ok.example/redirect" })).rejects.toMatchObject({
      code: ErrorCodes.SiteBlocked,
    });
    // Unblocked by default once the user's own list replaces the default one.
    await expect(t.run(Methods.Navigate, { url: "https://paypal.com/" })).resolves.toBeTruthy();
  });

  it("only lets the agent accept dialogs on approved sites", async () => {
    const t = setup();
    await expect(t.run(Methods.Dialog, { action: "accept" })).rejects.toMatchObject({ code: ErrorCodes.SiteDenied });
    await t.run(Methods.Dialog, { action: "dismiss" });
    await t.session.set({ [StorageKeys.SessionDecisions]: { "https://example.com": "once" } });
    await t.run(Methods.Dialog, { action: "accept" });
    expect(t.calls).toEqual(["dialog", "dialog"]);
  });

  it("reports a dialog the action opened after it returned", async () => {
    const t = setup();
    await t.session.set({ [StorageKeys.SessionDecisions]: { "https://example.com": "once" } });
    const dialog = { tabId: 1, type: "confirm" as const, message: "Sure?", url: "https://example.com/" };
    const gated = gateHandlers(t.raw, t.guard, t.tabs, {
      afterAction: async () => {
        throw new DialogInterrupt(dialog);
      },
    });
    await expect(gated.get(Methods.Click)!({ x: 1 })).resolves.toMatchObject({ ran: "click", tabId: 1, dialog });
    const quiet = gateHandlers(t.raw, t.guard, t.tabs, {
      afterAction: async () => {
        throw new Error("probe failed");
      },
    });
    await expect(quiet.get(Methods.Click)!({})).resolves.toEqual({ ran: "click", params: {} });
  });

  it("turns a dialog opened by an action into a result that names it", async () => {
    const t = setup();
    await t.session.set({ [StorageKeys.SessionDecisions]: { "https://example.com": "once" } });
    const dialog = { tabId: 1, type: "alert" as const, message: "hi", url: "https://example.com/" };
    t.raw.set(Methods.Click, async () => {
      throw new DialogInterrupt(dialog);
    });
    const gated = gateHandlers(t.raw, t.guard, t.tabs);
    await expect(gated.get(Methods.Click)!({})).resolves.toMatchObject({
      tabId: 1,
      dialog,
      note: expect.stringMatching(/alert \("hi"\) opened.*dialog tool; the page is blocked/),
    });
  });

  it("checks the page answers before reads and approved actions, not before find or tab tools", async () => {
    const t = setup();
    t.raw.set(Methods.Find, async () => (t.calls.push("find"), {}));
    await t.session.set({ [StorageKeys.SessionDecisions]: { "https://example.com": "once" } });
    const gated = gateHandlers(t.raw, t.guard, t.tabs, {
      beforePageWork: async (tabId) => void t.calls.push(`ready ${tabId}`),
    });
    for (const m of [Methods.TabsList, Methods.Screenshot, Methods.Find, Methods.Click]) await gated.get(m)!({});
    expect(t.calls).toEqual(["list", "ready 1", "screenshot", "find", "ready 1", "click"]);

    const failing = gateHandlers(t.raw, t.guard, t.tabs, {
      beforePageWork: async () => {
        throw new MethodError(ErrorCodes.PageUnresponsive, "stuck");
      },
    });
    await expect(failing.get(Methods.ReadPage)!({})).rejects.toMatchObject({ code: ErrorCodes.PageUnresponsive });
  });
});

describe("Allow all sites", () => {
  const allowAll = (t: ReturnType<typeof setup>, on: boolean) => t.local.set({ [StorageKeys.AllowAllSites]: on });

  it("is off unless the stored value is exactly true", async () => {
    const t = setup();
    expect(await t.guard.allowAllSites()).toBe(false);
    await t.local.set({ [StorageKeys.AllowAllSites]: "true" });
    expect(await t.guard.allowAllSites()).toBe(false);
    await allowAll(t, true);
    expect(await t.guard.allowAllSites()).toBe(true);
  });

  it("skips the approval prompt on any origin, and records nothing", async () => {
    const t = setup();
    await allowAll(t, true);
    t.urls.set(2, "https://never-seen.example/x");
    await t.run(Methods.Click, {});
    await t.run(Methods.Evaluate, { tabId: 2, code: "1" });
    expect(t.calls).toEqual(["click", "js"]);
    expect(t.prompted).toEqual([]);
    expect(t.guard.pending()).toEqual([]);
    expect(t.local.data[StorageKeys.ApprovedSites]).toBeUndefined();
    expect(t.session.data[StorageKeys.SessionDecisions]).toBeUndefined();
    // Accepting a dialog counts the site as approved too.
    await t.run(Methods.Dialog, { action: "accept" });
    expect(t.calls).toEqual(["click", "js", "dialog"]);
  });

  it("still refuses blocked pages and blocked navigation", async () => {
    const t = setup();
    await allowAll(t, true);
    t.urls.set(1, "https://www.paypal.com/checkout");
    for (const method of [Methods.Screenshot, Methods.ReadPage, Methods.Click, Methods.Evaluate, Methods.Dialog]) {
      await expect(t.run(method, { action: "accept" })).rejects.toMatchObject({ code: ErrorCodes.SiteBlocked });
    }
    await expect(t.run(Methods.Navigate, { url: "https://www.paypal.com/" })).rejects.toMatchObject({
      code: ErrorCodes.SiteBlocked,
    });
    expect(t.calls).toEqual([]);
  });

  it("still refuses sensitive fields: the handler's refusal reaches the agent", async () => {
    const t = setup();
    await allowAll(t, true);
    const typed: unknown[] = [];
    t.raw.set(Methods.Type, async (params) => {
      typed.push(params);
      throw new MethodError(ErrorCodes.SensitiveField, "refusing to type into a password field");
    });
    const gated = gateHandlers(t.raw, t.guard, t.tabs);
    await expect(gated.get(Methods.Type)!({ text: "hunter2" })).rejects.toMatchObject({
      code: ErrorCodes.SensitiveField,
    });
    expect(typed).toHaveLength(1);
  });

  it("lets actions waiting on a prompt go ahead when switched on", async () => {
    const t = setup();
    const click = t.run(Methods.Click, {});
    await tick();
    expect(t.guard.pending()).toHaveLength(1);
    await allowAll(t, true);
    t.guard.approvePending();
    await expect(click).resolves.toMatchObject({ ran: "click" });
    expect(t.guard.pending()).toEqual([]);
    expect(t.settled).toEqual([[1, true, 0]]);
  });

  it("asks again once switched off, and keeps Always approvals and session denials", async () => {
    const t = setup();
    await t.local.set({ [StorageKeys.ApprovedSites]: { "https://kept.example": "always" } });
    await t.session.set({ [StorageKeys.SessionDecisions]: { "https://denied.example": "deny" } });
    await allowAll(t, true);
    t.urls.set(2, "https://denied.example/");
    t.urls.set(3, "https://kept.example/");
    await t.run(Methods.Click, { tabId: 2 });
    expect(t.calls).toEqual(["click"]);

    await allowAll(t, false);
    await expect(t.run(Methods.Click, { tabId: 2 })).rejects.toMatchObject({ code: ErrorCodes.SiteDenied });
    await t.run(Methods.Click, { tabId: 3 });
    const asking = t.run(Methods.Click, {});
    await tick();
    expect(t.guard.pending()).toMatchObject([{ origin: "https://example.com" }]);
    await t.guard.decide(t.guard.pending()[0]!.id, "once");
    await asking;
    expect(t.local.data[StorageKeys.ApprovedSites]).toEqual({ "https://kept.example": "always" });
  });
});
