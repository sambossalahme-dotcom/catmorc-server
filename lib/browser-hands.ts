import type { EyeElement, EyeMap } from "./browser-eye";

export type ClientTool = {
  name: string;
  parameters?: Record<string, unknown>;
};

export type BrowserStep = {
  action: string;
  target?: string;
  text?: string;
  url?: string;
};

export type HandsCall = {
  name: string;
  args: Record<string, unknown>;
};

const ACTION_MATCH: Record<string, RegExp> = {
  open: /open|navigate|goto|visit/i,
  click: /click|tap|press/i,
  type: /type|input|fill|enter_text|keyboard/i,
  scroll: /scroll/i,
  back: /back|رجوع/i,
  read: /read|snapshot|observe|inspect|page|dump|source/i,
};

export function isBrowserTool(name: string): boolean {
  return /browser|snapshot|navigate|open_url|read_page|go_back/i.test(name);
}

function propsOf(tool: ClientTool): Record<string, unknown> {
  const params = tool.parameters;
  const props = params && typeof params.properties === "object" && params.properties ? (params.properties as Record<string, unknown>) : {};
  return props;
}

function pickKey(props: Record<string, unknown>, candidates: string[]): string {
  const names = Object.keys(props);
  for (const candidate of candidates) {
    const hit = names.find((name) => name.toLowerCase() === candidate.toLowerCase());
    if (hit) return hit;
  }
  return "";
}

function idValue(tool: ClientTool, id: string): string | number {
  const props = propsOf(tool);
  const key = pickKey(props, ["id", "element_id", "elementId", "index", "ref"]);
  const schema = key ? (props[key] as Record<string, unknown> | undefined) : undefined;
  if (schema?.type === "integer" || schema?.type === "number") {
    const numeric = Number(id);
    if (Number.isFinite(numeric)) return numeric;
  }
  return id;
}

export function findTool(tools: ClientTool[], action: string): ClientTool | null {
  const pattern = ACTION_MATCH[action];
  if (!pattern) return null;
  return tools.find((tool) => pattern.test(tool.name)) ?? null;
}

function norm(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

export function matchElement(map: EyeMap | null, target: string, exclude: string[] = []): EyeElement | null {
  if (!map || map.elements.length === 0) return null;
  const wanted = norm(target);
  const pool = map.elements.filter((item) => !exclude.includes(item.id));
  if (!wanted) return pool[0] ?? null;
  return (
    pool.find((item) => norm(item.label) === wanted) ||
    pool.find((item) => norm(item.label).includes(wanted) || wanted.includes(norm(item.label))) ||
    pool.find((item) => item.id === target) ||
    null
  );
}

export function buildCall(tools: ClientTool[], step: BrowserStep, map: EyeMap | null, exclude: string[] = []): HandsCall | null {
  const action = step.action.trim().toLowerCase();
  const tool = findTool(tools, action);
  if (!tool) return null;
  const props = propsOf(tool);
  const args: Record<string, unknown> = {};
  if (action === "open") {
    const key = pickKey(props, ["url", "href", "link", "target"]) || "url";
    const url = step.url || step.target || "";
    if (!/^https?:\/\//i.test(url)) return null;
    args[key] = url;
    return { name: tool.name, args };
  }
  if (action === "back" || action === "read") return { name: tool.name, args };
  if (action === "scroll") {
    const key = pickKey(props, ["direction", "dir", "dy", "amount"]);
    if (key) args[key] = step.target || step.text || "down";
    return { name: tool.name, args };
  }
  const element = matchElement(map, step.target || step.text || "", exclude);
  if (!element) return null;
  const idKey = pickKey(props, ["id", "element_id", "elementId", "index", "ref"]);
  if (idKey) args[idKey] = idValue(tool, element.id);
  if (action === "type") {
    const textKey = pickKey(props, ["text", "value", "input", "query", "content"]) || "text";
    if (!step.text) return null;
    args[textKey] = step.text;
  }
  if (action === "click" && !idKey) {
    const labelKey = pickKey(props, ["label", "text", "name", "target"]);
    if (labelKey) args[labelKey] = element.label;
  }
  return { name: tool.name, args };
}

export function verifyAction(action: string, previous: EyeMap | null, current: EyeMap, expectText = ""): boolean {
  if (action === "type" && expectText) {
    return current.text.includes(expectText) || current.elements.some((item) => item.label.includes(expectText));
  }
  if (action === "open" || action === "read") {
    return current.elements.length > 0 || current.text.length > 0 || current.screenshot;
  }
  if (!previous) return current.elements.length > 0 || current.text.length > 0;
  return previous.fingerprint !== current.fingerprint;
}
