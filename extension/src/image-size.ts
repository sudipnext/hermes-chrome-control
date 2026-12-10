// Width and height of a PNG or JPEG from its base64 bytes, without decoding
// the image. Used to read back the size Chrome actually rendered.

function decodeBase64(data: string, maxBytes: number): Uint8Array {
  // Only decode the prefix we need (base64 is 4 chars per 3 bytes).
  const chars = Math.min(data.length, Math.ceil(maxBytes / 3) * 4);
  const binary = atob(data.slice(0, chars - (chars % 4)));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function imageDimensions(base64: string): { width: number; height: number } | undefined {
  // PNG: 8-byte signature, IHDR chunk with width/height at bytes 16-23.
  const head = decodeBase64(base64, 32);
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 && head.length >= 24) {
    const view = new DataView(head.buffer);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (head[0] !== 0xff || head[1] !== 0xd8) return undefined;
  // JPEG: walk the segments to the first start-of-frame marker. The frame
  // header sits after APP segments (EXIF, ICC), so decode generously.
  const bytes = decodeBase64(base64, 256 * 1024);
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return undefined;
    const marker = bytes[i + 1]!;
    if (marker === 0xff) {
      i++;
      continue;
    }
    const length = (bytes[i + 2]! << 8) | bytes[i + 3]!;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      return { height: (bytes[i + 5]! << 8) | bytes[i + 6]!, width: (bytes[i + 7]! << 8) | bytes[i + 8]! };
    }
    i += 2 + length;
  }
  return undefined;
}
