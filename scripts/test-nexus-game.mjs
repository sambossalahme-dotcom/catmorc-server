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

function nexusPrompt({ previous = "", unitsLine = "Coordinates are device pixels." } = {}) {
  return `GOAL: افتح BATTLE في Raid
APP: Raid
PREVIOUS STEPS:
${previous || "- (none)"}
YOU EXPECTED after your last actions: "BATTLE"
SKILL CARD FOR THIS APP/GAME:
Tap BATTLE to start. Allowed actions: tap, swipe, long_press, type, wait.
Reply with EXACT JSON only: {"thought":"...","expect":"...","actions":[{"type":"tap","x":0,"y":0}]}
${unitsLine}
device: 1600x720`;
}

async function chat(apiKey, messages) {
  const started = Date.now();
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model: "catmorc", messages, stream: false }),
  });
  const ms = Date.now() - started;
  const body = await response.json();
  const text = body.choices?.[0]?.message?.content || "";
  return { status: response.status, text, ms, body };
}

function parseReply(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function insideDevicePixels(point, button) {
  const scaleX = 1600 / 1024;
  const scaleY = 720 / 461;
  const left = button.x * scaleX;
  const top = button.y * scaleY;
  const right = (button.x + button.w) * scaleX;
  const bottom = (button.y + button.h) * scaleY;
  return point.x >= left && point.x <= right && point.y >= top && point.y <= bottom;
}

function insideThousand(point, button) {
  const scaleX = 1600 / 1024;
  const scaleY = 720 / 461;
  const left = ((button.x * scaleX) / 1600) * 1000;
  const top = ((button.y * scaleY) / 720) * 1000;
  const right = (((button.x + button.w) * scaleX) / 1600) * 1000;
  const bottom = (((button.y + button.h) * scaleY) / 720) * 1000;
  return point.x >= left && point.x <= right && point.y >= top && point.y <= bottom;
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
  const result = await chat(apiKey, [{ role: "user", content: nexusPrompt() }]);
  const reply = parseReply(result.text);
  if (result.status !== 200 || !reply) fail(`no-image JSON ${result.status} ${result.text}`);
  if (!Array.isArray(reply.actions)) fail(`no-image actions ${result.text}`);
  const wait = reply.actions.find((item) => item.type === "wait") || reply.actions[0];
  if (wait && wait.type === "tap") fail(`blind tap without image ${result.text}`);
  if (!/لقطة|screenshot|screen/i.test(reply.thought || "")) fail(`no-image thought ${result.text}`);
  pass(`no image → safe ${wait?.type || "empty"} (${result.ms}ms)`);
}

{
  const image = gameFrame();
  const result = await chat(apiKey, [
    {
      role: "user",
      content: [
        { type: "text", text: nexusPrompt({ unitsLine: "Coordinates are device pixels." }) },
        { type: "image_url", image_url: { url: image } },
      ],
    },
  ]);
  const reply = parseReply(result.text);
  if (!reply?.actions?.[0]) fail(`with-image JSON ${result.text}`);
  const action = reply.actions[0];
  if (action.type !== "tap") fail(`expected tap ${result.text}`);
  if (!insideDevicePixels(action, buttons.BATTLE)) fail(`tap outside BATTLE ${JSON.stringify(action)}`);
  pass(`pixels BATTLE tap ${action.x},${action.y} (${result.ms}ms)`);

  const cached = await chat(apiKey, [
    {
      role: "user",
      content: [
        { type: "text", text: nexusPrompt({ unitsLine: "Coordinates are device pixels." }) },
        { type: "image_url", image_url: { url: image } },
      ],
    },
  ]);
  const cachedReply = parseReply(cached.text);
  const cachedAction = cachedReply?.actions?.[0];
  if (!cachedAction || !insideDevicePixels(cachedAction, buttons.BATTLE)) fail(`cached tap ${cached.text}`);
  if (cached.ms >= 150) fail(`cached eye+hands too slow ${cached.ms}ms`);
  pass(`cached screen ${cached.ms}ms < 150ms`);
}

{
  const image = gameFrame();
  const result = await chat(apiKey, [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: nexusPrompt({
            unitsLine: "Use normalized 0-1000 coordinates.",
            previous: "- خطوة 1: نقر على (500, 500) → الشاشة لم تتغير",
          }),
        },
        { type: "image_url", image_url: { url: image } },
      ],
    },
  ]);
  const reply = parseReply(result.text);
  const action = reply?.actions?.[0];
  if (!action || action.type !== "tap") fail(`thousand JSON ${result.text}`);
  if (Math.abs(action.x - 500) < 40 && Math.abs(action.y - 500) < 40) fail(`repeated failed point ${JSON.stringify(action)}`);
  if (!insideThousand(action, buttons.BATTLE)) fail(`thousand outside BATTLE ${JSON.stringify(action)}`);
  pass(`0-1000 BATTLE tap ${action.x},${action.y} avoided failed (500,500)`);
}

{
  const reports = await fetch(`${base}/api/setup/reports?limit=8`, { headers: { cookie } }).then((res) => res.json());
  const list = Array.isArray(reports) ? reports : reports?.entries || [];
  const withImage = list.find((item) => (item.trace?.bots || []).includes("nexus-game") && (item.trace?.eye?.image_arrived === true || String(item.trace?.geometry?.shot || "").includes("1024")));
  if (!withImage) fail(`report without image/geometry ${JSON.stringify(list[0]?.trace || reports)}`);
  if (!withImage.trace?.decision) fail("report missing decision/why");
  pass(`report filled why/geometry/eye for nexus path`);
}

console.log("OK nexus-game");
