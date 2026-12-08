# telegate

A Cloudflare Worker proxy that protects a Telegram bot token.

The client (typically an AI agent running a scheduled task) knows neither the
bot token nor the destination chat: it only provides a message text, and
optionally link buttons. The proxy adds the token and the chat, and sends the
message.

The proxy accepts several clients. Each one has its own credential, revocable
without touching the others, and can have its own destination chat.

There are two ways to plug into it:

- **Over HTTP**, with `POST /send` and a client key. Best when the agent's
  platform can inject a credential into outgoing requests, so that the agent
  never sees the key.
- **As a remote MCP server**, protected by OAuth. Best when the agent can use
  MCP servers ("connectors") but you cannot configure its network environment.
  See "MCP server".

The examples below use `https://telegate.example.workers.dev`: replace it with
your own Worker's address, which `npx wrangler deploy` prints.

## How it works

```
Agent                             Egress proxy (optional)         telegate Worker              Telegram
(sees no secret)                  (injects the client key)        (Worker secrets)
        |                                 |                              |                         |
        |  POST /send {"text": "..."}     |                              |                         |
        |-------------------------------->|  + Authorization: Bearer KEY |                         |
        |                                 |----------------------------->|  checks the key         |
        |                                 |                              |  adds token + chat_id   |
        |                                 |                              |------------------------>|
        |            {"ok": true, "message_id": 123}                     |<------------------------|
        |<---------------------------------------------------------------|                         |
```

The secrets, and where they live:

| Secret | Where it is stored | Who sees it |
|---|---|---|
| Telegram bot token | Worker secret `TELEGRAM_TOKEN` | The Worker only |
| Default chat | Worker secret `TELEGRAM_CHAT_ID` | The Worker only |
| A client's own chat (optional) | Worker secret `TELEGRAM_CHAT_ID_<NAME>` | The Worker only |
| A client's key | Worker secret `CLIENT_KEY_<NAME>` **and** wherever the caller keeps it, ideally a credential-injecting egress proxy | The Worker and that proxy, ideally never the agent |
| Admin key (MCP server) | Worker secret `ADMIN_KEY` | The Worker, and you when you type it on the authorization page |
| An MCP client's tokens | KV `OAUTH_KV` (hashed) and the MCP client | The Worker and the MCP client |

`<NAME>` is the name you give the client, in uppercase letters, digits and `_`
(for example `DIGEST`, `HEALTH`). It is not secret: `/ping` returns it.

One bot is enough for all clients: the same token can write to as many chats as
needed.

## HTTP API

The `/ping` and `/send` routes require `Authorization: Bearer <client key>`.
Without a valid key the answer is always `401`, whatever the route.

### `GET /ping`

Checks that the client key gets through and tells which client it belongs to.
Useful to test a credential-injecting proxy.

```json
{"ok": true, "auth": "ok", "client": "DIGEST"}
```

### `POST /send`

Sends a message to the client's chat (`TELEGRAM_CHAT_ID_<NAME>` if it exists,
otherwise `TELEGRAM_CHAT_ID`). JSON body:

| Field | Type | Required | Notes |
|---|---|---|---|
| `text` | string | yes | Not empty. Up to 4096 characters fit in one message; a longer plain text is split into several messages, up to 16384 characters. With `parse_mode`, the limit is 4096 |
| `parse_mode` | string | no | `HTML`, `MarkdownV2` or `Markdown` |
| `disable_notification` | boolean | no | Silent delivery |
| `disable_link_preview` | boolean | no | Hides the preview of links in the text |
| `buttons` | array | no | 1 to 8 link buttons shown under the message, one per row: `[{"text": "Open", "url": "https://…"}]`. Label of 64 characters at most, `https` links only |

Any other field is ignored, including a `chat_id` provided by the client.

```sh
curl -sS -m 20 -X POST https://telegate.example.workers.dev/send \
  -H 'Authorization: Bearer <client key>' \
  -H 'Content-Type: application/json' \
  -d '{"text":"Hello from telegate"}'
```

Response on success:

```json
{"ok": true, "message_id": 123}
```

A text over 4096 characters is cut at a paragraph, a line or a word, and sent as
several messages in order. Buttons go under the last one. The response then
lists every message, `message_id` being the first:

```json
{"ok": true, "message_id": 123, "message_ids": [123, 124]}
```

If a part fails, the error carries `parts_sent` and `parts_total`: the first
`parts_sent` messages were delivered and stay in the chat. A split message
counts as one call against the rate limit. Lengths are counted in UTF-16 code
units, like Telegram does: most emoji count for two.

### Response codes

| Code | Body | Meaning |
|---|---|---|
| `200` | `{"ok":true,…}` | Success |
| `400` | `{"ok":false,"error":…}` | Invalid body: JSON, `text`, `parse_mode`, `disable_notification`, `disable_link_preview` or `buttons` |
| `401` | `{"ok":false,"auth":"missing"}` | No `Authorization` header received |
| `401` | `{"ok":false,"auth":"incorrect"}` | Key matching no client, or a prefix other than `Bearer` |
| `401` | `{"ok":false,"auth":"not-configured"}` | No client key is defined on the Worker |
| `404` | `unknown route` | Unknown route, called with a valid client key |
| `405` | `method not allowed` | Wrong HTTP method (see the `Allow` header) |
| `413` | `body too large` | Body larger than 64 KiB |
| `429` | `too many requests` | Proxy limit exceeded (20 calls per minute, per client) |
| `429` | `rate limited by Telegram` + `retry_after` | Telegram is throttling the bot; wait `retry_after` seconds (also in the `Retry-After` header) |
| `502` | `rejected by Telegram` + `telegram_code`, `telegram_description` | Telegram refused the message (e.g. `chat not found`, `Unauthorized`) |
| `502` | `Telegram unreachable` | Network error between the Worker and Telegram |
| `503` | `proxy not configured` | `TELEGRAM_TOKEN` missing, or no chat defined for this client |
| `504` | `Telegram did not answer in time, outcome unknown` | No answer within 10 s; the message may have been sent anyway |
| `500` | `internal error` | Unexpected error, details deliberately hidden |

## MCP server

The Worker is also a remote MCP server (Streamable HTTP) at
`https://telegate.example.workers.dev/mcp`, protected by OAuth 2.1. Any MCP
client that supports remote servers with OAuth can use it. It exposes a single
tool:

| Tool | Arguments | Effect |
|---|---|---|
| `send_message` | `text` (required), `parse_mode`, `disable_notification`, `disable_link_preview`, `buttons` | The same delivery as `POST /send`, with the same rules and the same rate limit |

The arguments are the fields of `POST /send`, described above: long texts are
split the same way, and `buttons` adds link buttons under the message. The tool
result is the same JSON as `/send` (`{"ok":true,"message_id":…}` or
`{"ok":false,"error":…}`), flagged as an error when `ok` is `false`.

### Setup

1. Define the admin key, in your own terminal:

   ```sh
   openssl rand -hex 32 | tr -d '\n' | pbcopy
   npx wrangler secret put ADMIN_KEY     # paste the key, then keep it in a password manager
   npx wrangler deploy
   ```

   On first deploy, wrangler creates the `OAUTH_KV` namespace by itself. If it
   offers to write the namespace id to `wrangler.jsonc`, you can decline: later
   deploys reuse the namespace already bound to the Worker.

2. In your MCP client, add a remote (custom) MCP server with the URL
   `https://telegate.example.workers.dev/mcp`. The client detects OAuth by
   itself.

3. The client opens telegate's authorization page. Enter:
   - the **admin key**;
   - the **client name** (`AGENT` by default). It plays the same role as for a
     client key: messages go to `TELEGRAM_CHAT_ID_<NAME>` if it exists,
     otherwise to the default chat, and the rate limit is counted under that
     name.

4. In the agent's instructions, ask for example: "When you are done, send the
   summary with the `send_message` tool of the telegate server."

A grant stays valid as long as it is used at least once every 90 days; after
that, the MCP client asks for authorization again.

### Revoking an MCP client

Removing the server in the MCP client does not necessarily invalidate its
tokens on telegate's side. To delete every grant issued under a client name:

```sh
curl -sS -X POST https://telegate.example.workers.dev/admin/revoke \
  -H "Authorization: Bearer $(pbpaste)" \
  -H 'Content-Type: application/json' \
  -d '{"client":"AGENT"}'
# {"ok":true,"client":"AGENT","revoked":1}
```

(with the admin key in the clipboard). Changing `ADMIN_KEY` does not invalidate
grants already issued: it only prevents new ones from being issued with the old
key.

### Added routes

| Route | Role | Protection |
|---|---|---|
| `POST /mcp` | MCP endpoint | OAuth token |
| `GET`/`POST /authorize` | Authorization page | `ADMIN_KEY`, typed in the page |
| `POST /admin/revoke` | Revokes a client's grants | `Authorization: Bearer <ADMIN_KEY>` |
| `/token`, `/register`, `/.well-known/…` | OAuth protocol, handled by `@cloudflare/workers-oauth-provider` | Public by nature |

Without `ADMIN_KEY`, nobody can authorize an MCP client: the MCP part is then
inert and the Worker behaves as a plain HTTP proxy.

## Installation

Prerequisites: Node.js, a Cloudflare account, a Telegram bot created with
`@BotFather`.

```sh
npm install
npx wrangler login
```

### 1. Worker secrets

Type them in your own terminal, never in a conversation with an agent nor in a
file of the repository:

```sh
npx wrangler secret put TELEGRAM_TOKEN      # token given by @BotFather
npx wrangler secret put TELEGRAM_CHAT_ID    # see "Finding the chat id"
```

Then add at least one client (see "Managing clients"), or set up the MCP
server.

### 2. Deploy

```sh
npx wrangler deploy
```

The command prints the Worker's address. Nothing in the repository depends on
it: the Worker reads its own address from each request, so a custom domain
works without any setting.

### 3. Give the key to the caller

The safest setup is one where the agent never holds the key: some agent
platforms let you attach a credential to outgoing requests for a given host,
through their egress proxy. Configure it as:

- **Type**: Bearer (`Authorization` header, `Bearer` prefix)
- **Value**: the same key as the client's `CLIENT_KEY_<NAME>`
- **Host**: `telegate.example.workers.dev`

The agent then calls `/send` without any authentication header. If your
platform has no such feature, prefer the MCP server over putting the key in an
environment variable or in the agent's instructions, where the agent could read
it.

### Managing clients

Add a client named `DIGEST`:

```sh
openssl rand -hex 32 | tr -d '\n' | pbcopy       # key to the clipboard, without displaying it
npx wrangler secret put CLIENT_KEY_DIGEST        # paste the key
npx wrangler secret put TELEGRAM_CHAT_ID_DIGEST  # optional: this client's own chat
```

Then give the same key to the caller (step 3) and check from there:

```sh
curl -sS https://telegate.example.workers.dev/ping
# {"ok":true,"auth":"ok","client":"DIGEST"}
```

Revoke a client, without affecting the others:

```sh
npx wrangler secret delete CLIENT_KEY_DIGEST
npx wrangler secret delete TELEGRAM_CHAT_ID_DIGEST   # if it exists
```

List the clients: `npx wrangler secret list` (names only, never values).

The legacy `CLIENT_KEY` secret, without a suffix, is still accepted under the
client name `default` and always sends to the default chat. Once every client
has a named key, delete it with `npx wrangler secret delete CLIENT_KEY`.

### Finding the chat id

The easiest way is Telegram Web (https://web.telegram.org): open the
conversation and read the identifier at the end of the URL, after the `#`.

| Destination | URL | Chat id |
|---|---|---|
| Private conversation with the bot | "Saved Messages": `#123456789` | The number as is: it is your own user id, and messages arrive in your conversation with the bot |
| Basic group | `#-123456789` | The number with its minus sign |
| Supergroup or channel | `#-1001234567890` | The number, prefixed with `-100` if it is not already |

Other ways: Telegram Desktop (Settings → Advanced → Experimental settings →
"Show Peer IDs in Profile"), or the API with
`https://api.telegram.org/bot<TOKEN>/getUpdates` after writing to the bot.

The bot can only write if you pressed "Start" in its conversation, or if it is
a member of the group or an administrator of the channel.

## Using it from an agent

Over HTTP, with the key injected by the platform, an example instruction:

```
When you are done, send the summary with this command, without adding any
authentication header (it is added automatically):

curl -sS -m 20 -X POST https://telegate.example.workers.dev/send \
  -H 'Content-Type: application/json' \
  -d '{"text":"<your summary>"}'

The expected response is {"ok":true,"message_id":…}. On a 429, wait the number
of seconds given by retry_after and retry once. For any other error, report the
response as is, without trying to work around it.
```

Over MCP, naming the tool is enough: "send the summary with the `send_message`
tool of the telegate server."

To add a button that opens a page, ask for it in the same instruction: "add a
button labelled Open that links to the page you created." The agent then passes
`buttons: [{"text": "Open", "url": "https://…"}]`, in the HTTP body or as a tool
argument.

## Limits

What telegate does not do, by design or not yet:

- It only sends text: no photos, files, polls or locations.
- It cannot edit, delete, pin or reply to a message.
- It does not receive anything: no incoming messages, and no buttons other than
  links, since nothing listens for the taps.
- Formatted text (`parse_mode`) is never split: it is limited to one message.
- It does not target a topic of a forum group.

## Local development

Create a `.dev.vars` file (ignored by git) with test values:

```
CLIENT_KEY_LOCAL=local-key
TELEGRAM_TOKEN=123456:FAKE-TOKEN
TELEGRAM_CHAT_ID=1
ADMIN_KEY=local-admin-key
```

Then:

```sh
npm run dev
curl -H 'Authorization: Bearer local-key' http://localhost:8787/ping
```

To try the MCP server locally, run `npx @modelcontextprotocol/inspector` and
use `http://localhost:8787/mcp`. OAuth needs `https`, or `http` on `localhost`.

With a fake token, `/send` answers `502` with `telegram_code: 401`, which is
enough to check the error path. Do not put the real token in `.dev.vars`.

## Tests

```sh
npm test            # unit and integration tests
npm run coverage    # the same, failing under 100% coverage of src/
```

The tests run with Vitest inside the Workers runtime
(`@cloudflare/vitest-plugin`), with a local KV. Calls to Telegram are mocked:
no test sends a real message or needs a real secret.

GitHub Actions runs the coverage and a deployment dry run on every push to
`main` and every pull request (`.github/workflows/ci.yml`). Dependabot proposes
dependency updates every Monday (`.github/dependabot.yml`). Deployment is not
automated: it stays a manual `npx wrangler deploy`.

## Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| `401 missing` from the agent | Credential injection not configured, wrong environment, or mistyped host | Check the platform's credential settings |
| `401 missing` from your own terminal | Expected if the key only exists in the agent platform's proxy | Test from the agent's environment, or pass the key yourself |
| `401 incorrect` | The key differs from the client's key, or the client was revoked | Set the key again on both sides (`secret put CLIENT_KEY_<NAME>`) |
| Message delivered to the wrong chat | Wrong client, or `TELEGRAM_CHAT_ID_<NAME>` missing | Check the `client` field returned by `/ping`, then the chat secret |
| `403` or `ENOTFOUND` without JSON | Request blocked by the agent platform's network policy | Allow the host `telegate.example.workers.dev` |
| Repeated `429` with `retry_after` | Telegram is throttling the bot, often because another program uses the same token | Find the other user of the token, or revoke it (see below) |
| `502` `chat not found` | Wrong chat id, or bot never started in that chat | Fix the client's chat id, press "Start" |
| `502` `Unauthorized` | Invalid or revoked token | Run `secret put TELEGRAM_TOKEN` again |
| Adding the MCP server fails before the authorization page | Worker not redeployed, or `OAUTH_KV` not bound | Redeploy; check that `npx wrangler deploy` lists the `OAUTH_KV` binding |
| An MCP client must authorize again after a change of address | Tokens are issued for the address the Worker was reached at | Authorize again at the new address |
| "Authorization is not configured" page | `ADMIN_KEY` not defined | `npx wrangler secret put ADMIN_KEY` |
| "Incorrect admin key" page | Wrong key | Go back and try again (20 attempts per minute at most) |
| "Request refused" page after waiting | The form expires after 10 minutes and works only once | Start adding the server again from the MCP client |
| The tool answers `rejected by Telegram` | Same cause as for `/send` | See the `502` rows above |
| `504` | Telegram is slow | Check in Telegram whether the message arrived before sending again |

The Worker's logs are available with `npx wrangler tail` or in the Cloudflare
dashboard (observability is enabled).

## Rotating secrets

- **A client's key**: generate a new key, run
  `npx wrangler secret put CLIENT_KEY_<NAME>`, then update the caller's side
  with the new value. Between the two steps, that client's sends fail with
  `401 incorrect`; other clients are not affected.
- **Rotation without downtime**: create the new key under a second name
  (`CLIENT_KEY_<NAME>_2`, with its `TELEGRAM_CHAT_ID_<NAME>_2` if the client has
  its own chat), update the caller's side, check with `/ping`, then delete the
  old secret.
- **Telegram token**: `/revoke` with `@BotFather`, then
  `npx wrangler secret put TELEGRAM_TOKEN`. Revoking immediately cuts off any
  other program that was using the old token.

A secret change takes effect without redeploying.

## Security

- The Telegram token appears in no response and no error message.
- The client chooses neither the chat nor the Telegram API method: a hijacked
  agent (for example through a prompt injection in content it reads) can at
  worst send text and link buttons to the chat intended for that client, within
  the limit of 20 calls per minute (a call can be split into 8 messages at
  most).
- A compromised key is revoked on its own, without changing the other clients'
  keys.
- An MCP client holds neither a client key nor `ADMIN_KEY`: it holds a one-hour
  access token, refreshed by the MCP client, which only gives access to the
  `send_message` tool for the client name chosen at authorization. Tokens are
  stored hashed in the KV.
- `ADMIN_KEY` is the most sensitive key after the Telegram token: it allows
  authorizing a new MCP client. Type it only on telegate's authorization page,
  never in a conversation with an agent nor in its instructions.
- The `/register` route is open, as OAuth requires for self-registering
  clients: anyone can register an app there, but cannot obtain a token without
  `ADMIN_KEY`. It is limited to 20 calls per minute.
- Client keys are compared in constant time.
- Do not store a client key in an environment variable the agent can read: use
  credential injection or the MCP server instead.
- The rate limit is set in `wrangler.jsonc` (`ratelimits`). It is counted per
  client.

## Files

| File | Role |
|---|---|
| `src/index.js` | Routing, client keys, `/ping` and `/send` routes, OAuth wiring |
| `src/telegram.js` | Message validation and delivery to Telegram |
| `src/mcp.js` | MCP endpoint and `send_message` tool |
| `src/authorization.js` | Authorization page and revocation |
| `src/utils.js` | Shared helpers |
| `test/` | Tests, one file per module plus the full OAuth flow |
| `vitest.config.js` | Test runner and coverage thresholds |
| `wrangler.jsonc` | Configuration: name, KV binding, rate limit. Holds nothing specific to a deployment |
| `.github/` | CI workflow and Dependabot configuration |
| `package.json` | `dev`, `deploy`, `test` and `coverage` scripts, dependencies |
| `CLAUDE.md` | Guidance for coding agents working in this repository: architecture, tests, project rules |
| `LICENSE` | MIT license |

## License

[MIT](LICENSE)
