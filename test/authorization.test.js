import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { describe, expect, it, vi } from "vitest";
import { authorize, revoke } from "../src/authorization.js";
import { BASE, limiter } from "./helpers.js";

// These tests replace the OAuth library with a fake, to reach every branch of
// the page. test/oauth.test.js runs the same flow against the real library.

const AUTH_REQUEST = { clientId: "client-1", scope: ["a"] };

function fakeOAuth(overrides = {}) {
  return {
    parseAuthRequest: vi.fn(async () => AUTH_REQUEST),
    describeConsent: vi.fn(async () => ({
      clientId: "client-1",
      clientName: "Test App",
      redirectUri: "https://app.example/callback",
      redirectHost: "app.example",
      redirectIsLoopback: false,
      scope: [],
    })),
    beginConsent: vi.fn(async () => ({
      handle: "handle-1",
      headers: new Headers({ "Set-Cookie": "__Host-oauth-consent=x", "Content-Security-Policy": "frame-ancestors 'none'" }),
    })),
    denyConsent: vi.fn(async () => ({
      headers: new Headers({ Location: "https://app.example/callback?error=access_denied" }),
    })),
    approveConsent: vi.fn(async () => ({
      request: AUTH_REQUEST,
      headers: new Headers({ "Set-Cookie": "__Host-oauth-consent=; Max-Age=0" }),
    })),
    completeAuthorization: vi.fn(async () => ({
      redirectTo: "https://app.example/callback?code=abc",
    })),
    listUserGrants: vi.fn(async () => ({ items: [] })),
    revokeGrant: vi.fn(async () => {}),
    ...overrides,
  };
}

function makeEnv(overrides = {}) {
  return { ADMIN_KEY: "admin-key", OAUTH_PROVIDER: fakeOAuth(), ...overrides };
}

const get = () => new Request(`${BASE}/authorize?client_id=client-1`);

function post(fields) {
  return new Request(`${BASE}/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
}

const approval = (fields = {}) =>
  post({ handle: "handle-1", decision: "approve", admin_key: "admin-key", client: "ALPHA", ...fields });

describe("authorize: configuration and method", () => {
  it.each([
    ["the OAuth provider", { OAUTH_PROVIDER: undefined }],
    ["ADMIN_KEY", { ADMIN_KEY: undefined }],
    ["a non-empty ADMIN_KEY", { ADMIN_KEY: "" }],
  ])("answers 503 without %s", async (_, overrides) => {
    const response = await authorize(get(), makeEnv(overrides));
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("Authorization is not configured");
  });

  it("answers 405 to other methods", async () => {
    const response = await authorize(new Request(`${BASE}/authorize`, { method: "PUT" }), makeEnv());
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET, POST");
  });

  it("serves error pages that cannot be framed or cached", async () => {
    const response = await authorize(get(), makeEnv({ ADMIN_KEY: undefined }));
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  });
});

describe("authorize: the form", () => {
  it("shows the app, where access goes, and the handle", async () => {
    const env = makeEnv();
    const response = await authorize(get(), env);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Set-Cookie")).toContain("__Host-oauth-consent");
    expect(response.headers.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
    const html = await response.text();
    expect(html).toContain("Allow Test App to send Telegram messages?");
    expect(html).toContain("<strong>app.example</strong>");
    expect(html).toContain("its name is not verified");
    expect(html).toContain('name="handle" value="handle-1"');
    expect(html).toContain('name="admin_key"');
    expect(html).toContain('name="client" value="AGENT"');
    expect(html).not.toContain("an app on this computer");
    expect(env.OAUTH_PROVIDER.beginConsent).toHaveBeenCalledWith(AUTH_REQUEST);
  });

  it("shows the verified domain of a client that has one", async () => {
    const OAUTH_PROVIDER = fakeOAuth({
      describeConsent: async () => ({
        clientName: "Hosted App",
        clientDomain: "hosted.example",
        redirectHost: "hosted.example",
        redirectIsLoopback: false,
        scope: [],
      }),
    });
    const html = await (await authorize(get(), makeEnv({ OAUTH_PROVIDER }))).text();
    expect(html).toContain("Published by <strong>hosted.example</strong>.");
    expect(html).not.toContain("its name is not verified");
  });

  it("warns when access goes to a local app", async () => {
    const OAUTH_PROVIDER = fakeOAuth({
      describeConsent: async () => ({
        clientName: "Local App",
        redirectHost: "localhost",
        redirectIsLoopback: true,
        scope: [],
      }),
    });
    const html = await (await authorize(get(), makeEnv({ OAUTH_PROVIDER }))).text();
    expect(html).toContain("Access will be sent to an app on this computer.");
  });

  it("escapes everything that comes from the client", async () => {
    const OAUTH_PROVIDER = fakeOAuth({
      describeConsent: async () => ({
        clientName: "<script>alert(1)</script>",
        clientDomain: '"><img src=x>',
        redirectHost: "<b>host</b>",
        redirectIsLoopback: false,
        scope: [],
      }),
      beginConsent: async () => ({ handle: '"><script>', headers: new Headers() }),
    });
    const html = await (await authorize(get(), makeEnv({ OAUTH_PROVIDER }))).text();
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>host");
    expect(html).toContain("&#60;script&#62;alert(1)&#60;/script&#62;");
  });
});

describe("authorize: errors from the OAuth library", () => {
  const failing = (error) =>
    makeEnv({ OAUTH_PROVIDER: fakeOAuth({ parseAuthRequest: async () => { throw error; } }) });

  it("redirects to the client when the library says it is safe", async () => {
    const error = new AuthorizationError("invalid_request", {
      description: "bad request",
      redirectUri: "https://app.example/callback",
      state: "s1",
      issuer: BASE,
    });
    expect(error.redirectTo).toBeTruthy();
    const response = await authorize(get(), failing(error));
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(error.redirectTo);
  });

  it("renders the error locally when no redirect is safe", async () => {
    const error = new AuthorizationError("invalid_request", { description: "Unknown <client>" });
    const response = await authorize(get(), failing(error));
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain("Request refused: Unknown &#60;client&#62;");
  });

  it("renders a client that could not be verified", async () => {
    const error = Object.create(CimdFetchError.prototype);
    const response = await authorize(get(), failing(error));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("could not be verified");
  });

  it("lets any other error surface", async () => {
    await expect(authorize(get(), failing(new TypeError("kv down")))).rejects.toThrow("kv down");
  });
});

describe("authorize: the decision", () => {
  it("issues the grant under the chosen client name", async () => {
    const env = makeEnv();
    const response = await authorize(approval(), env);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("https://app.example/callback?code=abc");
    expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
    const oauth = env.OAUTH_PROVIDER;
    expect(oauth.approveConsent).toHaveBeenCalledWith(expect.any(Request), "handle-1");
    const [options] = oauth.completeAuthorization.mock.calls[0];
    expect(options.request).toBe(AUTH_REQUEST);
    expect(options.userId).toBe("ALPHA");
    expect(options.props).toEqual({ client: "ALPHA" });
    expect(options.scope).toEqual(["a"]);
    expect(Date.parse(options.metadata.authorized_at)).not.toBeNaN();
  });

  it("trims and uppercases the client name", async () => {
    const env = makeEnv();
    await authorize(approval({ client: "  my_agent2 " }), env);
    expect(env.OAUTH_PROVIDER.completeAuthorization.mock.calls[0][0].props).toEqual({ client: "MY_AGENT2" });
  });

  it("redirects with access_denied on Deny, without asking for the key", async () => {
    const env = makeEnv();
    const response = await authorize(post({ handle: "handle-1", decision: "deny" }), env);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("error=access_denied");
    expect(env.OAUTH_PROVIDER.denyConsent).toHaveBeenCalledWith(expect.any(Request), "handle-1");
    expect(env.OAUTH_PROVIDER.completeAuthorization).not.toHaveBeenCalled();
  });

  it("treats a missing decision as a refusal, with an empty handle", async () => {
    const env = makeEnv();
    await authorize(post({}), env);
    expect(env.OAUTH_PROVIDER.denyConsent).toHaveBeenCalledWith(expect.any(Request), "");
    expect(env.OAUTH_PROVIDER.approveConsent).not.toHaveBeenCalled();
  });

  it.each([
    ["a wrong admin key", { admin_key: "wrong" }],
    ["an empty admin key", { admin_key: "" }],
    ["the key with a suffix", { admin_key: "admin-key2" }],
  ])("answers 403 to %s, without consuming the form", async (_, fields) => {
    const env = makeEnv();
    const response = await authorize(approval(fields), env);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("Incorrect admin key");
    expect(env.OAUTH_PROVIDER.approveConsent).not.toHaveBeenCalled();
    expect(env.OAUTH_PROVIDER.completeAuthorization).not.toHaveBeenCalled();
  });

  it("answers 403 when the admin key field is missing", async () => {
    const env = makeEnv();
    const response = await authorize(post({ handle: "handle-1", decision: "approve", client: "ALPHA" }), env);
    expect(response.status).toBe(403);
  });

  it.each([
    ["an empty name", ""],
    ["a name with a space", "MY AGENT"],
    ["a name with a dash", "MY-AGENT"],
    ["a name with a colon", "A:B"],
    ["a 33-character name", "A".repeat(33)],
  ])("answers 400 to %s, without consuming the form", async (_, client) => {
    const env = makeEnv();
    const response = await authorize(approval({ client }), env);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Invalid client name");
    expect(env.OAUTH_PROVIDER.approveConsent).not.toHaveBeenCalled();
  });

  it("answers 400 when the client name field is missing", async () => {
    const response = await authorize(
      post({ handle: "handle-1", decision: "approve", admin_key: "admin-key" }),
      makeEnv(),
    );
    expect(response.status).toBe(400);
  });

  it("accepts a 32-character name", async () => {
    const response = await authorize(approval({ client: "A".repeat(32) }), makeEnv());
    expect(response.status).toBe(302);
  });

  it("throttles admin key attempts before checking the key", async () => {
    const RATE_LIMITER = limiter(false);
    const env = makeEnv({ RATE_LIMITER });
    const response = await authorize(approval(), env);
    expect(response.status).toBe(429);
    expect(await response.text()).toContain("Too many attempts");
    expect(RATE_LIMITER.limit).toHaveBeenCalledWith({ key: "admin" });
    expect(env.OAUTH_PROVIDER.approveConsent).not.toHaveBeenCalled();
  });

  it("approves when the limiter allows the attempt", async () => {
    const response = await authorize(approval(), makeEnv({ RATE_LIMITER: limiter(true) }));
    expect(response.status).toBe(302);
  });

  it("renders an expired or replayed form", async () => {
    const OAUTH_PROVIDER = fakeOAuth({
      approveConsent: async () => {
        throw new AuthorizationError("invalid_request", { description: "expired" });
      },
    });
    const response = await authorize(approval(), makeEnv({ OAUTH_PROVIDER }));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Request refused: expired");
  });
});

describe("revoke", () => {
  const request = (body, key = "admin-key", method = "POST") =>
    new Request(`${BASE}/admin/revoke`, {
      method,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
    });

  it.each([
    ["the OAuth provider", { OAUTH_PROVIDER: undefined }],
    ["ADMIN_KEY", { ADMIN_KEY: undefined }],
  ])("answers 503 without %s", async (_, overrides) => {
    const response = await revoke(request({ client: "ALPHA" }), makeEnv(overrides));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, error: "authorization not configured" });
  });

  it("answers 405 to other methods", async () => {
    const response = await revoke(request(null, "admin-key", "GET"), makeEnv());
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
  });

  it("throttles attempts", async () => {
    const RATE_LIMITER = limiter(false);
    const response = await revoke(request({ client: "ALPHA" }), makeEnv({ RATE_LIMITER }));
    expect(response.status).toBe(429);
    expect(RATE_LIMITER.limit).toHaveBeenCalledWith({ key: "admin" });
  });

  it.each([
    ["a wrong key", { Authorization: "Bearer wrong" }],
    ["no header", {}],
    ["another scheme", { Authorization: "Basic admin-key" }],
  ])("answers 401 to %s", async (_, headers) => {
    const env = makeEnv();
    const response = await revoke(
      new Request(`${BASE}/admin/revoke`, { method: "POST", headers, body: '{"client":"ALPHA"}' }),
      env,
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, auth: "incorrect" });
    expect(env.OAUTH_PROVIDER.listUserGrants).not.toHaveBeenCalled();
  });

  it.each([
    ["invalid JSON", "{"],
    ["a null body", "null"],
    ["a missing client", {}],
    ["a non-string client", { client: 42 }],
    ["a lowercase client", { client: "alpha" }],
    ["an invalid client name", { client: "A B" }],
  ])("answers 400 to %s", async (_, body) => {
    const response = await revoke(request(body), makeEnv());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "'client' field required" });
  });

  it("reports zero when the client has no grant", async () => {
    const response = await revoke(request({ client: "ALPHA" }), makeEnv({ RATE_LIMITER: limiter(true) }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, client: "ALPHA", revoked: 0 });
  });

  it("revokes every grant of the client, across pages", async () => {
    const listUserGrants = vi
      .fn()
      .mockResolvedValueOnce({ items: [{ id: "g1" }, { id: "g2" }], cursor: "next" })
      .mockResolvedValueOnce({ items: [{ id: "g3" }] });
    const env = makeEnv({ OAUTH_PROVIDER: fakeOAuth({ listUserGrants }) });
    const response = await revoke(request({ client: "ALPHA" }), env);
    expect(await response.json()).toEqual({ ok: true, client: "ALPHA", revoked: 3 });
    expect(listUserGrants).toHaveBeenNthCalledWith(1, "ALPHA", { cursor: undefined });
    expect(listUserGrants).toHaveBeenNthCalledWith(2, "ALPHA", { cursor: "next" });
    expect(env.OAUTH_PROVIDER.revokeGrant.mock.calls).toEqual([
      ["g1", "ALPHA"],
      ["g2", "ALPHA"],
      ["g3", "ALPHA"],
    ]);
  });
});
