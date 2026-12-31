import json
import os
import sys

from openai import OpenAI

base = os.environ.get("CATMORC_TEST_BASE", "http://127.0.0.1:3000")
key_file = os.environ["CATMORC_KEY_FILE"]
with open(key_file, encoding="utf-8") as handle:
    api_key = handle.read().strip()

reply = "مرحبًا، أنا catmorc 1.0. النموذج فارغ حاليًا ولم يُركّب العقل بعد."
client = OpenAI(base_url=f"{base}/v1", api_key=api_key)

models = client.models.list()
ids = [item.id for item in models.data]
if ids != ["catmorc-1.0"]:
    raise SystemExit(f"unexpected models: {ids}")
print("PASS: openai SDK models.list")

completion = client.chat.completions.create(
    model="anything-goes",
    messages=[{"role": "user", "content": "مرحبا"}],
)
if completion.model != "catmorc-1.0":
    raise SystemExit("sdk non-stream model")
if completion.choices[0].message.content != reply:
    raise SystemExit("sdk non-stream reply")
if completion.choices[0].message.tool_calls:
    raise SystemExit("sdk non-stream tool_calls")
if completion.usage is None:
    raise SystemExit("sdk usage missing")
print("PASS: openai SDK non-streaming")

chunks = list(
    client.chat.completions.create(
        model="catmorc-1.0",
        messages=[{"role": "user", "content": "stream please"}],
        stream=True,
    )
)
text = "".join((chunk.choices[0].delta.content or "") for chunk in chunks if chunk.choices)
if text != reply:
    raise SystemExit(f"sdk stream reply mismatch: {text!r}")
if chunks[-1].choices[0].finish_reason != "stop":
    raise SystemExit("sdk stream finish_reason")
print("PASS: openai SDK streaming")

tool_completion = client.chat.completions.create(
    model="catmorc-1.0",
    messages=[{"role": "user", "content": "use a tool"}],
    tools=[
        {
            "type": "function",
            "function": {
                "name": "ping",
                "description": "ping",
                "parameters": {"type": "object", "properties": {}},
            },
        }
    ],
    tool_choice="auto",
)
if tool_completion.choices[0].message.content != reply:
    raise SystemExit("sdk tools reply")
if tool_completion.choices[0].message.tool_calls:
    raise SystemExit("sdk tools returned tool_calls")
print("PASS: openai SDK request with tools")

stream_tools = list(
    client.chat.completions.create(
        model="nexus-test",
        messages=[
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "صورة"},
                    {"type": "image_url", "image_url": {"url": "https://example.com/a.png"}},
                ],
            }
        ],
        tools=[
            {
                "type": "function",
                "function": {
                    "name": "ping",
                    "parameters": {"type": "object", "properties": {}},
                },
            }
        ],
        stream=True,
    )
)
stream_text = "".join(
    (chunk.choices[0].delta.content or "") for chunk in stream_tools if chunk.choices
)
if stream_text != reply:
    raise SystemExit("sdk stream+tools reply")
print("PASS: openai SDK streaming with tools and image content")
print(json.dumps({"ok": True}))
