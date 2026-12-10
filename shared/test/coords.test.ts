import { describe, expect, it } from "vitest";
import {
  MAX_SCREENSHOT_SIDE,
  cssToScreenshot,
  imageScale,
  imageSize,
  inScreenshot,
  planScreenshot,
  regionScale,
  screenshotRectToCss,
  screenshotToCss,
} from "../src/coords.js";

describe("planScreenshot", () => {
  it("keeps small viewports at device resolution", () => {
    const plan = planScreenshot(800, 600, 1);
    expect(plan).toEqual({ cssWidth: 800, cssHeight: 600, devicePixelRatio: 1, downscale: 1, width: 800, height: 600 });
  });

  it("downscales so the long side is at most 1568 px", () => {
    const plan = planScreenshot(1920, 1080, 1);
    expect(plan.width).toBe(MAX_SCREENSHOT_SIDE);
    expect(plan.height).toBe(882); // 1080 * 1568 / 1920 = 882
    expect(plan.downscale).toBeCloseTo(1568 / 1920);
  });

  it("accounts for devicePixelRatio", () => {
    // 1280x800 CSS at 2x is 2560x1600 device px; long side 2560 -> 1568.
    const plan = planScreenshot(1280, 800, 2);
    expect(plan.width).toBe(1568);
    expect(plan.height).toBe(980);
    expect(imageScale(plan)).toBeCloseTo(1568 / 1280);
  });

  it("handles portrait viewports and a custom limit", () => {
    const plan = planScreenshot(400, 2000, 1.5, 1000);
    expect(plan.height).toBe(1000);
    expect(plan.width).toBe(200);
  });

  it("treats a bogus devicePixelRatio as 1", () => {
    expect(planScreenshot(100, 100, 0).devicePixelRatio).toBe(1);
    expect(planScreenshot(100, 100, Number.NaN).devicePixelRatio).toBe(1);
  });
});

describe("screenshotToCss", () => {
  it("is the identity at 1x with no downscale", () => {
    const g = planScreenshot(800, 600, 1);
    expect(screenshotToCss(123, 456, g)).toEqual({ x: 123, y: 456 });
  });

  it("undoes the downscale", () => {
    const g = planScreenshot(1920, 1080, 1);
    // The screenshot's far corner is the viewport's far corner.
    expect(screenshotToCss(1568, 882, g)).toEqual({ x: 1920, y: 1080 });
    expect(screenshotToCss(784, 441, g)).toEqual({ x: 960, y: 540 });
  });

  it("undoes devicePixelRatio and downscale together", () => {
    const g = planScreenshot(1280, 800, 2);
    expect(screenshotToCss(1568, 980, g)).toEqual({ x: 1280, y: 800 });
    expect(screenshotToCss(784, 490, g)).toEqual({ x: 640, y: 400 });
  });

  it("maps a HiDPI screenshot that needs no downscale", () => {
    // 600x400 CSS at 2x = 1200x800 image, under the limit.
    const g = planScreenshot(600, 400, 2);
    expect(imageSize(g)).toEqual({ width: 1200, height: 800 });
    expect(screenshotToCss(300, 200, g)).toEqual({ x: 150, y: 100 });
  });

  it("round-trips with cssToScreenshot", () => {
    const g = planScreenshot(1366, 768, 1.25);
    const css = screenshotToCss(500, 300, g);
    const back = cssToScreenshot(css.x, css.y, g);
    expect(back.x).toBeCloseTo(500, 1);
    expect(back.y).toBeCloseTo(300, 1);
  });

  it("rejects non-finite coordinates", () => {
    const g = planScreenshot(800, 600, 1);
    expect(() => screenshotToCss(Number.NaN, 1, g)).toThrow(RangeError);
  });
});

describe("inScreenshot", () => {
  it("checks against the image size", () => {
    const g = planScreenshot(1920, 1080, 1);
    expect(inScreenshot(0, 0, g)).toBe(true);
    expect(inScreenshot(1568, 882, g)).toBe(true);
    expect(inScreenshot(1569, 10, g)).toBe(false);
    expect(inScreenshot(-1, 10, g)).toBe(false);
  });
});

describe("screenshotRectToCss", () => {
  it("maps and clamps a region to the viewport", () => {
    const g = planScreenshot(1280, 800, 2); // scale 1.225
    const css = screenshotRectToCss({ x: 784, y: 490, width: 2000, height: 2000 }, g);
    expect(css).toEqual({ x: 640, y: 400, width: 640, height: 400 });
  });

  it("returns an empty rect for a region off the screenshot", () => {
    const g = planScreenshot(800, 600, 1);
    const css = screenshotRectToCss({ x: 900, y: 0, width: 50, height: 50 }, g);
    expect(css.width).toBe(0);
  });
});

describe("regionScale", () => {
  it("renders small regions at device resolution", () => {
    expect(regionScale(200, 100, 2)).toBe(2);
  });

  it("caps large regions at the long-side limit", () => {
    expect(regionScale(1000, 500, 2)).toBeCloseTo(1.568);
  });
});
