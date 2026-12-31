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

function circleFrame(cx, cy, radius = 36) {
  return pngDataUrl(720, 1600, (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    if (dx * dx + dy * dy <= radius * radius) return [220, 24, 24];
    return [18, 28, 48];
  });
}

const tools = [
  { type: "function", function: { name: "screenshot", description: "Capture the phone screen", parameters: { type: "object", properties: {} } } },
  { type: "function", function: { name: "ui_tree", description: "Read the accessibility tree", parameters: { type: "object", properties: {} } } },
  {
    type: "function",
    function: {
      name: "tap",
      description: "Tap the screen",
      parameters: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"] },
    },
  },
  {
    type: "function",
    function: {
      name: "swipe",
      description: "Swipe the screen",
      parameters: {
        type: "object",
        properties: { x1: { type: "number" }, y1: { type: "number" }, x2: { type: "number" }, y2: { type: "number" }, duration: { type: "integer" } },
      },
    },
  },
  { type: "function", function: { name: "drag", description: "Drag on screen", parameters: { type: "object", properties: { x1: { type: "number" }, y1: { type: "number" }, x2: { type: "number" }, y2: { type: "number" } } } } },
];

async function chat(apiKey, messages, toolList = tools) {
  const started = Date.now();
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "catmorc-1.0", messages, tools: toolList }),
  });
  const body = await response.json();
  return { body, ms: Date.now() - started, call: body.choices?.[0]?.message?.tool_calls?.[0], text: body.choices?.[0]?.message?.content || "" };
}

function near(actual, expected, slack = 18) {
  return Math.abs(Number(actual) - expected) <= slack;
}

async function hits() {
  return (await fetch(`${mock}/hits`)).json();
}

async function main() {
  const unlock = await fetch(`${base}/api/setup/unlock`, {
    method: "POST",
    headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ password }),
  });
  const unlocked = await unlock.json();
  if (!unlocked.apiKey) fail("unlock");
  const apiKey = unlocked.apiKey;
  await fetch(`${mock}/reset`);

  const stamp = Date.now();
  const user = { role: "user", content: `خطة هاتف: المس الدائرة الحمراء ${stamp}` };
  const first = await chat(apiKey, [user]);
  if (first.call?.function?.name !== "screenshot") fail(`capture ${first.call?.function?.name} ${first.text}`);
  if ((await hits()).length !== 0) fail("capture used Gemini");
  pass(`capture without Gemini ${first.ms}ms`);

  const frame1 = circleFrame(200, 420);
  const history1 = [user, { role: "assistant", content: null, tool_calls: [first.call] }, { role: "tool", tool_call_id: first.call.id, content: frame1 }];
  const planned = await chat(apiKey, history1);
  const tap1 = planned.call;
  const args1 = JSON.parse(tap1?.function?.arguments || "{}");
  if (tap1?.function?.name !== "tap") fail(`plan tap ${tap1?.function?.name} ${planned.text}`);
  if (!near(args1.x, 200) || !near(args1.y, 420)) fail(`tap center ${tap1.function.arguments}`);
  if ((await hits()).length !== 1) fail("plan should use one Gemini call");
  pass(`planned red tap at ${args1.x},${args1.y}`);

  const frame2 = circleFrame(340, 760);
  const history2 = [...history1, { role: "assistant", content: null, tool_calls: [tap1] }, { role: "tool", tool_call_id: tap1.id, content: frame2 }];
  const moved = await chat(apiKey, history2);
  const args2 = JSON.parse(moved.call?.function?.arguments || "{}");
  if (moved.call?.function?.name !== "tap" || !near(args2.x, 340, 4) || !near(args2.y, 760, 4)) fail(`moving tap ${moved.call?.function?.arguments} ${moved.text}`);
  if ((await hits()).length !== 1) fail("reaction step called Gemini");
  if (moved.ms > 400) fail(`reaction step slow ${moved.ms}ms`);
  pass(`reaction tap ${args2.x},${args2.y} in ${moved.ms}ms with no Gemini`);

  const frame3 = pngDataUrl(720, 1600, () => [18, 28, 48]);
  const history3 = [...history2, { role: "assistant", content: null, tool_calls: [moved.call] }, { role: "tool", tool_call_id: moved.call.id, content: frame3 }];
  const done = await chat(apiKey, history3);
  if (!done.text.includes("تم التنفيذ")) fail(`done ${done.text}`);
  if ((await hits()).length !== 1) fail(`color task Gemini calls ${(await hits()).length}`);
  pass(`color game finished with 1 Gemini call: ${done.text}`);

  await fetch(`${mock}/reset`);
  const arabicUser = { role: "user", content: `خطة هاتف: زر عربي احفظ ${stamp}` };
  const arabicStart = await chat(apiKey, [arabicUser]);
  const tree = JSON.stringify({
    nodes: [{ id: 7, text: "حفظ", clickable: true, bounds: { left: 240, top: 1400, right: 480, bottom: 1480 } }],
  });
  const arabicPlan = await chat(apiKey, [
    arabicUser,
    { role: "assistant", content: null, tool_calls: [arabicStart.call] },
    { role: "tool", tool_call_id: arabicStart.call.id, content: tree },
  ]);
  const arabicArgs = JSON.parse(arabicPlan.call?.function?.arguments || "{}");
  if (arabicPlan.call?.function?.name !== "tap" || !near(arabicArgs.x, 360, 2) || !near(arabicArgs.y, 1440, 2)) {
    fail(`arabic tap ${arabicPlan.call?.function?.arguments} ${arabicPlan.text}`);
  }
  pass("Arabic button tapped at its center");

  await fetch(`${mock}/reset`);
  const swipeUser = { role: "user", content: `خطة هاتف: اسحب للأعلى ${stamp}` };
  const swipeStart = await chat(apiKey, [swipeUser]);
  const swipePlan = await chat(apiKey, [
    swipeUser,
    { role: "assistant", content: null, tool_calls: [swipeStart.call] },
    { role: "tool", tool_call_id: swipeStart.call.id, content: frame1 },
  ]);
  const swipeArgs = JSON.parse(swipePlan.call?.function?.arguments || "{}");
  if (swipePlan.call?.function?.name !== "swipe" || !(swipeArgs.y2 < swipeArgs.y1)) fail(`swipe ${swipePlan.call?.function?.arguments} ${swipePlan.text}`);
  pass(`swipe up ${swipeArgs.y1} -> ${swipeArgs.y2}`);

  await fetch(`${mock}/reset`);
  const retryUser = { role: "user", content: `خطة هاتف: أعد المحاولة على الأحمر ${stamp}` };
  const retryStart = await chat(apiKey, [retryUser]);
  const retryHistory = [retryUser, { role: "assistant", content: null, tool_calls: [retryStart.call] }, { role: "tool", tool_call_id: retryStart.call.id, content: frame1 }];
  const retryPlan = await chat(apiKey, retryHistory);
  const retryTap = retryPlan.call;
  const retryArgs = JSON.parse(retryTap.function.arguments);
  const unchanged = await chat(apiKey, [...retryHistory, { role: "assistant", content: null, tool_calls: [retryTap] }, { role: "tool", tool_call_id: retryTap.id, content: frame1 }]);
  const retry2 = JSON.parse(unchanged.call?.function?.arguments || "{}");
  if (unchanged.call?.function?.name !== "tap" || retry2.x === retryArgs.x) fail(`retry ${unchanged.call?.function?.arguments} ${unchanged.text}`);
  const escalated = await chat(apiKey, [
    ...retryHistory,
    { role: "assistant", content: null, tool_calls: [retryTap] },
    { role: "tool", tool_call_id: retryTap.id, content: frame1 },
    { role: "assistant", content: null, tool_calls: [unchanged.call] },
    { role: "tool", tool_call_id: unchanged.call.id, content: frame1 },
  ]);
  if (!escalated.text.includes("توقفت القواعد") && !escalated.text.includes("ثلاث")) fail(`escalation ${escalated.text}`);
  pass("unchanged screen retried once, then escalated");

  await fetch(`${mock}/reset`);
  const stopUser = { role: "user", content: `خطة هاتف: توقف بعد الفشل على الأحمر ${stamp}` };
  let messages = [stopUser];
  let last = await chat(apiKey, messages);
  messages.push({ role: "assistant", content: null, tool_calls: [last.call] }, { role: "tool", tool_call_id: last.call.id, content: frame1 });
  last = await chat(apiKey, messages);
  let stopped = "";
  for (let i = 0; i < 16; i += 1) {
    if (!last.call) {
      stopped = last.text;
      if (stopped.includes("ثلاث محاولات")) break;
      messages.push({ role: "assistant", content: stopped });
      last = await chat(apiKey, messages);
      continue;
    }
    messages.push({ role: "assistant", content: null, tool_calls: [last.call] }, { role: "tool", tool_call_id: last.call.id, content: frame1 });
    last = await chat(apiKey, messages);
  }
  if (!String(stopped || last.text).includes("ثلاث محاولات")) fail(`three failure stop ${stopped || last.text}`);
  pass("stopped after three failed attempts");

  await fetch(`${mock}/reset`);
  const buyUser = { role: "user", content: `خطة هاتف: زر شراء ${stamp}` };
  const buyStart = await chat(apiKey, [buyUser]);
  const buyTree = JSON.stringify({ nodes: [{ id: 3, text: "شراء", clickable: true, bounds: { left: 100, top: 200, right: 300, bottom: 280 } }] });
  const buy = await chat(apiKey, [
    buyUser,
    { role: "assistant", content: null, tool_calls: [buyStart.call] },
    { role: "tool", tool_call_id: buyStart.call.id, content: buyTree },
  ]);
  if (buy.call || !buy.text.includes("هل توافق")) fail(`safety ${buy.text}`);
  pass("purchase tap asked for approval");

  const buttons = {
    SHOP: { x: 40, y: 380, w: 140, h: 56, color: [40, 90, 180] },
    Missions: { x: 200, y: 380, w: 160, h: 56, color: [40, 140, 90] },
    BATTLE: { x: 820, y: 360, w: 170, h: 70, color: [190, 70, 40] },
    CLOSE: { x: 960, y: 16, w: 44, h: 44, color: [230, 230, 230] },
    START: { x: 430, y: 300, w: 160, h: 64, color: [210, 160, 40] },
    DONE: { x: 410, y: 184, w: 205, h: 74, color: [80, 180, 120] },
  };

  function gameFrame(names, marker) {
    const image = pngDataUrl(1024, 461, (x, y) => {
      for (const name of names) {
        const box = buttons[name];
        if (x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h) {
          const edge = x < box.x + 3 || y < box.y + 3 || x >= box.x + box.w - 3 || y >= box.y + box.h - 3;
          return edge ? [250, 250, 250] : box.color;
        }
      }
      return [16, 22, 36];
    });
    return `${image}\n${marker} device:1600x720`;
  }

  function insideDevice(args, box) {
    const x0 = box.x * (1600 / 1024);
    const y0 = box.y * (720 / 461);
    const x1 = (box.x + box.w) * (1600 / 1024);
    const y1 = (box.y + box.h) * (720 / 461);
    return args.x >= x0 && args.x <= x1 && args.y >= y0 && args.y <= y1;
  }

  async function play(apiKey, messages) {
    const reply = await chat(apiKey, messages);
    if (reply.call) messages.push({ role: "assistant", content: null, tool_calls: [reply.call] });
    return reply;
  }

  await fetch(`${mock}/reset`);
  const gameUser = { role: "user", content: `خطة هاتف مهمة لعبة ${stamp}` };
  const gameMessages = [gameUser];
  let game = await play(apiKey, gameMessages);
  if (game.call?.function?.name !== "screenshot") fail(`game capture ${game.text}`);
  gameMessages.push({ role: "tool", tool_call_id: game.call.id, content: gameFrame(["SHOP", "Missions", "BATTLE"], "SCREEN_HOME") });
  game = await play(apiKey, gameMessages);
  let gameArgs = JSON.parse(game.call?.function?.arguments || "{}");
  if (game.call?.function?.name !== "tap" || !insideDevice(gameArgs, buttons.BATTLE)) fail(`battle tap ${game.call?.function?.arguments} ${game.text}`);
  if ((await hits()).length !== 1) fail(`game plan calls ${(await hits()).length}`);
  pass(`landscape BATTLE tap ${gameArgs.x},${gameArgs.y} inside device button`);

  gameMessages.push({ role: "tool", tool_call_id: game.call.id, content: gameFrame(["START"], "SCREEN_BATTLE") });
  game = await play(apiKey, gameMessages);
  gameArgs = JSON.parse(game.call?.function?.arguments || "{}");
  if (game.call?.function?.name !== "tap" || !insideDevice(gameArgs, buttons.START)) fail(`start tap ${game.call?.function?.arguments} ${game.text}`);
  const afterMap = (await hits()).length;
  gameMessages.push({ role: "tool", tool_call_id: game.call.id, content: gameFrame(["START"], "SCREEN_BATTLE") });
  game = await play(apiKey, gameMessages);
  gameArgs = JSON.parse(game.call?.function?.arguments || "{}");
  if (game.call?.function?.name !== "tap" || !insideDevice(gameArgs, buttons.START)) fail(`loop tap ${game.call?.function?.arguments} ${game.text}`);
  if ((await hits()).length !== afterMap) fail("cached battle map called Gemini again");
  gameMessages.push({ role: "tool", tool_call_id: game.call.id, content: gameFrame(["DONE"], "SCREEN_DONE") });
  game = await chat(apiKey, gameMessages);
  if (!game.text.includes("تم التنفيذ") || !game.text.includes("استدعاءات Gemini")) fail(`game report ${game.text}`);
  const gameCalls = (await hits()).length;
  pass(`macro loop report: ${game.text} calls ${gameCalls}`);

  await fetch(`${mock}/reset`);
  const popupUser = { role: "user", content: `خطة هاتف مهمة لعبة نافذة ${stamp}` };
  const popupMessages = [popupUser];
  let popup = await play(apiKey, popupMessages);
  popupMessages.push({ role: "tool", tool_call_id: popup.call.id, content: gameFrame(["SHOP", "BATTLE", "CLOSE"], "SCREEN_POPUP") });
  popup = await play(apiKey, popupMessages);
  const closeArgs = JSON.parse(popup.call?.function?.arguments || "{}");
  if (popup.call?.function?.name !== "tap" || !insideDevice(closeArgs, buttons.CLOSE)) fail(`close tap ${popup.call?.function?.arguments} ${popup.text}`);
  popupMessages.push({ role: "tool", tool_call_id: popup.call.id, content: gameFrame(["SHOP", "Missions", "BATTLE"], "SCREEN_HOME") });
  popup = await play(apiKey, popupMessages);
  const afterClose = JSON.parse(popup.call?.function?.arguments || "{}");
  if (popup.call?.function?.name !== "tap" || !insideDevice(afterClose, buttons.BATTLE)) fail(`after close ${popup.call?.function?.arguments} ${popup.text}`);
  pass(`popup closed at ${closeArgs.x},${closeArgs.y} then BATTLE ${afterClose.x},${afterClose.y}`);

  await fetch(`${mock}/reset`);
  const portraitUser = { role: "user", content: `خطة هاتف مهمة عمودية ${stamp}` };
  const portraitMessages = [portraitUser];
  let portrait = await play(apiKey, portraitMessages);
  const portraitBox = { x: Math.round(0.28 * 720), y: Math.round(0.72 * 1600), w: Math.round(0.44 * 720), h: Math.round(0.08 * 1600) };
  const portraitImage = pngDataUrl(720, 1600, (x, y) => {
    if (x >= portraitBox.x && x < portraitBox.x + portraitBox.w && y >= portraitBox.y && y < portraitBox.y + portraitBox.h) return [190, 70, 40];
    return [16, 22, 36];
  });
  portraitMessages.push({ role: "tool", tool_call_id: portrait.call.id, content: `${portraitImage}\nSCREEN_PORTRAIT` });
  portrait = await play(apiKey, portraitMessages);
  const portraitArgs = JSON.parse(portrait.call?.function?.arguments || "{}");
  const portraitInside = portraitArgs.x >= portraitBox.x && portraitArgs.x <= portraitBox.x + portraitBox.w && portraitArgs.y >= portraitBox.y && portraitArgs.y <= portraitBox.y + portraitBox.h;
  if (portrait.call?.function?.name !== "tap" || !portraitInside) fail(`portrait tap ${portrait.call?.function?.arguments} ${portrait.text}`);
  pass(`portrait tap ${portraitArgs.x},${portraitArgs.y} stayed in 720x1600 pixels`);

  await fetch(`${mock}/reset`);
  const turnUser = { role: "user", content: `خطة هاتف مهمة لعبة تدوير ${stamp}` };
  const turnMessages = [turnUser];
  let turn = await play(apiKey, turnMessages);
  turnMessages.push({ role: "tool", tool_call_id: turn.call.id, content: gameFrame(["SHOP", "Missions", "BATTLE"], "SCREEN_HOME") });
  turn = await play(apiKey, turnMessages);
  const turnLand = JSON.parse(turn.call?.function?.arguments || "{}");
  if (!insideDevice(turnLand, buttons.BATTLE)) fail(`turn landscape ${turn.call?.function?.arguments}`);
  const turnBox = { x: Math.round(0.28 * 720), y: Math.round(0.72 * 1600), w: Math.round(0.44 * 720), h: Math.round(0.08 * 1600) };
  const turnImage = pngDataUrl(720, 1600, (x, y) => {
    if (x >= turnBox.x && x < turnBox.x + turnBox.w && y >= turnBox.y && y < turnBox.y + turnBox.h) return [210, 160, 40];
    return [16, 22, 36];
  });
  turnMessages.push({ role: "tool", tool_call_id: turn.call.id, content: `${turnImage}\nSCREEN_TURN` });
  turn = await play(apiKey, turnMessages);
  const turnArgs = JSON.parse(turn.call?.function?.arguments || "{}");
  const turnInside = turnArgs.x >= turnBox.x && turnArgs.x <= turnBox.x + turnBox.w && turnArgs.y >= turnBox.y && turnArgs.y <= turnBox.y + turnBox.h;
  if (turn.call?.function?.name !== "tap" || !turnInside) fail(`orientation tap ${turn.call?.function?.arguments} ${turn.text}`);
  pass(`orientation change tap ${turnArgs.x},${turnArgs.y} used portrait pixels`);

  const status = await fetch(`${base}/v1/catmorc/status`, { headers: { authorization: `Bearer ${apiKey}` } });
  const statusBody = await status.json();
  if (statusBody.phone !== "control") fail("status phone");
  pass(`status step ${statusBody.phone_last_step_ms}ms`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
