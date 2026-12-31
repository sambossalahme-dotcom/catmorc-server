import { createHmac, randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { getSessionSecret } from "./settings";

type Scope = { user: string; nonce: string; client: string };

const scope = new AsyncLocalStorage<Scope>();

export function runInRequestScope<T>(user: string, work: () => Promise<T>, client = ""): Promise<T> {
  return scope.run({ user: user.slice(0, 120), nonce: randomBytes(16).toString("hex"), client: client.slice(0, 128) }, work);
}

export function requestClient(): string {
  return scope.getStore()?.client || "unknown";
}

export function requestUser(body: Record<string, unknown>): string {
  return typeof body.user === "string" ? body.user.trim() : "";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return null;
}

export function firstToolCallId(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (const message of messages) {
    const record = asRecord(message);
    if (!record || record.role !== "assistant" || !Array.isArray(record.tool_calls)) continue;
    for (const call of record.tool_calls) {
      const item = asRecord(call);
      if (item && typeof item.id === "string" && item.id.trim()) return item.id.trim().slice(0, 80);
    }
  }
  return "";
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content.slice(0, 400);
  return "";
}

export function transcriptAnchor(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  let firstUser = "";
  let assistant = "";
  for (const message of messages) {
    const record = asRecord(message);
    if (!record) continue;
    if (!firstUser && record.role === "user") firstUser = textOf(record.content);
    if (record.role === "assistant") assistant = textOf(record.content) || assistant;
  }
  if (!assistant) return "";
  return `${firstUser}\n${assistant}`.slice(0, 800);
}

export async function scopedKey(kind: string, messages: unknown, outgoingCallId = "", replyText = ""): Promise<string> {
  const secret = await getSessionSecret();
  const store = scope.getStore();
  const callId = firstToolCallId(messages) || outgoingCallId;
  let anchor = callId;
  if (!anchor && replyText) {
    const prior = Array.isArray(messages) ? messages : [];
    anchor = transcriptAnchor([...prior, { role: "assistant", content: replyText }]);
  }
  if (!anchor) anchor = transcriptAnchor(messages);
  if (!anchor) anchor = store?.nonce || randomBytes(16).toString("hex");
  const user = store?.user || "";
  return createHmac("sha256", secret).update(`${kind}\n${user}\n${anchor}`).digest("hex");
}
