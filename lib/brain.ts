import { MODEL_ID } from "./constants";
import {
  DEPARTMENT_DECLARATIONS,
  DEPARTMENT_GUIDE,
  SERVER_TOOLS,
  approvalQuestion,
  runDepartment,
} from "./departments";
import { imagePart } from "./images";
import { pickModes } from "./modes";
import { completionId, nowSeconds } from "./openai";
import { sanitizeTools, toolConfig } from "./schema";
import { loadSignature, saveSignature } from "./signatures";
import { noteMonitor, noteMonitorGemini } from "./monitor";
import { allowDeputyRequest, allowGeminiHead, countGeminiRequest } from "./usage";
import { workspaceKey } from "./workspace";
import {
  BROWSER_GUIDE,
  BROWSER_TASK,
  browserToolsOf,
  compactBrowserMessages,
  driveBrowserTurn,
  rememberBrowserCalls,
  startBrowserPlan,
} from "./browser-drive";
import { browserSessionKey, loadBrowserSession } from "./browser-session";
import {
  PHONE_GUIDE,
  PHONE_TASK,
  compactPhoneMessages,
  drivePhoneTurn,
  phoneToolsFromClient,
  PHONE_MAP,
  applyPhoneMap,
  scaleClientPhoneCalls,
  startPhonePlan,
} from "./phone-drive";
import { phoneToolsOf } from "./phone-tools";
import { driveNexusGame } from "./nexus-game";
import { driveAndroidApp } from "./android-app";
import {
  HEAD,
  OVERLOAD_AR,
  attemptBudgetMs,
  isTransientOverload,
  jitterBackoffMs,
  overallBudgetMs,
  resolveModelQueue,
  streamExtendMs,
} from "./model-queue";

const TOTAL_MS = overallBudgetMs();

const PERSONA =
  "أنت catmorc (كاتمورك). أجب بلغة المستخدم ولهجته، والعربية هي الافتراضية. افهم العربيزي (عربي بحروف لاتينية وأرقام مثل 3=ع، 7=ح، 2=ء، 5=خ، 9=ق) وردّ بنفس أسلوب المستخدم. كن موجزًا وواضحًا. لا تدّعِ أنك نفّذت أداة أو إجراءً لم يُنفَّذ فعليًا. إذا احتجت أداة، أعد استدعاءها ودع العميل ينفّذها ثم انتظر النتيجة.";

const MISSING_KEY = "مفتاح Gemini غير مضبوط. أضفه ثم أعد المحاولة.";
const FAILED = "تعذر إكمال الطلب الآن. حاول مرة أخرى بعد قليل.";
const TOOLS_UNAVAILABLE = "تنبيه: النموذج الاحتياطي لم يقبل الأدوات، لذلك هذا رد نصي فقط.";

type Json = Record<string, unknown>;

type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  thought_signature?: string;
};

type BrainResult = {
  text: string;
  toolCalls: ToolCall[];
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  modelUsed: string;
};

const gemmaCaps = new Map<string, { system: boolean; tools: boolean }>();

function geminiKey(): string {
  return process.env.GEMINI_API_KEY?.trim() ?? "";
}

function geminiBase(): string {
  return (process.env.CATMORC_GEMINI_BASE?.trim() || "https://generativelanguage.googleapis.com").replace(/\/$/, "");
}

function asRecord(value: unknown): Json | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Json;
  return null;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const record = asRecord(part);
      if (!record) return "";
      if (typeof record.text === "string") return record.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

async function userParts(content: unknown): Promise<Json[]> {
  if (typeof content === "string" || content == null) {
    return [{ text: typeof content === "string" ? content : "" }];
  }
  if (!Array.isArray(content)) return [{ text: String(content) }];
  const parts: Json[] = [];
  let images = 0;
  for (const item of content) {
    const record = asRecord(item);
    if (!record) continue;
    if (record.type === "text" && typeof record.text === "string") {
      parts.push({ text: record.text });
      continue;
    }
    const image = asRecord(record.image_url);
    const url = typeof image?.url === "string" ? image.url : typeof record.image_url === "string" ? record.image_url : "";
    if (url && images < 4) {
      images += 1;
      const part = await imagePart(url);
      if (part) parts.push(part);
    }
  }
  return parts.length > 0 ? parts : [{ text: "" }];
}

function parseArgs(raw: unknown): Json {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Json;
  if (typeof raw !== "string" || raw.trim() === "") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return asRecord(parsed) ?? { result: raw };
  } catch {
    return { result: raw };
  }
}

function toolResponseObject(content: unknown): Json {
  if (typeof content === "string") {
    try {
      const parsed = JSON.parse(content) as unknown;
      return asRecord(parsed) ?? { result: content };
    } catch {
      return { result: content };
    }
  }
  return asRecord(content) ?? { result: textOf(content) };
}

function recoveredToolName(messages: unknown, callId: string, explicit: string): string {
  if (explicit) return explicit;
  if (!Array.isArray(messages)) return "";
  let only = "";
  let count = 0;
  for (const message of messages) {
    const record = asRecord(message);
    if (!record || record.role !== "assistant" || !Array.isArray(record.tool_calls)) continue;
    for (const call of record.tool_calls) {
      const item = asRecord(call);
      const fn = item ? asRecord(item.function) : null;
      if (!item || !fn || typeof fn.name !== "string") continue;
      count += 1;
      only = fn.name;
      if (callId && item.id === callId) return fn.name;
    }
  }
  return count === 1 ? only : "";
}

async function toGeminiContents(messages: unknown, extraSystem = ""): Promise<{ system: string; contents: Json[] }> {
  const systemBits = [PERSONA, DEPARTMENT_GUIDE, extraSystem].filter(Boolean);
  const contents: Json[] = [];
  if (!Array.isArray(messages)) return { system: systemBits.join("\n\n"), contents };

  let pendingTools: Json[] = [];
  const flushTools = () => {
    if (pendingTools.length === 0) return;
    contents.push({ role: "user", parts: pendingTools });
    pendingTools = [];
  };

  for (const message of messages) {
    const record = asRecord(message);
    if (!record) continue;
    const role = typeof record.role === "string" ? record.role : "";
    if (role === "system") {
      flushTools();
      const text = textOf(record.content).trim();
      if (text) systemBits.push(text);
      continue;
    }
    if (role === "tool") {
      const callId = typeof record.tool_call_id === "string" ? record.tool_call_id : "";
      const explicit = typeof record.name === "string" ? record.name : "";
      const name = recoveredToolName(messages, callId, explicit);
      pendingTools.push({
        functionResponse: {
          name: name || explicit || "tool",
          id: callId || undefined,
          response: toolResponseObject(record.content),
        },
      });
      continue;
    }
    flushTools();
    if (role === "assistant") {
      const parts: Json[] = [];
      const text = textOf(record.content);
      if (text) parts.push({ text });
      const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
      let first = true;
      for (const call of calls) {
        const item = asRecord(call);
        const fn = item ? asRecord(item.function) : null;
        if (!item || !fn || typeof fn.name !== "string") continue;
        const id = typeof item.id === "string" ? item.id : "";
        const part: Json = {
          functionCall: {
            name: fn.name,
            args: parseArgs(fn.arguments),
            ...(id ? { id } : {}),
          },
        };
        const incoming = typeof item.thought_signature === "string" ? item.thought_signature : "";
        const signature = incoming || (id ? await loadSignature(id) : "");
        if (signature) part.thoughtSignature = signature;
        else if (first) part.thoughtSignature = "skip_thought_signature_validator";
        first = false;
        parts.push(part);
      }
      if (parts.length > 0) contents.push({ role: "model", parts });
      continue;
    }
    contents.push({ role: "user", parts: await userParts(record.content) });
  }
  flushTools();
  return { system: systemBits.join("\n\n"), contents };
}

function foldSystem(contents: Json[], system: string): Json[] {
  const copy: Json[] = contents.map((item) => ({
    ...item,
    parts: Array.isArray(item.parts) ? [...item.parts] : [],
  }));
  const firstUser = copy.find((item) => item.role === "user");
  const prefix = { text: system };
  if (firstUser && Array.isArray(firstUser.parts)) firstUser.parts.unshift(prefix);
  else copy.unshift({ role: "user", parts: [prefix] });
  return copy;
}

function usageFrom(meta: unknown, fallbackPrompt: number, fallbackCompletion: number) {
  const record = asRecord(meta);
  const prompt = Number(record?.promptTokenCount ?? fallbackPrompt) || fallbackPrompt;
  const completion = Number(record?.candidatesTokenCount ?? fallbackCompletion) || fallbackCompletion;
  const total = Number(record?.totalTokenCount ?? prompt + completion) || prompt + completion;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
}

function shouldFallback(status: number, timedOut: boolean): boolean {
  // Any head failure should try Gemma — including 400/404 — so chat never dies on quota/shape errors.
  return timedOut || status === 0 || status === 400 || status === 404 || status === 429 || status >= 500;
}

function looksLikeCapabilityError(status: number, message: string, kind: "system" | "tools"): boolean {
  if (status !== 400) return false;
  const text = message.toLowerCase();
  if (kind === "system") return text.includes("system") || text.includes("instruction");
  return text.includes("tool") || text.includes("function");
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as Json;
    const error = asRecord(body.error);
    return typeof error?.message === "string" ? error.message : "";
  } catch {
    return "";
  }
}

type AttemptOk = { ok: true; result: BrainResult };
type AttemptFail = { ok: false; status: number; timedOut: boolean; message: string; retrySame?: "system" | "tools" };

async function callModel(
  model: string,
  payload: Json,
  stream: boolean,
  onText?: (chunk: string) => void,
  outerSignal?: AbortSignal,
  attemptMs = 8_000,
  deadline = Date.now() + TOTAL_MS,
): Promise<AttemptOk | AttemptFail> {
  const started = Date.now();
  const key = geminiKey();
  const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  const url = `${geminiBase()}/v1beta/models/${encodeURIComponent(model)}:${method}`;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => controller.abort(), Math.max(500, attemptMs));
  const armTimer = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), Math.max(500, ms));
  };
  const onOuterAbort = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) {
      if (timer) clearTimeout(timer);
      return { ok: false, status: 0, timedOut: true, message: "deadline" };
    }
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  try {
    const isHead = model === HEAD;
    if (isHead && !allowGeminiHead()) {
      return { ok: false, status: 429, timedOut: false, message: "rate limited" };
    }
    if (!isHead && !allowDeputyRequest()) {
      return { ok: false, status: 429, timedOut: false, message: "rate limited" };
    }
    if (isHead) await countGeminiRequest().catch(() => undefined);
    if (process.env.CATMORC_FORCE_HEAD_FAIL === "1" && model === HEAD) {
      return { ok: false, status: 503, timedOut: false, message: "high demand" };
    }
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": key,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!response.ok) {
      const message = await readErrorMessage(response);
      console.log(JSON.stringify({ event: "brain", model, latency_ms: Date.now() - started, status: response.status }));
      noteMonitorGemini(model, Date.now() - started, response.status, message);
      return { ok: false, status: response.status, timedOut: false, message };
    }

    if (!stream) {
      const body = (await response.json()) as Json;
      const parsed = await parseCandidate(body, model);
      console.log(JSON.stringify({ event: "brain", model, latency_ms: Date.now() - started, status: 200 }));
      noteMonitorGemini(model, Date.now() - started, 200, "");
      return { ok: true, result: parsed };
    }

    let sawToken = false;
    const parsed = await readSse(response, model, (chunk) => {
      if (!sawToken && chunk) {
        sawToken = true;
        // First token: extend the attempt with remaining overall budget.
        armTimer(streamExtendMs(deadline));
      }
      if (onText) onText(chunk);
    });
    console.log(JSON.stringify({ event: "brain", model, latency_ms: Date.now() - started, status: 200 }));
    noteMonitorGemini(model, Date.now() - started, 200, "");
    return { ok: true, result: parsed };
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "AbortError";
    console.log(JSON.stringify({ event: "brain", model, latency_ms: Date.now() - started, status: timedOut ? "timeout" : "error" }));
    noteMonitorGemini(model, Date.now() - started, timedOut ? "timeout" : "error", error instanceof Error ? error.message : "");
    return { ok: false, status: 0, timedOut, message: timedOut ? "This operation was aborted" : "" };
  } finally {
    if (timer) clearTimeout(timer);
    if (outerSignal) outerSignal.removeEventListener("abort", onOuterAbort);
  }
}

async function parseCandidate(body: Json, model: string): Promise<BrainResult> {
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const first = asRecord(candidates[0]);
  const content = first ? asRecord(first.content) : null;
  const parts = content && Array.isArray(content.parts) ? content.parts : [];
  return partsToResult(parts, body.usageMetadata, model);
}

async function partsToResult(parts: unknown[], usage: unknown, model: string): Promise<BrainResult> {
  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const part of parts) {
    const record = asRecord(part);
    if (!record || record.thought === true) continue;
    if (typeof record.text === "string" && record.text) texts.push(record.text);
    const call = asRecord(record.functionCall);
    if (!call || typeof call.name !== "string") continue;
    const id = typeof call.id === "string" && call.id ? call.id : `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const signature = typeof record.thoughtSignature === "string" ? record.thoughtSignature : "";
    if (signature) await saveSignature(id, signature);
    toolCalls.push({
      id,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
      ...(signature ? { thought_signature: signature } : {}),
    });
  }
  const text = texts.join("");
  return {
    text,
    toolCalls,
    usage: usageFrom(usage, 1, Math.max(1, Math.ceil((text.length || 1) / 4))),
    modelUsed: model,
  };
}

function consumeSseLine(
  line: string,
  parts: unknown[],
  onText?: (chunk: string) => void,
): unknown {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return null;
  const data = trimmed.slice(5).trim();
  if (!data || data === "[DONE]") return null;
  let json: Json;
  try {
    json = JSON.parse(data) as Json;
  } catch {
    return null;
  }
  const candidates = Array.isArray(json.candidates) ? json.candidates : [];
  const first = asRecord(candidates[0]);
  const content = first ? asRecord(first.content) : null;
  const chunkParts = content && Array.isArray(content.parts) ? content.parts : [];
  for (const part of chunkParts) {
    parts.push(part);
    const record = asRecord(part);
    if (record && record.thought !== true && typeof record.text === "string" && record.text && onText) {
      onText(record.text);
    }
  }
  return json.usageMetadata ?? null;
}

async function readSse(
  response: Response,
  model: string,
  onText?: (chunk: string) => void,
): Promise<BrainResult> {
  const reader = response.body?.getReader();
  if (!reader) return partsToResult([], null, model);
  const decoder = new TextDecoder();
  let buffer = "";
  const parts: unknown[] = [];
  let usage: unknown = null;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      buffer += decoder.decode();
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const meta = consumeSseLine(line, parts, onText);
      if (meta) usage = meta;
    }
  }
  // Process the final SSE event even if it has no trailing newline.
  if (buffer.trim()) {
    const meta = consumeSseLine(buffer, parts, onText);
    if (meta) usage = meta;
  }
  return partsToResult(parts, usage, model);
}

function buildPayload(
  model: string,
  system: string,
  contents: Json[],
  declarations: Json[],
  body: Json,
): Json {
  const caps = gemmaCaps.get(model);
  const useSystem = caps?.system !== false;
  const useTools = caps?.tools !== false && declarations.length > 0 && body.tool_choice !== "none";
  const payload: Json = {
    contents: useSystem ? contents : foldSystem(contents, system),
  };
  if (useSystem) payload.systemInstruction = { parts: [{ text: system }] };
  if (useTools) {
    payload.tools = [{ functionDeclarations: declarations }];
    payload.toolConfig = toolConfig(body.tool_choice);
  }
  const generationConfig: Json = {};
  if (typeof body.temperature === "number") generationConfig.temperature = body.temperature;
  const maxTokens = body.max_tokens ?? body.max_completion_tokens;
  if (typeof maxTokens === "number") generationConfig.maxOutputTokens = maxTokens;
  if (Object.keys(generationConfig).length > 0) payload.generationConfig = generationConfig;
  return payload;
}

function userText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  return messages
    .map((message) => {
      const record = asRecord(message);
      return record ? textOf(record.content) : "";
    })
    .join("\n");
}

function parseCallArgs(raw: string): Json {
  try {
    return asRecord(JSON.parse(raw)) ?? {};
  } catch {
    return {};
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function completeOnce(
  system: string,
  contents: Json[],
  declarations: Json[],
  body: Json,
  stream: boolean,
  deadline: number,
  onText?: (chunk: string) => void,
  outerSignal?: AbortSignal,
): Promise<BrainResult> {
  const queue = await resolveModelQueue();
  let index = 0;
  let lastNote = "";
  let emitted = false;
  let sawOverload = false;
  const emit = onText
    ? (chunk: string) => {
        emitted = true;
        onText(chunk);
      }
    : undefined;

  while (index < queue.length && Date.now() < deadline) {
    if (outerSignal?.aborted) break;
    const model = queue[index];
    const remainingModels = queue.length - index;
    const budget = attemptBudgetMs(deadline, remainingModels);
    if (budget < 500) break;
    const payload = buildPayload(model, system, contents, declarations, body);
    let outcome = await callModel(model, payload, stream, emit, outerSignal, budget, deadline);

    // One jittered retry on the same model for transient Google overload.
    if (!outcome.ok && isTransientOverload(outcome.status, outcome.message)) {
      sawOverload = true;
      const wait = jitterBackoffMs();
      if (Date.now() + wait < deadline && !outerSignal?.aborted) {
        await sleep(wait);
        const retryBudget = attemptBudgetMs(deadline, remainingModels);
        if (retryBudget >= 500) {
          outcome = await callModel(model, payload, stream, emit, outerSignal, retryBudget, deadline);
        }
      }
    }

    if (outcome.ok) {
      if (lastNote && outcome.result.toolCalls.length === 0) {
        if (emit) emit(`${lastNote}\n`);
        else outcome.result.text = `${lastNote}\n${outcome.result.text}`.trim();
      }
      // Empty success is useless for chat — try the next model instead of echoing silence.
      if (!outcome.result.text.trim() && outcome.result.toolCalls.length === 0) {
        index += 1;
        continue;
      }
      return outcome.result;
    }
    if (isTransientOverload(outcome.status, outcome.message)) sawOverload = true;

    if ((model.startsWith("gemma-") || model === HEAD) && outcome.status === 400) {
      const caps = gemmaCaps.get(model) ?? { system: true, tools: true };
      if (caps.system && looksLikeCapabilityError(400, outcome.message, "system")) {
        caps.system = false;
        gemmaCaps.set(model, caps);
        continue;
      }
      if (caps.tools && declarations.length > 0 && looksLikeCapabilityError(400, outcome.message, "tools")) {
        caps.tools = false;
        gemmaCaps.set(model, caps);
        lastNote = TOOLS_UNAVAILABLE;
        continue;
      }
    }
    if (emitted) break;
    if (model === HEAD && !shouldFallback(outcome.status, outcome.timedOut)) break;
    index += 1;
  }
  return {
    text: sawOverload ? OVERLOAD_AR : FAILED,
    toolCalls: [],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    modelUsed: "none",
  };
}

export async function runBrain(
  body: Json,
  stream: boolean,
  onText?: (chunk: string) => void,
  clientHeader?: string | null,
): Promise<BrainResult> {
  if (geminiKey() === "") {
    return {
      text: MISSING_KEY,
      toolCalls: [],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      modelUsed: "none",
    };
  }

  const mode = pickModes(userText(body.messages));
  const clientTools = sanitizeTools(body.tools).filter((tool) => !SERVER_TOOLS.has(String(tool.name)));
  const browserTools = browserToolsOf(clientTools.map((tool) => ({
    name: String(tool.name),
    parameters: tool.parameters && typeof tool.parameters === "object" ? tool.parameters as Record<string, unknown> : undefined,
  })));
  let modelMessages = body.messages;
  const phoneTools = phoneToolsOf(phoneToolsFromClient(clientTools));
  let phoneImage = "";
  let phoneReport = "";
  if (phoneTools.length === 0 && browserTools.length === 0) {
    const android = await driveAndroidApp(body.messages, clientHeader);
    if (android) {
      // Route emits bots text once (avoids duplicated JSON on stream).
      return {
        text: android.text,
        toolCalls: [],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        modelUsed: "bots",
      };
    }
    const nexus = await driveNexusGame(body.messages);
    if (nexus) {
      return {
        text: nexus.text,
        toolCalls: [],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        modelUsed: "bots",
      };
    }
  }
  if (phoneTools.length > 0) {
    noteMonitor("bots", "phone");
    const driven = await drivePhoneTurn(body.messages, phoneTools);
    if (driven?.call) {
      return {
        text: "",
        toolCalls: [driven.call],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        modelUsed: "bots",
      };
    }
    if (driven?.text) {
      if (onText) onText(driven.text);
      return {
        text: driven.text,
        toolCalls: [],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        modelUsed: "bots",
      };
    }
    if (driven?.askModel) {
      phoneReport = driven.report;
      phoneImage = driven.imageUrl;
      modelMessages = compactPhoneMessages(body.messages, driven.report);
    }
  } else if (browserTools.length > 0) {
    noteMonitor("bots", "browser");
    const driven = await driveBrowserTurn(body.messages, browserTools);
    if (driven?.call) {
      return {
        text: "",
        toolCalls: [driven.call],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        modelUsed: "bots",
      };
    }
    const session = await loadBrowserSession(await browserSessionKey(body.messages));
    if (session.lastReport) modelMessages = compactBrowserMessages(body.messages, session.lastReport);
  }
  const browserGuide = browserTools.length > 0 && phoneTools.length === 0 ? BROWSER_GUIDE : "";
  const phoneGuide = phoneTools.length > 0 ? PHONE_GUIDE : "";
  const { system, contents } = await toGeminiContents(modelMessages, [mode, browserGuide, phoneGuide].filter(Boolean).join("\n"));
  if (phoneImage) {
    const image = await imagePart(phoneImage);
    contents.push({ role: "user", parts: [{ text: phoneReport || "لقطة الشاشة الحالية." }, ...(image ? [image] : [])] });
  }
  const declarations = [
    ...DEPARTMENT_DECLARATIONS,
    ...(browserTools.length > 0 && phoneTools.length === 0 ? [BROWSER_TASK] : []),
    ...(phoneTools.length > 0 ? [PHONE_TASK, PHONE_MAP] : []),
    ...clientTools,
  ];
  const workspace = await workspaceKey(body.messages);
  const deadline = Date.now() + TOTAL_MS;
  const overall = new AbortController();
  const overallTimer = setTimeout(() => overall.abort(), TOTAL_MS);
  let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  let best: BrainResult | null = null;

  try {
    for (let step = 0; step < 4 && Date.now() < deadline && !overall.signal.aborted; step += 1) {
      const result = await completeOnce(system, contents, declarations, body, stream, deadline, onText, overall.signal);
      usage = {
        prompt_tokens: usage.prompt_tokens + result.usage.prompt_tokens,
        completion_tokens: usage.completion_tokens + result.usage.completion_tokens,
        total_tokens: usage.total_tokens + result.usage.total_tokens,
      };
      best = { ...result, usage };
      const serverCalls = result.toolCalls.filter((call) => SERVER_TOOLS.has(call.function.name) || call.function.name === "browser_task" || call.function.name === "phone_task" || call.function.name === "phone_map");
      const clientCalls = result.toolCalls.filter((call) => !SERVER_TOOLS.has(call.function.name) && call.function.name !== "browser_task" && call.function.name !== "phone_task" && call.function.name !== "phone_map");
      if (serverCalls.length === 0) {
        await rememberBrowserCalls(body.messages, browserTools, result.toolCalls);
        const toolCalls = phoneTools.length > 0 ? await scaleClientPhoneCalls(body.messages, phoneTools, result.toolCalls) : result.toolCalls;
        return { ...result, toolCalls, usage };
      }

      if (Date.now() >= deadline || overall.signal.aborted) break;

      const modelParts: Json[] = [];
      const responseParts: Json[] = [];
      for (const call of serverCalls) {
        const args = parseCallArgs(call.function.arguments);
        if (call.function.name === "phone_task" || call.function.name === "phone_map") {
          const started = call.function.name === "phone_map"
            ? await applyPhoneMap(body.messages, phoneTools, args)
            : await startPhonePlan(body.messages, phoneTools, args);
          if (started.call) return { text: "", toolCalls: [started.call], usage, modelUsed: "bots" };
          if (started.text) {
            if (onText) onText(started.text);
            return { text: started.text, toolCalls: [], usage, modelUsed: "bots" };
          }
          if (onText && started.report) onText(started.report);
          return { text: started.report || "تعذر بدء خطة الهاتف.", toolCalls: [], usage, modelUsed: "bots" };
        }
        if (call.function.name === "browser_task") {
          const started = await startBrowserPlan(body.messages, browserTools, args);
          if (started.call) {
            return { text: "", toolCalls: [started.call], usage, modelUsed: "bots" };
          }
          if (onText) onText(started.text);
          return { text: started.text, toolCalls: [], usage, modelUsed: "bots" };
        }
        const question = approvalQuestion(call.function.name, args);
        if (question) {
          return { text: question, toolCalls: [], usage, modelUsed: result.modelUsed };
        }
        if (onText) onText(`⚙️ ${call.function.name}\n`);
        let output = "";
        try {
          noteMonitor("departments", call.function.name);
          output = await runDepartment(call.function.name, args, workspace);
        } catch (error) {
          output = error instanceof Error ? error.message : "فشل القسم";
        }
        const signature = call.thought_signature || (await loadSignature(call.id));
        modelParts.push({
          functionCall: { name: call.function.name, args, id: call.id },
          ...(signature ? { thoughtSignature: signature } : { thoughtSignature: "skip_thought_signature_validator" }),
        });
        responseParts.push({
          functionResponse: { name: call.function.name, id: call.id, response: { result: output.slice(0, 6000) } },
        });
      }
      contents.push({ role: "model", parts: modelParts });
      contents.push({ role: "user", parts: responseParts });
      if (clientCalls.length > 0) {
        const toolCalls = phoneTools.length > 0 ? await scaleClientPhoneCalls(body.messages, phoneTools, clientCalls) : clientCalls;
        return { text: result.text, toolCalls, usage, modelUsed: result.modelUsed };
      }
    }
  } finally {
    clearTimeout(overallTimer);
  }

  if (best && (best.text || best.toolCalls.length > 0)) return best;
  return {
    text: "توقفت بعد الحد الداخلي للخطوات. أعد الطلب إن لزم.",
    toolCalls: [],
    usage,
    modelUsed: "none",
  };
}

export function brainCompletion(result: BrainResult) {
  const toolCalls = result.toolCalls;
  return {
    id: completionId(),
    object: "chat.completion",
    created: nowSeconds(),
    model: MODEL_ID,
    // Real Gemini/Gemma id that answered (owner debugging / live verify).
    catmorc_model: result.modelUsed,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: toolCalls.length > 0 ? result.text || null : result.text,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
        logprobs: null,
      },
    ],
    usage: result.usage,
  };
}

export function sseHeaders(): Record<string, string> {
  return {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-store",
    connection: "keep-alive",
  };
}

export function encodeChunk(id: string, created: number, delta: Json, finish: string | null): string {
  return `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created,
    model: MODEL_ID,
    choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
  })}\n\n`;
}
