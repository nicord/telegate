// Message validation and delivery to Telegram. Used by `POST /send` and by the
// MCP tool: both paths apply exactly the same rules.

// Telegram's limit for one message, in UTF-16 code units like `String.length`.
const MAX_PART_LENGTH = 4096;
// A longer plain text is split into several messages, up to this total.
const MAX_TEXT_LENGTH = 4 * MAX_PART_LENGTH;
const MAX_BUTTONS = 8;
const MAX_BUTTON_TEXT_LENGTH = 64;
const TELEGRAM_TIMEOUT_MS = 10_000;
const CHAT_PREFIX = "TELEGRAM_CHAT_ID_";

export const LEGACY_CLIENT = "default";
export const PARSE_MODES = ["HTML", "MarkdownV2", "Markdown"];

// The client's own chat if it has one, otherwise the default chat.
function chatForClient(env, client) {
  const own = client === LEGACY_CLIENT ? undefined : env[CHAT_PREFIX + client];
  return own || env.TELEGRAM_CHAT_ID;
}

// One counter per client: a chatty client does not block the others.
export async function withinRateLimit(env, client) {
  if (!env.RATE_LIMITER) return true;
  const { success } = await env.RATE_LIMITER.limit({ key: `send:${client}` });
  return success;
}

// Returns { message } if the body is valid, otherwise { error }.
// Only the fields listed here are forwarded to Telegram: the client can neither
// choose the chat nor call another API method.
export function validateMessage(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { error: "JSON object expected" };
  }
  const {
    text,
    parse_mode,
    disable_notification,
    disable_link_preview,
    buttons,
  } = body;
  if (typeof text !== "string" || text.trim() === "") {
    return { error: "'text' field required" };
  }
  if (parse_mode !== undefined && !PARSE_MODES.includes(parse_mode)) {
    return { error: "invalid 'parse_mode'" };
  }
  // Formatted text is never split: a cut could fall inside a tag.
  if (parse_mode !== undefined && text.length > MAX_PART_LENGTH) {
    return {
      error: `'text' exceeds ${MAX_PART_LENGTH} characters with 'parse_mode'`,
    };
  }
  if (text.length > MAX_TEXT_LENGTH) {
    return { error: `'text' exceeds ${MAX_TEXT_LENGTH} characters` };
  }
  if (
    disable_notification !== undefined &&
    typeof disable_notification !== "boolean"
  ) {
    return { error: "invalid 'disable_notification'" };
  }
  if (
    disable_link_preview !== undefined &&
    typeof disable_link_preview !== "boolean"
  ) {
    return { error: "invalid 'disable_link_preview'" };
  }
  if (buttons !== undefined && !validButtons(buttons)) {
    return { error: "invalid 'buttons'" };
  }
  const message = { text };
  if (parse_mode !== undefined) message.parse_mode = parse_mode;
  if (disable_notification !== undefined) {
    message.disable_notification = disable_notification;
  }
  if (disable_link_preview !== undefined) {
    message.link_preview_options = { is_disabled: disable_link_preview };
  }
  if (buttons !== undefined) {
    // One button per row. Only link buttons: the other kinds need a bot that
    // listens for the taps, which this proxy is not.
    message.reply_markup = {
      inline_keyboard: buttons.map(({ text, url }) => [{ text, url }]),
    };
  }
  return { message };
}

// 1 to 8 buttons, each a non-blank label and an https link.
function validButtons(buttons) {
  if (!Array.isArray(buttons)) return false;
  if (buttons.length < 1 || buttons.length > MAX_BUTTONS) return false;
  return buttons.every((button) => {
    if (button === null || typeof button !== "object") return false;
    const { text, url } = button;
    if (typeof text !== "string" || text.trim() === "") return false;
    if ([...text].length > MAX_BUTTON_TEXT_LENGTH) return false;
    return typeof url === "string" && isHttpsUrl(url);
  });
}

function isHttpsUrl(value) {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

// Splits a text into parts that each fit in one Telegram message. Cuts at a
// paragraph, else a line, else a word, as late as possible; never in the first
// half of a part, so that a text cannot turn into a flood of tiny messages.
export function splitText(text) {
  const parts = [];
  let rest = text;
  while (rest.length > MAX_PART_LENGTH) {
    const cut = cutIndex(rest);
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  parts.push(rest);
  return parts.filter((part) => part !== "");
}

function cutIndex(text) {
  const window = text.slice(0, MAX_PART_LENGTH);
  for (const separator of ["\n\n", "\n", " "]) {
    const index = window.lastIndexOf(separator);
    if (index >= MAX_PART_LENGTH / 2) return index;
  }
  // No usable separator: cut at the limit, but not inside a surrogate pair.
  const last = window.charCodeAt(MAX_PART_LENGTH - 1);
  const splitsPair = last >= 0xd800 && last <= 0xdbff;
  return splitsPair ? MAX_PART_LENGTH - 1 : MAX_PART_LENGTH;
}

// Sends a validated message to the client's chat, in several parts if the text
// is too long for one. Buttons go under the last part.
// Returns { status, data, headers }; never throws an error containing the token.
export async function sendToTelegram(env, client, message) {
  const chatId = chatForClient(env, client);
  if (!env.TELEGRAM_TOKEN || !chatId) {
    return { status: 503, data: { ok: false, error: "proxy not configured" } };
  }

  const { text, reply_markup, ...options } = message;
  const parts = splitText(text);
  const ids = [];
  for (const [index, part] of parts.entries()) {
    const payload = { chat_id: chatId, ...options, text: part };
    const isLast = index === parts.length - 1;
    if (isLast && reply_markup !== undefined) payload.reply_markup = reply_markup;

    const result = await sendPart(env, payload);
    if (!result.data.ok) {
      // Tell the caller how far a split message got before failing.
      if (parts.length > 1) {
        result.data.parts_sent = index;
        result.data.parts_total = parts.length;
      }
      return result;
    }
    ids.push(result.data.message_id);
  }

  const data = { ok: true, message_id: ids[0] };
  if (ids.length > 1) data.message_ids = ids;
  return { status: 200, data };
}

async function sendPart(env, payload) {
  let response;
  try {
    response = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
      },
    );
  } catch (error) {
    if (error?.name === "TimeoutError") {
      // Unknown outcome: Telegram may have processed the message without
      // answering in time.
      return {
        status: 504,
        data: {
          ok: false,
          error: "Telegram did not answer in time, outcome unknown",
        },
      };
    }
    return { status: 502, data: { ok: false, error: "Telegram unreachable" } };
  }

  let result = null;
  try {
    result = await response.json();
  } catch {
    // non-JSON response: handled as a failure below
  }

  if (response.ok && result?.ok) {
    return {
      status: 200,
      data: { ok: true, message_id: result.result?.message_id ?? null },
    };
  }
  const retryAfter = result?.parameters?.retry_after;
  if (result?.error_code === 429 && Number.isInteger(retryAfter)) {
    return {
      status: 429,
      data: {
        ok: false,
        error: "rate limited by Telegram",
        retry_after: retryAfter,
      },
      headers: { "Retry-After": String(retryAfter) },
    };
  }
  return {
    status: 502,
    data: {
      ok: false,
      error: "rejected by Telegram",
      telegram_code: result?.error_code ?? response.status,
      telegram_description: result?.description ?? null,
    },
  };
}
