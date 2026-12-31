import { generateApiKey, randomToken } from "./crypto";
import { sql } from "./db";

type SettingsRow = {
  api_key: string;
  session_secret: string;
};

async function ensureSettings(): Promise<SettingsRow> {
  const existing = await sql<SettingsRow>(
    "select api_key, session_secret from app_settings where id = 1",
  );
  if (existing[0]) return existing[0];

  const apiKey = generateApiKey();
  const sessionSecret = randomToken(32);
  await sql(
    `insert into app_settings (id, api_key, session_secret)
     values (1, $1, $2)
     on conflict (id) do nothing`,
    [apiKey, sessionSecret],
  );
  const rows = await sql<SettingsRow>(
    "select api_key, session_secret from app_settings where id = 1",
  );
  if (!rows[0]) {
    throw new Error("failed to initialize settings");
  }
  return rows[0];
}

export async function getApiKey(): Promise<string> {
  return (await ensureSettings()).api_key;
}

export async function getSessionSecret(): Promise<string> {
  return (await ensureSettings()).session_secret;
}

export async function rotateApiKey(): Promise<string> {
  await ensureSettings();
  const apiKey = generateApiKey();
  const rows = await sql<{ api_key: string }>(
    `update app_settings
     set api_key = $1, rotated_at = now()
     where id = 1
     returning api_key`,
    [apiKey],
  );
  if (!rows[0]) {
    throw new Error("failed to rotate api key");
  }
  return rows[0].api_key;
}
