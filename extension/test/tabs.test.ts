import { afterEach, describe, expect, it } from "vitest";
import { MethodError } from "@hermes-chrome-control/shared";
import { createHandlers, dispatch } from "../src/handlers.js";
import {
  TabController,
  normalizeUrl,
  type ChromeLike,
  type ChromeTab,
  type ChromeTabGroup,
  type TabRemovedListener,
  type TabUpdatedListener,
} from "../src/tabs.js";

const NO_GROUP = -1;

/** In-memory stand-in for chrome.tabs / tabGroups / windows / scripting. */
class FakeChrome implements ChromeLike {
  readonly tabMap = new Map<number, ChromeTab>();
  readonly groupMap = new Map<number, ChromeTabGroup>();
  /** normal: loading then complete; stall: loading, never complete; ignore: nothing happens. */
  loadMode: "normal" | "stall" | "ignore" = "normal";
  /** Simulate pages scripts can't run in (chrome:// pages, file:// without access). */
  scriptBlocked = false;
  readonly history = new Map<number, { entries: string[]; index: number }>();
  readonly calls: string[] = [];
  private nextTabId = 1;
  private nextGroupId = 100;
  private readonly updated = new Set<TabUpdatedListener>();
  private readonly removed = new Set<TabRemovedListener>();

  addTab(props: Partial<ChromeTab> = {}): ChromeTab {
    const tab: ChromeTab = {
      id: this.nextTabId++,
      windowId: 1,
      groupId: NO_GROUP,
      url: "about:blank",
      title: "",
      active: false,
      status: "complete",
      ...props,
    };
    this.tabMap.set(tab.id!, tab);
    this.history.set(tab.id!, { entries: [tab.url ?? ""], index: 0 });
    return tab;
  }

  addGroup(title: string, windowId = 1): ChromeTabGroup {
    const group = { id: this.nextGroupId++, windowId, title };
    this.groupMap.set(group.id, group);
    return group;
  }

  get listenerCount(): number {
    return this.updated.size + this.removed.size;
  }

  private emit(tabId: number, change: { status?: string; url?: string }): void {
    const tab = this.tabMap.get(tabId);
    if (!tab) return;
    if (change.status) tab.status = change.status;
    if (change.url !== undefined) tab.url = change.url;
    for (const cb of this.updated) cb(tabId, change, { ...tab });
  }

  /** Navigate the tab; push a history entry unless moving within history. */
  private load(tabId: number, url: string, push: boolean): void {
    if (this.loadMode === "ignore") return;
    const h = this.history.get(tabId)!;
    if (push) {
      h.entries = [...h.entries.slice(0, h.index + 1), url];
      h.index = h.entries.length - 1;
    }
    setTimeout(() => {
      this.emit(tabId, { status: "loading", url });
      if (this.loadMode === "stall") return;
      setTimeout(() => {
        const t = this.tabMap.get(tabId);
        if (t) t.title = `Title of ${url}`;
        this.emit(tabId, { status: "complete" });
      }, 5);
    }, 5);
  }

  private step(tabId: number, delta: number): boolean {
    const h = this.history.get(tabId)!;
    const target = h.index + delta;
    if (target < 0 || target >= h.entries.length) return false;
    h.index = target;
    this.load(tabId, h.entries[target]!, false);
    return true;
  }

  private mustGet(tabId: number): ChromeTab {
    const tab = this.tabMap.get(tabId);
    if (!tab) throw new Error(`No tab with id: ${tabId}.`);
    return tab;
  }

  tabs: ChromeLike["tabs"] = {
    query: async ({ groupId }) =>
      [...this.tabMap.values()].filter((t) => groupId === undefined || t.groupId === groupId).map((t) => ({ ...t })),
    get: async (tabId) => ({ ...this.mustGet(tabId) }),
    create: async ({ url, windowId, active }) => {
      for (const t of this.tabMap.values()) if (active) t.active = false;
      const tab = this.addTab({ windowId: windowId ?? 1, active: active ?? true, url: "" });
      if (url) this.load(tab.id!, url, false);
      this.history.set(tab.id!, { entries: [url ?? ""], index: 0 });
      return { ...tab };
    },
    group: async ({ tabIds, groupId }) => {
      const tab = this.mustGet(tabIds);
      const id = groupId ?? this.addGroup("", tab.windowId).id;
      tab.groupId = id;
      return id;
    },
    remove: async (tabId) => {
      this.mustGet(tabId);
      this.tabMap.delete(tabId);
      for (const cb of this.removed) cb(tabId);
    },
    update: async (tabId, { url, active }) => {
      const tab = this.mustGet(tabId);
      if (active) {
        for (const t of this.tabMap.values()) t.active = false;
        tab.active = true;
      }
      if (url) this.load(tabId, url, true);
      return { ...tab };
    },
    // Like Chrome's, these refuse when the only entries are "skippable".
    goBack: async (tabId) => {
      this.calls.push("goBack");
      if (!this.step(tabId, -1)) throw new Error("Cannot find a next page in history.");
    },
    goForward: async (tabId) => {
      this.calls.push("goForward");
      if (!this.step(tabId, 1)) throw new Error("Cannot find a next page in history.");
    },
    reload: async (tabId) => this.load(tabId, this.mustGet(tabId).url ?? "", false),
    onUpdated: { addListener: (cb) => this.updated.add(cb), removeListener: (cb) => this.updated.delete(cb) },
    onRemoved: { addListener: (cb) => this.removed.add(cb), removeListener: (cb) => this.removed.delete(cb) },
  };

  tabGroups: ChromeLike["tabGroups"] = {
    // Like Chrome, title is a pattern: "Hermes" also matches "Hermes 2" here.
    query: async ({ title }) =>
      [...this.groupMap.values()].filter((g) => title === undefined || (g.title ?? "").startsWith(title)),
    update: async (groupId, props) => Object.assign(this.groupMap.get(groupId)!, props),
  };

  windows: ChromeLike["windows"] = {
    update: async () => ({}),
    create: async () => ({ tabs: [] }),
  };

  scripting: ChromeLike["scripting"] = {
    // Stands in for running historyGo(delta) in the page.
    executeScript: async ({ target, args }) => {
      this.calls.push("executeScript");
      if (this.scriptBlocked) throw new Error("Cannot access contents of the page.");
      if (this.history.get(target.tabId)!.entries.length <= 1) return [{ result: false }];
      this.step(target.tabId, args[0]); // history.go: a no-op past either end
      return [{ result: true }];
    },
  };
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(MethodError);
  expect((err as MethodError).code).toBe(code);
}

let chrome: FakeChrome;
let tabs: TabController;
function fresh() {
  chrome = new FakeChrome();
  tabs = new TabController(chrome, { startTimeoutMs: 50, historyStartTimeoutMs: 50 });
}

afterEach(() => {
  // Every navigation must remove its event listeners.
  expect(chrome.listenerCount).toBe(0);
});

describe("normalizeUrl", () => {
  it("keeps web, file and data URLs", () => {
    fresh();
    expect(normalizeUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(normalizeUrl("file:///tmp/x.html")).toBe("file:///tmp/x.html");
    expect(normalizeUrl("data:text/html,<p>hi</p>")).toBe("data:text/html,<p>hi</p>");
    expect(normalizeUrl("about:blank")).toBe("about:blank");
  });

  it("adds a scheme to a bare host", () => {
    fresh();
    expect(normalizeUrl("example.com/path")).toBe("https://example.com/path");
    expect(normalizeUrl("example.com:8443/x")).toBe("https://example.com:8443/x");
    expect(normalizeUrl("localhost:8080")).toBe("http://localhost:8080/");
    expect(normalizeUrl("127.0.0.1/a")).toBe("http://127.0.0.1/a");
  });

  it("rejects script and browser-internal schemes", () => {
    fresh();
    for (const url of ["javascript:alert(1)", "chrome://settings", "chrome-extension://abc/x.html", "  "]) {
      expect(() => normalizeUrl(url), url).toThrow(MethodError);
    }
  });
});

describe("TabController", () => {
  it("lists only tabs in the Hermes group", async () => {
    fresh();
    const hermes = chrome.addGroup("Hermes");
    const other = chrome.addGroup("Hermes 2");
    chrome.addTab({ url: "https://user.example/" });
    chrome.addTab({ url: "https://other.example/", groupId: other.id });
    const mine = chrome.addTab({ url: "https://a.example/", title: "A", active: true, groupId: hermes.id });
    expect(await tabs.list()).toEqual({
      tabs: [{ id: mine.id, url: "https://a.example/", title: "A", active: true }],
    });
  });

  it("creates the Hermes group on first tab_create and reuses it after", async () => {
    fresh();
    const first = await tabs.create({});
    expect(first.groupCreated).toBe(true);
    const groups = [...chrome.groupMap.values()];
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ title: "Hermes", color: "orange" });

    const second = await tabs.create({});
    expect(second.groupCreated).toBe(false);
    expect(chrome.groupMap.size).toBe(1);
    expect((await tabs.list()).tabs.map((t) => t.id)).toEqual([first.tab.id, second.tab.id]);
  });

  it("creates only one group when tab_create calls race", async () => {
    fresh();
    const results = await Promise.all([tabs.create({}), tabs.create({}), tabs.create({})]);
    expect(chrome.groupMap.size).toBe(1);
    expect(results.filter((r) => r.groupCreated)).toHaveLength(1);
  });

  it("waits for a created tab's URL to load", async () => {
    fresh();
    const result = await tabs.create({ url: "data:text/html,hello" });
    expect(result.loaded).toBe(true);
    expect(result.tab).toMatchObject({ url: "data:text/html,hello", title: "Title of data:text/html,hello" });
  });

  it("navigates and waits for load", async () => {
    fresh();
    const { tab } = await tabs.create({ url: "https://one.example/" });
    const nav = await tabs.navigate({ tabId: tab.id, url: "https://two.example/" });
    expect(nav).toEqual({
      loaded: true,
      tab: { id: tab.id, url: "https://two.example/", title: "Title of https://two.example/", active: true },
    });
    const reload = await tabs.navigate({ tabId: tab.id, action: "reload" });
    expect(reload).toMatchObject({ loaded: true, tab: { url: "https://two.example/" } });
  });

  it("steps through history one entry at a time with history.go", async () => {
    fresh();
    const { tab } = await tabs.create({ url: "https://one.example/" });
    await tabs.navigate({ tabId: tab.id, url: "https://two.example/" });
    await tabs.navigate({ tabId: tab.id, url: "https://three.example/" });
    const urls = [];
    for (const action of ["back", "back", "forward"] as const) {
      const nav = await tabs.navigate({ tabId: tab.id, action });
      expect(nav.loaded).toBe(true);
      urls.push(nav.tab.url);
    }
    expect(urls).toEqual(["https://two.example/", "https://one.example/", "https://two.example/"]);
    expect(chrome.calls).toEqual(["executeScript", "executeScript", "executeScript"]);
  });

  it("falls back to tabs.goBack where scripts can't run", async () => {
    fresh();
    const { tab } = await tabs.create({ url: "https://one.example/" });
    await tabs.navigate({ tabId: tab.id, url: "https://two.example/" });
    chrome.scriptBlocked = true;
    const back = await tabs.navigate({ tabId: tab.id, action: "back" });
    expect(back.tab.url).toBe("https://one.example/");
    expect(chrome.calls).toEqual(["executeScript", "goBack"]);
    await expect(tabs.navigate({ tabId: tab.id, action: "back" })).rejects.toThrow("no page to go back to (Cannot find a next page");
  });

  it("reports when there is no page to go back or forward to", async () => {
    fresh();
    const { tab } = await tabs.create({ url: "https://one.example/" });
    // Single history entry: known without waiting.
    await expect(tabs.navigate({ tabId: tab.id, action: "back" })).rejects.toThrow("no page to go back to");
    // At the end of a longer history: history.go does nothing, so nothing starts loading.
    await tabs.navigate({ tabId: tab.id, url: "https://two.example/" });
    await expect(tabs.navigate({ tabId: tab.id, action: "forward" })).rejects.toThrow("no page to go forward to");
  });

  it("reports a navigation Chrome never started", async () => {
    fresh();
    const { tab } = await tabs.create({});
    chrome.loadMode = "ignore";
    await expect(tabs.navigate({ tabId: tab.id, url: "https://x.example/" })).rejects.toThrow(
      "Chrome did not start the navigation",
    );
  });

  it("navigates the active Hermes tab when no tabId is given", async () => {
    fresh();
    await tabs.create({});
    const { tab } = await tabs.create({});
    const nav = await tabs.navigate({ url: "https://x.example/" });
    expect(nav.tab.id).toBe(tab.id);
  });

  it("reports loaded=false when the page does not finish in time", async () => {
    fresh();
    const { tab } = await tabs.create({});
    chrome.loadMode = "stall";
    const nav = await tabs.navigate({ tabId: tab.id, url: "https://slow.example/", timeoutMs: 100 });
    expect(nav.loaded).toBe(false);
  });

  it("validates navigate params", async () => {
    fresh();
    const { tab } = await tabs.create({});
    await expectCode(tabs.navigate({ tabId: tab.id }), "invalid_params");
    await expectCode(tabs.navigate({ tabId: tab.id, url: "https://a/", action: "back" }), "invalid_params");
    await expectCode(tabs.navigate({ tabId: tab.id, url: "javascript:alert(1)" }), "invalid_params");
    await expectCode(tabs.navigate({ tabId: tab.id, action: "sideways" }), "invalid_params");
    await expect(tabs.navigate({ tabId: tab.id, url: "data:text/html,hi" })).rejects.toThrow("use tab_create");
    await expectCode(tabs.create({ url: "chrome://settings" }), "invalid_params");
  });

  it("refuses to touch tabs outside the Hermes group", async () => {
    fresh();
    await tabs.create({});
    const outsider = chrome.addTab({ url: "https://bank.example/" });
    await expectCode(tabs.close({ tabId: outsider.id }), "tab_not_allowed");
    await expectCode(tabs.select({ tabId: outsider.id }), "tab_not_allowed");
    await expectCode(tabs.navigate({ tabId: outsider.id, url: "https://evil.example/" }), "tab_not_allowed");
    expect(chrome.tabMap.get(outsider.id!)).toMatchObject({ url: "https://bank.example/", active: false });
  });

  it("reports unknown tab ids and bad tabId types", async () => {
    fresh();
    await expectCode(tabs.close({ tabId: 999 }), "tab_not_found");
    await expectCode(tabs.close({ tabId: "1" }), "invalid_params");
    await expectCode(tabs.select({}), "invalid_params");
  });

  it("selects and closes Hermes tabs", async () => {
    fresh();
    const a = await tabs.create({});
    const b = await tabs.create({});
    expect((await tabs.select({ tabId: a.tab.id })).active).toBe(true);
    expect(chrome.tabMap.get(b.tab.id)!.active).toBe(false);
    expect(await tabs.close({ tabId: b.tab.id })).toEqual({ closed: b.tab.id });
    expect((await tabs.list()).tabs.map((t) => t.id)).toEqual([a.tab.id]);
  });

  it("asks for a tabId when several Hermes tabs could be meant", async () => {
    fresh();
    await expectCode(tabs.navigate({ url: "https://a.example/" }), "invalid_params");
    await tabs.create({});
    await tabs.create({});
    for (const t of chrome.tabMap.values()) t.active = false;
    await expectCode(tabs.navigate({ url: "https://a.example/" }), "invalid_params");
  });
});

describe("tab handlers through dispatch", () => {
  it("routes tab methods and keeps MethodError codes", async () => {
    fresh();
    const handlers = createHandlers({ version: "0", tabs });
    const created = await dispatch(handlers, { id: 1, method: "tabs.create", params: {} });
    expect(created).toMatchObject({ id: 1, result: { groupCreated: true } });
    const outsider = chrome.addTab();
    expect(await dispatch(handlers, { id: 2, method: "tabs.close", params: { tabId: outsider.id } })).toMatchObject({
      id: 2,
      error: { code: "tab_not_allowed" },
    });
  });
});
