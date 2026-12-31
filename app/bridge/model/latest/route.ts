import { bridgePreflight, requireBridge, withBridgeCors } from "@/lib/bridge-auth";
import { errorMessage, statusOf } from "@/lib/bridge-http";
import { absoluteBridgeUrl, getLatestModelMeta } from "@/lib/bridge-store";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return bridgePreflight();
}

export async function GET(request: Request) {
  const denied = requireBridge(request);
  if (denied) return withBridgeCors(denied);
  try {
    const meta = await getLatestModelMeta();
    if (!meta) {
      return withBridgeCors(Response.json({ error: "no model" }, { status: 404, headers: { "cache-control": "no-store" } }));
    }
    return withBridgeCors(
      Response.json(
        {
          version: meta.version,
          sha256: meta.sha256,
          size: meta.size,
          uploaded_at: meta.uploaded_at,
          model_url: absoluteBridgeUrl(request, "/bridge/model/file"),
          classes_url: absoluteBridgeUrl(request, "/bridge/model/classes"),
        },
        { headers: { "cache-control": "no-store" } },
      ),
    );
  } catch (error) {
    return withBridgeCors(
      Response.json({ error: errorMessage(error) }, { status: statusOf(error), headers: { "cache-control": "no-store" } }),
    );
  }
}
