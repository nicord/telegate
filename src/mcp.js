// MCP endpoint (`/mcp`), to plug telegate into an AI agent as a remote MCP
// server.
// The OAuth library has already verified the token: `ctx.props.client` is the
// client name chosen on the authorization page.
//
// Stateless: a fresh MCP server per request, plain JSON responses.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import {
  PARSE_MODES,
  sendToTelegram,
  validateMessage,
  withinRateLimit,
} from "./telegram.js";
import { json } from "./utils.js";

const MAX_BODY_SIZE = 64 * 1024; // bytes

export const mcpHandler = {
  async fetch(request, env, ctx) {
    try {
      const client = ctx.props?.client;
      if (typeof client !== "string" || client === "") {
        return json({ ok: false, error: "grant has no client" }, 403);
      }
      if (request.method !== "POST") {
        // No SSE stream and no session: only POST is useful.
        return json({ ok: false, error: "method not allowed" }, 405, {
          Allow: "POST",
        });
      }
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: MAX_BODY_SIZE,
      });
      await buildServer(env, client).connect(transport);
      return await transport.handleRequest(request);
    } catch {
      return json({ ok: false, error: "internal error" }, 500);
    }
  },
};

function buildServer(env, client) {
  const server = new McpServer({ name: "telegate", version: "0.2.0" });
  server.registerTool(
    "send_message",
    {
      title: "Send a Telegram message",
      description:
        "Sends a text message to the Telegram chat configured for this " +
        "connector. The recipient is fixed and cannot be chosen. " +
        "A plain text over 4096 characters is split into several messages, " +
        "up to 16384 characters; with parse_mode the limit is 4096. " +
        "20 calls per minute. Link buttons can be added under the message.",
      inputSchema: {
        text: z.string().describe("Message text, not empty."),
        parse_mode: z
          .enum(PARSE_MODES)
          .optional()
          .describe("Telegram formatting. Without this field: plain text."),
        disable_notification: z
          .boolean()
          .optional()
          .describe("true to send silently."),
        disable_link_preview: z
          .boolean()
          .optional()
          .describe("true to hide the preview of links in the text."),
        buttons: z
          .array(
            z.object({
              text: z.string().describe("Button label, 64 characters at most."),
              url: z.string().describe("https link opened by the button."),
            }),
          )
          .optional()
          .describe("Up to 8 link buttons shown under the message, one per row."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      const { message, error } = validateMessage(args);
      if (error) return toolResult({ ok: false, error });
      if (!(await withinRateLimit(env, client))) {
        return toolResult({ ok: false, error: "too many requests" });
      }
      const { data } = await sendToTelegram(env, client, message);
      return toolResult(data);
    },
  );
  return server;
}

function toolResult(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    isError: !data.ok,
  };
}
