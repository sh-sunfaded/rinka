/**
 * rinka tools/build-screenshots.ts: 制約したSVG sourceから1280x800 PNGを生成する。
 * Node標準libraryだけを使い、rectと固定bitmap textだけを支持する。
 * script・外部参照・未知tag・symlink出力を拒否し、時刻と乱数を使わない。
 *
 * 使い方: node --experimental-strip-types --no-warnings tools/build-screenshots.ts [outDir]
 * 既定 `outDir` はstore/screenshots/pngで、commitもsource packageもしない。
 */

import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const WIDTH = 1280;
const HEIGHT = 800;
const SOURCE_NAMES: readonly string[] = ["01-modes.svg", "02-architecture.svg", "03-diagnostics.svg"];
const OUTPUT_NAMES: readonly string[] = ["01-modes.png", "02-architecture.png", "03-diagnostics.png"];

type Rgb = { r: number; g: number; b: number };
type RectShape = { kind: "rect"; x: number; y: number; width: number; height: number; color: Rgb };
type TextShape = { kind: "text"; x: number; y: number; scale: number; color: Rgb; text: string };
type Shape = RectShape | TextShape;
type Attributes = Record<string, string>;

const GLYPHS: Record<string, readonly number[]> = {
  " ": [0, 0, 0, 0, 0, 0, 0],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1e],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x15, 0x0a],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  "0": [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  "1": [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  "2": [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
  "3": [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  "4": [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  "5": [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  "6": [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  "7": [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  "8": [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  "9": [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  "-": [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  "/": [0x01, 0x01, 0x02, 0x04, 0x08, 0x10, 0x10],
  ":": [0x00, 0x04, 0x00, 0x00, 0x04, 0x00, 0x00],
  ".": [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
  "$": [0x04, 0x0f, 0x14, 0x0e, 0x05, 0x1e, 0x04],
  "(": [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ")": [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  "+": [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
  "_": [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f],
  ">": [0x10, 0x08, 0x04, 0x02, 0x04, 0x08, 0x10],
  "<": [0x01, 0x02, 0x04, 0x08, 0x04, 0x02, 0x01],
  "=": [0x00, 0x00, 0x1f, 0x00, 0x1f, 0x00, 0x00],
  ",": [0x00, 0x00, 0x00, 0x00, 0x0c, 0x04, 0x08],
  ";": [0x00, 0x0c, 0x0c, 0x00, 0x0c, 0x04, 0x08],
  "!": [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
  "?": [0x0e, 0x11, 0x01, 0x02, 0x04, 0x00, 0x04],
  "#": [0x0a, 0x0a, 0x1f, 0x0a, 0x1f, 0x0a, 0x0a],
  "'": [0x04, 0x04, 0x08, 0x00, 0x00, 0x00, 0x00],
  "\"": [0x0a, 0x0a, 0x0a, 0x00, 0x00, 0x00, 0x00],
  "*": [0x00, 0x0a, 0x04, 0x1f, 0x04, 0x0a, 0x00],
  "\\": [0x10, 0x10, 0x08, 0x04, 0x02, 0x01, 0x01],
  "|": [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  "@": [0x0e, 0x11, 0x17, 0x15, 0x17, 0x10, 0x0e],
  "%": [0x11, 0x01, 0x02, 0x04, 0x08, 0x10, 0x11],
};

const attributes = (source: string): Attributes => {
  const out: Attributes = {};
  for (const match of source.matchAll(/([a-zA-Z][\w-]*)="([^"]*)"/g)) {
    if (Object.prototype.hasOwnProperty.call(out, match[1])) throw new Error(`rinka screenshots: duplicate attribute ${match[1]}`);
    out[match[1]] = match[2];
  }
  return out;
};

const assertAttributes = (attrs: Attributes, allowed: readonly string[], tag: string): void => {
  for (const name of Object.keys(attrs)) {
    if (!allowed.includes(name)) throw new Error(`rinka screenshots: unsupported ${tag} attribute ${name}`);
  }
};

const numberAttr = (attrs: Attributes, name: string, fallback = 0): number => {
  const raw = attrs[name];
  if (raw === undefined) return fallback;
  if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(raw)) throw new Error(`rinka screenshots: invalid ${name}`);
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`rinka screenshots: invalid ${name}`);
  return value;
};

const colorAttr = (attrs: Attributes): Rgb => {
  const value = attrs.fill ?? "#000000";
  const match = /^#([0-9a-fA-F]{6})$/.exec(value);
  if (match === null) throw new Error("rinka screenshots: fill must be #RRGGBB");
  const hex = match[1];
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
  };
};

const parseSvg = (svg: string): Shape[] => {
  if (svg.includes("<!--") || svg.includes("<?") || svg.includes("<!")) {
    throw new Error("rinka screenshots: declarations and comments are refused");
  }
  for (const match of svg.matchAll(/<\s*\/?\s*([a-zA-Z][\w-]*)\b[^>]*>/g)) {
    const tag = match[1].toLowerCase();
    if (!["svg", "rect", "text"].includes(tag)) throw new Error(`rinka screenshots: unsupported tag ${tag}`);
  }
  const svgTag = /<svg\b([^>]*)>/.exec(svg);
  if (svgTag === null) throw new Error("rinka screenshots: missing svg tag");
  const svgAttrs = attributes(svgTag[1]);
  assertAttributes(svgAttrs, ["xmlns", "width", "height", "viewBox"], "svg");
  if (svgAttrs.xmlns !== "http://www.w3.org/2000/svg" || numberAttr(svgAttrs, "width") !== WIDTH || numberAttr(svgAttrs, "height") !== HEIGHT || svgAttrs.viewBox !== "0 0 1280 800") {
    throw new Error("rinka screenshots: expected a 1280x800 SVG viewBox");
  }
  const shapes: Shape[] = [];
  for (const match of svg.matchAll(/<rect\b([^>]*)\/>|<text\b([^>]*)>([^<]*)<\/text>/g)) {
    if (match[1] !== undefined) {
      const attrs = attributes(match[1]);
      assertAttributes(attrs, ["x", "y", "width", "height", "fill"], "rect");
      const shape: RectShape = {
        kind: "rect",
        x: numberAttr(attrs, "x"),
        y: numberAttr(attrs, "y"),
        width: numberAttr(attrs, "width"),
        height: numberAttr(attrs, "height"),
        color: colorAttr(attrs),
      };
      if (shape.x < 0 || shape.y < 0 || shape.width <= 0 || shape.height <= 0 || shape.x + shape.width > WIDTH || shape.y + shape.height > HEIGHT) {
        throw new Error("rinka screenshots: rect is outside the canvas");
      }
      shapes.push(shape);
    } else {
      const attrs = attributes(match[2]);
      assertAttributes(attrs, ["x", "y", "font-size", "fill"], "text");
      const fontSize = numberAttr(attrs, "font-size", 16);
      if (!Number.isInteger(fontSize) || fontSize < 8 || fontSize > 64) throw new Error("rinka screenshots: invalid font-size");
      const scale = Math.max(1, Math.round(fontSize / 8));
      const text = match[3].toUpperCase();
      if (text.length === 0 || /[&\r\n\t<>]/.test(text)) throw new Error("rinka screenshots: unsupported text content");
      for (const char of text) {
        if (GLYPHS[char] === undefined) throw new Error(`rinka screenshots: unsupported glyph U+${char.codePointAt(0)?.toString(16)}`);
      }
      const x = numberAttr(attrs, "x");
      const y = numberAttr(attrs, "y");
      const top = y - 7 * scale;
      const width = text.length * 6 * scale - scale;
      if (x < 0 || top < 0 || y > HEIGHT || x + width > WIDTH) throw new Error("rinka screenshots: text is outside the canvas");
      shapes.push({ kind: "text", x, y, scale, color: colorAttr(attrs), text });
    }
  }
  if (shapes.length === 0) throw new Error("rinka screenshots: no drawable shapes");
  return shapes;
};

const fillRect = (pixels: Buffer, x: number, y: number, width: number, height: number, color: Rgb): void => {
  for (let py = y; py < y + height; py++) {
    for (let px = x; px < x + width; px++) {
      const offset = (py * WIDTH + px) * 4;
      pixels[offset] = color.r;
      pixels[offset + 1] = color.g;
      pixels[offset + 2] = color.b;
      pixels[offset + 3] = 255;
    }
  }
};

const drawText = (pixels: Buffer, shape: TextShape): void => {
  const top = shape.y - 7 * shape.scale;
  for (let index = 0; index < shape.text.length; index++) {
    const glyph = GLYPHS[shape.text[index]];
    const left = shape.x + index * 6 * shape.scale;
    for (let row = 0; row < 7; row++) {
      for (let column = 0; column < 5; column++) {
        if ((glyph[row] & (1 << (4 - column))) === 0) continue;
        fillRect(pixels, left + column * shape.scale, top + row * shape.scale, shape.scale, shape.scale, shape.color);
      }
    }
  }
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

const encodePng = (pixels: Buffer): Buffer => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(WIDTH, 0);
  ihdr.writeUInt32BE(HEIGHT, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = WIDTH * 4;
  const raw = Buffer.alloc(HEIGHT * (stride + 1));
  for (let y = 0; y < HEIGHT; y++) {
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

export const renderScreenshot = (svg: string): Buffer => {
  const pixels = Buffer.alloc(WIDTH * HEIGHT * 4);
  for (const shape of parseSvg(svg)) {
    if (shape.kind === "rect") fillRect(pixels, shape.x, shape.y, shape.width, shape.height, shape.color);
    else drawText(pixels, shape);
  }
  return encodePng(pixels);
};

const isWithin = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const realDirectory = (path: string, label: string): void => {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`rinka screenshots: ${label} must be a real directory`);
};

const prepareOutput = (rootDir: string, outDir: string): void => {
  const sourceDir = join(rootDir, "store", "screenshots");
  realDirectory(rootDir, "source root");
  realDirectory(sourceDir, "screenshot source");
  const defaultOutDir = join(sourceDir, "png");
  if (isWithin(outDir, rootDir) || (isWithin(rootDir, outDir) && outDir !== defaultOutDir)) {
    throw new Error("rinka screenshots: output must be the default png directory or outside the source tree");
  }
  const existing = lstatSync(outDir, { throwIfNoEntry: false });
  if (existing === undefined) {
    realDirectory(dirname(outDir), "output parent");
    mkdirSync(outDir);
  }
  realDirectory(outDir, "output");
  for (const name of OUTPUT_NAMES) {
    const stat = lstatSync(join(outDir, name), { throwIfNoEntry: false });
    if (stat !== undefined && (stat.isSymbolicLink() || !stat.isFile())) {
      throw new Error(`rinka screenshots: unsafe output file ${name}`);
    }
  }
};

export const buildScreenshotFiles = (rootDirectory: string, outputDirectory: string): string[] => {
  const rootDir = resolve(rootDirectory);
  const outDir = resolve(outputDirectory);
  prepareOutput(rootDir, outDir);
  for (let index = 0; index < SOURCE_NAMES.length; index++) {
    const svg = readFileSync(join(rootDir, "store", "screenshots", SOURCE_NAMES[index]), "utf8");
    writeFileSync(join(outDir, OUTPUT_NAMES[index]), renderScreenshot(svg));
  }
  return [...OUTPUT_NAMES];
};

const invokedDirectly = process.argv[1] === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
    const outDir = process.argv[2] === undefined ? join(rootDir, "store", "screenshots", "png") : process.argv[2];
    for (const name of buildScreenshotFiles(rootDir, outDir)) console.log(`rinka screenshots: ${join(outDir, name)}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
