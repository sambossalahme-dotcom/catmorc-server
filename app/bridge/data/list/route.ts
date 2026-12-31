import { bridgePreflight, requireBridge, withBridgeCors } from "@/lib/bridge-auth";
import { errorMessage, statusOf } from "@/lib/bridge-http";
import { listData } from "@/lib/bridge-store";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return bridgePreflight();
}

export async function GET(request: Request) {
  const denied = requireBridge(request);
  if (denied) return withBridgeCors(denied);
  try {
    const items = await listData();
    return withBridgeCors(
      Response.json(
        items.map((item) => ({
          id: item.id,
          size: item.size,
          uploaded_at: item.uploaded_at,
          consumed: item.consumed,
        })),
        { headers: { "cache-control": "no-store" } },
      ),
    );
  } catch (error) {
    return withBridgeCors(
      Response.json({ error: errorMessage(error) }, { status: statusOf(error), headers: { "cache-control": "no-store" } }),
    );
  }
}
