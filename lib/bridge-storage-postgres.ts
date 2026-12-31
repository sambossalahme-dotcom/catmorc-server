import { createHash, randomBytes } from "node:crypto";
import { sql } from "./db";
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

function asBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string") return Buffer.from(value, "base64");
  throw new Error("expected binary");
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return new Date(String(value)).toISOString();
}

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

type ModelRow = {
  slot: string;
  version: string;
  notes: string;
  model_sha256: string;
  model_size: string | number | bigint;
  model_bytes: unknown;
  classes_text: string;
  uploaded_at: Date | string;
};

async function dataTotalBytes(): Promise<number> {
  const rows = await sql<{ total: string | number | bigint }>(
    `select coalesce(sum(size_bytes), 0) as total from bridge_data`,
  );
  return Number(rows[0]?.total ?? 0);
}

async function pruneConsumedForSpace(needBytes: number): Promise<void> {
  while (true) {
    const total = await dataTotalBytes();
    if (total + needBytes <= DATA_MAX_TOTAL_BYTES) return;
    const oldest = await sql<{ id: string; size_bytes: string | number | bigint }>(
      `select id, size_bytes from bridge_data where consumed = true order by uploaded_at asc limit 1`,
    );
    if (!oldest[0]) return;
    await sql(`delete from bridge_data where id = $1`, [oldest[0].id]);
  }
}

const LINK_STATUSES = new Set(["queued", "training", "done", "failed"]);

export function createPostgresStorage(): BridgeStorage {
  return {
    async saveModel(args) {
      if (args.model.length > MODEL_MAX_BYTES) throw httpError(`model exceeds ${MODEL_MAX_BYTES} bytes`, 413);
      if (!args.version.trim()) throw httpError("version required", 400);
      const sha = sha256Buffer(args.model);
      const size = args.model.length;
      const latest = await sql<ModelRow>(`select * from bridge_models where slot = 'latest' limit 1`);
      if (latest[0]) {
        await sql(
          `insert into bridge_models (slot, version, notes, model_sha256, model_size, model_bytes, classes_text, uploaded_at)
           values ('backup', $1, $2, $3, $4, $5, $6, $7)
           on conflict (slot) do update set
             version = excluded.version, notes = excluded.notes, model_sha256 = excluded.model_sha256,
             model_size = excluded.model_size, model_bytes = excluded.model_bytes,
             classes_text = excluded.classes_text, uploaded_at = excluded.uploaded_at`,
          [
            latest[0].version,
            latest[0].notes,
            latest[0].model_sha256,
            Number(latest[0].model_size),
            asBuffer(latest[0].model_bytes),
            latest[0].classes_text,
            latest[0].uploaded_at,
          ],
        );
      }
      await sql(
        `insert into bridge_models (slot, version, notes, model_sha256, model_size, model_bytes, classes_text, uploaded_at)
         values ('latest', $1, $2, $3, $4, $5, $6, now())
         on conflict (slot) do update set
           version = excluded.version, notes = excluded.notes, model_sha256 = excluded.model_sha256,
           model_size = excluded.model_size, model_bytes = excluded.model_bytes,
           classes_text = excluded.classes_text, uploaded_at = excluded.uploaded_at`,
        [args.version.trim(), args.notes || "", sha, size, args.model, args.classesText],
      );
      const row = (
        await sql<ModelRow>(
          `select version, model_sha256, model_size, notes, uploaded_at from bridge_models where slot = 'latest'`,
        )
      )[0];
      return {
        version: row.version,
        sha256: row.model_sha256,
        size: Number(row.model_size),
        uploaded_at: iso(row.uploaded_at),
        notes: row.notes,
      };
    },

    async getLatestModelMeta() {
      const rows = await sql<ModelRow>(
        `select version, model_sha256, model_size, notes, uploaded_at from bridge_models where slot = 'latest' limit 1`,
      );
      if (!rows[0]) return null;
      return {
        version: rows[0].version,
        sha256: rows[0].model_sha256,
        size: Number(rows[0].model_size),
        uploaded_at: iso(rows[0].uploaded_at),
        notes: rows[0].notes,
      };
    },

    async getLatestModelBytes() {
      const rows = await sql<ModelRow>(`select model_bytes from bridge_models where slot = 'latest' limit 1`);
      if (!rows[0]) return null;
      return asBuffer(rows[0].model_bytes);
    },

    async getLatestClassesText() {
      const rows = await sql<{ classes_text: string }>(
        `select classes_text from bridge_models where slot = 'latest' limit 1`,
      );
      return rows[0]?.classes_text ?? null;
    },

    async saveDataZip(args) {
      if (args.zip.length > DATA_MAX_FILE_BYTES) throw httpError(`zip exceeds ${DATA_MAX_FILE_BYTES} bytes`, 413);
      await pruneConsumedForSpace(args.zip.length);
      const total = await dataTotalBytes();
      if (total + args.zip.length > DATA_MAX_TOTAL_BYTES) throw httpError("data store full (2 GB)", 507);
      const id = newId("d_");
      await sql(
        `insert into bridge_data (id, device, note, size_bytes, zip_bytes, uploaded_at, consumed)
         values ($1, $2, $3, $4, $5, now(), false)`,
        [id, args.device || "", args.note || "", args.zip.length, args.zip],
      );
      const row = (
        await sql<{ uploaded_at: Date | string }>(`select uploaded_at from bridge_data where id = $1`, [id])
      )[0];
      return {
        id,
        size: args.zip.length,
        uploaded_at: iso(row.uploaded_at),
        consumed: false,
        device: args.device || "",
        note: args.note || "",
      };
    },

    async listData() {
      const rows = await sql<{
        id: string;
        size_bytes: string | number | bigint;
        uploaded_at: Date | string;
        consumed: boolean;
        device: string;
        note: string;
      }>(`select id, size_bytes, uploaded_at, consumed, device, note from bridge_data order by uploaded_at desc`);
      return rows.map((row) => ({
        id: row.id,
        size: Number(row.size_bytes),
        uploaded_at: iso(row.uploaded_at),
        consumed: Boolean(row.consumed),
        device: row.device,
        note: row.note,
      }));
    },

    async getDataZip(id) {
      const rows = await sql<{ zip_bytes: unknown }>(`select zip_bytes from bridge_data where id = $1`, [id]);
      if (!rows[0]) return null;
      return asBuffer(rows[0].zip_bytes);
    },

    async markDataConsumed(id) {
      const rows = await sql<{ id: string }>(
        `update bridge_data set consumed = true, consumed_at = now() where id = $1 returning id`,
        [id],
      );
      return rows.length > 0;
    },

    async addLinks(urls) {
      const out: BridgeLink[] = [];
      for (const raw of urls) {
        const url = String(raw || "").trim();
        if (!isHttpUrl(url)) throw httpError(`invalid url: ${url}`, 400);
        const existing = await sql<{
          id: string;
          url: string;
          status: string;
          note: string;
          created_at: Date | string;
          updated_at: Date | string;
        }>(`select id, url, status, note, created_at, updated_at from bridge_links where url = $1`, [url]);
        if (existing[0]) {
          out.push({
            id: existing[0].id,
            url: existing[0].url,
            status: existing[0].status,
            note: existing[0].note,
            created_at: iso(existing[0].created_at),
            updated_at: iso(existing[0].updated_at),
          });
          continue;
        }
        const id = newId("l_");
        await sql(
          `insert into bridge_links (id, url, status, note, created_at, updated_at) values ($1, $2, 'pending', '', now(), now())`,
          [id, url],
        );
        const row = (
          await sql<{
            id: string;
            url: string;
            status: string;
            note: string;
            created_at: Date | string;
            updated_at: Date | string;
          }>(`select id, url, status, note, created_at, updated_at from bridge_links where id = $1`, [id])
        )[0];
        out.push({
          id: row.id,
          url: row.url,
          status: row.status,
          note: row.note,
          created_at: iso(row.created_at),
          updated_at: iso(row.updated_at),
        });
      }
      return out;
    },

    async listLinks(status) {
      const rows =
        status === "pending"
          ? await sql<{
              id: string;
              url: string;
              status: string;
              note: string;
              created_at: Date | string;
              updated_at: Date | string;
            }>(
              `select id, url, status, note, created_at, updated_at from bridge_links where status = 'pending' order by created_at asc`,
            )
          : await sql<{
              id: string;
              url: string;
              status: string;
              note: string;
              created_at: Date | string;
              updated_at: Date | string;
            }>(`select id, url, status, note, created_at, updated_at from bridge_links order by created_at desc`);
      return rows.map((row) => ({
        id: row.id,
        url: row.url,
        status: row.status,
        note: row.note,
        created_at: iso(row.created_at),
        updated_at: iso(row.updated_at),
      }));
    },

    async updateLinkStatus(args) {
      if (!LINK_STATUSES.has(args.status)) throw httpError("status must be queued|training|done|failed", 400);
      const out: BridgeLink[] = [];
      for (const id of args.ids) {
        const rows = await sql<{
          id: string;
          url: string;
          status: string;
          note: string;
          created_at: Date | string;
          updated_at: Date | string;
        }>(
          `update bridge_links set status = $2, note = coalesce($3, note), updated_at = now() where id = $1
           returning id, url, status, note, created_at, updated_at`,
          [id, args.status, args.note ?? null],
        );
        if (rows[0]) {
          out.push({
            id: rows[0].id,
            url: rows[0].url,
            status: rows[0].status,
            note: rows[0].note,
            created_at: iso(rows[0].created_at),
            updated_at: iso(rows[0].updated_at),
          });
        }
      }
      return out;
    },

    async bridgeHealth(): Promise<BridgeHealth> {
      const model = await this.getLatestModelMeta();
      const pending = await sql<{ n: string | number | bigint }>(
        `select count(*)::bigint as n from bridge_links where status = 'pending'`,
      );
      const data = await sql<{ n: string | number | bigint }>(`select count(*)::bigint as n from bridge_data`);
      return {
        ok: true,
        model_version: model?.version ?? null,
        pending_links: Number(pending[0]?.n ?? 0),
        data_items: Number(data[0]?.n ?? 0),
        storage: "postgres",
      };
    },
  };
}
