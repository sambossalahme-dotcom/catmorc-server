import { runDepartment } from "@/lib/departments";
import { readSetupCookie, sameOriginWrite, sessionValid } from "@/lib/setup-auth";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!sameOriginWrite(request)) return Response.json({ error: "طلب غير مسموح." }, { status: 403 });
  if (!(await sessionValid(await readSetupCookie()))) {
    return Response.json({ error: "الصفحة مقفلة." }, { status: 401 });
  }
  const started = Date.now();
  const results: Record<string, unknown> = {};
  const workspace = "selftest";
  try {
    results.convert = await runDepartment("dept_files", { action: "convert", text: "a,b\n1,2", to: "json" }, workspace);
  } catch (error) {
    results.convert = error instanceof Error ? error.message : "fail";
  }
  try {
    results.web = (await runDepartment("dept_web", { action: "fetch", url: "https://example.com" }, workspace)).slice(0, 180);
  } catch (error) {
    results.web = error instanceof Error ? error.message : "fail";
  }
  return Response.json(
    { ok: true, ms: Date.now() - started, results },
    { headers: { "cache-control": "private, no-store" } },
  );
}
