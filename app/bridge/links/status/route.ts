import { bridgePreflight, requireBridge, withBridgeCors } from "@/lib/bridge-auth";
import { errorMessage, statusOf } from "@/lib/bridge-http";
import { updateLinkStatus } from "@/lib/bridge-store";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return bridgePreflight();
}

export async function POST(request: Request) {
  const denied = requireBridge(request);
  if (denied) return withBridgeCors(denied);
  try {
    const body = (await request.json()) as { ids?: unknown; status?: unknown; note?: unknown };
    if (!Array.isArray(body.ids) || body.ids.length === 0) {
      throw Object.assign(new Error("ids array required"), { status: 400 });
    }
    const status = String(body.status || "");
    const note = typeof body.note === "string" ? body.note : undefined;
    const links = await updateLinkStatus({
      ids: body.ids.map((id) => String(id)),
      status,
      note,
    });
    return withBridgeCors(Response.json({ links }, { headers: { "cache-control": "no-store" } }));
  } catch (error) {
    return withBridgeCors(
      Response.json({ error: errorMessage(error) }, { status: statusOf(error), headers: { "cache-control": "no-store" } }),
    );
  }
}
