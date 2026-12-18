import assert from "node:assert/strict";
import { test } from "node:test";
import { openaiProvider } from "../src/openai.ts";
import type { ProviderEvent, ProviderRequest } from "../src/provider.ts";

function sse(...chunks: unknown[]): Response {
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
}

const delta = (value: unknown) => ({ choices: [{ delta: value }] });

function setup(response: () => Response, baseURL = "https://llm.test/v1") {
  const sent: { url: string; body: any; headers: Headers }[] = [];
  const provider = openaiProvider({
    apiKey: "key",
    model: "some-model",
    baseURL,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(input), body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
      return response();
    }) as typeof fetch,
  });
  const run = async (request: Partial<ProviderRequest>) => {
    const events: ProviderEvent[] = [];
    for await (const event of provider({
      system: "SYSTEM",
      messages: [{ role: "user", text: "hi" }],
      maxOutputTokens: 100,
      signal: new AbortController().signal,
      ...request,
    })) {
      events.push(event);
    }
    return events;
  };
  return { run, sent };
}

const TOOLS = [{ name: "read_page", description: "Read a page", parameters: { type: "object", properties: {} } }];

test("streams text and sends a plain chat request", async () => {
  const { run, sent } = setup(() => sse(delta({ role: "assistant", content: "Hel" }), delta({ content: "lo" }), delta({})));
  assert.deepEqual(await run({}), [
    { type: "text", text: "Hel" },
    { type: "text", text: "lo" },
  ]);
  const [{ url, body, headers }] = sent;
  assert.equal(url, "https://llm.test/v1/chat/completions");
  assert.equal(headers.get("Authorization"), "Bearer key");
  assert.deepEqual(body, {
    model: "some-model",
    stream: true,
    max_tokens: 100,
    messages: [
      { role: "system", content: "SYSTEM" },
      { role: "user", content: "hi" },
    ],
  });
});

test("assembles tool calls from fragments", async () => {
  const { run, sent } = setup(() =>
    sse(
      delta({ tool_calls: [{ index: 0, id: "call_a", function: { name: "read_page", arguments: "" } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '{"url":' } }] }),
      delta({ tool_calls: [{ index: 1, id: "call_b", function: { name: "github_repo", arguments: '{"name":"x"}' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '"/a"}' } }] }),
    ),
  );
  const events = await run({ tools: TOOLS });
  assert.deepEqual(events.slice(0, 2), [
    { type: "tool_call", call: { name: "read_page", args: { url: "/a" } } },
    { type: "tool_call", call: { name: "github_repo", args: { name: "x" } } },
  ]);
  assert.deepEqual(events[2], {
    type: "model_turn",
    modelTurn: {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_a", type: "function", function: { name: "read_page", arguments: '{"url":"/a"}' } },
        { id: "call_b", type: "function", function: { name: "github_repo", arguments: '{"name":"x"}' } },
      ],
    },
  });
  assert.equal(sent[0].body.tool_choice, "auto");
  assert.deepEqual(sent[0].body.tools, [{ type: "function", function: TOOLS[0] }]);
});

test("replays a tool round and forbids further calls", async () => {
  const { run, sent } = setup(() => sse(delta({ content: "done" })), "https://api.openai.com/v1");
  const modelTurn = {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "call_a", type: "function", function: { name: "read_page", arguments: "{}" } }],
  };
  await run({ tools: TOOLS, toolRound: { modelTurn, results: [{ name: "read_page", content: "PAGE" }] } });
  const { body } = sent[0];
  assert.equal(body.tool_choice, "none");
  assert.equal(body.max_completion_tokens, 100, "OpenAI itself takes the newer parameter name");
  assert.deepEqual(body.messages.slice(2), [modelTurn, { role: "tool", tool_call_id: "call_a", content: "PAGE" }]);
});

test("handles servers that send whole calls without an index, and replays their extra fields", async () => {
  // The shape Gemini's OpenAI-compatible endpoint streams parallel calls in.
  const { run } = setup(() =>
    sse(
      delta({
        tool_calls: [
          {
            extra_content: { google: { thought_signature: "sig" } },
            function: { arguments: '{"name":"alpha"}', name: "github_repo" },
            id: "call_1",
            type: "function",
          },
        ],
      }),
      delta({ tool_calls: [{ function: { arguments: '{"name":"beta"}', name: "github_repo" }, id: "call_2", type: "function" }] }),
      delta({ role: "assistant" }),
    ),
  );
  const events = await run({ tools: TOOLS });
  assert.deepEqual(events.slice(0, 2), [
    { type: "tool_call", call: { name: "github_repo", args: { name: "alpha" } } },
    { type: "tool_call", call: { name: "github_repo", args: { name: "beta" } } },
  ]);
  assert.deepEqual((events[2] as any).modelTurn.tool_calls, [
    {
      extra_content: { google: { thought_signature: "sig" } },
      id: "call_1",
      type: "function",
      function: { name: "github_repo", arguments: '{"name":"alpha"}' },
    },
    { id: "call_2", type: "function", function: { name: "github_repo", arguments: '{"name":"beta"}' } },
  ]);
});
