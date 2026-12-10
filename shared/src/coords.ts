// Screenshot pixels <-> CSS pixels.
//
// A full screenshot covers the CSS viewport. Chrome renders it at
// devicePixelRatio device pixels per CSS pixel, and we downscale that so the
// long side is at most MAX_SCREENSHOT_SIDE. So one CSS pixel is
// devicePixelRatio * downscale image pixels, and the agent's coordinates
// (image pixels) map back by dividing by that.

/** Long-side limit for screenshots sent to the model. */
export const MAX_SCREENSHOT_SIDE = 1568;

export interface ScreenGeometry {
  /** CSS viewport size the screenshot covers. */
  cssWidth: number;
  cssHeight: number;
  devicePixelRatio: number;
  /** Factor (<= 1) applied to the device-pixel image. */
  downscale: number;
}

/** Plan a full-viewport screenshot: the downscale factor and the image size it yields. */
export function planScreenshot(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio: number,
  maxSide: number = MAX_SCREENSHOT_SIDE,
): ScreenGeometry & { width: number; height: number } {
  const dpr = devicePixelRatio > 0 && Number.isFinite(devicePixelRatio) ? devicePixelRatio : 1;
  const deviceLong = Math.max(cssWidth, cssHeight) * dpr;
  const downscale = deviceLong > maxSide ? maxSide / deviceLong : 1;
  const geometry = { cssWidth, cssHeight, devicePixelRatio: dpr, downscale };
  const { width, height } = imageSize(geometry);
  return { ...geometry, width, height };
}

/** Image pixels per CSS pixel. */
export function imageScale(g: ScreenGeometry): number {
  return g.devicePixelRatio * g.downscale;
}

/** Size of the full screenshot in image pixels. */
export function imageSize(g: ScreenGeometry): { width: number; height: number } {
  const s = imageScale(g);
  return { width: Math.round(g.cssWidth * s), height: Math.round(g.cssHeight * s) };
}

/** Map a point from screenshot pixels to CSS pixels in the viewport. */
export function screenshotToCss(x: number, y: number, g: ScreenGeometry): { x: number; y: number } {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new RangeError("coordinates must be finite numbers");
  const s = imageScale(g);
  return { x: round2(x / s), y: round2(y / s) };
}

/** Map a point from CSS pixels to screenshot pixels. */
export function cssToScreenshot(x: number, y: number, g: ScreenGeometry): { x: number; y: number } {
  const s = imageScale(g);
  return { x: round2(x * s), y: round2(y * s) };
}

/** Whether a screenshot point lies inside the full screenshot. */
export function inScreenshot(x: number, y: number, g: ScreenGeometry): boolean {
  const { width, height } = imageSize(g);
  return x >= 0 && y >= 0 && x <= width && y <= height;
}

/** Map a rectangle from screenshot pixels to CSS pixels, clamped to the viewport. */
export function screenshotRectToCss(
  r: { x: number; y: number; width: number; height: number },
  g: ScreenGeometry,
): { x: number; y: number; width: number; height: number } {
  const s = imageScale(g);
  const x0 = clamp(r.x / s, 0, g.cssWidth);
  const y0 = clamp(r.y / s, 0, g.cssHeight);
  const x1 = clamp((r.x + r.width) / s, 0, g.cssWidth);
  const y1 = clamp((r.y + r.height) / s, 0, g.cssHeight);
  return { x: round2(x0), y: round2(y0), width: round2(x1 - x0), height: round2(y1 - y0) };
}

/**
 * Scale for rendering a CSS-pixel region: up to the device resolution, but
 * with the long side at most maxSide. Returned as image pixels per CSS pixel.
 */
export function regionScale(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio: number,
  maxSide: number = MAX_SCREENSHOT_SIDE,
): number {
  const long = Math.max(cssWidth, cssHeight);
  if (long <= 0) return devicePixelRatio;
  return Math.min(devicePixelRatio, maxSide / long);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}
