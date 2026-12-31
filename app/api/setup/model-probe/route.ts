import { lastModelProbe, resetModelQueueCache, resolveModelQueue } from "@/lib/model-queue";
import { readSetupCookie, sameOriginWrite, sessionValid } from "@/lib/setup-auth";

export const dynamic = "force-dynamic";

/** Setup-unlocked probe: models.list + tiny generateContent for the owner chain. */
export async function POST(request: Request) {
  if (!sameOriginWrite(request)) return Response.json({ error: "طلب غير مسموح." }, { status: 403 });
  if (!(await sessionValid(await readSetupCookie()))) {
    return Response.json({ error: "الصفحة مقفلة." }, { status: 401 });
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
    { headers: { "cache-control": "private, no-store" } },
  );
}
