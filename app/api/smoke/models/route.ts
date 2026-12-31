import { lastModelProbe, resetModelQueueCache, resolveModelQueue } from "@/lib/model-queue";
import { takeLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/** Rate-limited live probe of the owner fallback chain (uses host GEMINI_API_KEY). */
export async function GET() {
  if (!takeLimit("smoke-models", 4, 60 * 60_000)) {
    return Response.json({ error: "smoke rate limited" }, { status: 429 });
  }
  if (!process.env.GEMINI_API_KEY?.trim()) {
    return Response.json({ ok: false, error: "GEMINI_API_KEY missing on host" }, { status: 503 });
  }
  resetModelQueueCache();
  const chat = await resolveModelQueue();
  const vision = await resolveModelQueue({ vision: true });
  return Response.json(
    {
      ok: true,
      chat,
      vision,
      probe: lastModelProbe() || [],
    },
    { headers: { "cache-control": "no-store" } },
  );
}
