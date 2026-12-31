import { readSetupCookie, sessionValid } from "@/lib/setup-auth";
import { getApiKey } from "@/lib/settings";

export const dynamic = "force-dynamic";

export async function GET() {
  const unlocked = await sessionValid(await readSetupCookie());
  if (!unlocked) {
    return Response.json(
      { unlocked: false },
      { headers: { "cache-control": "private, no-store" } },
    );
  }
  return Response.json(
    { unlocked: true, apiKey: await getApiKey() },
    { headers: { "cache-control": "private, no-store" } },
  );
}
