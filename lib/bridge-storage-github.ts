import { createHash, randomBytes } from "node:crypto";
import {
  DATA_MAX_FILE_BYTES,
  DATA_MAX_TOTAL_BYTES,
  MODEL_MAX_BYTES,
  httpError,
  type BridgeDataItem,
  type BridgeHealth,
  type BridgeLink,
  type BridgeModelMeta,
  type BridgeStorage,
} from "./bridge-storage-types";

import { linkKey, LinkIndex, addedResult, duplicateResult, newLink, retriedResult, validateLinks, withLinkLock, type AddLinkResult, type AddLinksOutcome } from "./bridge-links";

export type GitHubFetch = typeof fetch;

type ReleaseAsset = {
  id: number;
  name: string;
  size: number;
  browser_download_url?: string;
  url: string;
};

type Release = {
  id: number;
  tag_name: string;
  upload_url: string;
  assets: ReleaseAsset[];
};

type DataIndex = { items: BridgeDataItem[] };
type LinksFile = { links: BridgeLink[] };

const RELEASE_TAG = "bridge-store";
const LINK_STATUSES = new Set(["queued", "training", "done", "failed"]);

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function newId(prefix = ""): string {
  return `${prefix}${randomBytes(12).toString("hex")}`;
}

function isHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function parseRepo(repo: string): { owner: string; name: string } {
  const parts = repo.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/, "").split("/");
  if (parts.length < 2 || !parts[0] || !parts[1]) throw httpError("STORE_REPO must be owner/name", 500);
  return { owner: parts[0], name: parts[1] };
}

export function createGithubStorage(options?: {
  token?: string;
  repo?: string;
  fetchImpl?: GitHubFetch;
}): BridgeStorage {
  const token = (options?.token ?? process.env.GITHUB_TOKEN ?? "").trim();
  const repoEnv = (options?.repo ?? process.env.STORE_REPO ?? "").trim();
  const fetchImpl = options?.fetchImpl ?? fetch;

  if (!token) throw httpError("GITHUB_TOKEN is required when STORAGE=github", 500);
  if (!repoEnv) throw httpError("STORE_REPO is required when STORAGE=github", 500);
  const { owner, name } = parseRepo(repoEnv);
  const api = `https://api.github.com/repos/${owner}/${name}`;
  const headersJson = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "catmorc-bridge",
  };

  async function apiJson<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T | null; raw: string }> {
    const response = await fetchImpl(`${api}${path}`, {
      ...init,
      headers: { ...headersJson, ...(init?.headers || {}) },
    });
    const raw = await response.text();
    let body: T | null = null;
    if (raw) {
      try {
        body = JSON.parse(raw) as T;
      } catch {
        body = null;
      }
    }
    return { status: response.status, body, raw };
  }

  async function ensureRelease(): Promise<Release> {
    const existing = await apiJson<Release>(`/releases/tags/${RELEASE_TAG}`);
    if (existing.status === 200 && existing.body) return existing.body;
    const created = await apiJson<Release>(`/releases`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tag_name: RELEASE_TAG,
        name: "catmorc bridge store",
        body: "Models, dataset zips, and indexes for catmorc bridge (do not delete).",
        draft: false,
        prerelease: false,
      }),
    });
    if (created.status >= 200 && created.status < 300 && created.body) return created.body;
    // Race: another writer created it
    const again = await apiJson<Release>(`/releases/tags/${RELEASE_TAG}`);
    if (again.status === 200 && again.body) return again.body;
    throw httpError(`github release create failed: ${created.status} ${created.raw.slice(0, 200)}`, 502);
  }

  async function deleteAssetByName(release: Release, assetName: string): Promise<void> {
    const asset = release.assets.find((a) => a.name === assetName);
    if (!asset) return;
    await apiJson(`/releases/assets/${asset.id}`, { method: "DELETE" });
  }

  async function uploadAsset(release: Release, assetName: string, bytes: Buffer, contentType: string): Promise<void> {
    // Refresh release so asset list is current before delete/replace.
    const fresh = await ensureRelease();
    await deleteAssetByName(fresh, assetName);
    const uploadBase = fresh.upload_url.replace(/\{.*\}$/, "");
    const url = `${uploadBase}?name=${encodeURIComponent(assetName)}`;
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": contentType,
        "content-length": String(bytes.length),
        "x-github-api-version": "2022-11-28",
        "user-agent": "catmorc-bridge",
      },
      body: new Uint8Array(bytes),
    });
    if (!response.ok) {
      const text = await response.text();
      throw httpError(`github asset upload failed: ${response.status} ${text.slice(0, 200)}`, 502);
    }
  }

  async function downloadAsset(release: Release, assetName: string): Promise<Buffer | null> {
    const asset = release.assets.find((a) => a.name === assetName);
    if (!asset) return null;
    const response = await fetchImpl(asset.url, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/octet-stream",
        "x-github-api-version": "2022-11-28",
        "user-agent": "catmorc-bridge",
      },
      redirect: "follow",
    });
    if (response.status === 404) return null;
    if (!response.ok) throw httpError(`github asset download failed: ${response.status}`, 502);
    return Buffer.from(await response.arrayBuffer());
  }

  async function readJsonFile<T>(path: string, fallback: T): Promise<{ value: T; sha: string | null }> {
    const encoded = path
      .split("/")
      .map((p) => encodeURIComponent(p))
      .join("/");
    const res = await apiJson<{ content?: string; encoding?: string; sha?: string }>(`/contents/${encoded}`);
    if (res.status === 404 || !res.body?.content) return { value: fallback, sha: null };
    const text = Buffer.from(res.body.content.replace(/\n/g, ""), "base64").toString("utf8");
    try {
      return { value: JSON.parse(text) as T, sha: res.body.sha || null };
    } catch {
      return { value: fallback, sha: res.body.sha || null };
    }
  }

  async function writeJsonFile(path: string, value: unknown, sha: string | null): Promise<void> {
    const encoded = path
      .split("/")
      .map((p) => encodeURIComponent(p))
      .join("/");
    const content = Buffer.from(JSON.stringify(value, null, 2), "utf8").toString("base64");
    const body: Record<string, unknown> = {
      message: `bridge: update ${path}`,
      content,
      branch: process.env.STORE_BRANCH?.trim() || "main",
    };
    if (sha) body.sha = sha;
    const res = await apiJson(`/contents/${encoded}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status < 200 || res.status >= 300) {
      throw httpError(`github contents write failed: ${res.status} ${res.raw.slice(0, 200)}`, 502, res.status);
    }
  }

  async function mutateLinks<T>(
    fn: (links: BridgeLink[]) => { result: T; changed: boolean },
  ): Promise<T> {
    return withLinkLock(`github:${owner}/${name}`, async () => {
      for (let attempt = 1; ; attempt++) {
        const { value, sha } = await readJsonFile<LinksFile>("store/links.json", { links: [] });
        const links = value.links.slice();
        const { result, changed } = fn(links);
        if (!changed) return result;
        try {
          await writeJsonFile("store/links.json", { ...value, links }, sha);
          return result;
        } catch (error) {
          const status = (error as { upstreamStatus?: number }).upstreamStatus;
          if (attempt < 3 && (status === 409 || status === 422)) continue;
          throw error;
        }
      }
    });
  }

  return {
    async saveModel(args) {
      if (args.model.length > MODEL_MAX_BYTES) throw httpError(`model exceeds ${MODEL_MAX_BYTES} bytes`, 413);
      if (!args.version.trim()) throw httpError("version required", 400);
      const release = await ensureRelease();
      // Promote current latest → backup assets (if present).
      const prevMetaBuf = await downloadAsset(release, "model-latest.meta.json");
      const prevModel = await downloadAsset(release, "model-latest.tflite");
      const prevClasses = await downloadAsset(release, "model-latest.classes.txt");
      if (prevMetaBuf && prevModel && prevClasses) {
        await uploadAsset(release, "model-backup.meta.json", prevMetaBuf, "application/json");
        await uploadAsset(release, "model-backup.tflite", prevModel, "application/octet-stream");
        await uploadAsset(release, "model-backup.classes.txt", prevClasses, "text/plain; charset=utf-8");
      }
      const meta: BridgeModelMeta = {
        version: args.version.trim(),
        sha256: sha256Buffer(args.model),
        size: args.model.length,
        uploaded_at: new Date().toISOString(),
        notes: args.notes || "",
      };
      await uploadAsset(release, "model-latest.tflite", args.model, "application/octet-stream");
      await uploadAsset(
        release,
        "model-latest.classes.txt",
        Buffer.from(args.classesText, "utf8"),
        "text/plain; charset=utf-8",
      );
      await uploadAsset(release, "model-latest.meta.json", Buffer.from(JSON.stringify(meta), "utf8"), "application/json");
      return meta;
    },

    async getLatestModelMeta() {
      const release = await ensureRelease();
      const buf = await downloadAsset(release, "model-latest.meta.json");
      if (!buf) return null;
      return JSON.parse(buf.toString("utf8")) as BridgeModelMeta;
    },

    async getLatestModelBytes() {
      const release = await ensureRelease();
      return downloadAsset(release, "model-latest.tflite");
    },

    async getLatestClassesText() {
      const release = await ensureRelease();
      const buf = await downloadAsset(release, "model-latest.classes.txt");
      return buf ? buf.toString("utf8") : null;
    },

    async saveDataZip(args) {
      if (args.zip.length > DATA_MAX_FILE_BYTES) throw httpError(`zip exceeds ${DATA_MAX_FILE_BYTES} bytes`, 413);
      const { value: index, sha } = await readJsonFile<DataIndex>("store/data-index.json", { items: [] });
      let items = index.items.slice();
      let total = items.reduce((sum, item) => sum + item.size, 0);
      // Prune consumed oldest until space fits.
      while (total + args.zip.length > DATA_MAX_TOTAL_BYTES) {
        const idx = items.findIndex((item) => item.consumed);
        if (idx < 0) throw httpError("data store full (2 GB)", 507);
        const [removed] = items.splice(idx, 1);
        total -= removed.size;
        const release = await ensureRelease();
        await deleteAssetByName(release, `data-${removed.id}.zip`);
      }
      if (total + args.zip.length > DATA_MAX_TOTAL_BYTES) throw httpError("data store full (2 GB)", 507);
      const id = newId("d_");
      const item: BridgeDataItem = {
        id,
        size: args.zip.length,
        uploaded_at: new Date().toISOString(),
        consumed: false,
        device: args.device || "",
        note: args.note || "",
      };
      const release = await ensureRelease();
      await uploadAsset(release, `data-${id}.zip`, args.zip, "application/zip");
      items = [item, ...items];
      await writeJsonFile("store/data-index.json", { items }, sha);
      return item;
    },

    async listData() {
      const { value } = await readJsonFile<DataIndex>("store/data-index.json", { items: [] });
      return value.items;
    },

    async getDataZip(id) {
      const release = await ensureRelease();
      return downloadAsset(release, `data-${id}.zip`);
    },

    async markDataConsumed(id) {
      const { value, sha } = await readJsonFile<DataIndex>("store/data-index.json", { items: [] });
      const item = value.items.find((row) => row.id === id);
      if (!item) return false;
      item.consumed = true;
      await writeJsonFile("store/data-index.json", { items: value.items }, sha);
      return true;
    },

    async addLinks(urls) {
      return (await this.addLinksDetailed(urls)).links;
    },

    async addLinksDetailed(urls): Promise<AddLinksOutcome> {
      const clean = validateLinks(urls);
      return mutateLinks((links) => {
        const index = new LinkIndex(links);
        const outcome: AddLinksOutcome = { links: [], results: [] };
        let changed = false;
        for (const url of clean) {
          const existing = index.get(url);
          if (existing) {
            outcome.links.push(existing);
            outcome.results.push(duplicateResult(url, existing));
            continue;
          }
          const link = newLink(url);
          links.push(link);
          index.set(link);
          outcome.links.push(link);
          outcome.results.push(addedResult(url, link));
          changed = true;
        }
        return { result: outcome, changed };
      });
    },

    async retryLink(id: string): Promise<AddLinkResult> {
      return mutateLinks((links) => {
        const link = links.find((l) => l.id === id);
        if (!link) throw httpError("الفيديو غير موجود", 404);
        if (link.status !== "failed") return { result: duplicateResult(link.url, link), changed: false };
        const other = links.find((l) => l.id !== id && linkKey(l.url) === linkKey(link.url) && l.status !== "failed");
        if (other) return { result: duplicateResult(link.url, other), changed: false };
        link.status = "pending";
        link.note = "";
        link.updated_at = new Date().toISOString();
        return { result: retriedResult(link), changed: true };
      });
    },

    async listLinks(status) {
      const { value } = await readJsonFile<LinksFile>("store/links.json", { links: [] });
      const links = value.links;
      if (status === "pending") return links.filter((l) => l.status === "pending");
      return links.slice().reverse();
    },

    async updateLinkStatus(args) {
      if (!LINK_STATUSES.has(args.status)) throw httpError("status must be queued|training|done|failed", 400);
      return mutateLinks((links) => {
        const out: BridgeLink[] = [];
        for (const id of args.ids) {
          const link = links.find((l) => l.id === id);
          if (!link) continue;
          link.status = args.status;
          if (typeof args.note === "string") link.note = args.note;
          link.updated_at = new Date().toISOString();
          out.push(link);
        }
        return { result: out, changed: true };
      });
    },

    async bridgeHealth(): Promise<BridgeHealth> {
      const meta = await this.getLatestModelMeta();
      const links = await this.listLinks("all");
      const data = await this.listData();
      return {
        ok: true,
        model_version: meta?.version ?? null,
        pending_links: links.filter((l) => l.status === "pending").length,
        data_items: data.length,
        storage: "github",
      };
    },
  };
}
