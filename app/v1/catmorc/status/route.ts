import { requireApiKey } from "@/lib/api-auth";
import { corsHeaders, corsPreflight } from "@/lib/cors";
import { BOT_CATALOG } from "@/lib/departments";
import { phoneStepStats } from "@/lib/phone-session";
import { geminiRequestsToday } from "@/lib/usage";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return corsPreflight();
}

export async function GET(request: Request) {
  const denied = await requireApiKey(request);
  if (denied) return denied;
  return Response.json(
    {
      model: "catmorc-1.0",
      departments: BOT_CATALOG,
      gemini_requests_today: await geminiRequestsToday(),
      search: "wikipedia",
      files: "temporary",
      phone: "control",
      ...phoneStepStats(),
    },
    { headers: { ...corsHeaders(), "cache-control": "no-store" } },
  );
}
