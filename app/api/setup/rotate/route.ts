import { readSetupCookie, sameOriginWrite, sessionValid } from "@/lib/setup-auth";
import { rotateApiKey } from "@/lib/settings";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!sameOriginWrite(request)) {
    return Response.json({ error: "طلب غير مسموح." }, { status: 403 });
  }
  if (!(await sessionValid(await readSetupCookie()))) {
    return Response.json({ error: "الصفحة مقفلة." }, { status: 401 });
  }

  let confirm = false;
  try {
    const body = (await request.json()) as { confirm?: unknown };
    confirm = body.confirm === true;
  } catch {
    confirm = false;
  }
  if (!confirm) {
    return Response.json({ error: "يلزم التأكيد قبل توليد مفتاح جديد." }, { status: 400 });
  }

  const apiKey = await rotateApiKey();
  return Response.json(
    { ok: true, apiKey },
    { headers: { "cache-control": "private, no-store" } },
  );
}
