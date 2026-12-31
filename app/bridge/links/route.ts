import { bridgePreflight, requireBridge, withBridgeCors } from "@/lib/bridge-auth";
import { errorMessage, statusOf } from "@/lib/bridge-http";
import { addLinksDetailed, listLinks } from "@/lib/bridge-store";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return bridgePreflight();
}

export async function GET(request: Request) {
  const denied = requireBridge(request);
  if (denied) return withBridgeCors(denied);
  try {
    const statusParam = new URL(request.url).searchParams.get("status") || "pending";
    const status = statusParam === "all" ? "all" : "pending";
    const links = await listLinks(status);
    return withBridgeCors(Response.json(links, { headers: { "cache-control": "no-store" } }));
  } catch (error) {
    return withBridgeCors(
      Response.json({ error: errorMessage(error) }, { status: statusOf(error), headers: { "cache-control": "no-store" } }),
    );
  }
}

export async function POST(request: Request) {
  const denied = requireBridge(request);
  if (denied) return withBridgeCors(denied);
  try {
    const body = (await request.json()) as { urls?: unknown };
    if (!Array.isArray(body.urls) || body.urls.length === 0) {
      throw Object.assign(new Error("urls array required"), { status: 400 });
    }
    const urls = body.urls.map((item) => String(item));
    const { links, results } = await addLinksDetailed(urls);
    return withBridgeCors(Response.json({ links, results }, { status: 201, headers: { "cache-control": "no-store" } }));
  } catch (error) {
    return withBridgeCors(
      Response.json({ error: errorMessage(error) }, { status: statusOf(error), headers: { "cache-control": "no-store" } }),
    );
  }
}
