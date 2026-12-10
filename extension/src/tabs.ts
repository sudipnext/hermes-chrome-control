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

export type TabUpdatedListener = (tabId: number, change: { status?: string; url?: string }, tab: ChromeTab) => void;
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
  scripting: {
    executeScript(injection: {
      target: { tabId: number };
      func: (delta: number) => boolean;
      args: [number];
    }): Promise<Array<{ result?: unknown }>>;
  };
}

/** The Hermes group's colour; kept if the user changes it. */
export const HERMES_GROUP_COLOR = "orange";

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
 * starts and finishes before wait() is called still counts. A load starts
 * with status "loading" (or, for same-document navigations, a URL change) and
 * finishes with status "complete".
 */
class LoadWatcher {
  private readonly started = new Set<number>();
  private readonly loading = new Set<number>();
  private readonly completed = new Set<number>();
  private readonly waiters = new Map<number, () => void>();
  private readonly onUpdated: TabUpdatedListener = (tabId, change, tab) => {
    if (change.status === "loading") {
      this.started.add(tabId);
      this.loading.add(tabId);
      this.completed.delete(tabId);
    } else if (change.status === "complete" && this.loading.has(tabId)) {
      this.loading.delete(tabId);
      this.completed.add(tabId);
    } else if (change.url !== undefined && !this.loading.has(tabId)) {
      // Same-document navigation (fragment, pushState history entry).
      this.started.add(tabId);
      if (tab.status === "complete") this.completed.add(tabId);
    }
    this.waiters.get(tabId)?.();
  };
  private readonly onRemoved: TabRemovedListener = (tabId) => this.waiters.get(tabId)?.();

  constructor(private readonly api: ChromeLike) {
    api.tabs.onUpdated.addListener(this.onUpdated);
    api.tabs.onRemoved.addListener(this.onRemoved);
  }

  /**
   * Wait for the tab to finish loading. With `startTimeoutMs`, give up early
   * with "not_started" if no navigation began in that time.
   */
  wait(tabId: number, timeoutMs: number, startTimeoutMs?: number): Promise<LoadOutcome> {
    return new Promise((resolve) => {
      const timers: Array<ReturnType<typeof setTimeout>> = [];
      const finish = (outcome: LoadOutcome) => {
        for (const t of timers) clearTimeout(t);
        this.waiters.delete(tabId);
        resolve(outcome);
      };
      const check = async () => {
        if (this.completed.has(tabId)) return finish("loaded");
        try {
          await this.api.tabs.get(tabId);
        } catch {
          finish("closed");
        }
      };
      timers.push(setTimeout(() => finish("timeout"), timeoutMs));
      if (startTimeoutMs !== undefined && startTimeoutMs < timeoutMs) {
        timers.push(setTimeout(() => !this.started.has(tabId) && finish("not_started"), startTimeoutMs));
      }
      this.waiters.set(tabId, () => void check());
      if (this.completed.has(tabId)) finish("loaded");
    });
  }

  dispose(): void {
    this.api.tabs.onUpdated.removeListener(this.onUpdated);
    this.api.tabs.onRemoved.removeListener(this.onRemoved);
  }
}

type LoadOutcome = "loaded" | "timeout" | "not_started" | "closed";

/**
 * Runs in the page: history.go(delta), or false when the tab's history has a
 * single entry. (navigation.canGoBack can't decide this: it only sees
 * same-origin entries.) Otherwise history.go silently does nothing when there
 * is no entry that way, which navigate detects as a navigation that never
 * started.
 */
function historyGo(delta: number): boolean {
  if (history.length <= 1) return false;
  history.go(delta);
  return true;
}

/** How long a navigation may take to begin before it counts as not happening. */
const DEFAULT_START_TIMEOUT_MS = 5_000;
/** Same for back/forward, which start at once or (no such entry) never. */
const DEFAULT_HISTORY_START_TIMEOUT_MS = 1_500;

export interface TabControllerOptions {
  startTimeoutMs?: number;
  historyStartTimeoutMs?: number;
}

export class TabController {
  /** Serialises tabs.create so two calls can't each create a "Hermes" group. */
  private createQueue: Promise<unknown> = Promise.resolve();
  private readonly startTimeoutMs: number;
  private readonly historyStartTimeoutMs: number;

  constructor(
    private readonly api: ChromeLike,
    options: TabControllerOptions = {},
  ) {
    this.startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    this.historyStartTimeoutMs = options.historyStartTimeoutMs ?? DEFAULT_HISTORY_START_TIMEOUT_MS;
  }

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

  /**
   * The tab a tab-targeted method acts on: the given one if it is in the
   * Hermes group (throws otherwise), or the default Hermes tab.
   */
  async resolveTab(tabId: unknown): Promise<ChromeTab> {
    return tabId === undefined ? this.defaultTab() : this.hermesTab(requireTabId({ tabId }));
  }

  async isHermesGroup(groupId: number): Promise<boolean> {
    return (await this.hermesGroups()).some((g) => g.id === groupId);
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
        await this.api.tabGroups.update(groupId, { title: HERMES_GROUP_TITLE, color: HERMES_GROUP_COLOR });
        groupCreated = true;
      }
      const outcome = url === undefined ? "loaded" : await watcher.wait(tabId, timeoutMs);
      if (outcome === "closed") throw new MethodError(ErrorCodes.TabNotFound, `tab ${tabId} closed while loading`);
      return { tab: toInfo(await this.api.tabs.get(tabId)), loaded: outcome === "loaded", groupCreated };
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

  /** The tab to use when a method gets no tabId: the active Hermes tab, or the only one. */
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

  /**
   * Go back or forward one entry with the page's own history.go().
   * chrome.tabs.goBack/goForward skip entries Chrome marks as skippable for
   * the back button (pages the user never interacted with, which is every
   * page the agent opened), so they jump too far or report "no page in
   * history" when there is one. They are only the fallback for pages
   * scripts can't run in (data:, chrome://, the Web Store), where a step can
   * still skip entries. TODO: use CDP Page.navigateToHistoryEntry once the
   * debugger attach lands.
   */
  private async historyStep(tabId: number, delta: -1 | 1): Promise<void> {
    let results: Array<{ result?: unknown }>;
    try {
      results = await this.api.scripting.executeScript({ target: { tabId }, func: historyGo, args: [delta] });
    } catch {
      try {
        await (delta < 0 ? this.api.tabs.goBack(tabId) : this.api.tabs.goForward(tabId));
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new MethodError(ErrorCodes.InvalidParams, `no page to go ${delta < 0 ? "back" : "forward"} to (${reason})`);
      }
      return;
    }
    if (results[0]?.result === false) {
      throw new MethodError(ErrorCodes.InvalidParams, `no page to go ${delta < 0 ? "back" : "forward"} to`);
    }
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
    if (url?.startsWith("data:")) {
      // chrome.tabs.update silently ignores data: URLs.
      throw new MethodError(ErrorCodes.InvalidParams, "Chrome only opens data: URLs in a new tab; use tab_create");
    }
    const tab = await this.resolveTab(p.tabId);
    const tabId = tab.id!;
    const timeoutMs = clampTimeout(p.timeoutMs);

    const watcher = new LoadWatcher(this.api);
    try {
      try {
        if (url !== undefined) await this.api.tabs.update(tabId, { url });
        else if (p.action === "back") await this.historyStep(tabId, -1);
        else if (p.action === "forward") await this.historyStep(tabId, 1);
        else await this.api.tabs.reload(tabId);
      } catch (err) {
        if (err instanceof MethodError) throw err;
        const message = err instanceof Error ? err.message : String(err);
        throw new MethodError(ErrorCodes.InvalidParams, `navigation failed: ${message}`);
      }
      const historyStep = p.action === "back" || p.action === "forward";
      const outcome = await watcher.wait(
        tabId,
        timeoutMs,
        historyStep ? this.historyStartTimeoutMs : this.startTimeoutMs,
      );
      if (outcome === "closed") {
        throw new MethodError(ErrorCodes.TabNotFound, `tab ${tabId} closed during navigation`);
      }
      if (outcome === "not_started") {
        const what = historyStep ? `no page to go ${p.action} to` : "Chrome did not start the navigation";
        throw new MethodError(ErrorCodes.InvalidParams, what);
      }
      return { tab: toInfo(await this.api.tabs.get(tabId)), loaded: outcome === "loaded" };
    } finally {
      watcher.dispose();
    }
  }
}
