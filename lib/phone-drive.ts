import { extractImageUrl, findTextTarget, formatPhoneView, labelVisible, labelsMatch, mapKey, readScreen, refineBox, type PhoneView, type ScreenBox } from "./phone-eye";
import { inferGeometry, logGeometry, readDeviceHint, sameGeometry, type Geometry } from "./phone-geometry";
import { batchCalls, buildPhoneCall, closeTarget, resolvePoint, sensitiveLabel, type PhoneAction } from "./phone-hands";
import {
  emptyPhoneSession,
  loadPhoneSession,
  loadPhoneThumb,
  notePhoneStep,
  phoneSessionKey,
  savePhoneSession,
  savePhoneThumb,
  type PhonePlan,
  type PhoneSession,
} from "./phone-session";
import { noteMonitorDecision, noteMonitorDetail } from "./monitor";
import { firstToolCallId } from "./session-key";
import { coordValue, findPhoneTool, logPhoneTools, phoneToolsOf, usesRatio, type PhoneTool } from "./phone-tools";

const MISSION_MS = 180000;

export const PHONE_TASK = {
  name: "phone_task",
  description: "خطّط التحكم بالهاتف مرة واحدة بعد رؤية الشاشة. للشاشات المرسومة أعد أهدافًا بصناديق نسبية من 0 إلى 1، وخطة قصيرة بخطوات وتكرار. البوتات تنفّذ بعدها بدون استدعاء جديد.",
  parameters: {
    type: "object",
    properties: {
      goal: { type: "string" },
      mode: { type: "string", description: "react|steps" },
      stopText: { type: "string" },
      stopColorGone: { type: "string" },
      maxActions: { type: "integer" },
      targets: {
        type: "array",
        items: {
          type: "object",
          properties: {
            label: { type: "string" },
            x: { type: "number" },
            y: { type: "number" },
            w: { type: "number" },
            h: { type: "number" },
          },
          required: ["label", "x", "y", "w", "h"],
        },
      },
      rules: {
        type: "array",
        items: {
          type: "object",
          properties: {
            action: { type: "string" },
            color: { type: "string" },
            target: { type: "string" },
            text: { type: "string" },
            direction: { type: "string" },
            distance: { type: "integer" },
          },
          required: ["action"],
        },
      },
      steps: {
        type: "array",
        items: {
          type: "object",
          properties: {
            action: { type: "string" },
            color: { type: "string" },
            target: { type: "string" },
            text: { type: "string" },
            direction: { type: "string" },
            distance: { type: "integer" },
            expect: { type: "string" },
            repeat: { type: "integer" },
            x: { type: "number" },
            y: { type: "number" },
          },
          required: ["action"],
        },
      },
    },
    required: ["goal"],
  },
};

export const PHONE_MAP = {
  name: "phone_map",
  description: "حدّث خريطة الشاشة فقط لصناديق نسبية من 0 إلى 1. لا تغيّر الخطة المحفوظة.",
  parameters: {
    type: "object",
    properties: {
      targets: PHONE_TASK.parameters.properties.targets,
    },
    required: ["targets"],
  },
};

export const PHONE_GUIDE =
  "إذا أرسل Nexus أدوات شاشة أو لمس، اطلب لقطة إن لزم ثم خطّط مرة واحدة عبر phone_task. إن كانت الشجرة فارغة فأعد targets بصناديق نسبية 0..1 على كامل الصورة، وخطوات مرتبة مع expect وrepeat. بعدها العين واليد تنفّذان من الخريطة المحفوظة. إذا طُلبت خريطة الشاشة فأعد phone_map فقط. لا تدفع ولا تشترِ ولا تنفق عملة مميزة ولا ترسل ولا تحذف قبل سؤال المالك.";

type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type PhoneDriveResult = {
  call?: ToolCall;
  text?: string;
  report: string;
  imageUrl: string;
  askModel: boolean;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return null;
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

function resultKeys(content: unknown): string[] {
  if (typeof content === "string") {
    const trimmed = content.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return Object.keys(parsed as Record<string, unknown>).slice(0, 8);
      } catch {
        return ["text"];
      }
    }
    return extractImageUrl(content) ? ["image"] : ["text"];
  }
  if (content && typeof content === "object" && !Array.isArray(content)) return Object.keys(content as Record<string, unknown>).slice(0, 8);
  return Array.isArray(content) ? ["parts"] : [];
}

function latestScreenContent(messages: unknown): { content: unknown; shape: Record<string, unknown> } | null {
  if (!Array.isArray(messages)) return null;
  const names = callNames(messages);
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const record = asRecord(messages[i]);
    if (!record) continue;
    if (record.role === "user") {
      const image = extractImageUrl(record.content);
      if (image) return { content: record.content, shape: { role: "user", kind: "image" } };
      if (i < messages.length - 1) break;
      continue;
    }
    if (record.role !== "tool") continue;
    const id = typeof record.tool_call_id === "string" ? record.tool_call_id : "";
    const name = (typeof record.name === "string" && record.name) || names.get(id) || "";
    const image = extractImageUrl(record.content);
    const kind = image ? "image" : typeof record.content === "string" && record.content.trim().startsWith("{") ? "json" : "text";
    return { content: record.content, shape: { role: "tool", name, kind } };
  }
  return null;
}

function newCall(name: string, args: Record<string, unknown>): ToolCall {
  return { id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

function approved(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const record = asRecord(messages[i]);
    if (!record || record.role !== "user" || typeof record.content !== "string") continue;
    return /موافق|أوافق|نعم نفّذ|approved|confirm/i.test(record.content);
  }
  return false;
}

function parseActions(value: unknown): PhoneAction[] {
  if (!Array.isArray(value)) return [];
  const actions: PhoneAction[] = [];
  for (const item of value.slice(0, 12)) {
    const record = asRecord(item);
    if (!record || typeof record.action !== "string") continue;
    actions.push({
      action: record.action,
      target: typeof record.target === "string" ? record.target : "",
      color: typeof record.color === "string" ? record.color : "",
      text: typeof record.text === "string" ? record.text : "",
      direction: typeof record.direction === "string" ? record.direction : "",
      distance: typeof record.distance === "number" ? record.distance : 0,
      expect: typeof record.expect === "string" ? record.expect : "",
      repeat: typeof record.repeat === "number" && record.repeat > 0 ? Math.min(record.repeat, 12) : 1,
      x: typeof record.x === "number" ? record.x : undefined,
      y: typeof record.y === "number" ? record.y : undefined,
    });
  }
  return actions;
}

function planFromArgs(args: Record<string, unknown>): PhonePlan {
  return {
    goal: typeof args.goal === "string" ? args.goal : "",
    mode: typeof args.mode === "string" ? args.mode : "react",
    rules: parseActions(args.rules),
    steps: parseActions(args.steps),
    stopText: typeof args.stopText === "string" ? args.stopText : "",
    stopColorGone: typeof args.stopColorGone === "string" ? args.stopColorGone : "",
    maxActions: typeof args.maxActions === "number" && args.maxActions > 0 ? Math.min(args.maxActions, 24) : 12,
  };
}

function parseTargets(value: unknown, view: PhoneView): ScreenBox[] {
  if (!Array.isArray(value)) return [];
  const boxes: ScreenBox[] = [];
  for (const item of value.slice(0, 16)) {
    const record = asRecord(item);
    if (!record || typeof record.label !== "string") continue;
    let x = Number(record.x);
    let y = Number(record.y);
    let w = Number(record.w);
    let h = Number(record.h);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;
    if (x <= 1 && y <= 1 && w <= 1 && h <= 1) {
      x *= view.width;
      y *= view.height;
      w *= view.width;
      h *= view.height;
    }
    const box = { label: record.label.slice(0, 40), x, y, w, h };
    boxes.push(view.raster ? refineBox(view.raster, box) : box);
  }
  return boxes;
}

function rememberMap(session: PhoneSession, view: PhoneView, boxes: ScreenBox[]) {
  if (boxes.length === 0 || view.hash === "none") return;
  const keys = Object.keys(session.maps);
  if (keys.length >= 8 && !session.maps[mapKey(view)]) delete session.maps[keys[0]];
  session.maps[mapKey(view)] = boxes;
}

function applyCachedMap(session: PhoneSession, view: PhoneView): PhoneView {
  const cached = session.maps[mapKey(view)];
  if (cached) view.targets = cached;
  return view;
}

function treeUseful(view: PhoneView): boolean {
  return view.elements.some((item) => item.text && item.text !== "عنصر" && (item.bounds || item.x || item.y));
}

function needsMap(session: PhoneSession, view: PhoneView): boolean {
  if (!view.imageUrl || treeUseful(view) || view.targets.length > 0 || !session.plan) return false;
  if (session.maps[mapKey(view)]) return false;
  return [...session.plan.rules, ...session.plan.steps].some((item) => Boolean(item.target));
}

function goalDone(plan: PhonePlan, view: PhoneView, session: PhoneSession): boolean {
  if (plan.stopText && labelVisible(view, plan.stopText)) return true;
  if (plan.stopColorGone && !view.blobs.some((item) => item.color === plan.stopColorGone)) return true;
  if (plan.mode === "steps" && plan.steps.length > 0 && session.stepIndex >= plan.steps.length) return true;
  return false;
}

function chooseAction(plan: PhonePlan, view: PhoneView, stepIndex: number, geometry: Geometry): PhoneAction | null {
  if (plan.mode === "steps") {
    for (let index = stepIndex; index < plan.steps.length; index += 1) {
      const step = plan.steps[index];
      if ((step.target || step.color) && !resolvePoint(view, step, 0, geometry)) continue;
      return step;
    }
    return null;
  }
  for (const rule of plan.rules) {
    if (rule.color && view.blobs.some((blob) => blob.color === rule.color)) return rule;
    if (rule.target && (findTextTarget(view, rule.target) || view.targets.some((item) => labelsMatch(item.label, rule.target || "")))) return rule;
    if (!rule.color && !rule.target) return rule;
  }
  return plan.steps[stepIndex] ?? null;
}

function safetyQuestion(action: PhoneAction, view: PhoneView, messages: unknown, geometry: Geometry): string | null {
  const point = resolvePoint(view, action, 0, geometry);
  const label = point?.label || action.target || action.text || "";
  if (!sensitiveLabel(label) && !sensitiveLabel(action.target || "")) return null;
  if (approved(messages)) return null;
  return `هل توافق على تنفيذ «${label || action.action}»؟ لن أنفّذ دفعًا أو شراءً أو إنفاق عملة مميزة أو إرسالًا أو حذفًا أو تغيير إعدادات قبل موافقتك.`;
}

function expectedChange(session: PhoneSession, view: PhoneView): boolean {
  const pending = session.pending;
  if (!pending) return true;
  if (pending.expect === "__close__") return !closeTarget(view) || pending.fingerprint !== view.fingerprint;
  if (session.plan?.stopText && labelVisible(view, session.plan.stopText)) return true;
  if (pending.expect) return labelVisible(view, pending.expect);
  if (pending.color) {
    const blob = view.blobs.find((item) => item.color === pending.color);
    if (!blob) return true;
    return Math.hypot(blob.x - pending.x, blob.y - pending.y) > 12;
  }
  return pending.fingerprint !== view.fingerprint;
}

function missionReport(session: PhoneSession, ok: boolean): string {
  const elapsed = session.startedAt ? Date.now() - session.startedAt : 0;
  const goal = session.plan?.goal || "المهمة";
  const head = ok ? "تم التنفيذ." : "توقفت المهمة.";
  return `${head} الهدف: ${goal}. الأفعال: ${session.actions}. الحلقات: ${session.loops}. الزمن: ${elapsed}ms. استدعاءات Gemini: ${session.geminiCalls}.`;
}

function geometryOf(session: PhoneSession, view: PhoneView, content: unknown): Geometry {
  const hint = readDeviceHint(content);
  const next = inferGeometry(view.width, view.height, hint);
  noteMonitorDetail("geometry", {
    shot: `${next.shotW}x${next.shotH}`,
    device: `${next.deviceW}x${next.deviceH}`,
    orientation: next.orientation,
    scale_x: next.scaleX,
    scale_y: next.scaleY,
    shot_source: view.imageUrl ? "screenshot" : "default",
    device_source: hint ? "metadata" : view.imageUrl ? "inferred" : "default",
  });
  if (!sameGeometry(session.geometry, next)) {
    session.geometry = next;
    logGeometry(next);
  }
  return session.geometry || next;
}

async function finish(messages: unknown, key: string, session: PhoneSession, started: number, result: PhoneDriveResult, geminiCalls: number): Promise<PhoneDriveResult> {
  const ms = Date.now() - started;
  notePhoneStep(ms, geminiCalls);
  console.log(JSON.stringify({ event: "phone_step", ms, gemini_calls: geminiCalls }));
  const saveKey = result.call && !firstToolCallId(messages) ? await phoneSessionKey(messages, result.call.id) : key;
  if (saveKey !== key) {
    const thumb = loadPhoneThumb(key);
    if (thumb) savePhoneThumb(saveKey, thumb);
  }
  await savePhoneSession(saveKey, session);
  return result;
}

function ask(session: PhoneSession, report: string, imageUrl: string, mapOnly: boolean): PhoneDriveResult {
  session.geminiCalls += 1;
  return { report: mapOnly ? `خريطة الشاشة\n${report}` : report, imageUrl, askModel: true };
}

async function act(key: string, session: PhoneSession, started: number, phoneTools: PhoneTool[], view: PhoneView, geometry: Geometry, messages: unknown, action: PhoneAction, advance: boolean): Promise<PhoneDriveResult> {
  const report = formatPhoneView(view);
  const question = safetyQuestion(action, view, messages, geometry);
  if (question) return finish(messages, key, session, started, { text: question, report, imageUrl: view.imageUrl, askModel: false }, 0);
  const built = buildPhoneCall(phoneTools, action, view, geometry, 0);
  if (!built) {
    session.failures += 1;
    return finish(messages, key, session, started, ask(session, `${report}\nتعذر تحويل الفعل إلى أداة Nexus.`, view.imageUrl, false), 1);
  }
  const calls = batchCalls(phoneTools, [built]);
  const chosen = calls[0];
  const point = resolvePoint(view, action, 0, geometry);
  noteMonitorDecision(`ضغط «${point?.label || action.target || action.action}» لأن الخطة طلبت ${action.action}${action.expect ? ` والمتوقع ${action.expect}` : ""}. الإحداثيات على اللقطة ${Math.round(point?.x ?? 0)},${Math.round(point?.y ?? 0)}.`);
  session.actions += 1;
  session.pending = {
    action: action.action,
    fingerprint: view.fingerprint,
    x: point?.x ?? 0,
    y: point?.y ?? 0,
    color: action.color || "",
    expect: action.expect || "",
  };
  if (advance && session.repeatLeft <= 0) session.repeatLeft = action.repeat || 1;
  return finish(messages, key, session, started, { call: newCall(chosen.name, chosen.args), report, imageUrl: view.imageUrl, askModel: false }, 0);
}

function nextAction(session: PhoneSession, view: PhoneView, geometry: Geometry): PhoneAction | null {
  const closer = closeTarget(view);
  if (closer && session.plan) return { action: "tap", target: closer.label, expect: "__close__" };
  if (/offer|popup|عرض|إعلان/i.test(view.note) && session.plan) {
    return { action: "tap", x: Math.round(view.width * 0.04), y: Math.round(view.height * 0.04), expect: "" };
  }
  if (!session.plan) return null;
  if (session.plan.mode === "steps") {
    for (let index = session.stepIndex; index < session.plan.steps.length; index += 1) {
      const step = session.plan.steps[index];
      if ((step.target || step.color) && !resolvePoint(view, step, 0, geometry)) continue;
      session.stepIndex = index;
      return step;
    }
    return null;
  }
  return chooseAction(session.plan, view, session.stepIndex, geometry);
}

export function compactPhoneMessages(messages: unknown, report: string): unknown {
  if (!Array.isArray(messages) || !report) return messages;
  const names = callNames(messages);
  return messages.map((message) => {
    const record = asRecord(message);
    if (!record || record.role !== "tool") return message;
    const id = typeof record.tool_call_id === "string" ? record.tool_call_id : "";
    const name = (typeof record.name === "string" && record.name) || names.get(id) || "";
    if (!/screenshot|screen|capture|ui|tree|accessibility|tap|swipe|drag/i.test(name) && !extractImageUrl(record.content)) return message;
    return { ...record, name: name || record.name, content: report };
  });
}

export async function drivePhoneTurn(messages: unknown, tools: PhoneTool[]): Promise<PhoneDriveResult | null> {
  const phoneTools = phoneToolsOf(tools);
  if (phoneTools.length === 0) return null;
  const started = Date.now();
  const screen = latestScreenContent(messages);
  logPhoneTools(phoneTools, screen ? [{ ...screen.shape, keys: resultKeys(screen.content) }] : []);
  noteMonitorDetail("screenTools", phoneTools.map((tool) => ({ name: tool.name, description: tool.description || "", parameters: tool.parameters || {} })));
  const key = await phoneSessionKey(messages);
  const session = await loadPhoneSession(key);
  if (session.failures >= 3) {
    return finish(messages, key, session, started, {
      text: "توقفت بعد ثلاث محاولات فاشلة. راجع الشاشة ثم أعد الطلب.",
      report: session.lastReport,
      imageUrl: "",
      askModel: false,
    }, 0);
  }

  const fallback = inferGeometry(720, 1600, null);
  if (!screen) {
    const capture = buildPhoneCall(phoneTools, { action: "screenshot" }, null, session.geometry || fallback);
    if (!capture) return null;
    session.askedCapture = true;
    return finish(messages, key, session, started, { call: newCall(capture.name, capture.args), report: "", imageUrl: "", askModel: false }, 0);
  }

  const view = applyCachedMap(session, readScreen(screen.content, loadPhoneThumb(key), session.plan?.goal.includes("شبكة") ?? false));
  savePhoneThumb(key, view.thumb);
  const geometry = geometryOf(session, view, screen.content);
  const report = formatPhoneView(view);
  noteMonitorDetail("eye", {
    size: `${view.width}x${view.height}`,
    targets: view.targets.map((item) => item.label),
    elements: view.elements.map((item) => item.text).slice(0, 12),
    blobs: view.blobs.map((item) => item.color),
    report: report.slice(0, 500),
  });
  session.lastReport = report;
  session.lastFingerprint = view.fingerprint;

  if (session.plan && needsMap(session, view)) {
    return finish(messages, key, session, started, ask(session, report, view.imageUrl, true), 1);
  }

  if (session.pending) {
    const ok = expectedChange(session, view);
    const pendingAction = session.pending;
    session.pending = null;
    if (!ok && session.retries < 1) {
      session.retries += 1;
      const action = nextAction(session, view, geometry);
      const retry = action ? buildPhoneCall(phoneTools, action, view, geometry, 10) : null;
      if (retry) {
        const point = action ? resolvePoint(view, action, 10, geometry) : null;
        session.pending = {
          action: action?.action || "tap",
          fingerprint: view.fingerprint,
          x: point?.x ?? 0,
          y: point?.y ?? 0,
          color: action?.color || "",
          expect: action?.expect || pendingAction.expect,
        };
        return finish(messages, key, session, started, { call: newCall(retry.name, retry.args), report, imageUrl: view.imageUrl, askModel: false }, 0);
      }
    } else if (!ok) {
      session.failures += 1;
      session.retries = 0;
      if (session.failures >= 3) {
        return finish(messages, key, session, started, {
          text: "توقفت بعد ثلاث محاولات فاشلة. راجع الشاشة ثم أعد الطلب.",
          report,
          imageUrl: view.imageUrl,
          askModel: false,
        }, 0);
      }
      return finish(messages, key, session, started, ask(session, `${report}\nالفعل لم يحقق التغيير المتوقع. يلزم نظر النموذج.`, view.imageUrl, false), 1);
    } else {
      session.retries = 0;
      if (session.plan?.mode === "steps" && pendingAction.expect !== "__close__") {
        const current = session.plan.steps[session.stepIndex];
        const stillHere = current?.target ? Boolean(resolvePoint(view, current, 0, geometry)) : false;
        if (stillHere && (session.repeatLeft || 1) > 1) {
          session.repeatLeft = Math.max(0, (session.repeatLeft || 1) - 1);
          session.loops += 1;
        } else {
          session.repeatLeft = 0;
          session.stepIndex += 1;
          while (session.stepIndex < session.plan.steps.length) {
            const next = session.plan.steps[session.stepIndex];
            if (!next.target || resolvePoint(view, next, 0, geometry)) break;
            session.stepIndex += 1;
          }
        }
      }
    }
  }

  if (!session.plan) {
    if (!session.startedAt) session.startedAt = Date.now();
    return finish(messages, key, session, started, ask(session, report, view.imageUrl, false), 1);
  }

  if (session.startedAt && Date.now() - session.startedAt > MISSION_MS) {
    const text = missionReport(session, false);
    session.plan = null;
    return finish(messages, key, session, started, { text, report, imageUrl: view.imageUrl, askModel: false }, 0);
  }

  if (goalDone(session.plan, view, session) || session.actions >= session.plan.maxActions) {
    const text = missionReport(session, true);
    session.plan = null;
    return finish(messages, key, session, started, { text, report, imageUrl: view.imageUrl, askModel: false }, 0);
  }

  const action = nextAction(session, view, geometry);
  if (!action) {
    return finish(messages, key, session, started, ask(session, `${report}\nلا قاعدة تطابق الشاشة.`, view.imageUrl, needsMap(session, view)), 1);
  }
  const closing = Boolean(closeTarget(view) && action.target === closeTarget(view)?.label);
  return act(key, session, started, phoneTools, view, geometry, messages, action, !closing);
}

export async function startPhonePlan(messages: unknown, tools: PhoneTool[], args: Record<string, unknown>): Promise<PhoneDriveResult> {
  const started = Date.now();
  const phoneTools = phoneToolsOf(tools);
  const key = await phoneSessionKey(messages);
  const session = await loadPhoneSession(key);
  session.plan = planFromArgs(args);
  session.stepIndex = 0;
  session.repeatLeft = session.plan.steps[0]?.repeat || 1;
  session.actions = 0;
  session.loops = 0;
  session.retries = 0;
  session.failures = 0;
  if (!session.startedAt) session.startedAt = Date.now();
  const screen = latestScreenContent(messages);
  if (!screen) {
    const capture = buildPhoneCall(phoneTools, { action: "screenshot" }, null, session.geometry || inferGeometry(720, 1600, null));
    if (!capture) {
      await savePhoneSession(key, session);
      return { text: "لا توجد أداة لقطة من Nexus.", report: "", imageUrl: "", askModel: false };
    }
    const call = newCall(capture.name, capture.args);
    const saveKey = firstToolCallId(messages) ? key : await phoneSessionKey(messages, call.id);
    await savePhoneSession(saveKey, session);
    return { call, report: "", imageUrl: "", askModel: false };
  }
  const view = readScreen(screen.content, loadPhoneThumb(key), session.plan.goal.includes("شبكة"));
  savePhoneThumb(key, view.thumb);
  const geometry = geometryOf(session, view, screen.content);
  rememberMap(session, view, parseTargets(args.targets, view));
  applyCachedMap(session, view);
  const report = formatPhoneView(view);
  noteMonitorDetail("eye", {
    size: `${view.width}x${view.height}`,
    targets: view.targets.map((item) => item.label),
    elements: view.elements.map((item) => item.text).slice(0, 12),
    blobs: view.blobs.map((item) => item.color),
    report: report.slice(0, 500),
  });
  session.lastReport = report;
  if (goalDone(session.plan, view, session)) {
    const text = missionReport(session, true);
    session.plan = null;
    return finish(messages, key, session, started, { text, report, imageUrl: view.imageUrl, askModel: false }, 0);
  }
  const action = nextAction(session, view, geometry);
  if (!action) {
    return finish(messages, key, session, started, ask(session, report, view.imageUrl, needsMap(session, view)), 1);
  }
  const closing = Boolean(closeTarget(view) && action.target === closeTarget(view)?.label);
  return act(key, session, started, phoneTools, view, geometry, messages, action, !closing);
}

export async function applyPhoneMap(messages: unknown, tools: PhoneTool[], args: Record<string, unknown>): Promise<PhoneDriveResult> {
  const started = Date.now();
  const phoneTools = phoneToolsOf(tools);
  const key = await phoneSessionKey(messages);
  const session = await loadPhoneSession(key);
  const screen = latestScreenContent(messages);
  if (!screen || !session.plan) {
    return finish(messages, key, session, started, { text: "لا توجد خطة أو شاشة لتحديث الخريطة.", report: "", imageUrl: "", askModel: false }, 0);
  }
  const view = readScreen(screen.content, loadPhoneThumb(key), false);
  savePhoneThumb(key, view.thumb);
  const geometry = geometryOf(session, view, screen.content);
  rememberMap(session, view, parseTargets(args.targets, view));
  applyCachedMap(session, view);
  const report = formatPhoneView(view);
  session.lastReport = report;
  if (session.pending) {
    const ok = expectedChange(session, view);
    const pendingExpect = session.pending.expect;
    session.pending = null;
    if (!ok) {
      session.failures += 1;
      if (session.failures >= 3) {
        return finish(messages, key, session, started, { text: "توقفت بعد ثلاث محاولات فاشلة. راجع الشاشة ثم أعد الطلب.", report, imageUrl: view.imageUrl, askModel: false }, 0);
      }
      return finish(messages, key, session, started, ask(session, `${report}\nالفعل لم يحقق التغيير المتوقع. يلزم نظر النموذج.`, view.imageUrl, false), 1);
    }
    session.retries = 0;
    if (session.plan.mode === "steps" && pendingExpect !== "__close__") {
      session.repeatLeft = Math.max(0, (session.repeatLeft || 1) - 1);
      if (session.repeatLeft > 0) session.loops += 1;
      else session.stepIndex += 1;
    }
  }
  if (goalDone(session.plan, view, session) || session.actions >= session.plan.maxActions) {
    const text = missionReport(session, true);
    session.plan = null;
    return finish(messages, key, session, started, { text, report, imageUrl: view.imageUrl, askModel: false }, 0);
  }
  const action = nextAction(session, view, geometry);
  if (!action) return finish(messages, key, session, started, { text: missionReport(session, false), report, imageUrl: view.imageUrl, askModel: false }, 0);
  const closing = Boolean(closeTarget(view) && action.target === closeTarget(view)?.label);
  return act(key, session, started, phoneTools, view, geometry, messages, action, !closing);
}

export async function scaleClientPhoneCalls(messages: unknown, tools: PhoneTool[], calls: ToolCall[]): Promise<ToolCall[]> {
  const phoneTools = phoneToolsOf(tools);
  if (phoneTools.length === 0 || calls.length === 0) return calls;
  const key = await phoneSessionKey(messages);
  const session = await loadPhoneSession(key);
  const screen = latestScreenContent(messages);
  const view = screen ? readScreen(screen.content, null, false) : null;
  const geometry = session.geometry || inferGeometry(view?.width || 720, view?.height || 1600, screen ? readDeviceHint(screen.content) : null);
  return calls.map((call) => {
    if (!/tap|click|swipe|scroll|drag|press|touch/i.test(call.function.name)) return call;
    const tool = phoneTools.find((item) => item.name === call.function.name);
    if (!tool) return call;
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
    } catch {
      return call;
    }
    const next = { ...args };
    for (const [name, value] of Object.entries(args)) {
      if (typeof value !== "number") continue;
      const axis = /y/i.test(name) ? "y" : /x/i.test(name) ? "x" : "";
      if (!axis) continue;
      if (usesRatio(tool, name) && value <= 1) continue;
      const shot = axis === "x" ? geometry.shotW : geometry.shotH;
      const scale = axis === "x" ? geometry.scaleX : geometry.scaleY;
      const deviceSize = axis === "x" ? geometry.deviceW : geometry.deviceH;
      const pixel = value <= 1 ? value * shot : value <= shot + 2 ? value : value / scale;
      next[name] = coordValue(tool, name, Math.round(pixel * scale), deviceSize);
    }
    console.log(JSON.stringify({ event: "phone_action", name: call.function.name, ...Object.fromEntries(Object.entries(next).filter(([, value]) => typeof value === "number")) }));
    return { ...call, function: { ...call.function, arguments: JSON.stringify(next) } };
  });
}

export function phoneToolsFromClient(tools: Array<Record<string, unknown>>): PhoneTool[] {
  return tools.map((tool) => ({
    name: String(tool.name ?? ""),
    description: typeof tool.description === "string" ? tool.description : "",
    parameters: tool.parameters && typeof tool.parameters === "object" ? tool.parameters as Record<string, unknown> : undefined,
  }));
}

export { emptyPhoneSession, findPhoneTool };
