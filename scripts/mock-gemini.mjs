import { createServer } from "node:http";

const port = Number(process.env.MOCK_GEMINI_PORT || 8791);
const hits = [];
const overloadOnce = new Map();
let lastBody = null;
let failMode = process.env.MOCK_ALL_FAIL === "1"
  ? "all"
  : process.env.MOCK_OVERLOAD_ONCE === "1"
    ? "once"
    : process.env.MOCK_HEAD_FAIL === "1"
      ? "head"
      : "";
const HEAD = "gemini-3.1-flash-lite";

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function candidate(parts, finishReason = "STOP") {
  return {
    candidates: [{ content: { role: "model", parts }, finishReason }],
    usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 },
  };
}

const server = createServer(async (req, res) => {
  if ((req.url || "").startsWith("/v1beta/models") && !String(req.url).includes(":")) {
    sendJson(res, 200, {
      models: [
        { name: "models/gemini-3.1-flash-lite" },
        { name: "models/gemini-flash-lite-latest" },
        { name: "models/gemini-flash-latest" },
        { name: "models/gemini-helium" },
        { name: "models/gemma-4-31b-it" },
        { name: "models/gemma-4-26b-a4b-it" },
      ],
    });
    return;
  }
  if (req.url === "/last") {
    sendJson(res, 200, lastBody ?? {});
    return;
  }
  if (req.url === "/hits") {
    sendJson(res, 200, hits);
    return;
  }
  if (req.url === "/reset") {
    hits.length = 0;
    overloadOnce.clear();
    sendJson(res, 200, { ok: true, failMode });
    return;
  }
  if (req.url?.startsWith("/fail-mode")) {
    if (req.method === "POST") {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      failMode = String(body.mode || "");
      overloadOnce.clear();
      sendJson(res, 200, { ok: true, failMode });
      return;
    }
    sendJson(res, 200, { failMode });
    return;
  }

  const url = req.url || "";
  const match = url.match(/\/v1beta\/models\/([^:]+):(generateContent|streamGenerateContent)/);
  if (!match) {
    sendJson(res, 404, { error: { message: "not found" } });
    return;
  }
  const model = decodeURIComponent(match[1]);
  const stream = match[2] === "streamGenerateContent";
  const raw = await readBody(req);
  const body = raw ? JSON.parse(raw) : {};
  lastBody = body;
  hits.push({ model, stream, tools: Boolean(body.tools), system: Boolean(body.systemInstruction) });

  const key = req.headers["x-goog-api-key"];
  if (key !== "mock-gemini-key") {
    sendJson(res, 401, { error: { message: "bad key" } });
    return;
  }

  if (failMode === "all") {
    sendJson(res, 503, { error: { message: "high demand" } });
    return;
  }
  // Fail every model except Gemma — tests vision chain reaches gemma-*.
  if (failMode === "until-gemma" && !model.startsWith("gemma-")) {
    sendJson(res, 503, { error: { message: "high demand" } });
    return;
  }
  // First call per model returns 503; second succeeds (tests same-model retry).
  if (failMode === "once") {
    const count = overloadOnce.get(model) || 0;
    overloadOnce.set(model, count + 1);
    if (count === 0) {
      sendJson(res, 503, { error: { message: "high demand" } });
      return;
    }
  }
  // Only the configured head fails — later free Gemini fallbacks still answer.
  if (failMode === "head" && model === HEAD) {
    sendJson(res, 503, { error: { message: "high demand" } });
    return;
  }
  // Gemma / flash deputies still answer when the head is forced down.

  if (model.startsWith("gemma-") && process.env.MOCK_GEMMA_NO_TOOLS === "1" && body.tools) {
    sendJson(res, 400, { error: { message: "Tools are not supported for this model" } });
    return;
  }

  const contents = Array.isArray(body.contents) ? body.contents : [];
  const calls = [];
  for (const content of contents) {
    for (const part of content.parts || []) {
      if (part.functionCall) calls.push(part.functionCall);
      if (part.functionResponse) {
        const response = part.functionResponse;
        const matched = calls.find((call) => (response.id && call.id === response.id) || call.name === response.name);
        if (!response.name || (matched && response.name !== matched.name)) {
          sendJson(res, 400, { error: { message: `Function response name '${response.name || ""}' does not match the function call.`, status: "INVALID_ARGUMENT" } });
          return;
        }
      }
    }
  }
  const last = contents[contents.length - 1] || {};
  const parts = Array.isArray(last.parts) ? last.parts : [];
  const historyText = JSON.stringify(contents);
  const systemText = JSON.stringify(body.systemInstruction || {});
  const hasToolResult = contents.some((content) => (content.parts || []).some((part) => part.functionResponse));
  const declarations = body.tools?.[0]?.functionDeclarations || [];
  const clientTools = declarations.filter((item) => {
    const name = String(item.name || "");
    return name && !name.startsWith("dept_") && name !== "mcp_discover" && name !== "mcp_call" && name !== "browser_task" && name !== "phone_task" && name !== "phone_map";
  });
  const wantsTool = clientTools.length > 0 && !hasToolResult;
  const wantsPlan = wantsTool && declarations.some((item) => item.name === "browser_task") && historyText.includes("خطة متصفح");
  const wantsPhonePlan = declarations.some((item) => item.name === "phone_task") && historyText.includes("خطة هاتف") && !historyText.includes("تم التنفيذ");
  const wantsPhoneMap = declarations.some((item) => item.name === "phone_map") && historyText.includes("خريطة الشاشة");
  const sawImage = contents.some((content) =>
    (content.parts || []).some((part) => part.inlineData || part.inline_data),
  );
  const userText = parts.map((part) => part.text || "").join(" ");

  const OWNER_SUDOKU = [
    [0, 0, 0, 1, 3, 0, 8, 7, 0],
    [0, 0, 9, 5, 0, 0, 0, 3, 0],
    [7, 0, 3, 0, 2, 0, 0, 0, 9],
    [0, 0, 0, 6, 9, 0, 0, 5, 1],
    [0, 2, 0, 0, 0, 0, 0, 9, 0],
    [6, 9, 0, 0, 5, 1, 0, 0, 0],
    [5, 0, 0, 0, 4, 0, 7, 0, 8],
    [0, 7, 0, 0, 0, 8, 4, 0, 0],
    [0, 4, 8, 0, 6, 5, 0, 0, 0],
  ];

  let responseParts;
  if (historyText.includes("Return ONLY JSON") && historyText.includes("targets") && sawImage) {
    responseParts = [
      {
        text: JSON.stringify({
          targets: [
            { label: "SHOP", x: 40 / 1024, y: 380 / 461, w: 140 / 1024, h: 56 / 461 },
            { label: "BATTLE", x: 820 / 1024, y: 360 / 461, w: 170 / 1024, h: 70 / 461 },
            { label: "START", x: 430 / 1024, y: 300 / 461, w: 160 / 1024, h: 64 / 461 },
          ],
        }),
      },
    ];
  } else if (
    sawImage &&
    (systemText.includes("programmatic solver") ||
      systemText.includes("extract a puzzle board") ||
      /Extract the (sudoku|tictactoe|2048|sliding)/i.test(userText + historyText))
  ) {
    // Puzzle board extraction (one-shot) — owner sudoku fixture.
    const pad = {};
    for (let d = 1; d <= 9; d++) pad[String(d)] = [80 + (d - 1) * 100, 920];
    responseParts = [
      {
        text: JSON.stringify({
          game: "sudoku",
          grid_bounds: [50, 80, 950, 800],
          cells: OWNER_SUDOKU,
          pad,
        }),
      },
    ];
  } else if (
    sawImage &&
    (systemText.includes("catmorc native app") || systemText.includes("0..1000") || historyText.includes("0..1000")) &&
    (systemText.includes("actions") || historyText.includes("actions"))
  ) {
    // Play/open playlist card: model correctly picks element 7 but also done:true — server must keep 7 and clear done.
    if (historyText.includes("UI ELEMENTS") && historyText.includes("PLAYLIST_CARD_KEEP")) {
      responseParts = [
        {
          text: JSON.stringify({
            thought: "سأقوم باختيار قائمة التشغيل الأولى لتشغيل الموسيقى",
            expect: "بدء تشغيل قائمة الموسيقى القتالية",
            done: true,
            answer: "",
            actions: [{ type: "tap", element: 7 }],
          }),
        },
      ];
    } else if (historyText.includes("UI ELEMENTS") && historyText.includes("SeekBar") && /بحث|Search|search_button/i.test(historyText)) {
      // Thought says Search but model wrongly returns SeekBar element:1 — server must switch.
      responseParts = [
        {
          text: JSON.stringify({
            thought: "Press the search button",
            expect: "search field focused",
            done: false,
            answer: "",
            actions: [{ type: "tap", element: 1 }],
          }),
        },
      ];
    } else if (historyText.includes("UI ELEMENTS") && /بحث|Search|search_button/i.test(historyText)) {
      // Simulate Gemini LTR prior: wrong right-side coords; server rewrites to search element.
      responseParts = [
        {
          text: JSON.stringify({
            thought: "tap search (LTR guess)",
            expect: "search field",
            done: false,
            answer: "",
            actions: [{ type: "tap", x: 920, y: 75 }],
          }),
        },
      ];
    } else if (systemText.includes("EDGE_TAP_20_10") || historyText.includes("EDGE_TAP_20_10")) {
      responseParts = [
        {
          text: JSON.stringify({
            thought: "corner",
            expect: "",
            done: false,
            answer: "",
            actions: [{ type: "tap", x: 20, y: 10 }],
          }),
        },
      ];
    } else if (systemText.includes("MULTI_PINCH_VALIDATE") || historyText.includes("MULTI_PINCH_VALIDATE")) {
      responseParts = [
        {
          text: JSON.stringify({
            thought: "zoom",
            expect: "",
            done: false,
            answer: "",
            actions: [
              { type: "multi", fingers: [{ x: 100, y: 200, to: [150, 250], duration: 200 }, { x: 300, y: 400 }], duration: 400 },
              { type: "pinch", x: 500, y: 500, scale: 0.5, duration: 300 },
              { type: "tap", x: 9999, y: 10 },
              { type: "explode", x: 1, y: 2 },
            ],
          }),
        },
      ];
    } else {
      const battleX = Math.round(((820 + 85) / 1024) * 1000);
      const battleY = Math.round(((360 + 35) / 461) * 1000);
      responseParts = [
        {
          text: JSON.stringify({
            thought: "Tap BATTLE",
            expect: "battle screen",
            done: false,
            answer: "",
            actions: [{ type: "tap", x: battleX, y: battleY }],
          }),
        },
      ];
    }
  } else if (historyText.includes("يلزم نظر النموذج") || historyText.includes("لا قاعدة تطابق") || historyText.includes("لم يحقق التغيير المتوقع")) {
    responseParts = [{ text: "توقفت القواعد، راجعت الشاشة." }];
  } else if (wantsPhoneMap) {
    const battle = historyText.includes("SCREEN_BATTLE");
    const done = historyText.includes("SCREEN_DONE");
    const portrait = historyText.includes("SCREEN_PORTRAIT");
    const turned = historyText.includes("SCREEN_TURN");
    responseParts = [
      {
        functionCall: {
          name: "phone_map",
          id: "call_phone_map",
          args: {
            targets: done
              ? [{ label: "DONE", x: 0.4, y: 0.4, w: 0.2, h: 0.16 }]
              : turned
                ? [{ label: "START", x: 0.28, y: 0.72, w: 0.44, h: 0.08 }]
              : battle
                ? [{ label: "START", x: 430 / 1024, y: 300 / 461, w: 160 / 1024, h: 64 / 461 }]
                : portrait
                  ? [{ label: "BATTLE", x: 0.28, y: 0.72, w: 0.44, h: 0.08 }]
                  : [
                      { label: "SHOP", x: 40 / 1024, y: 380 / 461, w: 140 / 1024, h: 56 / 461 },
                      { label: "BATTLE", x: 820 / 1024, y: 360 / 461, w: 170 / 1024, h: 70 / 461 },
                    ],
          },
        },
        thoughtSignature: "sig-mock-map",
      },
    ];
  } else if (wantsPhonePlan && historyText.includes("مهمة عمودية")) {
    responseParts = [
      {
        functionCall: {
          name: "phone_task",
          id: "call_phone_portrait",
          args: {
            goal: "افتح المعركة",
            mode: "steps",
            maxActions: 2,
            targets: [{ label: "BATTLE", x: 0.28, y: 0.72, w: 0.44, h: 0.08 }],
            steps: [{ action: "tap", target: "BATTLE", expect: "START" }],
            rules: [],
          },
        },
        thoughtSignature: "sig-mock-portrait",
      },
    ];
  } else if (wantsPhonePlan && historyText.includes("مهمة لعبة")) {
    const popup = historyText.includes("SCREEN_POPUP");
    responseParts = [
      {
        functionCall: {
          name: "phone_task",
          id: "call_phone_game",
          args: {
            goal: "رفع الحساب",
            mode: "steps",
            maxActions: 8,
            stopText: "DONE",
            targets: [
              { label: "SHOP", x: 40 / 1024, y: 380 / 461, w: 140 / 1024, h: 56 / 461 },
              { label: "Missions", x: 200 / 1024, y: 380 / 461, w: 160 / 1024, h: 56 / 461 },
              { label: "BATTLE", x: 820 / 1024, y: 360 / 461, w: 170 / 1024, h: 70 / 461 },
              ...(popup ? [{ label: "CLOSE", x: 960 / 1024, y: 16 / 461, w: 44 / 1024, h: 44 / 461 }] : []),
            ],
            steps: [
              { action: "tap", target: "BATTLE", expect: "START" },
              { action: "tap", target: "START", expect: "START", repeat: 2 },
            ],
            rules: [],
          },
        },
        thoughtSignature: "sig-mock-game",
      },
    ];
  } else if (wantsPhonePlan) {
    const swipe = historyText.includes("اسحب");
    const arabic = historyText.includes("زر عربي");
    const buy = historyText.includes("زر شراء");
    responseParts = [
      {
        functionCall: {
          name: "phone_task",
          id: "call_phone_plan",
          args: swipe
            ? { goal: "اسحب للأعلى", mode: "steps", maxActions: 2, steps: [{ action: "swipe", direction: "up", distance: 400 }], rules: [] }
            : arabic || buy
              ? { goal: "اضغط الزر", mode: "steps", maxActions: 2, steps: [{ action: "tap", target: buy ? "شراء" : "حفظ" }], rules: [], stopText: "تم الحفظ" }
              : { goal: "المس الدائرة الحمراء", mode: "react", maxActions: 6, stopColorGone: "red", rules: [{ action: "tap", color: "red" }], steps: [] },
        },
        thoughtSignature: "sig-mock-phone",
      },
    ];
  } else if (historyText.includes("رأى العين")) {
    responseParts = [{ text: "الخلاصة من الخريطة المختصرة: ظهرت نتيجة ECC." }];
  } else if (hasToolResult) {
    const result = contents.flatMap((content) => content.parts || []).find((part) => part.functionResponse)?.functionResponse?.response;
    responseParts = [{ text: `تم الضغط: ${JSON.stringify(result)}` }];
  } else if (wantsPlan) {
    responseParts = [
      {
        functionCall: {
          name: "browser_task",
          id: "call_plan_1",
          args: {
            goal: "ابحث عن ECC",
            steps: [
              { action: "open", url: "https://github.com/search?q=ECC" },
              { action: "click", target: "بحث" },
            ],
          },
        },
        thoughtSignature: "sig-mock-plan",
      },
    ];
  } else if (wantsTool) {
    const signature = "sig-mock-1";
    responseParts = [
      {
        functionCall: { name: "browser_click", args: { id: 7 }, id: "call_browser_7" },
        thoughtSignature: signature,
      },
    ];
  } else if (sawImage) {
    responseParts = [{ text: "أرى صورة في الطلب." }];
  } else if (userText.includes("أداة")) {
    responseParts = [{ text: "لا توجد أدوات في هذا الطلب." }];
  } else {
    responseParts = [{ text: "مرحبًا، أنا كاتمورك." }];
  }

  const payload = candidate(responseParts, wantsTool ? "STOP" : "STOP");
  if (!stream) {
    sendJson(res, 200, payload);
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
  res.end();
});

server.listen(port, "127.0.0.1", () => {
  console.log(`mock gemini on ${port}`);
});
