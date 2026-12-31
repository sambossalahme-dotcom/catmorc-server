import { listMonitor } from "@/lib/monitor";
import { readSetupCookie, sessionValid } from "@/lib/setup-auth";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (!(await sessionValid(await readSetupCookie()))) {
    return Response.json({ error: "الصفحة مقفلة." }, { status: 401, headers: { "cache-control": "private, no-store" } });
  }
  const url = new URL(request.url);
  const limit = Number(url.searchParams.get("limit") || "20");
  const entries = await listMonitor(Number.isFinite(limit) ? limit : 20);
  return Response.json({ entries }, { headers: { "cache-control": "private, no-store" } });
}
