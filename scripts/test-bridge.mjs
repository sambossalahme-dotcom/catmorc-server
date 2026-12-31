#!/usr/bin/env node
/**
 * Bridge integration tests against local Next (PGlite).
 * Uses BRIDGE_KEY_HASH_OVERRIDE so we never need the real plaintext key.
 */
import { createHash } from "node:crypto";
import { writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const base = process.env.CATMORC_BRIDGE_TEST_BASE || "http://127.0.0.1:3017";
const dummyKey = "dummy-bridge-key-for-local-tests-only";
const dummyHash = createHash("sha256").update(dummyKey).digest("hex");

function fail(msg) {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
}
function pass(msg) {
  console.log(`PASS: ${msg}`);
}

async function waitHealthy(url, attempts = 40) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await sleep(500);
  }
  fail("server did not become healthy");
}

const work = join(tmpdir(), `catmorc-bridge-test-${process.pid}`);
await rm(work, { recursive: true, force: true });
await mkdir(work, { recursive: true });
const pgliteDir = join(work, "pglite");

const env = {
  ...process.env,
  PORT: "3017",
  BRIDGE_KEY_HASH_OVERRIDE: dummyHash,
  PGLITE_DATA_DIR: pgliteDir,
  DATABASE_URL: "",
  CURSOR_APP_ID: "",
  NODE_ENV: "development",
};
const repo = new URL("..", import.meta.url).pathname;

// Prefer `next start` so we don't fight an existing `next dev` lock in this repo.
const server = spawn("npx", ["next", "start", "-H", "127.0.0.1", "-p", "3017"], {
  cwd: repo,
  env: { ...env, NODE_ENV: "production" },
  stdio: ["ignore", "pipe", "pipe"],
});
let bootLog = "";
server.stdout.on("data", (d) => {
  bootLog += d.toString();
});
server.stderr.on("data", (d) => {
  bootLog += d.toString();
});

function shutdown() {
  try {
    server.kill("SIGTERM");
  } catch {
    // ignore
  }
  try {
    server.kill("SIGKILL");
  } catch {
    // ignore
  }
}
process.on("SIGINT", () => {
  shutdown();
  process.exit(130);
});

try {
  await waitHealthy(base);
  pass("local server up");

  // Wrong / missing key → 401 (works against production hash too; here override is set but wrong key still fails)
  {
    const res = await fetch(`${base}/bridge/health`);
    if (res.status !== 401) fail(`missing key expected 401 got ${res.status}`);
    const res2 = await fetch(`${base}/bridge/health`, { headers: { "X-Bridge-Key": "not-the-dummy" } });
    if (res2.status !== 401) fail(`wrong key expected 401 got ${res2.status}`);
    pass("auth rejects missing/wrong key");
  }

  const headers = { "X-Bridge-Key": dummyKey };

  // Health empty
  {
    const res = await fetch(`${base}/bridge/health`, { headers });
    const body = await res.json();
    if (!res.ok || body.ok !== true) fail(`health ${res.status} ${JSON.stringify(body)}`);
    if (body.model_version !== null) fail(`expected null model got ${body.model_version}`);
    pass(`health empty model_version=null pending=${body.pending_links}`);
  }

  // Latest 404
  {
    const res = await fetch(`${base}/bridge/model/latest`, { headers });
    if (res.status !== 404) fail(`latest expected 404 got ${res.status}`);
    pass("model/latest 404 when empty");
  }

  // Upload model
  const modelPath = join(work, "model.tflite");
  const classesPath = join(work, "classes.txt");
  const modelBytes = Buffer.from("tflite-fake-bytes-v1");
  await writeFile(modelPath, modelBytes);
  await writeFile(classesPath, "cat\ndog\n");
  {
    const form = new FormData();
    form.append("file", new Blob([modelBytes], { type: "application/octet-stream" }), "model.tflite");
    form.append("classes", new Blob(["cat\ndog\n"], { type: "text/plain" }), "classes.txt");
    form.append("version", "1.0.0");
    form.append("notes", "unit test");
    const res = await fetch(`${base}/bridge/model`, { method: "POST", headers, body: form });
    const body = await res.json();
    if (res.status !== 201) fail(`model upload ${res.status} ${JSON.stringify(body)}`);
    if (body.version !== "1.0.0") fail(`version ${body.version}`);
    if (body.size !== modelBytes.length) fail(`size ${body.size}`);
    if (!body.sha256 || !body.model_url || !body.classes_url) fail(`meta incomplete ${JSON.stringify(body)}`);
    pass(`model upload version=${body.version} sha=${body.sha256.slice(0, 8)}…`);
  }

  // Backup: upload v2
  {
    const form = new FormData();
    form.append("file", new Blob([Buffer.from("tflite-fake-bytes-v2")], { type: "application/octet-stream" }), "model.tflite");
    form.append("classes", new Blob(["cat\ndog\nbird\n"], { type: "text/plain" }), "classes.txt");
    form.append("version", "2.0.0");
    form.append("notes", "backup previous");
    const res = await fetch(`${base}/bridge/model`, { method: "POST", headers, body: form });
    const body = await res.json();
    if (res.status !== 201 || body.version !== "2.0.0") fail(`v2 upload ${JSON.stringify(body)}`);
    pass("model v2 uploaded (previous kept as backup)");
  }

  {
    const res = await fetch(`${base}/bridge/model/latest`, { headers });
    const body = await res.json();
    if (!res.ok || body.version !== "2.0.0") fail(`latest ${JSON.stringify(body)}`);
    const file = await fetch(`${base}/bridge/model/file`, { headers });
    const buf = Buffer.from(await file.arrayBuffer());
    if (!file.ok || buf.toString() !== "tflite-fake-bytes-v2") fail(`model file mismatch`);
    const classes = await fetch(`${base}/bridge/model/classes`, { headers });
    const text = await classes.text();
    if (!classes.ok || !text.includes("bird")) fail(`classes ${text}`);
    pass("model/file + classes download");
  }

  // Data zip
  let dataId = "";
  {
    const zipBytes = Buffer.from("PK\x03\x04fake-zip-content");
    const form = new FormData();
    form.append("file", new Blob([zipBytes], { type: "application/zip" }), "dataset.zip");
    form.append("device", "pixel-test");
    form.append("note", "yolo batch");
    const res = await fetch(`${base}/bridge/data`, { method: "POST", headers, body: form });
    const body = await res.json();
    if (res.status !== 201 || !body.id) fail(`data upload ${JSON.stringify(body)}`);
    dataId = body.id;
    pass(`data upload id=${dataId}`);
  }
  {
    const res = await fetch(`${base}/bridge/data/list`, { headers });
    const body = await res.json();
    if (!Array.isArray(body) || !body.some((item) => item.id === dataId && item.consumed === false)) {
      fail(`list ${JSON.stringify(body)}`);
    }
    const dl = await fetch(`${base}/bridge/data/${dataId}`, { headers });
    if (!dl.ok) fail(`download ${dl.status}`);
    const mark = await fetch(`${base}/bridge/data/${dataId}/consumed`, { method: "POST", headers });
    const marked = await mark.json();
    if (!mark.ok || marked.consumed !== true) fail(`consumed ${JSON.stringify(marked)}`);
    pass("data list/download/consumed");
  }

  // Links
  {
    const res = await fetch(`${base}/bridge/links`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ urls: ["https://example.com/a.mp4", "https://example.com/a.mp4", "ftp://bad"] }),
    });
    // ftp should 400 — send only valid then dedupe
  }
  {
    const bad = await fetch(`${base}/bridge/links`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ urls: ["ftp://bad"] }),
    });
    if (bad.status !== 400) fail(`ftp expected 400 got ${bad.status}`);
    const res = await fetch(`${base}/bridge/links`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ urls: ["https://example.com/a.mp4", "https://example.com/a.mp4", "https://example.com/b.mp4"] }),
    });
    const body = await res.json();
    if (res.status !== 201 || body.links.length !== 3) fail(`links add ${JSON.stringify(body)}`);
    // dedupe: first two same url → same id
    if (body.links[0].id !== body.links[1].id) fail(`dedupe failed`);
    const list = await (await fetch(`${base}/bridge/links?status=pending`, { headers })).json();
    if (!Array.isArray(list) || list.length < 2) fail(`pending list ${JSON.stringify(list)}`);
    const ids = [body.links[0].id, body.links[2].id];
    const upd = await fetch(`${base}/bridge/links/status`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ ids, status: "queued", note: "colab" }),
    });
    const updated = await upd.json();
    if (!upd.ok || !updated.links.every((l) => l.status === "queued")) fail(`status ${JSON.stringify(updated)}`);
    pass("links add/dedupe/list/status");
  }

  {
    const res = await fetch(`${base}/bridge/health`, { headers });
    const body = await res.json();
    if (body.model_version !== "2.0.0" || body.data_items < 1) fail(`health final ${JSON.stringify(body)}`);
    pass(`health model_version=${body.model_version} data_items=${body.data_items}`);
  }

  console.log("OK bridge");
  shutdown();
  await sleep(300);
  process.exit(0);
} catch (error) {
  console.error(bootLog.slice(-4000));
  shutdown();
  fail(error instanceof Error ? error.message : String(error));
}
