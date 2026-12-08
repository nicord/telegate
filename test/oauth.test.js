import { afterEach, describe, expect, it, vi } from "vitest";
import { BASE, bearer, call, makeOAuthEnv, sentPayload, telegramOk } from "./helpers.js";

// The whole connector flow against the real OAuth library and a real KV:
// discovery, registration, authorization page, token, MCP call, revocation.

afterEach(() => vi.restoreAllMocks());

const REDIRECT = "https://app.example/callback";
const JSON_HEADERS = { "Content-Type": "application/json" };
const FORM_HEADERS = { "Content-Type": "application/x-www-form-urlencoded" };

const base64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function pkce() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(digest) };
}

async function register(env) {
  const response = await call(env, "/register", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({
      client_name: "Test <App>",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(response.status).toBe(201);
  return (await response.json()).client_id;
}

// Opens the authorization page, like a browser would.
async function openForm(env, clientId, challenge) {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "state-1",
    resource: `${BASE}/mcp`,
  });
  const response = await call(env, `/authorize?${query}`);
  expect(response.status).toBe(200);
  const html = await response.text();
  return {
    html,
    handle: html.match(/name="handle" value="([^"]+)"/)[1],
    cookie: response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; "),
  };
}

function submit(env, form, fields, withCookie = true) {
  return call(env, "/authorize", {
    method: "POST",
    headers: { ...FORM_HEADERS, ...(withCookie ? { Cookie: form.cookie } : {}) },
    body: new URLSearchParams({ handle: form.handle, ...fields }),
    redirect: "manual",
  });
}

function token(env, params) {
  return call(env, "/token", { method: "POST", headers: FORM_HEADERS, body: new URLSearchParams(params) });
}

// Runs the flow up to an access token for the given client name.
async function connect(env, client = "ALPHA") {
  const clientId = await register(env);
  const { verifier, challenge } = await pkce();
  const form = await openForm(env, clientId, challenge);
  const approved = await submit(env, form, { decision: "approve", admin_key: "admin-key", client });
  expect(approved.status).toBe(302);
  const location = new URL(approved.headers.get("Location"));
  const response = await token(env, {
    grant_type: "authorization_code",
    client_id: clientId,
    code: location.searchParams.get("code"),
    redirect_uri: REDIRECT,
    code_verifier: verifier,
  });
  expect(response.status).toBe(200);
  return { clientId, location, tokens: await response.json() };
}

function mcp(env, accessToken, method, params) {
  return call(env, "/mcp", {
    method: "POST",
    headers: bearer(accessToken, { ...JSON_HEADERS, Accept: "application/json, text/event-stream" }),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

describe("discovery", () => {
  it("challenges an unauthenticated MCP call with the resource metadata", async () => {
    const response = await call(makeOAuthEnv(), "/mcp", { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("publishes the protected resource metadata", async () => {
    const response = await call(makeOAuthEnv(), "/.well-known/oauth-protected-resource/mcp");
    expect(await response.json()).toMatchObject({
      resource: `${BASE}/mcp`,
      authorization_servers: [BASE],
      resource_name: "telegate",
    });
  });

  it("publishes the authorization server metadata", async () => {
    const response = await call(makeOAuthEnv(), "/.well-known/oauth-authorization-server");
    expect(await response.json()).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/authorize`,
      token_endpoint: `${BASE}/token`,
      registration_endpoint: `${BASE}/register`,
      code_challenge_methods_supported: ["S256"],
    });
  });
});

describe("authorization page", () => {
  it("refuses a request without parameters", async () => {
    const response = await call(makeOAuthEnv(), "/authorize");
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Request refused");
  });

  it("shows the registered app's name, escaped, and where access goes", async () => {
    const env = makeOAuthEnv();
    const form = await openForm(env, await register(env), (await pkce()).challenge);
    expect(form.html).toContain("Test &#60;App&#62;");
    expect(form.html).toContain("<strong>app.example</strong>");
    expect(form.cookie).toContain("__Host-");
  });

  it("refuses a wrong admin key, then accepts the right one on the same form", async () => {
    const env = makeOAuthEnv();
    const form = await openForm(env, await register(env), (await pkce()).challenge);
    const wrong = await submit(env, form, { decision: "approve", admin_key: "wrong", client: "ALPHA" });
    expect(wrong.status).toBe(403);
    const right = await submit(env, form, { decision: "approve", admin_key: "admin-key", client: "ALPHA" });
    expect(right.status).toBe(302);
    const location = new URL(right.headers.get("Location"));
    expect(location.origin + location.pathname).toBe(REDIRECT);
    expect(location.searchParams.get("state")).toBe("state-1");
    expect(location.searchParams.get("code")).toBeTruthy();
  });

  it("refuses a form submitted from another browser", async () => {
    const env = makeOAuthEnv();
    const form = await openForm(env, await register(env), (await pkce()).challenge);
    const response = await submit(env, form, { decision: "approve", admin_key: "admin-key", client: "ALPHA" }, false);
    expect(response.status).toBe(400);
  });

  it("refuses a form that was already used", async () => {
    const env = makeOAuthEnv();
    const form = await openForm(env, await register(env), (await pkce()).challenge);
    const fields = { decision: "approve", admin_key: "admin-key", client: "ALPHA" };
    expect((await submit(env, form, fields)).status).toBe(302);
    expect((await submit(env, form, fields)).status).toBe(400);
  });

  it("sends access_denied back to the app on Deny", async () => {
    const env = makeOAuthEnv();
    const form = await openForm(env, await register(env), (await pkce()).challenge);
    const response = await submit(env, form, { decision: "deny" });
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location"));
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("state-1");
    expect(location.searchParams.get("code")).toBeNull();
  });
});

describe("tokens", () => {
  it("issues a one-hour access token and a refresh token", async () => {
    const { tokens } = await connect(makeOAuthEnv());
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();
    expect(tokens.expires_in).toBe(3600);
  });

  it("refuses a wrong PKCE verifier", async () => {
    const env = makeOAuthEnv();
    const clientId = await register(env);
    const { challenge } = await pkce();
    const form = await openForm(env, clientId, challenge);
    const approved = await submit(env, form, { decision: "approve", admin_key: "admin-key", client: "ALPHA" });
    const code = new URL(approved.headers.get("Location")).searchParams.get("code");
    const response = await token(env, {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: REDIRECT,
      code_verifier: "wrong-verifier-wrong-verifier-wrong-verifier-wrong",
    });
    expect(response.status).toBe(400);
  });

  it("refreshes the access token", async () => {
    const env = makeOAuthEnv();
    const { clientId, tokens } = await connect(env);
    const response = await token(env, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: tokens.refresh_token,
    });
    expect(response.status).toBe(200);
    const refreshed = await response.json();
    expect((await mcp(env, refreshed.access_token, "tools/list")).status).toBe(200);
  });
});

describe("MCP with a token", () => {
  it("refuses an invalid token", async () => {
    expect((await mcp(makeOAuthEnv(), "not-a-token", "tools/list")).status).toBe(401);
  });

  it("does not accept a client key in place of a token, nor a token on /send", async () => {
    const env = makeOAuthEnv();
    const { tokens } = await connect(env);
    expect((await mcp(env, "alpha-key", "tools/list")).status).toBe(401);
    const send = await call(env, "/send", {
      method: "POST",
      headers: bearer(tokens.access_token),
      body: '{"text":"a"}',
    });
    expect(send.status).toBe(401);
  });

  it("lists the tool and sends to the chat of the authorized client name", async () => {
    const spy = telegramOk(77);
    const env = makeOAuthEnv({ TELEGRAM_CHAT_ID_BETA: "200" });
    const { tokens } = await connect(env, "beta");
    const list = await (await mcp(env, tokens.access_token, "tools/list")).json();
    expect(list.result.tools.map((tool) => tool.name)).toEqual(["send_message"]);

    const response = await mcp(env, tokens.access_token, "tools/call", {
      name: "send_message",
      arguments: { text: "hello", buttons: [{ text: "Open", url: "https://example.com" }] },
    });
    const { result } = await response.json();
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toEqual({ ok: true, message_id: 77 });
    expect(sentPayload(spy).body).toEqual({
      chat_id: "200",
      text: "hello",
      reply_markup: { inline_keyboard: [[{ text: "Open", url: "https://example.com" }]] },
    });
  });
});

describe("revocation", () => {
  const revoke = (env, key, client) =>
    call(env, "/admin/revoke", {
      method: "POST",
      headers: bearer(key, JSON_HEADERS),
      body: JSON.stringify({ client }),
    });

  it("refuses a client key", async () => {
    expect((await revoke(makeOAuthEnv(), "alpha-key", "ALPHA")).status).toBe(401);
  });

  it("cuts off the access and refresh tokens of that client name only", async () => {
    // Names used by no other test: the KV is shared within this file.
    const env = makeOAuthEnv();
    const alpha = await connect(env, "REVOKED");
    const beta = await connect(env, "KEPT");

    const response = await revoke(env, "admin-key", "REVOKED");
    expect(await response.json()).toEqual({ ok: true, client: "REVOKED", revoked: 1 });

    expect((await mcp(env, alpha.tokens.access_token, "tools/list")).status).toBe(401);
    const refresh = await token(env, {
      grant_type: "refresh_token",
      client_id: alpha.clientId,
      refresh_token: alpha.tokens.refresh_token,
    });
    expect(refresh.status).toBe(400);
    expect((await mcp(env, beta.tokens.access_token, "tools/list")).status).toBe(200);

    const again = await revoke(env, "admin-key", "REVOKED");
    expect(await again.json()).toEqual({ ok: true, client: "REVOKED", revoked: 0 });
  });
});
