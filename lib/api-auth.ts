import { safeEqual } from "./crypto";
import { unauthorized } from "./openai";
import { clientAddress, takeLimit } from "./rate-limit";
import { getApiKey } from "./settings";

export function extractApiKey(request: Request): string {
  const headerKey = request.headers.get("x-api-key")?.trim() ?? "";
  if (headerKey !== "") return headerKey;
  const authorization = request.headers.get("authorization")?.trim() ?? "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() ?? "";
}

export async function requireApiKey(request: Request): Promise<Response | null> {
  const provided = extractApiKey(request);
  if (provided === "") return unauthorized();
  const expected = await getApiKey();
  if (!safeEqual(provided, expected)) return unauthorized();
  if (!takeLimit(`api:${clientAddress(request)}`, 180, 60_000)) {
    return Response.json(
      { error: { message: "Too many requests.", type: "rate_limit_error", code: "rate_limited" } },
      { status: 429, headers: { "cache-control": "no-store" } },
    );
  }
  return null;
}
