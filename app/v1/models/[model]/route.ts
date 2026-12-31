import { requireApiKey } from "@/lib/api-auth";
import { MODEL_ID } from "@/lib/constants";
import { corsHeaders, corsPreflight } from "@/lib/cors";
import { modelObject, openaiError } from "@/lib/openai";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return corsPreflight();
}

export async function GET(
  request: Request,
  context: { params: Promise<{ model: string }> },
) {
  const denied = await requireApiKey(request);
  if (denied) return denied;
  const { model } = await context.params;
  const id = decodeURIComponent(model);
  if (id !== MODEL_ID) {
    return openaiError(404, `The model \`${id}\` does not exist`, "invalid_request_error", "model_not_found", "model");
  }
  return Response.json(modelObject(), {
    headers: { ...corsHeaders(), "cache-control": "no-store" },
  });
}
