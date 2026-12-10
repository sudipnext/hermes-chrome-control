import { ErrorCodes, MethodError } from "@hermes-chrome-control/shared";
import { describe, expect, it } from "vitest";
import type { DebuggerSessions } from "../src/debugger.js";
import { InputController } from "../src/input.js";
import { bytesToBase64, type ImageJob } from "../src/screenshot-image.js";

/** Just enough of a PNG for imageDimensions: signature + IHDR. */
function pngHeader(width: number, height: number): string {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytesToBase64(bytes);
}

interface Setup {
  /** CSS viewport (scrollbars excluded). */
  css?: { width: number; height: number };
  dpr?: number;
  visibility?: string;
  /** Captured image size; defaults to the viewport plus 15 CSS px of scrollbar. */
  captured?: { width: number; height: number };
  /** Page.captureScreenshot never answers. */
  hang?: boolean;
}

function setup(s: Setup = {}) {
  const css = s.css ?? { width: 1000, height: 700 };
  const dpr = s.dpr ?? 2;
  const captured = s.captured ?? { width: (css.width + 15) * dpr, height: css.height * dpr };
  const sent: { method: string; params?: Record<string, unknown> }[] = [];
  const jobs: ImageJob[] = [];
  const sessions = {
    ensureAttached: async () => {},
    attachedFor: () => 10_000,
    send: async (_tabId: number, method: string, params?: Record<string, unknown>) => {
      sent.push({ method, params });
      switch (method) {
        case "Page.getLayoutMetrics":
          return { cssVisualViewport: { pageX: 0, pageY: 300, clientWidth: css.width, clientHeight: css.height } };
        case "Runtime.evaluate":
          return { result: { value: { dpr, visibility: s.visibility ?? "visible" } } };
        case "Page.captureScreenshot":
          if (s.hang) return new Promise(() => {});
          return { data: pngHeader(captured.width, captured.height) };
        default:
          return {};
      }
    },
  } as unknown as DebuggerSessions;
  const input = new InputController({ resolveTab: async () => ({ id: 7 }) }, sessions, {
    captureTimeoutMs: 50,
    processImage: async (job) => {
      jobs.push(job);
      return `out-${job.width}x${job.height}`;
    },
  });
  const captures = () => sent.filter((c) => c.method === "Page.captureScreenshot");
  const emulation = () => sent.filter((c) => c.method.startsWith("Emulation."));
  return { input, sent, jobs, captures, emulation };
}

describe("InputController.screenshot", () => {
  it("captures the whole view without a clip, then downscales in the extension", async () => {
    const t = setup();
    const shot = await t.input.screenshot({});
    expect(t.captures()).toEqual([{ method: "Page.captureScreenshot", params: { format: "png", fromSurface: true } }]);
    expect(t.emulation()).toEqual([]);
    // 1000 CSS px at DPR 2 = 2000 device px, downscaled to 1568; the 15 px scrollbar is cropped off.
    expect(t.jobs).toEqual([
      expect.objectContaining({ crop: { x: 0, y: 0, width: 2000, height: 1400 }, width: 1568, height: 1098, format: "jpeg", quality: 80 }),
    ]);
    expect(shot).toMatchObject({
      tabId: 7,
      data: "out-1568x1098",
      format: "jpeg",
      width: 1568,
      height: 1098,
      scale: 1.568,
      viewport: { width: 1000, height: 700 },
      devicePixelRatio: 2,
    });
  });

  it("keeps click coordinates in the screenshot's frame", async () => {
    const t = setup();
    await t.input.screenshot({});
    // 1.568 image px per CSS px.
    expect(await t.input.click({ x: 784, y: 549 })).toMatchObject({ x: 500, y: 350.13 });
  });

  it("crops a region from the device-pixel capture at the viewport origin, ignoring page scroll", async () => {
    const t = setup();
    await t.input.screenshot({});
    // 156.8 image px = 100 CSS px.
    const shot = await t.input.screenshot({ format: "png", region: { x: 156.8, y: 156.8, width: 156.8, height: 78.4 } });
    expect(t.captures()).toHaveLength(2);
    expect(t.captures().every((c) => c.params?.clip === undefined && c.params?.captureBeyondViewport === undefined)).toBe(true);
    expect(t.jobs[1]).toMatchObject({ crop: { x: 200, y: 200, width: 200, height: 100 }, width: 200, height: 100, format: "png" });
    expect(shot).toMatchObject({ width: 200, height: 100, scale: 2, viewport: { width: 1000, height: 700 } });
  });

  it("caps a large region's long side", async () => {
    const t = setup();
    await t.input.screenshot({});
    const shot = await t.input.screenshot({ region: { x: 0, y: 0, width: 1568, height: 784 } });
    expect(t.jobs[1]).toMatchObject({ crop: { x: 0, y: 0, width: 2000, height: 1000 }, width: 1568, height: 784 });
    expect(shot).toMatchObject({ width: 1568, height: 784 });
  });

  it("returns Chrome's PNG untouched when no crop or scale is needed", async () => {
    const t = setup({ css: { width: 800, height: 600 }, dpr: 1, captured: { width: 800, height: 600 } });
    const shot = await t.input.screenshot({ format: "png" });
    expect(t.jobs).toEqual([]);
    expect(shot).toMatchObject({ data: pngHeader(800, 600), width: 800, height: 600, scale: 1 });
  });

  it("fails with tab_hidden for a hidden tab without capturing", async () => {
    const t = setup({ visibility: "hidden" });
    await expect(t.input.screenshot({})).rejects.toMatchObject({ code: ErrorCodes.TabHidden });
    expect(t.captures()).toEqual([]);
  });

  it("fails with tab_hidden when the capture never completes", async () => {
    const t = setup({ hang: true });
    const err = await t.input.screenshot({}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MethodError);
    expect(err).toMatchObject({ code: ErrorCodes.TabHidden });
    expect((err as Error).message).toMatch(/bring the tab to the front.*read_page/);
  });
});
