import type { McpContext } from "../mcp/server";
import { getSecret } from "../secrets/store";

/**
 * Pushes live UI events from an MCP tool into the Open WebUI chat that called it.
 *
 * Open WebUI must forward the chat and message ids with the MCP request, either
 * globally (ENABLE_FORWARD_USER_INFO_HEADERS=True) or per connection (custom headers
 * X-Chat-Id / X-Message-Id). The API key is the docgen secret open_webui_api_key, set
 * with the docgen_set_open_webui_key tool. It is never read from env.
 *
 * Events are best-effort: if the ids, the key, or the config are missing, or the POST
 * fails, the helper logs and does nothing, so the tool still returns its result.
 *
 * Env (name only, set in env/.env.docgen):
 *   OPEN_WEBUI_URL   internal base URL, e.g. http://open-webui:3000 (backend network)
 */

export const OPEN_WEBUI_SERVICE = "docgen";
export const OPEN_WEBUI_KEY_SECRET = "open_webui_api_key";

export type NotificationLevel = "info" | "success" | "warning" | "error";
export type OpenWebUIEvent = { type: string; data: Record<string, unknown> };

export type OpenWebUIEvents = {
  /** False when chat/message ids, the key, or the config are missing; calls are no-ops. */
  available: boolean;
  /** Progress banner above the response. Send done=true when finished. */
  status(description: string, done?: boolean): Promise<void>;
  /** Toast in the corner. */
  notify(content: string, level?: NotificationLevel): Promise<void>;
  /** Overwrite the message bubble. */
  replace(content: string): Promise<void>;
  /** Append text to the message bubble (best in Legacy tool mode). */
  append(content: string): Promise<void>;
  /** Clickable follow-up prompt chips. */
  followUps(items: string[]): Promise<void>;
  /** Rename the chat in the sidebar. */
  setTitle(title: string): Promise<void>;
  /** Error banner on the message. */
  error(content: string): Promise<void>;
  /** Send any raw event. */
  send(event: OpenWebUIEvent): Promise<void>;
};

const EVENT_TIMEOUT_MS = 5000;

function pick(headers: Headers, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = headers.get(name);
    if (value) return value;
  }
  return undefined;
}

/** The Open WebUI chat id forwarded with this MCP request, or undefined when none was sent. */
export function chatIdOf(ctx: McpContext): string | undefined {
  return pick(ctx.headers, "x-openwebui-chat-id", "x-chat-id");
}

export function openWebUIEvents(ctx: McpContext): OpenWebUIEvents {
  const chatId = chatIdOf(ctx);
  const messageId = pick(ctx.headers, "x-openwebui-message-id", "x-message-id");
  const baseUrl = process.env.OPEN_WEBUI_URL?.trim();
  const available = Boolean(chatId && messageId && baseUrl);

  async function send(event: OpenWebUIEvent): Promise<void> {
    if (!available || !chatId || !messageId || !baseUrl) return;
    try {
      const apiKey = await getSecret(String(ctx.claims.sub ?? ""), OPEN_WEBUI_SERVICE, OPEN_WEBUI_KEY_SECRET);
      if (!apiKey) return; // key not set: events are skipped, as before
      const url = `${baseUrl.replace(/\/$/, "")}/api/v1/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/event`;
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(event),
        cache: "no-store",
        signal: AbortSignal.timeout(EVENT_TIMEOUT_MS),
      });
      if (!res.ok) console.warn(`Open WebUI event "${event.type}" failed: HTTP ${res.status}`);
    } catch (err) {
      console.warn(`Open WebUI event "${event.type}" failed:`, err instanceof Error ? err.message : err);
    }
  }

  return {
    available,
    status: (description, done = false) =>
      send({ type: "status", data: { description, done, hidden: false } }),
    notify: (content, level = "info") => send({ type: "notification", data: { type: level, content } }),
    replace: (content) => send({ type: "replace", data: { content } }),
    append: (content) => send({ type: "message", data: { content } }),
    followUps: (items) => send({ type: "chat:message:follow_ups", data: { follow_ups: items } }),
    setTitle: (title) => send({ type: "chat:title", data: { title } }),
    error: (content) => send({ type: "chat:message:error", data: { error: { content } } }),
    send,
  };
}
