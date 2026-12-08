import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TOKEN,
  bearer,
  call,
  limiter,
  makeEnv,
  makeOAuthEnv,
  mockTelegram,
  sentPayload,
  telegramOk,
} from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

const post = (key, body, headers = {}) => ({
  method: "POST",
  headers: bearer(key, headers),
  body: typeof body === "string" ? body : JSON.stringify(body),
});

describe("authentication", () => {
  it.each(["/ping", "/send", "/", "/anything"])("answers 401 missing on %s without a header", async (path) => {
    const response = await call(makeEnv(), path);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, auth: "missing" });
  });

  it("answers 401 not-configured when no client key exists", async () => {
    const env = makeEnv({ CLIENT_KEY_ALPHA: undefined });
    const response = await call(env, "/ping", { headers: bearer("alpha-key") });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, auth: "not-configured" });
  });

  it.each([
    ["a wrong key", { Authorization: "Bearer wrong" }],
    ["another scheme", { Authorization: "Basic alpha-key" }],
    ["the bare key", { Authorization: "alpha-key" }],
    ["a lowercase scheme", { Authorization: "bearer alpha-key" }],
    ["a key with a suffix", { Authorization: "Bearer alpha-key2" }],
  ])("answers 401 incorrect for %s", async (_, headers) => {
    const response = await call(makeEnv(), "/ping", { headers });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, auth: "incorrect" });
  });

  it("ignores empty, non-string and bare-prefix key variables", async () => {
    const env = makeEnv({
      CLIENT_KEY: "",
      CLIENT_KEY_: "bare-prefix",
      CLIENT_KEY_EMPTY: "",
      CLIENT_KEY_BINDING: { not: "a string" },
    });
    for (const key of ["", "bare-prefix", "[object Object]"]) {
      const response = await call(env, "/ping", { headers: { Authorization: `Bearer ${key}` } });
      expect(response.status).toBe(401);
    }
    expect((await call(env, "/ping", { headers: bearer("alpha-key") })).status).toBe(200);
  });

  it("names the client a key belongs to", async () => {
    const env = makeEnv({ CLIENT_KEY_BETA: "beta-key" });
    const alpha = await call(env, "/ping", { headers: bearer("alpha-key") });
    const beta = await call(env, "/ping", { headers: bearer("beta-key") });
    expect(await alpha.json()).toEqual({ ok: true, auth: "ok", client: "ALPHA" });
    expect(await beta.json()).toEqual({ ok: true, auth: "ok", client: "BETA" });
  });

  it("accepts the legacy CLIENT_KEY as client default", async () => {
    const env = makeEnv({ CLIENT_KEY: "legacy-key" });
    const response = await call(env, "/ping", { headers: bearer("legacy-key") });
    expect(await response.json()).toEqual({ ok: true, auth: "ok", client: "default" });
  });

  it("keeps the first client when two share the same key", async () => {
    const env = makeEnv({ CLIENT_KEY: "alpha-key" });
    const response = await call(env, "/ping", { headers: bearer("alpha-key") });
    expect((await response.json()).client).toBe("default");
  });
});

describe("routing", () => {
  it("answers 405 on /ping with another method", async () => {
    const response = await call(makeEnv(), "/ping", post("alpha-key", {}));
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET");
    expect(await response.json()).toEqual({ ok: false, error: "method not allowed" });
  });

  it("answers 405 on /send with another method", async () => {
    const response = await call(makeEnv(), "/send", { headers: bearer("alpha-key") });
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
  });

  it("answers 404 on an unknown route, once authenticated", async () => {
    const response = await call(makeEnv(), "/nope", { headers: bearer("alpha-key") });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "unknown route" });
  });

  it("never caches a response", async () => {
    const response = await call(makeEnv(), "/ping", { headers: bearer("alpha-key") });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("POST /send", () => {
  it("sends the message and returns its id", async () => {
    const spy = telegramOk(123);
    const response = await call(makeEnv(), "/send", post("alpha-key", { text: "hello" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, message_id: 123 });
    expect(sentPayload(spy).body).toEqual({ chat_id: "100", text: "hello" });
  });

  it("sends to the chat of the authenticated client", async () => {
    const spy = telegramOk();
    const env = makeEnv({ CLIENT_KEY_BETA: "beta-key", TELEGRAM_CHAT_ID_BETA: "200" });
    await call(env, "/send", post("beta-key", { text: "to beta" }));
    await call(env, "/send", post("alpha-key", { text: "to alpha" }));
    expect(sentPayload(spy, 0).body.chat_id).toBe("200");
    expect(sentPayload(spy, 1).body.chat_id).toBe("100");
  });

  it("splits a long text and lists every message id", async () => {
    let nextId = 1;
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ ok: true, result: { message_id: nextId++ } }));
    const text = `${"a".repeat(4000)}\n\n${"b".repeat(4000)}`;
    const response = await call(makeEnv(), "/send", post("alpha-key", { text }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, message_id: 1, message_ids: [1, 2] });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("counts a split message once against the rate limit", async () => {
    telegramOk();
    const RATE_LIMITER = limiter(true);
    await call(makeEnv({ RATE_LIMITER }), "/send", post("alpha-key", { text: "a".repeat(9000) }));
    expect(RATE_LIMITER.limit).toHaveBeenCalledTimes(1);
  });

  it("ignores a chat_id provided by the client", async () => {
    const spy = telegramOk();
    await call(makeEnv(), "/send", post("alpha-key", { text: "hello", chat_id: "999" }));
    expect(sentPayload(spy).body.chat_id).toBe("100");
  });

  it("answers 400 on invalid JSON", async () => {
    const spy = telegramOk();
    const response = await call(makeEnv(), "/send", post("alpha-key", "{"));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid JSON" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("answers 400 with the validation error", async () => {
    const spy = telegramOk();
    const response = await call(makeEnv(), "/send", post("alpha-key", { text: "a", parse_mode: "x" }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid 'parse_mode'" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("answers 413 above 64 KiB, counted in bytes", async () => {
    const spy = telegramOk();
    const tooLarge = await call(makeEnv(), "/send", post("alpha-key", "é".repeat(32769)));
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({ ok: false, error: "body too large" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("accepts a body of exactly 64 KiB", async () => {
    telegramOk();
    const padding = " ".repeat(64 * 1024 - '{"text":"a"}'.length);
    const response = await call(makeEnv(), "/send", post("alpha-key", `{"text":"a"${padding}}`));
    expect(response.status).toBe(200);
  });

  it("answers 429 when the client exceeds the proxy's rate limit", async () => {
    const spy = telegramOk();
    const RATE_LIMITER = limiter(false);
    const response = await call(makeEnv({ RATE_LIMITER }), "/send", post("alpha-key", { text: "a" }));
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ ok: false, error: "too many requests" });
    expect(RATE_LIMITER.limit).toHaveBeenCalledWith({ key: "send:ALPHA" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("does not count unauthenticated requests against the limit", async () => {
    const RATE_LIMITER = limiter(true);
    await call(makeEnv({ RATE_LIMITER }), "/send", post("wrong", { text: "a" }));
    expect(RATE_LIMITER.limit).not.toHaveBeenCalled();
  });

  it("relays Telegram's status, body and Retry-After header", async () => {
    mockTelegram({ ok: false, error_code: 429, parameters: { retry_after: 5 } }, 429);
    const response = await call(makeEnv(), "/send", post("alpha-key", { text: "a" }));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("5");
    expect((await response.json()).retry_after).toBe(5);
  });

  it("answers 503 when the proxy has no token", async () => {
    const env = makeEnv({ TELEGRAM_TOKEN: undefined });
    const response = await call(env, "/send", post("alpha-key", { text: "a" }));
    expect(response.status).toBe(503);
  });

  it("hides the details of an unexpected error", async () => {
    const RATE_LIMITER = {
      limit: async () => {
        throw new Error(`boom https://api.telegram.org/bot${TOKEN}/sendMessage`);
      },
    };
    const response = await call(makeEnv({ RATE_LIMITER }), "/send", post("alpha-key", { text: "a" }));
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error: "internal error" });
    expect(text).not.toContain(TOKEN);
  });
});

describe("without the OAuth KV", () => {
  it("behaves as a plain HTTP proxy", async () => {
    const env = makeOAuthEnv({ OAUTH_KV: undefined });
    expect((await call(env, "/ping", { headers: bearer("alpha-key") })).status).toBe(200);
    expect((await call(env, "/.well-known/oauth-authorization-server")).status).toBe(401);
    expect((await call(env, "/mcp", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await call(env, "/authorize")).status).toBe(503);
    expect((await call(env, "/admin/revoke", { method: "POST" })).status).toBe(503);
  });
});

describe("with OAuth configuration", () => {
  it("still serves /ping and /send", async () => {
    telegramOk(9);
    const env = makeOAuthEnv();
    const ping = await call(env, "/ping", { headers: bearer("alpha-key") });
    expect(await ping.json()).toEqual({ ok: true, auth: "ok", client: "ALPHA" });
    const send = await call(env, "/send", post("alpha-key", { text: "a" }));
    expect(await send.json()).toEqual({ ok: true, message_id: 9 });
    expect((await call(env, "/ping")).status).toBe(401);
  });

  it("identifies itself by the address it is reached at", async () => {
    const env = makeOAuthEnv();
    for (const base of ["https://telegate.test", "https://other.example", "http://localhost:8787"]) {
      const metadata = await call(env, "/.well-known/oauth-authorization-server", undefined, base);
      expect(await metadata.json()).toMatchObject({
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
      });
      const resource = await call(env, "/.well-known/oauth-protected-resource/mcp", undefined, base);
      expect((await resource.json()).resource).toBe(`${base}/mcp`);
    }
  });

  it("serves only the HTTP routes on an address that cannot host OAuth", async () => {
    const env = makeOAuthEnv();
    const base = "http://telegate.test";
    expect((await call(env, "/ping", { headers: bearer("alpha-key") }, base)).status).toBe(200);
    const metadata = await call(env, "/.well-known/oauth-authorization-server", undefined, base);
    expect(metadata.status).toBe(401);
    expect(await metadata.json()).toEqual({ ok: false, auth: "missing" });
    // Asked twice: the refusal is remembered, not recomputed.
    expect((await call(env, "/mcp", { method: "POST", body: "{}" }, base)).status).toBe(401);
  });

  it("throttles client registration", async () => {
    const RATE_LIMITER = limiter(false);
    const response = await call(makeOAuthEnv({ RATE_LIMITER }), "/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ ok: false, error: "too many requests" });
    expect(RATE_LIMITER.limit).toHaveBeenCalledWith({ key: "register" });
  });

  it("lets a registration through under the limit", async () => {
    const RATE_LIMITER = limiter(true);
    const response = await call(makeOAuthEnv({ RATE_LIMITER }), "/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Test",
        redirect_uris: ["https://app.example/callback"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(response.status).toBe(201);
    expect(RATE_LIMITER.limit).toHaveBeenCalledWith({ key: "register" });
  });

  it("does not throttle other routes with the registration counter", async () => {
    const RATE_LIMITER = limiter(true);
    await call(makeOAuthEnv({ RATE_LIMITER }), "/ping", { headers: bearer("alpha-key") });
    expect(RATE_LIMITER.limit).not.toHaveBeenCalled();
  });
});
