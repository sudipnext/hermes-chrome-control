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
  Screenshot: "page.screenshot",
  Click: "input.click",
  MouseMove: "input.mouseMove",
  Drag: "input.drag",
  Scroll: "input.scroll",
  Type: "input.type",
  Key: "input.key",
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

// --- Screenshots and input (chrome.debugger / CDP) ---------------------------
//
// All x/y coordinates the agent passes are pixels of the last full-viewport
// screenshot of that tab (see coords.ts); the extension maps them to CSS pixels.

export type ImageFormat = "jpeg" | "png";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotParams {
  tabId?: number;
  /** Default "jpeg". */
  format?: ImageFormat;
  /** JPEG quality 1-100 (default 80). */
  quality?: number;
  /**
   * Crop to this rectangle (screenshot coordinates) and render it at up to the
   * device resolution: a zoomed view. Doesn't change the coordinate system
   * clicks use.
   */
  region?: Rect;
}

export interface ScreenshotResult {
  tabId: number;
  /** Base64 image bytes. */
  data: string;
  format: ImageFormat;
  /** Image size in pixels. */
  width: number;
  height: number;
  /** Image pixels per CSS pixel. */
  scale: number;
  /** CSS viewport size the full screenshot covers. */
  viewport: { width: number; height: number };
  devicePixelRatio: number;
  /** For region screenshots: the region in full-screenshot coordinates. */
  region?: Rect;
}

export type MouseButton = "left" | "right" | "middle";

export interface PointParams {
  tabId?: number;
  x: number;
  y: number;
}

export interface ClickParams extends PointParams {
  button?: MouseButton;
  /** 2 for a double click, 3 for a triple click. */
  clickCount?: number;
  /** Held during the click, e.g. "ctrl" or "shift+ctrl". */
  modifiers?: string;
}

export interface DragParams {
  tabId?: number;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  /** Intermediate mouse moves (default 10). */
  steps?: number;
}

export interface ScrollParams extends PointParams {
  deltaX?: number;
  deltaY?: number;
}

export interface TypeParams {
  tabId?: number;
  text: string;
}

export interface KeyParams {
  tabId?: number;
  /** One or more combos separated by spaces, e.g. "ctrl+a Delete" or "shift+Tab". */
  keys: string;
}

/** Result of pointer actions: where the event landed, in CSS pixels. */
export interface PointerResult {
  tabId: number;
  x: number;
  y: number;
}

export interface InputResult {
  tabId: number;
}

export const MAX_WAIT_MS = 10_000;

/** Message the extension sends to the tab's content side on each pointer action. */
export const POINTER_MESSAGE_TYPE = "hermes:pointer";

export type PointerAction = "move" | "click" | "drag" | "scroll";

export interface PointerMessage {
  type: typeof POINTER_MESSAGE_TYPE;
  /** CSS pixels in the viewport. */
  x: number;
  y: number;
  action: PointerAction;
}

export const DEFAULT_NAVIGATION_TIMEOUT_MS = 15_000;
export const MAX_NAVIGATION_TIMEOUT_MS = 120_000;
