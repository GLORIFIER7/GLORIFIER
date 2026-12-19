import assert from "node:assert/strict";
import { test } from "node:test";
import { getRedis } from "./redis.ts";

test("missing or unsafe configuration fails before any network call", (t) => {
  const oldUrl = process.env.UPSTASH_REDIS_REST_URL;
  const oldToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  t.after(() => {
    if (oldUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = oldUrl;
    if (oldToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = oldToken;
  });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network call");
  });
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  assert.throws(getRedis, /Configure UPSTASH_REDIS_REST_URL/);
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  for (const url of [
    "http://example.upstash.io",
    "https://example.upstash.io.evil.invalid",
    "https://user:pass@example.upstash.io",
    "https://example.upstash.io/invalid",
    "not-a-url",
  ]) {
    process.env.UPSTASH_REDIS_REST_URL = url;
    assert.throws(getRedis, /Invalid Upstash Redis HTTPS endpoint/);
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("configured client reuses its instance and performs authenticated PING with mocked transport", async (t) => {
  const oldUrl = process.env.UPSTASH_REDIS_REST_URL;
  const oldToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  t.after(() => {
    if (oldUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = oldUrl;
    if (oldToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = oldToken;
  });
  const url = "https://test-only.upstash.io";
  process.env.UPSTASH_REDIS_REST_URL = url;
  process.env.UPSTASH_REDIS_REST_TOKEN = "fake-test-token";
  const fetchMock = t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    assert.ok(String(input) === url || String(input) === url + "/pipeline");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fake-test-token");
    const body = JSON.parse(String(init?.body));
    if (String(input).endsWith("/pipeline")) {
      assert.deepEqual(body, [["ping"]]);
      return Response.json([{ result: "PONG" }]);
    }
    assert.deepEqual(body, ["ping"]);
    return Response.json({ result: "PONG" });
  });
  const redis = getRedis();
  assert.equal(redis, getRedis());
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(await redis.ping(), "PONG");
  assert.equal(fetchMock.mock.callCount(), 1);

  process.env.UPSTASH_REDIS_REST_TOKEN = "rotated-test-token";
  assert.notEqual(getRedis(), redis);
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  assert.throws(getRedis, /Configure UPSTASH_REDIS_REST_URL/);
  assert.equal(fetchMock.mock.callCount(), 1);
});
