export const dynamic = "force-dynamic";

/** Unauthenticated liveness for Render / load balancers (bridge/health requires X-Bridge-Key). */
export async function GET() {
  return Response.json(
    { ok: true, service: "catmorc" },
    { headers: { "cache-control": "no-store" } },
  );
}
