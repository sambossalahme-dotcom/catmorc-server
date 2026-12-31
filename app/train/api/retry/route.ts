import { retryLink } from "@/lib/bridge-store";
import { httpError } from "@/lib/bridge-storage-types";
import { json, readJson, requireTrain, trainError } from "@/lib/train-auth";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const denied = requireTrain(request, true);
    if (denied) return denied;
    const body = await readJson(request);
    if (typeof body.id !== "string" || !body.id.trim()) throw httpError("معرّف الفيديو مطلوب", 400);
    return json({ result: await retryLink(body.id.trim()) });
  } catch (error) {
    return trainError(error);
  }
}
