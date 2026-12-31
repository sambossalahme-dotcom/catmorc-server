import { scopedKey } from "./session-key";

type FileRec = { name: string; text: string; updated: number };

const TTL_MS = 30 * 60 * 1000;
const MAX_FILES = 20;
const MAX_CHARS = 80_000;

const spaces = (globalThis as unknown as { catmorcFiles?: Map<string, Map<string, FileRec>> }).catmorcFiles
  ?? new Map<string, Map<string, FileRec>>();
(globalThis as unknown as { catmorcFiles?: Map<string, Map<string, FileRec>> }).catmorcFiles = spaces;

function bucket(key: string): Map<string, FileRec> {
  const now = Date.now();
  let files = spaces.get(key);
  if (!files) {
    files = new Map();
    spaces.set(key, files);
  }
  for (const [name, file] of files) {
    if (now - file.updated > TTL_MS) files.delete(name);
  }
  return files;
}

export async function workspaceKey(messages: unknown, replyText = ""): Promise<string> {
  return scopedKey("workspace", messages, "", replyText);
}

export async function rememberWorkspace(messages: unknown, toolCallId: string, replyText: string): Promise<void> {
  const from = await workspaceKey(messages);
  const to = toolCallId ? await scopedKey("workspace", messages, toolCallId) : await workspaceKey(messages, replyText);
  if (from === to) return;
  const files = spaces.get(from);
  if (files) spaces.set(to, files);
}

export function writeTemp(key: string, name: string, text: string): string {
  const files = bucket(key);
  if (!files.has(name) && files.size >= MAX_FILES) throw new Error("مساحة الملفات المؤقتة ممتلئة");
  if (text.length > MAX_CHARS) throw new Error("الملف أكبر من الحد المؤقت");
  files.set(name, { name, text, updated: Date.now() });
  return `حُفظ مؤقتًا: ${name}. الملفات مؤقتة وتُمسح بعد الخمول أو إعادة التشغيل.`;
}

export function readTemp(key: string, name: string): string {
  const file = bucket(key).get(name);
  if (!file) throw new Error("الملف المؤقت غير موجود");
  return file.text;
}

export function listTemp(key: string): string[] {
  return [...bucket(key).keys()];
}
