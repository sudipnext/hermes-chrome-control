// Firefox: no chrome.debugger, so page work goes through
// scripting.executeScript and tabs.captureVisibleTab. Input tools and
// read_page come in a later version (synthetic DOM events, or trusted input
// over WebDriver BiDi); until then they answer not_yet_supported_in_firefox.
import {
  ErrorCodes,
  MAX_SCREENSHOT_SIDE,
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
import type { Driver, DriverContext } from "./driver.js";
import type { InputHandlers, ReaderHandlers, ScriptHandlers } from "./handlers.js";
import { imageDimensions } from "./image-size.js";
import type { TabResolver } from "./input.js";
import { getTextLimit, getTextResult, readPageText } from "./page-reader.js";
import { evaluateResult, parseEvaluateParams, scriptThrew } from "./scripting.js";

/** The slice of the browser.* API the DOM driver uses. */
export interface DomDriverApi {
  scripting: {
    executeScript(injection: {
      target: { tabId: number };
      func: (...args: never[]) => unknown;
      args?: unknown[];
      world?: "ISOLATED" | "MAIN";
    }): Promise<Array<{ result?: unknown; error?: unknown }>>;
  };
  tabs: {
    get(tabId: number): Promise<{ id?: number; windowId: number; active: boolean }>;
    update(tabId: number, props: { active: boolean }): Promise<unknown>;
    captureVisibleTab(windowId: number, options: Record<string, unknown>): Promise<string>;
  };
}

/** The tools that need input or the accessibility tree, and what the user sees them as. */
const NOT_YET: Array<[string, string]> = [
  [Methods.Click, "click"],
  [Methods.MouseMove, "mouse_move"],
  [Methods.Drag, "drag"],
  [Methods.Scroll, "scroll"],
  [Methods.Type, "type"],
  [Methods.Key, "key"],
  [Methods.ReadPage, "read_page"],
  [Methods.Find, "find"],
  [Methods.FormInput, "form_input"],
  [Methods.Dialog, "dialog"],
];

function notYet(tool: string): MethodError {
  return new MethodError(
    ErrorCodes.NotYetSupportedInFirefox,
    `${tool} is not supported in Firefox yet; use screenshot, get_text and js here, or run this step in Chrome ` +
      `(pass browser: "chrome" when Chrome is connected)`,
  );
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

export class DomDriver implements Driver {
  readonly browser = "firefox" as const;
  readonly inputMode = "synthetic" as const;
  readonly unsupported = new Map<string, MethodError>(NOT_YET.map(([method, tool]) => [method, notYet(tool)]));
  readonly input: InputHandlers;
  readonly reader: ReaderHandlers;
  readonly scripts: ScriptHandlers;

  /** Tabs Hermes did page work in (they keep the control bar). */
  private readonly controlled = new Set<number>();
  /** The frame agent coordinates refer to, per tab (from the last screenshot). */
  private readonly geometry = new Map<number, ScreenGeometry>();
  private blocked: MethodError | null = null;
  private readonly tabs: TabResolver;

  constructor(
    private readonly api: DomDriverApi,
    private readonly ctx: DriverContext,
    private readonly maxSide = MAX_SCREENSHOT_SIDE,
  ) {
    this.tabs = ctx.tabs;
    // Never reached: the core answers these methods from `unsupported` first.
    const unsupported = (tool: string) => async (): Promise<never> => {
      throw notYet(tool);
    };
    this.input = {
      screenshot: (p) => this.screenshot(p),
      click: unsupported("click"),
      mouseMove: unsupported("mouse_move"),
      drag: unsupported("drag"),
      scroll: unsupported("scroll"),
      type: unsupported("type"),
      key: unsupported("key"),
    };
    this.reader = {
      read: unsupported("read_page"),
      find: unsupported("find"),
      getText: (p) => this.getText(p),
      formInput: unsupported("form_input"),
    };
    this.scripts = {
      evaluate: (p) => this.evaluate(p),
      dialog: unsupported("dialog"),
    };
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
  }

  async afterAction(): Promise<void> {
    // No dialog events without the debugger.
  }

  async release(tabId: number): Promise<void> {
    if (!this.controlled.delete(tabId)) return;
    this.geometry.delete(tabId);
    this.ctx.overlay.remove(tabId);
  }

  forget(tabId: number): void {
    this.controlled.delete(tabId);
    this.geometry.delete(tabId);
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
}
