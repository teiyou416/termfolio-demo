import { htmlToText } from "./tools.ts";

/** Loads the site's llms.txt over HTTP and caches it for a while. */
export interface ContextSource {
  load(): Promise<string>;
}

export interface ContextOptions {
  url: string;
  /** Page to read when `url` does not exist, normally the home page. Empty for none. */
  fallbackURL?: string;
  ttlSeconds: number;
  maxChars: number;
  fetch: typeof fetch;
  now: () => number;
}

const MAX_PAGE_LINKS = 30;

/** No llms.txt at this address. Static hosts often answer a missing file with the home page and status 200. */
class Missing extends Error {}

/** A page as knowledge base: its text, then its links to the same site so that read_page can follow them. */
export function pageAsContext(html: string, pageURL: string): string {
  const { title, text } = htmlToText(html);
  const page = new URL(pageURL);
  const links = new Map<string, string>();
  for (const match of html.matchAll(/<a\s[^>]*?href\s*=\s*["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let url: URL;
    try {
      url = new URL(match[1].replace(/&amp;/g, "&"), page);
    } catch {
      continue;
    }
    url.hash = "";
    if (url.origin !== page.origin || url.href === page.href || links.has(url.href)) continue;
    if (/\.(png|jpe?g|gif|svg|webp|ico|css|js|zip|pdf|xml|json|txt)$/i.test(url.pathname)) continue;
    links.set(url.href, match[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 80));
    if (links.size >= MAX_PAGE_LINKS) break;
  }
  const list = [...links].map(([href, label]) => `- ${label ? `${label}: ` : ""}${href}`);
  return [title ? `# ${title}` : "", text, list.length > 0 ? `Other pages of this site:\n${list.join("\n")}` : ""]
    .filter(Boolean)
    .join("\n\n");
}

export function createContextSource(options: ContextOptions): ContextSource {
  let cached: { text: string; at: number } | undefined;
  let pending: Promise<string> | undefined;

  async function fetchText(url: string): Promise<string> {
    const response = await options.fetch(url, { headers: { Accept: "text/plain, text/html;q=0.8" } });
    if (response.status === 404 || response.status === 410) throw new Missing(`nothing at ${url}`);
    if (!response.ok) throw new Error(`context fetch failed with status ${response.status}`);
    return (await response.text()).trim();
  }

  async function llmsTxt(): Promise<string> {
    const text = await fetchText(options.url);
    if (/^<(!doctype|html)/i.test(text)) throw new Missing("context URL returned an HTML page, not llms.txt");
    return text;
  }

  async function refresh(): Promise<string> {
    let text: string;
    try {
      text = await llmsTxt();
    } catch (error) {
      if (!(error instanceof Missing) || !options.fallbackURL) throw error;
      text = pageAsContext(await fetchText(options.fallbackURL), options.fallbackURL);
    }
    if (text === "") throw new Error("context is empty");
    cached = { text: text.slice(0, options.maxChars), at: options.now() };
    return cached.text;
  }

  return {
    async load() {
      if (cached && options.now() - cached.at < options.ttlSeconds * 1000) return cached.text;
      pending ??= refresh().finally(() => {
        pending = undefined;
      });
      try {
        return await pending;
      } catch (error) {
        // A stale copy beats no answer while the site is briefly unreachable.
        if (cached) return cached.text;
        throw error;
      }
    },
  };
}
