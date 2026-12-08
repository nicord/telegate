# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## The project

telegate is a Cloudflare Worker (plain JavaScript, ES modules, no build step) that protects a Telegram bot token. A client, typically an AI agent, sends a message text and nothing else; the Worker adds the token and the destination chat, which stay in its secrets, and calls Telegram's `sendMessage`.

There are two ways in: an HTTP API (`POST /send`, one key per client) and a remote MCP server (`/mcp`, one `send_message` tool, protected by OAuth 2.1).

The whole repository is in English: code, comments, tests, documentation, commit messages.

- [README.md](README.md): API reference, setup, client management, troubleshooting, security notes. It is the reference for anything a user of the proxy sees.

## Commands

```sh
npm install
npm test                                 # Vitest inside the Workers runtime
npm run coverage                         # the same, failing under 100% coverage of src/
npx vitest run test/telegram.test.js     # a single file
npx vitest run -t "name of the test"     # a single test
npm run dev                              # http://localhost:8787 (needs .dev.vars, see the README)
npx wrangler deploy --dry-run            # checks that the Worker bundles and lists its bindings
```

The CI (`.github/workflows/ci.yml`) runs `npm run coverage` and the dry run on every push to `main` and every pull request. Dependabot opens its pull requests on Mondays, titled `build(deps): …` or `ci(deps): …`.

There is no linter and no type checker. Deployment (`npx wrangler deploy`) and secrets (`npx wrangler secret put …`) are run by the owner, in their own terminal: do not run them, give the command instead.

## Architecture

Five modules in `src/`, each depending only on the ones below it:

1. **`index.js`**: the entry point. It builds the OAuth provider (lazily, one per origin the Worker is reached at), throttles `/register`, and routes: `/authorize` and `/admin/revoke` to `authorization.js`, `/mcp` to `mcp.js` through the OAuth library, everything else to the key-authenticated routes `/ping` and `/send`, which it implements itself.
2. **`mcp.js`**: the MCP endpoint. Stateless: a fresh `McpServer` and transport per request, JSON responses. Its only tool calls the same functions as `/send`.
3. **`authorization.js`**: the OAuth consent page, gated by `ADMIN_KEY`, and the revocation route.
4. **`telegram.js`**: everything about a message. `validateMessage` turns a client body into the fields sent to Telegram, `splitText` cuts a long text, `sendToTelegram` delivers it and maps Telegram's answer to `{ status, data, headers }`.
5. **`utils.js`**: `json`, hashing, constant-time comparison, HTML escaping.

Points that take reading several files:

- **One validation, two entry points**: `/send` and the MCP tool both go through `validateMessage`, `withinRateLimit` and `sendToTelegram`. A new message option is added in `validateMessage`, then exposed in the tool's `inputSchema` in `mcp.js`, then documented in the README's field table. Never validate in only one of the two paths.
- **Allow-list, not block-list**: `validateMessage` builds the outgoing message from the fields it knows and drops the rest. That is what stops a client from choosing the chat or passing arbitrary Telegram parameters. Do not spread a client body into the payload.
- **Clients**: a client is a name. Over HTTP it comes from the secret that matched (`CLIENT_KEY_<NAME>`, or the legacy `CLIENT_KEY` as `default`); over MCP it is `props.client`, chosen on the authorization page and stored in the OAuth grant. The name selects the chat (`TELEGRAM_CHAT_ID_<NAME>`, else `TELEGRAM_CHAT_ID`) and the rate limit counter.
- **OAuth is delegated**: `@cloudflare/workers-oauth-provider` owns `/token`, `/register`, the `.well-known` documents, token storage in `OAUTH_KV` and token checks on `/mcp`. Our code owns only the consent page. The grant's `userId` is the client name, which is how `/admin/revoke` finds the grants to delete. Renaming the `client` key in `props` would break every grant already issued.
- **OAuth is optional**: without `OAUTH_KV`, `index.js` skips the provider and the Worker is a plain HTTP proxy. Without `ADMIN_KEY`, nobody can authorize an MCP client.
- **The Worker's address comes from the request**: the OAuth issuer and the MCP resource are `new URL(request.url).origin`, never a setting. Tokens are bound to that address, so the same deployment reached under another hostname is another OAuth server. An origin the library refuses (plain `http` outside localhost) gets the HTTP routes only.
- **Rate limiter keys**: one `RATE_LIMITER` binding, several counters: `send:<client>`, `admin` (admin key attempts), `register` (OAuth client registration).
- **Lengths are UTF-16 code units**, like Telegram counts them, so `String.length` is the right measure and most emoji count for two.

## Tests

- Vitest runs inside the Workers runtime through `@cloudflare/vitest-plugin`, with the bindings of `wrangler.jsonc` and a local KV.
- Tests build their own `env` (`makeEnv`, `makeOAuthEnv` in `test/helpers.js`): they do not depend on `.dev.vars`.
- No test reaches Telegram: the outgoing `fetch` is replaced with `mockTelegram` or `vi.spyOn(globalThis, "fetch")`, restored after each test.
- One test file per module, plus `test/oauth.test.js`, which runs the whole connector flow (discovery, registration, consent, token, MCP call, revocation) against the real OAuth library. `test/authorization.test.js` uses a fake of that library to reach every branch of the page.
- The KV is shared between the tests of a file: a test that counts grants uses client names no other test uses.
- `npm run coverage` fails under 100% statements, branches, functions and lines of `src/`: new code arrives with its tests.

## Project rules

- **Type prefix**: every commit title starts with its type, followed by `: ` and a verb in the present tense, lowercase. One type per commit; if it mixes two, take the one that matters most to a user of the proxy (a `feat` that fixes a bug on the way stays a `feat`).
  - `feat`: new behaviour visible to a client or to the owner (route, field, tool argument, page).
  - `fix`: a defect corrected; behaviour is back to what was expected.
  - `perf`: faster or cheaper, without changing the result.
  - `refactor`: the code changes shape, not behaviour.
  - `docs`: documentation only (README, CLAUDE.md, comments).
  - `test`: tests only, without touching the code they check.
  - `build`: dependencies, tooling, `wrangler.jsonc` without functional effect.
  - `ci`: GitHub Actions workflows, Dependabot.
  - `chore`: the rest of the upkeep, which fits no other type.

  Examples: `feat: adds link buttons to messages`, `fix: counts text length in UTF-16 units`, `docs: describes how to revoke an MCP client`.
- **Branches**: do not commit on `main` directly. Work on a branch, then fast-forward `main` when the owner asks for the merge.
- **Documentation up to date**: a change to a route, a field, an error message, a secret, a command or a rule updates the README and this file in the same commit.
- **Secrets**: no token, key, chat id or bot name ever goes into the repository, a test, a log or a conversation. Tests use obviously fake values. The Telegram token must never appear in a response or an error message: `sendToTelegram` returns fixed error strings, and the top-level handlers answer `internal error` without details, because an upstream error can contain the Telegram URL.
- **Secrets are compared in constant time** (`timingSafeEqual` in `utils.js`), and every client key is checked on each request.
- **Agent-neutral**: the proxy works with any HTTP caller and any MCP client. Code and README name no particular AI product.
- **Nothing about a deployment in the repository**: no Worker address (the README uses `telegate.example.workers.dev`), no KV namespace id, no account id. `wrangler.jsonc` binds `OAUTH_KV` without an `id`: wrangler reuses the namespace already bound to the deployed Worker. If a deploy writes an id back into `wrangler.jsonc`, do not commit it.
- **Compatibility**: the response shapes of `/send` and of the tool (`ok`, `message_id`, `error`, `retry_after`, `telegram_code`) are used by agents' instructions. Add fields rather than renaming or removing them.
