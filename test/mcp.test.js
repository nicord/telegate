import { afterEach, describe, expect, it, vi } from "vitest";
import { mcpHandler } from "../src/mcp.js";
import { BASE, limiter, makeEnv, mockTelegram, sentPayload, telegramOk } from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

const ctx = (client = "ALPHA") => ({ props: { client } });

function rpc(method, params, id = 1) {
  return new Request(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

async function callTool(args, env = makeEnv(), context = ctx()) {
  const request = rpc("tools/call", { name: "send_message", arguments: args });
  const response = await mcpHandler.fetch(request, env, context);
  expect(response.status).toBe(200);
  const { result } = await response.json();
  return { result, data: JSON.parse(result.content[0].text) };
}

describe("MCP endpoint", () => {
  it.each([
    ["no props", {}],
    ["no client", { props: {} }],
    ["an empty client", { props: { client: "" } }],
    ["a non-string client", { props: { client: 42 } }],
  ])("answers 403 for a grant with %s", async (_, context) => {
    const response = await mcpHandler.fetch(rpc("tools/list"), makeEnv(), context);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: "grant has no client" });
  });

  it.each(["GET", "DELETE", "PUT"])("answers 405 to %s", async (method) => {
    const request = new Request(`${BASE}/mcp`, { method });
    const response = await mcpHandler.fetch(request, makeEnv(), ctx());
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
  });

  it("hides the details of an unexpected error", async () => {
    const broken = {
      get props() {
        throw new Error("boom");
      },
    };
    const response = await mcpHandler.fetch(rpc("tools/list"), makeEnv(), broken);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ ok: false, error: "internal error" });
  });

  it("answers initialize with its name and the tools capability", async () => {
    const request = rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    const response = await mcpHandler.fetch(request, makeEnv(), ctx());
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    const { result } = await response.json();
    expect(result.protocolVersion).toBe("2025-06-18");
    expect(result.serverInfo.name).toBe("telegate");
    expect(result.capabilities.tools).toBeDefined();
  });

  it("accepts a notification", async () => {
    const request = new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect((await mcpHandler.fetch(request, makeEnv(), ctx())).status).toBe(202);
  });

  it("rejects a body that is not JSON-RPC", async () => {
    const request = new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: "{",
    });
    expect((await mcpHandler.fetch(request, makeEnv(), ctx())).status).toBe(400);
  });

  it("lists exactly one tool, with no way to choose the chat", async () => {
    const response = await mcpHandler.fetch(rpc("tools/list"), makeEnv(), ctx());
    const { result } = await response.json();
    expect(result.tools.map((tool) => tool.name)).toEqual(["send_message"]);
    const [tool] = result.tools;
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual([
      "buttons",
      "disable_link_preview",
      "disable_notification",
      "parse_mode",
      "text",
    ]);
    expect(tool.inputSchema.required).toEqual(["text"]);
    expect(tool.annotations.readOnlyHint).toBe(false);
  });

  it("answers an unknown tool with an error", async () => {
    const request = rpc("tools/call", { name: "delete_message", arguments: {} });
    const body = await (await mcpHandler.fetch(request, makeEnv(), ctx())).json();
    expect(body.error ?? body.result.isError).toBeTruthy();
  });
});

describe("send_message tool", () => {
  it("sends the message to the chat of the grant's client", async () => {
    const spy = telegramOk(55);
    const env = makeEnv({ TELEGRAM_CHAT_ID_BETA: "200" });
    const { result, data } = await callTool(
      { text: "hello", parse_mode: "HTML", disable_notification: true },
      env,
      ctx("BETA"),
    );
    expect(result.isError).toBe(false);
    expect(data).toEqual({ ok: true, message_id: 55 });
    expect(sentPayload(spy).body).toEqual({
      chat_id: "200",
      text: "hello",
      parse_mode: "HTML",
      disable_notification: true,
    });
  });

  it("ignores a chat_id argument", async () => {
    const spy = telegramOk();
    await callTool({ text: "hello", chat_id: "999" });
    expect(sentPayload(spy).body.chat_id).toBe("100");
  });

  it("hides link previews on request", async () => {
    const spy = telegramOk();
    await callTool({ text: "https://example.com", disable_link_preview: true });
    expect(sentPayload(spy).body.link_preview_options).toEqual({ is_disabled: true });
  });

  it("splits a long text and lists every message id", async () => {
    let nextId = 1;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ ok: true, result: { message_id: nextId++ } }),
    );
    const { result, data } = await callTool({ text: `${"a".repeat(4000)}\n${"b".repeat(4000)}` });
    expect(result.isError).toBe(false);
    expect(data).toEqual({ ok: true, message_id: 1, message_ids: [1, 2] });
  });

  it("sends link buttons", async () => {
    const spy = telegramOk();
    const { data } = await callTool({
      text: "hello",
      buttons: [{ text: "Open", url: "https://example.com" }],
    });
    expect(data.ok).toBe(true);
    expect(sentPayload(spy).body.reply_markup).toEqual({
      inline_keyboard: [[{ text: "Open", url: "https://example.com" }]],
    });
  });

  it.each([
    ["a blank text", { text: "   " }, "'text' field required"],
    ["a text that is too long", { text: "a".repeat(16385) }, "'text' exceeds 16384 characters"],
    ["a formatted text that is too long", { text: "a".repeat(4097), parse_mode: "HTML" }, "'text' exceeds 4096 characters with 'parse_mode'"],
    ["a non-https button", { text: "a", buttons: [{ text: "Open", url: "http://example.com" }] }, "invalid 'buttons'"],
  ])("reports %s as a tool error, without calling Telegram", async (_, args, error) => {
    const spy = telegramOk();
    const { result, data } = await callTool(args);
    expect(result.isError).toBe(true);
    expect(data).toEqual({ ok: false, error });
    expect(spy).not.toHaveBeenCalled();
  });

  it.each([
    ["a missing text", {}],
    ["an unknown parse_mode", { text: "a", parse_mode: "x" }],
    ["a non-boolean disable_notification", { text: "a", disable_notification: "yes" }],
  ])("rejects %s at the schema level", async (_, args) => {
    const spy = telegramOk();
    const request = rpc("tools/call", { name: "send_message", arguments: args });
    const body = await (await mcpHandler.fetch(request, makeEnv(), ctx())).json();
    expect(body.error ?? body.result.isError).toBeTruthy();
    expect(spy).not.toHaveBeenCalled();
  });

  it("applies the client's rate limit", async () => {
    const spy = telegramOk();
    const RATE_LIMITER = limiter(false);
    const { result, data } = await callTool({ text: "hello" }, makeEnv({ RATE_LIMITER }));
    expect(result.isError).toBe(true);
    expect(data).toEqual({ ok: false, error: "too many requests" });
    expect(RATE_LIMITER.limit).toHaveBeenCalledWith({ key: "send:ALPHA" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("does not count an invalid message against the rate limit", async () => {
    const RATE_LIMITER = limiter(true);
    await callTool({ text: " " }, makeEnv({ RATE_LIMITER }));
    expect(RATE_LIMITER.limit).not.toHaveBeenCalled();
  });

  it("reports Telegram's refusal as a tool error", async () => {
    mockTelegram({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, 400);
    const { result, data } = await callTool({ text: "hello" });
    expect(result.isError).toBe(true);
    expect(data).toEqual({
      ok: false,
      error: "rejected by Telegram",
      telegram_code: 400,
      telegram_description: "Bad Request: chat not found",
    });
  });
});
