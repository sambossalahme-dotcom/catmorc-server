import { createHash } from "node:crypto";
import { extractImageUrl, formatPhoneView, mapKey, readScreen, refineBox, type PhoneView, type ScreenBox } from "./phone-eye";
import { inferGeometry, logGeometry, readDeviceHint, type Geometry } from "./phone-geometry";
import { noteMonitor, noteMonitorDecision, noteMonitorDetail } from "./monitor";
import { loadPhoneSession, loadPhoneThumb, savePhoneSession, savePhoneThumb, type PhoneSession } from "./phone-session";

export type NexusUnits = "pixels" | "thousand" | "ratio";

export type NexusAction = {
  type: string;
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  text?: string;
  ms?: number;
  duration?: number;
};

export type NexusReply = {
  thought: string;
  expect: string;
  actions: NexusAction[];
};

export type NexusDriveResult = {
  text: string;
  ms: number;
  geminiCalls: number;
};

const MARKERS = /GOAL\s*:[\s\S]{0,400}(?:PREVIOUS\s+STEPS\s*:|SKILL\s+CARD|YOU\s+EXPECTED)|PREVIOUS\s+STEPS\s*:|SKILL\s+CARD\s+FOR\s+THIS\s+APP/i;
const ACTION_TYPES = ["tap", "swipe", "long_press", "longpress", "press", "type", "wait", "screenshot", "scroll", "drag"] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return null;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const record = asRecord(part);
      if (!record) return typeof part === "string" ? part : "";
      if (typeof record.text === "string") return record.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

export function isNexusGameProtocol(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  let blob = "";
  for (const message of messages) {
    const record = asRecord(message);
    if (!record) continue;
    if (record.role === "system" || record.role === "user" || record.role === "developer") {
      blob += `\n${textOf(record.content)}`;
    }
  }
  // Native Android app uses thought/answer/done + device= metadata; leave that path alone.
  if (/0\s*\.\.\s*1000/.test(blob) && /\banswer\b/.test(blob) && /device\s*=\s*\d/i.test(blob)) return false;
  return MARKERS.test(blob);
}

function allPromptText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  return messages
    .map((message) => {
      const record = asRecord(message);
      return record ? textOf(record.content) : "";
    })
    .join("\n");
}

export function detectUnits(prompt: string): NexusUnits {
  if (/0\s*[-–to]+\s*1000|out of 1000|\/\s*1000|normalized\s*(?:to\s*)?1000|scale\s*1000/i.test(prompt)) return "thousand";
  if (/0\s*[-–.]+\s*1\b|ratios?|fraction|normalized\s*(?:0|coords|coordinates)/i.test(prompt) && !/1000/.test(prompt)) return "ratio";
  return "pixels";
}

export function detectActionTypes(prompt: string): string[] {
  const found = ACTION_TYPES.filter((type) => new RegExp(`\\b${type.replace("_", "[ _-]?")}\\b`, "i").test(prompt));
  return found.length > 0 ? found : ["tap", "swipe", "wait"];
}

function field(prompt: string, name: string): string {
  const match = prompt.match(new RegExp(`${name}\\s*:\\s*([^\\n]+)`, "i"));
  return match ? match[1].trim().slice(0, 200) : "";
}

function previousFails(prompt: string): Array<{ x: number; y: number }> {
  const fails: Array<{ x: number; y: number }> = [];
  const re = /(?:نقر|tap|click|press)[^\n(]*\((\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\)[^\n]*(?:لم تتغير|no change|unchanged|did not change)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(prompt))) {
    fails.push({ x: Number(match[1]), y: Number(match[2]) });
  }
  return fails;
}

function wantedLabels(prompt: string): string[] {
  const goal = field(prompt, "GOAL");
  const skill = prompt.match(/SKILL CARD[\s\S]{0,800}/i)?.[0] || "";
  const blob = `${goal}\n${skill}`;
  const labels = ["BATTLE", "SHOP", "START", "CLOSE", "Missions", "Quests", "Campaign", "Auto", "Replay", "Claim", "Collect"];
  return labels.filter((label) => new RegExp(label, "i").test(blob));
}

type FoundImage = { url: string; source: "data" | "http" | "part"; mime: string; bytes: number; where: string };

function pushImage(out: FoundImage[], url: string, where: string) {
  if (!url || out.some((item) => item.url === url)) return;
  if (url.startsWith("data:image/")) {
    const match = url.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/);
    out.push({
      url,
      source: "data",
      mime: match?.[1] || "image/png",
      bytes: match ? Math.floor((match[2].length * 3) / 4) : 0,
      where,
    });
    return;
  }
  if (/^https?:\/\//i.test(url)) {
    out.push({ url: url.slice(0, 500), source: "http", mime: "", bytes: 0, where });
  }
}

function collectImages(messages: unknown): FoundImage[] {
  const out: FoundImage[] = [];
  if (!Array.isArray(messages)) return out;
  messages.forEach((message, index) => {
    const record = asRecord(message);
    if (!record) return;
    const role = typeof record.role === "string" ? record.role : "unknown";
    const where = `${role}#${index}`;
    const content = record.content;
    if (typeof content === "string") {
      const data = content.match(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/);
      if (data) pushImage(out, data[0], `${where}:text`);
      const extracted = extractImageUrl(content);
      if (extracted) pushImage(out, extracted, `${where}:extract`);
      return;
    }
    if (Array.isArray(content)) {
      content.forEach((part, partIndex) => {
        const item = asRecord(part);
        if (!item) return;
        const nested = asRecord(item.image_url);
        const url = typeof nested?.url === "string" ? nested.url : typeof item.image_url === "string" ? item.image_url : typeof item.url === "string" ? item.url : "";
        if (url) pushImage(out, url, `${where}:part${partIndex}`);
        if (typeof item.text === "string") {
          const data = item.text.match(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/);
          if (data) pushImage(out, data[0], `${where}:part${partIndex}:text`);
        }
      });
    }
  });
  return out.slice(0, 4);
}

function toUnits(geometry: Geometry, shotX: number, shotY: number, units: NexusUnits): { x: number; y: number } {
  const deviceX = shotX * geometry.scaleX;
  const deviceY = shotY * geometry.scaleY;
  if (units === "ratio") {
    return {
      x: Math.round((deviceX / geometry.deviceW) * 1000) / 1000,
      y: Math.round((deviceY / geometry.deviceH) * 1000) / 1000,
    };
  }
  if (units === "thousand") {
    return {
      x: Math.round((deviceX / geometry.deviceW) * 1000),
      y: Math.round((deviceY / geometry.deviceH) * 1000),
    };
  }
  return { x: Math.round(deviceX), y: Math.round(deviceY) };
}

function nearFail(units: NexusUnits, point: { x: number; y: number }, fails: Array<{ x: number; y: number }>): boolean {
  const slack = units === "ratio" ? 0.04 : units === "thousand" ? 40 : 48;
  return fails.some((fail) => Math.hypot(fail.x - point.x, fail.y - point.y) <= slack);
}

function pickTarget(view: PhoneView, labels: string[]): ScreenBox | null {
  if (labels.length === 0) return null;
  for (const label of labels) {
    const box = view.targets.find(
      (item) => item.label.toLowerCase() === label.toLowerCase() || item.label.toLowerCase().includes(label.toLowerCase()),
    );
    if (box) return box;
  }
  // Do not tap a different target or a color blob when the requested label is missing.
  return null;
}

function replyJson(reply: NexusReply): string {
  return JSON.stringify(reply);
}

function safeNoImage(types: string[]): NexusReply {
  if (types.includes("wait")) {
    return { thought: "لم تصل لقطة الشاشة. أنتظر إطارًا جديدًا قبل أي لمس.", expect: "screenshot", actions: [{ type: "wait", ms: 800 }] };
  }
  if (types.includes("screenshot")) {
    return { thought: "لم تصل لقطة الشاشة. أطلب التقاط الشاشة أولًا.", expect: "screenshot", actions: [{ type: "screenshot" }] };
  }
  return { thought: "لم تصل لقطة الشاشة. لن أخمن إحداثياتًا عمياء.", expect: "screenshot", actions: [] };
}

async function askVisionMap(imageUrl: string, labels: string[]): Promise<ScreenBox[]> {
  const match = imageUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/);
  if (!match) return [];
  const { generateWithFallback } = await import("./model-fallback");
  const result = await generateWithFallback({
    label: "nexus-vision",
    deadlineMs: 8000,
    vision: true,
    contents: [
      {
        role: "user",
        parts: [
          {
            text: `Return ONLY JSON {"targets":[{"label":"NAME","x":0,"y":0,"w":0,"h":0}]} with normalized 0..1 boxes for these labels if visible: ${labels.join(", ") || "BATTLE, START, SHOP, CLOSE"}.`,
          },
          { inlineData: { mimeType: match[1], data: match[2] } },
        ],
      },
    ],
    generationConfig: { temperature: 0, maxOutputTokens: 400 },
  });
  const jsonMatch = result.text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return [];
  try {
    const parsed = JSON.parse(jsonMatch[0]) as { targets?: Array<Record<string, unknown>> };
    return Array.isArray(parsed.targets)
      ? parsed.targets
          .map((item) => ({
            label: String(item.label || "").slice(0, 40),
            x: Number(item.x),
            y: Number(item.y),
            w: Number(item.w),
            h: Number(item.h),
          }))
          .filter((item) => item.label && [item.x, item.y, item.w, item.h].every(Number.isFinite))
      : [];
  } catch {
    return [];
  }
}

function rememberMap(session: PhoneSession, view: PhoneView, boxes: ScreenBox[]) {
  if (boxes.length === 0 || view.hash === "none") return;
  const keys = Object.keys(session.maps);
  if (keys.length >= 8 && !session.maps[mapKey(view)]) delete session.maps[keys[0]];
  session.maps[mapKey(view)] = boxes;
}

function gameSessionKey(messages: unknown): string {
  const prompt = allPromptText(messages);
  const goal = field(prompt, "GOAL") || prompt.slice(0, 120);
  const app = field(prompt, "APP") || "game";
  return createHash("sha256").update(`nexus-game\n${app}\n${goal}`).digest("hex").slice(0, 24);
}

export async function driveNexusGame(messages: unknown): Promise<NexusDriveResult | null> {
  if (!isNexusGameProtocol(messages)) return null;
  const started = Date.now();
  noteMonitor("bots", "nexus-game");
  const prompt = allPromptText(messages);
  const units = detectUnits(prompt);
  const types = detectActionTypes(prompt);
  const fails = previousFails(prompt);
  const labels = wantedLabels(prompt);
  const images = collectImages(messages);
  const image = images[0] || null;

  noteMonitorDetail("eye", {
    image_arrived: Boolean(image),
    image_source: image?.source || "none",
    image_where: image?.where || "",
    image_bytes: image?.bytes || 0,
    units,
    actions_allowed: types,
  });

  if (!image) {
    const reply = safeNoImage(types);
    noteMonitorDecision(reply.thought);
    return { text: replyJson(reply), ms: Date.now() - started, geminiCalls: 0 };
  }

  const key = gameSessionKey(messages);
  const session = await loadPhoneSession(key);
  if (!session.startedAt) session.startedAt = Date.now();
  const content = image.url.includes("device:") ? image.url : `${image.url}\n${prompt.slice(0, 200)}`;
  let view = readScreen(content, loadPhoneThumb(key), false);
  savePhoneThumb(key, view.thumb);
  const hint = readDeviceHint(prompt) || readDeviceHint(content);
  const geometry = inferGeometry(view.width, view.height, hint);
  session.geometry = geometry;
  logGeometry(geometry);
  noteMonitorDetail("geometry", {
    shot: `${geometry.shotW}x${geometry.shotH}`,
    device: `${geometry.deviceW}x${geometry.deviceH}`,
    orientation: geometry.orientation,
    scale_x: geometry.scaleX,
    scale_y: geometry.scaleY,
    shot_source: "screenshot",
    device_source: hint ? "metadata" : "inferred",
    units,
  });

  const cached = session.maps[mapKey(view)];
  let geminiCalls = 0;
  if (cached?.length) {
    view.targets = cached;
  } else {
    const raw = await askVisionMap(image.url, labels.length ? labels : ["BATTLE", "START", "SHOP", "CLOSE"]);
    geminiCalls = 1;
    const boxes: ScreenBox[] = [];
    for (const item of raw) {
      let box = item;
      if (item.x <= 1 && item.y <= 1 && item.w <= 1 && item.h <= 1) {
        box = {
          label: item.label,
          x: item.x * view.width,
          y: item.y * view.height,
          w: item.w * view.width,
          h: item.h * view.height,
        };
      }
      boxes.push(view.raster ? refineBox(view.raster, box) : box);
    }
    rememberMap(session, view, boxes);
    view.targets = boxes;
  }

  noteMonitorDetail("eye", {
    image_arrived: true,
    image_source: image.source,
    image_where: image.where,
    image_bytes: image.bytes,
    size: `${view.width}x${view.height}`,
    targets: view.targets.map((item) => item.label),
    blobs: view.blobs.map((item) => item.color),
    report: formatPhoneView(view).slice(0, 400),
    units,
  });

  const target = pickTarget(view, labels);
  if (!target) {
    const reply: NexusReply = {
      thought: labels.length
        ? `لم أجد الهدف المطلوب (${labels.join(", ")}). أنتظر بدل النقر على هدف آخر.`
        : "وصلت لقطة لكن لم أجد الهدف المطلوب. أنتظر إطارًا أوضح.",
      expect: labels[0] || "target",
      actions: types.includes("wait") ? [{ type: "wait", ms: 800 }] : [],
    };
    noteMonitorDecision(reply.thought);
    await savePhoneSession(key, session);
    return { text: replyJson(reply), ms: Date.now() - started, geminiCalls };
  }

  const center = { x: target.x + target.w / 2, y: target.y + target.h / 2 };
  let point = toUnits(geometry, center.x, center.y, units);
  if (nearFail(units, point, fails)) {
    const adjusted = toUnits(geometry, center.x + 12, center.y + 8, units);
    if (!nearFail(units, adjusted, fails)) point = adjusted;
  }
  if (nearFail(units, point, fails)) {
    const reply: NexusReply = {
      thought: `تجنبت إعادة النقر على (${point.x},${point.y}) لأن الخطوة السابقة لم تغيّر الشاشة.`,
      expect: "new screen",
      actions: types.includes("wait") ? [{ type: "wait", ms: 700 }] : [],
    };
    noteMonitorDecision(reply.thought);
    await savePhoneSession(key, session);
    return { text: replyJson(reply), ms: Date.now() - started, geminiCalls };
  }

  const actionType = types.includes("tap") ? "tap" : types[0] || "tap";
  const reply: NexusReply = {
    thought: `أضغط «${target.label}» بعد قراءة الشاشة ${view.width}x${view.height} وتحويل الإحداثيات إلى ${units}.`,
    expect: target.label,
    actions: [{ type: actionType, x: point.x, y: point.y }],
  };
  noteMonitorDecision(reply.thought);
  session.actions += 1;
  session.geminiCalls += geminiCalls;
  await savePhoneSession(key, session);
  console.log(JSON.stringify({ event: "nexus_game", units, x: point.x, y: point.y, label: target.label, ms: Date.now() - started, gemini_calls: geminiCalls }));
  return { text: replyJson(reply), ms: Date.now() - started, geminiCalls };
}
