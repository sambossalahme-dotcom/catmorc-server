import { randomBytes } from "node:crypto";
import { httpError, type BridgeLink } from "./bridge-storage-types";

export type AddLinkResult = {
  url: string;
  added: boolean;
  duplicate: boolean;
  status: string;
  message: string;
  id?: string;
};

export type AddLinksOutcome = {
  links: BridgeLink[];
  results: AddLinkResult[];
};

function parseHttp(raw: string): URL | null {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

export function isHttpLink(raw: string): boolean {
  return parseHttp(raw) !== null;
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith("." + domain);
}

/** Canonical identity for a link. Stored URLs themselves are kept unchanged. */
export function linkKey(raw: string): string {
  const u = parseHttp(String(raw || ""));
  if (!u) return String(raw || "").trim();

  let host = u.hostname.toLowerCase().replace(/\.$/, "");
  const short = host === "youtu.be" || host === "www.youtu.be";
  const youtube =
    short || hostMatches(host, "youtube.com") || hostMatches(host, "youtube-nocookie.com");

  if (youtube) {
    const parts = u.pathname.split("/").filter(Boolean);
    const first = (parts[0] || "").toLowerCase();
    const list = u.searchParams.get("list")?.trim();
    if (list) return `youtube:playlist:${list}`;

    let id = "";
    if (short) id = parts[0] || "";
    else if (first === "watch") id = u.searchParams.get("v")?.trim() || "";
    else if (["shorts", "live", "embed", "v", "e", "shorts"].includes(first)) id = parts[1] || "";
    if (id) return `youtube:video:${id}`;
  }

  // http/https and a leading www identify the same resource.
  host = host.replace(/^www\./, "");
  const port = u.port && !((u.protocol === "http:" && u.port === "80") || (u.protocol === "https:" && u.port === "443"))
    ? `:${u.port}`
    : "";
  const pathname = u.pathname.replace(/\/+$/, "");
  const auth = u.username || u.password ? `${u.username}:${u.password}@` : "";
  const ipv6 = host;
  return `url:${auth}${ipv6}${port}${pathname}${u.search}${u.hash}`;
}

export function failureReason(link: BridgeLink): string {
  return link.note?.trim() || "سبب غير معروف";
}

export function duplicateResult(url: string, existing: BridgeLink): AddLinkResult {
  let message: string;
  if (existing.status === "done") message = "تم استعمال هذا الفيديو سابقًا";
  else if (existing.status === "failed") message = `هذا الفيديو فشل سابقًا: ${failureReason(existing)}`;
  else message = "هذا الفيديو موجود وينتظر التدريب";
  return { url, added: false, duplicate: true, status: existing.status, message, id: existing.id };
}

export function addedResult(url: string, link: BridgeLink): AddLinkResult {
  const playlist = linkKey(link.url).startsWith("youtube:playlist:");
  return {
    url,
    added: true,
    duplicate: false,
    status: link.status,
    message: playlist ? "تمت إضافة قائمة التشغيل وهي تنتظر التدريب" : "تمت إضافة الفيديو وهو ينتظر التدريب",
    id: link.id,
  };
}

export function validateLinks(urls: string[]): string[] {
  return urls.map((raw) => {
    const url = String(raw || "").trim();
    if (!isHttpLink(url)) throw httpError(`invalid url: ${url}`, 400);
    return url;
  });
}

function priority(status: string): number {
  if (status === "done") return 3;
  if (status === "failed") return 1;
  return 2;
}

/** Index existing entries, including legacy duplicates stored before normalization. */
export class LinkIndex {
  private map = new Map<string, BridgeLink>();
  constructor(links: BridgeLink[]) {
    for (const link of links) this.set(link);
  }
  get(url: string): BridgeLink | undefined {
    return this.map.get(linkKey(url));
  }
  set(link: BridgeLink): void {
    const key = linkKey(link.url);
    const prev = this.map.get(key);
    if (!prev || priority(link.status) > priority(prev.status)) this.map.set(key, link);
  }
}

export function newLink(url: string): BridgeLink {
  const now = new Date().toISOString();
  return {
    id: `l_${randomBytes(12).toString("hex")}`,
    url,
    status: "pending",
    note: "",
    created_at: now,
    updated_at: now,
  };
}

export function retriedResult(link: BridgeLink): AddLinkResult {
  return {
    url: link.url,
    added: true,
    duplicate: false,
    status: link.status,
    message: "تمت إعادة الفيديو إلى قائمة الانتظار",
    id: link.id,
  };
}

const locks = globalThis as unknown as { catmorcLinkLocks?: Map<string, Promise<unknown>> };

export function withLinkLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const map = (locks.catmorcLinkLocks ??= new Map());
  const previous = map.get(name) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(fn);
  map.set(name, current);
  void current.finally(() => {
    if (map.get(name) === current) map.delete(name);
  }).catch(() => undefined);
  return current;
}
