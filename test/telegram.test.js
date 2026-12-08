import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LEGACY_CLIENT,
  PARSE_MODES,
  sendToTelegram,
  splitText,
  validateMessage,
  withinRateLimit,
} from "../src/telegram.js";
import {
  TOKEN,
  limiter,
  makeEnv,
  mockTelegram,
  sentPayload,
  telegramOk,
} from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

describe("validateMessage", () => {
  it.each([null, "text", 42, ["a"]])("rejects a non-object body: %j", (body) => {
    expect(validateMessage(body)).toEqual({ error: "JSON object expected" });
  });

  it.each([{}, { text: 42 }, { text: "" }, { text: "  \n " }])(
    "requires a non-blank text: %j",
    (body) => {
      expect(validateMessage(body)).toEqual({ error: "'text' field required" });
    },
  );

  it("accepts a plain text up to 16384 characters and rejects one more", () => {
    expect(validateMessage({ text: "a".repeat(16384) }).message.text).toHaveLength(16384);
    expect(validateMessage({ text: "a".repeat(16385) })).toEqual({
      error: "'text' exceeds 16384 characters",
    });
  });

  it("limits a formatted text to one message", () => {
    expect(validateMessage({ text: "a".repeat(4096), parse_mode: "HTML" }).error).toBeUndefined();
    expect(validateMessage({ text: "a".repeat(4097), parse_mode: "HTML" })).toEqual({
      error: "'text' exceeds 4096 characters with 'parse_mode'",
    });
  });

  it("reports an invalid parse_mode before the length", () => {
    expect(validateMessage({ text: "a".repeat(5000), parse_mode: "x" })).toEqual({
      error: "invalid 'parse_mode'",
    });
  });

  it("counts UTF-16 code units, like Telegram", () => {
    expect(validateMessage({ text: "😀".repeat(8192) }).error).toBeUndefined();
    expect(validateMessage({ text: "😀".repeat(8193) }).error).toBeDefined();
    expect(validateMessage({ text: "😀".repeat(2049), parse_mode: "HTML" }).error).toBeDefined();
  });

  it.each(PARSE_MODES)("accepts parse_mode %s", (parse_mode) => {
    expect(validateMessage({ text: "a", parse_mode })).toEqual({
      message: { text: "a", parse_mode },
    });
  });

  it.each(["html", "", null, 1])("rejects parse_mode %j", (parse_mode) => {
    expect(validateMessage({ text: "a", parse_mode })).toEqual({
      error: "invalid 'parse_mode'",
    });
  });

  it.each([true, false])("accepts disable_notification %j", (flag) => {
    expect(validateMessage({ text: "a", disable_notification: flag })).toEqual({
      message: { text: "a", disable_notification: flag },
    });
  });

  it.each(["true", 1, null])("rejects disable_notification %j", (flag) => {
    expect(validateMessage({ text: "a", disable_notification: flag })).toEqual({
      error: "invalid 'disable_notification'",
    });
  });

  it.each([true, false])("maps disable_link_preview %j to link_preview_options", (flag) => {
    expect(validateMessage({ text: "a", disable_link_preview: flag })).toEqual({
      message: { text: "a", link_preview_options: { is_disabled: flag } },
    });
  });

  it.each(["true", 1, null])("rejects disable_link_preview %j", (flag) => {
    expect(validateMessage({ text: "a", disable_link_preview: flag })).toEqual({
      error: "invalid 'disable_link_preview'",
    });
  });

  it("turns buttons into one inline keyboard row each", () => {
    const buttons = [
      { text: "Open", url: "https://example.com/a" },
      { text: "Docs", url: "https://example.com/b", callback_data: "ignored" },
    ];
    expect(validateMessage({ text: "a", buttons })).toEqual({
      message: {
        text: "a",
        reply_markup: {
          inline_keyboard: [
            [{ text: "Open", url: "https://example.com/a" }],
            [{ text: "Docs", url: "https://example.com/b" }],
          ],
        },
      },
    });
  });

  it("accepts 8 buttons and a 64-character label", () => {
    const button = { text: "😀".repeat(64), url: "https://example.com" };
    const { message } = validateMessage({ text: "a", buttons: Array(8).fill(button) });
    expect(message.reply_markup.inline_keyboard).toHaveLength(8);
  });

  it.each([
    ["not an array", { text: "Open", url: "https://example.com" }],
    ["a string", "https://example.com"],
    ["an empty array", []],
    ["9 buttons", Array(9).fill({ text: "Open", url: "https://example.com" })],
    ["a null button", [null]],
    ["a string button", ["https://example.com"]],
    ["a missing label", [{ url: "https://example.com" }]],
    ["a blank label", [{ text: "  ", url: "https://example.com" }]],
    ["a 65-character label", [{ text: "a".repeat(65), url: "https://example.com" }]],
    ["a missing link", [{ text: "Open" }]],
    ["a non-string link", [{ text: "Open", url: 42 }]],
    ["an http link", [{ text: "Open", url: "http://example.com" }]],
    ["a javascript link", [{ text: "Open", url: "javascript:alert(1)" }]],
    ["a tg link", [{ text: "Open", url: "tg://resolve?domain=x" }]],
    ["a relative link", [{ text: "Open", url: "/path" }]],
    ["one bad button among good ones", [{ text: "Open", url: "https://example.com" }, { text: "Bad", url: "nope" }]],
  ])("rejects buttons with %s", (_, buttons) => {
    expect(validateMessage({ text: "a", buttons })).toEqual({ error: "invalid 'buttons'" });
  });

  it("drops every field it does not know, including chat_id", () => {
    const { message } = validateMessage({
      text: "a",
      chat_id: "999",
      reply_markup: {},
      method: "deleteMessage",
    });
    expect(message).toEqual({ text: "a" });
  });
});

describe("splitText", () => {
  const fits = (parts) => parts.every((part) => part.length > 0 && part.length <= 4096);

  it("leaves a text that fits untouched, whitespace included", () => {
    expect(splitText("  hello\n")).toEqual(["  hello\n"]);
    expect(splitText("a".repeat(4096))).toEqual(["a".repeat(4096)]);
  });

  it("cuts at the last paragraph break that fits", () => {
    const first = "a".repeat(3000);
    const second = "b".repeat(1000);
    const third = "c".repeat(3000);
    expect(splitText(`${first}\n\n${second}\n\n${third}`)).toEqual([
      `${first}\n\n${second}`,
      third,
    ]);
  });

  it("cuts at a line break when there is no paragraph break", () => {
    const first = "a".repeat(3000);
    const second = "b".repeat(3000);
    expect(splitText(`${first}\n${second}`)).toEqual([first, second]);
  });

  it("cuts at a space when there is no line break", () => {
    const first = "a".repeat(3000);
    const second = "b".repeat(3000);
    expect(splitText(`${first} ${second}`)).toEqual([first, second]);
  });

  it("prefers a late line break to an early paragraph break", () => {
    const text = `${"a".repeat(100)}\n\n${"b".repeat(3500)}\n${"c".repeat(3000)}`;
    expect(splitText(text)).toEqual([`${"a".repeat(100)}\n\n${"b".repeat(3500)}`, "c".repeat(3000)]);
  });

  it("cuts mid-word rather than using a separator in the first half", () => {
    const text = `${"a".repeat(100)} ${"b".repeat(5000)}`;
    const parts = splitText(text);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toHaveLength(4096);
    expect(parts.join("")).toBe(text);
  });

  it("cuts a text without any separator at the limit", () => {
    const parts = splitText("a".repeat(10000));
    expect(parts.map((part) => part.length)).toEqual([4096, 4096, 1808]);
  });

  it("never cuts inside a surrogate pair", () => {
    const text = `a${"😀".repeat(4000)}`;
    const parts = splitText(text);
    expect(parts[0]).toHaveLength(4095);
    expect(parts.join("")).toBe(text);
    expect(fits(parts)).toBe(true);
    for (const part of parts) expect(part.isWellFormed()).toBe(true);
  });

  it("drops the whitespace around a cut and any part left empty", () => {
    expect(splitText(`${" ".repeat(5000)}hello`)).toEqual(["hello"]);
    const parts = splitText(`${"a".repeat(4000)}  \n\n  ${"b".repeat(4000)}`);
    expect(parts).toEqual(["a".repeat(4000), "b".repeat(4000)]);
  });

  it("keeps the longest accepted text within 8 parts that all fit", () => {
    const text = `${"word ".repeat(3276)}end!`;
    expect(text).toHaveLength(16384);
    const parts = splitText(text);
    expect(fits(parts)).toBe(true);
    expect(parts.length).toBeLessThanOrEqual(8);
    expect(parts.join(" ")).toBe(text);
  });
});

describe("withinRateLimit", () => {
  it("allows everything without a limiter binding", async () => {
    expect(await withinRateLimit({}, "ALPHA")).toBe(true);
  });

  it("uses one counter per client", async () => {
    const RATE_LIMITER = limiter(true);
    expect(await withinRateLimit({ RATE_LIMITER }, "ALPHA")).toBe(true);
    expect(RATE_LIMITER.limit).toHaveBeenCalledWith({ key: "send:ALPHA" });
  });

  it("reports when the limit is exceeded", async () => {
    expect(await withinRateLimit({ RATE_LIMITER: limiter(false) }, "ALPHA")).toBe(false);
  });
});

describe("sendToTelegram", () => {
  const message = { text: "hello" };

  it("answers 503 without a token, and does not call Telegram", async () => {
    const spy = telegramOk();
    const result = await sendToTelegram(makeEnv({ TELEGRAM_TOKEN: undefined }), "ALPHA", message);
    expect(result).toEqual({ status: 503, data: { ok: false, error: "proxy not configured" } });
    expect(spy).not.toHaveBeenCalled();
  });

  it("answers 503 when the client has no chat at all", async () => {
    const spy = telegramOk();
    const result = await sendToTelegram(makeEnv({ TELEGRAM_CHAT_ID: undefined }), "ALPHA", message);
    expect(result.status).toBe(503);
    expect(spy).not.toHaveBeenCalled();
  });

  it("posts to sendMessage with the token and the default chat", async () => {
    const spy = telegramOk(7);
    const result = await sendToTelegram(makeEnv(), "ALPHA", {
      text: "hello",
      parse_mode: "HTML",
      disable_notification: true,
    });
    expect(result).toEqual({ status: 200, data: { ok: true, message_id: 7 } });
    const { url, init, body } = sentPayload(spy);
    expect(url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(init.method).toBe("POST");
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(body).toEqual({
      chat_id: "100",
      text: "hello",
      parse_mode: "HTML",
      disable_notification: true,
    });
  });

  it("forwards the buttons as reply_markup", async () => {
    const spy = telegramOk();
    const { message: withButtons } = validateMessage({
      text: "hello",
      buttons: [{ text: "Open", url: "https://example.com" }],
    });
    await sendToTelegram(makeEnv(), "ALPHA", withButtons);
    expect(sentPayload(spy).body).toEqual({
      chat_id: "100",
      text: "hello",
      reply_markup: { inline_keyboard: [[{ text: "Open", url: "https://example.com" }]] },
    });
  });

  it("forwards the link preview option", async () => {
    const spy = telegramOk();
    const { message: quiet } = validateMessage({ text: "https://example.com", disable_link_preview: true });
    await sendToTelegram(makeEnv(), "ALPHA", quiet);
    expect(sentPayload(spy).body.link_preview_options).toEqual({ is_disabled: true });
  });

  it("sends a long text as several messages, in order, with the buttons last", async () => {
    let nextId = 10;
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ ok: true, result: { message_id: nextId++ } }));
    const first = "a".repeat(3000);
    const second = "b".repeat(3000);
    const third = "c".repeat(3000);
    const { message: long } = validateMessage({
      text: `${first}\n\n${second}\n\n${third}`,
      disable_notification: true,
      disable_link_preview: true,
      buttons: [{ text: "Open", url: "https://example.com" }],
    });
    const result = await sendToTelegram(makeEnv(), "ALPHA", long);
    expect(result).toEqual({
      status: 200,
      data: { ok: true, message_id: 10, message_ids: [10, 11, 12] },
    });
    expect(spy).toHaveBeenCalledTimes(3);
    expect([0, 1, 2].map((i) => sentPayload(spy, i).body.text)).toEqual([first, second, third]);
    for (const i of [0, 1, 2]) {
      const { body } = sentPayload(spy, i);
      expect(body.chat_id).toBe("100");
      expect(body.disable_notification).toBe(true);
      expect(body.link_preview_options).toEqual({ is_disabled: true });
    }
    expect(sentPayload(spy, 0).body.reply_markup).toBeUndefined();
    expect(sentPayload(spy, 1).body.reply_markup).toBeUndefined();
    expect(sentPayload(spy, 2).body.reply_markup).toEqual({
      inline_keyboard: [[{ text: "Open", url: "https://example.com" }]],
    });
  });

  it("stops at the first part that fails and says how far it got", async () => {
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 10 } }))
      .mockResolvedValueOnce(
        Response.json({ ok: false, error_code: 400, description: "Bad Request" }, { status: 400 }),
      );
    const text = `${"a".repeat(3000)}\n${"b".repeat(3000)}\n${"c".repeat(3000)}`;
    const result = await sendToTelegram(makeEnv(), "ALPHA", { text });
    expect(result).toEqual({
      status: 502,
      data: {
        ok: false,
        error: "rejected by Telegram",
        telegram_code: 400,
        telegram_description: "Bad Request",
        parts_sent: 1,
        parts_total: 3,
      },
    });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("reports parts_sent 0 when the first of several parts fails", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("network"));
    const result = await sendToTelegram(makeEnv(), "ALPHA", { text: "a".repeat(5000) });
    expect(result.data).toEqual({
      ok: false,
      error: "Telegram unreachable",
      parts_sent: 0,
      parts_total: 2,
    });
  });

  it("prefers the client's own chat", async () => {
    const spy = telegramOk();
    await sendToTelegram(makeEnv({ TELEGRAM_CHAT_ID_ALPHA: "200" }), "ALPHA", message);
    expect(sentPayload(spy).body.chat_id).toBe("200");
  });

  it("works with only the client's own chat", async () => {
    const spy = telegramOk();
    const env = makeEnv({ TELEGRAM_CHAT_ID: undefined, TELEGRAM_CHAT_ID_ALPHA: "200" });
    expect((await sendToTelegram(env, "ALPHA", message)).status).toBe(200);
    expect(sentPayload(spy).body.chat_id).toBe("200");
  });

  it("falls back to the default chat when the client's own chat is empty", async () => {
    const spy = telegramOk();
    await sendToTelegram(makeEnv({ TELEGRAM_CHAT_ID_ALPHA: "" }), "ALPHA", message);
    expect(sentPayload(spy).body.chat_id).toBe("100");
  });

  it("never gives the legacy client a chat of its own", async () => {
    const spy = telegramOk();
    const env = makeEnv({ [`TELEGRAM_CHAT_ID_${LEGACY_CLIENT}`]: "300" });
    await sendToTelegram(env, LEGACY_CLIENT, message);
    expect(sentPayload(spy).body.chat_id).toBe("100");
  });

  it("reports a null message_id when Telegram omits it", async () => {
    mockTelegram({ ok: true });
    const result = await sendToTelegram(makeEnv(), "ALPHA", message);
    expect(result).toEqual({ status: 200, data: { ok: true, message_id: null } });
  });

  it("relays Telegram's rate limit with retry_after", async () => {
    mockTelegram(
      { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 17 } },
      429,
    );
    expect(await sendToTelegram(makeEnv(), "ALPHA", message)).toEqual({
      status: 429,
      data: { ok: false, error: "rate limited by Telegram", retry_after: 17 },
      headers: { "Retry-After": "17" },
    });
  });

  it("treats a 429 without a usable retry_after as a plain rejection", async () => {
    mockTelegram({ ok: false, error_code: 429, description: "Too Many Requests" }, 429);
    const result = await sendToTelegram(makeEnv(), "ALPHA", message);
    expect(result.status).toBe(502);
    expect(result.data.telegram_code).toBe(429);
  });

  it("reports a rejection with Telegram's code and description", async () => {
    mockTelegram({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, 400);
    expect(await sendToTelegram(makeEnv(), "ALPHA", message)).toEqual({
      status: 502,
      data: {
        ok: false,
        error: "rejected by Telegram",
        telegram_code: 400,
        telegram_description: "Bad Request: chat not found",
      },
    });
  });

  it("treats ok:false inside a 200 as a rejection", async () => {
    mockTelegram({ ok: false, error_code: 403, description: "Forbidden" });
    const result = await sendToTelegram(makeEnv(), "ALPHA", message);
    expect(result.status).toBe(502);
    expect(result.data.telegram_code).toBe(403);
  });

  it("treats ok:true inside an error status as a rejection", async () => {
    mockTelegram({ ok: true, result: { message_id: 1 } }, 500);
    const result = await sendToTelegram(makeEnv(), "ALPHA", message);
    expect(result.status).toBe(502);
    expect(result.data.telegram_code).toBe(500);
  });

  it("falls back to the HTTP status for a non-JSON answer", async () => {
    mockTelegram("<html>Bad Gateway</html>", 502);
    expect(await sendToTelegram(makeEnv(), "ALPHA", message)).toEqual({
      status: 502,
      data: {
        ok: false,
        error: "rejected by Telegram",
        telegram_code: 502,
        telegram_description: null,
      },
    });
  });

  it("answers 504 on timeout", async () => {
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    vi.spyOn(globalThis, "fetch").mockRejectedValue(timeout);
    expect(await sendToTelegram(makeEnv(), "ALPHA", message)).toEqual({
      status: 504,
      data: { ok: false, error: "Telegram did not answer in time, outcome unknown" },
    });
  });

  it("answers 502 on a network error, without leaking the token", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new TypeError(`fetch failed: https://api.telegram.org/bot${TOKEN}/sendMessage`),
    );
    const result = await sendToTelegram(makeEnv(), "ALPHA", message);
    expect(result).toEqual({ status: 502, data: { ok: false, error: "Telegram unreachable" } });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("answers 502 when fetch rejects with a non-error value", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(undefined);
    expect((await sendToTelegram(makeEnv(), "ALPHA", message)).status).toBe(502);
  });
});
