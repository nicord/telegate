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

Over HTTP, every request must carry a client key in its `Authorization`
header. What varies is who adds it. Some agent platforms route the agent's
outgoing requests through a gateway of their own, an egress proxy, which can
attach a credential to the requests going to a given host. That is the best
case, shown here: the agent never holds the key.

```mermaid
sequenceDiagram
    participant A as Agent<br/>(sees no secret)
    participant P as Egress proxy<br/>(holds the client key)
    participant W as telegate Worker<br/>(holds token and chat id)
    participant T as Telegram
    A->>P: POST /send {"text": "..."}
    P->>W: same request + Authorization: Bearer KEY
    W->>W: checks the key, validates the message
    W->>T: sendMessage with token + chat_id
    T-->>W: message sent
    W-->>A: {"ok": true, "message_id": 123}
```

Without such a proxy, the caller holds the key and sends the header itself:
fine for a script you run, weaker for an agent, which can then read the key.

Over MCP, there is no key to hand out. You authorize the agent's MCP client
once, in a browser, with the admin key; the client then holds a token that the
agent never sees:

```mermaid
sequenceDiagram
    actor U as You
    participant A as Agent
    participant C as MCP client<br/>(holds the OAuth token)
    participant W as telegate Worker<br/>(holds token and chat id)
    participant T as Telegram
    Note over U,W: Once, when adding the server
    C->>W: discovers OAuth, opens /authorize
    U->>W: types the admin key, picks a client name
    W-->>C: access token + refresh token
    Note over A,T: Then, for each message
    A->>C: tool call send_message {"text": "..."}
    C->>W: POST /mcp + Authorization: Bearer TOKEN
    W->>W: checks the token, validates the message
    W->>T: sendMessage with token + chat_id
    T-->>W: message sent
    W-->>C: {"ok": true, "message_id": 123}
    C-->>A: tool result
```

In both cases the Worker decides where the message goes: the caller cannot
choose the chat, nor call any other Telegram method.

The secrets, and where they live:

| Secret | Where it is stored | Who sees it |
|---|---|---|
| Telegram bot token | Worker secret `TELEGRAM_TOKEN` | The Worker only |
| Default chat | Worker secret `TELEGRAM_CHAT_ID` | The Worker only |
| A client's own chat (optional) | Worker secret `TELEGRAM_CHAT_ID_<NAME>` | The Worker only |
| A client's key | Worker secret `CLIENT_KEY_<NAME>` **and** on the caller's side: its platform's egress proxy if it has one, else the caller itself | The Worker, and that proxy or the caller |
| Admin key (MCP server) | Worker secret `ADMIN_KEY` | The Worker, and you when you type it on the authorization page |
| An MCP client's tokens | KV `OAUTH_KV` (hashed) and the MCP client | The Worker and the MCP client |

`<NAME>` is the name you give the client, in uppercase letters, digits and `_`
(for example `DIGEST`, `HEALTH`). It is not secret: `/ping` returns it.

To install it, follow "Getting started" below.

One bot is enough for all clients: the same token can write to as many chats as
needed.

## Getting started

Steps 1 to 4 are common; then pick step 5A (HTTP), step 5B (MCP), or both. Run
every command in your own terminal: no secret should ever be typed in a
conversation with an agent, nor saved in a file of the repository.

You need Node.js, a Cloudflare account (the free plan is enough) and a Telegram
account.

### 1. Create the bot

1. In Telegram, open a conversation with `@BotFather`, send `/newbot` and follow
   the questions. BotFather answers with the bot's **token**, which looks like
   `123456789:AAH…`.
2. Open a conversation with your new bot and press **Start**. A bot cannot
   write to someone who has never started it. To write to a group or a channel
   instead, add the bot to the group, or make it an administrator of the
   channel.

### 2. Find the chat id

The chat id says where messages go. The easiest way to find it is Telegram Web
(https://web.telegram.org): open the conversation and read the identifier at
the end of the URL, after the `#`.

| Destination | Conversation to open | URL ends with | Chat id |
|---|---|---|---|
| Yourself, in your conversation with the bot | "Saved Messages" | `#123456789` | The number as is: it is your own user id |
| Basic group | The group | `#-123456789` | The number with its minus sign |
| Supergroup or channel | The group or channel | `#-1001234567890` | The number, prefixed with `-100` if it is not already |

For a private conversation, the chat id is your own user id, not the bot's: do
not use the bot's `@name`. Other ways to find an id: Telegram Desktop (Settings
→ Advanced → Experimental settings → "Show Peer IDs in Profile"), or
`https://api.telegram.org/bot<TOKEN>/getUpdates` after writing to the bot.

### 3. Deploy the Worker

```sh
git clone https://github.com/nicord/telegate.git
cd telegate
npm install
npx wrangler login      # opens a browser to connect your Cloudflare account
npx wrangler deploy
```

If this is your first Worker, wrangler asks you to choose a `workers.dev`
subdomain. The last command prints the Worker's address, such as
`https://telegate.<your-subdomain>.workers.dev`. Note it: it replaces
`https://telegate.example.workers.dev` in every example below. On this first
deploy, wrangler also creates the KV namespace used by the MCP server; if it
offers to write the namespace id to `wrangler.jsonc`, you can decline.

### 4. Give the Worker the bot's token and the chat id

```sh
npx wrangler secret put TELEGRAM_TOKEN      # paste the token from step 1
npx wrangler secret put TELEGRAM_CHAT_ID    # paste the chat id from step 2
```

Each command asks for the value and hides what you paste. A secret takes effect
immediately, without redeploying. At this point the Worker can write to
Telegram, but nobody is allowed to ask it to.

### About the keys you are about to create

Steps 5A and 5B each create a key. Both work the same way:

- **Generate** a long random value. On macOS, this puts one in the clipboard
  without displaying it:

  ```sh
  openssl rand -hex 32 | tr -d '\n' | pbcopy
  ```

  On Linux, replace `pbcopy` with `wl-copy` or `xclip -selection clipboard`.
  You can also let your password manager generate a random password of 40
  characters or more, letters and digits only.
- **Store** it in your password manager before doing anything else. Cloudflare
  never shows a secret again once it is saved.
- **If you lose it**, nothing is broken: create a new one with the same
  `wrangler secret put` command. See "Rotating secrets".

| Key | What it allows | When you need it again |
|---|---|---|
| A client key (`CLIENT_KEY_<NAME>`) | Sending messages over HTTP, as that client | Only when configuring the caller. Afterwards the copy in your password manager is a backup |
| The admin key (`ADMIN_KEY`) | Authorizing an MCP client, and revoking one | Every time you connect a new MCP client, or revoke one. Keep it |

### 5A. HTTP: create a client key

Choose a name for the client, in uppercase letters, digits and `_`. The example
uses `DIGEST`.

1. Generate a key and store it (see above), then give it to the Worker:

   ```sh
   npx wrangler secret put CLIENT_KEY_DIGEST    # paste the key
   ```

2. Check it from your terminal, with the key still in the clipboard (on
   Linux, replace `pbpaste` with `wl-paste` or
   `xclip -o -selection clipboard`):

   ```sh
   curl -sS https://telegate.example.workers.dev/ping \
     -H "Authorization: Bearer $(pbpaste)"
   # {"ok":true,"auth":"ok","client":"DIGEST"}

   curl -sS -X POST https://telegate.example.workers.dev/send \
     -H "Authorization: Bearer $(pbpaste)" \
     -H 'Content-Type: application/json' \
     -d '{"text":"Hello from telegate"}'
   # {"ok":true,"message_id":1}
   ```

   The message should arrive in Telegram. If not, see "Troubleshooting".

3. Give the key to the caller. The safest setup is one where the agent never
   holds it: some agent platforms let you attach a credential to outgoing
   requests for a given host, through their egress proxy (see "How it
   works"). Configure it as:

   - **Type**: Bearer (`Authorization` header, `Bearer` prefix)
   - **Value**: the client key
   - **Host**: your Worker's host, such as `telegate.example.workers.dev`

   The agent then calls `/send` without any authentication header: see "Using
   it from an agent".

   Without such a feature, the caller sends the header itself, as the `curl`
   commands above do. That suits a script of yours. For an agent, prefer the
   MCP server (step 5B) over putting the key in an environment variable or in
   its instructions, where it could read it.

To add more clients, give one its own chat, or revoke one, see "Managing
clients".

### 5B. MCP: create the admin key and connect a client

1. Generate a key and store it (see above), then give it to the Worker:

   ```sh
   npx wrangler secret put ADMIN_KEY    # paste the key
   ```

2. In your MCP client, add a remote (custom) MCP server with the URL
   `https://telegate.example.workers.dev/mcp`. The client detects OAuth by
   itself; there is no key or header to enter there.

3. The client opens telegate's authorization page in your browser. Check that
   the page names the app you are connecting, then enter:
   - the **admin key**, pasted from your password manager;
   - the **client name** (`AGENT` by default): uppercase letters, digits and
     `_`. Messages go to `TELEGRAM_CHAT_ID_<NAME>` if that secret exists,
     otherwise to the default chat, and the rate limit is counted under that
     name.

   Press **Allow**. The browser returns to the MCP client, which now lists the
   `send_message` tool.

4. Try it: ask the agent to "send 'Hello from telegate' with the `send_message`
   tool of the telegate server". The message should arrive in Telegram.

The admin key is never given to the MCP client: it only proves, once, that you
allow the connection. A connection stays valid as long as it is used at least
once every 90 days; after that, the MCP client asks for authorization again. To
cut one off, see "Revoking an MCP client".

## HTTP API

The `/ping` and `/send` routes require `Authorization: Bearer <client key>`.
Without a valid key the answer is always `401`, whatever the route.

### `GET /ping`

Checks that the client key gets through and tells which client it belongs to.
Useful to test that an egress proxy adds the key.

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

To connect a client, see "Getting started", step 5B.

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

## Managing clients

Each HTTP client is one secret, `CLIENT_KEY_<NAME>`. `<NAME>` is not secret:
`/ping` returns it.

Add a client, following the key advice of "Getting started":

```sh
npx wrangler secret put CLIENT_KEY_HEALTH        # paste a new key
npx wrangler secret put TELEGRAM_CHAT_ID_HEALTH  # optional: this client's own chat
```

Without a chat of its own, a client writes to the default chat
(`TELEGRAM_CHAT_ID`). The same optional secret gives a chat to an MCP client
authorized under that name.

List the clients (names only, never values):

```sh
npx wrangler secret list
```

Revoke a client, without affecting the others:

```sh
npx wrangler secret delete CLIENT_KEY_HEALTH
npx wrangler secret delete TELEGRAM_CHAT_ID_HEALTH   # if it exists
```

A secret named `CLIENT_KEY`, without a suffix, is also accepted, under the
client name `default`; it always sends to the default chat. Prefer named keys.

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
- **Admin key**: generate a new key and run
  `npx wrangler secret put ADMIN_KEY`. MCP clients already authorized keep
  working: the admin key is only used on the authorization page and by
  `/admin/revoke`.

A secret change takes effect without redeploying. Update your password manager
at the same time.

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
| `AGENTS.md` | Guidance for coding agents working in this repository: architecture, tests, project rules |
| `CLAUDE.md` | Imports `AGENTS.md`, for the agent that reads this file name instead |
| `LICENSE` | MIT license |

## License

[MIT](LICENSE)
