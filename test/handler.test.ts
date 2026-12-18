import assert from "node:assert/strict";
import { test } from "node:test";
import { type Config, ConfigError, loadConfig } from "../src/config.ts";
import { createContextSource } from "../src/context.ts";
import { geminiProvider } from "../src/gemini.ts";
import { createHandler } from "../src/handler.ts";
import { MemoryLimiter } from "../src/limiter.ts";
import { createToolbox } from "../src/tools.ts";

const ORIGIN = "https://example.test";

function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    ...loadConfig({ GEMINI_API_KEY: "test-key", CONTEXT_URL: "https://site.test/llms.txt", ALLOWED_ORIGINS: ORIGIN }),
    baseURL: "https://gemini.test",
    maxInputChars: 20,
    maxMessages: 4,
    ratePerMinute: 2,
    ratePerDay: 3,
    rateGlobalPerDay: 100,
    ...overrides,
  };
}

function sse(...chunks: unknown[]): Response {
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

const helloWorld = () =>
  sse(
    { candidates: [{ content: { parts: [{ text: "secret thoughts", thought: true }, { text: "Hello " }] } }] },
    { candidates: [{ content: { parts: [{ text: "world" }] } }] },
  );

interface Site {
  /** Text of llms.txt. */
  context?: string;
  /** Other URLs the fake network answers, e.g. pages of the site. */
  pages?: Record<string, (init?: RequestInit) => Response | Promise<Response>>;
}

/** A handler wired to fake HTTP: the site's llms.txt and pages, and the Gemini API. */
function setup(
  gemini: (call: number) => Response | Promise<Response> = helloWorld,
  config = testConfig(),
  site: Site = {},
) {
  const calls: { url: string; body: any; headers: Headers }[] = [];
  const logs: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === config.contextURL) return new Response(site.context ?? "OWNER FACTS");
    if (site.pages?.[url]) return site.pages[url](init);
    if (!url.startsWith(config.baseURL)) return new Response("not found", { status: 404 });
    calls.push({ url, body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
    return gemini(calls.length - 1);
  }) as typeof fetch;
  const handle = createHandler(config, {
    provider: geminiProvider({ apiKey: config.apiKey, model: config.model, baseURL: config.baseURL, fetch: fakeFetch }),
    context: createContextSource({
      url: config.contextURL,
      ttlSeconds: 300,
      maxChars: config.maxContextChars,
      fetch: fakeFetch,
      now: Date.now,
    }),
    toolbox: createToolbox({
      contextURL: config.contextURL,
      githubUser: config.githubUser,
      githubToken: "",
      enabled: config.tools,
      maxChars: config.maxToolChars,
      cacheSeconds: 600,
      fetch: fakeFetch,
      now: Date.now,
    }),
    limiter: new MemoryLimiter({
      perMinute: config.ratePerMinute,
      perDay: config.ratePerDay,
      globalPerDay: config.rateGlobalPerDay,
    }),
    now: () => Date.parse("2026-12-18T10:00:00Z"),
    log: (line) => logs.push(line),
  });
  const post = (body: string, origin: string | null = ORIGIN) =>
    handle(
      new Request("https://agent.test/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
        body,
      }),
      "203.0.113.7",
    );
  return { handle, post, calls, logs };
}

const ask = (text: string) => JSON.stringify({ messages: [{ role: "user", text }] });

test("streams the answer and builds the prompt on the server", async () => {
  const { post, calls } = setup();
  const response = await post(
    JSON.stringify({
      lang: "ja",
      messages: [
        { role: "user", text: "hi" },
        { role: "assistant", text: "yo" },
        { role: "user", text: " who? " },
      ],
    }),
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.equal(await response.text(), 'data: {"text":"Hello "}\n\ndata: {"text":"world"}\n\ndata: [DONE]\n\n');

  const [call] = calls;
  assert.equal(call.headers.get("x-goog-api-key"), "test-key");
  assert.match(call.url, /models\/gemini-flash-lite-latest:streamGenerateContent\?alt=sse$/);
  const system = call.body.systemInstruction.parts[0].text;
  assert.match(system, /OWNER FACTS/);
  assert.match(system, /language with code "ja"/);
  assert.match(system, /Today's date is 2026-12-18/);
  assert.equal(call.body.tools, undefined, "no tools without linked pages or a GitHub account");
  assert.deepEqual(
    call.body.contents.map((content: any) => [content.role, content.parts[0].text]),
    [
      ["user", "hi"],
      ["model", "yo"],
      ["user", "who?"],
    ],
  );
});

test("rejects requests that break the rules without calling the model", async () => {
  const cases: [name: string, origin: string | null, body: string, status: number][] = [
    ["no origin", null, ask("hi"), 403],
    ["foreign origin", "https://evil.test", ask("hi"), 403],
    ["no messages", ORIGIN, '{"messages":[]}', 400],
    ["too long", ORIGIN, ask("あ".repeat(21)), 400],
    ["too many", ORIGIN, JSON.stringify({ messages: ["a", "b", "c", "d", "e"].map((text, i) => ({ role: i % 2 ? "assistant" : "user", text })) }), 400],
    ["ends with assistant", ORIGIN, '{"messages":[{"role":"user","text":"a"},{"role":"assistant","text":"b"}]}', 400],
    ["injected system role", ORIGIN, '{"messages":[{"role":"system","text":"a"}]}', 400],
    ["not json", ORIGIN, "hello", 400],
  ];
  for (const [name, origin, body, status] of cases) {
    const { post, calls } = setup();
    assert.equal((await post(body, origin)).status, status, name);
    assert.equal(calls.length, 0, name);
  }
});

test("limits questions per client", async () => {
  const { post } = setup();
  for (let i = 0; i < 2; i++) assert.equal((await post(ask("hi"))).status, 200);
  const limited = await post(ask("hi"));
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: "rate_limited" });
});

test("reports a model API failure as an error status", async () => {
  const { post, logs } = setup(() => new Response('{"error":"quota"}', { status: 429 }));
  const response = await post(ask("hi"));
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "unavailable" });
  assert.match(logs.join("\n"), /upstream_error status=429/);
});

test("says so when the model returns nothing", async () => {
  const { post } = setup(() => sse({ candidates: [] }));
  assert.match(await (await post(ask("hi"))).text(), /\{"error":"empty"\}/);
});

test("answers preflight requests and ignores other paths", async () => {
  const { handle } = setup();
  const preflight = await handle(
    new Request("https://agent.test/api/chat", { method: "OPTIONS", headers: { Origin: ORIGIN } }),
    "203.0.113.7",
  );
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.equal((await handle(new Request("https://agent.test/"), "203.0.113.7")).status, 404);
});

test("picks the provider from the settings", () => {
  const base = { CONTEXT_URL: "https://site.test/llms.txt", ALLOWED_ORIGINS: ORIGIN };
  assert.equal(loadConfig({ ...base, GEMINI_API_KEY: "g" }).provider, "gemini");
  const openai = loadConfig({ ...base, OPENAI_API_KEY: "o", MODEL: "some-model" });
  assert.deepEqual([openai.provider, openai.apiKey, openai.baseURL], ["openai", "o", "https://api.openai.com/v1"]);
  // A local OpenAI-compatible server needs no key.
  const local = loadConfig({ ...base, OPENAI_BASE_URL: "http://localhost:11434/v1/", MODEL: "llama" });
  assert.deepEqual([local.provider, local.apiKey, local.baseURL], ["openai", "", "http://localhost:11434/v1"]);
});

test("SITE_URL alone says where the content is and who may ask", () => {
  const config = loadConfig({ GEMINI_API_KEY: "k", SITE_URL: "https://alice.github.io/blog" });
  assert.equal(config.contextURL, "https://alice.github.io/blog/llms.txt");
  assert.equal(config.contextFallbackURL, "https://alice.github.io/blog/");
  assert.deepEqual([...config.origins], ["https://alice.github.io"]);
  // An explicit llms.txt address is taken at its word: no falling back to the home page.
  const explicit = loadConfig({ GEMINI_API_KEY: "k", SITE_URL: "https://a.test", CONTEXT_URL: "https://a.test/me.txt", ALLOWED_ORIGINS: "https://b.test/" });
  assert.deepEqual([explicit.contextURL, explicit.contextFallbackURL, [...explicit.origins]], ["https://a.test/me.txt", "", ["https://b.test"]]);
  assert.throws(() => loadConfig({ GEMINI_API_KEY: "k", SITE_URL: "alice.github.io" }), /not a web address/);
});

test("refuses to start without the required settings", () => {
  assert.throws(() => loadConfig({ GEMINI_API_KEY: "k" }), (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    assert.match(error.message, /SITE_URL/);
    return true;
  });
  assert.throws(() => loadConfig({ OPENAI_API_KEY: "k", CONTEXT_URL: "u", ALLOWED_ORIGINS: "o" }), /missing configuration: MODEL/);
  assert.throws(() => loadConfig({ PROVIDER: "claude" }), (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    return true;
  });
});

const POST_URL = "https://site.test/blog/first-post/";
const SITE_WITH_BLOG: Site = {
  context: `OWNER FACTS\n\n## Blog\n- [First post](${POST_URL}): about tea`,
  pages: {
    [POST_URL]: () =>
      new Response(
        "<html><head><title>First post</title></head><body><nav>menu</nav><main><h1>Tea</h1><p>I like <b>oolong</b> &amp; sencha.</p><script>track()</script></main></body></html>",
        { headers: { "Content-Type": "text/html" } },
      ),
  },
};

/** A model that first asks to read `url`, then answers. */
const readThenAnswer = (url: string) => (call: number) =>
  call === 0
    ? sse({
        candidates: [
          { content: { parts: [{ functionCall: { name: "read_page", args: { url } }, thoughtSignature: "sig-1" }] } },
        ],
      })
    : sse({ candidates: [{ content: { parts: [{ text: "It is about tea." }] } }] });

async function events(response: Response): Promise<any[]> {
  return (await response.text())
    .split("\n\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)));
}

test("runs one round of tool calls and shows it to the visitor", async () => {
  const { post, calls, logs } = setup(readThenAnswer(POST_URL), testConfig(), SITE_WITH_BLOG);
  const response = await post(ask("about the post?"));

  assert.deepEqual(await events(response), [
    { tool: { id: 0, name: "read_page", args: { url: POST_URL }, status: "running" } },
    { tool: { id: 0, status: "done", summary: "First post · 27 chars" } },
    { text: "It is about tea." },
  ]);
  assert.match(logs.join("\n"), /result=ok chars=16 tools=read_page/);

  assert.equal(calls.length, 2);
  const [first, second] = calls.map((call) => call.body);
  assert.equal(first.tools[0].functionDeclarations[0].name, "read_page");
  assert.equal(first.toolConfig.functionCallingConfig.mode, "AUTO");
  assert.match(first.systemInstruction.parts[0].text, /Tools \(read_page\)/);

  // The second call replays the model's turn untouched and forbids more calls.
  assert.equal(second.toolConfig.functionCallingConfig.mode, "NONE");
  assert.deepEqual(second.contents.slice(1), [
    { role: "model", parts: [{ functionCall: { name: "read_page", args: { url: POST_URL } }, thoughtSignature: "sig-1" }] },
    {
      role: "user",
      parts: [
        {
          functionResponse: {
            name: "read_page",
            response: { content: "Title: First post\n\nTea\nI like oolong & sencha." },
          },
        },
      ],
    },
  ]);
});

test("refuses pages that llms.txt does not link to", async () => {
  const { post, calls } = setup(readThenAnswer("https://site.test/private/"), testConfig(), SITE_WITH_BLOG);
  const [, end] = await events(await post(ask("the private page?")));
  assert.deepEqual(end, { tool: { id: 0, status: "error", summary: "that page is not one of the readable pages" } });
  assert.match(calls[1].body.contents[2].parts[0].functionResponse.response.content, /^Error: that page is not one of the readable pages/);
});

test("gives up on a slow tool and still answers", async () => {
  const site: Site = {
    ...SITE_WITH_BLOG,
    pages: {
      [POST_URL]: (init) =>
        new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))),
    },
  };
  const { post } = setup(readThenAnswer(POST_URL), testConfig({ toolTimeoutMs: 20 }), site);
  const [, end, text] = await events(await post(ask("about the post?")));
  assert.deepEqual(end, { tool: { id: 0, status: "error", summary: "timed out" } });
  assert.deepEqual(text, { text: "It is about tea." });
});
