import { runBrain } from "@/lib/brain";
import { takeLimit } from "@/lib/rate-limit";
import { runInRequestScope } from "@/lib/session-key";

export const dynamic = "force-dynamic";

/**
 * Tightly rate-limited smoke for live "هاي" verification after publish.
 * Uses the host GEMINI_API_KEY; does not expose secrets.
 */
export async function POST(request: Request) {
  if (!takeLimit("smoke-hai", 6, 60 * 60_000)) {
    return Response.json({ error: "smoke rate limited" }, { status: 429 });
  }
  let stream = false;
  try {
    const body = (await request.json()) as { stream?: boolean };
    stream = body.stream === true;
  } catch {
    // default non-stream
  }

  if (stream) {
    const chunks: string[] = [];
    const result = await runInRequestScope("smoke-hai", async () =>
      runBrain(
        { model: "catmorc-1.0", messages: [{ role: "user", content: "هاي" }], stream: true },
        true,
        (chunk) => {
          chunks.push(chunk);
        },
      ),
    );
    return Response.json(
      {
        ok: true,
        stream: true,
        text: chunks.join("") || result.text,
        catmorc_model: result.modelUsed,
      },
      { headers: { "cache-control": "no-store", "x-catmorc-model": result.modelUsed || "none" } },
    );
  }

  const result = await runInRequestScope("smoke-hai", async () =>
    runBrain({ model: "catmorc-1.0", messages: [{ role: "user", content: "هاي" }] }, false),
  );
  return Response.json(
    {
      ok: true,
      stream: false,
      text: result.text,
      catmorc_model: result.modelUsed,
    },
    { headers: { "cache-control": "no-store", "x-catmorc-model": result.modelUsed || "none" } },
  );
}
