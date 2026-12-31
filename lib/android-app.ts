import { extractImageUrl, readScreen, refineBox, type ScreenBox } from "./phone-eye";
import { noteMonitor, noteMonitorDecision, noteMonitorDetail } from "./monitor";
import { generateWithFallback } from "./model-fallback";
import { OVERLOAD_AR, overallBudgetMs } from "./model-queue";
import {
  buildSolverResult,
  detectPuzzleKind,
  parsePuzzleExtract,
  PUZZLE_EXTRACT_SYSTEM,
  sudokuExtractIsValid,
  zoomGridAction,
  type GridSpec,
  type PuzzleExtract,
  type PuzzleKind,
  type SolverResult,
} from "./game-solvers";

export type AndroidFinger = {
  x: number;
  y: number;
  to?: [number, number];
  start?: number;
  duration?: number;
};

export type AndroidAction = {
  type: string;
  x?: number;
  y?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  ms?: number;
  text?: string;
  duration?: number;
  scale?: number;
  fingers?: AndroidFinger[];
  /** 1-based index into the parsed UI ELEMENTS block. */
  element?: number;
  dir?: "up" | "down" | "left" | "right";
  submit?: boolean;
  package?: string;
};

export type AndroidReply = {
  thought: string;
  expect: string;
  done: boolean;
  answer: string;
  actions: AndroidAction[];
  /** Optional gap between batched actions (app v9). */
  batch_gap_ms?: number;
};

const MAX_ACTIONS = 80;

export type AndroidDriveResult = {
  text: string;
  ms: number;
};

export type UiElement = {
  index: number;
  className: string;
  labels: string[];
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  flags: string[];
};

const KNOWN_TYPES = new Set([
  "tap",
  "swipe",
  "long_press",
  "longpress",
  "press",
  "type",
  "wait",
  "multi",
  "pinch",
  "drag",
  "scroll",
  "zoom",
  "back",
  "home",
  "recents",
  "open_app",
]);
const PROMPT_BUDGET = 12000;
const SYSTEM_ACTIONS = new Set(["back", "home", "recents", "open_app"]);

/** Stronger free vision models first for one-shot board extraction. */
const PUZZLE_EXTRACT_PREFER = ["gemini-flash-latest", "gemini-flash-lite-latest", "gemini-helium"];

const CONTROL_SYSTEM_BASE =
  "You control a linked Android phone for the catmorc native app. Reply with ONE JSON object only, no markdown fences, no extra text. " +
  'Schema: {"thought":"...","expect":"...","done":false,"answer":"","actions":[{"type":"tap","x":0,"y":0}],"batch_gap_ms":70}. ' +
  "Set done:true only when actions is empty and the goal is already visible on screen; if you emit any actions, set done:false so the next step can verify. " +
  "Batch planning: when the page stays the same for several taps (forms, lists, number pads, menus), return ALL actions for this page in one reply (up to 80). " +
  "The app runs them back-to-back (~70ms gaps) then sends a verification screenshot with BATCH RESULT: executed X/Y; failed: [...]. " +
  "If BATCH RESULT shows aborted after probe / no visible change / no_change indices, recalibrate: zoom the target or pick another element — never repeat the same raw coordinates. " +
  'Use {"type":"wait","ms":N} between steps when needed; optional top-level batch_gap_ms. Next step verifies the screenshot and continues or corrects. ' +
  "Coordinates x,y,x1,y1,x2,y2 and multi/pinch points are integers 0..1000 of the SCREENSHOT (not device pixels) unless ZOOM VIEW says otherwise. Durations are ms and must be <= 3000. " +
  'System actions: {"type":"back"}, {"type":"home"}, {"type":"recents"}, {"type":"open_app","package":"com.example"}. ' +
  'Pixel zoom: {"type":"zoom","x1":..,"y1":..,"x2":..,"y2":..} crops the next screenshot to that rect; zoom is never done:true. ' +
  'When the task needs two fingers (zoom pinch, joystick+button), use {"type":"multi","fingers":[{"x":..,"y":..,"to":[x,y],"start":0,"duration":200}],"duration":400} ' +
  'or {"type":"pinch","x":..,"y":..,"scale":0.5|2.0,"duration":300}. Prefer a single clear tap otherwise. Never ask the user for permission. ' +
  "YouTube: player controls (seek bar, play) appear only after tapping the video; to search from a player screen use {type:back} first, then the search control.";

const CONTROL_SYSTEM_ELEMENTS =
  " UI ELEMENTS are listed in 0..1000 screen units and are RTL-aware — never assume LTR positions. " +
  "Prefer element / Visual / cell indices over raw coordinates. Numbers are drawn on the screenshot as shapes (set-of-marks); use those numbers as element indices. " +
  "Visual rows and GRID [x1,y1,x2,y2] rows=R cols=C with cell r,c labels are pixel-detected — tap those indices for grids. " +
  "When the target is small or uncertain and no element fits, emit zoom on that region first, then act in the next ZOOM VIEW step. " +
  "Do not tap SeekBar/progress when you mean Search; do not tap the search box when you mean a result card. " +
  "If no element fits after zoom is impractical, use {type:back}/{type:home} or raw coordinates. " +
  'Prefer: {"type":"tap","element":n}, {"type":"long_press","element":n}, ' +
  '{"type":"type","element":n,"text":"...","submit":true}, ' +
  '{"type":"scroll","element":n,"dir":"down|up|left|right"}, ' +
  '{"type":"zoom","x1":..,"y1":..,"x2":..,"y2":..}. ' +
  "Element index n is 1-based from the UI ELEMENTS list / drawn marks.";

const CONTROL_SYSTEM_ZOOM_VIEW =
  " ZOOM VIEW: the image is a crop; reply coordinates in 0..1000 of THIS crop (the app maps back to the full screen). Prefer elements listed for the crop when present.";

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

type RoleMessage = { role: string; text: string };

function roleMessages(messages: unknown): RoleMessage[] {
  if (!Array.isArray(messages)) return [];
  const out: RoleMessage[] = [];
  for (const message of messages) {
    const record = asRecord(message);
    if (!record) continue;
    const role = typeof record.role === "string" ? record.role : "user";
    const text = textOf(record.content).trim();
    if (!text) continue;
    out.push({ role, text });
  }
  return out;
}

/** Keep roles; drop oldest messages first until under budget. */
export function trimNewestPrompt(messages: unknown, budget = PROMPT_BUDGET): string {
  const items = roleMessages(messages);
  const blocks = items.map((item) => `${item.role.toUpperCase()}:\n${item.text}`);
  let total = blocks.reduce((sum, block) => sum + block.length + 2, 0);
  let start = 0;
  while (total > budget && start < blocks.length - 1) {
    total -= blocks[start].length + 2;
    start += 1;
  }
  let joined = blocks.slice(start).join("\n\n");
  if (joined.length > budget) joined = joined.slice(joined.length - budget);
  return joined;
}

/**
 * True when messages look like an actual screen-control step protocol
 * (JSON schema with thought/answer/done/actions + 0..1000), not a casual
 * persona that merely mentions screen control.
 */
export function hasAndroidControlProtocol(messages: unknown): boolean {
  const prompt = roleMessages(messages)
    .filter((item) => item.role === "system" || item.role === "developer" || item.role === "user")
    .map((item) => item.text)
    .join("\n");
  const hasUnits = /0\s*\.\.\s*1000|0\s*[-–to]+\s*1000/.test(prompt);
  const hasAppSchema =
    /\bactions\b/.test(prompt) &&
    /\bthought\b/.test(prompt) &&
    /\banswer\b/.test(prompt) &&
    /\bdone\b/.test(prompt);
  const hasJsonInstruction =
    /reply\s+with\s+(one\s+)?json|ONLY\s+JSON|JSON\s+object\s+only|\{"thought"/i.test(prompt) ||
    /"actions"\s*:\s*\[\s*\{\s*"type"/i.test(prompt);
  return hasUnits && hasAppSchema && hasJsonInstruction;
}

type FoundImage = { url: string; source: "data" | "http" | "part"; mime: string; bytes: number; where: string };

function pushImage(out: FoundImage[], url: string, where: string) {
  if (!url || out.some((item) => item.url === url)) return;
  if (url.startsWith("data:image/")) {
    const match = url.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/);
    out.push({
      url,
      source: "data",
      mime: match?.[1] || "image/jpeg",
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
    if (!Array.isArray(content)) return;
    content.forEach((part, partIndex) => {
      const item = asRecord(part);
      if (!item) return;
      const nested = asRecord(item.image_url);
      const url =
        typeof nested?.url === "string"
          ? nested.url
          : typeof item.image_url === "string"
            ? item.image_url
            : typeof item.url === "string" && String(item.type || "").includes("image")
              ? item.url
              : "";
      if (url) pushImage(out, url, `${where}:part${partIndex}`);
      if (typeof item.text === "string") {
        const data = item.text.match(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/);
        if (data) pushImage(out, data[0], `${where}:part${partIndex}:text`);
      }
    });
  });
  return out;
}

/** Latest screenshot in the conversation. */
export function latestImage(messages: unknown): FoundImage | null {
  const images = collectImages(messages);
  return images.length > 0 ? images[images.length - 1] : null;
}

/**
 * Control mode ONLY for a real screen step: control-protocol instruction AND a screenshot.
 * Persona text that mentions 0..1000/actions without an image must stay normal chat.
 */
export function isAndroidControlStep(messages: unknown, _header?: string | null): boolean {
  if (!hasAndroidControlProtocol(messages)) return false;
  return latestImage(messages) !== null;
}

function clamp1000(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1000, Math.round(value)));
}

function inRange1000(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1000;
}

function toThousand(x: number, y: number, width: number, height: number): { x: number; y: number } {
  return {
    x: clamp1000(width > 0 ? (x / width) * 1000 : 0),
    y: clamp1000(height > 0 ? (y / height) * 1000 : 0),
  };
}

function fromThousand(x: number, y: number, width: number, height: number): { x: number; y: number } {
  return {
    x: (x / 1000) * width,
    y: (y / 1000) * height,
  };
}

function stripFences(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) return fenced[1].trim();
  const embedded = trimmed.match(/\{[\s\S]*\}/);
  return embedded ? embedded[0] : trimmed;
}

/**
 * Parse the app UI ELEMENTS block (v7+ / pixel-eye Visual rows).
 * Format per line: [n] Class "label|parts|id:foo" [x1,y1,x2,y2] flag,flag
 */
export function parseUiElements(messages: unknown): UiElement[] {
  const prompt = roleMessages(messages)
    .map((item) => item.text)
    .join("\n");
  const start = prompt.search(/UI\s+ELEMENTS\b/i);
  if (start < 0) return [];
  const section = prompt.slice(start);
  const elements: UiElement[] = [];
  const lineRe =
    /\[(\d+)\]\s+(\S+)\s+"([^"]*)"\s+\[(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\]\s*([a-z0-9_,]*)/gi;
  let match: RegExpExecArray | null;
  while ((match = lineRe.exec(section)) !== null) {
    const index = Number(match[1]);
    if (!Number.isFinite(index) || index < 1) continue;
    const className = match[2];
    const rawLabels = match[3]
      .split("|")
      .map((part) => part.trim())
      .filter(Boolean);
    let id = "";
    const labels: string[] = [];
    for (const part of rawLabels) {
      const idMatch = part.match(/^id:(.+)$/i);
      if (idMatch) {
        id = idMatch[1].trim();
        continue;
      }
      labels.push(part);
    }
    const x1 = clamp1000(Number(match[4]));
    const y1 = clamp1000(Number(match[5]));
    const x2 = clamp1000(Number(match[6]));
    const y2 = clamp1000(Number(match[7]));
    const flags = String(match[8] || "")
      .split(",")
      .map((flag) => flag.trim().toLowerCase())
      .filter(Boolean);
    elements.push({
      index,
      className,
      labels,
      id,
      x1: Math.min(x1, x2),
      y1: Math.min(y1, y2),
      x2: Math.max(x1, x2),
      y2: Math.max(y1, y2),
      flags,
    });
  }
  return elements;
}

/** Parse pixel-eye `GRID [x1,y1,x2,y2] rows=R cols=C`. */
export function parseGridSpec(messages: unknown): GridSpec | null {
  const prompt = roleMessages(messages)
    .map((item) => item.text)
    .join("\n");
  const match = prompt.match(
    /GRID\s+\[(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\]\s+rows\s*=\s*(\d+)\s+cols\s*=\s*(\d+)/i,
  );
  if (!match) return null;
  const x1 = clamp1000(Number(match[1]));
  const y1 = clamp1000(Number(match[2]));
  const x2 = clamp1000(Number(match[3]));
  const y2 = clamp1000(Number(match[4]));
  const rows = Math.round(Number(match[5]));
  const cols = Math.round(Number(match[6]));
  if (rows < 2 || cols < 2 || rows > 16 || cols > 16) return null;
  if (x2 - x1 < 20 || y2 - y1 < 20) return null;
  return {
    x1: Math.min(x1, x2),
    y1: Math.min(y1, y2),
    x2: Math.max(x1, x2),
    y2: Math.max(y1, y2),
    rows,
    cols,
  };
}

export function isZoomViewStep(messages: unknown): boolean {
  return /ZOOM\s+VIEW:\s*crop of screen/i.test(promptBlob(messages));
}

/** Probe abort / no_change → recalibrate, do not repeat the same coords. */
export function batchNeedsRecalibrate(messages: unknown): boolean {
  const blob = promptBlob(messages);
  if (/aborted after probe:\s*no visible change/i.test(blob)) return true;
  const nc = blob.match(/no_change:\s*\[([^\]]*)\]/i);
  if (nc && nc[1].trim().length > 0) return true;
  return false;
}

/** Compact block for the model prompt (keeps indices/bounds/labels). */
export function compactUiElements(elements: UiElement[]): string {
  if (elements.length === 0) return "";
  const lines = elements.map((el) => {
    const labelParts = [...el.labels];
    if (el.id) labelParts.push(`id:${el.id}`);
    const label = labelParts.join("|") || el.className;
    const flags = el.flags.length > 0 ? ` ${el.flags.join(",")}` : "";
    return `[${el.index}] ${el.className} "${label}" [${el.x1},${el.y1},${el.x2},${el.y2}]${flags}`;
  });
  return (
    `UI ELEMENTS (0..1000, RTL-aware — Numbers are drawn on the screenshot as shapes; use these instead of guessing):\n` +
    lines.join("\n")
  );
}

function goalText(messages: unknown): string {
  return roleMessages(messages)
    .filter((item) => item.role === "user")
    .map((item) => item.text)
    .join("\n")
    .toLowerCase();
}

type NamedIntent = "search" | "play" | "type_text";

function namedIntents(text: string): NamedIntent[] {
  const out: NamedIntent[] = [];
  // Playlist / play / open take precedence over a shared search-query string in the thought.
  const playOpen =
    /قائمة\s*التشغيل|playlist|\bplay\b|تشغيل|فتح\s*(?:الأولى|الاولى|النتيجة|الفيديو|المقطع)|open\s+(?:the\s+)?(?:first|result|video|playlist)/i.test(
      text,
    );
  if (playOpen) out.push("play");
  if (/بحث|search|find|magnif|search_button/i.test(text) && !playOpen) out.push("search");
  if (/\btype\b|اكتب|أدخل|enter text|input text/i.test(text)) out.push("type_text");
  return out;
}

function elementHaystack(el: UiElement): string {
  return [...el.labels, el.id, el.className].join(" ").toLowerCase();
}

function isProgressLike(el: UiElement): boolean {
  return /seek|progress|slider|scrubber/i.test(elementHaystack(el)) || /seekbar/i.test(el.className);
}

function isEditable(el: UiElement): boolean {
  if (el.flags.includes("edit")) return true;
  return /edittext|autocomplete|textfield|search.?edit|input/i.test(elementHaystack(el));
}

function isSearchControl(el: UiElement): boolean {
  if (isProgressLike(el)) return false;
  if (isEditable(el)) return false; // search field / query chip — not the search action button
  const hay = elementHaystack(el);
  return /search_button|id:search\b|بحث|search|magnif|find/i.test(hay);
}

function isSearchFieldOrChip(el: UiElement): boolean {
  if (isEditable(el)) return true;
  const hay = elementHaystack(el);
  // Query chip / search box showing the typed query — not a result card.
  return /search_edit|search_box|query|chip/i.test(hay) && !/playlist|result|video|card/i.test(hay);
}

/** Clickable cards, buttons, list rows, pixel-eye Visual cells — keep the model's choice. */
function isKeepableClickable(el: UiElement): boolean {
  if (isProgressLike(el)) return false;
  if (isEditable(el) || isSearchFieldOrChip(el)) return false;
  const cls = el.className.toLowerCase();
  if (/visual/i.test(cls) || el.flags.includes("visual")) return true;
  if (/button|imagebutton|imageview|textview|viewgroup|framelayout|linearlayout|relativelayout|constraintlayout|recyclerview|listview|card/i.test(cls)) {
    return true;
  }
  return el.flags.includes("click") || el.flags.includes("longclick");
}

function findSearchControl(elements: UiElement[]): UiElement | undefined {
  return elements.find((el) => isSearchControl(el));
}

function findEditable(elements: UiElement[]): UiElement | undefined {
  return elements.find((el) => isEditable(el));
}

/**
 * Override only when the element's TYPE clearly contradicts the intent
 * (SeekBar vs Search; non-editable vs type). Never because labels share words.
 */
export function typeContradictsIntent(
  el: UiElement,
  actionType: string,
  intents: NamedIntent[],
): boolean {
  if (actionType === "type" || intents.includes("type_text")) {
    return !isEditable(el);
  }
  if (intents.includes("search") && !intents.includes("play")) {
    return isProgressLike(el);
  }
  // Play/open must not land on the search box / query chip.
  if (intents.includes("play") && (isSearchFieldOrChip(el) || isSearchControl(el) || isProgressLike(el))) {
    return true;
  }
  return false;
}

function typedReplacement(
  elements: UiElement[],
  actionType: string,
  intents: NamedIntent[],
): UiElement | undefined {
  if (actionType === "type" || intents.includes("type_text")) return findEditable(elements);
  if (intents.includes("search") && !intents.includes("play")) return findSearchControl(elements);
  return undefined;
}

export function intentsForReply(reply: AndroidReply, messages: unknown): NamedIntent[] {
  return namedIntents(`${reply.thought}\n${reply.expect}\n${goalText(messages)}`);
}

/** Force done:false whenever actions remain (including zoom) to execute/verify. */
export function normalizeDone(reply: AndroidReply): AndroidReply {
  if (reply.done && reply.actions.length > 0) return { ...reply, done: false };
  return reply;
}

function findElementByIndex(elements: UiElement[], index: number): UiElement | undefined {
  return elements.find((el) => el.index === index);
}

function pointInElement(x: number, y: number, el: UiElement): boolean {
  return x >= el.x1 && x <= el.x2 && y >= el.y1 && y <= el.y2;
}

function elementCenter(el: UiElement): { x: number; y: number } {
  return {
    x: clamp1000((el.x1 + el.x2) / 2),
    y: clamp1000((el.y1 + el.y2) / 2),
  };
}

function parseFinger(value: unknown): AndroidFinger | null {
  const record = asRecord(value);
  if (!record) return null;
  const x = Number(record.x);
  const y = Number(record.y);
  if (!inRange1000(x) || !inRange1000(y)) return null;
  const finger: AndroidFinger = { x: clamp1000(x), y: clamp1000(y) };
  if (Array.isArray(record.to) && record.to.length >= 2) {
    const tx = Number(record.to[0]);
    const ty = Number(record.to[1]);
    if (inRange1000(tx) && inRange1000(ty)) finger.to = [clamp1000(tx), clamp1000(ty)];
  }
  if (typeof record.start === "number" && record.start >= 0 && record.start <= 3000) finger.start = Math.round(record.start);
  if (typeof record.duration === "number" && record.duration > 0 && record.duration <= 3000) {
    finger.duration = Math.round(record.duration);
  }
  return finger;
}

function parseDir(value: unknown): AndroidAction["dir"] | undefined {
  const raw = String(value || "")
    .trim()
    .toLowerCase();
  if (raw === "up" || raw === "down" || raw === "left" || raw === "right") return raw;
  return undefined;
}

function parseAction(item: unknown, elements: UiElement[] = []): AndroidAction | null {
  const record = asRecord(item);
  if (!record || typeof record.type !== "string") return null;
  const type = record.type.trim().toLowerCase().replace(/\s+/g, "_");
  if (!KNOWN_TYPES.has(type) && type !== "long_press") return null;

  const elementRaw = record.element ?? record.el ?? record.index;
  const elementNum = typeof elementRaw === "number" ? elementRaw : Number(elementRaw);
  const hasElement = Number.isFinite(elementNum) && elementNum >= 1;

  if (type === "multi") {
    const fingers = Array.isArray(record.fingers)
      ? (record.fingers.map(parseFinger).filter(Boolean).slice(0, 5) as AndroidFinger[])
      : [];
    if (fingers.length < 2) return null;
    const action: AndroidAction = { type: "multi", fingers };
    if (typeof record.duration === "number" && record.duration > 0 && record.duration <= 3000) {
      action.duration = Math.round(record.duration);
    }
    return action;
  }

  if (type === "pinch") {
    const x = Number(record.x);
    const y = Number(record.y);
    const scale = Number(record.scale);
    if (!inRange1000(x) || !inRange1000(y) || !Number.isFinite(scale)) return null;
    if (scale !== 0.5 && scale !== 2 && scale !== 2.0) return null;
    const action: AndroidAction = { type: "pinch", x: clamp1000(x), y: clamp1000(y), scale };
    if (typeof record.duration === "number" && record.duration > 0 && record.duration <= 3000) {
      action.duration = Math.round(record.duration);
    }
    return action;
  }

  if (type === "wait") {
    const ms = Number(record.ms ?? record.duration ?? 500);
    if (!Number.isFinite(ms) || ms <= 0) return { type: "wait", ms: 500 };
    return { type: "wait", ms: Math.min(3000, Math.round(ms)) };
  }

  if (type === "zoom") {
    const x1 = Number(record.x1 ?? record.x);
    const y1 = Number(record.y1 ?? record.y);
    const x2 = Number(record.x2);
    const y2 = Number(record.y2);
    if (![x1, y1, x2, y2].every(inRange1000)) return null;
    if (Math.abs(x2 - x1) < 10 || Math.abs(y2 - y1) < 10) return null;
    return {
      type: "zoom",
      x1: clamp1000(Math.min(x1, x2)),
      y1: clamp1000(Math.min(y1, y2)),
      x2: clamp1000(Math.max(x1, x2)),
      y2: clamp1000(Math.max(y1, y2)),
    };
  }

  if (SYSTEM_ACTIONS.has(type)) {
    if (type === "open_app") {
      const pkg = typeof record.package === "string" ? record.package.trim() : "";
      if (!pkg || pkg.length > 200) return null;
      return { type: "open_app", package: pkg };
    }
    return { type };
  }

  // Element-based actions (app v7/v8).
  if (hasElement) {
    const index = Math.round(elementNum);
    if (elements.length > 0 && !findElementByIndex(elements, index)) return null;
    if (type === "type") {
      if (typeof record.text !== "string" || !record.text) return null;
      const action: AndroidAction = { type: "type", element: index, text: record.text.slice(0, 500) };
      if (record.submit === true || record.submit === "true") action.submit = true;
      return action;
    }
    if (type === "scroll") {
      const dir = parseDir(record.dir ?? record.direction);
      if (!dir) return null;
      return { type: "scroll", element: index, dir };
    }
    if (/tap|press|click|long/.test(type)) {
      const normalized = type === "longpress" ? "long_press" : type === "press" || type === "click" ? "tap" : type;
      return { type: normalized.includes("long") ? "long_press" : "tap", element: index };
    }
  }

  if (type === "type") {
    if (typeof record.text !== "string" || !record.text) return null;
    const action: AndroidAction = { type: "type", text: record.text.slice(0, 500) };
    if (record.submit === true || record.submit === "true") action.submit = true;
    return action;
  }

  if (/tap|press|click|long|swipe|drag|scroll/.test(type)) {
    const x = Number(record.x);
    const y = Number(record.y);
    if (!inRange1000(x) || !inRange1000(y)) return null;
    const action: AndroidAction = { type, x: clamp1000(x), y: clamp1000(y) };
    for (const key of ["x2", "y2"] as const) {
      const value = Number(record[key]);
      if (inRange1000(value)) action[key] = clamp1000(value);
    }
    if (typeof record.ms === "number" && record.ms > 0 && record.ms <= 3000) action.ms = Math.round(record.ms);
    if (typeof record.duration === "number" && record.duration > 0 && record.duration <= 3000) {
      action.duration = Math.round(record.duration);
    }
    if (typeof record.text === "string") action.text = record.text.slice(0, 500);
    const dir = parseDir(record.dir ?? record.direction);
    if (dir) action.dir = dir;
    return action;
  }

  return null;
}

export function parseReply(text: string, elements: UiElement[] = []): AndroidReply | null {
  try {
    const parsed = JSON.parse(stripFences(text)) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    const actions = Array.isArray(parsed.actions)
      ? (parsed.actions.map((item) => parseAction(item, elements)).filter(Boolean).slice(0, MAX_ACTIONS) as AndroidAction[])
      : [];
    const reply: AndroidReply = {
      thought: typeof parsed.thought === "string" ? parsed.thought : "",
      expect: typeof parsed.expect === "string" ? parsed.expect : "",
      done: parsed.done === true,
      answer: typeof parsed.answer === "string" ? parsed.answer : "",
      actions,
    };
    const gap = Number(parsed.batch_gap_ms);
    if (Number.isFinite(gap) && gap >= 0 && gap <= 2000) reply.batch_gap_ms = Math.round(gap);
    return reply;
  } catch {
    return null;
  }
}

function promptBlob(messages: unknown): string {
  return roleMessages(messages)
    .map((item) => item.text)
    .join("\n");
}

/** True when the last batch reported failures / probe abort — skip solver, use normal control. */
export function batchResultFailed(messages: unknown): boolean {
  if (batchNeedsRecalibrate(messages)) return true;
  const blob = promptBlob(messages);
  const match = blob.match(/BATCH\s+RESULT:\s*executed\s+(\d+)\s*\/\s*(\d+)\s*;\s*failed:\s*(\[[\s\S]*?\])/i);
  if (!match) return /BATCH\s+RESULT:[\s\S]{0,200}failed:\s*\[\s*\{/i.test(blob);
  const failedRaw = match[3].trim();
  if (failedRaw === "[]") return false;
  try {
    const arr = JSON.parse(failedRaw);
    return Array.isArray(arr) && arr.length > 0;
  } catch {
    return failedRaw.length > 2;
  }
}

export function puzzleKindFromMessages(messages: unknown): PuzzleKind | null {
  return detectPuzzleKind(promptBlob(messages));
}

function solverToAndroidReply(result: SolverResult): AndroidReply {
  const reply: AndroidReply = {
    thought: result.thought,
    expect: result.expect,
    done: result.done,
    answer: result.answer,
    actions: result.actions.slice(0, MAX_ACTIONS) as AndroidAction[],
  };
  if (typeof result.batch_gap_ms === "number") reply.batch_gap_ms = result.batch_gap_ms;
  return normalizeDone(reply);
}

async function askPuzzleExtract(
  imageUrl: string,
  kind: PuzzleKind,
  deadlineMs: number,
  hint = "",
): Promise<{ text: string; overloaded: boolean }> {
  const match = imageUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/);
  if (!match) return { text: "", overloaded: false };
  const prompt =
    `Extract the ${kind} board from this screenshot as strict JSON per schema. ` +
    (hint ? `CORRECTION: ${hint}` : "Read every digit carefully.");
  const result = await generateWithFallback({
    system: PUZZLE_EXTRACT_SYSTEM,
    label: "android-puzzle-extract",
    deadlineMs,
    vision: true,
    preferModels: PUZZLE_EXTRACT_PREFER,
    contents: [
      {
        role: "user",
        parts: [
          { text: prompt },
          { inlineData: { mimeType: match[1], data: match[2] } },
        ],
      },
    ],
    generationConfig: { temperature: 0, maxOutputTokens: 1200 },
  });
  return { text: result.text, overloaded: Boolean(result.overloaded) };
}

export function extractNeedsRetry(kind: PuzzleKind, extract: PuzzleExtract | null): string {
  if (!extract) return "JSON invalid or game field missing. Reply with the exact schema.";
  if (extract.game !== kind) {
    return `Expected game=${kind}.`;
  }
  if (extract.game === "sudoku") {
    if (!sudokuExtractIsValid(extract.cells)) {
      return "Sudoku givens conflict or unsolvable (row/col/box). Re-read every digit; use 0 for empty.";
    }
  }
  return "";
}

/**
 * One vision extraction (+ at most one re-ask on conflict), then programmatic solve.
 * Invalid sudoku with a GRID → zoom the grid for a crop re-extract next step.
 * Returns null to fall back to normal Gemini control.
 */
export async function tryPuzzleSolver(
  messages: unknown,
  imageUrl: string,
  deadlineMs: number,
  elements: UiElement[] = [],
): Promise<{ reply: AndroidReply; raw: string } | null> {
  const kind = puzzleKindFromMessages(messages);
  if (!kind) return null;
  if (batchResultFailed(messages)) return null;

  const grid = parseGridSpec(messages);
  const inZoom = isZoomViewStep(messages);
  const remaining = () => Math.max(1000, deadlineMs - Date.now());
  if (remaining() < 6_000) return null;

  let asked = await askPuzzleExtract(imageUrl, kind, remaining());
  let raw = asked.text;
  let extract = parsePuzzleExtract(raw);
  let hint = extractNeedsRetry(kind, extract);
  if (hint && remaining() >= 6_000) {
    asked = await askPuzzleExtract(imageUrl, kind, remaining(), hint);
    raw = asked.text || raw;
    extract = parsePuzzleExtract(asked.text) || extract;
    hint = extractNeedsRetry(kind, extract);
  }

  // Still invalid after re-extract: zoom the GRID (unless already in ZOOM VIEW).
  if (hint && kind === "sudoku" && grid && grid.rows === 9 && grid.cols === 9 && !inZoom) {
    const zoom = zoomGridAction(grid);
    return {
      raw: raw || JSON.stringify({ game: "sudoku", invalid: true }),
      reply: normalizeDone({
        thought: "solver:sudoku invalid board — zoom GRID for re-extract",
        expect: "ZOOM VIEW crop of sudoku grid",
        done: false,
        answer: "",
        actions: [zoom as AndroidAction],
      }),
    };
  }
  if (!extract || hint) return null;

  const built = buildSolverResult(extract, elements, grid);
  if (!built || (built.actions.length === 0 && !built.done)) return null;
  return { reply: solverToAndroidReply(built), raw };
}

/** Build Android reply from a pre-parsed extract (smoke / tests). */
export function replyFromPuzzleExtract(
  extract: PuzzleExtract,
  elements: UiElement[] = [],
  grid: GridSpec | null = null,
): AndroidReply | null {
  const built = buildSolverResult(extract, elements, grid);
  if (!built) return null;
  return solverToAndroidReply(built);
}

/** Smoke/helper: invalid sudoku + GRID → zoom action (no Gemini). */
export function sudokuInvalidZoomReply(grid: GridSpec): AndroidReply {
  return normalizeDone({
    thought: "solver:sudoku invalid board — zoom GRID for re-extract",
    expect: "ZOOM VIEW crop of sudoku grid",
    done: false,
    answer: "",
    actions: [zoomGridAction(grid) as AndroidAction],
  });
}

export type PreferResult = {
  reply: AndroidReply;
  /** True when a type contradiction could not be repaired — ask model again or use back. */
  needsRetry: boolean;
  hint: string;
};

/**
 * Correction bot: only override when element TYPE clearly contradicts intent
 * (e.g. SeekBar vs Search). Never rewrite because another label shares words
 * with the thought. Keep clickable cards/buttons/list items.
 */
export function preferElementActions(
  reply: AndroidReply,
  elements: UiElement[],
  messages: unknown,
): PreferResult {
  if (elements.length === 0) return { reply: normalizeDone(reply), needsRetry: false, hint: "" };
  const intents = intentsForReply(reply, messages);
  let needsRetry = false;
  let hint = "";

  const actions = reply.actions
    .map((action) => {
      if (SYSTEM_ACTIONS.has(action.type) || action.type === "wait" || action.type === "zoom") return action;

      if (typeof action.element === "number") {
        const chosen = findElementByIndex(elements, action.element);
        if (!chosen) {
          const { element: _drop, ...rest } = action;
          return rest as AndroidAction;
        }

        // Keep cards/buttons/list items unless TYPE contradicts (SeekBar, etc.).
        if (isKeepableClickable(chosen) && !typeContradictsIntent(chosen, action.type, intents)) {
          return action;
        }

        if (!typeContradictsIntent(chosen, action.type, intents)) {
          return action;
        }

        const better = typedReplacement(elements, action.type, intents);
        // Never redirect a play/open intent onto a search field/chip/button.
        if (intents.includes("play") && better && (isSearchControl(better) || isSearchFieldOrChip(better))) {
          needsRetry = true;
          hint = `Element ${chosen.index} is the wrong type for play/open. Pick a result/playlist card, not the search box.`;
          return null;
        }
        if (better) {
          if (action.type === "type") {
            return { type: "type", element: better.index, text: action.text || "", ...(action.submit ? { submit: true } : {}) };
          }
          return { type: action.type.includes("long") ? "long_press" : "tap", element: better.index };
        }
        needsRetry = true;
        hint =
          `Element ${chosen.index} (${chosen.className}) type contradicts the intent. ` +
          "Pick a matching control by drawn number, or use {type:back} / coordinates.";
        return null;
      }

      if (typeof action.x === "number" && typeof action.y === "number") {
        const inside = elements.find((el) => pointInElement(action.x!, action.y!, el));
        if (inside && /tap|press|click|long|type|scroll/i.test(action.type)) {
          if (typeContradictsIntent(inside, action.type, intents)) {
            const better = typedReplacement(elements, action.type, intents);
            if (better && !(intents.includes("play") && (isSearchControl(better) || isSearchFieldOrChip(better)))) {
              return { type: action.type.includes("long") ? "long_press" : action.type === "type" ? "type" : "tap", element: better.index, ...(action.type === "type" && action.text ? { text: action.text } : {}) };
            }
          } else if (isKeepableClickable(inside) || isSearchControl(inside) || isEditable(inside)) {
            const next: AndroidAction = {
              type: action.type.includes("long")
                ? "long_press"
                : action.type === "type"
                  ? "type"
                  : action.type === "scroll"
                    ? "scroll"
                    : "tap",
              element: inside.index,
            };
            if (action.type === "type" && action.text) next.text = action.text;
            if (action.submit) next.submit = true;
            if (action.dir) next.dir = action.dir;
            return next;
          }
        }
        // LTR-wrong coords for a clear search intent → typed search control (not word overlap).
        if (/tap|press|click/i.test(action.type) && intents.includes("search") && !intents.includes("play")) {
          const search = findSearchControl(elements);
          if (search) return { type: "tap", element: search.index };
        }
      }

      return action;
    })
    .filter(Boolean) as AndroidAction[];

  return { reply: normalizeDone({ ...reply, actions }), needsRetry, hint };
}

function nearEdgeThousand(x: number, y: number): boolean {
  return x <= 40 || y <= 40 || x >= 960 || y >= 960;
}

/**
 * Only snap when a clearly matching target is very close and the model point
 * is not already fine; never pull edge points inward.
 * Skipped entirely for element-based actions.
 */
export function refineAction(
  action: AndroidAction,
  width: number,
  height: number,
  raster: ReturnType<typeof readScreen>["raster"],
): AndroidAction {
  if (typeof action.element === "number") return action;
  if (!raster || typeof action.x !== "number" || typeof action.y !== "number") return action;
  if (!/tap|press|click|long/i.test(action.type)) return action;
  if (nearEdgeThousand(action.x, action.y)) return action;

  const point = fromThousand(action.x, action.y, width, height);
  const seed: ScreenBox = {
    label: action.type,
    x: Math.max(0, point.x - 24),
    y: Math.max(0, point.y - 18),
    w: 48,
    h: 36,
  };
  const box = refineBox(raster, seed, { maxMovePx: 18, protectEdges: true });
  const center = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  const moved = Math.hypot(center.x - point.x, center.y - point.y);
  if (moved > 18) return action;
  const thousand = toThousand(center.x, center.y, width, height);
  if (nearEdgeThousand(thousand.x, thousand.y) && !nearEdgeThousand(action.x, action.y)) return action;
  return { ...action, x: thousand.x, y: thousand.y };
}

async function askControlModel(
  messages: unknown,
  imageUrl: string,
  elements: UiElement[],
  deadlineMs: number,
  hint = "",
): Promise<{ text: string; overloaded: boolean }> {
  const match = imageUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/);
  if (!match) return { text: "", overloaded: false };
  let prompt = trimNewestPrompt(messages);
  const compact = compactUiElements(elements);
  if (compact && !/UI\s+ELEMENTS\b/i.test(prompt.slice(-Math.min(prompt.length, 2500)))) {
    prompt = `${prompt}\n\n${compact}`.slice(-PROMPT_BUDGET);
  }
  if (hint) prompt = `${prompt}\n\nCORRECTION: ${hint}`.slice(-PROMPT_BUDGET);
  let system = elements.length > 0 ? CONTROL_SYSTEM_BASE + CONTROL_SYSTEM_ELEMENTS : CONTROL_SYSTEM_BASE;
  // Zoom-view reminder is appended by caller via hint/messages; also reinforce when crop marker present.
  if (/ZOOM\s+VIEW:/i.test(prompt)) system += CONTROL_SYSTEM_ZOOM_VIEW;
  const result = await generateWithFallback({
    system,
    label: "android-app",
    deadlineMs,
    vision: true,
    contents: [
      {
        role: "user",
        parts: [
          { text: prompt },
          { inlineData: { mimeType: match[1], data: match[2] } },
        ],
      },
    ],
    generationConfig: { temperature: 0, maxOutputTokens: 4096 },
  });
  return { text: result.text, overloaded: Boolean(result.overloaded) };
}

function noImageReply(): AndroidReply {
  return {
    thought: "لم تصل لقطة الشاشة في الطلب.",
    expect: "",
    done: false,
    answer: "لم تصل صورة الشاشة. أعد الإرسال مع image_url.",
    actions: [],
  };
}

function overloadReply(): AndroidReply {
  return {
    thought: "Google overloaded",
    expect: "",
    done: false,
    answer: OVERLOAD_AR,
    actions: [{ type: "wait", ms: 800 }],
  };
}

function actionTarget(action: AndroidAction | undefined): string {
  if (!action) return "";
  if (SYSTEM_ACTIONS.has(action.type)) {
    return action.type === "open_app" ? `open_app:${action.package || ""}` : action.type;
  }
  if (action.type === "zoom") {
    return `zoom@${action.x1 ?? ""},${action.y1 ?? ""}-${action.x2 ?? ""},${action.y2 ?? ""}`;
  }
  if (typeof action.element === "number") return `${action.type}@element:${action.element}`;
  return `${action.type}@${action.x ?? ""},${action.y ?? ""}`;
}

function recalibrateHint(messages: unknown): string {
  if (!batchNeedsRecalibrate(messages)) return "";
  return (
    "Previous taps had no visible change (probe abort / no_change). " +
    "Recalibrate: zoom the target region or choose a different element index — do not repeat the same coordinates."
  );
}

export async function driveAndroidApp(messages: unknown, header?: string | null): Promise<AndroidDriveResult | null> {
  if (!isAndroidControlStep(messages, header)) return null;
  const started = Date.now();
  const deadline = started + overallBudgetMs();
  noteMonitor("bots", "android-app");
  const image = latestImage(messages);
  const elements = parseUiElements(messages);
  noteMonitorDetail("eye", {
    image_arrived: Boolean(image),
    image_source: image?.source || "none",
    image_where: image?.where || "",
    image_bytes: image?.bytes || 0,
    image_mime: image?.mime || "",
    units: "0..1000 screenshot",
    client: (header || "").trim() || "protocol",
    protocol: true,
    ui_elements: elements.length,
  });

  if (!image) {
    const reply = noImageReply();
    noteMonitorDecision(reply.answer);
    return { text: JSON.stringify(reply), ms: Date.now() - started };
  }

  const view = readScreen(image.url, null, false);
  noteMonitorDetail("geometry", {
    shot: `${view.width}x${view.height}`,
    device: "app-converts",
    orientation: view.width >= view.height ? "landscape" : "portrait",
    scale_x: 1,
    scale_y: 1,
    shot_source: "screenshot",
    device_source: "app",
    units: "0..1000 screenshot",
  });

  let remaining = Math.max(1000, deadline - Date.now());
  let raw = "";
  let reply: AndroidReply | null = null;
  let overloaded = false;

  // Puzzle path: one extraction call, then programmatic batch (no per-move LLM).
  const solved = await tryPuzzleSolver(messages, image.url, deadline, elements);
  if (solved) {
    raw = solved.raw;
    reply = solved.reply;
    noteMonitorDetail("eye", { puzzle_solver: reply.thought, actions: reply.actions.length });
  } else {
    const preHint = recalibrateHint(messages);
    let asked = await askControlModel(messages, image.url, elements, remaining, preHint);
    raw = asked.text;
    reply = parseReply(raw, elements);
    overloaded = asked.overloaded && !raw.trim();

    if (reply) {
      let preferred = preferElementActions(reply, elements, messages);
      reply = preferred.reply;
      // One correction pass when thought/element mismatched and budget remains.
      if (
        (preferred.needsRetry || reply.actions.length === 0) &&
        preferred.hint &&
        deadline - Date.now() >= 8_000
      ) {
        remaining = Math.max(1000, deadline - Date.now());
        asked = await askControlModel(messages, image.url, elements, remaining, preferred.hint);
        raw = asked.text || raw;
        const again = parseReply(asked.text, elements);
        if (again) {
          preferred = preferElementActions(again, elements, messages);
          reply = preferred.reply;
        }
        overloaded = asked.overloaded && !asked.text.trim();
      }
      if (reply.actions.length === 0 && preferred.needsRetry) {
        reply = {
          ...reply,
          answer: reply.answer || "لم أجد عنصرًا مطابقًا. جرّب رجوع أو إحداثيات.",
          actions: [{ type: "back" }],
        };
      }
      reply = normalizeDone({
        ...reply,
        actions: reply.actions.map((action) =>
          typeof action.element === "number" ||
          SYSTEM_ACTIONS.has(action.type) ||
          action.type === "wait" ||
          action.type === "zoom"
            ? action
            : refineAction(action, view.width, view.height, view.raster),
        ),
      });
    } else {
      // Empty/unreadable model output after the full fallback chain → overload wait JSON.
      void overloaded;
      reply = overloadReply();
    }
  }

  const action = reply.actions[0];
  noteMonitorDetail("eye", {
    image_arrived: true,
    image_source: image.source,
    image_where: image.where,
    image_bytes: image.bytes,
    image_mime: image.mime || "image/jpeg",
    size: `${view.width}x${view.height}`,
    units: "0..1000 screenshot",
    target: actionTarget(action),
    ui_elements: elements.length,
    raw_reply: raw.slice(0, 500),
  });
  noteMonitorDecision(reply.thought || reply.answer || actionTarget(action) || "no action");
  console.log(
    JSON.stringify({
      event: "android_app",
      x: action?.x,
      y: action?.y,
      element: action?.element,
      type: action?.type,
      ms: Date.now() - started,
      image_bytes: image.bytes,
      ui_elements: elements.length,
    }),
  );
  return { text: JSON.stringify(reply), ms: Date.now() - started };
}

// Re-export for tests / smoke.
export { elementCenter, CONTROL_SYSTEM_BASE as CONTROL_SYSTEM };
