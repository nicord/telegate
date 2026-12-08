// telegate — a proxy that protects a Telegram bot token.
//
// The Telegram token and the destination chat stay in the Worker's secrets:
// the client only provides the message text, and optionally link buttons.
//
// Two ways to send:
//   - HTTP: `POST /send` with `Authorization: Bearer <client key>`;
//   - MCP:  the `send_message` tool at `/mcp`, protected by OAuth, to plug
//           telegate into an AI agent as a remote MCP server (a "connector").
//
// Routes:
//   GET  /ping          checks that the client key gets through
//   POST /send          sends a message to the client's chat
//   POST /mcp           MCP endpoint (OAuth token)
//   GET|POST /authorize connector authorization page (ADMIN_KEY)
//   POST /admin/revoke  revokes a client's connectors (ADMIN_KEY)
//   /token, /register, /.well-known/…  handled by the OAuth library
//
// Secrets:
//   TELEGRAM_TOKEN           bot token
//   TELEGRAM_CHAT_ID         default chat
//   CLIENT_KEY_<NAME>        key of client <NAME> (one secret per client)
//   TELEGRAM_CHAT_ID_<NAME>  optional: client <NAME>'s own chat
//   CLIENT_KEY               optional: legacy key, client "default"
//   ADMIN_KEY                optional: key that authorizes an MCP connector
//
// Bindings: OAUTH_KV (OAuth grants), RATE_LIMITER.

import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { authorize, revoke } from "./authorization.js";
import { mcpHandler } from "./mcp.js";
import {
  LEGACY_CLIENT,
  sendToTelegram,
  validateMessage,
  withinRateLimit,
} from "./telegram.js";
import { json, sha256 } from "./utils.js";

const MAX_BODY_SIZE = 64 * 1024; // bytes
const KEY_PREFIX = "CLIENT_KEY_";
const DAY = 86_400; // seconds
// A connector stays authorized as long as it is used at least once every 90 days.
const GRANT_LIFETIME = 90 * DAY;

const defaultHandler = {
  async fetch(request, env) {
    try {
      const { pathname } = new URL(request.url);
      if (pathname === "/authorize") return await authorize(request, env);
      if (pathname === "/admin/revoke") return await revoke(request, env);
      return await handle(request, env, pathname);
    } catch {
      // Never return the details: an upstream error may contain the Telegram
      // URL, and therefore the token.
      return json({ ok: false, error: "internal error" }, 500);
    }
  },
};

const providers = new Map(); // origin -> OAuthProvider, or null if unusable

// The OAuth/MCP part is only active when the KV is bound; without it, the
// Worker behaves as a plain HTTP proxy.
//
// The OAuth server is identified by the address the Worker is reached at, read
// from the request: nothing about the deployment is written in the repository.
// Cloudflare only routes the Worker's own hostnames to it, so the origin can
// be trusted.
function oauthProvider(request, env) {
  if (!env.OAUTH_KV) return null;
  const { origin } = new URL(request.url);
  if (!providers.has(origin)) providers.set(origin, buildProvider(origin));
  return providers.get(origin);
}

function buildProvider(origin) {
  try {
    return new OAuthProvider({
      apiRoute: "/mcp",
      apiHandler: mcpHandler,
      defaultHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      clientIdMetadataDocumentEnabled: true,
      resourceMetadata: {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        resource_name: "telegate",
      },
      refreshTokenTTL: GRANT_LIFETIME,
      refreshTokenIdleTTL: GRANT_LIFETIME,
    });
  } catch {
    // The library refuses an origin that cannot host OAuth, such as plain
    // http outside localhost: serve the HTTP routes only.
    return null;
  }
}

export default {
  async fetch(request, env, ctx) {
    const handler = oauthProvider(request, env) ?? defaultHandler;
    // OAuth client registration is open to anyone and writes to the KV: it is
    // throttled so that it cannot be used to fill it up.
    if (new URL(request.url).pathname === "/register" && env.RATE_LIMITER) {
      const { success } = await env.RATE_LIMITER.limit({ key: "register" });
      if (!success) return json({ ok: false, error: "too many requests" }, 429);
    }
    return handler.fetch(request, env, ctx);
  },
};

async function handle(request, env, pathname) {
  const { state, client } = await authenticate(request, env);
  if (state !== "ok") return json({ ok: false, auth: state }, 401);

  if (pathname === "/ping") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return json({ ok: true, auth: "ok", client });
  }

  if (pathname === "/send") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    if (!(await withinRateLimit(env, client))) {
      return json({ ok: false, error: "too many requests" }, 429);
    }
    return send(request, env, client);
  }

  return json({ ok: false, error: "unknown route" }, 404);
}

async function send(request, env, client) {
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_SIZE) {
    return json({ ok: false, error: "body too large" }, 413);
  }

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ ok: false, error: "invalid JSON" }, 400);
  }
  const { message, error } = validateMessage(body);
  if (error) return json({ ok: false, error }, 400);

  const { status, data, headers } = await sendToTelegram(env, client, message);
  return json(data, status, headers);
}

// Lists the known clients: one `CLIENT_KEY_<NAME>` secret per client, plus the
// legacy `CLIENT_KEY` if it still exists.
function knownClients(env) {
  const list = [];
  if (typeof env.CLIENT_KEY === "string" && env.CLIENT_KEY !== "") {
    list.push({ name: LEGACY_CLIENT, key: env.CLIENT_KEY });
  }
  for (const [variable, value] of Object.entries(env)) {
    if (
      variable.startsWith(KEY_PREFIX) &&
      variable.length > KEY_PREFIX.length &&
      typeof value === "string" &&
      value !== ""
    ) {
      list.push({ name: variable.slice(KEY_PREFIX.length), key: value });
    }
  }
  return list;
}

// Returns { state: "ok", client } or { state: "missing" | "incorrect" | "not-configured" }.
async function authenticate(request, env) {
  const received = request.headers.get("Authorization");
  if (!received) return { state: "missing" };
  const clients = knownClients(env);
  if (clients.length === 0) return { state: "not-configured" };

  // Compares SHA-256 digests, and every key each time, so that response time
  // reveals nothing.
  const receivedDigest = await sha256(received);
  let found = null;
  for (const { name, key } of clients) {
    const expected = await sha256(`Bearer ${key}`);
    if (crypto.subtle.timingSafeEqual(receivedDigest, expected)) found ??= name;
  }
  return found === null ? { state: "incorrect" } : { state: "ok", client: found };
}

function methodNotAllowed(expected) {
  return json({ ok: false, error: "method not allowed" }, 405, {
    Allow: expected,
  });
}
