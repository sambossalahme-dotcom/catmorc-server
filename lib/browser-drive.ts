import { formatEye, readPage, reportChange, type EyeMap } from "./browser-eye";
import { buildCall, isBrowserTool, verifyAction, type BrowserStep, type ClientTool } from "./browser-hands";
import { browserSessionKey, loadBrowserSession, saveBrowserSession, type BrowserSession } from "./browser-session";

export const BROWSER_TASK = {
  name: "browser_task",
  description: "خطّط تصفح Nexus مرة واحدة. البوتات تنفّذ الخطوات وتعيد قراءة مختصرة. لا تستدعِ أدوات المتصفح مباشرة.",
  parameters: {
    type: "object",
    properties: {
      goal: { type: "string" },
      steps: {
        type: "array",
        items: {
          type: "object",
          properties: {
            action: { type: "string", description: "open|click|type|scroll|back|read" },
            target: { type: "string" },
            text: { type: "string" },
            url: { type: "string" },
          },
          required: ["action"],
        },
      },
    },
    required: ["goal", "steps"],
  },
};

export const BROWSER_GUIDE =
  "إذا أرسل Nexus أدوات متصفح، خطّط مرة واحدة عبر browser_task ثم دع بوتات العين واليدين تنفّذ. العين تعطيك خريطة مرقمة قصيرة بدل تفريغ الصفحة. لا تخمّن رقم عنصر غير موجود في الخريطة.";

type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return null;
}

export function browserToolsOf(tools: ClientTool[]): ClientTool[] {
  return tools.filter((tool) => isBrowserTool(tool.name));
}

function callNames(messages: unknown): Map<string, string> {
  const names = new Map<string, string>();
  if (!Array.isArray(messages)) return names;
  for (const message of messages) {
    const record = asRecord(message);
    if (!record || record.role !== "assistant" || !Array.isArray(record.tool_calls)) continue;
    for (const call of record.tool_calls) {
      const item = asRecord(call);
      const fn = item ? asRecord(item.function) : null;
      if (item && typeof item.id === "string" && fn && typeof fn.name === "string") names.set(item.id, fn.name);
    }
  }
  return names;
}

function latestBrowserResults(messages: unknown): Array<{ id: string; name: string; content: unknown }> {
  if (!Array.isArray(messages)) return [];
  const names = callNames(messages);
  const found: Array<{ id: string; name: string; content: unknown }> = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const record = asRecord(messages[i]);
    if (!record) continue;
    if (record.role === "user" && found.length > 0) break;
    if (record.role !== "tool") {
      if (found.length > 0) break;
      continue;
    }
    const id = typeof record.tool_call_id === "string" ? record.tool_call_id : "";
    const name = (typeof record.name === "string" && record.name) || names.get(id) || "";
    if (isBrowserTool(name)) found.unshift({ id, name, content: record.content });
  }
  return found;
}

function newCallId(): string {
  return `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

function toToolCall(name: string, args: Record<string, unknown>): ToolCall {
  return { id: newCallId(), type: "function", function: { name, arguments: JSON.stringify(args) } };
}

function actionOf(toolName: string): string {
  if (/open|navigate|goto/i.test(toolName)) return "open";
  if (/click|tap/i.test(toolName)) return "click";
  if (/type|input|fill/i.test(toolName)) return "type";
  if (/scroll/i.test(toolName)) return "scroll";
  if (/back/i.test(toolName)) return "back";
  return "read";
}

export function compactBrowserMessages(messages: unknown, report: string): unknown {
  if (!Array.isArray(messages) || !report) return messages;
  const names = callNames(messages);
  return messages.map((message) => {
    const record = asRecord(message);
    if (!record || record.role !== "tool") return message;
    const id = typeof record.tool_call_id === "string" ? record.tool_call_id : "";
    const name = (typeof record.name === "string" && record.name) || names.get(id) || "";
    if (!isBrowserTool(name)) return message;
    return { ...record, name, content: report };
  });
}

function emitStep(session: BrowserSession, tools: ClientTool[], step: BrowserStep): ToolCall | null {
  const built = buildCall(tools, step, session.lastMap, session.failedIds);
  if (!built) return null;
  const call = toToolCall(built.name, built.args);
  const elementId = String(built.args.id ?? built.args.element_id ?? built.args.elementId ?? built.args.index ?? "");
  session.pending = { action: step.action, text: step.text || "", callId: call.id, elementId };
  return call;
}

export async function driveBrowserTurn(
  messages: unknown,
  tools: ClientTool[],
): Promise<{ call?: ToolCall; report: string; askModel: boolean } | null> {
  const browserTools = browserToolsOf(tools);
  if (browserTools.length === 0) return null;
  const results = latestBrowserResults(messages);
  if (results.length === 0) return null;
  const key = await browserSessionKey(messages);
  const session = await loadBrowserSession(key);
  const previous = session.lastMap;
  let map: EyeMap = previous ?? readPage("");
  for (const result of results) map = readPage(result.content);
  const pending = session.pending;
  const report = reportChange(previous, map, pending?.text || "");
  session.lastMap = map;
  session.lastReport = report;

  if (pending) {
    const ok = verifyAction(pending.action, previous, map, pending.text);
    session.pending = null;
    if (!ok && session.retries < 1 && (pending.action === "click" || pending.action === "type")) {
      session.retries += 1;
      if (pending.elementId) session.failedIds.push(pending.elementId);
      const retryStep = session.plan[session.index] ?? { action: pending.action, text: pending.text };
      const retry = emitStep(session, browserTools, retryStep);
      if (retry) {
        await saveBrowserSession(key, session);
        return { call: retry, report, askModel: false };
      }
    }
    if (ok) {
      session.retries = 0;
      session.failedIds = [];
      if (session.plan.length > 0) session.index += 1;
    } else if (session.plan.length > 0) {
      session.plan = [];
      session.lastReport = `${report}\nتوقفت اليد بعد محاولة بديلة واحدة.`;
      await saveBrowserSession(key, session);
      return { report: session.lastReport, askModel: true };
    }
  }

  if (session.plan.length > 0 && session.index < session.plan.length && session.index < 6) {
    const next = emitStep(session, browserTools, session.plan[session.index]);
    if (next) {
      await saveBrowserSession(key, session);
      return { call: next, report, askModel: false };
    }
    session.plan = [];
    session.lastReport = `${report}\nتعذر مطابقة الخطوة التالية مع أدوات Nexus.`;
    await saveBrowserSession(key, session);
    return { report: session.lastReport, askModel: true };
  }

  if (session.plan.length > 0) session.plan = [];
  await saveBrowserSession(key, session);
  return { report, askModel: true };
}

export async function startBrowserPlan(messages: unknown, tools: ClientTool[], args: Record<string, unknown>): Promise<{ call?: ToolCall; text: string }> {
  const browserTools = browserToolsOf(tools);
  const rawSteps = Array.isArray(args.steps) ? args.steps : [];
  const steps: BrowserStep[] = [];
  for (const item of rawSteps.slice(0, 6)) {
    const record = asRecord(item);
    if (!record || typeof record.action !== "string") continue;
    steps.push({
      action: record.action,
      target: typeof record.target === "string" ? record.target : "",
      text: typeof record.text === "string" ? record.text : "",
      url: typeof record.url === "string" ? record.url : "",
    });
  }
  if (browserTools.length === 0 || steps.length === 0) {
    return { text: "لا توجد أدوات متصفح من Nexus لتنفيذ الخطة." };
  }
  const key = await browserSessionKey(messages);
  const session = await loadBrowserSession(key);
  session.plan = steps;
  session.index = 0;
  session.retries = 0;
  session.failedIds = [];
  const call = emitStep(session, browserTools, steps[0]);
  const saveKey = call ? await browserSessionKey(messages, call.id) : key;
  await saveBrowserSession(saveKey, session);
  if (!call) return { text: "تعذر تحويل أول خطوة إلى أداة Nexus." };
  return { call, text: "" };
}

export async function rememberBrowserCalls(messages: unknown, tools: ClientTool[], calls: ToolCall[]): Promise<void> {
  const browserTools = browserToolsOf(tools);
  const call = calls.find((item) => isBrowserTool(item.function.name));
  if (!call || browserTools.length === 0) return;
  const key = await browserSessionKey(messages);
  const session = await loadBrowserSession(key);
  let args: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(call.function.arguments) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
  } catch {
    args = {};
  }
  session.pending = {
    action: actionOf(call.function.name),
    text: typeof args.text === "string" ? args.text : typeof args.value === "string" ? args.value : "",
    callId: call.id,
    elementId: String(args.id ?? args.element_id ?? args.elementId ?? args.index ?? ""),
  };
  const saveKey = await browserSessionKey(messages, call.id);
  await saveBrowserSession(saveKey, session);
}

export function eyeNote(mapText: string): string {
  return mapText || formatEye(readPage(""));
}
