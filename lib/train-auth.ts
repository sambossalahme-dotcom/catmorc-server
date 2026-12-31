import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { authorizeBridge } from "./bridge-auth";
import { clientAddress } from "./rate-limit";
import { httpError } from "./bridge-storage-types";
import { statusOf } from "./bridge-http";

export const TRAIN_COOKIE = "catmorc_train_session";
export const TRAIN_UNSET_MESSAGE = "لم تُضبط كلمة السر بعد";
const MAX_AGE = 180 * 24 * 60 * 60;
const WINDOW_MS = 15 * 60 * 1000;
const CLIENT_MAX = 5;
const GLOBAL_MAX = 30;

type Attempt = { count: number; reset: number };
const state = globalThis as unknown as {
  catmorcTrainAttempts?: Map<string, Attempt>;
  catmorcTrainSecret?: { fingerprint: string; key: Buffer };
};

function password(): string {
  const value = process.env.TRAIN_PASSWORD ?? "";
  return value.trim() ? value : "";
}

export function trainConfigured(): boolean {
  return password() !== "";
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function equal(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

function signingKey(): Buffer {
  const p = password();
  const fingerprint = digest(p).toString("hex");
  if (state.catmorcTrainSecret?.fingerprint !== fingerprint) {
    state.catmorcTrainSecret = {
      fingerprint,
      key: scryptSync(p, "catmorc-train-session-signing-v1", 32),
    };
  }
  return state.catmorcTrainSecret.key;
}

function sign(payload: string): string {
  return createHmac("sha256", signingKey()).update(payload).digest("base64url");
}

export function json(data: unknown, status = 200, extra?: Record<string, string>): Response {
  return Response.json(data, { status, headers: { "cache-control": "no-store", ...extra } });
}

function cookie(request: Request, value: string, maxAge: number): string {
  const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const secure = forwarded === "https" || new URL(request.url).protocol === "https:";
  return [
    TRAIN_COOKIE + "=" + value,
    "Path=/",
    "Max-Age=" + maxAge,
    "Expires=" + new Date(maxAge ? Date.now() + maxAge * 1000 : 0).toUTCString(),
    "HttpOnly",
    "SameSite=Strict",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

export function hasTrainSession(request: Request, now = Date.now()): boolean {
  if (!trainConfigured()) return false;
  const raw = request.headers.get("cookie") || "";
  let token = "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === TRAIN_COOKIE) token = part.slice(i + 1).trim();
  }
  if (!token || token.length > 512) return false;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return false;
  const payload = parts.slice(0, 3).join(".");
  if (!equal(parts[3], sign(payload))) return false;
  const expires = Number(parts[1]);
  return Number.isFinite(expires) && expires > now;
}

function attempts(): Map<string, Attempt> {
  return (state.catmorcTrainAttempts ??= new Map());
}

function current(key: string, now: number): Attempt | undefined {
  const map = attempts();
  const item = map.get(key);
  if (item && item.reset <= now) {
    map.delete(key);
    return undefined;
  }
  return item;
}

export async function readJson(request: Request): Promise<Record<string, unknown>> {
  const type = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") throw httpError("نوع الطلب غير مدعوم", 415);
  const text = await request.text();
  if (text.length > 100_000) throw httpError("الطلب كبير جداً", 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw httpError("طلب غير صالح", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError("طلب غير صالح", 400);
  return body as Record<string, unknown>;
}

export function checkOrigin(request: Request): void {
  if (authorizeBridge(request)) return;
  if (request.headers.get("sec-fetch-site") === "cross-site") throw httpError("طلب غير مسموح", 403);
  const origin = request.headers.get("origin");
  if (!origin) return;
  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    throw httpError("طلب غير مسموح", 403);
  }
  const allowed = [
    new URL(request.url).host,
    request.headers.get("host") || "",
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || "",
  ].filter(Boolean).map((h) => h.toLowerCase());
  if (!allowed.includes(host)) throw httpError("طلب غير مسموح", 403);
}

export async function login(request: Request): Promise<Response> {
  checkOrigin(request);
  const body = await readJson(request);
  if (!trainConfigured()) return json({ error: TRAIN_UNSET_MESSAGE }, 503);

  const now = Date.now();
  const client = "client:" + clientAddress(request);
  const global = "global";
  const c = current(client, now);
  const g = current(global, now);
  const blocked = [c && c.count >= CLIENT_MAX ? c : undefined, g && g.count >= GLOBAL_MAX ? g : undefined]
    .filter((x): x is Attempt => Boolean(x));
  if (blocked.length) {
    const wait = Math.max(1, Math.ceil((Math.max(...blocked.map((x) => x.reset)) - now) / 1000));
    return json(
      { error: "محاولات خاطئة كثيرة. حاول مرة أخرى بعد " + Math.ceil(wait / 60) + " دقيقة." },
      429,
      { "retry-after": String(wait) },
    );
  }

  const supplied = typeof body.password === "string" ? body.password : "";
  if (!equal(supplied, password())) {
    const map = attempts();
    for (const [key, value] of map) if (value.reset <= now) map.delete(key);
    for (const key of [client, global]) {
      const item = map.get(key);
      if (item) item.count += 1;
      else map.set(key, { count: 1, reset: now + WINDOW_MS });
    }
    return json({ error: "كلمة السر غير صحيحة" }, 401);
  }

  attempts().delete(client);
  const payload = ["v1", String(now + MAX_AGE * 1000), randomBytes(16).toString("base64url")].join(".");
  return json({ ok: true }, 200, { "set-cookie": cookie(request, payload + "." + sign(payload), MAX_AGE) });
}

export function logout(request: Request): Response {
  checkOrigin(request);
  return json({ ok: true }, 200, { "set-cookie": cookie(request, "", 0) });
}

export function requireTrain(request: Request, mutation = false): Response | null {
  if (mutation) checkOrigin(request);
  if (!trainConfigured()) return json({ error: TRAIN_UNSET_MESSAGE }, 503);
  if (authorizeBridge(request) || hasTrainSession(request)) return null;
  return json({ error: "أدخل كلمة السر أولاً" }, 401);
}

export function trainError(error: unknown): Response {
  const status = statusOf(error);
  if (status >= 500) {
    console.error("train request failed:", error instanceof Error ? error.message : "unknown");
    return json({ error: "تعذّر الاتصال بالتخزين. حاول مرة أخرى." }, status);
  }
  return json({ error: error instanceof Error ? error.message : "طلب غير صالح" }, status);
}
