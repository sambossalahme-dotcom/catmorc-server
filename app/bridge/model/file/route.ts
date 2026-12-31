import { bridgePreflight, requireBridge, withBridgeCors } from "@/lib/bridge-auth";
import { errorMessage, statusOf } from "@/lib/bridge-http";
import { getLatestModelBytes } from "@/lib/bridge-store";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return bridgePreflight();
}

export async function GET(request: Request) {
  const denied = requireBridge(request);
  if (denied) return withBridgeCors(denied);
  try {
    const bytes = await getLatestModelBytes();
    if (!bytes) {
      return withBridgeCors(Response.json({ error: "no model" }, { status: 404, headers: { "cache-control": "no-store" } }));
    }
    return withBridgeCors(
      new Response(new Uint8Array(bytes), {
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="model.tflite"',
          "cache-control": "no-store",
        },
      }),
    );
  } catch (error) {
    return withBridgeCors(
      Response.json({ error: errorMessage(error) }, { status: statusOf(error), headers: { "cache-control": "no-store" } }),
    );
  }
}
