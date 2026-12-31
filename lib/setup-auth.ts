import { cookies } from "next/headers";
import { PASSWORD_MAX_FAILURES, PASSWORD_WINDOW_MS, SESSION_COOKIE, SESSION_TTL_MS } from "./constants";
import { randomToken, safeEqual, sha256Hex } from "./crypto";
import { sql } from "./db";
import { getSessionSecret } from "./settings";

const published = (process.env.CURSOR_APP_ID?.trim() ?? "") !== "";

export function setupPassword(): string {
  const fromEnv = process.env.CATMORC_SETUP_PASSWORD?.trim() ?? "";
  if (fromEnv !== "") return fromEnv;
  if (published) return "";
  // Local preview only. The published host always sets CURSOR_APP_ID and never uses this.
  return process.env.CATMORC_LOCAL_SETUP_PASSWORD?.trim() || "local-preview-only";
}

export function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwarded) return forwarded.slice(0, 128);
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp.slice(0, 128);
  return "unknown";
}

export function sameOriginWrite(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site === "same-origin" || site === "none") return true;
  if (site) return false;
  // Published hosts rewrite Host, so Origin cannot be compared to request.url.
  // When Sec-Fetch-Site is missing, require a present Origin and rely on SameSite cookies.
  const origin = request.headers.get("origin");
  return Boolean(origin && origin !== "null");
}

export async function passwordRateLimited(ip: string): Promise<boolean> {
  const since = new Date(Date.now() - PASSWORD_WINDOW_MS).toISOString();
  const rows = await sql<{ n: string | number }>(
    `select count(*)::int as n
     from password_attempts
     where ip = $1 and success = false and attempted_at >= $2`,
    [ip, since],
  );
  if (Number(rows[0]?.n ?? 0) >= PASSWORD_MAX_FAILURES) return true;
  const globalRows = await sql<{ n: string | number }>(
    `select count(*)::int as n
     from password_attempts
     where success = false and attempted_at >= $1`,
    [since],
  );
  return Number(globalRows[0]?.n ?? 0) >= PASSWORD_MAX_FAILURES * 4;
}

export async function recordPasswordAttempt(ip: string, success: boolean): Promise<void> {
  await sql("insert into password_attempts (ip, success) values ($1, $2)", [ip, success]);
}

export function passwordMatches(provided: string): boolean {
  const expected = setupPassword();
  if (expected === "" || provided === "") return false;
  return safeEqual(provided, expected);
}

export async function createSetupSession(): Promise<string> {
  await getSessionSecret();
  const token = randomToken(32);
  const expires = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await sql("insert into setup_sessions (token_hash, expires_at) values ($1, $2)", [
    sha256Hex(token),
    expires,
  ]);
  await sql("delete from setup_sessions where expires_at < now()");
  return token;
}

export async function sessionValid(token: string | undefined): Promise<boolean> {
  if (!token) return false;
  const rows = await sql<{ token_hash: string }>(
    "select token_hash from setup_sessions where token_hash = $1 and expires_at > now()",
    [sha256Hex(token)],
  );
  return Boolean(rows[0]);
}

export async function readSetupCookie(): Promise<string | undefined> {
  const store = await cookies();
  return store.get(SESSION_COOKIE)?.value;
}

export function sessionCookie(token: string, request: Request): string {
  const secure = new URL(request.url).protocol === "https:" || published;
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(request: Request): string {
  const secure = new URL(request.url).protocol === "https:" || published;
  const parts = [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}
