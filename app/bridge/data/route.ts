import { bridgePreflight, requireBridge, withBridgeCors } from "@/lib/bridge-auth";
import { errorMessage, fileToBuffer, formText, readMultipart, statusOf } from "@/lib/bridge-http";
import { saveDataZip } from "@/lib/bridge-store";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return bridgePreflight();
}

export async function POST(request: Request) {
  const denied = requireBridge(request);
  if (denied) return withBridgeCors(denied);
  try {
    const form = await readMultipart(request);
    const zip = await fileToBuffer(form.get("file"), "file");
    const device = formText(form, "device");
    const note = formText(form, "note");
    const item = await saveDataZip({ zip, device, note });
    return withBridgeCors(Response.json(item, { status: 201, headers: { "cache-control": "no-store" } }));
  } catch (error) {
    return withBridgeCors(
      Response.json({ error: errorMessage(error) }, { status: statusOf(error), headers: { "cache-control": "no-store" } }),
    );
  }
}
