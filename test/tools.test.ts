import assert from "node:assert/strict";
import { test } from "node:test";
import { createToolbox, htmlToText, linkedPages, ToolError } from "../src/tools.ts";

test("linkedPages keeps same-origin links only", () => {
  const text = `Site: https://site.test
Pages: https://site.test/projects/ (projects), https://site.test/blog/a.
- [B](/blog/b) and [GitHub](https://github.com/someone/repo)
The file itself: https://site.test/llms.txt`;
  assert.deepEqual(linkedPages(text, "https://site.test/llms.txt"), [
    "https://site.test/",
    "https://site.test/projects/",
    "https://site.test/blog/a",
    "https://site.test/blog/b",
  ]);
});

test("htmlToText keeps the main content as plain text", () => {
  const { title, text } = htmlToText(
    "<html><head><title> My  page </title><style>p{}</style></head><body><header>Top</header><main><h1>Hi</h1><p>One<br>two &lt;3</p><footer>bye</footer></main></body></html>",
  );
  assert.equal(title, "My page");
  assert.equal(text, "Hi\nOne\ntwo <3");
});

function githubToolbox(responses: Record<string, () => Response>) {
  const requested: string[] = [];
  const toolbox = createToolbox({
    contextURL: "https://site.test/llms.txt",
    githubUser: "ada",
    githubToken: "",
    enabled: new Set(["read_page", "github_repo"]),
    maxChars: 20,
    cacheSeconds: 600,
    now: Date.now,
    fetch: (async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return (responses[String(input)] ?? (() => new Response("{}", { status: 404 })))();
    }) as typeof fetch,
  });
  const [tool] = toolbox.forSite("no links here");
  return { tool, requested };
}

test("github_repo reports the repository and caches it", async () => {
  const { tool, requested } = githubToolbox({
    "https://api.github.com/repos/ada/engine": () =>
      Response.json({
        full_name: "ada/engine",
        html_url: "https://github.com/ada/engine",
        description: "Analytical engine",
        stargazers_count: 12,
        forks_count: 1,
        language: "Rust",
        topics: ["math"],
        created_at: "2025-01-02T00:00:00Z",
        pushed_at: "2026-11-02T10:00:00Z",
      }),
    "https://api.github.com/repos/ada/engine/readme": () => new Response("# Engine\n" + "x".repeat(100)),
  });
  assert.equal(tool.spec.name, "github_repo", "read_page is not offered without linked pages");

  const signal = new AbortController().signal;
  // A full URL is reduced to the repository name; the account is always the owner's.
  const output = await tool.run({ name: "https://github.com/someone-else/engine" }, signal);
  assert.equal(output.summary, "★ 12 · updated 2026-11-02");
  assert.match(output.content, /^Repository: ada\/engine\n/);
  assert.match(output.content, /Main language: Rust\nTopics: math\n/);
  assert.match(output.content, /README:\n# Engine\nx{11}$/, "README is cut to maxChars");

  await tool.run({ name: "Engine" }, signal);
  assert.equal(requested.length, 2, "second lookup comes from the cache");
});

test("github_repo rejects bad names and missing repositories", async () => {
  const { tool } = githubToolbox({});
  const signal = new AbortController().signal;
  await assert.rejects(tool.run({ name: "../../users/ada" }, signal), (error) => error instanceof ToolError);
  await assert.rejects(tool.run({ name: "a b" }, signal), /invalid repository name/);
  await assert.rejects(tool.run({ name: "nothing" }, signal), /repository not found/);
});
