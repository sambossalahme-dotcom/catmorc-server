import {
  clientIp,
  createSetupSession,
  passwordMatches,
  passwordRateLimited,
  recordPasswordAttempt,
  sameOriginWrite,
  sessionCookie,
} from "@/lib/setup-auth";
import { getApiKey } from "@/lib/settings";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!sameOriginWrite(request)) {
    return Response.json({ error: "طلب غير مسموح." }, { status: 403 });
  }

  const ip = clientIp(request);
  if (await passwordRateLimited(ip)) {
    return Response.json(
      { error: "محاولات كثيرة. انتظر قليلًا ثم أعد المحاولة." },
      { status: 429, headers: { "cache-control": "no-store" } },
    );
  }

  let password = "";
  try {
    const body = (await request.json()) as { password?: unknown };
    password = typeof body.password === "string" ? body.password : "";
  } catch {
    password = "";
  }

  const ok = passwordMatches(password);
  await recordPasswordAttempt(ip, ok);
  if (!ok) {
    return Response.json(
      { error: "كلمة المرور غير صحيحة." },
      { status: 401, headers: { "cache-control": "no-store" } },
    );
  }

  const token = await createSetupSession();
  return Response.json(
    { ok: true, apiKey: await getApiKey() },
    {
      headers: {
        "cache-control": "private, no-store",
        "set-cookie": sessionCookie(token, request),
      },
    },
  );
}
