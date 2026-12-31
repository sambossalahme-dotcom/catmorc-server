import { bridgePreflight, requireBridge, withBridgeCors } from "@/lib/bridge-auth";
import { errorMessage, statusOf } from "@/lib/bridge-http";
import { getDataZip } from "@/lib/bridge-store";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return bridgePreflight();
}

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const denied = requireBridge(request);
  if (denied) return withBridgeCors(denied);
  try {
    const { id } = await context.params;
    const bytes = await getDataZip(id);
    if (!bytes) {
      return withBridgeCors(Response.json({ error: "not found" }, { status: 404, headers: { "cache-control": "no-store" } }));
    }
    return withBridgeCors(
      new Response(new Uint8Array(bytes), {
        headers: {
          "content-type": "application/zip",
          "content-disposition": `attachment; filename="${id}.zip"`,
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
