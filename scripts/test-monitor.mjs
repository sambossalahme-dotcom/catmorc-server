import { deflateSync } from "node:zlib";

const base = process.env.CATMORC_TEST_BASE || "http://127.0.0.1:3000";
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

function pngDataUrl(width, height) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const i = row + 1 + x * 4;
      raw[i] = 190;
      raw[i + 1] = 70;
      raw[i + 2] = 40;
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

async function main() {
  const locked = await fetch(`${base}/api/setup/reports`);
  if (locked.status !== 401) fail(`locked reports ${locked.status}`);
  const old = await fetch(`${base}/v1/catmorc/monitor`, { headers: { "x-monitor-token": "anything" } });
  if (old.status !== 404) fail(`public monitor ${old.status}`);
  pass("reports stay closed until the setup page is unlocked");

  const unlock = await fetch(`${base}/api/setup/unlock`, {
    method: "POST",
    headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ password }),
  });
  const cookie = unlock.headers.get("set-cookie") || "";
  const unlocked = await unlock.json();
  if (!unlocked.apiKey || !cookie) fail("unlock");

  const tools = [
    { type: "function", function: { name: "screenshot", description: "Capture the phone screen", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "tap", description: "Tap the screen", parameters: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"] } } },
  ];
  const user = { role: "user", content: `خطة هاتف تقرير ${Date.now()}` };
  const first = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${unlocked.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "catmorc-1.0", messages: [user], tools }),
  });
  const firstBody = await first.json();
  const call = firstBody.choices?.[0]?.message?.tool_calls?.[0];
  if (call?.function?.name !== "screenshot") fail(`capture ${call?.function?.name}`);

  const image = pngDataUrl(64, 32);
  const second = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${unlocked.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "catmorc-1.0",
      messages: [user, { role: "assistant", content: null, tool_calls: [call] }, { role: "tool", tool_call_id: call.id, content: `${image}\ndevice:1600x720` }],
      tools,
    }),
  });
  const secondBody = await second.json();
  if (second.status !== 200 || !secondBody.choices?.[0]?.message) fail("chat reply changed");
  pass("chat reply still returned");

  await new Promise((resolve) => setTimeout(resolve, 800));
  const listed = await fetch(`${base}/api/setup/reports?limit=5`, { headers: { cookie } });
  const listBody = await listed.json();
  if (listed.status !== 200 || !Array.isArray(listBody.entries) || listBody.entries.length === 0) fail("reports list");
  const entry = listBody.entries.find((item) => Array.isArray(item.request?.images) && item.request.images.length > 0);
  if (!entry) fail("report missed the exchange");
  const imageInfo = entry.request?.images?.[0];
  if (!imageInfo || imageInfo.width !== 64 || imageInfo.height !== 32 || !imageInfo.thumb) fail(`image capture ${JSON.stringify({ width: imageInfo?.width, height: imageInfo?.height })}`);
  if (!entry.trace?.geometry || entry.trace.geometry.device_source !== "metadata") fail("geometry missing");
  if (!entry.trace?.decision) fail("decision missing");
  const dumped = JSON.stringify(entry);
  if (dumped.includes(unlocked.apiKey) || dumped.includes("mock-gemini-key")) fail("secret leaked");
  pass(`report captured ${imageInfo.width}x${imageInfo.height} and the tap reason`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
