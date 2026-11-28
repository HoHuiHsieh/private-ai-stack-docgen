import type { McpContext, McpServerDef, McpTool } from "../server";
import { ownerOf } from "../owner";
import { elicitForm } from "../ui";
import { openWebUIEvents, OPEN_WEBUI_KEY_SECRET, OPEN_WEBUI_SERVICE } from "../../openwebui/events";
import { generateDocument, generateSchema, type StyleOptions } from "../../agent/generate";
import { deleteCachedSchema, getCachedSchema, listCachedSchemas, putCachedSchema } from "../../schema/cache";
import { getSecretMeta, setSecret } from "../../secrets/store";

/**
 * Structured document schema + generation, served at /api/mcp/docgen.
 *
 *   - docgen_generate_schema: design a document schema (a JSON Schema object, possibly nested
 *     for the section hierarchy, with tone/register/mood in the description). Cached per user in
 *     SQLite; a cached schema is reused when use_cache is set.
 *   - docgen_generate_document: generate the document content matching a schema (from the cache
 *     by name, or inline). The agent may call the docling/bookstack MCP tools to retrieve content.
 *     On completion the document is pushed to the Open WebUI chat as chunked markdown code-block
 *     events.
 *   - docgen_list_schemas / docgen_get_schema / docgen_delete_schema: manage the per-user cache.
 *   - docgen_set_open_webui_key / docgen_check_open_webui_key: manage the Open WebUI API key
 *     (stored encrypted in the shared secrets table; never shown back to the model).
 */

const NAME = /^[A-Za-z0-9._-]{1,120}$/;
const MAX_REQUEST_CHARS = 20000;
const MAX_SCHEMA_CHARS = 20000;
const CHUNK_CHARS = 2000;

function parseStyle(args: Record<string, unknown>): StyleOptions {
  const style: StyleOptions = {};
  for (const key of ["tone", "register", "mood"] as const) {
    const value = args[key];
    if (value !== undefined) {
      if (typeof value !== "string" || value.trim() === "" || value.length > 200) {
        throw new Error(`"${key}" must be a non-empty string of at most 200 characters`);
      }
      style[key] = value.trim();
    }
  }
  return style;
}

function parseRequest(args: Record<string, unknown>): string {
  const request = args.request;
  if (typeof request !== "string" || request.trim() === "") throw new Error('"request" is required');
  if (request.length > MAX_REQUEST_CHARS) {
    throw new Error(`"request" must be at most ${MAX_REQUEST_CHARS} characters`);
  }
  return request;
}

function parseTier(args: Record<string, unknown>): string | undefined {
  const tier = args.llm_tier;
  if (tier === undefined) return undefined;
  if (typeof tier !== "string" || !/^[a-z0-9-]{1,40}$/.test(tier)) {
    throw new Error('"llm_tier" must be a models.json tier name, e.g. "fast"');
  }
  return tier;
}

/** Splits text into chunks of at most size characters, breaking on newlines where possible. */
function chunk(text: string, size: number): string[] {
  if (text.length <= size) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf("\n", size);
    if (cut < size / 2) cut = size;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

/** Pushes a document to the Open WebUI chat as a markdown code block, in chunks. */
async function emitDocument(ctx: McpContext, title: string, doc: Record<string, unknown>): Promise<void> {
  const ui = openWebUIEvents(ctx);
  if (!ui.available) return;
  const body = "```json\n" + JSON.stringify(doc, null, 2) + "\n```";
  for (const piece of chunk(body, CHUNK_CHARS)) {
    await ui.append(piece);
  }
  await ui.status(`Document "${title}" generated`, true);
}

/**
 * Builds an example Markdown document from a schema's descriptions (no LLM call).
 * Each property becomes a heading and its description is the content; nested objects
 * (sections) recurse one heading level deeper.
 */
function buildExampleMarkdown(name: string, schema: Record<string, unknown>, depth = 1): string {
  const lines: string[] = [];
  lines.push("#".repeat(Math.min(depth, 6)) + " " + name);
  lines.push("");
  if (typeof schema.description === "string" && schema.description) {
    lines.push(schema.description);
    lines.push("");
  }
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  for (const [key, value] of Object.entries(props)) {
    if (!value || typeof value !== "object") continue;
    if (value.type === "object") {
      lines.push(buildExampleMarkdown(key, value, depth + 1));
      lines.push("");
    } else {
      lines.push(`**${key}** — ${typeof value.description === "string" ? value.description : ""}`);
      lines.push("");
    }
  }
  return lines.join("\n").trimEnd();
}

/** Pushes an example Markdown document (from the schema's descriptions) to the chat, in chunks. */
async function emitExample(ctx: McpContext, name: string, schema: Record<string, unknown>): Promise<void> {
  const ui = openWebUIEvents(ctx);
  if (!ui.available) return;
  const body = "```markdown\n" + buildExampleMarkdown(name, schema) + "\n```";
  for (const piece of chunk(body, CHUNK_CHARS)) {
    await ui.append(piece);
  }
  await ui.status(`Example document for "${name}" generated`, true);
}

// ---- schema generation --------------------------------------------------------------------------------

const generateSchemaTool: McpTool = {
  name: "docgen_generate_schema",
  description:
    "Design a document schema: a JSON Schema object whose properties are the document's sections or " +
    "fields. Nested objects express the section hierarchy; the top-level description carries the tone, " +
    "register and mood. The result is cached for the user under `name`; when use_cache is true and a " +
    "cached schema with that name exists, it is returned without calling the model. When a new schema " +
    "is generated, an example Markdown document (built from the schema's descriptions, no LLM call) is " +
    "pushed to the Open WebUI chat as a code block.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Cache key for this schema, e.g. 'contactInfoSchema'" },
      request: {
        type: "string",
        description: "What the document is about and what sections/fields it needs",
      },
      tone: { type: "string", description: "Desired tone, e.g. 'professional'" },
      register: { type: "string", description: "Desired register, e.g. 'formal'" },
      mood: { type: "string", description: "Desired mood, e.g. 'warm'" },
      use_cache: {
        type: "boolean",
        description: "Return the cached schema for `name` if present (default true)",
      },
      llm_tier: { type: "string", description: "models.json LLM tier to use (default 'fast')" },
    },
    required: ["name", "request"],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const sub = ownerOf(ctx);
    const name = args.name;
    if (typeof name !== "string" || !NAME.test(name)) {
      throw new Error('"name" must be 1-120 letters, digits, dots, dashes or underscores');
    }
    const request = parseRequest(args);
    const style = parseStyle(args);
    const tier = parseTier(args);
    const useCache = args.use_cache !== false;

    if (useCache) {
      const cached = getCachedSchema(sub, name);
      if (cached) {
        return JSON.stringify({ name, cached: true, schema: cached.schema }, null, 2);
      }
    }

    const schema = await generateSchema({ request, style, tier });
    putCachedSchema(sub, name, typeof schema.description === "string" ? schema.description : "", schema);
    // Emit an example Markdown document (built from the schema's descriptions, no LLM call).
    await emitExample(ctx, name, schema);
    return JSON.stringify({ name, cached: false, schema }, null, 2);
  },
};

// ---- document generation ------------------------------------------------------------------------------

const generateDocumentTool: McpTool = {
  name: "docgen_generate_document",
  description:
    "Generate a structured document matching a schema. Provide the schema inline (`schema`, a JSON " +
    "string or object) or reference a cached one by `schema_name`. The agent may call the docling and " +
    "bookstack MCP tools to retrieve additional content. On completion the document is pushed to the " +
    "Open WebUI chat as a markdown code block.",
  inputSchema: {
    type: "object",
    properties: {
      schema_name: { type: "string", description: "Name of a cached schema to use (see docgen_generate_schema)" },
      schema: {
        type: "string",
        description: "Inline JSON Schema (a JSON string or object) the document must match",
      },
      request: {
        type: "string",
        description: "The detailed request and the contents of the document to generate",
      },
      tone: { type: "string", description: "Desired tone, e.g. 'professional'" },
      register: { type: "string", description: "Desired register, e.g. 'formal'" },
      mood: { type: "string", description: "Desired mood, e.g. 'warm'" },
      llm_tier: { type: "string", description: "models.json LLM tier to use (default 'fast')" },
    },
    required: ["request"],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const sub = ownerOf(ctx);
    const request = parseRequest(args);
    const style = parseStyle(args);
    const tier = parseTier(args);

    let schema: Record<string, unknown>;
    let title: string;
    if (args.schema !== undefined) {
      title = "document";
      if (typeof args.schema === "string") {
        try {
          schema = JSON.parse(args.schema) as Record<string, unknown>;
        } catch {
          throw new Error('"schema" must be a valid JSON object');
        }
      } else if (args.schema && typeof args.schema === "object") {
        schema = args.schema as Record<string, unknown>;
      } else {
        throw new Error('"schema" must be a JSON object');
      }
    } else if (typeof args.schema_name === "string" && args.schema_name) {
      title = args.schema_name;
      const cached = getCachedSchema(sub, args.schema_name);
      if (!cached) {
        throw new Error(`No cached schema named "${args.schema_name}". Generate it first (docgen_generate_schema).`);
      }
      schema = cached.schema;
    } else {
      throw new Error('Provide "schema" (inline) or "schema_name" (cached)');
    }

    const ui = openWebUIEvents(ctx);
    await ui.status("Generating document...");
    try {
      const doc = await generateDocument({ schema, request, style, ctx, tier });
      await emitDocument(ctx, title, doc);
      return JSON.stringify({ title, document: doc }, null, 2);
    } catch (err) {
      await ui.status("Document generation failed", true);
      throw err;
    }
  },
};

// ---- cache management ---------------------------------------------------------------------------------

const listSchemasTool: McpTool = {
  name: "docgen_list_schemas",
  description: "List the document schemas cached for the user (name, description, timestamps).",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async (_args, ctx) => {
    const sub = ownerOf(ctx);
    const schemas = listCachedSchemas(sub);
    return JSON.stringify(
      { count: schemas.length, schemas: schemas.map((s) => ({ name: s.name, description: s.description, updatedAt: s.updatedAt })) },
      null,
      2,
    );
  },
};

const getSchemaTool: McpTool = {
  name: "docgen_get_schema",
  description: "Get one cached document schema by name, including its full JSON Schema object.",
  inputSchema: {
    type: "object",
    properties: { name: { type: "string", description: "Cache key of the schema" } },
    required: ["name"],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const sub = ownerOf(ctx);
    const name = args.name;
    if (typeof name !== "string" || !NAME.test(name)) {
      throw new Error('"name" must be 1-120 letters, digits, dots, dashes or underscores');
    }
    const cached = getCachedSchema(sub, name);
    if (!cached) return JSON.stringify({ name, found: false }, null, 2);
    return JSON.stringify({ name, found: true, description: cached.description, schema: cached.schema }, null, 2);
  },
};

const deleteSchemaTool: McpTool = {
  name: "docgen_delete_schema",
  description: "Delete one cached document schema by name.",
  inputSchema: {
    type: "object",
    properties: { name: { type: "string", description: "Cache key of the schema to delete" } },
    required: ["name"],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const sub = ownerOf(ctx);
    const name = args.name;
    if (typeof name !== "string" || !NAME.test(name)) {
      throw new Error('"name" must be 1-120 letters, digits, dots, dashes or underscores');
    }
    const removed = deleteCachedSchema(sub, name);
    return removed ? `The schema "${name}" was deleted.` : `No cached schema named "${name}".`;
  },
};

// ---- Open WebUI secret management ---------------------------------------------------------------------

const setKeyTool: McpTool = {
  name: "docgen_set_open_webui_key",
  description:
    "Open a secure form for the user to enter their Open WebUI API key (Settings > Account > API Keys). " +
    "It is encrypted and stored; the value is never shown back to the model. Required for pushing " +
    "generated documents to the Open WebUI chat.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async (_args, ctx) => {
    const sub = ownerOf(ctx);
    const outcome = await elicitForm(
      ctx,
      "Enter your Open WebUI API key. It is encrypted and stored; the value is not shown back.",
      {
        type: "object",
        properties: { apiKey: { type: "string", title: "Open WebUI API key", format: "password" } },
        required: ["apiKey"],
      },
    );
    if (outcome.action === "unsupported") {
      return "This client cannot show the secure form. Use a client that supports elicitation (Open WebUI) to set the key.";
    }
    if (outcome.action !== "accept") return "Open WebUI key update cancelled. Nothing was stored.";

    const apiKey = outcome.content.apiKey;
    if (typeof apiKey !== "string" || apiKey.trim() === "" || apiKey.length > 4096) {
      throw new Error("The Open WebUI API key is required and must be at most 4096 characters");
    }
    await setSecret(sub, OPEN_WEBUI_SERVICE, OPEN_WEBUI_KEY_SECRET, apiKey.trim());
    return "The Open WebUI API key was stored. The value was not shown.";
  },
};

const checkKeyTool: McpTool = {
  name: "docgen_check_open_webui_key",
  description:
    "Report whether an Open WebUI API key is stored for the user, and when it was last changed. Never returns the key.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async (_args, ctx) => {
    const sub = ownerOf(ctx);
    const meta = await getSecretMeta(sub, OPEN_WEBUI_SERVICE, OPEN_WEBUI_KEY_SECRET);
    if (!meta) return JSON.stringify({ configured: false }, null, 2);
    return JSON.stringify({ configured: true, updatedAt: meta.updatedAt }, null, 2);
  },
};

export const docgenServer: McpServerDef = {
  name: "docgen",
  version: "0.1.0",
  tools: [
    generateSchemaTool,
    generateDocumentTool,
    listSchemasTool,
    getSchemaTool,
    deleteSchemaTool,
    setKeyTool,
    checkKeyTool,
  ],
};
