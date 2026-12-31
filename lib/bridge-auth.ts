import { timingSafeEqual } from "node:crypto";
import { sha256Hex } from "./crypto";

/** Default sha256 hex of the bridge key — plaintext is never stored. */
export const BRIDGE_KEY_HASH_DEFAULT =
  "3c1c1ab758d231e4a46fb39fcd5679c04a49bd43a18fe5a2652e567e7651218c";

/** @deprecated use BRIDGE_KEY_HASH_DEFAULT */
export const BRIDGE_KEY_HASH = BRIDGE_KEY_HASH_DEFAULT;

/**
 * Expected hash (priority):
 * 1) BRIDGE_KEY_HASH_OVERRIDE — local tests with a dummy key
 * 2) BRIDGE_KEY_HASH — Render / self-host env
 * 3) embedded default (same as Grok Build)
 */
export function expectedBridgeKeyHash(): string {
  const override = process.env.BRIDGE_KEY_HASH_OVERRIDE?.trim() ?? "";
  if (override) return override;
  const fromEnv = process.env.BRIDGE_KEY_HASH?.trim() ?? "";
  return fromEnv || BRIDGE_KEY_HASH_DEFAULT;
}

/** Constant-time compare of sha256(header) to the expected hex digest. */
export function authorizeBridge(request: Request): boolean {
  const key = request.headers.get("x-bridge-key")?.trim() ?? "";
  if (!key) return false;
  const got = sha256Hex(key).toLowerCase();
  const want = expectedBridgeKeyHash().toLowerCase();
  if (got.length !== want.length) return false;
  try {
    return timingSafeEqual(Buffer.from(got, "utf8"), Buffer.from(want, "utf8"));
  } catch {
    return false;
  }
}

export function bridgeUnauthorized(): Response {
  return Response.json(
    { error: "unauthorized" },
    {
      status: 401,
      headers: {
        "cache-control": "no-store",
        "www-authenticate": 'Bridge realm="catmorc", header="X-Bridge-Key"',
      },
    },
  );
}

export function requireBridge(request: Request): Response | null {
  return authorizeBridge(request) ? null : bridgeUnauthorized();
}

export function bridgeCorsHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Content-Type, X-Bridge-Key",
    "access-control-max-age": "86400",
  };
}

export function bridgePreflight(): Response {
  return new Response(null, { status: 204, headers: bridgeCorsHeaders() });
}

export function withBridgeCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(bridgeCorsHeaders())) {
    headers.set(key, value);
  }
  return new Response(response.body, { status: response.status, headers });
}
