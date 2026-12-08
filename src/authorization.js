// OAuth authorization page (`/authorize`) and revocation (`/admin/revoke`).
//
// This is where it is decided who may plug in a connector: `ADMIN_KEY` has to
// be typed, once, in a browser. The agent never sees that key: its MCP client
// only obtains a token afterwards.

import {
  AuthorizationError,
  CimdFetchError,
} from "@cloudflare/workers-oauth-provider";
import { escapeHtml, json, timingSafeEqual } from "./utils.js";

const CLIENT_NAME = /^[A-Z0-9_]{1,32}$/;
const DEFAULT_CLIENT_NAME = "AGENT";

export async function authorize(request, env) {
  const oauth = env.OAUTH_PROVIDER;
  if (!oauth || !env.ADMIN_KEY) {
    return page("Authorization is not configured on this server.", 503);
  }
  try {
    if (request.method === "GET") return await showForm(request, oauth);
    if (request.method === "POST") return await decide(request, env, oauth);
    return page("Method not allowed.", 405, { Allow: "GET, POST" });
  } catch (error) {
    // Redirect to the client only when the library has deemed it safe.
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError) {
      return page(`Request refused: ${error.description}`, 400);
    }
    if (error instanceof CimdFetchError) {
      return page("The app requesting access could not be verified.", 400);
    }
    throw error;
  }
}

async function showForm(request, oauth) {
  const authRequest = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  consent.headers.set("Content-Type", "text/html; charset=utf-8");
  consent.headers.set("Cache-Control", "no-store");
  return new Response(form(details, consent.handle), {
    headers: consent.headers,
  });
}

async function decide(request, env, oauth) {
  const fields = await request.formData();
  const handle = String(fields.get("handle") ?? "");

  if (fields.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }

  // The checks below do not consume the form: on error, going back in the
  // browser allows another try.
  if (!(await attemptAllowed(env))) {
    return page("Too many attempts. Wait a minute, then go back.", 429);
  }
  const key = String(fields.get("admin_key") ?? "");
  if (!(await timingSafeEqual(key, env.ADMIN_KEY))) {
    return page("Incorrect admin key. Go back to try again.", 403);
  }
  const client = String(fields.get("client") ?? "").trim().toUpperCase();
  if (!CLIENT_NAME.test(client)) {
    return page(
      "Invalid client name: letters, digits and “_”, 32 characters at most. Go back to fix it.",
      400,
    );
  }

  const approved = await oauth.approveConsent(request, handle);
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request, // read back server-side, not from the form
    userId: client,
    metadata: { authorized_at: new Date().toISOString() },
    scope: approved.request.scope,
    props: { client },
  });
  approved.headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}

// POST /admin/revoke {"client":"NAME"} with `Authorization: Bearer <ADMIN_KEY>`:
// deletes every connector grant issued under that name.
export async function revoke(request, env) {
  const oauth = env.OAUTH_PROVIDER;
  if (!oauth || !env.ADMIN_KEY) {
    return json({ ok: false, error: "authorization not configured" }, 503);
  }
  if (request.method !== "POST") {
    return json({ ok: false, error: "method not allowed" }, 405, {
      Allow: "POST",
    });
  }
  if (!(await attemptAllowed(env))) {
    return json({ ok: false, error: "too many requests" }, 429);
  }
  const received = request.headers.get("Authorization") ?? "";
  if (!(await timingSafeEqual(received, `Bearer ${env.ADMIN_KEY}`))) {
    return json({ ok: false, auth: "incorrect" }, 401);
  }

  let body = null;
  try {
    body = await request.json();
  } catch {
    // handled below
  }
  const client = body?.client;
  if (typeof client !== "string" || !CLIENT_NAME.test(client)) {
    return json({ ok: false, error: "'client' field required" }, 400);
  }

  let revoked = 0;
  let cursor;
  do {
    const batch = await oauth.listUserGrants(client, { cursor });
    for (const grant of batch.items) {
      await oauth.revokeGrant(grant.id, client);
      revoked += 1;
    }
    cursor = batch.cursor;
  } while (cursor);
  return json({ ok: true, client, revoked });
}

// Slows down admin key guessing.
async function attemptAllowed(env) {
  if (!env.RATE_LIMITER) return true;
  const { success } = await env.RATE_LIMITER.limit({ key: "admin" });
  return success;
}

function form(details, handle) {
  const name = escapeHtml(details.clientName);
  const origin = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This app registered itself: its name is not verified.";
  const loopback = details.redirectIsLoopback
    ? "<p><strong>Access will be sent to an app on this computer.</strong> Continue only if you just started signing in from it.</p>"
    : "";
  return layout(`
<h1>Allow ${name} to send Telegram messages?</h1>
<p>${origin} Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${loopback}
<p>The app will be able to send text to the chat of the client chosen below, and nothing else.</p>
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <p><label>Admin key<br>
    <input type="password" name="admin_key" autocomplete="off" autofocus size="40"></label></p>
  <p><label>Client name<br>
    <input type="text" name="client" value="${DEFAULT_CLIENT_NAME}" pattern="[A-Za-z0-9_]{1,32}" size="40"></label><br>
    <small>Selects the destination chat (<code>TELEGRAM_CHAT_ID_&lt;NAME&gt;</code>, otherwise the default chat) and the rate limit counter.</small></p>
  <p><button name="decision" value="approve">Allow</button>
     <button name="decision" value="deny" formnovalidate>Deny</button></p>
</form>`);
}

function page(message, status, headers = {}) {
  return new Response(layout(`<h1>telegate</h1><p>${escapeHtml(message)}</p>`), {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
      ...headers,
    },
  });
}

function layout(content) {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>telegate</title>
${content}
</html>`;
}
