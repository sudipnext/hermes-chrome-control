// Screenshots and input over CDP. Every method resolves its tab through the
// TabController (Hermes group only), then talks to it via DebuggerSessions.
import {
  ErrorCodes,
  KeyParseError,
  MAX_SCREENSHOT_SIDE,
  MethodError,
  POINTER_MESSAGE_TYPE,
  comboToKeyEvents,
  imageScale,
  imageSize,
  parseKeySequence,
  parseModifiers,
  planScreenshot,
  regionScale,
  screenshotRectToCss,
  screenshotToCss,
  sensitiveFieldReason,
  type FieldDescriptor,
  type ClickParams,
  type DragParams,
  type ImageFormat,
  type InputResult,
  type KeyParams,
  type MouseButton,
  type PointParams,
  type PointerAction,
  type PointerMessage,
  type PointerResult,
  type Rect,
  type ScreenGeometry,
  type ScreenshotParams,
  type ScreenshotResult,
  type ScrollParams,
  type TypeParams,
} from "@hermes-chrome-control/shared";
import type { DebuggerSessions } from "./debugger.js";
import { imageDimensions } from "./image-size.js";
import { processImage, type ImageProcessor } from "./screenshot-image.js";

export interface TabResolver {
  resolveTab(tabId: unknown): Promise<{ id?: number }>;
}

/** Resolves element refs from read_page to viewport points (CSS px). */
export interface RefResolver {
  refPoint(tabId: number, ref: unknown, options?: { scroll?: boolean }): Promise<{ x: number; y: number }>;
}

export interface InputControllerOptions {
  /** Element refs; without it, only x/y coordinates are accepted. */
  refs?: RefResolver;
  /** Delivers pointer events to the tab's content side (the overlay). */
  notifyPointer?: (tabId: number, message: PointerMessage) => void;
  /**
   * Hides the tab's overlay so it stays out of screenshots; resolves once it
   * is hidden, to a function that shows it again.
   */
  hideOverlay?: (tabId: number) => Promise<() => void>;
  /**
   * Lets the agent's mouse events through the overlay's control bar, so a
   * click meant for the page under the bar reaches the page; resolves once
   * in effect, to a function that ends it.
   */
  passOverlay?: (tabId: number) => Promise<() => void>;
  /** Long-side limit for screenshots (default 1568). */
  maxScreenshotSide?: number;
  /** How long Page.captureScreenshot may take before the tab counts as hidden (default 8 s). */
  captureTimeoutMs?: number;
  /** Crops, scales and encodes the captured PNG (default: OffscreenCanvas). */
  processImage?: ImageProcessor;
}

interface LayoutMetrics {
  cssVisualViewport: { clientWidth: number; clientHeight: number };
}

/** What measure() reads from the page. */
const VIEW_EXPRESSION = "({ dpr: window.devicePixelRatio, visibility: document.visibilityState })";

const BUTTON_BITS: Record<MouseButton, number> = { left: 1, right: 2, middle: 4 };
const DEFAULT_DRAG_STEPS = 10;
const MAX_DRAG_STEPS = 100;
const MAX_TEXT_LENGTH = 100_000;
/**
 * Attaching shows Chrome's "started debugging this browser" banner, which
 * resizes the viewport a moment later. Screenshots taken this soon after
 * attaching wait for the viewport size to settle first.
 */
const SETTLE_AFTER_ATTACH_MS = 500;
/**
 * Chrome only finishes a capture once the tab produces a frame, which a tab
 * in a covered or minimized window may never do.
 */
const CAPTURE_TIMEOUT_MS = 8_000;

/**
 * Runs in the page: the focused element, looking through shadow roots and
 * same-origin frames, as a FieldDescriptor (null when nothing is focused).
 */
const FOCUSED_FIELD_EXPRESSION = `(() => {
  let el = document.activeElement;
  for (;;) {
    if (el && el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue; }
    if (el && (el.tagName === "IFRAME" || el.tagName === "FRAME")) {
      let inner = null;
      try { inner = el.contentDocument && el.contentDocument.activeElement; } catch (e) {}
      if (inner) { el = inner; continue; }
    }
    break;
  }
  if (!el || el === document.body) return null;
  return { tag: el.tagName.toLowerCase(), type: el.getAttribute("type"), autocomplete: el.getAttribute("autocomplete") };
})()`;

/** The error for typing into a password, card or one-time-code field. */
export function sensitiveFieldError(reason: string): MethodError {
  return new MethodError(
    ErrorCodes.SensitiveField,
    `refusing to type into ${reason}: ask the user to fill this field themselves`,
  );
}

/** The error for screenshotting a tab Chrome isn't drawing. */
export function tabHiddenError(tabId: number): MethodError {
  return new MethodError(
    ErrorCodes.TabHidden,
    `tab ${tabId} isn't visible (a background tab, or its window is minimized or covered), so Chrome can't ` +
      `screenshot it; ask the user to bring the tab to the front, or use read_page / get_text, which work in the background`,
  );
}

function invalid(message: string): MethodError {
  return new MethodError(ErrorCodes.InvalidParams, message);
}

function finite(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(`${name} must be a number`);
  return value;
}

export class InputController {
  /** Geometry of the last full screenshot per tab: the frame agent coordinates refer to. */
  private readonly geometry = new Map<number, ScreenGeometry>();
  private readonly maxSide: number;

  constructor(
    private readonly tabs: TabResolver,
    private readonly sessions: DebuggerSessions,
    private readonly options: InputControllerOptions = {},
  ) {
    this.maxSide = options.maxScreenshotSide ?? MAX_SCREENSHOT_SIDE;
  }

  /** Drop per-tab state (tab closed, debugger detached). */
  forget(tabId: number): void {
    this.geometry.delete(tabId);
  }

  private async tabId(params: unknown): Promise<number> {
    const tab = await this.tabs.resolveTab((params as { tabId?: unknown } | undefined)?.tabId);
    return tab.id!;
  }

  /** Current viewport, DPR, the screenshot plan for it, and whether the tab is showing. */
  private async measure(tabId: number): Promise<{ geometry: ScreenGeometry; visible: boolean }> {
    const metrics = await this.sessions.send<LayoutMetrics>(tabId, "Page.getLayoutMetrics");
    const vv = metrics.cssVisualViewport;
    const evaluated = await this.sessions.send<{ result?: { value?: { dpr?: unknown; visibility?: unknown } } }>(
      tabId,
      "Runtime.evaluate",
      { expression: VIEW_EXPRESSION, returnByValue: true },
    );
    const value = evaluated.result?.value;
    const dpr = typeof value?.dpr === "number" ? value.dpr : 1;
    const plan = planScreenshot(vv.clientWidth, vv.clientHeight, dpr, this.maxSide);
    const { width: _w, height: _h, ...geometry } = plan;
    return { geometry, visible: value?.visibility !== "hidden" };
  }

  /** measure(), but first let a just-attached session's viewport settle. */
  private async settledMeasure(tabId: number): ReturnType<InputController["measure"]> {
    await this.sessions.ensureAttached(tabId);
    const wait = SETTLE_AFTER_ATTACH_MS - this.sessions.attachedFor(tabId);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    return this.measure(tabId);
  }

  /** The geometry agent coordinates for this tab refer to. */
  private async currentGeometry(tabId: number): Promise<ScreenGeometry> {
    const known = this.geometry.get(tabId);
    if (known) return known;
    const { geometry } = await this.measure(tabId);
    this.geometry.set(tabId, geometry);
    return geometry;
  }

  /**
   * The viewport as a PNG at device pixels. No clip, no captureBeyondViewport:
   * either makes Chrome emulate a device and resize the tab's view until the
   * capture completes, which the user sees (and which sticks if the tab never
   * draws a frame).
   */
  private async captureViewport(tabId: number): Promise<string> {
    const shot = this.sessions.send<{ data: string }>(tabId, "Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
    });
    shot.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(tabHiddenError(tabId)), this.options.captureTimeoutMs ?? CAPTURE_TIMEOUT_MS);
    });
    try {
      return (await Promise.race([shot, timeout])).data;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Capture the viewport, crop it to `css` (CSS px from the viewport's
   * top-left) and scale that to `scale` image px per CSS px.
   */
  private async capture(
    tabId: number,
    format: ImageFormat,
    quality: number,
    dpr: number,
    css: Rect,
    scale: number,
  ): Promise<{ data: string; width: number; height: number }> {
    const restore = (await this.options.hideOverlay?.(tabId).catch(() => undefined)) ?? (() => {});
    let png: string;
    try {
      png = await this.captureViewport(tabId);
    } finally {
      restore();
    }
    const size = imageDimensions(png);
    if (!size) throw new MethodError(ErrorCodes.Internal, "Chrome returned an unreadable screenshot");
    // The capture includes the scrollbars; the CSS viewport doesn't.
    const x0 = clamp(Math.round(css.x * dpr), 0, size.width);
    const y0 = clamp(Math.round(css.y * dpr), 0, size.height);
    const x1 = clamp(Math.round((css.x + css.width) * dpr), 0, size.width);
    const y1 = clamp(Math.round((css.y + css.height) * dpr), 0, size.height);
    const crop = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    if (crop.width <= 0 || crop.height <= 0) {
      throw new MethodError(ErrorCodes.Internal, `Chrome's ${size.width}x${size.height} screenshot doesn't cover the viewport`);
    }
    const width = Math.max(1, Math.round(css.width * scale));
    const height = Math.max(1, Math.round(css.height * scale));
    const whole = crop.width === size.width && crop.height === size.height;
    if (format === "png" && whole && width === size.width && height === size.height) {
      return { data: png, width, height };
    }
    const data = await (this.options.processImage ?? processImage)({ png, crop, width, height, format, quality });
    return { data, width, height };
  }

  async screenshot(params: unknown): Promise<ScreenshotResult> {
    const p = (params ?? {}) as ScreenshotParams;
    const format: ImageFormat = p.format ?? "jpeg";
    if (format !== "jpeg" && format !== "png") throw invalid(`format must be jpeg or png`);
    const quality = p.quality === undefined ? 80 : Math.round(finite(p.quality, "quality"));
    if (quality < 1 || quality > 100) throw invalid("quality must be between 1 and 100");
    const tabId = await this.tabId(p);
    const { geometry: measured, visible } = await this.settledMeasure(tabId);
    // Never activate or focus anything for a screenshot: the user is watching.
    if (!visible) throw tabHiddenError(tabId);
    const dpr = measured.devicePixelRatio;

    if (p.region === undefined) {
      const cssWidth = measured.cssWidth;
      const cssHeight = measured.cssHeight;
      const shot = await this.capture(
        tabId,
        format,
        quality,
        dpr,
        { x: 0, y: 0, width: cssWidth, height: cssHeight },
        dpr * measured.downscale,
      );
      // Map with the size actually produced, so rounding can't skew clicks.
      const geometry: ScreenGeometry = {
        ...measured,
        downscale: shot.width / (cssWidth * dpr),
      };
      this.geometry.set(tabId, geometry);
      return {
        tabId,
        data: shot.data,
        format,
        width: shot.width,
        height: shot.height,
        scale: round4(imageScale(geometry)),
        viewport: { width: cssWidth, height: cssHeight },
        devicePixelRatio: dpr,
      };
    }

    const region = p.region;
    for (const k of ["x", "y", "width", "height"] as const) finite(region[k], `region.${k}`);
    if (region.width <= 0 || region.height <= 0) throw invalid("region width and height must be positive");
    // Region coordinates are in the frame clicks use; zooming doesn't change it.
    const base = this.geometry.get(tabId) ?? measured;
    if (!this.geometry.has(tabId)) this.geometry.set(tabId, measured);
    const css = screenshotRectToCss(region, base);
    if (css.width <= 0 || css.height <= 0) {
      const { width, height } = imageSize(base);
      throw invalid(`region lies outside the screenshot (${width}x${height})`);
    }
    const scale = regionScale(css.width, css.height, dpr, this.maxSide);
    const shot = await this.capture(tabId, format, quality, dpr, css, scale);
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

  /** Map the agent's screenshot point to CSS pixels, rejecting points off the screenshot. */
  private async toCss(tabId: number, x: unknown, y: unknown, what = "point"): Promise<{ x: number; y: number }> {
    const sx = finite(x, `${what} x`);
    const sy = finite(y, `${what} y`);
    const g = await this.currentGeometry(tabId);
    const { width, height } = imageSize(g);
    if (sx < 0 || sy < 0 || sx > width || sy > height) {
      throw invalid(`${what} (${sx}, ${sy}) is outside the screenshot (${width}x${height})`);
    }
    return screenshotToCss(sx, sy, g);
  }

  /**
   * The CSS point for x/y (screenshot pixels) or a ref (element centre,
   * scrolled into view unless scroll is false).
   */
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
      if (!this.options.refs) throw invalid("element refs are not available");
      const at = await this.options.refs.refPoint(tabId, ref, { scroll });
      return { ...at, ref: ref as string };
    }
    if (x === undefined || y === undefined) {
      throw invalid(`pass ${label}x and ${label}y (screenshot pixels) or a ${label}ref from read_page`);
    }
    return this.toCss(tabId, x, y, what);
  }

  private pointer(tabId: number, x: number, y: number, action: PointerAction): void {
    try {
      this.options.notifyPointer?.(tabId, { type: POINTER_MESSAGE_TYPE, x, y, action });
    } catch {
      // The overlay is cosmetic.
    }
  }

  private mouse(tabId: number, params: Record<string, unknown>): Promise<unknown> {
    return this.sessions.send(tabId, "Input.dispatchMouseEvent", params);
  }

  /** Run a sequence of mouse events with the overlay's control bar letting them through. */
  private async throughOverlay<T>(tabId: number, run: () => Promise<T>): Promise<T> {
    const restore = (await this.options.passOverlay?.(tabId).catch(() => undefined)) ?? (() => {});
    try {
      return await run();
    } finally {
      restore();
    }
  }

  async click(params: unknown): Promise<PointerResult> {
    const p = (params ?? {}) as ClickParams;
    const button: MouseButton = p.button ?? "left";
    if (!(button in BUTTON_BITS)) throw invalid("button must be left, right or middle");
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
    await this.press(tabId, at.x, at.y, button, clickCount, modifiers);
    return { tabId, ...at };
  }

  private async press(
    tabId: number,
    x: number,
    y: number,
    button: MouseButton,
    clickCount: number,
    modifiers: number,
  ): Promise<void> {
    this.pointer(tabId, x, y, "click");
    await this.throughOverlay(tabId, async () => {
      await this.mouse(tabId, { type: "mouseMoved", x, y, modifiers });
      for (let n = 1; n <= clickCount; n++) {
        await this.mouse(tabId, { type: "mousePressed", x, y, button, buttons: BUTTON_BITS[button], clickCount: n, modifiers });
        await this.mouse(tabId, { type: "mouseReleased", x, y, button, buttons: 0, clickCount: n, modifiers });
      }
    });
  }

  async mouseMove(params: unknown): Promise<PointerResult> {
    const p = (params ?? {}) as PointParams;
    const tabId = await this.tabId(p);
    const at = await this.point(tabId, p.x, p.y, p.ref);
    this.pointer(tabId, at.x, at.y, "move");
    await this.throughOverlay(tabId, () => this.mouse(tabId, { type: "mouseMoved", x: at.x, y: at.y }));
    return { tabId, ...at };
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
    // Scrolling the target into view may have moved the start element.
    if (p.fromRef !== undefined && p.toRef !== undefined) {
      from = await this.point(tabId, undefined, undefined, p.fromRef, "from", false);
    }
    this.pointer(tabId, from.x, from.y, "drag");
    await this.throughOverlay(tabId, async () => {
      await this.mouse(tabId, { type: "mouseMoved", x: from.x, y: from.y });
      await this.mouse(tabId, { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 });
      for (let i = 1; i <= steps; i++) {
        const x = round2(from.x + ((to.x - from.x) * i) / steps);
        const y = round2(from.y + ((to.y - from.y) * i) / steps);
        await this.mouse(tabId, { type: "mouseMoved", x, y, button: "left", buttons: 1 });
      }
      this.pointer(tabId, to.x, to.y, "drag");
      await this.mouse(tabId, { type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1 });
    });
    return { tabId, ...to };
  }

  async scroll(params: unknown): Promise<PointerResult> {
    const p = (params ?? {}) as ScrollParams;
    const deltaX = p.deltaX === undefined ? 0 : finite(p.deltaX, "deltaX");
    const deltaY = p.deltaY === undefined ? 0 : finite(p.deltaY, "deltaY");
    if (deltaX === 0 && deltaY === 0) throw invalid("pass a non-zero deltaX or deltaY");
    const tabId = await this.tabId(p);
    const at = await this.point(tabId, p.x, p.y, p.ref);
    const { x, y } = at;
    this.pointer(tabId, x, y, "scroll");
    await this.throughOverlay(tabId, async () => {
      await this.mouse(tabId, { type: "mouseMoved", x, y });
      await this.mouse(tabId, { type: "mouseWheel", x, y, deltaX, deltaY });
    });
    return { tabId, ...at };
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
    await this.assertFocusNotSensitive(tabId);
    await this.sessions.send(tabId, "Input.insertText", { text: p.text });
    return { tabId };
  }

  /** Throws sensitive_field when the focused element is a password, card or one-time-code field. */
  private async assertFocusNotSensitive(tabId: number): Promise<void> {
    const { result } = await this.sessions.send<{ result?: { value?: FieldDescriptor | null } }>(
      tabId,
      "Runtime.evaluate",
      { expression: FOCUSED_FIELD_EXPRESSION, returnByValue: true },
    );
    const field = result?.value;
    const reason = field ? sensitiveFieldReason(field) : null;
    if (reason) throw sensitiveFieldError(reason);
  }

  async key(params: unknown): Promise<InputResult> {
    const p = (params ?? {}) as KeyParams;
    if (typeof p.keys !== "string") throw invalid("keys must be a string like \"Enter\" or \"ctrl+a\"");
    let combos;
    try {
      combos = parseKeySequence(p.keys);
    } catch (err) {
      if (err instanceof KeyParseError) throw invalid(err.message);
      throw err;
    }
    const tabId = await this.tabId(p);
    const events = combos.map((combo) => comboToKeyEvents(combo));
    // Keys that insert characters are typing too.
    if (events.some((list) => list.some((e) => e.text !== undefined && e.text !== "\r"))) {
      await this.assertFocusNotSensitive(tabId);
    }
    for (const list of events) {
      for (const event of list) {
        await this.sessions.send(tabId, "Input.dispatchKeyEvent", event);
      }
    }
    return { tabId };
  }
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function round4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}
