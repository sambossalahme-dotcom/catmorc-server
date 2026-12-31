import { bridgePreflight, requireBridge, withBridgeCors } from "@/lib/bridge-auth";
import { errorMessage, statusOf } from "@/lib/bridge-http";
import { getLatestClassesText } from "@/lib/bridge-store";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return bridgePreflight();
}

export async function GET(request: Request) {
  const denied = requireBridge(request);
  if (denied) return withBridgeCors(denied);
  try {
    const text = await getLatestClassesText();
    if (text == null) {
      return withBridgeCors(Response.json({ error: "no model" }, { status: 404, headers: { "cache-control": "no-store" } }));
    }
    return withBridgeCors(
      new Response(text, {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "content-disposition": 'attachment; filename="classes.txt"',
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
