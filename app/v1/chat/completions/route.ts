import { requireApiKey } from "@/lib/api-auth";
import { brainCompletion, encodeChunk, runBrain, sseHeaders } from "@/lib/brain";
import { beginMonitor, recordMonitor, scheduleMonitorImages, snapshotMonitorTrace } from "@/lib/monitor";
import { clientAddress } from "@/lib/rate-limit";
import { requestUser, runInRequestScope } from "@/lib/session-key";
import { rememberWorkspace } from "@/lib/workspace";
import { MAX_BODY_BYTES } from "@/lib/constants";
import { corsHeaders, corsPreflight } from "@/lib/cors";
import { completionId, nowSeconds, openaiError } from "@/lib/openai";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return corsPreflight();
}

function wantsStream(body: Record<string, unknown>): boolean {
  return body.stream === true || body.stream === "true";
}

export async function POST(request: Request) {
  const denied = await requireApiKey(request);
  if (denied) return denied;

  const length = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
    return openaiError(413, "Request body too large.", "invalid_request_error", "request_too_large");
  }

  let raw = "";
  try {
    const reader = request.body?.getReader();
    if (!reader) {
      raw = await request.text();
      if (raw.length > MAX_BODY_BYTES) {
        return openaiError(413, "Request body too large.", "invalid_request_error", "request_too_large");
      }
    } else {
      const decoder = new TextDecoder();
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_BODY_BYTES) {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          return openaiError(413, "Request body too large.", "invalid_request_error", "request_too_large");
        }
        raw += decoder.decode(value, { stream: true });
      }
      raw += decoder.decode();
    }
  } catch {
    return openaiError(400, "Invalid request body.", "invalid_request_error", "invalid_body");
  }

  let body: Record<string, unknown> = {};
  if (raw.trim() !== "") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      } else {
        return openaiError(400, "Request body must be a JSON object.", "invalid_request_error", "invalid_body");
      }
    } catch {
      return openaiError(400, "Invalid JSON body.", "invalid_request_error", "invalid_json");
    }
  }

  const clientHeader = request.headers.get("x-catmorc-client");

  if (!wantsStream(body)) {
    const captured = await runInRequestScope(requestUser(body), async () => {
      beginMonitor();
      const brain = await runBrain(body, false, undefined, clientHeader);
      await rememberWorkspace(body.messages, brain.toolCalls[0]?.id || "", brain.text);
      return { brain, trace: snapshotMonitorTrace() };
    }, clientAddress(request));
    const result = captured.brain;
    const response = Response.json(brainCompletion(result), {
      headers: {
        ...corsHeaders(),
        "cache-control": "no-store",
        "x-catmorc-model": result.modelUsed || "none",
      },
    });
    setImmediate(() => {
      try {
        scheduleMonitorImages(recordMonitor(body, false, result, captured.trace));
      } catch {
        // Observation must not change the reply.
      }
    });
    return response;
  }

  const id = completionId();
  const created = nowSeconds();
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (text: string) => controller.enqueue(encoder.encode(text));
      send(encodeChunk(id, created, { role: "assistant" }, null));
      const ping = setInterval(() => {
        try {
          send(": keepalive\n\n");
        } catch {
          clearInterval(ping);
        }
      }, 4000);
      try {
        const result = await runInRequestScope(requestUser(body), async () => {
          beginMonitor();
          const brain = await runBrain(body, true, (chunk) => {
            send(encodeChunk(id, created, { content: chunk }, null));
          }, clientHeader);
          await rememberWorkspace(body.messages, brain.toolCalls[0]?.id || "", brain.text);
          const trace = snapshotMonitorTrace();
          setImmediate(() => {
            try {
              scheduleMonitorImages(recordMonitor(body, true, brain, trace));
            } catch {
              // Observation must not change the stream.
            }
          });
          return brain;
        }, clientAddress(request));
        if (result.toolCalls.length > 0) {
          result.toolCalls.forEach((call, index) => {
            send(
              encodeChunk(
                id,
                created,
                {
                  tool_calls: [
                    {
                      index,
                      id: call.id,
                      type: "function",
                      function: { name: call.function.name, arguments: call.function.arguments },
                      ...(call.thought_signature ? { thought_signature: call.thought_signature } : {}),
                    },
                  ],
                },
                null,
              ),
            );
          });
          send(encodeChunk(id, created, {}, "tool_calls"));
        } else {
          if (result.text && (result.modelUsed === "none" || result.modelUsed === "bots")) {
            send(encodeChunk(id, created, { content: result.text }, null));
          }
          send(encodeChunk(id, created, {}, "stop"));
        }
        send("data: [DONE]\n\n");
      } catch {
        send(encodeChunk(id, created, { content: "Google AI مشغول أو غير متاح حاليًا (ضغط عالٍ). حاول مرة أخرى بعد لحظات." }, null));
        send(encodeChunk(id, created, {}, "stop"));
        send("data: [DONE]\n\n");
      } finally {
        clearInterval(ping);
        controller.close();
      }
    },
  });

  return new Response(stream, { headers: { ...corsHeaders(), ...sseHeaders() } });
}
