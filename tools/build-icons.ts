/**
 * rinka tools/build-icons.ts: icon.svg から配布用 PNG を生成する。
 * 依存を追加せず Node 標準 library だけで、rinka の rect と cubic path を rasterize する。
 * 4x supersampling・固定の curve 分割・固定 zlib level で、再生成結果を byte 単位で検査できる。
 *
 * 使い方: node --experimental-strip-types --no-warnings tools/build-icons.ts
 * CLIの生成物はstore確認用でcommitしない。build-xpi.ts はrenderIconをmemory上で呼ぶ。
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const SAMPLE_SCALE = 4;
const CURVE_STEPS = 24;
const PNG_SIZES: readonly number[] = [16, 32, 48, 64, 96, 128];

type Point = { x: number; y: number };
type Rgb = { r: number; g: number; b: number };
type Shape = {
  kind: "rect" | "path";
  color: Rgb;
  opacity: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rx?: number;
  polygons?: Point[][];
};

const numberAttr = (attrs: Record<string, string>, name: string, fallback = 0): number => {
  const raw = attrs[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`rinka icons: ${name} が数値ではありません`);
  return value;
};

const colorAttr = (attrs: Record<string, string>): Rgb => {
  const value = attrs.fill ?? "#000000";
  const match = /^#([0-9a-fA-F]{6})$/.exec(value);
  if (match === null) throw new Error(`rinka icons: 支持するfillは #RRGGBB です: ${value}`);
  const hex = match[1];
  return {
    r: Number.parseInt(hex.slice(0, 2), 16) / 255,
    g: Number.parseInt(hex.slice(2, 4), 16) / 255,
    b: Number.parseInt(hex.slice(4, 6), 16) / 255,
  };
};

const attributes = (source: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const match of source.matchAll(/([a-zA-Z][\w-]*)="([^"]*)"/g)) {
    out[match[1]] = match[2];
  }
  return out;
};

const bounds = (polygons: Point[][]): { minX: number; minY: number; maxX: number; maxY: number } => {
  const points = polygons.flat();
  if (points.length === 0) throw new Error("rinka icons: 空のpathです");
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  return {
    minX: Math.min(...xs), minY: Math.min(...ys),
    maxX: Math.max(...xs), maxY: Math.max(...ys),
  };
};

/** SVG path の M/L/C/S/Z（絶対・相対）を固定分割の polygon へ変換する。 */
const parsePath = (d: string): Point[][] => {
  const tokens = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) ?? [];
  const polygons: Point[][] = [];
  let polygon: Point[] = [];
  let index = 0;
  let command = "";
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  let previousControl: Point | null = null;
  let previousCubic = false;

  const number = (): number => {
    const token = tokens[index];
    if (token === undefined || /^[a-zA-Z]$/.test(token)) throw new Error("rinka icons: pathの引数が足りません");
    index++;
    return Number(token);
  };
  const point = (relative: boolean): Point => {
    const px = number();
    const py = number();
    return relative ? { x: x + px, y: y + py } : { x: px, y: py };
  };
  const cubic = (c1: Point, c2: Point, end: Point): void => {
    const from = { x, y };
    for (let step = 1; step <= CURVE_STEPS; step++) {
      const t = step / CURVE_STEPS;
      const u = 1 - t;
      polygon.push({
        x: u * u * u * from.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * end.x,
        y: u * u * u * from.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * end.y,
      });
    }
    x = end.x;
    y = end.y;
    previousControl = c2;
    previousCubic = true;
  };

  while (index < tokens.length) {
    const token = tokens[index];
    if (/^[a-zA-Z]$/.test(token)) {
      command = token;
      index++;
    } else if (command === "") {
      throw new Error("rinka icons: pathがcommandで始まっていません");
    }
    const relative = command === command.toLowerCase();
    const upper = command.toUpperCase();
    if (upper === "M") {
      if (polygon.length > 0) polygons.push(polygon);
      const next = point(relative);
      x = next.x;
      y = next.y;
      startX = x;
      startY = y;
      polygon = [{ x, y }];
      command = relative ? "l" : "L";
      previousCubic = false;
      previousControl = null;
    } else if (upper === "L") {
      const next = point(relative);
      x = next.x;
      y = next.y;
      polygon.push({ x, y });
      previousCubic = false;
      previousControl = null;
    } else if (upper === "C") {
      const c1 = point(relative);
      const c2 = point(relative);
      const end = point(relative);
      cubic(c1, c2, end);
    } else if (upper === "S") {
      const c1 = previousCubic && previousControl !== null
        ? { x: 2 * x - previousControl.x, y: 2 * y - previousControl.y }
        : { x, y };
      const c2 = point(relative);
      const end = point(relative);
      cubic(c1, c2, end);
    } else if (upper === "Z") {
      if (polygon.length > 0) {
        polygon.push({ x: startX, y: startY });
        polygons.push(polygon);
        polygon = [];
      }
      x = startX;
      y = startY;
      previousCubic = false;
      previousControl = null;
      command = "";
    } else {
      throw new Error(`rinka icons: 未支持のpath commandです: ${command}`);
    }
  }
  if (polygon.length > 0) polygons.push(polygon);
  return polygons;
};

const parseSvg = (svg: string, size: number): { shapes: Shape[]; scale: number } => {
  const svgTag = /<svg\b([^>]*)>/.exec(svg);
  if (svgTag === null) throw new Error("rinka icons: svg tagがありません");
  const svgAttrs = attributes(svgTag[1]);
  const viewBox = (svgAttrs.viewBox ?? "").split(/[ ,]+/).map(Number);
  if (viewBox.length !== 4 || viewBox.some((value) => !Number.isFinite(value)) || viewBox[2] <= 0 || viewBox[3] <= 0) {
    throw new Error("rinka icons: 正しいviewBoxがありません");
  }
  if (viewBox[2] !== viewBox[3]) throw new Error("rinka icons: 正方形のviewBoxだけを支持します");
  const shapes: Shape[] = [];
  for (const match of svg.matchAll(/<rect\b([^>]*)\/?>(?:<\/rect>)?/g)) {
    const attrs = attributes(match[1]);
    const x = numberAttr(attrs, "x");
    const y = numberAttr(attrs, "y");
    const width = numberAttr(attrs, "width");
    const height = numberAttr(attrs, "height");
    shapes.push({
      kind: "rect", color: colorAttr(attrs), opacity: numberAttr(attrs, "opacity", 1),
      minX: x, minY: y, maxX: x + width, maxY: y + height,
      x, y, width, height, rx: numberAttr(attrs, "rx"),
    });
  }
  for (const match of svg.matchAll(/<path\b([^>]*)\/?>(?:<\/path>)?/g)) {
    const attrs = attributes(match[1]);
    const polygons = parsePath(attrs.d ?? "");
    shapes.push({
      kind: "path", color: colorAttr(attrs), opacity: numberAttr(attrs, "opacity", 1),
      ...bounds(polygons), polygons,
    });
  }
  if (shapes.length === 0) throw new Error("rinka icons: 描画targetがありません");
  return { shapes, scale: size / viewBox[2] };
};

const insideRect = (shape: Shape, x: number, y: number): boolean => {
  const left = shape.x ?? 0;
  const top = shape.y ?? 0;
  const width = shape.width ?? 0;
  const height = shape.height ?? 0;
  const rx = Math.min(shape.rx ?? 0, width / 2, height / 2);
  if (x < left || x >= left + width || y < top || y >= top + height) return false;
  if (rx <= 0) return true;
  const cx = x < left + rx ? left + rx : x >= left + width - rx ? left + width - rx : x;
  const cy = y < top + rx ? top + rx : y >= top + height - rx ? top + height - rx : y;
  return (x - cx) ** 2 + (y - cy) ** 2 <= rx ** 2 || (x >= left + rx && x < left + width - rx) || (y >= top + rx && y < top + height - rx);
};

const insidePolygon = (polygon: Point[], x: number, y: number): boolean => {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i];
    const b = polygon[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
};

const insideShape = (shape: Shape, x: number, y: number): boolean => {
  if (x < shape.minX || x >= shape.maxX || y < shape.minY || y >= shape.maxY) return false;
  if (shape.kind === "rect") return insideRect(shape, x, y);
  let inside = false;
  for (const polygon of shape.polygons ?? []) {
    if (insidePolygon(polygon, x, y)) inside = !inside;
  }
  return inside;
};

const rasterize = (svg: string, size: number): Buffer => {
  const { shapes, scale } = parseSvg(svg, size);
  const pixels = Buffer.alloc(size * size * 4);
  const sampleCount = SAMPLE_SCALE * SAMPLE_SCALE;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let red = 0;
      let green = 0;
      let blue = 0;
      let alpha = 0;
      for (let sy = 0; sy < SAMPLE_SCALE; sy++) {
        for (let sx = 0; sx < SAMPLE_SCALE; sx++) {
          const x = (px + (sx + 0.5) / SAMPLE_SCALE) / scale;
          const y = (py + (sy + 0.5) / SAMPLE_SCALE) / scale;
          let sr = 0;
          let sg = 0;
          let sb = 0;
          let sa = 0;
          for (const shape of shapes) {
            if (!insideShape(shape, x, y)) continue;
            const sourceAlpha = shape.opacity;
            const remaining = 1 - sourceAlpha;
            sr = shape.color.r * sourceAlpha + sr * remaining;
            sg = shape.color.g * sourceAlpha + sg * remaining;
            sb = shape.color.b * sourceAlpha + sb * remaining;
            sa = sourceAlpha + sa * remaining;
          }
          red += sr;
          green += sg;
          blue += sb;
          alpha += sa;
        }
      }
      red /= sampleCount;
      green /= sampleCount;
      blue /= sampleCount;
      alpha /= sampleCount;
      const offset = (py * size + px) * 4;
      pixels[offset] = alpha > 0 ? Math.round((red / alpha) * 255) : 0;
      pixels[offset + 1] = alpha > 0 ? Math.round((green / alpha) * 255) : 0;
      pixels[offset + 2] = alpha > 0 ? Math.round((blue / alpha) * 255) : 0;
      pixels[offset + 3] = Math.round(alpha * 255);
    }
  }
  return pixels;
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

const encodePng = (pixels: Buffer, size: number): Buffer => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = size * 4;
  const raw = Buffer.alloc(size * (stride + 1));
  for (let y = 0; y < size; y++) {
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

/** icon.svg を指定サイズの RGBA PNG へ変換する。時刻・乱数・外部工具を使わない。 */
export const renderIcon = (svg: string, size: number): Buffer => {
  if (!Number.isInteger(size) || size <= 0 || size > 1024) throw new Error("rinka icons: sizeは1〜1024の整数であること");
  return encodePng(rasterize(svg, size), size);
};

export const buildIconFiles = (rootDir: string): string[] => {
  const svg = readFileSync(join(rootDir, "extension", "icons", "icon.svg"), "utf8");
  const written: string[] = [];
  for (const size of PNG_SIZES) {
    const relative = join("extension", "icons", `icon-${size}.png`);
    const path = join(rootDir, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, renderIcon(svg, size));
    written.push(relative);
  }
  for (const size of [32, 64]) {
    const relative = join("store", "icons", `icon-${size}.png`);
    const path = join(rootDir, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, renderIcon(svg, size));
    written.push(relative);
  }
  return written;
};

const invokedDirectly = process.argv[1] === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  for (const path of buildIconFiles(rootDir)) console.log(`rinka icons: ${path}`);
}
