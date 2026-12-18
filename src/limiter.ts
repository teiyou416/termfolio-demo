export type LimitResult = "ok" | "client" | "global";

/** Decides whether one more question from a client may be answered. */
export interface Limiter {
  check(clientIP: string): Promise<LimitResult>;
}

export interface LimiterOptions {
  perMinute: number;
  perDay: number;
  globalPerDay: number;
  now?: () => number;
}

/**
 * Counts in memory: per client per minute and per day, and for the whole site
 * per day. On a server this is one process and exact. On serverless platforms
 * each instance counts on its own, so treat it as a floor and add the
 * platform's own rate limiting (see worker.ts) and a provider budget.
 */
export class MemoryLimiter implements Limiter {
  private readonly options: LimiterOptions;
  private clients = new Map<string, { minute: number; minuteCount: number; dayCount: number }>();
  private day = "";
  private total = 0;

  constructor(options: LimiterOptions) {
    this.options = options;
  }

  async check(clientIP: string): Promise<LimitResult> {
    const now = new Date(this.options.now ? this.options.now() : Date.now());
    const day = now.toISOString().slice(0, 10);
    const minute = Math.floor(now.getTime() / 60_000);

    if (day !== this.day) {
      this.day = day;
      this.total = 0;
      this.clients.clear();
    }
    if (this.total >= this.options.globalPerDay) return "global";

    let client = this.clients.get(clientIP);
    if (!client) {
      client = { minute, minuteCount: 0, dayCount: 0 };
      this.clients.set(clientIP, client);
    }
    if (client.minute !== minute) {
      client.minute = minute;
      client.minuteCount = 0;
    }
    if (client.minuteCount >= this.options.perMinute || client.dayCount >= this.options.perDay) return "client";

    client.minuteCount++;
    client.dayCount++;
    this.total++;
    return "ok";
  }
}
