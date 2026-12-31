import { sql } from "./db";
import { takeLimit } from "./rate-limit";
import { requestClient } from "./session-key";

/** Soft awareness of Gemini Flash-Lite free-tier style budget. */
export const GEMINI_DAILY_CAP = 500;
/** Prefer Gemma after this many head calls/min (Google free-tier ballpark). */
export const GEMINI_RPM = 15;

const dayCounts = new Map<string, number>();

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function dayCount(): number {
  return dayCounts.get(today()) ?? 0;
}

function bumpDay(): void {
  const day = today();
  dayCounts.set(day, dayCount() + 1);
}

/**
 * True when we should still try the Gemini head.
 * Daily cap is hard; RPM is soft preference (exhausted → caller falls back to Gemma).
 * Do not double-throttle with a second global 15/min that starves every client.
 */
export function allowGeminiHead(): boolean {
  if (dayCount() >= GEMINI_DAILY_CAP) return false;
  // Per-client soft RPM. A separate higher global ceiling avoids one noisy client
  // locking the whole app, while still shedding load toward Gemma under burst.
  if (!takeLimit(`gemini-rpm:${requestClient()}`, GEMINI_RPM, 60_000)) return false;
  if (!takeLimit("gemini-rpm", 120, 60_000)) return false;
  return true;
}

/** Gemma / non-head models: separate client cap (must stay usable when Gemini is shed). */
export function allowDeputyRequest(): boolean {
  return takeLimit(`deputy:${requestClient()}`, 90, 60_000);
}

/** @deprecated Prefer allowGeminiHead / allowDeputyRequest. */
export function allowGeminiRequest(): boolean {
  return allowGeminiHead() || allowDeputyRequest();
}

export async function countGeminiRequest(): Promise<void> {
  bumpDay();
  const day = today();
  await sql(
    `insert into gemini_usage (day, requests) values ($1, 1)
     on conflict (day) do update set requests = gemini_usage.requests + 1`,
    [day],
  );
}

export async function geminiRequestsToday(): Promise<number> {
  const rows = await sql<{ requests: number }>(
    "select requests from gemini_usage where day = $1",
    [today()],
  );
  const db = Number(rows[0]?.requests ?? 0);
  const mem = dayCount();
  if (db > mem) dayCounts.set(today(), db);
  return Math.max(db, mem);
}

/** Test helper: force the in-memory daily counter. */
export function setGeminiDayCountForTests(count: number): void {
  dayCounts.set(today(), count);
}
