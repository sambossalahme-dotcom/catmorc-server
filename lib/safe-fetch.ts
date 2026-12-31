import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const MAX_BYTES = 200_000;

function ipv4Private(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function decodeIpv4MappedHex(host: string): string | null {
  const lower = host.toLowerCase().replace(/^\[|\]$/g, "");
  const match = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!match) return null;
  const hi = Number.parseInt(match[1], 16);
  const lo = Number.parseInt(match[2], 16);
  if (!Number.isFinite(hi) || !Number.isFinite(lo)) return null;
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

export function ipPrivate(ip: string): boolean {
  const raw = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!raw) return true;
  if (raw === "::1" || raw === "0:0:0:0:0:0:0:1") return true;
  const mappedDotted = raw.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mappedDotted) return ipv4Private(mappedDotted[1]);
  const mappedHex = decodeIpv4MappedHex(raw);
  if (mappedHex) return ipv4Private(mappedHex);
  if (raw.includes(":")) {
    return (
      raw === "::" ||
      raw.startsWith("fc") ||
      raw.startsWith("fd") ||
      raw.startsWith("fe80") ||
      raw.startsWith("::ffff:")
    );
  }
  return ipv4Private(raw);
}

export async function assertPublicUrl(raw: string): Promise<URL> {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("الرابط غير مدعوم");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new Error("عنوان داخلي مرفوض");
  }
  if (isIP(host) || host.includes(":")) {
    if (ipPrivate(host)) throw new Error("عنوان داخلي مرفوض");
    return url;
  }
  const records = await lookup(host, { all: true });
  if (records.length === 0 || records.some((record) => ipPrivate(record.address))) {
    throw new Error("عنوان داخلي مرفوض");
  }
  return url;
}

async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.subarray(0, maxBytes);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      chunks.push(value.subarray(0, Math.max(0, maxBytes - (total - value.byteLength))));
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      break;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

export async function safeFetch(
  raw: string,
  init: RequestInit & { timeoutMs?: number; maxBytes?: number } = {},
): Promise<{ status: number; text: string; ms: number; contentType: string }> {
  const started = Date.now();
  let current = raw;
  const timeoutMs = init.timeoutMs ?? 6000;
  const maxBytes = init.maxBytes ?? MAX_BYTES;
  const method = (init.method ?? "GET").toUpperCase();
  for (let hop = 0; hop < 3; hop += 1) {
    const url = await assertPublicUrl(current);
    const response = await fetch(url, {
      method,
      headers: init.headers,
      body: init.body,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status >= 300 && response.status < 400) {
      if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") {
        throw new Error("إعادة توجيه مرفوضة لهذا الإجراء");
      }
      const location = response.headers.get("location");
      if (!location) throw new Error("إعادة توجيه ناقصة");
      current = new URL(location, url).toString();
      continue;
    }
    const buffer = await readCapped(response, maxBytes);
    return {
      status: response.status,
      text: buffer.toString("utf8"),
      ms: Date.now() - started,
      contentType: response.headers.get("content-type") || "",
    };
  }
  throw new Error("تحويلات كثيرة");
}

export function readableText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 6000);
}
