import { MODEL_CREATED, MODEL_DISPLAY_NAME, MODEL_ID, MODEL_OWNED_BY, PLACEHOLDER_REPLY } from "./constants";
import { corsHeaders } from "./cors";

export function openaiError(
  status: number,
  message: string,
  type: string,
  code: string | null,
  param: string | null = null,
): Response {
  return Response.json(
    { error: { message, type, param, code } },
    { status, headers: { ...corsHeaders(), "cache-control": "no-store" } },
  );
}

export function unauthorized(): Response {
  return openaiError(
    401,
    "Incorrect API key provided.",
    "invalid_request_error",
    "invalid_api_key",
  );
}

export function modelObject() {
  return {
    id: MODEL_ID,
    object: "model",
    created: MODEL_CREATED,
    owned_by: MODEL_OWNED_BY,
    name: MODEL_DISPLAY_NAME,
  };
}

export function completionId(): string {
  return `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function estimateTokens(value: unknown): number {
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
    return Math.max(1, Math.ceil(text.length / 4));
  } catch {
    return 1;
  }
}

export function nonStreamingCompletion(body: Record<string, unknown>) {
  const promptTokens = estimateTokens(body.messages);
  const completionTokens = estimateTokens(PLACEHOLDER_REPLY);
  return {
    id: completionId(),
    object: "chat.completion",
    created: nowSeconds(),
    model: MODEL_ID,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: PLACEHOLDER_REPLY,
        },
        finish_reason: "stop",
        logprobs: null,
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

export function streamingChunks(id: string, created: number): string[] {
  const base = {
    id,
    object: "chat.completion.chunk",
    created,
    model: MODEL_ID,
  };
  const role = {
    ...base,
    choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null, logprobs: null }],
  };
  const content = {
    ...base,
    choices: [
      { index: 0, delta: { content: PLACEHOLDER_REPLY }, finish_reason: null, logprobs: null },
    ],
  };
  const done = {
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: "stop", logprobs: null }],
  };
  return [
    `data: ${JSON.stringify(role)}\n\n`,
    `data: ${JSON.stringify(content)}\n\n`,
    `data: ${JSON.stringify(done)}\n\n`,
    "data: [DONE]\n\n",
  ];
}
