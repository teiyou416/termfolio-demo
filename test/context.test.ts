import assert from "node:assert/strict";
import { test } from "node:test";
import { createContextSource } from "../src/context.ts";

function source(responses: (() => Response)[]) {
  let now = 0;
  let fetches = 0;
  const context = createContextSource({
    url: "https://site.test/llms.txt",
    ttlSeconds: 300,
    maxChars: 10,
    now: () => now,
    fetch: (async () => responses[Math.min(fetches++, responses.length - 1)]()) as typeof fetch,
  });
  return { context, advance: (ms: number) => (now += ms), fetches: () => fetches };
}

test("caches the context, refreshes after the TTL and truncates it", async () => {
  const { context, advance, fetches } = source([() => new Response("one"), () => new Response("0123456789-too-long")]);
  assert.equal(await context.load(), "one");
  assert.equal(await context.load(), "one");
  assert.equal(fetches(), 1);
  advance(301_000);
  assert.equal(await context.load(), "0123456789");
  assert.equal(fetches(), 2);
});

test("keeps the stale copy when a refresh fails", async () => {
  const { context, advance } = source([() => new Response("one"), () => new Response("nope", { status: 500 })]);
  assert.equal(await context.load(), "one");
  advance(301_000);
  assert.equal(await context.load(), "one");
});

test("rejects an HTML page served in place of llms.txt", async () => {
  const { context } = source([() => new Response("<!DOCTYPE html><html></html>")]);
  await assert.rejects(context.load(), /HTML page/);
});

function site(pages: Record<string, Response | undefined>) {
  return createContextSource({
    url: "https://site.test/blog/llms.txt",
    fallbackURL: "https://site.test/blog/",
    ttlSeconds: 300,
    maxChars: 5000,
    now: () => 0,
    fetch: (async (url: string) => pages[url]?.clone() ?? new Response("gone", { status: 404 })) as typeof fetch,
  });
}

const HOME = `<!DOCTYPE html><html><head><title>Ada</title></head><body><nav><a href="/blog/about/">About</a></nav>
<main><h1>Ada Lovelace</h1><p>Mathematician.</p><a href="notes.html#top">My <b>notes</b></a>
<a href="https://elsewhere.test/">Elsewhere</a><a href="/blog/photo.png">Photo</a><a href="/blog/">Home</a></main></body></html>`;

test("reads the home page when the site has no llms.txt", async () => {
  for (const missing of [undefined, new Response(HOME)]) {
    const text = await site({ "https://site.test/blog/llms.txt": missing, "https://site.test/blog/": new Response(HOME) }).load();
    assert.match(text, /^# Ada\n\nAda Lovelace\nMathematician\./);
    assert.match(text, /- About: https:\/\/site\.test\/blog\/about\/\n- My notes: https:\/\/site\.test\/blog\/notes\.html$/);
    assert.doesNotMatch(text, /elsewhere|photo/);
  }
});

test("prefers llms.txt, and does not fall back when it is only failing", async () => {
  const home = new Response(HOME);
  assert.equal(await site({ "https://site.test/blog/llms.txt": new Response("FACTS"), "https://site.test/blog/": home }).load(), "FACTS");
  await assert.rejects(site({ "https://site.test/blog/llms.txt": new Response("x", { status: 500 }), "https://site.test/blog/": home }).load(), /status 500/);
});
