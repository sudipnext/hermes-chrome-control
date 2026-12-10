// Crops and scales a screenshot in the service worker. Chrome captures the
// viewport at device pixels with no clip (a CDP clip resizes the page's view
// while it captures); the downscale and region crop happen here instead.
import type { ImageFormat } from "@hermes-chrome-control/shared";

export interface ImageJob {
  /** Base64 PNG as Chrome captured it. */
  png: string;
  /** Source rectangle, in pixels of the captured image. */
  crop: { x: number; y: number; width: number; height: number };
  /** Output size in pixels. */
  width: number;
  height: number;
  format: ImageFormat;
  /** JPEG quality, 1-100 (ignored for PNG). */
  quality: number;
}

/** Returns the base64 output image. */
export type ImageProcessor = (job: ImageJob) => Promise<string>;

export const processImage: ImageProcessor = async (job) => {
  const bitmap = await createImageBitmap(new Blob([base64ToBytes(job.png)], { type: "image/png" }));
  try {
    const canvas = new OffscreenCanvas(job.width, job.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no 2d canvas context");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    const { x, y, width, height } = job.crop;
    ctx.drawImage(bitmap, x, y, width, height, 0, 0, job.width, job.height);
    const blob = await canvas.convertToBlob({ type: `image/${job.format}`, quality: job.quality / 100 });
    return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
  } finally {
    bitmap.close();
  }
};

export function base64ToBytes(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
