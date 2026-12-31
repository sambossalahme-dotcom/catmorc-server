import { bridgePreflight, requireBridge, withBridgeCors } from "@/lib/bridge-auth";
import { errorMessage, fileToBuffer, formText, readMultipart, statusOf } from "@/lib/bridge-http";
import { absoluteBridgeUrl, saveModel } from "@/lib/bridge-store";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return bridgePreflight();
}

export async function POST(request: Request) {
  const denied = requireBridge(request);
  if (denied) return withBridgeCors(denied);
  try {
    const form = await readMultipart(request);
    const model = await fileToBuffer(form.get("file"), "file");
    const classesFile = form.get("classes");
    let classesText = "";
    if (classesFile && typeof classesFile !== "string") {
      classesText = Buffer.from(await classesFile.arrayBuffer()).toString("utf8");
    } else if (typeof classesFile === "string") {
      classesText = classesFile;
    } else {
      throw Object.assign(new Error("classes file required"), { status: 400 });
    }
    const version = formText(form, "version");
    const notes = formText(form, "notes");
    const meta = await saveModel({ version, notes, model, classesText });
    return withBridgeCors(
      Response.json(
        {
          ...meta,
          model_url: absoluteBridgeUrl(request, "/bridge/model/file"),
          classes_url: absoluteBridgeUrl(request, "/bridge/model/classes"),
        },
        { status: 201, headers: { "cache-control": "no-store" } },
      ),
    );
  } catch (error) {
    return withBridgeCors(
      Response.json({ error: errorMessage(error) }, { status: statusOf(error), headers: { "cache-control": "no-store" } }),
    );
  }
}
