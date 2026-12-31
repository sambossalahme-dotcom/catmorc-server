const base = process.env.CATMORC_TEST_BASE || "http://127.0.0.1:3000";
const password =
  process.env.CATMORC_SETUP_PASSWORD || process.env.CATMORC_LOCAL_SETUP_PASSWORD || "local-preview-only";
const missingKey = "مفتاح Gemini غير مضبوط";

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

function pass(message) {
  console.log(`PASS: ${message}`);
}

async function json(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    fail(`expected JSON, got ${response.status} ${text.slice(0, 200)}`);
  }
}

async function unlock() {
  const response = await fetch(`${base}/api/setup/unlock`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify({ password }),
  });
  const data = await json(response);
  if (!response.ok || !data.apiKey) fail(`unlock failed: ${response.status}`);
  const cookie = response.headers.get("set-cookie") || "";
  return { apiKey: data.apiKey, cookie: cookie.split(";")[0] };
}

async function main() {
  const health = await fetch(`${base}/health`);
  const healthBody = await json(health);
  if (health.status !== 200 || healthBody.status !== "ok") fail("health");
  pass("/health without auth");

  const page = await fetch(`${base}/`);
  const html = await page.text();
  if (!page.ok) fail("setup page");
  if (html.includes("cm-")) fail("setup page HTML leaked an API key");
  if (!html.includes("كلمة المرور")) fail("setup page missing password form");
  pass("setup page hides the key");

  const status = await fetch(`${base}/api/setup/status`);
  const statusBody = await json(status);
  if (statusBody.unlocked || statusBody.apiKey) fail("status leaked key while locked");
  pass("status stays locked without password");

  const noKey = await fetch(`${base}/v1/models`);
  const noKeyBody = await json(noKey);
  if (noKey.status !== 401 || noKeyBody?.error?.code !== "invalid_api_key") fail("missing key 401");
  pass("401 with no key");

  const badKey = await fetch(`${base}/v1/models`, {
    headers: { authorization: "Bearer cm-invalid" },
  });
  const badKeyBody = await json(badKey);
  if (badKey.status !== 401 || badKeyBody?.error?.code !== "invalid_api_key") fail("invalid key 401");
  pass("401 with invalid key");

  const { apiKey, cookie } = await unlock();
  if (!/^cm-[0-9a-f]{32}$/.test(apiKey)) fail("key format");
  pass("unlock returns a key of the expected format");

  const models = await fetch(`${base}/v1/models`, {
    headers: { authorization: `Bearer ${apiKey}` },
  });
  const modelsBody = await json(models);
  if (models.status !== 200 || modelsBody?.data?.[0]?.id !== "catmorc-1.0") fail("models list");
  if (modelsBody.data[0].owned_by !== "catmorc") fail("owned_by");
  pass("GET /v1/models lists catmorc-1.0");

  const one = await fetch(`${base}/v1/models/catmorc-1.0`, {
    headers: { "x-api-key": apiKey },
  });
  const oneBody = await json(one);
  if (one.status !== 200 || oneBody.id !== "catmorc-1.0") fail("retrieve model");
  pass("GET /v1/models/catmorc-1.0 and x-api-key");

  const chat = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "anything",
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  const chatBody = await json(chat);
  if (chat.status !== 200) fail("non-stream status");
  if (chatBody.object !== "chat.completion") fail("non-stream object");
  if (chatBody.model !== "catmorc-1.0") fail("non-stream model");
  if (!String(chatBody.choices?.[0]?.message?.content || "").includes(missingKey) && process.env.CATMORC_EXPECT_BRAIN !== "1") {
    fail("non-stream reply");
  }
  if (process.env.CATMORC_EXPECT_BRAIN === "1" && !chatBody.choices?.[0]?.message?.content) fail("non-stream reply");
  if (chatBody.choices?.[0]?.message?.tool_calls) fail("non-stream tool_calls");
  if (!chatBody.usage) fail("usage");
  pass("non-streaming completion");

  const tools = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "catmorc-1.0",
      stream: false,
      tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }],
      tool_choice: "auto",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "انظر" },
            { type: "image_url", image_url: { url: "https://example.com/x.png" } },
          ],
        },
      ],
    }),
  });
  const toolsBody = await json(tools);
  if (process.env.CATMORC_EXPECT_BRAIN !== "1") {
    if (!String(toolsBody.choices?.[0]?.message?.content || "").includes(missingKey)) fail("tools reply");
  }
  pass("tools and image content accepted");

  const stream = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "gpt-4",
      stream: true,
      tools: [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }],
      messages: [{ role: "user", content: "test" }],
    }),
  });
  const streamText = await stream.text();
  if (!stream.headers.get("content-type")?.includes("text/event-stream")) fail("sse content-type");
  if (!streamText.includes("chat.completion.chunk")) fail("sse object");
  if (process.env.CATMORC_EXPECT_BRAIN !== "1" && !streamText.includes(missingKey)) fail("sse reply");
  if (!streamText.includes('"finish_reason":"stop"') && !streamText.includes('"finish_reason": "stop"')) {
    fail("sse finish");
  }
  if (!streamText.includes("data: [DONE]")) fail("sse done");
  pass("streaming completion with tools");

  const options = await fetch(`${base}/v1/chat/completions`, { method: "OPTIONS" });
  if (options.status !== 204) fail("options");
  if (options.headers.get("access-control-allow-origin") !== "*") fail("cors");
  pass("CORS preflight");

  if (process.env.CATMORC_TEST_ROTATE === "1") {
    const rotated = await fetch(`${base}/api/setup/rotate`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
        cookie,
      },
      body: JSON.stringify({ confirm: true }),
    });
    const rotatedBody = await json(rotated);
    if (!rotated.ok || !rotatedBody.apiKey || rotatedBody.apiKey === apiKey) fail("rotate");
    const old = await fetch(`${base}/v1/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
    });
    if (old.status !== 401) fail("old key still works");
    const next = await fetch(`${base}/v1/models`, {
      headers: { authorization: `Bearer ${rotatedBody.apiKey}` },
    });
    if (next.status !== 200) fail("new key rejected");
    pass("rotation invalidates the old key");
  }

  if (process.env.CATMORC_EXPECT_KEY) {
    if (apiKey !== process.env.CATMORC_EXPECT_KEY) fail("key did not persist");
    pass("key persisted across restart");
  }

  if (process.env.CATMORC_PRINT_KEY_FILE) {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(process.env.CATMORC_PRINT_KEY_FILE, apiKey, { mode: 0o600 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
