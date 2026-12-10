// Message protocol shared by the extension, the native host and the MCP server.
//
// The same three shapes travel over both hops:
//   socket client (mcp-server) ⇄ native-host  — newline-delimited JSON
//   native-host ⇄ extension                    — Chrome native messaging frames

/** Name Chrome uses to find the native host manifest. */
export const NATIVE_HOST_NAME = "com.sudipnext.hermes_chrome_control";

/**
 * The extension's ID, fixed by the `key` in extension/manifest.json. Host
 * manifests allow only this ID. install.sh carries the same value.
 */
export const EXTENSION_ID = "dempbkmlkdjninmhjbdmbjpclfegjkaf";

/**
 * The Firefox add-on ID (browser_specific_settings.gecko.id in the Firefox
 * manifest). Firefox host manifests allow it in allowed_extensions.
 */
export const GECKO_ID = "hermes-chrome-control@sudipnext.github.io";

/** The browsers the extension runs in. Each has its own native host socket. */
export type BrowserName = "chrome" | "firefox";
export const BROWSERS: readonly BrowserName[] = ["chrome", "firefox"];

/** Display names, for messages. */
export const BROWSER_LABELS: Record<BrowserName, string> = { chrome: "Chrome", firefox: "Firefox" };

/**
 * How the extension delivers input: "trusted" (Chrome, CDP: the page sees
 * isTrusted events) or "synthetic" (Firefox without WebDriver BiDi: DOM
 * events dispatched from a content script).
 */
export type InputMode = "trusted" | "synthetic";

/**
 * The socket file name under $XDG_RUNTIME_DIR before there was one socket
 * per browser (0.1.3 and older). The Chrome host still answers on it, as an
 * alias of the Chrome socket, for one release.
 */
export const SOCKET_FILE_NAME = "hermes-chrome-control.sock";

/** Socket file name under $XDG_RUNTIME_DIR for one browser's native host. */
export function socketFileName(browser: BrowserName): string {
  return `hermes-chrome-control-${browser}.sock`;
}

export type RequestId = string | number;

export interface Request<P = unknown> {
  id: RequestId;
  method: string;
  params?: P;
}

export interface ProtocolError {
  /** Stable machine-readable code, e.g. "method_not_found". */
  code: string;
  message: string;
  data?: unknown;
}

export interface SuccessResponse<R = unknown> {
  id: RequestId;
  result: R;
}

export interface ErrorResponse {
  id: RequestId;
  error: ProtocolError;
}

export type Response<R = unknown> = SuccessResponse<R> | ErrorResponse;

export interface Event<D = unknown> {
  event: string;
  data?: D;
}

export type Message = Request | Response | Event;

/** Error codes used across the pipeline. */
export const ErrorCodes = {
  MethodNotFound: "method_not_found",
  InvalidRequest: "invalid_request",
  Internal: "internal_error",
  ExtensionDisconnected: "extension_disconnected",
  MessageTooLarge: "message_too_large",
  InvalidParams: "invalid_params",
  TabNotFound: "tab_not_found",
  /** The tab exists but is outside the "Hermes" tab group. */
  TabNotAllowed: "tab_not_allowed",
  /** The user dismissed Chrome's "started debugging this browser" banner. */
  DebuggerCanceled: "debugger_canceled",
  /** chrome.debugger could not attach (DevTools open, another debugger, chrome:// page). */
  DebuggerUnavailable: "debugger_unavailable",
  /** An element ref from read_page that no longer matches the page (navigation, element removed). */
  StaleRef: "stale_ref",
  /** The user pressed Stop (control bar or toolbar popup). */
  StoppedByUser: "stopped_by_user",
  /** The user paused Hermes and didn't resume before the request gave up waiting. */
  PausedByUser: "paused_by_user",
  /** The page's site is on the user's blocklist. */
  SiteBlocked: "site_blocked",
  /** The user pressed Deny on the site approval prompt. */
  SiteDenied: "site_denied",
  /** Nobody answered the site approval prompt in time. */
  ApprovalTimeout: "approval_timeout",
  /** type/form_input into a password, card or one-time-code field. */
  SensitiveField: "sensitive_field",
  /** A JavaScript alert/confirm/prompt is open in the tab. */
  DialogOpen: "dialog_open",
  /** The js tool's code threw or ran out of time. */
  ScriptError: "script_error",
  /** The page doesn't answer (a script loops, or a navigation never commits even after stopping it). */
  PageUnresponsive: "page_unresponsive",
  /** A screenshot of a tab that isn't showing (background tab, minimized or covered window). */
  TabHidden: "tab_hidden",
  /** The MCP server gave up waiting for a response. */
  Timeout: "timeout",
  /** The tool exists, but the Firefox extension can't do it yet. */
  NotYetSupportedInFirefox: "not_yet_supported_in_firefox",
  /** The request named a browser that isn't connected, or none is. */
  BrowserNotConnected: "browser_not_connected",
  /**
   * Synthetic input (Firefox without WebDriver BiDi) can't do this: file
   * choosers, apps that ignore untrusted events. Use Chrome or trusted mode.
   */
  UntrustedInputRejected: "untrusted_input_rejected",
  /** Host only: WebDriver BiDi isn't usable and nothing was sent; the extension falls back to synthetic input. */
  BidiUnavailable: "bidi_unavailable",
  /** Host only: a WebDriver BiDi action failed after it was sent; it may have run, so it isn't retried. */
  BidiFailed: "bidi_failed",
} as const;

// --- Trusted input in Firefox (WebDriver BiDi) -------------------------------------
//
// The Firefox extension asks its native host for these. The host talks to
// Firefox's WebDriver BiDi endpoint (Firefox started with
// --remote-debugging-port) and sends input.performActions, which pages see as
// isTrusted events. Every safety check runs in the extension first.

export const HostMethods = {
  /** Find a Firefox BiDi endpoint and open a session: BidiConnectResult. */
  BidiConnect: "bidi.connect",
  /** The browsing context whose top document carries the marker: BidiLocateParams -> BidiLocateResult. */
  BidiLocate: "bidi.locate",
  /** input.performActions + input.releaseActions in a context: BidiPerformParams -> {}. */
  BidiPerform: "bidi.perform",
} as const;

/** The attribute the extension briefly sets on a tab's <html> so the host can find its BiDi context. */
export const BIDI_MARKER_ATTRIBUTE = "data-hermes-bidi";

export interface BidiConnectResult {
  available: boolean;
  /** ws:// URL of the session endpoint in use. */
  endpoint?: string;
  browserVersion?: string;
  /** Why trusted input isn't available. */
  reason?: string;
}

export interface BidiLocateParams {
  marker: string;
}

export interface BidiLocateResult {
  context: string;
}

/** One WebDriver BiDi input source and its actions (input.performActions). */
export interface BidiSourceActions {
  type: "pointer" | "key" | "wheel" | "none";
  id: string;
  parameters?: { pointerType: "mouse" };
  actions: Array<Record<string, unknown>>;
}

export interface BidiPerformParams {
  context: string;
  actions: BidiSourceActions[];
}

/**
 * An error a method handler throws on purpose. Its code reaches the caller
 * as-is; any other exception becomes `internal_error`.
 */
export class MethodError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "MethodError";
  }
}

export interface PingResult {
  pong: true;
  version: string;
  /** The user turned on "Allow all sites" (no approval prompts). Absent from 0.1.1 and older. */
  allowAllSites?: boolean;
  /** The browser the extension runs in. Absent from 0.1.3 and older (Chrome only). */
  browser?: BrowserName;
  /** How input reaches the page. Absent from 0.1.3 and older ("trusted"). */
  inputMode?: InputMode;
  /** Firefox: why input is synthetic, or the WebDriver BiDi endpoint trusted input uses. */
  inputNote?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

export function isRequest(value: unknown): value is Request {
  return isObject(value) && isRequestId(value.id) && typeof value.method === "string";
}

export function isResponse(value: unknown): value is Response {
  return (
    isObject(value) &&
    isRequestId(value.id) &&
    !("method" in value) &&
    ("result" in value || isObject(value.error))
  );
}

export function isEvent(value: unknown): value is Event {
  return isObject(value) && typeof value.event === "string" && !("id" in value);
}

export function isErrorResponse(value: Response): value is ErrorResponse {
  return "error" in value;
}

export function errorResponse(
  id: RequestId,
  code: string,
  message: string,
  data?: unknown,
): ErrorResponse {
  const error: ProtocolError = { code, message };
  if (data !== undefined) error.data = data;
  return { id, error };
}
