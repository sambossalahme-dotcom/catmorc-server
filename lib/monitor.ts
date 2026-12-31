import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import jpeg from "jpeg-js";
import { decodeImage, downscale } from "./phone-image";
import { assertPublicUrl } from "./safe-fetch";

const MAX_ENTRIES = 40;
const TTL_MS = 6 * 60 * 60 * 1000;
const MAX_IMAGE_BYTES = 4_000_000;

export type MonitorImage = {
  source: "data" | "http";
  mime: string;
  bytes: number;
  width: number;
  height: number;
  thumb: string;
};

export type MonitorEntry = {
  id: string;
  at: string;
  model: string;
  stream: boolean;
  request: Record<string, unknown>;
  trace: Record<string, unknown>;
  response: Record<string, unknown>;
};

type Trace = {
  bots: string[];
  departments: string[];
  screenTools: unknown;
  geometry: unknown;
  eye: unknown;
  decision: string;
  gemini: Array<Record<string, unknown>>;
};

const entries: MonitorEntry[] = [];
const pendingImages = new Map<string, Array<{ source: "data" | "http"; mime: string; bytes: number; payload: string }>>();
const traceStore = new AsyncLocalStorage<Trace>();

function scrub(text: string): string {
  return text
    .replace(/cm-[0-9a-f]{32}/gi, "[redacted]")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[redacted]");
}

function clip(text: string, max: number): string {
  const clean = scrub(text);
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function dropExpired() {
  const cutoff = Date.now() - TTL_MS;
  while (entries.length > 0 && Date.parse(entries[0].at) < cutoff) {
    const old = entries.shift();
    if (old) pendingImages.delete(old.id);
  }
  while (entries.length > MAX_ENTRIES) {
    const old = entries.shift();
    if (old) pendingImages.delete(old.id);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return null;
}

function collectImages(value: unknown, out: Array<{ source: "data" | "http"; mime: string; bytes: number; payload: string }>) {
  if (typeof value === "string") {
    const data = value.match(/data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/);
    if (data) {
      const bytes = Math.floor((data[2].length * 3) / 4);
      out.push({ source: "data", mime: data[1], bytes, payload: data[2] });
    }
    const http = value.match(/https?:\/\/[^\s"'\\]+/i);
    if (http && /\.(png|jpe?g|webp|gif)(\?|$)/i.test(http[0])) {
      out.push({ source: "http", mime: "", bytes: 0, payload: http[0].slice(0, 500) });
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectImages(item, out);
    return;
  }
  const record = asRecord(value);
  if (!record) return;
  for (const nested of Object.values(record)) collectImages(nested, out);
}

function summarizeMessages(messages: unknown): unknown[] {
  if (!Array.isArray(messages)) return [];
  return messages.slice(-30).map((message) => {
    const record = asRecord(message) ?? {};
    const content = record.content;
    let text = "";
    if (typeof content === "string") text = content.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, "[image]");
    else if (content != null) text = JSON.stringify(content).replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, "[image]");
    const toolCalls = Array.isArray(record.tool_calls)
      ? record.tool_calls.map((call) => {
          const item = asRecord(call);
          const fn = item ? asRecord(item.function) : null;
          return { name: typeof fn?.name === "string" ? fn.name : "", arguments: clip(typeof fn?.arguments === "string" ? fn.arguments : JSON.stringify(fn?.arguments ?? {}), 4000) };
        })
      : [];
    return {
      role: typeof record.role === "string" ? record.role : "",
      text: clip(text, record.role === "tool" ? 4000 : 2000),
      tool_calls: toolCalls,
      tool_call_id: typeof record.tool_call_id === "string" ? record.tool_call_id : "",
      name: typeof record.name === "string" ? record.name : "",
    };
  });
}

function summarizeTools(tools: unknown): unknown[] {
  if (!Array.isArray(tools)) return [];
  return tools.map((tool) => {
    const record = asRecord(tool) ?? {};
    const fn = asRecord(record.function) ?? record;
    return {
      name: typeof fn.name === "string" ? fn.name : "",
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: fn.parameters ?? {},
    };
  });
}

export function beginMonitor(): void {
  traceStore.enterWith({ bots: [], departments: [], screenTools: null, geometry: null, eye: null, decision: "", gemini: [] });
}

export function noteMonitor(field: "bots" | "departments", value: string): void {
  const trace = traceStore.getStore();
  if (!trace || trace[field].includes(value)) return;
  trace[field].push(value);
}

export function noteMonitorDecision(text: string): void {
  const trace = traceStore.getStore();
  if (trace) trace.decision = clip(text, 400);
}

export function noteMonitorDetail(field: "screenTools" | "geometry" | "eye", value: unknown): void {
  const trace = traceStore.getStore();
  if (trace) trace[field] = value;
}

export function noteMonitorGemini(model: string, latencyMs: number, status: number | string, error: string): void {
  const trace = traceStore.getStore();
  if (!trace) return;
  trace.gemini.push({ model, latency_ms: latencyMs, status, error: clip(error, 300) });
}

export function snapshotMonitorTrace(): Record<string, unknown> {
  const trace = traceStore.getStore();
  return {
    bots: trace?.bots ?? [],
    departments: trace?.departments ?? [],
    screenTools: trace?.screenTools ?? null,
    geometry: trace?.geometry ?? null,
    eye: trace?.eye ?? null,
    decision: trace?.decision ?? "",
    gemini: trace?.gemini ?? [],
  };
}

export function recordMonitor(
  body: Record<string, unknown>,
  stream: boolean,
  response: { text: string; toolCalls: Array<{ function: { name: string; arguments: string } }> },
  trace: Record<string, unknown> = snapshotMonitorTrace(),
): string {
  dropExpired();
  const id = randomBytes(8).toString("hex");
  const images: Array<{ source: "data" | "http"; mime: string; bytes: number; payload: string }> = [];
  collectImages(body.messages, images);
  const entry: MonitorEntry = {
    id,
    at: new Date().toISOString(),
    model: typeof body.model === "string" ? body.model : "",
    stream,
    request: {
      tools: summarizeTools(body.tools),
      messages: summarizeMessages(body.messages),
      images: images.map((image) => ({ source: image.source, mime: image.mime, bytes: image.bytes, width: 0, height: 0, thumb: "" })),
    },
    trace,
    response: {
      text: clip(response.text || "", 2000),
      tool_calls: response.toolCalls.map((call) => ({ name: call.function.name, arguments: clip(call.function.arguments, 4000) })),
    },
  };
  entries.push(entry);
  pendingImages.set(id, images.slice(0, 4));
  dropExpired();
  return id;
}

function attachThumb(image: MonitorImage, buffer: Buffer, mime: string) {
  image.mime = mime || image.mime;
  image.bytes = buffer.length;
  if (buffer.length > MAX_IMAGE_BYTES) return;
  const raster = decodeImage(buffer);
  if (!raster) return;
  image.width = raster.width;
  image.height = raster.height;
  const small = downscale(raster, 512);
  const encoded = jpeg.encode({ data: Buffer.from(small.data), width: small.width, height: small.height }, 60);
  image.thumb = encoded.data.toString("base64");
}

export function scheduleMonitorImages(_id: string): void {
  // Thumbnails are built when the monitor is read, so chat replies stay unblocked.
}

async function fillImages(id: string) {
  const entry = entries.find((item) => item.id === id);
  const pending = pendingImages.get(id);
  if (!entry || !pending) return;
  const images = Array.isArray(entry.request.images) ? entry.request.images as MonitorImage[] : [];
  for (let i = 0; i < pending.length; i += 1) {
    const item = pending[i];
    const image = images[i];
    if (!image) continue;
    try {
      if (item.source === "data") {
        attachThumb(image, Buffer.from(item.payload, "base64"), item.mime);
      } else {
        const url = await assertPublicUrl(item.payload);
        const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(4000) });
        if (!response.ok) continue;
        const mime = (response.headers.get("content-type") || "").split(";")[0].trim();
        const buffer = Buffer.from(await response.arrayBuffer());
        attachThumb(image, buffer, mime);
      }
    } catch {
      // Observation must not affect chat.
    }
  }
  pendingImages.delete(id);
}

export async function listMonitor(limit: number): Promise<MonitorEntry[]> {
  dropExpired();
  const count = Math.max(1, Math.min(MAX_ENTRIES, limit));
  const selected = entries.slice(-count).reverse();
  for (const entry of selected) await fillImages(entry.id);
  return selected;
}

export async function getMonitor(id: string): Promise<MonitorEntry | null> {
  dropExpired();
  const entry = entries.find((item) => item.id === id) ?? null;
  if (entry) await fillImages(entry.id);
  return entry;
}
