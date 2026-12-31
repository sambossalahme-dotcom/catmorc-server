export const MODEL_MAX_BYTES = 120 * 1024 * 1024;
export const DATA_MAX_FILE_BYTES = 200 * 1024 * 1024;
export const DATA_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;

export type BridgeModelMeta = {
  version: string;
  sha256: string;
  size: number;
  uploaded_at: string;
  notes: string;
};

export type BridgeDataItem = {
  id: string;
  size: number;
  uploaded_at: string;
  consumed: boolean;
  device: string;
  note: string;
};

export type BridgeLink = {
  title?: string;
  id: string;
  url: string;
  status: string;
  note: string;
  created_at: string;
  updated_at: string;
};

export type BridgeHealth = {
  ok: true;
  model_version: string | null;
  pending_links: number;
  data_items: number;
  storage?: string;
};

export type BridgeStorage = {
  saveModel(args: {
    version: string;
    notes: string;
    model: Buffer;
    classesText: string;
  }): Promise<BridgeModelMeta>;
  getLatestModelMeta(): Promise<BridgeModelMeta | null>;
  getLatestModelBytes(): Promise<Buffer | null>;
  getLatestClassesText(): Promise<string | null>;
  saveDataZip(args: { zip: Buffer; device: string; note: string }): Promise<BridgeDataItem>;
  listData(): Promise<BridgeDataItem[]>;
  getDataZip(id: string): Promise<Buffer | null>;
  markDataConsumed(id: string): Promise<boolean>;
  addLinks(urls: string[]): Promise<BridgeLink[]>;
  addLinksDetailed(urls: string[]): Promise<import("./bridge-links").AddLinksOutcome>;
  retryLink(id: string): Promise<import("./bridge-links").AddLinkResult>;
  listLinks(status: "pending" | "all"): Promise<BridgeLink[]>;
  updateLinkStatus(args: { ids: string[]; status: string; note?: string }): Promise<BridgeLink[]>;
  bridgeHealth(): Promise<BridgeHealth>;
};

export type HttpError = Error & { status: number; upstreamStatus?: number };

export function httpError(message: string, status: number, upstreamStatus?: number): HttpError {
  return Object.assign(new Error(message), { status, upstreamStatus });
}
