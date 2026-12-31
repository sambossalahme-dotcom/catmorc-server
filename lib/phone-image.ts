import jpeg from "jpeg-js";
import { PNG } from "pngjs";

export type Raster = { width: number; height: number; data: Uint8Array };

export type BlobHit = {
  color: string;
  area: number;
  x: number;
  y: number;
};

const COLORS: Record<string, (h: number, s: number, v: number) => boolean> = {
  red: (h, s, v) => (h <= 15 || h >= 345) && s >= 0.45 && v >= 0.28,
  orange: (h, s, v) => h > 15 && h <= 40 && s >= 0.45 && v >= 0.28,
  yellow: (h, s, v) => h > 40 && h <= 70 && s >= 0.4 && v >= 0.35,
  green: (h, s, v) => h > 70 && h <= 165 && s >= 0.35 && v >= 0.25,
  blue: (h, s, v) => h > 190 && h <= 260 && s >= 0.35 && v >= 0.25,
  purple: (h, s, v) => h > 270 && h <= 330 && s >= 0.35 && v >= 0.25,
  white: (_h, s, v) => s <= 0.18 && v >= 0.86,
  black: (_h, _s, v) => v <= 0.16,
};

export function decodeImage(buffer: Buffer): Raster | null {
  try {
    if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50) {
      const png = PNG.sync.read(buffer);
      return { width: png.width, height: png.height, data: png.data };
    }
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8) {
      const raw = jpeg.decode(buffer, { useTArray: true, formatAsRGBA: true });
      return { width: raw.width, height: raw.height, data: raw.data };
    }
  } catch {
    return null;
  }
  return null;
}

export function decodeDataUrl(url: string): Raster | null {
  const match = url.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) return null;
  return decodeImage(Buffer.from(match[2].replace(/\s+/g, ""), "base64"));
}

export function downscale(src: Raster, maxWidth: number): Raster {
  if (src.width <= maxWidth) return src;
  const width = maxWidth;
  const height = Math.max(1, Math.round((src.height * maxWidth) / src.width));
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const sy = Math.min(src.height - 1, Math.floor((y * src.height) / height));
    for (let x = 0; x < width; x += 1) {
      const sx = Math.min(src.width - 1, Math.floor((x * src.width) / width));
      const si = (sy * src.width + sx) * 4;
      const di = (y * width + x) * 4;
      data[di] = src.data[si];
      data[di + 1] = src.data[si + 1];
      data[di + 2] = src.data[si + 2];
      data[di + 3] = src.data[si + 3];
    }
  }
  return { width, height, data };
}

function hsvAt(data: Uint8Array, index: number): [number, number, number] {
  const r = data[index] / 255;
  const g = data[index + 1] / 255;
  const b = data[index + 2] / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let h = 0;
  if (delta !== 0) {
    if (max === r) h = 60 * (((g - b) / delta) % 6);
    else if (max === g) h = 60 * ((b - r) / delta + 2);
    else h = 60 * ((r - g) / delta + 4);
  }
  if (h < 0) h += 360;
  const s = max === 0 ? 0 : delta / max;
  return [h, s, max];
}

export function findColorBlobs(src: Raster, color: string, scaleX: number, scaleY: number): BlobHit[] {
  const test = COLORS[color] ?? COLORS.red;
  const seen = new Uint8Array(src.width * src.height);
  const blobs: BlobHit[] = [];
  const stack: number[] = [];
  for (let y = 0; y < src.height; y += 1) {
    for (let x = 0; x < src.width; x += 1) {
      const start = y * src.width + x;
      if (seen[start]) continue;
      const [h, s, v] = hsvAt(src.data, start * 4);
      if (!test(h, s, v)) {
        seen[start] = 1;
        continue;
      }
      let area = 0;
      let sumX = 0;
      let sumY = 0;
      stack.push(start);
      seen[start] = 1;
      while (stack.length > 0) {
        const idx = stack.pop() as number;
        const cx = idx % src.width;
        const cy = (idx - cx) / src.width;
        area += 1;
        sumX += cx;
        sumY += cy;
        const neighbors = [idx - 1, idx + 1, idx - src.width, idx + src.width];
        for (const next of neighbors) {
          if (next < 0 || next >= seen.length || seen[next]) continue;
          const nx = next % src.width;
          if (Math.abs(nx - cx) > 1) continue;
          const [nh, ns, nv] = hsvAt(src.data, next * 4);
          if (!test(nh, ns, nv)) {
            seen[next] = 1;
            continue;
          }
          seen[next] = 1;
          stack.push(next);
        }
      }
      if (area >= 6) {
        blobs.push({
          color,
          area,
          x: Math.round((sumX / area) * scaleX),
          y: Math.round((sumY / area) * scaleY),
        });
      }
    }
  }
  blobs.sort((a, b) => b.area - a.area);
  return blobs.slice(0, 8);
}

export function dominantColors(src: Raster): string[] {
  const counts = new Map<string, number>();
  for (let i = 0; i < src.data.length; i += 16) {
    const [h, s, v] = hsvAt(src.data, i);
    let name = "other";
    for (const [color, test] of Object.entries(COLORS)) {
      if (test(h, s, v)) {
        name = color;
        break;
      }
    }
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name]) => name);
}

export function frameChange(prev: Uint8Array | null, next: Raster): number {
  if (!prev || prev.length !== next.width * next.height) return 1;
  let diff = 0;
  for (let i = 0, p = 0; i < next.data.length; i += 4, p += 1) {
    const a = (next.data[i] + next.data[i + 1] + next.data[i + 2]) / 3;
    if (Math.abs(a - prev[p]) > 18) diff += 1;
  }
  return diff / (next.width * next.height);
}

export function grayThumb(src: Raster): Uint8Array {
  const out = new Uint8Array(src.width * src.height);
  for (let i = 0, p = 0; i < src.data.length; i += 4, p += 1) {
    out[p] = (src.data[i] + src.data[i + 1] + src.data[i + 2]) / 3;
  }
  return out;
}

export function readGrid(src: Raster, cols: number, rows: number): string[] {
  const cells: string[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const x0 = Math.floor((col * src.width) / cols);
      const x1 = Math.floor(((col + 1) * src.width) / cols);
      const y0 = Math.floor((row * src.height) / rows);
      const y1 = Math.floor(((row + 1) * src.height) / rows);
      const counts = new Map<string, number>();
      for (let y = y0; y < y1; y += 2) {
        for (let x = x0; x < x1; x += 2) {
          const [h, s, v] = hsvAt(src.data, (y * src.width + x) * 4);
          let name = "other";
          for (const [color, test] of Object.entries(COLORS)) {
            if (test(h, s, v)) {
              name = color;
              break;
            }
          }
          counts.set(name, (counts.get(name) ?? 0) + 1);
        }
      }
      const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
      cells.push(best?.[0] ?? "other");
    }
  }
  return cells;
}
