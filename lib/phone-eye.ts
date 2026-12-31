import {
  decodeDataUrl,
  dominantColors,
  downscale,
  findColorBlobs,
  frameChange,
  grayThumb,
  readGrid,
  type BlobHit,
  type Raster,
} from "./phone-image";

export type PhoneElement = {
  id: string;
  text: string;
  clickable: boolean;
  x: number;
  y: number;
  bounds: [number, number, number, number] | null;
};

export type ScreenBox = {
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
};

export type PhoneView = {
  width: number;
  height: number;
  elements: PhoneElement[];
  blobs: BlobHit[];
  colors: string[];
  grid: string[];
  change: number;
  fingerprint: string;
  hash: string;
  imageUrl: string;
  thumb: Uint8Array | null;
  raster: Raster | null;
  note: string;
  targets: ScreenBox[];
};

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Json;
  return null;
}

function clip(value: string, max: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function extractImageUrl(content: unknown): string {
  if (typeof content === "string") {
    const match = content.match(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/);
    return match ? match[0] : "";
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      const found = extractImageUrl(part);
      if (found) return found;
    }
    return "";
  }
  const record = asRecord(content);
  if (!record) return "";
  if (typeof record.url === "string" && record.url.startsWith("data:image/")) return record.url;
  const image = asRecord(record.image_url);
  if (typeof image?.url === "string") return image.url;
  if (typeof record.image_url === "string") return record.image_url;
  if (typeof record.image === "string") return record.image;
  return "";
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, "").trim();
  if (!Array.isArray(content)) {
    const record = asRecord(content);
    return record ? JSON.stringify(record) : "";
  }
  return content
    .map((part) => {
      const record = asRecord(part);
      return record && typeof record.text === "string" ? record.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function boundsOf(record: Json): [number, number, number, number] | null {
  const bounds = asRecord(record.bounds) ?? asRecord(record.rect) ?? record;
  const left = Number(bounds.left ?? bounds.x ?? bounds.x1);
  const top = Number(bounds.top ?? bounds.y ?? bounds.y1);
  const right = Number(bounds.right ?? bounds.x2);
  const bottom = Number(bounds.bottom ?? bounds.y2);
  if ([left, top, right, bottom].every(Number.isFinite) && right > left && bottom > top) {
    return [left, top, right, bottom];
  }
  const width = Number(bounds.width ?? bounds.w);
  const height = Number(bounds.height ?? bounds.h);
  if ([left, top, width, height].every(Number.isFinite) && width > 0 && height > 0) {
    return [left, top, left + width, top + height];
  }
  return null;
}

function pushElement(out: PhoneElement[], record: Json, index: number) {
  const text = clip(
    [record.text, record.label, record.contentDescription, record.name, record.desc]
      .filter((item) => typeof item === "string" && item.trim())
      .join(" "),
    60,
  );
  const bounds = boundsOf(record);
  const clickable = record.clickable === true || record.enabled !== false;
  if (!text && !bounds) return;
  const x = bounds ? Math.round((bounds[0] + bounds[2]) / 2) : Number(record.cx ?? record.centerX ?? 0);
  const y = bounds ? Math.round((bounds[1] + bounds[3]) / 2) : Number(record.cy ?? record.centerY ?? 0);
  out.push({
    id: String(record.id ?? record.viewId ?? index),
    text: text || "عنصر",
    clickable,
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    bounds,
  });
}

function walkTree(value: unknown, out: PhoneElement[], depth = 0) {
  if (depth > 8 || out.length >= 40) return;
  if (Array.isArray(value)) {
    for (const item of value) walkTree(item, out, depth + 1);
    return;
  }
  const record = asRecord(value);
  if (!record) return;
  if (record.text || record.label || record.contentDescription || record.bounds || record.clickable) {
    pushElement(out, record, out.length + 1);
  }
  for (const nested of Object.values(record)) {
    if (nested && typeof nested === "object") walkTree(nested, out, depth + 1);
  }
}

function parseTree(text: string): PhoneElement[] {
  const out: PhoneElement[] = [];
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      walkTree(JSON.parse(trimmed) as unknown, out);
    } catch {
      // Fall through to line parsing.
    }
  }
  if (out.length === 0) {
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/\[?(\d+)\]?\s*(.+?)\s*(?:@|\(|bounds?\s*[:=])\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
      if (!match) continue;
      const bounds: [number, number, number, number] = [Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6])];
      out.push({
        id: match[1],
        text: clip(match[2].replace(/[\"«»]/g, ""), 60),
        clickable: true,
        x: Math.round((bounds[0] + bounds[2]) / 2),
        y: Math.round((bounds[1] + bounds[3]) / 2),
        bounds,
      });
    }
  }
  return out.slice(0, 40);
}

function refineBlob(raster: Raster, blob: BlobHit): BlobHit {
  const radius = 64;
  const x0 = Math.max(0, blob.x - radius);
  const x1 = Math.min(raster.width - 1, blob.x + radius);
  const y0 = Math.max(0, blob.y - radius);
  const y1 = Math.min(raster.height - 1, blob.y + radius);
  let count = 0;
  let sumX = 0;
  let sumY = 0;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const i = (y * raster.width + x) * 4;
      const r = raster.data[i];
      const g = raster.data[i + 1];
      const b = raster.data[i + 2];
      const match =
        blob.color === "red" ? r > 150 && r > g * 1.4 && r > b * 1.4
        : blob.color === "green" ? g > 140 && g > r * 1.3 && g > b * 1.3
        : blob.color === "blue" ? b > 140 && b > r * 1.3 && b > g * 1.3
        : r > 150 && g > 150 && b < 120;
      if (!match) continue;
      count += 1;
      sumX += x;
      sumY += y;
    }
  }
  if (count < 8) return blob;
  return { ...blob, x: Math.round(sumX / count), y: Math.round(sumY / count) };
}

export function readScreen(content: unknown, previousThumb: Uint8Array | null, wantGrid = false): PhoneView {
  const imageUrl = extractImageUrl(content);
  const elements = parseTree(textOf(content));
  let width = 720;
  let height = 1600;
  let blobs: BlobHit[] = [];
  let colors: string[] = [];
  let grid: string[] = [];
  let change = 1;
  let thumb: Uint8Array | null = null;
  let hash = "none";
  let raster: Raster | null = imageUrl ? decodeDataUrl(imageUrl) : null;
  if (raster) {
    width = raster.width;
    height = raster.height;
    const small = downscale(raster, 180);
    const scaleX = width / small.width;
    const scaleY = height / small.height;
    colors = dominantColors(small);
    blobs = [
      ...findColorBlobs(small, "red", scaleX, scaleY),
      ...findColorBlobs(small, "green", scaleX, scaleY),
      ...findColorBlobs(small, "blue", scaleX, scaleY),
      ...findColorBlobs(small, "yellow", scaleX, scaleY),
    ]
      .sort((a, b) => b.area - a.area)
      .slice(0, 8)
      .map((blob) => refineBlob(raster as Raster, blob));
    if (wantGrid) grid = readGrid(small, 4, 4);
    thumb = grayThumb(small);
    hash = perceptualHash(small);
    change = frameChange(previousThumb, small);
  }
  const fingerprint = [
    width,
    height,
    elements.map((item) => `${item.id}:${item.text}:${item.x},${item.y}`).join("|"),
    blobs.map((item) => `${item.color}:${item.x},${item.y}`).join("|"),
  ].join("#");
  const note = clip(textOf(content).replace(/device\s*[:=]\s*\d+\s*x\s*\d+/i, ""), 80);
  return { width, height, elements, blobs, colors, grid, change, fingerprint, hash, imageUrl, thumb, raster, note, targets: [] };
}

function perceptualHash(src: Raster): string {
  const size = 8;
  const values: number[] = [];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const sx = Math.min(src.width - 1, Math.floor((x * src.width) / size));
      const sy = Math.min(src.height - 1, Math.floor((y * src.height) / size));
      const i = (sy * src.width + sx) * 4;
      values.push((src.data[i] + src.data[i + 1] + src.data[i + 2]) / 3);
    }
  }
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return values.map((value) => (value >= mean ? "1" : "0")).join("");
}

export function refineBox(
  raster: Raster,
  box: ScreenBox,
  options: { maxMovePx?: number; protectEdges?: boolean } = {},
): ScreenBox {
  const edgeMargin = 12;
  const centerX = box.x + box.w / 2;
  const centerY = box.y + box.h / 2;
  if (
    options.protectEdges &&
    (centerX <= edgeMargin ||
      centerY <= edgeMargin ||
      centerX >= raster.width - edgeMargin ||
      centerY >= raster.height - edgeMargin)
  ) {
    return box;
  }
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(raster.width - 1, Math.ceil(box.x + box.w));
  const y1 = Math.min(raster.height - 1, Math.ceil(box.y + box.h));
  const edge = raster.data[(y0 * raster.width + x0) * 4];
  let minX = x1;
  let minY = y1;
  let maxX = x0;
  let maxY = y0;
  let count = 0;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const i = (y * raster.width + x) * 4;
      const delta = Math.abs(raster.data[i] - edge) + Math.abs(raster.data[i + 1] - raster.data[(y0 * raster.width + x0) * 4 + 1]) + Math.abs(raster.data[i + 2] - raster.data[(y0 * raster.width + x0) * 4 + 2]);
      if (delta < 48) continue;
      count += 1;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  if (count < 8 || maxX <= minX || maxY <= minY) return box;
  const refined = { label: box.label, x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
  const refinedCenterX = refined.x + refined.w / 2;
  const refinedCenterY = refined.y + refined.h / 2;
  const moved = Math.hypot(refinedCenterX - centerX, refinedCenterY - centerY);
  if (typeof options.maxMovePx === "number" && moved > options.maxMovePx) return box;
  if (
    options.protectEdges &&
    (refinedCenterX <= edgeMargin ||
      refinedCenterY <= edgeMargin ||
      refinedCenterX >= raster.width - edgeMargin ||
      refinedCenterY >= raster.height - edgeMargin) &&
    !(centerX <= edgeMargin || centerY <= edgeMargin || centerX >= raster.width - edgeMargin || centerY >= raster.height - edgeMargin)
  ) {
    return box;
  }
  return refined;
}

export function formatPhoneView(view: PhoneView): string {
  const elements = view.elements.slice(0, 12).map((item, index) => `${index + 1}. [${item.id}] «${item.text}» @${item.x},${item.y}`);
  const blobs = view.blobs.slice(0, 6).map((item) => `${item.color} @${item.x},${item.y} مساحة ${item.area}`);
  return [
    `الشاشة ${view.width}x${view.height}`,
    view.colors.length ? `ألوان غالبة: ${view.colors.join("، ")}` : "",
    elements.length ? `عناصر:\n${elements.join("\n")}` : "",
    blobs.length ? `بقع لون:\n${blobs.join("\n")}` : "",
    view.grid.length ? `شبكة 4x4: ${view.grid.join(",")}` : "",
    view.targets.length ? `أهداف:\n${view.targets.slice(0, 12).map((item) => `${item.label} @${Math.round(item.x + item.w / 2)},${Math.round(item.y + item.h / 2)}`).join("\n")}` : "",
    view.note ? `ملاحظة: ${view.note}` : "",
    view.hash !== "none" ? `بصمة: ${view.hash.slice(0, 16)}` : "",
    view.change < 0.01 ? "التغيير: لا فرق واضح عن الإطار السابق." : "التغيير: الشاشة اختلفت.",
  ]
    .filter(Boolean)
    .join("\n");
}

export function normalizeLabel(value: string): string {
  return value
    .toLowerCase()
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const ALIASES: Record<string, string[]> = {
  battle: ["battle", "معركه", "قتال"],
  shop: ["shop", "متجر", "سوق"],
  missions: ["missions", "mission", "مهام", "مهمات"],
  start: ["start", "ابدأ", "ابدا", "بدء"],
  close: ["close", "اغلاق", "تخطي", "skip"],
};

export function labelsMatch(have: string, wanted: string): boolean {
  const left = normalizeLabel(have);
  const right = normalizeLabel(wanted);
  if (!left || !right) return false;
  if (left === right || left.includes(right) || right.includes(left)) return true;
  return Object.values(ALIASES).some((group) => group.some((word) => left.includes(normalizeLabel(word))) && group.some((word) => right.includes(normalizeLabel(word))));
}

export function findTextTarget(view: PhoneView, target: string): PhoneElement | null {
  const wanted = target.replace(/\s+/g, " ").trim();
  if (!wanted) return null;
  return (
    view.elements.find((item) => labelsMatch(item.text, wanted)) ||
    null
  );
}

export function mapKey(view: PhoneView): string {
  return `${view.width}x${view.height}:${view.hash}`;
}

export function labelVisible(view: PhoneView, label: string): boolean {
  const wanted = label.trim();
  if (!wanted) return false;
  const needle = normalizeLabel(wanted);
  if (view.elements.some((item) => normalizeLabel(item.text).includes(needle))) return true;
  if (view.targets.some((item) => normalizeLabel(item.label).includes(needle))) return true;
  return normalizeLabel(view.note).includes(needle);
}
