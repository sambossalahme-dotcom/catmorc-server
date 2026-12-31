import { sql } from "./db";
import { scopedKey } from "./session-key";
import type { EyeMap } from "./browser-eye";
import type { BrowserStep } from "./browser-hands";

export type BrowserSession = {
  plan: BrowserStep[];
  index: number;
  retries: number;
  pending: { action: string; text: string; callId: string; elementId: string } | null;
  failedIds: string[];
  lastMap: EyeMap | null;
  lastReport: string;
};

const memory = new Map<string, { state: BrowserSession; updated: number }>();
const TTL_MS = 30 * 60 * 1000;

export function emptySession(): BrowserSession {
  return { plan: [], index: 0, retries: 0, pending: null, failedIds: [], lastMap: null, lastReport: "" };
}

export async function browserSessionKey(messages: unknown, outgoingCallId = ""): Promise<string> {
  return scopedKey("browser", messages, outgoingCallId);
}

function fresh(state: BrowserSession | null, updated: number): BrowserSession | null {
  if (!state || Date.now() - updated > TTL_MS) return null;
  return state;
}

export async function loadBrowserSession(key: string): Promise<BrowserSession> {
  const cached = memory.get(key);
  if (cached && Date.now() - cached.updated <= TTL_MS) return cached.state;
  try {
    await sql("delete from browser_sessions where updated_at < now() - interval '30 minutes'");
    const rows = await sql<{ state: BrowserSession; updated_at: string }>(
      "select state, updated_at from browser_sessions where session_key = $1",
      [key],
    );
    const row = rows[0];
    const state = row ? fresh(row.state, Date.parse(row.updated_at) || Date.now()) : null;
    if (state) {
      memory.set(key, { state, updated: Date.now() });
      return state;
    }
  } catch {
    // Memory still lets one process continue the current step.
  }
  return emptySession();
}

export async function saveBrowserSession(key: string, state: BrowserSession): Promise<void> {
  memory.set(key, { state, updated: Date.now() });
  try {
    await sql(
      `insert into browser_sessions (session_key, state, updated_at)
       values ($1, $2::jsonb, now())
       on conflict (session_key) do update set state = excluded.state, updated_at = now()`,
      [key, JSON.stringify(state)],
    );
  } catch {
    // The in-memory copy is enough until the next cold start.
  }
}
