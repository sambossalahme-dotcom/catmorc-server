import { sql } from "./db";
import { scopedKey } from "./session-key";
import type { Geometry } from "./phone-geometry";
import type { ScreenBox } from "./phone-eye";
import type { PhoneAction } from "./phone-hands";

export type PhonePlan = {
  goal: string;
  mode: string;
  rules: PhoneAction[];
  steps: PhoneAction[];
  stopText: string;
  stopColorGone: string;
  maxActions: number;
};

export type PhoneSession = {
  plan: PhonePlan | null;
  stepIndex: number;
  repeatLeft: number;
  actions: number;
  loops: number;
  retries: number;
  failures: number;
  geminiCalls: number;
  startedAt: number;
  pending: { action: string; fingerprint: string; x: number; y: number; color: string; expect: string } | null;
  lastReport: string;
  lastFingerprint: string;
  askedCapture: boolean;
  geometry: Geometry | null;
  maps: Record<string, ScreenBox[]>;
};

const memory = new Map<string, { state: PhoneSession; updated: number }>();
const thumbs = new Map<string, Uint8Array>();
const TTL_MS = 30 * 60 * 1000;

export function emptyPhoneSession(): PhoneSession {
  return {
    plan: null,
    stepIndex: 0,
    repeatLeft: 0,
    actions: 0,
    loops: 0,
    retries: 0,
    failures: 0,
    geminiCalls: 0,
    startedAt: 0,
    pending: null,
    lastReport: "",
    lastFingerprint: "",
    askedCapture: false,
    geometry: null,
    maps: {},
  };
}

export async function phoneSessionKey(messages: unknown, outgoingCallId = ""): Promise<string> {
  return scopedKey("phone", messages, outgoingCallId);
}

export async function loadPhoneSession(key: string): Promise<PhoneSession> {
  const cached = memory.get(key);
  if (cached && Date.now() - cached.updated <= TTL_MS) return cached.state;
  try {
    await sql("delete from phone_sessions where updated_at < now() - interval '30 minutes'");
    const rows = await sql<{ state: PhoneSession; updated_at: string }>(
      "select state, updated_at from phone_sessions where session_key = $1",
      [key],
    );
    const row = rows[0];
    if (row && Date.now() - (Date.parse(row.updated_at) || Date.now()) <= TTL_MS) {
      const state = {
        ...emptyPhoneSession(),
        ...row.state,
        maps: row.state.maps || {},
        pending: row.state.pending ? { ...row.state.pending, color: row.state.pending.color || "", expect: row.state.pending.expect || "" } : null,
      };
      memory.set(key, { state, updated: Date.now() });
      return state;
    }
  } catch {
    // Memory keeps the current process going.
  }
  return emptyPhoneSession();
}

export function loadPhoneThumb(key: string): Uint8Array | null {
  return thumbs.get(key) ?? null;
}

export function savePhoneThumb(key: string, thumb: Uint8Array | null) {
  if (thumb) thumbs.set(key, thumb);
}

export async function savePhoneSession(key: string, state: PhoneSession): Promise<void> {
  memory.set(key, { state, updated: Date.now() });
  try {
    await sql(
      `insert into phone_sessions (session_key, state, updated_at)
       values ($1, $2::jsonb, now())
       on conflict (session_key) do update set state = excluded.state, updated_at = now()`,
      [key, JSON.stringify(state)],
    );
  } catch {
    // The in-memory copy is enough until the next cold start.
  }
}

let lastStepMs = 0;
let lastGeminiCalls = 0;

export function notePhoneStep(ms: number, geminiCalls: number) {
  lastStepMs = ms;
  lastGeminiCalls = geminiCalls;
}

export function phoneStepStats() {
  return { phone_last_step_ms: lastStepMs, phone_last_gemini_calls: lastGeminiCalls };
}
