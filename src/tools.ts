import type { ToolSpec } from "./provider.ts";

/** What a tool hands back: `content` goes to the model, `summary` to the visitor's screen. */
export interface ToolOutput {
  content: string;
  summary: string;
}

export interface Tool {
  spec: ToolSpec;
  run(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolOutput>;
}

/** A failure the model should hear about and the visitor may see, e.g. "not found". */
export class ToolError extends Error {}

export interface ToolOptions {
  /** URL of the site's llms.txt; read_page is limited to its origin. */
  contextURL: string;
  /** GitHub account whose public repositories github_repo may look up. Empty disables the tool. */
  githubUser: string;
  githubToken: string;
  /** Names of the tools to offer; a tool that lacks its settings is left out anyway. */
  enabled: Set<string>;
  maxChars: number;
  cacheSeconds: number;
  fetch: typeof fetch;
  now: () => number;
}

const MAX_PAGE_BYTES = 300_000;
const MAX_CACHE_ENTRIES = 100;
const MAX_LISTED_PAGES = 50;

function compact(count: number): string {
  return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
}

/** Same-origin pages that llms.txt links to. Only these can be read. */
export function linkedPages(siteText: string, contextURL: string): string[] {
  const site = new URL(contextURL);
  const pages = new Set<string>();
  const candidates = [
    ...[...siteText.matchAll(/https?:\/\/[^\s<>"')\]]+/g)].map((match) => match[0].replace(/[.,;:!?。、，]+$/, "")),
    ...[...siteText.matchAll(/\]\((\/[^\s)]*)\)/g)].map((match) => match[1]),
  ];
  for (const candidate of candidates) {
    let url: URL;
    try {
      url = new URL(candidate, site);
    } catch {
      continue;
    }
    url.hash = "";
    if (url.origin === site.origin && url.href !== site.href) pages.add(url.href);
  }
  return [...pages];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

/** Reduces an HTML page to its readable text. Crude on purpose: no parser, runs anywhere. */
export function htmlToText(html: string): { title: string; text: string } {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").replace(/\s+/g, " ").trim();
  const main =
    html.match(/<main[\s>][\s\S]*<\/main>/i)?.[0] ??
    html.match(/<article[\s>][\s\S]*<\/article>/i)?.[0] ??
    html.match(/<body[\s>][\s\S]*<\/body>/i)?.[0] ??
    html;
  const text = main
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|nav|footer|svg|noscript|template|form)[\s>][\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#39|[a-z]+);/gi, (entity, name: string) => ENTITIES[name.toLowerCase()] ?? entity)
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}

/** Builds the tools for one site. Results are cached across requests. */
export function createToolbox(options: ToolOptions) {
  const cache = new Map<string, { at: number; output: ToolOutput }>();

  async function cached(key: string, load: () => Promise<ToolOutput>): Promise<ToolOutput> {
    const hit = cache.get(key);
    if (hit && options.now() - hit.at < options.cacheSeconds * 1000) return hit.output;
    const output = await load();
    if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value as string);
    cache.set(key, { at: options.now(), output });
    return output;
  }

  function readPage(pages: string[]): Tool {
    const site = new URL(options.contextURL);
    const allowed = new Set(pages.map((page) => page.replace(/\/$/, "")));
    return {
      spec: {
        name: "read_page",
        // Listing the pages here makes small models far more willing to call the tool
        // than a rule that sends them looking through SITE CONTENT.
        description: `Read the full text of a page of this site. Use it when the visitor asks what a page says, or for detail that SITE CONTENT only links to. Readable pages:\n${pages.join("\n")}`,
        parameters: {
          type: "object",
          properties: { url: { type: "string", description: "URL of the page, one of the readable pages." } },
          required: ["url"],
        },
      },
      async run(args, signal) {
        let url: URL;
        try {
          url = new URL(String(args.url ?? ""), site);
        } catch {
          throw new ToolError("invalid URL");
        }
        url.hash = "";
        if (url.origin !== site.origin || !allowed.has(url.href.replace(/\/$/, ""))) {
          throw new ToolError("that page is not one of the readable pages");
        }
        return cached(`page:${url.href}`, async () => {
          const response = await options.fetch(url.href, { signal, headers: { Accept: "text/html, text/plain" } });
          if (!response.ok) throw new ToolError(`page returned status ${response.status}`);
          // A redirect must not lead off the site.
          if (response.url && new URL(response.url).origin !== site.origin) throw new ToolError("page redirects off the site");
          const raw = (await response.text()).slice(0, MAX_PAGE_BYTES);
          const isHTML = (response.headers.get("Content-Type") ?? "").includes("html") || /^\s*<(!doctype|html)/i.test(raw);
          const { title, text } = isHTML ? htmlToText(raw) : { title: "", text: raw.trim() };
          if (text === "") throw new ToolError("page has no readable text");
          return {
            content: (title ? `Title: ${title}\n\n` : "") + text.slice(0, options.maxChars),
            summary: `${title ? `${title.slice(0, 60)} · ` : ""}${compact(text.length)} chars`,
          };
        });
      },
    };
  }

  function githubRepo(): Tool {
    const headers: Record<string, string> = {
      "User-Agent": "termfolio",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.githubToken ? { Authorization: `Bearer ${options.githubToken}` } : {}),
    };
    return {
      spec: {
        name: "github_repo",
        description: `Look up a public GitHub repository of the site owner (account "${options.githubUser}"): description, stars, language, last update and README. Use it when the visitor asks for detail about a project that SITE CONTENT lacks.`,
        parameters: {
          type: "object",
          properties: { name: { type: "string", description: "Repository name without the account, e.g. my-project." } },
          required: ["name"],
        },
      },
      async run(args, signal) {
        // Accept "owner/name" or a full URL too, but only ever look inside the owner's account.
        const name = String(args.name ?? "").replace(/\/+$/, "").split("/").pop() ?? "";
        if (!/^[A-Za-z0-9._-]{1,100}$/.test(name)) throw new ToolError("invalid repository name");
        return cached(`repo:${name.toLowerCase()}`, async () => {
          const base = `https://api.github.com/repos/${encodeURIComponent(options.githubUser)}/${encodeURIComponent(name)}`;
          const [repoResponse, readmeResponse] = await Promise.all([
            options.fetch(base, { signal, headers: { ...headers, Accept: "application/vnd.github+json" } }),
            options.fetch(`${base}/readme`, { signal, headers: { ...headers, Accept: "application/vnd.github.raw+json" } }),
          ]);
          if (repoResponse.status === 404) throw new ToolError("repository not found");
          if (!repoResponse.ok) throw new ToolError(`GitHub returned status ${repoResponse.status}`);
          const repo = (await repoResponse.json()) as Record<string, any>;
          const readme = readmeResponse.ok ? (await readmeResponse.text()).trim() : "";
          const updated = String(repo.pushed_at ?? "").slice(0, 10);
          const facts = [
            `Repository: ${repo.full_name}`,
            `URL: ${repo.html_url}`,
            `Description: ${repo.description ?? "(none)"}`,
            `Stars: ${repo.stargazers_count ?? 0}, forks: ${repo.forks_count ?? 0}`,
            `Main language: ${repo.language ?? "(unknown)"}`,
            Array.isArray(repo.topics) && repo.topics.length > 0 ? `Topics: ${repo.topics.join(", ")}` : "",
            `Created: ${String(repo.created_at ?? "").slice(0, 10)}, last push: ${updated}`,
            repo.license?.spdx_id ? `License: ${repo.license.spdx_id}` : "",
            repo.archived ? "This repository is archived." : "",
          ].filter(Boolean);
          return {
            content: `${facts.join("\n")}\n\nREADME:\n${readme ? readme.slice(0, options.maxChars) : "(no README)"}`,
            summary: `★ ${repo.stargazers_count ?? 0} · updated ${updated}`,
          };
        });
      },
    };
  }

  return {
    /** The tools on offer for a site whose llms.txt currently reads `siteText`. */
    forSite(siteText: string): Tool[] {
      const tools: Tool[] = [];
      const pages = linkedPages(siteText, options.contextURL).slice(0, MAX_LISTED_PAGES);
      if (options.enabled.has("read_page") && pages.length > 0) tools.push(readPage(pages));
      if (options.enabled.has("github_repo") && options.githubUser) tools.push(githubRepo());
      return tools;
    },
  };
}

export type Toolbox = ReturnType<typeof createToolbox>;
