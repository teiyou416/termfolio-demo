import type { Config } from "./config.ts";
import { createContextSource } from "./context.ts";
import { geminiProvider } from "./gemini.ts";
import { createHandler } from "./handler.ts";
import type { Limiter } from "./limiter.ts";
import { openaiProvider } from "./openai.ts";
import { createToolbox } from "./tools.ts";

export interface Platform {
  fetch: typeof fetch;
  limiter: Limiter;
  log: (line: string) => void;
}

/** Wires the backend together. Everything a platform (Workers, Node) must supply is in `Platform`. */
export function createApp(config: Config, platform: Platform) {
  const { fetch } = platform;
  const model = { apiKey: config.apiKey, model: config.model, baseURL: config.baseURL, fetch };
  return createHandler(config, {
    provider: config.provider === "openai" ? openaiProvider(model) : geminiProvider(model),
    context: createContextSource({
      url: config.contextURL,
      fallbackURL: config.contextFallbackURL,
      ttlSeconds: config.contextTTLSeconds,
      maxChars: config.maxContextChars,
      fetch,
      now: Date.now,
    }),
    toolbox: createToolbox({
      contextURL: config.contextURL,
      githubUser: config.githubUser,
      githubToken: config.githubToken,
      enabled: config.tools,
      maxChars: config.maxToolChars,
      cacheSeconds: config.toolCacheSeconds,
      fetch,
      now: Date.now,
    }),
    limiter: platform.limiter,
    now: Date.now,
    log: platform.log,
  });
}
