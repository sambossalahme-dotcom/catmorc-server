import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const FETCH_MS = 3000;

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

function ipPrivate(ip: string): boolean {
  if (ip.includes(":")) {
    const lower = ip.toLowerCase();
    return lower === "::1" || lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80");
  }
  return ipv4Private(ip);
}

async function assertPublicHost(hostname: string): Promise<void> {
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    throw new Error("blocked host");
  }
  if (isIP(hostname)) {
    if (ipPrivate(hostname)) throw new Error("blocked host");
    return;
  }
  const records = await lookup(hostname, { all: true });
  if (records.length === 0 || records.some((record) => ipPrivate(record.address))) {
    throw new Error("blocked host");
  }
}

function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const match = url.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
  if (!match || !match[2]) return null;
  const mimeType = match[1] || "image/jpeg";
  if (!mimeType.startsWith("image/")) return null;
  return { mimeType, data: match[3] };
}

async function fetchImage(url: string): Promise<{ mimeType: string; data: string }> {
  let current = url;
  for (let hop = 0; hop < 3; hop += 1) {
    const parsed = new URL(current);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("unsupported image url");
    }
    await assertPublicHost(parsed.hostname);
    const response = await fetch(parsed, {
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_MS),
      headers: { accept: "image/*" },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error("bad redirect");
      current = new URL(location, parsed).toString();
      continue;
    }
    if (!response.ok) throw new Error("image fetch failed");
    const mimeType = (response.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
    if (!mimeType.startsWith("image/")) throw new Error("not an image");
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength === 0 || buffer.byteLength > MAX_IMAGE_BYTES) {
      throw new Error("image too large");
    }
    return { mimeType, data: buffer.toString("base64") };
  }
  throw new Error("too many redirects");
}

export async function imagePart(url: string): Promise<Record<string, unknown> | null> {
  try {
    const dataUrl = parseDataUrl(url);
    const image = dataUrl ?? (await fetchImage(url));
    if (image.data.length > MAX_IMAGE_BYTES * 2) return null;
    return { inlineData: { mimeType: image.mimeType, data: image.data } };
  } catch {
    return { text: "[تعذر قراءة الصورة]" };
  }
}
