import { createPostgresStorage } from "./bridge-storage-postgres";
import { createGithubStorage } from "./bridge-storage-github";
import {
  DATA_MAX_FILE_BYTES,
  DATA_MAX_TOTAL_BYTES,
  MODEL_MAX_BYTES,
  type BridgeDataItem,
  type BridgeHealth,
  type BridgeLink,
  type BridgeModelMeta,
  type BridgeStorage,
} from "./bridge-storage-types";

export {
  DATA_MAX_FILE_BYTES,
  DATA_MAX_TOTAL_BYTES,
  MODEL_MAX_BYTES,
  type BridgeDataItem,
  type BridgeHealth,
  type BridgeLink,
  type BridgeModelMeta,
};

/**
 * STORAGE=postgres | github
 * Default: github when no DATABASE_URL (Render), else postgres (Grok Build / local with DB).
 */
export function resolveStorageMode(): "postgres" | "github" {
  const explicit = (process.env.STORAGE || "").trim().toLowerCase();
  if (explicit === "github" || explicit === "postgres") return explicit;
  if ((process.env.DATABASE_URL || "").trim()) return "postgres";
  return "github";
}

let cached: { mode: string; storage: BridgeStorage } | null = null;

export function getBridgeStorage(): BridgeStorage {
  const mode = resolveStorageMode();
  if (cached && cached.mode === mode) return cached.storage;
  const storage = mode === "github" ? createGithubStorage() : createPostgresStorage();
  cached = { mode, storage };
  return storage;
}

/** Test helper: clear cached backend. */
export function resetBridgeStorageCache(): void {
  cached = null;
}

export async function saveModel(args: {
  version: string;
  notes: string;
  model: Buffer;
  classesText: string;
}): Promise<BridgeModelMeta> {
  return getBridgeStorage().saveModel(args);
}

export async function getLatestModelMeta(): Promise<BridgeModelMeta | null> {
  return getBridgeStorage().getLatestModelMeta();
}

export async function getLatestModelBytes(): Promise<Buffer | null> {
  return getBridgeStorage().getLatestModelBytes();
}

export async function getLatestClassesText(): Promise<string | null> {
  return getBridgeStorage().getLatestClassesText();
}

export async function saveDataZip(args: {
  zip: Buffer;
  device: string;
  note: string;
}): Promise<BridgeDataItem> {
  return getBridgeStorage().saveDataZip(args);
}

export async function listData(): Promise<BridgeDataItem[]> {
  return getBridgeStorage().listData();
}

export async function getDataZip(id: string): Promise<Buffer | null> {
  return getBridgeStorage().getDataZip(id);
}

export async function markDataConsumed(id: string): Promise<boolean> {
  return getBridgeStorage().markDataConsumed(id);
}

export async function addLinks(urls: string[]): Promise<BridgeLink[]> {
  return getBridgeStorage().addLinks(urls);
}

export async function addLinksDetailed(urls: string[]) {
  return getBridgeStorage().addLinksDetailed(urls);
}

export async function retryLink(id: string) {
  return getBridgeStorage().retryLink(id);
}

export async function listLinks(status: "pending" | "all"): Promise<BridgeLink[]> {
  return getBridgeStorage().listLinks(status);
}

export async function updateLinkStatus(args: {
  ids: string[];
  status: string;
  note?: string;
}): Promise<BridgeLink[]> {
  return getBridgeStorage().updateLinkStatus(args);
}

export async function bridgeHealth(): Promise<BridgeHealth> {
  return getBridgeStorage().bridgeHealth();
}

export function absoluteBridgeUrl(request: Request, path: string): string {
  const proto = request.headers.get("x-forwarded-proto") || "https";
  const host = request.headers.get("x-forwarded-host") || request.headers.get("host") || "localhost";
  return `${proto}://${host}${path}`;
}

export function isHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}
