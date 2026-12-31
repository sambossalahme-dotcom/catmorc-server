import { sql } from "./db";

export async function saveSignature(callId: string, signature: string): Promise<void> {
  if (!callId || !signature) return;
  await sql(
    `insert into thought_signatures (call_id, signature)
     values ($1, $2)
     on conflict (call_id) do update set signature = excluded.signature`,
    [callId, signature],
  );
}

export async function loadSignature(callId: string): Promise<string> {
  if (!callId) return "";
  const rows = await sql<{ signature: string }>(
    "select signature from thought_signatures where call_id = $1",
    [callId],
  );
  return rows[0]?.signature ?? "";
}
