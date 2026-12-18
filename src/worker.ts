/** Cloudflare Workers entry point. */
import { createApp } from "./app.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { type Limiter, type LimitResult, MemoryLimiter } from "./limiter.ts";

interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

interface Env extends Record<string, unknown> {
  /** Optional Workers Rate Limiting binding, see wrangler.toml. */
  CLIENT_RATE_LIMITER?: RateLimitBinding;
}

/**
 * Per-minute limiting uses the Workers Rate Limiting binding when it is
 * configured, because it counts across all instances of the Worker. Daily
 * limits fall back to in-memory counters, which each instance keeps on its
 * own: they slow abuse down but are not exact. Set a budget at the model
 * provider as the hard cap.
 */
class WorkerLimiter implements Limiter {
  private readonly binding: RateLimitBinding | undefined;
  private readonly memory: MemoryLimiter;

  constructor(binding: RateLimitBinding | undefined, memory: MemoryLimiter) {
    this.binding = binding;
    this.memory = memory;
  }

  async check(clientIP: string): Promise<LimitResult> {
    if (this.binding && !(await this.binding.limit({ key: clientIP })).success) return "client";
    return this.memory.check(clientIP);
  }
}

// Workers' fetch must not be called as a method of another object, which is
// what passing the bare function into an options object would lead to.
const globalFetch: typeof fetch = (input, init) => fetch(input, init);

// Built once per Worker instance so the caches and counters survive between requests.
let handle: ReturnType<typeof createApp> | undefined;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!handle) {
      try {
        const config = loadConfig(env);
        const memory = new MemoryLimiter({
          perMinute: config.ratePerMinute,
          perDay: config.ratePerDay,
          globalPerDay: config.rateGlobalPerDay,
        });
        handle = createApp(config, {
          fetch: globalFetch,
          limiter: new WorkerLimiter(env.CLIENT_RATE_LIMITER, memory),
          log: (line) => console.log(line),
        });
      } catch (error) {
        if (!(error instanceof ConfigError)) throw error;
        console.error(error.message);
        return new Response(JSON.stringify({ error: "unavailable" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
    }
    // Set by Cloudflare itself; a client cannot forge it.
    return handle(request, request.headers.get("CF-Connecting-IP") ?? "unknown");
  },
};
