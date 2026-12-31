import { findTextTarget, labelsMatch, type PhoneView, type ScreenBox } from "./phone-eye";
import { logTap, type Geometry } from "./phone-geometry";
import { coordValue, findPhoneTool, pickProp, type PhoneTool } from "./phone-tools";

export type PhoneAction = {
  action: string;
  target?: string;
  color?: string;
  text?: string;
  direction?: string;
  distance?: number;
  x?: number;
  y?: number;
  expect?: string;
  repeat?: number;
};

export type PhoneCall = { name: string; args: Record<string, unknown> };

const SENSITIVE = /pay|buy|purchase|checkout|subscribe|send|sms|delete|uninstall|payment|settings|gems|premium|crystal|دفع|شراء|ادفع|إرسال|ارسل|أرسل|حذف|إعدادات|اشترك|جواهر|ماسات/i;
const CLOSE = /^(x|×|close|skip|cancel|إغلاق|اغلاق|تخطي|إلغاء)$/i;

export function sensitiveLabel(text: string): boolean {
  return SENSITIVE.test(text);
}

export function closeTarget(view: PhoneView | null): ScreenBox | null {
  const box = view?.targets.find((item) => CLOSE.test(item.label.trim()) && !sensitiveLabel(item.label));
  if (box) return box;
  const element = view?.elements.find((item) => CLOSE.test(item.text.trim()) && !sensitiveLabel(item.text));
  if (!element) return null;
  return { label: element.text, x: element.x, y: element.y, w: 1, h: 1 };
}

function screenSize(view: PhoneView | null): { width: number; height: number } {
  return { width: view?.width || 720, height: view?.height || 1600 };
}

function setCoord(args: Record<string, unknown>, tool: PhoneTool, key: string, shotPixel: number, geometry: Geometry, axis: "x" | "y") {
  if (!key) return;
  const device = Math.round(shotPixel * (axis === "x" ? geometry.scaleX : geometry.scaleY));
  const size = axis === "x" ? geometry.deviceW : geometry.deviceH;
  args[key] = coordValue(tool, key, device, size);
}

function shotPoint(geometry: Geometry | null, x: number, y: number): { x: number; y: number } {
  if (!geometry) return { x, y };
  if (x >= 0 && y >= 0 && x <= 1 && y <= 1) return { x: x * geometry.shotW, y: y * geometry.shotH };
  if (x > geometry.shotW + 2 || y > geometry.shotH + 2) {
    return { x: x / geometry.scaleX, y: y / geometry.scaleY };
  }
  return { x, y };
}

export function resolvePoint(view: PhoneView | null, action: PhoneAction, adjust = 0, geometry: Geometry | null = null): { x: number; y: number; label: string } | null {
  if (action.color && view) {
    const blob = view.blobs.find((item) => item.color === action.color);
    if (blob) return { x: blob.x + adjust, y: blob.y, label: action.color };
  }
  if (action.target && view) {
    const element = findTextTarget(view, action.target);
    if (element) {
      const point = shotPoint(geometry, element.x, element.y);
      return { x: point.x + adjust, y: point.y, label: element.text };
    }
    const box = view.targets.find((item) => labelsMatch(item.label, action.target || ""));
    if (box) return { x: Math.round(box.x + box.w / 2) + adjust, y: Math.round(box.y + box.h / 2), label: box.label };
  }
  if (typeof action.x === "number" && typeof action.y === "number") {
    const point = shotPoint(geometry, action.x, action.y);
    return { x: point.x + adjust, y: point.y, label: action.target || "" };
  }
  return null;
}

export function buildPhoneCall(tools: PhoneTool[], action: PhoneAction, view: PhoneView | null, geometry: Geometry, adjust = 0): PhoneCall | null {
  const kind = action.action.trim().toLowerCase();
  const size = { width: geometry.shotW, height: geometry.shotH };
  if (kind === "screenshot" || kind === "read" || kind === "capture") {
    const tool = findPhoneTool(tools, /screenshot|screen|capture|ui[_-]?tree|accessibility/i);
    return tool ? { name: tool.name, args: {} } : null;
  }
  if (kind === "back" || kind === "home") {
    const tool = findPhoneTool(tools, kind === "back" ? /back|رجوع/i : /home/i);
    return tool ? { name: tool.name, args: {} } : null;
  }
  if (kind === "open" || kind === "launch") {
    const tool = findPhoneTool(tools, /open[_-]?app|launch/i);
    if (!tool) return null;
    const key = pickProp(tool, ["app", "name", "package", "target"]) || "app";
    return { name: tool.name, args: { [key]: action.target || action.text || "" } };
  }
  if (kind === "type" || kind === "input") {
    const tool = findPhoneTool(tools, /type|input|keyboard/i);
    if (!tool || !action.text) return null;
    const args: Record<string, unknown> = {};
    const textKey = pickProp(tool, ["text", "value", "input", "content"]) || "text";
    args[textKey] = action.text;
    const point = resolvePoint(view, action, adjust, geometry);
    if (point) {
      setCoord(args, tool, pickProp(tool, ["x", "cx"]), point.x, geometry, "x");
      setCoord(args, tool, pickProp(tool, ["y", "cy"]), point.y, geometry, "y");
    }
    logTap(tool.name, args);
    return { name: tool.name, args };
  }
  if (kind === "swipe" || kind === "scroll" || kind === "drag") {
    const tool = findPhoneTool(tools, kind === "drag" ? /drag/i : /swipe|scroll|gesture/i);
    if (!tool) return null;
    const direction = (action.direction || "up").toLowerCase();
    const distance = action.distance && action.distance > 0 ? action.distance : Math.round(size.height * 0.35);
    const start = resolvePoint(view, action, 0, geometry) ?? { x: Math.round(size.width / 2), y: Math.round(size.height / 2), label: "" };
    let x2 = start.x;
    let y2 = start.y;
    if (direction === "up") y2 = start.y - distance;
    else if (direction === "down") y2 = start.y + distance;
    else if (direction === "left") x2 = start.x - distance;
    else x2 = start.x + distance;
    const args: Record<string, unknown> = {};
    const x1 = pickProp(tool, ["x1", "startX", "fromX", "x"]);
    const y1 = pickProp(tool, ["y1", "startY", "fromY", "y"]);
    setCoord(args, tool, x1, start.x, geometry, "x");
    setCoord(args, tool, y1, start.y, geometry, "y");
    setCoord(args, tool, pickProp(tool, ["x2", "endX", "toX"]), x2, geometry, "x");
    setCoord(args, tool, pickProp(tool, ["y2", "endY", "toY"]), y2, geometry, "y");
    const dirKey = pickProp(tool, ["direction", "dir"]);
    if (dirKey) args[dirKey] = direction;
    const distKey = pickProp(tool, ["distance", "amount"]);
    if (distKey) args[distKey] = distance;
    const durKey = pickProp(tool, ["duration", "durationMs", "ms"]);
    if (durKey) args[durKey] = 280;
    logTap(tool.name, args);
    return { name: tool.name, args };
  }
  if (kind === "long_press" || kind === "press") {
    const tool = findPhoneTool(tools, /long[_-]?press|press/i) ?? findPhoneTool(tools, /tap|click/i);
    const point = resolvePoint(view, action, adjust, geometry);
    if (!tool || !point) return null;
    const args: Record<string, unknown> = {};
    setCoord(args, tool, pickProp(tool, ["x", "cx"]), point.x, geometry, "x");
    setCoord(args, tool, pickProp(tool, ["y", "cy"]), point.y, geometry, "y");
    const durKey = pickProp(tool, ["duration", "durationMs", "ms"]);
    if (durKey) args[durKey] = 650;
    logTap(tool.name, args);
    return { name: tool.name, args };
  }
  const tool = findPhoneTool(tools, /tap|click|touch/i);
  const point = resolvePoint(view, action, adjust, geometry);
  if (!tool || !point) return null;
  const args: Record<string, unknown> = {};
  setCoord(args, tool, pickProp(tool, ["x", "cx", "left"]), point.x, geometry, "x");
  setCoord(args, tool, pickProp(tool, ["y", "cy", "top"]), point.y, geometry, "y");
  const idKey = pickProp(tool, ["id", "element_id"]);
  if (idKey && action.target && view) {
    const element = findTextTarget(view, action.target);
    if (element) args[idKey] = element.id;
  }
  logTap(tool.name, args);
  return { name: tool.name, args };
}

export function batchCalls(tools: PhoneTool[], calls: PhoneCall[]): PhoneCall[] {
  const gesture = findPhoneTool(tools, /gesture|sequence|batch/i);
  if (!gesture || calls.length < 2) return calls.slice(0, 1);
  const key = pickProp(gesture, ["actions", "gestures", "steps", "sequence"]) || "actions";
  return [{ name: gesture.name, args: { [key]: calls.map((call) => ({ name: call.name, ...call.args })) } }];
}
