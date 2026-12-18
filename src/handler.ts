import { type AgentEvent, runAgent } from "./agent.ts";
import type { Config } from "./config.ts";
import type { ContextSource } from "./context.ts";
import type { Limiter } from "./limiter.ts";
import { systemPrompt } from "./prompt.ts";
import { type ChatMessage, type Provider, UpstreamError } from "./provider.ts";
import { sseEvent } from "./sse.ts";
import type { Toolbox } from "./tools.ts";

export interface Deps {
  provider: Provider;
  context: ContextSource;
  toolbox: Toolbox;
  limiter: Limiter;
  now: () => number;
  log: (line: string) => void;
}

/** Longest assistant turn the browser may echo back as history. */
const MAX_ASSISTANT_CHARS = 4000;
const MAX_BODY_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;

export type ErrorCode = "bad_request" | "forbidden" | "rate_limited" | "quota" | "unavailable" | "empty";

interface ChatRequest {
  lang: string;
  messages: ChatMessage[];
}

/** Checks a request body against the limits. Returns the normalized request, or null. */
export function parseChatRequest(body: unknown, config: Config): ChatRequest | null {
  if (typeof body !== "object" || body === null) return null;
  const { lang, messages } = body as { lang?: unknown; messages?: unknown };
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > config.maxMessages) return null;

  const parsed: ChatMessage[] = [];
  for (const [index, message] of messages.entries()) {
    if (typeof message !== "object" || message === null) return null;
    const { role, text } = message as { role?: unknown; text?: unknown };
    // Turns must alternate starting with the visitor; no other roles exist.
    const expected = index % 2 === 0 ? "user" : "assistant";
    if (role !== expected || typeof text !== "string") return null;
    const trimmed = text.trim();
    const limit = role === "assistant" ? MAX_ASSISTANT_CHARS : config.maxInputChars;
    if (trimmed === "" || [...trimmed].length > limit) return null;
    parsed.push({ role: expected, text: trimmed });
  }
  if (parsed.length % 2 === 0) return null; // the last turn must be the visitor's

  const safeLang = typeof lang === "string" && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(lang) ? lang : "en";
  return { lang: safeLang, messages: parsed };
}

function errorResponse(status: number, code: ErrorCode, headers: Headers): Response {
  headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify({ error: code }), { status, headers });
}

/**
 * The whole backend as one function from a request to a response, so the same
 * code runs on Cloudflare Workers, Node, Deno or Bun. `clientIP` comes from the
 * platform because only it knows which header can be trusted.
 */
export function createHandler(config: Config, deps: Deps) {
  return async function handle(request: Request, clientIP: string): Promise<Response> {
    if (new URL(request.url).pathname !== "/api/chat") return new Response("Not found", { status: 404 });

    const headers = new Headers({ Vary: "Origin" });
    const origin = request.headers.get("Origin") ?? "";
    const allowed = config.origins.has(origin);
    if (allowed) headers.set("Access-Control-Allow-Origin", origin);

    if (request.method === "OPTIONS") {
      headers.set("Access-Control-Allow-Methods", "POST");
      headers.set("Access-Control-Allow-Headers", "Content-Type");
      headers.set("Access-Control-Max-Age", "86400");
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== "POST") return errorResponse(405, "bad_request", headers);
    // Browsers always send Origin on a POST fetch, so requiring an allowed one
    // keeps other websites from spending the quota through their visitors.
    if (!allowed) return errorResponse(403, "forbidden", headers);
    if (!(request.headers.get("Content-Type") ?? "").startsWith("application/json")) {
      return errorResponse(415, "bad_request", headers);
    }

    let chat: ChatRequest | null = null;
    try {
      const raw = await request.text();
      if (raw.length <= MAX_BODY_BYTES) chat = parseChatRequest(JSON.parse(raw), config);
    } catch {
      chat = null;
    }
    if (!chat) return errorResponse(400, "bad_request", headers);

    const limit = await deps.limiter.check(clientIP);
    if (limit !== "ok") {
      const code = limit === "client" ? "rate_limited" : "quota";
      deps.log(`ip=${clientIP} result=${code}`);
      return errorResponse(429, code, headers);
    }

    let siteText: string;
    try {
      siteText = await deps.context.load();
    } catch (error) {
      deps.log(`context error: ${String(error)}`);
      return errorResponse(503, "unavailable", headers);
    }

    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
    const tools = deps.toolbox.forSite(siteText);
    const today = new Date(deps.now()).toISOString().slice(0, 10);
    const answer = runAgent({
      provider: deps.provider,
      system: systemPrompt(siteText, chat.lang, today, tools.map((tool) => tool.spec.name)),
      messages: chat.messages,
      tools,
      maxOutputTokens: config.maxOutputTokens,
      maxToolCalls: config.maxToolCalls,
      toolTimeoutMs: config.toolTimeoutMs,
      signal: abort.signal,
    });

    // Wait for the first piece before committing to a 200, so that a model API
    // failure still reaches the browser as a proper error status.
    let first: IteratorResult<AgentEvent>;
    try {
      first = await answer.next();
    } catch (error) {
      clearTimeout(timeout);
      const status = error instanceof UpstreamError ? error.status : 0;
      deps.log(`ip=${clientIP} result=upstream_error status=${status} error=${String(error).slice(0, 300)}`);
      return errorResponse(502, "unavailable", headers);
    }

    let chars = 0;
    let cancelled = false;
    const used: string[] = [];
    const summary = () => `chars=${chars}${used.length > 0 ? ` tools=${used.join(",")}` : ""}`;
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for (let step = first; !step.done; step = await answer.next()) {
            const event = step.value;
            if (event.type === "text") {
              chars += [...event.text].length;
              controller.enqueue(sseEvent({ text: event.text }));
            } else if (event.type === "tool_start") {
              used.push(event.name);
              controller.enqueue(sseEvent({ tool: { id: event.id, name: event.name, args: event.args, status: "running" } }));
            } else {
              controller.enqueue(
                sseEvent({ tool: { id: event.id, status: event.ok ? "done" : "error", summary: event.summary } }),
              );
            }
          }
          if (chars === 0) {
            // Nothing came back, e.g. the reply was blocked by a safety filter.
            controller.enqueue(sseEvent({ error: "empty" satisfies ErrorCode }));
          }
          deps.log(`ip=${clientIP} result=${chars === 0 ? "empty" : "ok"} ${summary()}`);
        } catch (error) {
          if (cancelled) return;
          deps.log(`ip=${clientIP} result=stream_error ${summary()} error=${String(error).slice(0, 300)}`);
          controller.enqueue(sseEvent({ error: "unavailable" satisfies ErrorCode }));
        } finally {
          clearTimeout(timeout);
          if (!cancelled) {
            controller.enqueue(sseEvent("[DONE]"));
            controller.close();
          }
        }
      },
      // The visitor pressed Esc or left the page: stop paying for the answer.
      cancel() {
        cancelled = true;
        abort.abort();
        deps.log(`ip=${clientIP} result=aborted ${summary()}`);
      },
    });

    headers.set("Content-Type", "text/event-stream; charset=utf-8");
    headers.set("Cache-Control", "no-cache");
    headers.set("X-Accel-Buffering", "no"); // for nginx in front of a self-hosted server
    return new Response(body, { status: 200, headers });
  };
}
