// Tab methods. The agent only ever sees and touches tabs in tab groups titled
// "Hermes"; every tab-targeted method checks that before acting.
import {
  DEFAULT_NAVIGATION_TIMEOUT_MS,
  ErrorCodes,
  HERMES_GROUP_TITLE,
  MAX_NAVIGATION_TIMEOUT_MS,
  MethodError,
  type NavigateParams,
  type NavigateResult,
  type TabCloseResult,
  type TabCreateParams,
  type TabCreateResult,
  type TabIdParams,
  type TabInfo,
  type TabsListResult,
} from "@hermes-chrome-control/shared";

// The slice of the chrome.* API this module uses, so tests can fake it.
export interface ChromeTab {
  id?: number;
  windowId: number;
  groupId: number;
  url?: string;
  pendingUrl?: string;
  title?: string;
  active: boolean;
  status?: string;
}

export interface ChromeTabGroup {
  id: number;
  windowId: number;
  title?: string;
}

interface EventLike<F> {
  addListener(cb: F): void;
  removeListener(cb: F): void;
}

export type TabUpdatedListener = (tabId: number, change: { status?: string }, tab: ChromeTab) => void;
export type TabRemovedListener = (tabId: number) => void;

export interface ChromeLike {
  tabs: {
    query(query: { groupId?: number }): Promise<ChromeTab[]>;
    get(tabId: number): Promise<ChromeTab>;
    create(props: { url?: string; windowId?: number; active?: boolean }): Promise<ChromeTab>;
    group(options: { tabIds: number; groupId?: number }): Promise<number>;
    remove(tabId: number): Promise<void>;
    update(tabId: number, props: { url?: string; active?: boolean }): Promise<ChromeTab | undefined>;
    goBack(tabId: number): Promise<void>;
    goForward(tabId: number): Promise<void>;
    reload(tabId: number): Promise<void>;
    onUpdated: EventLike<TabUpdatedListener>;
    onRemoved: EventLike<TabRemovedListener>;
  };
  tabGroups: {
    query(query: { title?: string }): Promise<ChromeTabGroup[]>;
    update(groupId: number, props: { title?: string; color?: "orange" }): Promise<unknown>;
  };
  windows: {
    update(windowId: number, props: { focused: boolean }): Promise<unknown>;
    create(props: { url?: string; focused?: boolean }): Promise<{ tabs?: ChromeTab[] } | undefined>;
  };
}

const ALLOWED_SCHEMES = new Set(["http:", "https:", "file:", "data:"]);

/**
 * Normalise a URL the agent passed. A bare host ("example.com/x") gets
 * https://. Only web, file and data URLs are allowed: javascript:, chrome:,
 * chrome-extension: and the like are rejected.
 */
export function normalizeUrl(input: string): string {
  const trimmed = input.trim();
  if (trimmed === "") throw new MethodError(ErrorCodes.InvalidParams, "url is empty");
  if (trimmed === "about:blank") return trimmed;
  // "host:port/..." is not a scheme; local hosts default to http, others to https.
  const hasScheme = /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(trimmed);
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(?=[:/?#]|$)/i.test(trimmed);
  const withScheme = hasScheme ? trimmed : `${local ? "http" : "https"}://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new MethodError(ErrorCodes.InvalidParams, `not a valid URL: ${input}`);
  }
  if (!ALLOWED_SCHEMES.has(url.protocol)) {
    throw new MethodError(
      ErrorCodes.InvalidParams,
      `URL scheme ${url.protocol} is not allowed; use http, https, file or data URLs`,
    );
  }
  return url.href;
}

function clampTimeout(ms: unknown): number {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return DEFAULT_NAVIGATION_TIMEOUT_MS;
  return Math.min(ms, MAX_NAVIGATION_TIMEOUT_MS);
}

function toInfo(tab: ChromeTab): TabInfo {
  return {
    id: tab.id ?? -1,
    url: tab.url || tab.pendingUrl || "",
    title: tab.title ?? "",
    active: tab.active,
  };
}

function requireTabId(params: unknown): number {
  const tabId = (params as Partial<TabIdParams> | undefined)?.tabId;
  if (typeof tabId !== "number" || !Number.isInteger(tabId)) {
    throw new MethodError(ErrorCodes.InvalidParams, "tabId must be an integer");
  }
  return tabId;
}

/**
 * Records tab load events from the moment it is created, so a load that
 * starts and finishes before wait() is called still counts. A load counts as
 * done when a tab reports status "loading" and then "complete".
 */
class LoadWatcher {
  private readonly loading = new Set<number>();
  private readonly completed = new Set<number>();
  private readonly waiters = new Map<number, () => void>();
  private readonly onUpdated: TabUpdatedListener = (tabId, change) => {
    if (change.status === "loading") {
      this.loading.add(tabId);
      this.completed.delete(tabId);
    } else if (change.status === "complete" && this.loading.has(tabId)) {
      this.completed.add(tabId);
      this.waiters.get(tabId)?.();
    }
  };
  private readonly onRemoved: TabRemovedListener = (tabId) => this.waiters.get(tabId)?.();

  constructor(private readonly api: ChromeLike) {
    api.tabs.onUpdated.addListener(this.onUpdated);
    api.tabs.onRemoved.addListener(this.onRemoved);
  }

  /** Resolves true once the tab finished loading, false on timeout or if it closed. */
  wait(tabId: number, timeoutMs: number): Promise<boolean> {
    if (this.completed.has(tabId)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(tabId);
        resolve(false);
      }, timeoutMs);
      this.waiters.set(tabId, () => {
        clearTimeout(timer);
        this.waiters.delete(tabId);
        resolve(this.completed.has(tabId));
      });
    });
  }

  dispose(): void {
    this.api.tabs.onUpdated.removeListener(this.onUpdated);
    this.api.tabs.onRemoved.removeListener(this.onRemoved);
  }
}

export class TabController {
  /** Serialises tabs.create so two calls can't each create a "Hermes" group. */
  private createQueue: Promise<unknown> = Promise.resolve();

  constructor(private readonly api: ChromeLike) {}

  private async hermesGroups(): Promise<ChromeTabGroup[]> {
    const groups = await this.api.tabGroups.query({ title: HERMES_GROUP_TITLE });
    // query() matches title patterns; keep exact matches only.
    return groups.filter((g) => g.title === HERMES_GROUP_TITLE);
  }

  private async hermesTabs(): Promise<ChromeTab[]> {
    const tabs: ChromeTab[] = [];
    for (const group of await this.hermesGroups()) {
      tabs.push(...(await this.api.tabs.query({ groupId: group.id })));
    }
    return tabs;
  }

  /** The tab, if it exists and is in a Hermes group; throws otherwise. */
  private async hermesTab(tabId: number): Promise<ChromeTab> {
    let tab: ChromeTab;
    try {
      tab = await this.api.tabs.get(tabId);
    } catch {
      throw new MethodError(ErrorCodes.TabNotFound, `no tab with id ${tabId}`);
    }
    const groupIds = new Set((await this.hermesGroups()).map((g) => g.id));
    if (!groupIds.has(tab.groupId)) {
      throw new MethodError(
        ErrorCodes.TabNotAllowed,
        `tab ${tabId} is not in the "${HERMES_GROUP_TITLE}" tab group; only tabs in that group can be controlled`,
      );
    }
    return tab;
  }

  async list(): Promise<TabsListResult> {
    return { tabs: (await this.hermesTabs()).map(toInfo) };
  }

  create(params: unknown): Promise<TabCreateResult> {
    const run = this.createQueue.then(() => this.createNow(params as TabCreateParams | undefined));
    this.createQueue = run.catch(() => {});
    return run;
  }

  private async createNow(params: TabCreateParams | undefined): Promise<TabCreateResult> {
    const url = params?.url === undefined ? undefined : normalizeUrl(params.url);
    const timeoutMs = clampTimeout(params?.timeoutMs);
    const [group] = await this.hermesGroups();
    const watcher = new LoadWatcher(this.api);
    try {
      let tab: ChromeTab;
      try {
        tab = await this.api.tabs.create({ url, active: true, windowId: group?.windowId });
      } catch (err) {
        if (group) throw err;
        // No normal window open (e.g. only a popup or devtools window).
        const win = await this.api.windows.create({ url, focused: true });
        const first = win?.tabs?.[0];
        if (!first) throw err;
        tab = first;
      }
      const tabId = tab.id;
      if (tabId === undefined) throw new Error("Chrome created a tab without an id");
      let groupCreated = false;
      if (group) {
        await this.api.tabs.group({ tabIds: tabId, groupId: group.id });
      } else {
        const groupId = await this.api.tabs.group({ tabIds: tabId });
        await this.api.tabGroups.update(groupId, { title: HERMES_GROUP_TITLE, color: "orange" });
        groupCreated = true;
      }
      const loaded = url === undefined ? true : await watcher.wait(tabId, timeoutMs);
      return { tab: toInfo(await this.api.tabs.get(tabId)), loaded, groupCreated };
    } finally {
      watcher.dispose();
    }
  }

  async close(params: unknown): Promise<TabCloseResult> {
    const tabId = requireTabId(params);
    await this.hermesTab(tabId);
    await this.api.tabs.remove(tabId);
    return { closed: tabId };
  }

  async select(params: unknown): Promise<TabInfo> {
    const tabId = requireTabId(params);
    const tab = await this.hermesTab(tabId);
    await this.api.tabs.update(tabId, { active: true });
    try {
      await this.api.windows.update(tab.windowId, { focused: true });
    } catch {
      // Focusing can fail (headless, minimised on some WMs); the tab is still active.
    }
    return toInfo(await this.api.tabs.get(tabId));
  }

  /** The tab to use when navigate gets no tabId: the active Hermes tab, or the only one. */
  private async defaultTab(): Promise<ChromeTab> {
    const tabs = await this.hermesTabs();
    const active = tabs.filter((t) => t.active);
    const pick = active.length === 1 ? active[0] : tabs.length === 1 ? tabs[0] : undefined;
    if (pick) return pick;
    throw new MethodError(
      ErrorCodes.InvalidParams,
      tabs.length === 0
        ? `no tabs in the "${HERMES_GROUP_TITLE}" group; create one with tab_create`
        : "several Hermes tabs could be meant; pass tabId",
    );
  }

  async navigate(params: unknown): Promise<NavigateResult> {
    const p = (params ?? {}) as NavigateParams;
    if ((p.url === undefined) === (p.action === undefined)) {
      throw new MethodError(ErrorCodes.InvalidParams, "pass exactly one of url or action");
    }
    if (p.action !== undefined && !["back", "forward", "reload"].includes(p.action)) {
      throw new MethodError(ErrorCodes.InvalidParams, `unknown action: ${String(p.action)}`);
    }
    const url = p.url === undefined ? undefined : normalizeUrl(p.url);
    const tab = p.tabId === undefined ? await this.defaultTab() : await this.hermesTab(requireTabId(p));
    const tabId = tab.id!;
    const timeoutMs = clampTimeout(p.timeoutMs);

    const watcher = new LoadWatcher(this.api);
    try {
      try {
        if (url !== undefined) await this.api.tabs.update(tabId, { url });
        else if (p.action === "back") await this.api.tabs.goBack(tabId);
        else if (p.action === "forward") await this.api.tabs.goForward(tabId);
        else await this.api.tabs.reload(tabId);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new MethodError(ErrorCodes.InvalidParams, `navigation failed: ${message}`);
      }
      const loaded = await watcher.wait(tabId, timeoutMs);
      let after: ChromeTab;
      try {
        after = await this.api.tabs.get(tabId);
      } catch {
        throw new MethodError(ErrorCodes.TabNotFound, `tab ${tabId} closed during navigation`);
      }
      return { tab: toInfo(after), loaded };
    } finally {
      watcher.dispose();
    }
  }
}
