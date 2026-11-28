import { MCPAdapter } from "@langchain/mcp-adapters";
import type { DynamicStructuredTool } from "@langchain/core/tools";
import type { McpContext } from "../mcp/server";

/**
 * Loads the tools exposed by the stack's other MCP servers (docling, bookstack) so the
 * document agent can call them to retrieve additional content.
 *
 * The servers live on the backend network and verify the caller's Keycloak bearer token,
 * so the token from the incoming MCP request is forwarded as the Authorization header.
 *
 * Env (names only, set in env/.env.docgen):
 *   DOCLING_MCP_URL    internal URL, default http://docling-mcp:3000/api/mcp/docling
 *   BOOKSTACK_MCP_URL  internal URL, default http://bookstack-mcp:3000/api/mcp/bookstack
 */

const DEFAULTS = {
  docling: "http://docling-mcp:3000/api/mcp/docling",
  bookstack: "http://bookstack-mcp:3000/api/mcp/bookstack",
};

function bearerOf(ctx: McpContext): string | undefined {
  const header = ctx.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match ? match[1] : undefined;
}

/** The docling + bookstack tools, ready to pass to createAgent. Empty when neither is configured. */
export async function loadMcpTools(ctx: McpContext): Promise<DynamicStructuredTool[]> {
  const servers: Record<string, { url: string; headers: Record<string, string> }> = {};
  const token = bearerOf(ctx);
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};

  const doclingUrl = process.env.DOCLING_MCP_URL?.trim();
  if (doclingUrl) servers.docling = { url: doclingUrl, headers };
  const bookstackUrl = process.env.BOOKSTACK_MCP_URL?.trim();
  if (bookstackUrl) servers.bookstack = { url: bookstackUrl, headers };

  if (Object.keys(servers).length === 0) return [];

  const client = new MCPAdapter({
    servers,
    onConnectionError: "ignore", // a missing stack (e.g. bookstack down) must not break generation
  });
  try {
    return await client.listTools();
  } finally {
    await client.close().catch(() => {});
  }
}
