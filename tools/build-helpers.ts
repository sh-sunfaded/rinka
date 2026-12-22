import { crc32, deflateSync } from "node:zlib";

const isLetter = (char: string | undefined): boolean =>
  char !== undefined && ((char >= "a" && char <= "z") || (char >= "A" && char <= "Z"));

const isNameChar = (char: string | undefined): boolean =>
  isLetter(char) || (char !== undefined && ((char >= "0" && char <= "9") || char === "_" || char === "-"));

/** Fixed double-quoted SVG attributes, scanned once without a backtracking expression. */
export const parseAttributes = (
  source: string,
  rejectDuplicates: boolean,
  errorPrefix: string,
): Record<string, string> => {
  const out: Record<string, string> = {};
  let cursor = 0;
  while (cursor < source.length) {
    if (!isLetter(source[cursor])) {
      cursor += 1;
      continue;
    }
    const nameStart = cursor;
    cursor += 1;
    while (isNameChar(source[cursor])) cursor += 1;
    const name = source.slice(nameStart, cursor);
    if (source[cursor] !== "=") continue;
    cursor += 1;
    if (source[cursor] !== '"') continue;
    const valueStart = cursor + 1;
    const valueEnd = source.indexOf('"', valueStart);
    if (valueEnd < 0) break;
    if (rejectDuplicates && Object.prototype.hasOwnProperty.call(out, name)) {
      throw new Error(`${errorPrefix}: duplicate attribute ${name}`);
    }
    out[name] = source.slice(valueStart, valueEnd);
    cursor = valueEnd + 1;
  }
  return out;
};

const pngChunk = (name: string, data: Buffer): Buffer => {
  const type = Buffer.from(name, "ascii");
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  type.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([type, data])) >>> 0, 8 + data.length);
  return out;
};

/** Deterministic RGBA PNG with filter 0 and the project's fixed zlib level. */
export const encodePng = (pixels: Buffer, width: number, height: number): Buffer => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    raw[row] = 0;
    pixels.copy(raw, row + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
};
