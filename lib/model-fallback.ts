import { noteMonitorGemini } from "./monitor";
import { allowGeminiHead, countGeminiRequest, allowDeputyRequest } from "./usage";
import {
  HEAD,
  attemptBudgetMs,
  isTransientOverload,
  jitterBackoffMs,
  resolveModelQueue,
  shouldRetrySameModel,
  visionAttemptBudgetMs,
} from "./model-queue";

type GenerateArgs = {
  system?: string;
  contents: Array<Record<string, unknown>>;
  generationConfig?: Record<string, unknown>;
  deadlineMs?: number;
  label?: string;
  /** When true, use vision queue + 8–10s attempt budgets. */
  vision?: boolean;
  /** Prefer these model ids first when present in the resolved queue (e.g. puzzle extract). */
  preferModels?: string[];
};

export type GenerateResult = {
  text: string;
  model: string;
  /** True when every attempt failed with overload/timeout-style errors. */
  overloaded?: boolean;
};

function geminiKey(): string {
  return process.env.GEMINI_API_KEY?.trim() ?? "";
}

function geminiBase(): string {
  return process.env.CATMORC_GEMINI_BASE?.trim() || "https://generativelanguage.googleapis.com";
}

function textFromPayload(payload: { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> }): string {
  return payload.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("") || "";
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function callOnce(
  model: string,
  body: Record<string, unknown>,
  timeoutMs: number,
  label: string,
): Promise<{ text: string; status: number; message: string }> {
  const started = Date.now();
  try {
    const response = await fetch(`${geminiBase()}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": geminiKey() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(500, timeoutMs)),
    });
    const latency = Date.now() - started;
    if (!response.ok) {
      let message = `${label} failed`;
      try {
        const err = (await response.json()) as { error?: { message?: string } };
        if (err.error?.message) message = err.error.message;
      } catch {
        // ignore
      }
      noteMonitorGemini(model, latency, response.status, message);
      return { text: "", status: response.status, message };
    }
    noteMonitorGemini(model, latency, 200, "");
    return {
      text: textFromPayload((await response.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> }),
      status: 200,
      message: "",
    };
  } catch (error) {
    noteMonitorGemini(model, Date.now() - started, "error", error instanceof Error ? error.message : label);
    return { text: "", status: 0, message: error instanceof Error ? error.message : label };
  }
}

/** Gemini head then free fallbacks; retries once on 503/429 when budget allows. */
export async function generateWithFallback(args: GenerateArgs): Promise<GenerateResult> {
  if (!geminiKey()) return { text: "", model: "none" };
  const vision = Boolean(args.vision);
  let queue = await resolveModelQueue({ vision });
  if (args.preferModels && args.preferModels.length > 0) {
    const preferred: string[] = [];
    const rest: string[] = [];
    const want = new Set(args.preferModels);
    for (const id of args.preferModels) {
      if (queue.includes(id)) preferred.push(id);
    }
    for (const id of queue) {
      if (!want.has(id)) rest.push(id);
    }
    queue = [...preferred, ...rest];
  }
  const deadline = Date.now() + (args.deadlineMs ?? (vision ? 25_000 : 12_000));
  let sawOverload = false;
  for (let index = 0; index < queue.length; index += 1) {
    const model = queue[index];
    const leftModels = queue.length - index;
    let budget = vision ? visionAttemptBudgetMs(deadline, leftModels) : attemptBudgetMs(deadline, leftModels);
    if (budget < 400) break;
    const isHead = model === HEAD;
    if (isHead && !allowGeminiHead()) continue;
    if (!isHead && !allowDeputyRequest()) continue;
    if (isHead) await countGeminiRequest().catch(() => undefined);
    const body: Record<string, unknown> = {
      contents: args.contents,
      generationConfig: args.generationConfig ?? { temperature: 0, maxOutputTokens: 700 },
    };
    if (args.system) body.systemInstruction = { parts: [{ text: args.system }] };
    let result = await callOnce(model, body, budget, args.label || "generate");
    if (!result.text && isTransientOverload(result.status, result.message)) {
      sawOverload = true;
      if (shouldRetrySameModel(deadline, leftModels, vision)) {
        const wait = jitterBackoffMs();
        if (Date.now() + wait < deadline) {
          await sleep(wait);
          budget = vision ? visionAttemptBudgetMs(deadline, leftModels) : attemptBudgetMs(deadline, leftModels);
          if (budget >= (vision ? 4_000 : 400)) {
            result = await callOnce(model, body, budget, args.label || "generate");
          }
        }
      }
    } else if (!result.text && (result.status === 0 || result.message.toLowerCase().includes("abort"))) {
      sawOverload = true;
    }
    if (result.text.trim()) return { text: result.text, model };
  }
  return { text: "", model: "none", overloaded: sawOverload };
}
