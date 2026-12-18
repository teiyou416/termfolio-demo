import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryLimiter } from "../src/limiter.ts";

test("memory limiter windows", async () => {
  let now = Date.parse("2026-12-18T10:00:00Z");
  const limiter = new MemoryLimiter({ perMinute: 2, perDay: 3, globalPerDay: 4, now: () => now });

  assert.equal(await limiter.check("a"), "ok");
  assert.equal(await limiter.check("a"), "ok");
  assert.equal(await limiter.check("a"), "client", "third request in a minute");
  now += 60_000;
  assert.equal(await limiter.check("a"), "ok", "next minute");
  now += 60_000;
  assert.equal(await limiter.check("a"), "client", "fourth request in a day");
  assert.equal(await limiter.check("b"), "ok", "another client");
  assert.equal(await limiter.check("c"), "global", "fifth request overall");
  now += 24 * 60 * 60_000;
  assert.equal(await limiter.check("a"), "ok", "next day resets every counter");
});
