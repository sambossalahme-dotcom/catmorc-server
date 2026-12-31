import { bridgePreflight, requireBridge, withBridgeCors } from "@/lib/bridge-auth";
import { bridgeHealth } from "@/lib/bridge-store";
import { errorMessage, statusOf } from "@/lib/bridge-http";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return bridgePreflight();
}

export async function GET(request: Request) {
  const denied = requireBridge(request);
  if (denied) return withBridgeCors(denied);
  try {
    const body = await bridgeHealth();
    return withBridgeCors(Response.json(body, { headers: { "cache-control": "no-store" } }));
  } catch (error) {
    return withBridgeCors(
      Response.json({ error: errorMessage(error) }, { status: statusOf(error), headers: { "cache-control": "no-store" } }),
    );
  }
}
