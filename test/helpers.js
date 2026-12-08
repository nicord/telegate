import {
  createExecutionContext,
  env as testEnv,
  waitOnExecutionContext,
} from "cloudflare:test";
import { vi } from "vitest";
import worker from "../src/index.js";

export const BASE = "https://telegate.test";
export const TOKEN = "123456:TEST-TOKEN";

// A plain HTTP proxy environment: no OAuth, no rate limiter.
export function makeEnv(overrides = {}) {
  return {
    TELEGRAM_TOKEN: TOKEN,
    TELEGRAM_CHAT_ID: "100",
    CLIENT_KEY_ALPHA: "alpha-key",
    ...overrides,
  };
}

// The same, with the OAuth/MCP part switched on (real KV from the test pool).
export function makeOAuthEnv(overrides = {}) {
  return makeEnv({
    OAUTH_KV: testEnv.OAUTH_KV,
    ADMIN_KEY: "admin-key",
    ...overrides,
  });
}

export async function call(env, path, init, base = BASE) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(base + path, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

export function bearer(key, extra = {}) {
  return { Authorization: `Bearer ${key}`, ...extra };
}

export function limiter(success = true) {
  return { limit: vi.fn(async () => ({ success })) };
}

// Replaces the outgoing call to Telegram. Returns the spy.
export function mockTelegram(body, status = 200) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () =>
      typeof body === "string"
        ? new Response(body, { status })
        : Response.json(body, { status }),
    );
}

export function telegramOk(messageId = 42) {
  return mockTelegram({ ok: true, result: { message_id: messageId } });
}

export function sentPayload(spy, index = 0) {
  const [url, init] = spy.mock.calls[index];
  return { url, init, body: JSON.parse(init.body) };
}
