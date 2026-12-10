// Firefox: no chrome.debugger, so page work goes through
// scripting.executeScript and tabs.captureVisibleTab. read_page/find and
// input run in the page agent (dom-agent.ts, injected into the isolated
// world): a tree built from the DOM, rendered like Chrome's, and synthetic
// DOM events (isTrusted=false), labelled inputMode "synthetic".
//
// Trusted mode: when Firefox runs with --remote-debugging-port, click,
// mouse_move, drag, scroll, type and key go through the native host's
// WebDriver BiDi session instead (input.performActions: isTrusted events),
// labelled inputMode "trusted". Every check (site approval, blocklist,
// sensitive fields, file choosers) runs here first. When BiDi isn't there,
// or nothing was sent, the action runs synthetic; one that may have run is
// never repeated.
//
// Dialogs: an extension can't answer Firefox's alert/confirm/prompt, so on
// Hermes tabs they are replaced in the page's own world (MAIN). They don't
// block: the page gets "dismissed" at once (or "accepted" if the dialog tool
// set that beforehand), and the dialog is reported as dialog.opened.
import {
  ErrorCodes,
  Events,
  KeyParseError,
  MAX_SCREENSHOT_SIDE,
  BIDI_MARKER_ATTRIBUTE,
  Modifier,
  sensitiveFieldReason,
  type BidiSourceActions,
  type InputMode,
  type KeyDefinition,
  POINTER_MESSAGE_TYPE,
  parseKeySequence,
  parseModifiers,
  screenshotToCss,
  type ClickParams,
  type DialogInfo,
  type DialogParams,
  type DialogResult,
  type DragParams,
  type FindParams,
  type FindResult,
  type FormInputParams,
  type FormInputResult,
  type InputResult,
  type KeyParams,
  type MouseButton,
  type PointParams,
  type PointerAction,
  type PointerResult,
  type ReadPageFilter,
  type ReadPageParams,
  type ReadPageResult,
  type ScrollParams,
  type TypeParams,
  DEFAULT_READ_MAX_CHARS,
  MAX_READ_MAX_CHARS,
  MethodError,
  Methods,
  imageScale,
  imageSize,
  planScreenshot,
  regionScale,
  screenshotRectToCss,
  type EvaluateParams,
  type EvaluateResult,
  type GetTextParams,
  type GetTextResult,
  type ImageFormat,
  type ScreenGeometry,
  type ScreenshotParams,
  type ScreenshotResult,
} from "@hermes-chrome-control/shared";
import { clickActions, dragActions, keyActions, moveActions, scrollActions, typeActions } from "./bidi-actions.js";
import { buildSnapshot, findNodes, renderSnapshot, type Box, type FrameInput, type Snapshot } from "./ax-tree.js";
import type { DomAgent } from "./dom-agent.js";
import { DIALOG_EVENT, type AgentFailure, type DialogRecord, type DomFrame, type DomSnapshot, type PointOut } from "./dom-protocol.js";
import type { Driver, DriverContext } from "./driver.js";
import type { InputHandlers, ReaderHandlers, ScriptHandlers } from "./handlers.js";
import { imageDimensions } from "./image-size.js";
import { sensitiveFieldError, type TabResolver } from "./input.js";
import { getTextLimit, getTextResult, readPageText } from "./page-reader.js";
import { evaluateResult, parseEvaluateParams, scriptThrew } from "./scripting.js";
import { TrustedInput } from "./trusted-input.js";

/** The slice of the browser.* API the DOM driver uses. */
export interface DomDriverApi {
  scripting: {
    executeScript(
      injection:
        | { target: { tabId: number }; func: (...args: never[]) => unknown; args?: unknown[]; world?: "ISOLATED" | "MAIN" }
        | { target: { tabId: number }; files: string[] },
    ): Promise<Array<{ result?: unknown; error?: unknown }>>;
  };
  tabs: {
    onUpdated?: { addListener(listener: (tabId: number, change: { status?: string }) => void): void };
    get(tabId: number): Promise<{ id?: number; windowId: number; active: boolean }>;
    update(tabId: number, props: { active: boolean }): Promise<unknown>;
    captureVisibleTab(windowId: number, options: Record<string, unknown>): Promise<string>;
  };
}

/** After activating a background tab, give Firefox a moment to paint it. */
const ACTIVATE_SETTLE_MS = 150;

const invalid = (message: string) => new MethodError(ErrorCodes.InvalidParams, message);

function finite(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(`${name} must be a finite number`);
  return value;
}

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

/** Runs in the page: the visual viewport, in CSS px. */
function viewportMetrics(): { width: number; height: number; pageX: number; pageY: number; dpr: number } {
  const vv = window.visualViewport;
  return {
    width: vv ? vv.width : document.documentElement.clientWidth,
    height: vv ? vv.height : document.documentElement.clientHeight,
    pageX: vv ? vv.pageLeft : window.scrollX,
    pageY: vv ? vv.pageTop : window.scrollY,
    dpr: window.devicePixelRatio || 1,
  };
}

/**
 * Runs in the page's own world (MAIN): evaluate the agent's code like the
 * DevTools console does, as far as eval allows. An expression or statements
 * give their completion value; code using top-level await runs as the body
 * of an async function (as an expression first, so `await x` still returns
 * a value). Returns the value rendered as text, like Chrome's js tool.
 */
async function evaluateInPage(
  code: string,
  awaitPromise: boolean,
): Promise<{ ok: true; type: string; output: string } | { ok: false; error: string }> {
  const describe = (value: unknown): string => {
    if (value === undefined) return "undefined";
    if (typeof value === "number" && (Number.isNaN(value) || !Number.isFinite(value) || Object.is(value, -0))) {
      return Object.is(value, -0) ? "-0" : String(value);
    }
    if (typeof value === "bigint") return `${value}n`;
    if (typeof value === "symbol" || typeof value === "function") return String(value);
    if (value instanceof Error) return value.stack ? `${value.name}: ${value.message}\n${value.stack}` : `${value.name}: ${value.message}`;
    if (typeof Node !== "undefined" && value instanceof Node) {
      if (value instanceof Element) {
        const id = value.id ? `#${value.id}` : "";
        const cls = typeof value.className === "string" && value.className.trim() ? `.${value.className.trim().split(/\s+/).join(".")}` : "";
        return `${value.localName}${id}${cls}`;
      }
      return value.nodeName;
    }
    try {
      const json = JSON.stringify(value);
      if (json !== undefined) return json;
    } catch {
      // Cycles, BigInt inside: fall back to the description.
    }
    if (Array.isArray(value)) return `Array(${value.length})`;
    return Object.prototype.toString.call(value).slice(8, -1);
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (body: string) => () => Promise<unknown>;
  try {
    let value: unknown;
    try {
      value = (0, eval)(code);
    } catch (err) {
      if (!(err instanceof SyntaxError) || !/\bawait\b/.test(code)) throw err;
      let fn: () => Promise<unknown>;
      try {
        fn = new AsyncFunction(`return (${code}\n);`);
      } catch {
        fn = new AsyncFunction(code);
      }
      value = fn();
    }
    if (awaitPromise && value && typeof (value as { then?: unknown }).then === "function") value = await value;
    return { ok: true, type: typeof value, output: describe(value) };
  } catch (err) {
    return { ok: false, error: describe(err) };
  }
}


/** read_page / drag limits, as in Chrome. */
const DEFAULT_DRAG_STEPS = 10;
const MAX_DRAG_STEPS = 100;
const MAX_TEXT_LENGTH = 100_000;
const MAX_FIND_LIMIT = 100;
const BUTTONS: readonly MouseButton[] = ["left", "right", "middle"];

type AgentMethod = keyof DomAgent;
type AgentReply = { ok: true; value: unknown } | { ok: false; failure: AgentFailure } | { missing: true };

/** Runs in the isolated world: call the page agent, if this document has one. */
function callAgent(method: string, args: unknown[]): AgentReply {
  const agent = (globalThis as unknown as { __hermesDom?: Record<string, (...a: unknown[]) => unknown> }).__hermesDom;
  if (!agent) return { missing: true };
  try {
    return { ok: true, value: agent[method]!(...args) };
  } catch (err) {
    const e = err as { hermesError?: string; message?: string } | null;
    if (e && typeof e.hermesError === "string") return { ok: false, failure: { hermesError: e.hermesError, message: String(e.message) } as AgentFailure };
    return { ok: false, failure: { hermesError: "internal" as AgentFailure["hermesError"], message: err instanceof Error ? `${err.name}: ${err.message}` : String(err) } };
  }
}

/**
 * Runs in the page's own world (MAIN): replace alert/confirm/prompt with
 * versions that don't block. Each answers at once, "dismissed" unless the
 * dialog tool set an answer for the next dialog, and reports itself to the
 * agent (isolated world) with a DOM event. Top frame only.
 */
function patchDialogsInPage(eventName: string, armEvent: string): boolean {
  const w = window as unknown as Record<string, unknown>;
  const mark = "__hermesDialogs";
  if (w[mark]) return false;
  Object.defineProperty(w, mark, { value: true });
  let armed: { action: string; text?: string } | null = null;
  window.addEventListener(armEvent, (ev) => {
    try {
      const v = JSON.parse(String((ev as CustomEvent).detail));
      armed = v && (v.action === "accept" || v.action === "dismiss") ? v : null;
    } catch {
      armed = null;
    }
  });
  let n = 0;
  const report = (type: string, message: unknown, defaultPrompt?: unknown) => {
    const answer = armed;
    armed = null;
    const accepted = answer?.action === "accept";
    const record = {
      id: `${Date.now()}-${n++}`,
      type,
      message: message === undefined ? "" : String(message),
      ...(type === "prompt" ? { defaultPrompt: defaultPrompt === undefined || defaultPrompt === null ? "" : String(defaultPrompt) } : {}),
      url: location.href,
      answer: accepted ? "accepted" : "dismissed",
    };
    window.dispatchEvent(new CustomEvent(eventName, { detail: JSON.stringify(record) }));
    return { accepted, text: answer?.text };
  };
  const define = (name: string, fn: (...a: unknown[]) => unknown) =>
    Object.defineProperty(window, name, { value: fn, writable: true, configurable: true });
  define("alert", function alert(message?: unknown) {
    report("alert", message);
  });
  define("confirm", function confirm(message?: unknown) {
    return report("confirm", message).accepted;
  });
  define("prompt", function prompt(message?: unknown, defaultValue?: unknown) {
    const r = report("prompt", message, defaultValue);
    if (!r.accepted) return null;
    return r.text ?? (defaultValue === undefined || defaultValue === null ? "" : String(defaultValue));
  });
  return true;
}

/** Runs in MAIN: set the answer for the next dialog in this document. */
function armDialogInPage(armEvent: string, answer: string): void {
  window.dispatchEvent(new CustomEvent(armEvent, { detail: answer }));
}

const DIALOG_ARM_EVENT = "hermes-dialog-arm";

function toFrameInput(frame: DomFrame): FrameInput {
  return {
    nodes: frame.nodes,
    frames: new Map(frame.frames.map(([id, child]) => [id, typeof child === "string" ? child : toFrameInput(child)])),
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function readMaxChars(value: unknown): number {
  if (value === undefined) return DEFAULT_READ_MAX_CHARS;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 100 || value > MAX_READ_MAX_CHARS) {
    throw invalid(`max_chars must be an integer from 100 to ${MAX_READ_MAX_CHARS}`);
  }
  return value;
}

/** Runs in the isolated world: set or clear the marker the host finds this tab's BiDi context by. */
function markForBidi(attribute: string, marker: string | null): void {
  if (marker === null) document.documentElement?.removeAttribute(attribute);
  else document.documentElement?.setAttribute(attribute, marker);
}

/** Longer text is inserted synthetically: thousands of key presses would outlast the request timeout. */
export const MAX_TRUSTED_TYPE_LENGTH = 2_000;

const MODIFIER_KEYS: Array<[number, string]> = [
  [Modifier.Ctrl, "Control"],
  [Modifier.Shift, "Shift"],
  [Modifier.Alt, "Alt"],
  [Modifier.Meta, "Meta"],
];
const modifierDefs = (mask: number): KeyDefinition[] =>
  MODIFIER_KEYS.filter(([bit]) => mask & bit).map(([, key]) => ({ key, code: `${key}Left`, windowsVirtualKeyCode: 0 }));

function untrusted(message: string): MethodError {
  return new MethodError(ErrorCodes.UntrustedInputRejected, message);
}

export class DomDriver implements Driver {
  readonly browser = "firefox" as const;
  readonly unsupported = new Map<string, MethodError>();
  readonly input: InputHandlers;
  readonly reader: ReaderHandlers;
  readonly scripts: ScriptHandlers;

  /** Tabs Hermes did page work in (they keep the control bar). */
  private readonly controlled = new Set<number>();
  /** The frame agent coordinates refer to, per tab (from the last screenshot). */
  private readonly geometry = new Map<number, ScreenGeometry>();
  /** The last read_page per tab: refs, and the agent token they belong to. */
  private readonly snapshots = new Map<number, { snapshot: Snapshot; token: string; url: string }>();
  /** Dialogs the page already answered that nobody acknowledged yet. */
  private readonly dialogs = new Map<number, DialogInfo>();
  private blocked: MethodError | null = null;
  private readonly tabs: TabResolver;
  private readonly trusted: TrustedInput;

  constructor(
    private readonly api: DomDriverApi,
    private readonly ctx: DriverContext,
    private readonly maxSide = MAX_SCREENSHOT_SIDE,
  ) {
    this.tabs = ctx.tabs;
    this.trusted = new TrustedInput({
      hostRequest: (method, params, timeoutMs) => ctx.hostRequest(method, params, timeoutMs),
      mark: (tabId, marker) => this.run(tabId, markForBidi, [BIDI_MARKER_ATTRIBUTE, marker]),
      log: ctx.log,
    });
    this.input = {
      screenshot: (p) => this.screenshot(p),
      click: (p) => this.click(p),
      mouseMove: (p) => this.mouseMove(p),
      drag: (p) => this.drag(p),
      scroll: (p) => this.scroll(p),
      type: (p) => this.type(p),
      key: (p) => this.key(p),
    };
    this.reader = {
      read: (p) => this.read(p),
      find: (p) => this.find(p),
      getText: (p) => this.getText(p),
      formInput: (p) => this.formInput(p),
    };
    this.scripts = {
      evaluate: (p) => this.evaluate(p),
      dialog: (p) => this.dialog(p),
    };
    // A new document in a Hermes tab: patch its dialogs as early as we can.
    api.tabs.onUpdated?.addListener((tabId, change) => {
      if (!this.controlled.has(tabId)) return;
      if (change.status === "loading" || change.status === "complete") void this.patchDialogs(tabId).catch(() => {});
    });
  }

  get inputMode(): InputMode {
    return this.trusted.inputMode;
  }

  get inputNote(): string {
    return this.trusted.inputNote;
  }

  probeInput(waitMs: number): Promise<{ inputMode: InputMode; inputNote?: string }> {
    return this.trusted.status(waitMs);
  }

  /**
   * Run the actions over WebDriver BiDi: true if they ran (trusted), false if
   * nothing was sent and the caller should do the synthetic version.
   */
  private async viaBidi(tabId: number, build: () => BidiSourceActions[], pointerActions = true): Promise<boolean> {
    let actions: BidiSourceActions[];
    try {
      actions = build();
    } catch {
      return false; // e.g. a key WebDriver has no value for
    }
    // The control bar lets the agent's pointer through while the actions run, as in Chrome.
    const around = async <T>(run: () => Promise<T>): Promise<T> => {
      const restore = pointerActions ? ((await this.ctx.overlay.passthrough(tabId).catch(() => undefined)) ?? (() => {})) : () => {};
      try {
        return await run();
      } finally {
        restore();
      }
    };
    return this.trusted.perform(tabId, actions, around);
  }

  /** Fails like synthetic typing would when the focused field is a password, card or one-time-code field. */
  private async assertFocusNotSensitive(tabId: number): Promise<void> {
    const field = await this.agent<{ tag: string; type: string | null; autocomplete: string | null } | null>(tabId, "focusedField");
    const reason = field ? sensitiveFieldReason(field) : null;
    if (reason) throw sensitiveFieldError(reason);
  }

  isAttached(tabId: number): boolean {
    return this.controlled.has(tabId);
  }

  async beforePageWork(tabId: number): Promise<void> {
    if (this.blocked) throw this.blocked;
    if (!this.controlled.has(tabId)) {
      this.controlled.add(tabId);
      this.ctx.overlay.add(tabId);
    }
    await this.patchDialogs(tabId).catch(() => {});
    await this.collectDialogs(tabId);
  }

  async afterAction(tabId: number): Promise<void> {
    // Dialogs don't block in Firefox (see the header): report the ones the action opened.
    await this.collectDialogs(tabId);
  }

  async release(tabId: number): Promise<void> {
    if (!this.controlled.delete(tabId)) return;
    this.geometry.delete(tabId);
    this.snapshots.delete(tabId);
    this.ctx.overlay.remove(tabId);
  }

  forget(tabId: number): void {
    this.trusted.forget(tabId);
    this.controlled.delete(tabId);
    this.geometry.delete(tabId);
    this.snapshots.delete(tabId);
    if (this.dialogs.delete(tabId)) this.ctx.emit(Events.DialogClosed, { tabId });
  }

  async stop(stopped: MethodError): Promise<void> {
    this.blocked = stopped;
    for (const tabId of [...this.controlled]) await this.release(tabId);
  }

  stopReported(): void {
    this.blocked = null;
  }

  private async tabId(params: unknown): Promise<number> {
    const tab = await this.tabs.resolveTab((params as { tabId?: unknown } | undefined)?.tabId);
    return tab.id!;
  }

  private async run<T>(tabId: number, func: (...args: never[]) => unknown, args: unknown[] = [], world?: "MAIN"): Promise<T> {
    let results: Array<{ result?: unknown; error?: unknown }>;
    try {
      results = await this.api.scripting.executeScript({ target: { tabId }, func, args, ...(world ? { world } : {}) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new MethodError(ErrorCodes.Internal, `Firefox could not run a script in tab ${tabId}: ${message}`);
    }
    const first = results[0];
    if (!first) throw new MethodError(ErrorCodes.Internal, `no result from tab ${tabId}`);
    if (first.error !== undefined) throw new MethodError(ErrorCodes.Internal, `script failed in tab ${tabId}: ${String(first.error)}`);
    return first.result as T;
  }

  async getText(params: unknown): Promise<GetTextResult> {
    const p = (params ?? {}) as GetTextParams;
    const limit = getTextLimit(p);
    const tabId = await this.tabId(p);
    const value = await this.run<ReturnType<typeof readPageText>>(tabId, readPageText);
    if (!value) throw new MethodError(ErrorCodes.Internal, "could not read the page text: no result");
    return getTextResult(tabId, value, limit);
  }

  async evaluate(params: unknown): Promise<EvaluateResult> {
    const p = (params ?? {}) as EvaluateParams;
    const { code, timeoutMs, maxChars, awaitPromise } = parseEvaluateParams(p);
    const tabId = await this.tabId(p);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new MethodError(ErrorCodes.ScriptError, `the script did not finish within ${timeoutMs} ms`)),
        timeoutMs,
      );
    });
    let outcome: Awaited<ReturnType<typeof evaluateInPage>>;
    try {
      outcome = await Promise.race([
        this.run<Awaited<ReturnType<typeof evaluateInPage>>>(tabId, evaluateInPage, [code, awaitPromise], "MAIN"),
        timedOut,
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (!outcome) throw new MethodError(ErrorCodes.ScriptError, "the script gave no result");
    if (!outcome.ok) throw scriptThrew(outcome.error);
    return evaluateResult(tabId, outcome.type, outcome.output, maxChars);
  }

  /** Make the tab the active one in its window: captureVisibleTab only sees that. */
  private async activate(tabId: number): Promise<number> {
    const tab = await this.api.tabs.get(tabId);
    if (!tab.active) {
      await this.api.tabs.update(tabId, { active: true });
      await new Promise((r) => setTimeout(r, ACTIVATE_SETTLE_MS));
    }
    return tab.windowId;
  }

  private async capture(
    tabId: number,
    windowId: number,
    format: ImageFormat,
    quality: number,
    rect: { x: number; y: number; width: number; height: number },
    scale: number,
  ): Promise<{ data: string; width: number; height: number }> {
    // Firefox's ImageDetails take a rect in page CSS px and the output's
    // pixels per CSS px, like CDP's clip.
    const options: Record<string, unknown> = { format, rect, scale };
    if (format === "jpeg") options.quality = quality;
    const restore = (await this.ctx.overlay.hide(tabId).catch(() => undefined)) ?? (() => {});
    let url: string;
    try {
      url = await this.api.tabs.captureVisibleTab(windowId, options);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new MethodError(ErrorCodes.Internal, `Firefox could not capture tab ${tabId}: ${message}`);
    } finally {
      restore();
    }
    const data = url.slice(url.indexOf(",") + 1);
    const size = imageDimensions(data);
    if (!size) throw new MethodError(ErrorCodes.Internal, "Firefox returned an unreadable screenshot");
    return { data, ...size };
  }

  async screenshot(params: unknown): Promise<ScreenshotResult> {
    const p = (params ?? {}) as ScreenshotParams;
    const format: ImageFormat = p.format ?? "jpeg";
    if (format !== "jpeg" && format !== "png") throw invalid("format must be jpeg or png");
    const quality = p.quality === undefined ? 80 : Math.round(finite(p.quality, "quality"));
    if (quality < 1 || quality > 100) throw invalid("quality must be between 1 and 100");
    const tabId = await this.tabId(p);
    const windowId = await this.activate(tabId);
    const vp = await this.run<ReturnType<typeof viewportMetrics>>(tabId, viewportMetrics);
    const dpr = vp.dpr;
    const plan = planScreenshot(vp.width, vp.height, dpr, this.maxSide);
    const { width: _w, height: _h, ...measured } = plan;

    if (p.region === undefined) {
      const shot = await this.capture(
        tabId,
        windowId,
        format,
        quality,
        { x: vp.pageX, y: vp.pageY, width: measured.cssWidth, height: measured.cssHeight },
        dpr * measured.downscale,
      );
      const geometry: ScreenGeometry = { ...measured, downscale: shot.width / (measured.cssWidth * dpr) };
      this.geometry.set(tabId, geometry);
      return {
        tabId,
        data: shot.data,
        format,
        width: shot.width,
        height: shot.height,
        scale: round4(imageScale(geometry)),
        viewport: { width: measured.cssWidth, height: measured.cssHeight },
        devicePixelRatio: dpr,
      };
    }

    const region = p.region;
    for (const k of ["x", "y", "width", "height"] as const) finite(region[k], `region.${k}`);
    if (region.width <= 0 || region.height <= 0) throw invalid("region width and height must be positive");
    const base = this.geometry.get(tabId) ?? measured;
    if (!this.geometry.has(tabId)) this.geometry.set(tabId, measured);
    const css = screenshotRectToCss(region, base);
    if (css.width <= 0 || css.height <= 0) {
      const { width, height } = imageSize(base);
      throw invalid(`region lies outside the screenshot (${width}x${height})`);
    }
    const scale = regionScale(css.width, css.height, dpr, this.maxSide);
    const shot = await this.capture(
      tabId,
      windowId,
      format,
      quality,
      { x: vp.pageX + css.x, y: vp.pageY + css.y, width: css.width, height: css.height },
      scale,
    );
    return {
      tabId,
      data: shot.data,
      format,
      width: shot.width,
      height: shot.height,
      scale: round4(shot.width / css.width),
      viewport: { width: base.cssWidth, height: base.cssHeight },
      devicePixelRatio: dpr,
      region,
    };
  }

  // --- The page agent -------------------------------------------------------------

  /** Call the agent in the tab's top document, injecting it first if the document has none. */
  private async agent<T>(tabId: number, method: AgentMethod, ...args: unknown[]): Promise<T> {
    let reply = await this.run<AgentReply>(tabId, callAgent, [method, args]);
    if (reply && "missing" in reply) {
      try {
        await this.api.scripting.executeScript({ target: { tabId }, files: ["dom-agent.js"] });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new MethodError(ErrorCodes.Internal, `Firefox could not load the page agent in tab ${tabId}: ${message}`);
      }
      reply = await this.run<AgentReply>(tabId, callAgent, [method, args]);
    }
    if (!reply || "missing" in reply) throw new MethodError(ErrorCodes.Internal, `the page agent did not load in tab ${tabId}`);
    if (reply.ok) return reply.value as T;
    const { hermesError, message } = reply.failure;
    switch (hermesError) {
      case "invalid":
        throw invalid(message);
      case "stale":
        throw new MethodError(ErrorCodes.StaleRef, `${message}; call read_page again for fresh refs`);
      case "sensitive":
        throw sensitiveFieldError(message);
      case "untrusted":
        throw untrusted(message);
      default:
        throw new MethodError(ErrorCodes.Internal, `the page agent failed in tab ${tabId}: ${message}`);
    }
  }

  private async patchDialogs(tabId: number): Promise<void> {
    await this.run(tabId, patchDialogsInPage, [DIALOG_EVENT, DIALOG_ARM_EVENT], "MAIN");
  }

  /** Report dialogs the page answered since the last look (without loading the agent for it). */
  private async collectDialogs(tabId: number): Promise<void> {
    let reply: AgentReply | undefined;
    try {
      reply = await this.run<AgentReply>(tabId, callAgent, ["takeDialogs", []]);
    } catch {
      return; // e.g. about: pages; nothing to report.
    }
    if (!reply || !("ok" in reply) || !reply.ok) return;
    for (const d of reply.value as DialogRecord[]) {
      const info: DialogInfo = {
        tabId,
        type: d.type,
        message: d.message,
        url: d.url,
        ...(d.defaultPrompt !== undefined ? { defaultPrompt: d.defaultPrompt } : {}),
        answered: d.answer,
      };
      this.dialogs.set(tabId, info);
      this.ctx.emit(Events.DialogOpened, info);
    }
  }

  // --- read_page / find / form_input ----------------------------------------------

  async read(params: unknown): Promise<ReadPageResult> {
    const p = (params ?? {}) as ReadPageParams;
    const filter: ReadPageFilter = p.filter ?? "all";
    if (filter !== "all" && filter !== "interactive") throw invalid('filter must be "interactive" or "all"');
    const limit = readMaxChars(p.maxChars);
    const tabId = await this.tabId(p);
    const snap = await this.agent<DomSnapshot>(tabId, "snapshot");
    const snapshot = buildSnapshot(toFrameInput(snap.frame), { boxes: new Map(snap.boxes), viewport: snap.viewport });
    this.snapshots.set(tabId, { snapshot, token: snap.token, url: snap.url });
    const rendered = renderSnapshot(snapshot, { filter, maxChars: limit });
    return {
      tabId,
      url: snap.url,
      title: snap.title,
      tree: rendered.text,
      refCount: snapshot.refs.size,
      truncated: rendered.truncated,
      framesNotExpanded: snapshot.framesNotExpanded,
    };
  }

  /** The tab's snapshot, failing if there is none or the page navigated since. */
  private async current(tabId: number): Promise<{ snapshot: Snapshot; token: string; url: string }> {
    const known = this.snapshots.get(tabId);
    if (!known) throw invalid(`no read_page snapshot for tab ${tabId}; call read_page first to get element refs`);
    let token: string | null = null;
    try {
      const reply = await this.run<AgentReply>(tabId, callAgent, ["token", []]);
      if (reply && "ok" in reply && reply.ok) token = reply.value as string;
    } catch {
      token = null;
    }
    if (token !== known.token) {
      throw new MethodError(
        ErrorCodes.StaleRef,
        `the refs for tab ${tabId} are stale: the page navigated since the last read_page. Call read_page again for fresh refs.`,
      );
    }
    return known;
  }

  private async target(tabId: number, ref: unknown): Promise<{ id: number; token: string; label: string }> {
    if (typeof ref !== "string" || !/^e\d+$/.test(ref)) throw invalid('ref must look like "e12" (from read_page or find)');
    const { snapshot, token } = await this.current(tabId);
    const target = snapshot.refs.get(ref);
    if (!target) {
      const range = snapshot.refs.size ? `e1-e${snapshot.refs.size}` : "none";
      throw invalid(`unknown ref ${ref}; the latest read_page of tab ${tabId} has refs ${range}`);
    }
    return { id: target.backendNodeId, token, label: `${ref} (${target.role}${target.name ? ` "${target.name}"` : ""})` };
  }

  /** Viewport point (CSS px) at the centre of a ref's element, scrolled into view unless scroll is false. */
  async refPoint(tabId: number, ref: unknown, options: { scroll?: boolean } = {}): Promise<{ x: number; y: number }> {
    const t = await this.target(tabId, ref);
    let at: { box: Box; viewport: { width: number; height: number } };
    try {
      at = await this.agent(tabId, "refBox", t.id, t.token, options.scroll !== false);
    } catch (err) {
      if (err instanceof MethodError && err.code === ErrorCodes.StaleRef) {
        throw new MethodError(ErrorCodes.StaleRef, `element ${t.label}: ${err.message}`);
      }
      throw err;
    }
    const { box, viewport } = at;
    const left = Math.max(box.x, 0);
    const top = Math.max(box.y, 0);
    const right = Math.min(box.x + box.width, viewport.width);
    const bottom = Math.min(box.y + box.height, viewport.height);
    if (right <= left || bottom <= top) {
      throw invalid(
        `element ${ref as string} is not inside the viewport` +
          (box.width <= 0 || box.height <= 0 ? " (it has no size)" : "") +
          "; scroll to it or call read_page again",
      );
    }
    return { x: round2((left + right) / 2), y: round2((top + bottom) / 2) };
  }

  async find(params: unknown): Promise<FindResult> {
    const p = (params ?? {}) as FindParams;
    if (p.query !== undefined && typeof p.query !== "string") throw invalid("query must be a string");
    if (p.role !== undefined && typeof p.role !== "string") throw invalid("role must be a string");
    if (!p.query?.trim() && !p.role?.trim()) throw invalid("pass a query, a role, or both");
    const limit = p.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FIND_LIMIT) {
      throw invalid(`limit must be an integer from 1 to ${MAX_FIND_LIMIT}`);
    }
    const tabId = await this.tabId(p);
    const { snapshot } = await this.current(tabId);
    return { tabId, ...findNodes(snapshot, { query: p.query, role: p.role, limit }) };
  }

  async formInput(params: unknown): Promise<FormInputResult> {
    const p = (params ?? {}) as FormInputParams;
    const value = p.value as unknown;
    const okValue =
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      (Array.isArray(value) && value.every((v) => typeof v === "string"));
    if (!okValue) throw invalid("value must be a string, number, boolean or array of strings");
    const tabId = await this.tabId(p);
    const t = await this.target(tabId, p.ref);
    let out: { value?: string | string[]; checked?: boolean };
    try {
      out = await this.agent(tabId, "formInput", t.id, t.token, value);
    } catch (err) {
      if (err instanceof MethodError && err.code === ErrorCodes.InvalidParams) throw invalid(`form_input on ${p.ref}: ${err.message}`);
      throw err;
    }
    return { tabId, ref: p.ref, ...out, inputMode: "synthetic" };
  }

  // --- Input -----------------------------------------------------------------------

  /** The geometry agent x/y refer to: the last screenshot's, or the current viewport's. */
  private async currentGeometry(tabId: number): Promise<ScreenGeometry> {
    const known = this.geometry.get(tabId);
    if (known) return known;
    const vp = await this.run<ReturnType<typeof viewportMetrics>>(tabId, viewportMetrics);
    const { width: _w, height: _h, ...measured } = planScreenshot(vp.width, vp.height, vp.dpr, this.maxSide);
    this.geometry.set(tabId, measured);
    return measured;
  }

  private async point(
    tabId: number,
    x: unknown,
    y: unknown,
    ref: unknown,
    what = "point",
    scroll = true,
  ): Promise<{ x: number; y: number; ref?: string }> {
    const label = what === "point" ? "" : `${what} `;
    if (ref !== undefined) {
      if (x !== undefined || y !== undefined) throw invalid(`pass either ${label}x/y or a ${label}ref, not both`);
      return { ...(await this.refPoint(tabId, ref, { scroll })), ref: ref as string };
    }
    if (x === undefined || y === undefined) {
      throw invalid(`pass ${label}x and ${label}y (screenshot pixels) or a ${label}ref from read_page`);
    }
    const sx = finite(x, `${what} x`);
    const sy = finite(y, `${what} y`);
    const g = await this.currentGeometry(tabId);
    const { width, height } = imageSize(g);
    if (sx < 0 || sy < 0 || sx > width || sy > height) {
      throw invalid(`${what} (${sx}, ${sy}) is outside the screenshot (${width}x${height})`);
    }
    return screenshotToCss(sx, sy, g);
  }

  private pointer(tabId: number, x: number, y: number, action: PointerAction): void {
    try {
      this.ctx.overlay.pointer(tabId, { type: POINTER_MESSAGE_TYPE, x, y, action });
    } catch {
      // The overlay is cosmetic.
    }
  }

  private async press(
    tabId: number,
    x: number,
    y: number,
    button: MouseButton,
    clickCount: number,
    modifierMask: number,
  ): Promise<PointOut & { inputMode: InputMode }> {
    this.pointer(tabId, x, y, "click");
    // Hermes can't drive a file chooser in either mode: refuse before clicking.
    if (button === "left" && (await this.agent<boolean>(tabId, "fileChooserAt", x, y))) {
      throw untrusted(
        "this opens a file chooser, which Hermes can't drive in Firefox: ask the user to pick the file, " +
          'or run this step in Chrome (browser: "chrome")',
      );
    }
    if (await this.viaBidi(tabId, () => clickActions(x, y, button, clickCount, modifierDefs(modifierMask)))) {
      return { x, y, inputMode: "trusted" };
    }
    const out = await this.agent<PointOut>(tabId, "click", { x, y, button, clickCount, modifierMask });
    return { ...out, inputMode: "synthetic" };
  }

  async click(params: unknown): Promise<PointerResult> {
    const p = (params ?? {}) as ClickParams;
    const button: MouseButton = p.button ?? "left";
    if (!BUTTONS.includes(button)) throw invalid("button must be left, right or middle");
    const clickCount = p.clickCount ?? 1;
    if (!Number.isInteger(clickCount) || clickCount < 1 || clickCount > 3) throw invalid("clickCount must be 1, 2 or 3");
    let modifiers: number;
    try {
      modifiers = parseModifiers(p.modifiers);
    } catch (err) {
      throw invalid((err as Error).message);
    }
    const tabId = await this.tabId(p);
    const at = await this.point(tabId, p.x, p.y, p.ref);
    const out = await this.press(tabId, at.x, at.y, button, clickCount, modifiers);
    return { tabId, ...at, inputMode: out.inputMode, ...(out?.note ? { note: out.note } : {}) };
  }

  async mouseMove(params: unknown): Promise<PointerResult> {
    const p = (params ?? {}) as PointParams;
    const tabId = await this.tabId(p);
    const at = await this.point(tabId, p.x, p.y, p.ref);
    this.pointer(tabId, at.x, at.y, "move");
    if (await this.viaBidi(tabId, () => moveActions(at.x, at.y))) return { tabId, ...at, inputMode: "trusted" };
    await this.agent(tabId, "mouseMove", at.x, at.y);
    return { tabId, ...at, inputMode: "synthetic" };
  }

  async drag(params: unknown): Promise<PointerResult> {
    const p = (params ?? {}) as DragParams;
    const steps = p.steps ?? DEFAULT_DRAG_STEPS;
    if (!Number.isInteger(steps) || steps < 1 || steps > MAX_DRAG_STEPS) {
      throw invalid(`steps must be an integer from 1 to ${MAX_DRAG_STEPS}`);
    }
    const tabId = await this.tabId(p);
    let from = await this.point(tabId, p.fromX, p.fromY, p.fromRef, "from");
    const to = await this.point(tabId, p.toX, p.toY, p.toRef, "to");
    if (p.fromRef !== undefined && p.toRef !== undefined) {
      from = await this.point(tabId, undefined, undefined, p.fromRef, "from", false);
    }
    this.pointer(tabId, from.x, from.y, "drag");
    let inputMode: InputMode = "trusted";
    if (!(await this.viaBidi(tabId, () => dragActions(from, to, steps)))) {
      inputMode = "synthetic";
      await this.agent(tabId, "drag", { x: from.x, y: from.y }, { x: to.x, y: to.y }, steps);
    }
    this.pointer(tabId, to.x, to.y, "drag");
    return { tabId, ...to, inputMode };
  }

  async scroll(params: unknown): Promise<PointerResult> {
    const p = (params ?? {}) as ScrollParams;
    const deltaX = p.deltaX === undefined ? 0 : finite(p.deltaX, "deltaX");
    const deltaY = p.deltaY === undefined ? 0 : finite(p.deltaY, "deltaY");
    if (deltaX === 0 && deltaY === 0) throw invalid("pass a non-zero deltaX or deltaY");
    const tabId = await this.tabId(p);
    const at = await this.point(tabId, p.x, p.y, p.ref);
    this.pointer(tabId, at.x, at.y, "scroll");
    if (await this.viaBidi(tabId, () => scrollActions(at.x, at.y, deltaX, deltaY))) return { tabId, ...at, inputMode: "trusted" };
    await this.agent(tabId, "scroll", at.x, at.y, deltaX, deltaY);
    return { tabId, ...at, inputMode: "synthetic" };
  }

  async type(params: unknown): Promise<InputResult> {
    const p = (params ?? {}) as TypeParams;
    if (typeof p.text !== "string" || p.text === "") throw invalid("text must be a non-empty string");
    if (p.text.length > MAX_TEXT_LENGTH) throw invalid(`text is longer than ${MAX_TEXT_LENGTH} characters`);
    const tabId = await this.tabId(p);
    if (p.ref !== undefined) {
      // Focus the element the way a user would: click it.
      const at = await this.point(tabId, undefined, undefined, p.ref);
      await this.press(tabId, at.x, at.y, "left", 1, 0);
    }
    if (p.text.length <= MAX_TRUSTED_TYPE_LENGTH) {
      await this.assertFocusNotSensitive(tabId);
      if (await this.viaBidi(tabId, () => typeActions(p.text), false)) return { tabId, inputMode: "trusted" };
    }
    await this.agent(tabId, "typeText", p.text);
    return { tabId, inputMode: "synthetic" };
  }

  async key(params: unknown): Promise<InputResult> {
    const p = (params ?? {}) as KeyParams;
    if (typeof p.keys !== "string") throw invalid('keys must be a string like "Enter" or "ctrl+a"');
    let combos;
    try {
      combos = parseKeySequence(p.keys);
    } catch (err) {
      if (err instanceof KeyParseError) throw invalid(err.message);
      throw err;
    }
    const tabId = await this.tabId(p);
    // A key that types a character (no ctrl/alt/meta) is typing: same field guard.
    const types = combos.some((c) => c.key?.text !== undefined && c.key.text !== "\r" && !(c.modifierMask & (Modifier.Ctrl | Modifier.Alt | Modifier.Meta)));
    if (types) await this.assertFocusNotSensitive(tabId);
    if (await this.viaBidi(tabId, () => keyActions(combos), false)) return { tabId, inputMode: "trusted" };
    await this.agent(tabId, "pressKeys", combos);
    return { tabId, inputMode: "synthetic" };
  }

  // --- Dialogs ---------------------------------------------------------------------

  async dialog(params: unknown): Promise<DialogResult> {
    const p = (params ?? {}) as DialogParams;
    if (p.action !== "accept" && p.action !== "dismiss") throw invalid('action must be "accept" or "dismiss"');
    if (p.text !== undefined && typeof p.text !== "string") throw invalid("text must be a string");
    const tabId = await this.tabId(p);
    await this.collectDialogs(tabId);
    const open = this.dialogs.get(tabId);
    const answered = p.action === "accept" ? "accepted" : "dismissed";
    if (open && open.answered === answered) {
      this.dialogs.delete(tabId);
      this.ctx.emit(Events.DialogClosed, { tabId });
      return { tabId, action: p.action, handled: open, note: `Firefox doesn't block on dialogs: the page already got "${answered}".` };
    }
    // Set the answer for the next dialog in this tab.
    await this.run(tabId, armDialogInPage, [DIALOG_ARM_EVENT, JSON.stringify({ action: p.action, text: p.text })], "MAIN");
    if (open) {
      this.dialogs.delete(tabId);
      this.ctx.emit(Events.DialogClosed, { tabId });
      return {
        tabId,
        action: p.action,
        handled: open,
        armed: true,
        note:
          `Firefox doesn't block on dialogs: this ${open.type} was already ${open.answered} when it opened. ` +
          `The next dialog in this tab will be ${answered}: repeat the step that opened it.`,
      };
    }
    return {
      tabId,
      action: p.action,
      armed: true,
      note: `No dialog is open. The next alert/confirm/prompt in this tab will be ${answered} (Firefox can't pause the page on a dialog).`,
    };
  }
}
