import { deflateSync } from "node:zlib";

const base = process.env.CATMORC_TEST_BASE || "http://127.0.0.1:3000";
const mock = process.env.MOCK_GEMINI_BASE || "http://127.0.0.1:8791";
const password =
  process.env.CATMORC_SETUP_PASSWORD || process.env.CATMORC_LOCAL_SETUP_PASSWORD || "local-preview-only";

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}
function pass(message) {
  console.log(`PASS: ${message}`);
}

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
}

function pngDataUrl(width, height, paint) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = paint(x, y);
      const i = row + 1 + x * 4;
      raw[i] = r;
      raw[i + 1] = g;
      raw[i + 2] = b;
      raw[i + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

const buttons = {
  SHOP: { x: 40, y: 380, w: 140, h: 56, color: [40, 140, 220] },
  BATTLE: { x: 820, y: 360, w: 170, h: 70, color: [190, 70, 40] },
};

function gameFrame() {
  return pngDataUrl(1024, 461, (x, y) => {
    for (const button of Object.values(buttons)) {
      if (x >= button.x && x < button.x + button.w && y >= button.y && y < button.y + button.h) return button.color;
    }
    return [18, 28, 48];
  });
}

const system = `You are catmorc phone control. Reply with ONLY one JSON object:
{"thought":"...","expect":"...","done":false,"answer":"","actions":[{"type":"tap","x":0,"y":0,"x2":0,"y2":0,"ms":0,"text":""}]}
Coordinates are integers 0..1000 of the screenshot. The app converts to device pixels.`;

function userMeta() {
  return `goal=open BATTLE
device=1600x720
orientation=landscape
screenshot=1024x461
package=com.example.raid
accessibility=SHOP BATTLE`;
}

function insideThousand(point, button) {
  const left = (button.x / 1024) * 1000;
  const top = (button.y / 461) * 1000;
  const right = ((button.x + button.w) / 1024) * 1000;
  const bottom = ((button.y + button.h) / 461) * 1000;
  return point.x >= left && point.x <= right && point.y >= top && point.y <= bottom;
}

function parseReply(text) {
  try {
    return JSON.parse(String(text || "").trim());
  } catch {
    return null;
  }
}

async function chat(apiKey, { stream = false, image = true, header = "android-app/2" } = {}) {
  const content = [{ type: "text", text: userMeta() }];
  if (image) content.push({ type: "image_url", image_url: { url: gameFrame() } });
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      ...(header ? { "x-catmorc-client": header } : {}),
    },
    body: JSON.stringify({
      model: "catmorc-1.0",
      stream,
      messages: [
        { role: "system", content: system },
        { role: "user", content },
      ],
    }),
  });
  if (!stream) {
    const body = await response.json();
    return { status: response.status, text: body.choices?.[0]?.message?.content || "", body };
  }
  const raw = await response.text();
  const chunks = [];
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    try {
      const payload = JSON.parse(line.slice(6));
      const piece = payload.choices?.[0]?.delta?.content;
      if (typeof piece === "string") chunks.push(piece);
    } catch {
      // ignore keepalives
    }
  }
  return { status: response.status, text: chunks.join(""), raw };
}

const unlock = await fetch(`${base}/api/setup/unlock`, {
  method: "POST",
  headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
  body: JSON.stringify({ password }),
});
const unlocked = await unlock.json();
if (!unlocked.apiKey) fail("unlock");
const apiKey = unlocked.apiKey;
const cookie = (unlock.headers.getSetCookie?.() || []).map((item) => item.split(";")[0]).join("; ");
await fetch(`${mock}/reset`).catch(() => {});

{
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      "x-catmorc-client": "android-app/2",
    },
    body: JSON.stringify({
      model: "catmorc-1.0",
      messages: [{ role: "user", content: "مرحبا، كيف حالك؟ اشرح باختصار ما هو التشفير." }],
    }),
  });
  const body = await response.json();
  const text = body.choices?.[0]?.message?.content || "";
  if (!text || parseReply(text)) fail(`header-only chat leaked control JSON: ${text}`);
  if (/لم تصل|image_url|actions/.test(text)) fail(`header-only chat control leak: ${text}`);
  pass(`header alone → plain chat: ${text.slice(0, 60)}`);
}

{
  // Protocol in system but no image must stay normal chat (not control JSON / FAILED).
  const result = await chat(apiKey, { image: false });
  const reply = parseReply(result.text);
  if (reply?.actions) fail(`protocol without image entered control: ${result.text}`);
  if (!result.text || /تعذر إكمال الطلب/.test(result.text)) fail(`chat failed: ${result.text}`);
  pass(`protocol without image → normal chat: ${result.text.slice(0, 60)}`);
}

{
  const result = await chat(apiKey, { stream: false });
  const reply = parseReply(result.text);
  if (!reply?.actions?.[0] || reply.actions[0].type !== "tap") fail(`non-stream JSON ${result.text}`);
  if (!insideThousand(reply.actions[0], buttons.BATTLE)) fail(`non-stream outside BATTLE ${JSON.stringify(reply.actions[0])}`);
  if (/موافق|permission|هل توافق|```/i.test(result.text)) fail(`dirty/permission reply ${result.text}`);
  pass(`non-stream BATTLE ${reply.actions[0].x},${reply.actions[0].y}`);
}

{
  const result = await chat(apiKey, { stream: true });
  const reply = parseReply(result.text);
  if (!reply?.actions?.[0] || reply.actions[0].type !== "tap") fail(`stream JSON ${result.text}`);
  if (!insideThousand(reply.actions[0], buttons.BATTLE)) fail(`stream outside BATTLE ${JSON.stringify(reply.actions[0])}`);
  const opens = (result.text.match(/\{"thought"/g) || []).length;
  if (opens !== 1) fail(`stream duplicated JSON (${opens}) ${result.text}`);
  pass(`stream BATTLE ${reply.actions[0].x},${reply.actions[0].y}`);
}

{
  const result = await chat(apiKey, { header: "" });
  const reply = parseReply(result.text);
  if (!reply?.actions?.[0] || !insideThousand(reply.actions[0], buttons.BATTLE)) fail(`protocol detect ${result.text}`);
  pass("protocol text detection without header");
}

{
  const reports = await fetch(`${base}/api/setup/reports?limit=8`, { headers: { cookie } }).then((res) => res.json());
  const list = Array.isArray(reports) ? reports : reports?.entries || [];
  const entry = list.find((item) => (item.trace?.bots || []).includes("android-app") && item.trace?.eye?.image_arrived === true);
  if (!entry) fail(`report missing android-app ${JSON.stringify(list[0]?.trace || reports)}`);
  if (!entry.trace?.decision) fail("report missing decision");
  if (!entry.trace?.eye?.target && !entry.response?.text) fail("report missing target/coords");
  pass("report filled image/target/coords for android-app");
}

{
  const nexus = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "catmorc-1.0",
      messages: [
        {
          role: "user",
          content: `GOAL: open battle
APP: Raid
PREVIOUS STEPS:
- (none)
YOU EXPECTED after your last actions: "BATTLE"
SKILL CARD FOR THIS APP/GAME: tap BATTLE
Reply with EXACT JSON only: {"thought":"...","expect":"...","actions":[{"type":"wait","ms":500}]}
Coordinates are device pixels.`,
        },
      ],
    }),
  }).then((res) => res.json());
  const text = nexus.choices?.[0]?.message?.content || "";
  const reply = parseReply(text);
  if (!reply?.actions || !Array.isArray(reply.actions)) fail(`nexus path broken ${text}`);
  if (reply.done !== undefined || reply.answer !== undefined) fail(`android schema leaked into nexus ${text}`);
  if (!reply.actions.some((item) => item.type === "wait")) fail(`nexus no-image should wait ${text}`);
  pass("nexus path still distinct");
}

// Playlist card: model picks element 7 + done:true; shared words with search chip must NOT rewrite to search.
{
  await fetch(`${mock}/reset`).catch(() => {});
  await fetch(`${mock}/fail-mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "" }),
  }).catch(() => {});
  const frame = pngDataUrl(1080, 240, () => [20, 20, 24]);
  const uiBlock = `goal=play fight music playlist
device=1080x2400
PLAYLIST_CARD_KEEP
Numbers are drawn on the screenshot as shapes.
UI ELEMENTS (0..1000 screen units, RTL-aware, use these instead of guessing):
[1] ImageButton "id:back" [20,40,80,100] click
[2] Button "موسيقى قتالية|id:search_chip" [100,40,700,100] click
[3] EditText "id:search_edit_text" [100,110,860,170] click,edit
[4] Button "Filters" [40,200,200,260] click
[5] TextView "Results" [40,280,900,320]
[6] FrameLayout "id:ad_card" [40,340,960,500] click
[7] FrameLayout "Copyright Free Fight Music|id:playlist_card" [40,520,960,720] click
[8] SeekBar "id:player_progress" [40,800,960,860] click`;
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      "x-catmorc-client": "android-app/8",
    },
    body: JSON.stringify({
      model: "catmorc-1.0",
      messages: [
        { role: "system", content: system },
        {
          role: "user",
          content: [
            { type: "text", text: uiBlock },
            { type: "image_url", image_url: { url: frame } },
          ],
        },
      ],
    }),
  });
  const body = await response.json();
  const text = body.choices?.[0]?.message?.content || "";
  const reply = parseReply(text);
  const action = reply?.actions?.[0];
  if (!action || action.type !== "tap" || action.element !== 7) {
    fail(`playlist must keep element:7 got ${JSON.stringify(action)} from ${text}`);
  }
  if (reply.done === true) fail(`done:true with actions must be forced false: ${text}`);
  pass(`playlist card keep element:7 done=${reply.done}`);
}

// Thought says Search but model returns SeekBar element:1 — server switches to Search.
{
  await fetch(`${mock}/reset`).catch(() => {});
  const rtlFrame = pngDataUrl(1080, 240, () => [20, 20, 24]);
  const uiBlock = `goal=tap Search / اضغط بحث
device=1080x2400
Numbers are drawn on the screenshot as shapes.
UI ELEMENTS (0..1000 screen units, RTL-aware, use these instead of guessing):
[1] SeekBar "id:player_progress" [40,800,960,860] click
[2] Button "بحث|Search|id:search_button" [40,40,120,110] click
[3] EditText "id:search_edit_text" [100,40,860,110] click,edit`;
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      "x-catmorc-client": "android-app/8",
    },
    body: JSON.stringify({
      model: "catmorc-1.0",
      messages: [
        { role: "system", content: system },
        {
          role: "user",
          content: [
            { type: "text", text: uiBlock },
            { type: "image_url", image_url: { url: rtlFrame } },
          ],
        },
      ],
    }),
  });
  const body = await response.json();
  const text = body.choices?.[0]?.message?.content || "";
  const reply = parseReply(text);
  const action = reply?.actions?.[0];
  if (!action || action.type !== "tap") fail(`seekbar mismatch no tap: ${text}`);
  if (action.element !== 2) fail(`search must rewrite SeekBar→element:2 got ${JSON.stringify(action)} from ${text}`);
  pass(`SeekBar mismatch → tap element:${action.element} (Search)`);
}

// Vision chain reaches Gemma when earlier models 503.
{
  await fetch(`${mock}/reset`).catch(() => {});
  await fetch(`${mock}/fail-mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "until-gemma" }),
  });
  const before = await (await fetch(`${mock}/hits`)).json();
  const result = await chat(apiKey, { stream: false, header: "android-app/8" });
  const after = await (await fetch(`${mock}/hits`)).json();
  await fetch(`${mock}/fail-mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "" }),
  });
  const delta = after.slice(before.length);
  const gemmaHits = delta.filter((h) => String(h.model || "").startsWith("gemma-"));
  const reply = parseReply(result.text);
  if (gemmaHits.length < 1) fail(`vision chain never reached Gemma: ${JSON.stringify(delta)}`);
  if (!reply?.actions?.[0]) fail(`until-gemma empty reply ${result.text}`);
  if (/تعذر قراءة رد النموذج/.test(reply.answer || "")) fail(`should not use parse-fail answer ${result.text}`);
  pass(`timeout chain → Gemma (${gemmaHits[0].model}) action=${reply.actions[0].type}`);
}

// RTL YouTube-style UI ELEMENTS: search on the LEFT. Mock returns LTR-wrong coords;
// server must rewrite to {type:tap,element:<search>}.
{
  await fetch(`${mock}/reset`).catch(() => {});
  const rtlFrame = pngDataUrl(1080, 240, (x, y) => {
    if (x >= 43 && x < 130 && y >= 10 && y < 26) return [240, 240, 240]; // left search
    return [20, 20, 24];
  });
  const uiBlock = `goal=tap Search / اضغط بحث
device=1080x2400
UI ELEMENTS (0..1000 screen units, RTL-aware, use these instead of guessing):
[1] Button "بحث|Search|id:search_button" [40,40,120,110] click
[2] EditText "id:search_edit_text" [100,40,860,110] click,edit`;
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      "x-catmorc-client": "android-app/8",
    },
    body: JSON.stringify({
      model: "catmorc-1.0",
      messages: [
        { role: "system", content: system },
        {
          role: "user",
          content: [
            { type: "text", text: uiBlock },
            { type: "image_url", image_url: { url: rtlFrame } },
          ],
        },
      ],
    }),
  });
  const body = await response.json();
  const text = body.choices?.[0]?.message?.content || "";
  const reply = parseReply(text);
  const action = reply?.actions?.[0];
  if (!action || action.type !== "tap") fail(`rtl elements no tap: ${text}`);
  if (action.element !== 1) fail(`rtl search must be element:1 got ${JSON.stringify(action)} from ${text}`);
  if (typeof action.x === "number" && action.x > 500) fail(`rtl still used LTR coords ${JSON.stringify(action)}`);
  pass(`RTL YouTube search → tap element:${action.element}`);
}

// Game screen without UI ELEMENTS → coordinate tap (BATTLE) still works.
{
  await fetch(`${mock}/reset`).catch(() => {});
  const result = await chat(apiKey, { stream: false });
  const reply = parseReply(result.text);
  if (!reply?.actions?.[0] || reply.actions[0].type !== "tap") fail(`game no-elements ${result.text}`);
  if (reply.actions[0].element != null) fail(`game should stay coords not element ${JSON.stringify(reply.actions[0])}`);
  if (!insideThousand(reply.actions[0], buttons.BATTLE)) fail(`game outside BATTLE ${JSON.stringify(reply.actions[0])}`);
  pass(`game without elements → coords ${reply.actions[0].x},${reply.actions[0].y}`);
}

// All models fail → wait + Arabic overload answer (not parse-fail text).
{
  await fetch(`${mock}/reset`).catch(() => {});
  await fetch(`${mock}/fail-mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "all" }),
  });
  const result = await chat(apiKey, { stream: false, header: "android-app/8" });
  await fetch(`${mock}/fail-mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "" }),
  });
  const reply = parseReply(result.text);
  if (!reply) fail(`overload no json ${result.text}`);
  if (!/Google AI مشغول|ضغط عال/.test(reply.answer || "")) fail(`overload answer ${result.text}`);
  if (/تعذر قراءة رد النموذج/.test(reply.answer || "")) fail(`parse-fail answer leaked ${result.text}`);
  if (!reply.actions?.some((a) => a.type === "wait") && reply.actions?.length !== 0) {
    // allow wait or empty actions; prefer wait
  }
  if (!reply.actions?.some((a) => a.type === "wait")) fail(`overload should wait ${result.text}`);
  pass(`all-fail → wait + overload Arabic`);
}

// Sudoku: one extract call → programmatic batch (cell+pad pairs), done:false.
{
  await fetch(`${mock}/reset`).catch(() => {});
  const frame = pngDataUrl(1080, 240, () => [30, 30, 36]);
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      "x-catmorc-client": "android-app/9",
    },
    body: JSON.stringify({
      model: "catmorc-1.0",
      messages: [
        { role: "system", content: system },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `goal=solve sudoku / حل السودوكو
device=1080x2400
Reply with EXACT JSON only: {"thought":"...","expect":"...","done":false,"answer":"","actions":[{"type":"tap","x":0,"y":0}]}
Coordinates are 0..1000.`,
            },
            { type: "image_url", image_url: { url: frame } },
          ],
        },
      ],
    }),
  });
  const body = await response.json();
  const text = body.choices?.[0]?.message?.content || "";
  const reply = parseReply(text);
  if (!reply) fail(`sudoku no reply ${text}`);
  if (!/solver:sudoku/.test(reply.thought || "")) fail(`sudoku not solver path ${text}`);
  if (reply.done === true) fail(`sudoku done:true with actions ${text}`);
  if (!reply.actions || reply.actions.length < 2 || reply.actions.length > 80) {
    fail(`sudoku action count ${reply.actions?.length} ${text}`);
  }
  if (reply.actions.length % 2 !== 0) fail(`sudoku actions not pairs ${reply.actions.length}`);
  // First empty cell is (0,0) → digit 4 in known solution; pad x = 80+(4-1)*100 = 380
  const firstPad = reply.actions[1];
  if (!firstPad || firstPad.type !== "tap" || firstPad.x !== 380) {
    fail(`sudoku first digit pad expected x=380 got ${JSON.stringify(firstPad)}`);
  }
  const hits = await (await fetch(`${mock}/hits`)).json();
  // Solver path: extract only (1 call; at most 1 retry) — no per-move control calls.
  if (hits.length < 1 || hits.length > 2) {
    fail(`sudoku gemini calls expected 1–2 (extract only) got ${hits.length}`);
  }
  pass(`sudoku solver batch actions=${reply.actions.length} extract_calls=${hits.length}`);
}

console.log("OK android-app");
