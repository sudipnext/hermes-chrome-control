// Methods the extension answers, with their params and results. The MCP server
// calls these over the socket; the extension implements them.

/** Title of the tab group the agent may act in. Tabs outside it are off limits. */
export const HERMES_GROUP_TITLE = "Hermes";

export const Methods = {
  Ping: "ping",
  TabsList: "tabs.list",
  TabCreate: "tabs.create",
  TabClose: "tabs.close",
  TabSelect: "tabs.select",
  Navigate: "tabs.navigate",
} as const;

export interface TabInfo {
  id: number;
  url: string;
  title: string;
  active: boolean;
}

export interface TabsListResult {
  tabs: TabInfo[];
}

export interface TabCreateParams {
  url?: string;
  /** Wait at most this long for the page to load (only when url is set). */
  timeoutMs?: number;
}

export interface TabIdParams {
  tabId: number;
}

export type NavigateAction = "back" | "forward" | "reload";

export interface NavigateParams {
  /** Defaults to the active tab of the Hermes group. */
  tabId?: number;
  url?: string;
  action?: NavigateAction;
  timeoutMs?: number;
}

export interface NavigateResult {
  tab: TabInfo;
  /** False if the page was still loading when timeoutMs ran out. */
  loaded: boolean;
}

export interface TabCreateResult extends NavigateResult {
  /** True if the "Hermes" group did not exist and was created for this tab. */
  groupCreated: boolean;
}

export interface TabCloseResult {
  closed: number;
}

export const DEFAULT_NAVIGATION_TIMEOUT_MS = 15_000;
export const MAX_NAVIGATION_TIMEOUT_MS = 120_000;
