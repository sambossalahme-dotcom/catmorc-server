export type EyeElement = {
  id: string;
  role: string;
  label: string;
  x?: number;
  y?: number;
};

export type EyeMap = {
  title: string;
  url: string;
  text: string;
  elements: EyeElement[];
  screenshot: boolean;
  fingerprint: string;
};

type Json = Record<string, unknown>;

const ROLE_WORDS = [
  "button",
  "link",
  "textbox",
  "input",
  "checkbox",
  "radio",
  "tab",
  "menuitem",
  "combobox",
  "searchbox",
  "switch",
  "option",
  "زر",
  "رابط",
  "حقل",
  "مربع",
];

function asRecord(value: unknown): Json | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Json;
  return null;
}

function clean(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function clip(value: string, max: number): string {
  const text = clean(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function rawToolText(content: unknown): { text: string; screenshot: boolean } {
  if (typeof content === "string") {
    const screenshot = /data:image\//i.test(content) || /"image_url"\s*:/.test(content);
    return { text: content, screenshot };
  }
  if (!Array.isArray(content)) {
    const record = asRecord(content);
    if (!record) return { text: "", screenshot: false };
    return { text: JSON.stringify(record), screenshot: Boolean(record.image_url || record.image) };
  }
  const bits: string[] = [];
  let screenshot = false;
  for (const part of content) {
    const record = asRecord(part);
    if (!record) continue;
    if (record.type === "text" && typeof record.text === "string") bits.push(record.text);
    if (record.type === "image_url" || record.image_url || record.type === "image") screenshot = true;
  }
  return { text: bits.join("\n"), screenshot };
}

function pushElement(out: EyeElement[], seen: Set<string>, item: EyeElement) {
  const label = clip(item.label, 80);
  if (!item.id || (!label && !item.role)) return;
  const key = `${item.id}|${label}`;
  if (seen.has(key) || out.length >= 40) return;
  seen.add(key);
  out.push({ ...item, label: label || item.role });
}

function fromObject(value: unknown, out: EyeElement[], seen: Set<string>, depth = 0) {
  if (depth > 6 || out.length >= 40) return;
  if (Array.isArray(value)) {
    for (const item of value) fromObject(item, out, seen, depth + 1);
    return;
  }
  const record = asRecord(value);
  if (!record) return;
  const idValue = record.id ?? record.element_id ?? record.elementId ?? record.ref ?? record.index;
  const role = typeof record.role === "string" ? record.role : typeof record.type === "string" ? record.type : "";
  const label = [record.label, record.name, record.text, record.title, record.value, record.placeholder]
    .filter((item) => typeof item === "string" && item.trim() !== "")
    .join(" ");
  const interactive = ROLE_WORDS.some((word) => role.toLowerCase().includes(word)) || record.clickable === true || record.editable === true;
  if (idValue != null && (interactive || label)) {
    const bounds = asRecord(record.bounds) ?? asRecord(record.position) ?? record;
    const x = Number(bounds.x ?? bounds.left);
    const y = Number(bounds.y ?? bounds.top);
    pushElement(out, seen, {
      id: String(idValue),
      role: clip(role || "element", 24),
      label: String(label || role),
      ...(Number.isFinite(x) ? { x } : {}),
      ...(Number.isFinite(y) ? { y } : {}),
    });
  }
  for (const nested of Object.values(record)) {
    if (nested && typeof nested === "object") fromObject(nested, out, seen, depth + 1);
  }
}

function fromLines(text: string, out: EyeElement[], seen: Set<string>) {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.length > 240) continue;
    const numbered = trimmed.match(/^\[?(\d{1,5})\]?\s*[:.)\-]?\s*(.*)$/);
    if (!numbered) continue;
    const rest = numbered[2] || "";
    const roleMatch = rest.match(new RegExp(`^(${ROLE_WORDS.join("|")})\\b`, "i"));
    const quoted = rest.match(/[\"«“](.+?)[\"»”]/);
    const label = quoted?.[1] || rest.replace(roleMatch?.[0] || "", "").replace(/^[\s:：\-]+/, "");
    if (!roleMatch && !quoted && !/زر|رابط|حقل|button|link|input|textbox/i.test(rest)) continue;
    pushElement(out, seen, {
      id: numbered[1],
      role: (roleMatch?.[1] || "element").toLowerCase(),
      label: label || rest,
    });
  }
}

function pageField(text: string, keys: string[]): string {
  for (const key of keys) {
    const match = text.match(new RegExp(`${key}\\s*[:：]\\s*(.+)`, "i"));
    if (match?.[1]) return clip(match[1], 120);
  }
  return "";
}

function excerpt(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => clean(line))
    .filter((line) => line && !/^\[?\d{1,5}\]?/.test(line) && !/^[{[]/.test(line))
    .filter((line) => !/^(script|style|function)\b/i.test(line));
  return clip(lines.slice(0, 8).join(" "), 420);
}

export function readPage(content: unknown): EyeMap {
  const raw = rawToolText(content);
  const elements: EyeElement[] = [];
  const seen = new Set<string>();
  const trimmed = raw.text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      fromObject(JSON.parse(trimmed) as unknown, elements, seen);
    } catch {
      fromLines(raw.text, elements, seen);
    }
  } else {
    fromLines(raw.text, elements, seen);
  }
  const title = pageField(raw.text, ["title", "عنوان", "العنوان"]);
  const url = pageField(raw.text, ["url", "الرابط"]);
  const text = excerpt(raw.text);
  const fingerprint = `${title}|${url}|${elements.map((item) => `${item.id}:${item.label}`).join(",")}|${text.slice(0, 80)}`;
  return { title, url, text, elements, screenshot: raw.screenshot, fingerprint };
}

export function formatEye(map: EyeMap): string {
  const lines = map.elements.map((item, index) => {
    const pos = item.x != null && item.y != null ? ` @${Math.round(item.x)},${Math.round(item.y)}` : "";
    return `${index + 1}. [${item.id}] ${item.role} «${item.label}»${pos}`;
  });
  return [
    "رأى العين:",
    map.title ? `العنوان: ${map.title}` : "",
    map.url ? `الرابط: ${map.url}` : "",
    map.screenshot ? "وصلت لقطة شاشة." : "",
    lines.length > 0 ? `عناصر ظاهرة:\n${lines.join("\n")}` : "لا عناصر تفاعلية واضحة.",
    map.text ? `نص مختصر: ${map.text}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function reportChange(previous: EyeMap | null, current: EyeMap, expectText = ""): string {
  const changed = !previous || previous.fingerprint !== current.fingerprint;
  const typed = expectText ? current.text.includes(expectText) || current.elements.some((item) => item.label.includes(expectText)) : false;
  return [
    formatEye(current),
    previous ? (changed ? "التغيير: الصفحة اختلفت عن الخطوة السابقة." : "التغيير: لم يظهر اختلاف واضح.") : "التغيير: هذه أول قراءة.",
    expectText ? (typed ? `التحقق: ظهر النص «${clip(expectText, 40)}».` : `التحقق: لم يظهر النص «${clip(expectText, 40)}».`) : "",
  ]
    .filter(Boolean)
    .join("\n");
}
