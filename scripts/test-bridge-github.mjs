#!/usr/bin/env node
/**
 * Unit tests for STORAGE=github with an in-memory mocked GitHub API.
 * No network, no real token.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

process.env.STORAGE = "github";
process.env.GITHUB_TOKEN = "test-token";
process.env.STORE_REPO = "owner/catmorc-store";
process.env.STORE_BRANCH = "main";

const { createGithubStorage } = await import("../lib/bridge-storage-github.ts"); // tsx resolves .ts graph

function pass(msg) {
  console.log(`PASS ${msg}`);
}

/** Minimal GitHub API mock: releases + assets + contents JSON files. */
function makeMockGithub() {
  /** @type {Map<string, {id:number,name:string,bytes:Buffer,contentType:string}>} */
  const assets = new Map();
  /** @type {Map<string, {sha:string, json:any}>} */
  const files = new Map();
  let releaseId = 1;
  let assetId = 100;
  let release = null;

  function releaseObj() {
    return {
      id: releaseId,
      tag_name: "bridge-store",
      upload_url: "https://uploads.github.com/repos/owner/catmorc-store/releases/1/assets{?name,label}",
      assets: [...assets.values()].map((a) => ({
        id: a.id,
        name: a.name,
        size: a.bytes.length,
        url: `https://api.github.com/repos/owner/catmorc-store/releases/assets/${a.id}`,
      })),
    };
  }

  /** @type {typeof fetch} */
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const method = (init.method || "GET").toUpperCase();

    // Create / get release
    if (url.endsWith("/releases") && method === "POST") {
      release = releaseObj();
      return new Response(JSON.stringify(release), { status: 201 });
    }
    if (url.includes("/releases/tags/bridge-store") && method === "GET") {
      if (!release) return new Response("{}", { status: 404 });
      release = releaseObj();
      return new Response(JSON.stringify(release), { status: 200 });
    }

    // Delete asset
    const del = url.match(/\/releases\/assets\/(\d+)$/);
    if (del && method === "DELETE") {
      for (const [name, a] of assets) {
        if (String(a.id) === del[1]) assets.delete(name);
      }
      return new Response(null, { status: 204 });
    }

    // Upload asset
    if (url.startsWith("https://uploads.github.com/") && method === "POST") {
      const name = new URL(url).searchParams.get("name") || "asset";
      const body = init.body;
      let bytes;
      if (body instanceof Uint8Array) bytes = Buffer.from(body);
      else if (Buffer.isBuffer(body)) bytes = body;
      else if (typeof body === "string") bytes = Buffer.from(body);
      else bytes = Buffer.from(await new Response(body).arrayBuffer());
      const id = ++assetId;
      assets.set(name, {
        id,
        name,
        bytes,
        contentType: String(init.headers?.["content-type"] || init.headers?.["Content-Type"] || "application/octet-stream"),
      });
      release = releaseObj();
      return new Response(JSON.stringify({ id, name, size: bytes.length }), { status: 201 });
    }

    // Download asset (api asset url with accept octet-stream)
    const getAsset = url.match(/\/releases\/assets\/(\d+)$/);
    if (getAsset && method === "GET") {
      for (const a of assets.values()) {
        if (String(a.id) === getAsset[1]) {
          return new Response(a.bytes, { status: 200 });
        }
      }
      return new Response("missing", { status: 404 });
    }

    // Contents API
    const contents = url.match(/\/contents\/(.+)$/);
    if (contents) {
      const path = decodeURIComponent(contents[1]);
      if (method === "GET") {
        const file = files.get(path);
        if (!file) return new Response("{}", { status: 404 });
        return new Response(
          JSON.stringify({
            sha: file.sha,
            encoding: "base64",
            content: Buffer.from(JSON.stringify(file.json), "utf8").toString("base64"),
          }),
          { status: 200 },
        );
      }
      if (method === "PUT") {
        const payload = JSON.parse(String(init.body || "{}"));
        const json = JSON.parse(Buffer.from(payload.content, "base64").toString("utf8"));
        const sha = createHash("sha1").update(JSON.stringify(json)).digest("hex");
        files.set(path, { sha, json });
        return new Response(JSON.stringify({ content: { sha } }), { status: 201 });
      }
    }

    return new Response(`unhandled ${method} ${url}`, { status: 500 });
  };

  return { fetchImpl, assets, files };
}

const mock = makeMockGithub();
const storage = createGithubStorage({
  token: "test-token",
  repo: "owner/catmorc-store",
  fetchImpl: mock.fetchImpl,
});

{
  const meta = await storage.saveModel({
    version: "1.0.0",
    notes: "first",
    model: Buffer.from("tflite-v1"),
    classesText: "a\nb\n",
  });
  assert.equal(meta.version, "1.0.0");
  assert.equal(meta.size, 9);
  assert.ok(mock.assets.has("model-latest.tflite"));
  pass("github saveModel latest assets");
}

{
  await storage.saveModel({
    version: "2.0.0",
    notes: "second",
    model: Buffer.from("tflite-v2-longer"),
    classesText: "a\nb\nc\n",
  });
  assert.ok(mock.assets.has("model-backup.tflite"));
  const latest = await storage.getLatestModelMeta();
  assert.equal(latest?.version, "2.0.0");
  const bytes = await storage.getLatestModelBytes();
  assert.equal(bytes?.toString(), "tflite-v2-longer");
  const classes = await storage.getLatestClassesText();
  assert.ok(classes?.includes("c"));
  pass("github backup + latest download");
}

{
  const item = await storage.saveDataZip({
    zip: Buffer.from("PKZIPDATA"),
    device: "pixel",
    note: "batch",
  });
  assert.ok(item.id.startsWith("d_"));
  assert.ok(mock.assets.has(`data-${item.id}.zip`));
  const list = await storage.listData();
  assert.equal(list.length, 1);
  const dl = await storage.getDataZip(item.id);
  assert.equal(dl?.toString(), "PKZIPDATA");
  assert.equal(await storage.markDataConsumed(item.id), true);
  const list2 = await storage.listData();
  assert.equal(list2[0].consumed, true);
  pass("github data zip index + download + consumed");
}

{
  const links = await storage.addLinks([
    "https://example.com/a.mp4",
    "https://example.com/a.mp4",
    "https://example.com/b.mp4",
  ]);
  assert.equal(links.length, 3);
  assert.equal(links[0].id, links[1].id);
  const pending = await storage.listLinks("pending");
  assert.equal(pending.length, 2);
  const updated = await storage.updateLinkStatus({
    ids: [links[0].id],
    status: "queued",
    note: "colab",
  });
  assert.equal(updated[0].status, "queued");
  pass("github links json dedupe/status");
}

{
  const health = await storage.bridgeHealth();
  assert.equal(health.ok, true);
  assert.equal(health.storage, "github");
  assert.equal(health.model_version, "2.0.0");
  assert.equal(health.data_items, 1);
  pass("github bridgeHealth");
}

{
  await assert.rejects(
    () => storage.addLinks(["ftp://nope"]),
    /invalid url/,
  );
  pass("github rejects non-http urls");
}

console.log("OK bridge-github");
