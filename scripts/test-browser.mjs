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

const tools = [
  {
    type: "function",
    function: {
      name: "browser_open",
      parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_click",
      parameters: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_type",
      parameters: {
        type: "object",
        properties: { id: { type: "integer" }, text: { type: "string" } },
        required: ["id", "text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_read",
      parameters: { type: "object", properties: {} },
    },
  },
];

const pageOpen = [
  "عنوان: بحث GitHub",
  "الرابط: https://github.com/search?q=ECC",
  '[12] textbox "مربع البحث"',
  '[18] button "بحث"',
  '[21] link "ECC library"',
  "نص الصفحة: نتائج أولية عن ECC بالعربية و Latin.",
].join("\n");

const pageClick = [
  "عنوان: ECC library",
  "الرابط: https://github.com/example/ecc",
  '[4] link "README"',
  "نص الصفحة: أقوى مستودع ظاهر هو example/ecc.",
].join("\n");

async function main() {
  const unlock = await fetch(`${base}/api/setup/unlock`, {
    method: "POST",
    headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ password }),
  });
  const unlocked = await unlock.json();
  if (!unlock.ok || !unlocked.apiKey) fail("unlock");
  const apiKey = unlocked.apiKey;

  await fetch(`${mock}/reset`);
  const user = { role: "user", content: "خطة متصفح: استخرج أقوى ECC من GitHub" };
  const planned = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "catmorc-1.0", messages: [user], tools }),
  });
  const plannedBody = await planned.json();
  const openCall = plannedBody.choices?.[0]?.message?.tool_calls?.[0];
  if (openCall?.function?.name !== "browser_open") fail(`expected browser_open, got ${openCall?.function?.name}`);
  if (!String(openCall?.function?.arguments || "").includes("https://github.com/search?q=ECC")) fail("open url");
  let hits = await (await fetch(`${mock}/hits`)).json();
  if (hits.length !== 1) fail(`plan should use 1 Gemini call, got ${hits.length}`);
  pass(`plan emitted browser_open in one Gemini call`);

  const afterOpen = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "catmorc-1.0",
      messages: [
        user,
        { role: "assistant", content: null, tool_calls: [openCall] },
        { role: "tool", tool_call_id: openCall.id, content: pageOpen },
      ],
      tools,
    }),
  });
  const openBody = await afterOpen.json();
  const clickCall = openBody.choices?.[0]?.message?.tool_calls?.[0];
  if (clickCall?.function?.name !== "browser_click") fail(`expected browser_click, got ${clickCall?.function?.name} ${openBody.choices?.[0]?.message?.content}`);
  if (!String(clickCall?.function?.arguments || "").includes("18")) fail(`click id ${clickCall?.function?.arguments}`);
  hits = await (await fetch(`${mock}/hits`)).json();
  if (hits.length !== 1) fail(`hands step called Gemini again: ${hits.length}`);
  pass("eye map drove browser_click 18 with no extra Gemini call");

  const started = Date.now();
  const afterClick = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "catmorc-1.0",
      messages: [
        user,
        { role: "assistant", content: null, tool_calls: [openCall] },
        { role: "tool", tool_call_id: openCall.id, content: pageOpen },
        { role: "assistant", content: null, tool_calls: [clickCall] },
        { role: "tool", tool_call_id: clickCall.id, content: pageClick },
      ],
      tools,
    }),
  });
  const clickBody = await afterClick.json();
  const answer = clickBody.choices?.[0]?.message?.content || "";
  if (!answer.includes("ECC")) fail(`final answer ${answer}`);
  hits = await (await fetch(`${mock}/hits`)).json();
  if (hits.length !== 2) fail(`browsing task Gemini calls ${hits.length}`);
  const last = await (await fetch(`${mock}/last`)).json();
  const sent = JSON.stringify(last.contents || []);
  if (!sent.includes("رأى العين")) fail("Gemini did not receive the compact eye report");
  if (sent.includes("نتائج أولية عن ECC")) fail("raw page dump reached Gemini");
  pass(`final answer after 2 Gemini calls, ${Date.now() - started}ms`);

  const nameless = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "catmorc-1.0",
      messages: [
        { role: "user", content: "افتح github" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_browser_7", type: "function", function: { name: "browser_click", arguments: "{\"id\":7}" } }],
        },
        { role: "tool", tool_call_id: "call_browser_7", content: "{\"ok\":true}" },
      ],
      tools: [
        {
          type: "function",
          function: { name: "browser_click", parameters: { type: "object", properties: { id: { type: "integer" } } } },
        },
      ],
    }),
  });
  const namelessBody = await nameless.json();
  const namelessText = namelessBody.choices?.[0]?.message?.content || "";
  if (namelessText.includes("تعذر إكمال الطلب")) fail("missing tool name still failed");
  if (!namelessText.includes("ECC") && !namelessText.includes("تم الضغط")) fail(`nameless follow-up ${namelessText}`);
  pass("tool result without name is mapped back to the function call");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
