/**
 * Node entry point, for running the backend on your own server:
 *
 *   node src/node.ts          (Node 24 or newer runs TypeScript directly)
 *
 * Configuration comes from environment variables, the same ones the Worker
 * uses, plus:
 *
 *   LISTEN_ADDR   host:port to listen on. Default 127.0.0.1:8787.
 *   TRUST_PROXY   set to 1 when a reverse proxy (nginx, Caddy) is in front and
 *                 sets X-Real-IP. Without it the socket address is used.
 */
import { createServer } from "node:http";
import { createApp } from "./app.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { MemoryLimiter } from "./limiter.ts";

let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  // 2 = bad configuration: a process manager should not restart in a loop.
  process.exit(2);
}

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
const handle = createApp(config, {
  fetch,
  limiter: new MemoryLimiter({
    perMinute: config.ratePerMinute,
    perDay: config.ratePerDay,
    globalPerDay: config.rateGlobalPerDay,
  }),
  log,
});

const trustProxy = process.env.TRUST_PROXY === "1";
const listen = process.env.LISTEN_ADDR || "127.0.0.1:8787";
const separator = listen.lastIndexOf(":");
const host = listen.slice(0, separator);
const port = Number(listen.slice(separator + 1));

const server = createServer(async (incoming, outgoing) => {
  try {
    const forwarded = incoming.headers["x-real-ip"];
    const clientIP = (trustProxy && typeof forwarded === "string" && forwarded) || incoming.socket.remoteAddress || "unknown";

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of incoming) {
      size += chunk.length;
      if (size > 128 * 1024) {
        outgoing.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
    const response = await handle(
      new Request(`http://${incoming.headers.host ?? "localhost"}${incoming.url ?? "/"}`, {
        method: incoming.method,
        headers: incoming.headers as Record<string, string>,
        body: hasBody ? Buffer.concat(chunks) : undefined,
      }),
      clientIP,
    );

    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) {
      outgoing.end();
      return;
    }
    const reader = response.body.getReader();
    // The visitor pressed Esc or left: cancelling the stream stops the model call.
    outgoing.on("close", () => reader.cancel().catch(() => {}));
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      outgoing.write(value);
    }
    outgoing.end();
  } catch (error) {
    log(`request failed: ${String(error)}`);
    if (!outgoing.headersSent) outgoing.writeHead(500);
    outgoing.end();
  }
});

server.listen(port, host, () => {
  log(`termfolio listening on ${host}:${port} (${config.provider}, model ${config.model}, context ${config.contextURL}${config.contextFallbackURL ? ` or ${config.contextFallbackURL}` : ""})`);
});
