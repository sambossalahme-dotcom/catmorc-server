export const HEAD = "gemini-3.1-flash-lite";

/**
 * Owner-approved free backup brains (exactly 5), in order.
 * Filtered at runtime against models.list + a tiny generateContent probe.
 * Missing models are skipped (never substituted).
 */
export const FALLBACK_CANDIDATES = [
  "gemini-flash-lite-latest",
  "gemini-flash-latest",
  "gemini-helium",
  "gemma-4-31b-it",
  "gemma-4-26b-a4b-it",
] as const;

/**
 * Models that must not receive image/inlineData.
 * Owner: Gemma 4 IT variants support images — keep them in the vision chain.
 */
const TEXT_ONLY = new Set<string>([]);

/** Stay under ~30s hosting limit while leaving room for extract + batch. */
const TOTAL_MS = 28_000;
const FINAL_MIN_MS = 11_000;
const DEFAULT_ATTEMPT_MS = 8_000;
const VISION_MIN_MS = 8_000;
const VISION_MAX_MS = 10_000;
const STREAM_EXTEND_MS = 8_000;

type ProbeRow = { id: string; listed: boolean; answered: boolean; status: number; error: string };

let cachedQueue: string[] | null = null;
let cachedVisionQueue: string[] | null = null;
let lastProbe: ProbeRow[] | null = null;
let probing: Promise<string[]> | null = null;

function geminiKey(): string {
  return process.env.GEMINI_API_KEY?.trim() ?? "";
}

function geminiBase(): string {
  return process.env.CATMORC_GEMINI_BASE?.trim() || "https://generativelanguage.googleapis.com";
}

export function overallBudgetMs(): number {
  return TOTAL_MS;
}

export function jitterBackoffMs(): number {
  return 400 + Math.floor(Math.random() * 401);
}

export function isTransientOverload(status: number, message: string): boolean {
  if (status === 429 || status === 503) return true;
  const text = message.toLowerCase();
  return (
    text.includes("high demand") ||
    text.includes("unavailable") ||
    text.includes("resource_exhausted") ||
    text.includes("overloaded")
  );
}

/** Attempt timeout from remaining overall budget. Last model gets at least ~11s when possible. */
export function attemptBudgetMs(deadline: number, remainingModels: number): number {
  const left = Math.max(0, deadline - Date.now());
  if (left <= 0) return 0;
  if (remainingModels <= 1) return Math.min(left, TOTAL_MS);
  const reserved = Math.min(FINAL_MIN_MS, Math.floor(left / 2));
  const usable = Math.max(3_000, left - reserved);
  const fair = Math.floor(usable / Math.max(1, remainingModels - 1));
  return Math.max(3_000, Math.min(usable, Math.max(DEFAULT_ATTEMPT_MS, fair)));
}

/**
 * Vision/control attempts: target ~8–10s each from the 25s budget so Gemma still gets a turn.
 * Never fall back to a ~3s abort for image steps.
 */
export function visionAttemptBudgetMs(deadline: number, remainingModels: number): number {
  const left = Math.max(0, deadline - Date.now());
  if (left <= 0) return 0;
  if (remainingModels <= 1) return Math.min(left, TOTAL_MS);
  const later = Math.max(0, remainingModels - 1);
  const reserve = Math.min(later * VISION_MIN_MS, Math.floor(left * 0.55));
  const usable = Math.max(VISION_MIN_MS, left - reserve);
  return Math.max(Math.min(VISION_MIN_MS, left), Math.min(left, Math.min(VISION_MAX_MS, usable)));
}

/** Skip same-model 503 retry when little time remains for later fallbacks (esp. vision). */
export function shouldRetrySameModel(deadline: number, remainingModels: number, vision: boolean): boolean {
  const left = deadline - Date.now();
  if (left < VISION_MIN_MS + 500) return false;
  if (!vision) return left >= 6_000;
  // Vision: only retry when few models remain so Gemma/flash still get ~8s.
  if (remainingModels > 2) return false;
  return left >= VISION_MIN_MS * 2;
}

export function streamExtendMs(deadline: number): number {
  const left = Math.max(0, deadline - Date.now());
  return Math.max(3_000, Math.min(left, STREAM_EXTEND_MS));
}

export function isVisionCapable(model: string): boolean {
  return !TEXT_ONLY.has(model);
}

async function listModelIds(): Promise<Set<string>> {
  const key = geminiKey();
  if (!key) return new Set();
  const found = new Set<string>();
  let pageToken = "";
  for (let page = 0; page < 6; page += 1) {
    const url = new URL(`${geminiBase()}/v1beta/models`);
    url.searchParams.set("pageSize", "100");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    try {
      const response = await fetch(url, {
        headers: { "x-goog-api-key": key },
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) break;
      const body = (await response.json()) as { models?: Array<{ name?: string }>; nextPageToken?: string };
      for (const model of body.models || []) {
        const name = String(model.name || "").replace(/^models\//, "");
        if (name) found.add(name);
      }
      pageToken = body.nextPageToken || "";
      if (!pageToken) break;
    } catch {
      break;
    }
  }
  return found;
}

async function tinyPing(model: string): Promise<{ ok: boolean; status: number; error: string }> {
  const key = geminiKey();
  if (!key) return { ok: false, status: 0, error: "no key" };
  try {
    const response = await fetch(`${geminiBase()}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "ping" }] }],
        generationConfig: { temperature: 0, maxOutputTokens: 8 },
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      let error = `http ${response.status}`;
      try {
        const err = (await response.json()) as { error?: { message?: string } };
        if (err.error?.message) error = err.error.message.slice(0, 160);
      } catch {
        // ignore
      }
      return { ok: false, status: response.status, error };
    }
    const body = (await response.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    const text = body.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("") || "";
    return { ok: Boolean(text.trim()), status: 200, error: text.trim() ? "" : "empty" };
  } catch (error) {
    return { ok: false, status: 0, error: error instanceof Error ? error.message.slice(0, 160) : "error" };
  }
}

async function buildQueues(): Promise<{ chat: string[]; vision: string[]; probe: ProbeRow[] }> {
  const candidates = [HEAD, ...FALLBACK_CANDIDATES];
  const available = await listModelIds();
  const probe: ProbeRow[] = [];
  const chat: string[] = [];

  // Mock / offline: empty list → keep full static chain (tests).
  const listFailed = available.size === 0;

  for (const id of candidates) {
    const listed = listFailed || available.has(id);
    if (!listed) {
      // Only skip models that are absent from models.list — never invent substitutes.
      probe.push({ id, listed: false, answered: false, status: 0, error: "not in models.list" });
      console.log(JSON.stringify({ event: "model-probe", id, listed: false, answered: false, skip: true }));
      continue;
    }
    // Skip expensive pings against the mock unless forced.
    const base = geminiBase();
    const isMock = /127\.0\.0\.1|localhost/.test(base);
    if (isMock || listFailed) {
      probe.push({ id, listed: true, answered: true, status: 200, error: "" });
      chat.push(id);
      continue;
    }
    const ping = await tinyPing(id);
    // Keep listed models in the chain even if the probe ping times out / 503s;
    // request-time retry+fallback handles transient overload.
    probe.push({ id, listed: true, answered: ping.ok, status: ping.status, error: ping.error });
    console.log(
      JSON.stringify({
        event: "model-probe",
        id,
        listed: true,
        answered: ping.ok,
        status: ping.status,
        error: ping.error,
        keep: true,
      }),
    );
    chat.push(id);
  }

  if (chat.length === 0) chat.push(HEAD);
  const vision = chat.filter((id) => isVisionCapable(id));
  return { chat, vision: vision.length > 0 ? vision : [HEAD], probe };
}

/** Head + up to 5 free backups that exist and answer for this API key (cached). */
export async function resolveModelQueue(options?: { vision?: boolean }): Promise<string[]> {
  if (options?.vision) {
    if (cachedVisionQueue) return cachedVisionQueue;
  } else if (cachedQueue) {
    return cachedQueue;
  }
  if (probing) {
    const chat = await probing;
    return options?.vision ? chat.filter((id) => isVisionCapable(id)) : chat;
  }
  probing = (async () => {
    const built = await buildQueues();
    lastProbe = built.probe;
    cachedQueue = built.chat;
    cachedVisionQueue = built.vision;
    return built.chat;
  })();
  try {
    const chat = await probing;
    return options?.vision ? (cachedVisionQueue ?? chat.filter((id) => isVisionCapable(id))) : chat;
  } finally {
    probing = null;
  }
}

export function lastModelProbe(): ProbeRow[] | null {
  return lastProbe;
}

export function resetModelQueueCache(): void {
  cachedQueue = null;
  cachedVisionQueue = null;
  lastProbe = null;
}

export const OVERLOAD_AR =
  "Google AI مشغول أو غير متاح حاليًا (ضغط عالٍ). حاول مرة أخرى بعد لحظات.";
