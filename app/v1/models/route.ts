import { requireApiKey } from "@/lib/api-auth";
import { corsHeaders, corsPreflight } from "@/lib/cors";
import { modelObject } from "@/lib/openai";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return corsPreflight();
}

export async function GET(request: Request) {
  const denied = await requireApiKey(request);
  if (denied) return denied;
  return Response.json(
    { object: "list", data: [modelObject()] },
    { headers: { ...corsHeaders(), "cache-control": "no-store" } },
  );
}
