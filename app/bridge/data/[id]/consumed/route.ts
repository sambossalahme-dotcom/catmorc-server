import { bridgePreflight, requireBridge, withBridgeCors } from "@/lib/bridge-auth";
import { errorMessage, statusOf } from "@/lib/bridge-http";
import { markDataConsumed } from "@/lib/bridge-store";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return bridgePreflight();
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const denied = requireBridge(request);
  if (denied) return withBridgeCors(denied);
  try {
    const { id } = await context.params;
    const ok = await markDataConsumed(id);
    if (!ok) {
      return withBridgeCors(Response.json({ error: "not found" }, { status: 404, headers: { "cache-control": "no-store" } }));
    }
    return withBridgeCors(Response.json({ ok: true, id, consumed: true }, { headers: { "cache-control": "no-store" } }));
  } catch (error) {
    return withBridgeCors(
      Response.json({ error: errorMessage(error) }, { status: statusOf(error), headers: { "cache-control": "no-store" } }),
    );
  }
}
