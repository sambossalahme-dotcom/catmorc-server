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

async function unlockKey() {
  const response = await fetch(`${base}/api/setup/unlock`, {
    method: "POST",
    headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ password }),
  });
  const data = await response.json();
  if (!response.ok || !data.apiKey) fail("unlock");
  return data.apiKey;
}

async function chat(apiKey, body) {
  const started = Date.now();
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { response, text, ms: Date.now() - started };
}

async function hits() {
  return (await fetch(`${mock}/hits`)).json();
}

async function main() {
  const denied = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "مرحبا" }] }),
  });
  if (denied.status !== 401) fail("auth 401");
  pass("chat still 401 without cm- key");

  const apiKey = await unlockKey();

  if (process.env.CATMORC_EXPECT_MISSING_KEY === "1") {
    const missing = await chat(apiKey, {
      model: "catmorc-1.0",
      messages: [{ role: "user", content: "مرحبا" }],
    });
    const body = JSON.parse(missing.text);
    if (!String(body.choices?.[0]?.message?.content || "").includes("مفتاح Gemini")) fail("missing key message");
    pass("missing Gemini key returns Arabic message");
    return;
  }

  await fetch(`${mock}/reset`);
  const plain = await chat(apiKey, {
    model: "catmorc-1.0",
    messages: [{ role: "user", content: "مرحبا" }],
  });
  const plainBody = JSON.parse(plain.text);
  if (plainBody.choices?.[0]?.message?.content !== "مرحبًا، أنا كاتمورك.") fail("arabic chat");
  if (plainBody.usage?.total_tokens !== 18) fail("usage");
  pass(`non-stream Arabic chat ${plain.ms}ms`);

  const streamed = await chat(apiKey, {
    model: "catmorc-1.0",
    stream: true,
    messages: [{ role: "user", content: "مرحبا" }],
  });
  if (!streamed.text.includes("مرحبًا، أنا كاتمورك.")) fail("stream text");
  if (!streamed.text.includes("data: [DONE]")) fail("stream done");
  pass(`stream Arabic chat ${streamed.ms}ms`);

  const image = await chat(apiKey, {
    model: "catmorc-1.0",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "ماذا ترى؟" },
          {
            type: "image_url",
            image_url: {
              url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
            },
          },
        ],
      },
    ],
  });
  const imageBody = JSON.parse(image.text);
  if (imageBody.choices?.[0]?.message?.content !== "أرى صورة في الطلب.") fail("image");
  pass("image question");

  const tool = await chat(apiKey, {
    model: "catmorc-1.0",
    messages: [{ role: "user", content: "اضغط العنصر" }],
    tools: [
      {
        type: "function",
        function: {
          name: "browser_click",
          parameters: {
            type: "object",
            properties: { id: { type: "integer" } },
            required: ["id"],
            additionalProperties: false,
          },
        },
      },
    ],
  });
  const toolBody = JSON.parse(tool.text);
  const call = toolBody.choices?.[0]?.message?.tool_calls?.[0];
  if (toolBody.choices?.[0]?.finish_reason !== "tool_calls") fail("tool finish");
  if (call?.function?.name !== "browser_click") fail("tool name");
  if (!String(call?.function?.arguments || "").includes("7")) fail("tool args");
  pass("tool call returned to client");

  const follow = await chat(apiKey, {
    model: "catmorc-1.0",
    messages: [
      { role: "user", content: "اضغط العنصر" },
      { role: "assistant", content: null, tool_calls: [call] },
      { role: "tool", tool_call_id: call.id, name: "browser_click", content: "{\"ok\":true}" },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "browser_click",
          parameters: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
        },
      },
    ],
  });
  const followBody = JSON.parse(follow.text);
  const followText = String(followBody.choices?.[0]?.message?.content || "");
  if (!followText.includes("تم الضغط") && !followText.includes("ECC")) fail("tool round trip");
  pass("tool result round trip");

  const streamTool = await chat(apiKey, {
    model: "catmorc-1.0",
    stream: true,
    messages: [{ role: "user", content: "اضغط" }],
    tools: [
      {
        type: "function",
        function: { name: "browser_click", parameters: { type: "object", properties: { id: { type: "integer" } } } },
      },
    ],
  });
  if (!streamTool.text.includes("browser_click")) fail("stream tool name");
  if (!streamTool.text.includes("tool_calls")) fail("stream tool finish");
  pass("streaming tool call");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
