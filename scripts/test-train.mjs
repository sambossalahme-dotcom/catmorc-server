/** Unit and route tests for training links. All storage is mocked; no network. */
import assert from "node:assert/strict";
import vm from "node:vm";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temp = await mkdtemp(join(tmpdir(), "catmorc-train-"));
const bridgeKey = randomBytes(16).toString("hex");
const testPassword = randomBytes(12).toString("hex");
Object.assign(process.env, {
  STORAGE: "github",
  GITHUB_TOKEN: "test-token",
  STORE_REPO: "owner/catmorc-store",
  STORE_BRANCH: "main",
  BRIDGE_KEY_HASH_OVERRIDE: createHash("sha256").update(bridgeKey).digest("hex"),
  DATABASE_URL: "",
  CURSOR_APP_ID: "",
  PGLITE_DATA_DIR: temp,
});
delete process.env.TRAIN_PASSWORD;

let stored = { links: [] };
let version = 0;
let writes = 0;
let conflictNext = false;

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  assert.equal(url, "https://api.github.com/repos/owner/catmorc-store/contents/store/links.json");
  const method = (init.method || "GET").toUpperCase();
  if (method === "GET") {
    if (!version) return Response.json({}, { status: 404 });
    return Response.json({
      sha: String(version),
      content: Buffer.from(JSON.stringify(stored)).toString("base64"),
    });
  }
  assert.equal(method, "PUT");
  const body = JSON.parse(String(init.body));
  if (conflictNext) {
    conflictNext = false;
    stored.links.push({
      id: "external", url: "https://youtu.be/externVid01", status: "done", note: "",
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    });
    version++;
    return Response.json({ message: "conflict" }, { status: 409 });
  }
  if (version) assert.equal(body.sha, String(version));
  stored = JSON.parse(Buffer.from(body.content, "base64").toString("utf8"));
  version++;
  writes++;
  return Response.json({ ok: true }, { status: 200 });
};

const { linkKey } = await import("../lib/bridge-links.ts");
const bridge = await import("../app/bridge/links/route.ts");
const bridgeStatus = await import("../app/bridge/links/status/route.ts");
const train = await import("../app/train/api/links/route.ts");
const login = await import("../app/train/api/login/route.ts");
const retry = await import("../app/train/api/retry/route.ts");
const page = await import("../app/train/route.ts");
const auth = await import("../lib/train-auth.ts");

function req(path, body, headers = {}) {
  return new Request("https://catmorc.test" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const bk = { "x-bridge-key": bridgeKey };
async function add(urls, target = bridge, headers = bk) {
  const res = await target.POST(req("/bridge/links", { urls }, headers));
  return { res, data: await res.json() };
}
async function setStatus(id, status, note = "") {
  const res = await bridgeStatus.POST(req("/bridge/links/status", { ids: [id], status, note }, bk));
  assert.equal(res.status, 200);
}
function pass(s) { console.log("PASS " + s); }

try {
  const id = "dQw4w9WgXcQ";
  const variants = [
    "https://youtu.be/" + id,
    "https://www.youtube.com/watch?v=" + id,
    "https://youtube.com/shorts/" + id + "/",
    "https://m.youtube.com/watch?feature=share&v=" + id + "&t=20",
    "https://youtu.be/" + id + "?si=abc",
    "https://www.youtube.com/embed/" + id,
    "https://www.youtube.com/live/" + id,
  ];
  for (const v of variants) assert.equal(linkKey(v), "youtube:video:" + id, v);
  assert.equal(
    linkKey("https://www.youtube.com/playlist?list=PL123"),
    linkKey("https://m.youtube.com/watch?v=" + id + "&list=PL123&index=2"),
  );
  assert.notEqual(linkKey("https://www.youtube.com/playlist?list=PL123"), linkKey(variants[0]));
  assert.equal(linkKey("HTTP://WWW.Example.COM/video/"), linkKey("https://example.com/video"));
  assert.equal(linkKey("http://example.com/"), linkKey("https://example.com"));
  assert.notEqual(linkKey("https://example.com/a?x=1"), linkKey("https://example.com/a?x=2"));
  assert.notEqual(linkKey("https://youtube.com.evil.test/watch?v=" + id), linkKey(variants[0]));
  pass("URL normalization");

  let r = await page.GET(req("/train"));
  let html = await r.text();
  assert.match(html, /<html lang="ar" dir="rtl">/);
  assert.match(html, /<section id="unset"><p>لم تُضبط كلمة السر بعد/);
  r = await train.POST(req("/train/api/links", { urls: [variants[0]] }, bk));
  assert.equal(r.status, 503);
  r = await login.POST(req("/train/api/login", { password: testPassword }));
  assert.equal(r.status, 503);
  assert.equal(stored.links.length, 0);
  pass("unset password blocks training page");

  let a = await add([variants[0], variants[1]]);
  assert.equal(a.res.status, 201);
  assert.equal(a.data.links.length, 2);
  assert.equal(a.data.links[0].id, a.data.links[1].id);
  assert.deepEqual(a.data.results.map((x) => x.added), [true, false]);
  assert.equal(a.data.results[1].message, "هذا الفيديو موجود وينتظر التدريب");
  const linkId = a.data.links[0].id;
  const before = writes;
  for (const status of ["pending", "queued", "training", "done", "failed"]) {
    if (status !== "pending") await setStatus(linkId, status, status === "failed" ? "download failed" : "");
    a = await add([variants[2]]);
    assert.equal(a.res.status, 201);
    assert.equal(a.data.results[0].duplicate, true);
    const expected = status === "done" ? "تم استعمال هذا الفيديو سابقًا"
      : status === "failed" ? "هذا الفيديو فشل سابقًا: download failed"
      : "هذا الفيديو موجود وينتظر التدريب";
    assert.equal(a.data.results[0].message, expected);
  }
  assert.equal(writes, before + 4, "duplicate-only requests do not write");
  a = await add(["https://example.com/new.mp4", "ftp://bad"]);
  assert.equal(a.res.status, 400);
  a = await add(["https://www.youtube.com/playlist?list=PL123", "https://m.youtube.com/playlist?list=PL123&si=x"]);
  assert.deepEqual(a.data.results.map((x) => x.added), [true, false]);
  pass("bridge deduplication across all statuses and backwards-compatible responses");

  const parallel = await Promise.all([
    add(["https://youtu.be/parallel001"]),
    add(["https://www.youtube.com/shorts/parallel001"]),
  ]);
  assert.equal(parallel.filter((x) => x.data.results[0].added).length, 1);
  conflictNext = true;
  a = await add(["https://www.youtube.com/watch?v=externVid01"]);
  assert.equal(a.data.results[0].message, "تم استعمال هذا الفيديو سابقًا");
  pass("concurrent requests and storage conflicts");

  process.env.TRAIN_PASSWORD = testPassword;
  assert.equal((await train.GET(req("/train/api/links"))).status, 401);
  assert.equal((await train.GET(req("/train/api/links", undefined, bk))).status, 200);
  const ip = { "x-forwarded-for": "192.0.2.1" };
  r = await login.POST(req("/train/api/login", { password: "wrong" }, ip));
  assert.equal(r.status, 401);
  r = await login.POST(req("/train/api/login", { password: testPassword }, ip));
  assert.equal(r.status, 200);
  const setCookie = r.headers.get("set-cookie");
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Max-Age=15552000/);
  const cookie = setCookie.split(";")[0];
  const ck = { cookie, origin: "https://catmorc.test" };
  assert.equal(auth.hasTrainSession(req("/train", undefined, ck)), true);
  assert.equal(auth.hasTrainSession(req("/train", undefined, ck), Date.now() + 181 * 86400_000), false);
  assert.equal(auth.hasTrainSession(req("/train", undefined, { cookie: cookie + "x" })), false);
  process.env.TRAIN_PASSWORD = testPassword + "changed";
  assert.equal(auth.hasTrainSession(req("/train", undefined, ck)), false);
  process.env.TRAIN_PASSWORD = testPassword;

  a = await add(["https://example.com/page-video/", "not-a-link", variants[3]], train, ck);
  assert.equal(a.res.status, 200);
  assert.deepEqual(a.data.results.map((x) => x.status), ["pending", "invalid", "failed"]);
  a = await add(["https://example.com/csrf"], train, { cookie, origin: "https://evil.test" });
  assert.equal(a.res.status, 403);

  r = await retry.POST(req("/train/api/retry", { id: linkId }, ck));
  assert.equal(r.status, 200);
  assert.equal((await r.json()).result.added, true);
  assert.equal(stored.links.find((l) => l.id === linkId).status, "pending");
  r = await retry.POST(req("/train/api/retry", { id: linkId }, bk));
  assert.equal((await r.json()).result.duplicate, true);

  r = await train.GET(req("/train/api/links", undefined, ck));
  const list = await r.json();
  assert.equal(list.summary.total, stored.links.length);
  assert.equal(list.links[0].url, "https://example.com/page-video/");
  html = await (await page.GET(req("/train", undefined, ck))).text();
  assert.match(html, /<div id="content">/);
  const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
  assert.ok(script, "page has a closed script");
  new vm.Script(script[1]);
  pass("page login, signed sessions, CSRF protection and explicit retry");

  const badIp = { "x-forwarded-for": "192.0.2.2" };
  for (let i = 0; i < 5; i++) {
    r = await login.POST(req("/train/api/login", { password: "wrong" }, badIp));
    assert.equal(r.status, 401);
  }
  r = await login.POST(req("/train/api/login", { password: testPassword }, badIp));
  assert.equal(r.status, 429);
  assert.ok(r.headers.get("retry-after"));
  pass("wrong-password rate limit");

  const { createPostgresStorage } = await import("../lib/bridge-storage-postgres.ts");
  const pg = createPostgresStorage();
  const pgResults = await Promise.all(variants.slice(0, 3).map((v) => pg.addLinksDetailed([v])));
  assert.equal(pgResults.filter((x) => x.results[0].added).length, 1);
  const pgId = (await pg.listLinks("all"))[0].id;
  await pg.updateLinkStatus({ ids: [pgId], status: "failed", note: "pg failure" });
  assert.equal((await pg.addLinksDetailed([variants[0]])).results[0].message, "هذا الفيديو فشل سابقًا: pg failure");
  assert.equal((await pg.retryLink(pgId)).added, true);
  await pg.updateLinkStatus({ ids: [pgId], status: "done" });
  assert.equal((await pg.addLinksDetailed([variants[0]])).results[0].message, "تم استعمال هذا الفيديو سابقًا");
  pass("postgres deduplication and retry");
  console.log("OK train");
} finally {
  await globalThis.dbLocal?.then((db) => db.close()).catch(() => {});
  await rm(temp, { recursive: true, force: true });
}
