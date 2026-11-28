import type { McpContext, McpServerDef, McpTool } from "../server";
import { ownerOf } from "../owner";
import { elicitForm } from "../ui";
import { openWebUIEvents, OPEN_WEBUI_KEY_SECRET, OPEN_WEBUI_SERVICE } from "../../openwebui/events";
import { downloadOwuiFile, downloadTerminalFile, imageMime, toDataUrl, uploadOwuiFile } from "../../openwebui/files";
import { generateDocument, generateSchema, type ImagePlaceholder, type StyleOptions } from "../../agent/generate";
import { deleteCachedSchema, getCachedSchema, listCachedSchemas, putCachedSchema } from "../../schema/cache";
import { schemaToJsonString, zodSchemaFromJson } from "../../schema/zod";
import { getSecretMeta, setSecret } from "../../secrets/store";

/**
 * Structured document schema + generation, served at /api/mcp/docgen.
 *
 *   - docgen_generate_schema: design a document schema (a JSON Schema object, possibly nested
 *     for the section hierarchy, with tone/register/mood in the description). Cached per user in
 *     SQLite; a cached schema is reused when use_cache is set.
 *   - docgen_generate_document: generate the document content matching a schema (from the cache
 *     by name, or inline). The agent may call the docling/bookstack MCP tools to retrieve content.
 *     On completion the Markdown is uploaded to Open WebUI as a file, and the chat gets a files event
 *     with the file id and name (no document content in the chat or the tool response).
 *   - docgen_list_schemas / docgen_get_schema / docgen_delete_schema: manage the per-user cache.
 *   - docgen_set_open_webui_key / docgen_check_open_webui_key: manage the Open WebUI API key
 *     (stored encrypted in the shared secrets table; never shown back to the model).
 */

const NAME = /^[A-Za-z0-9._-]{1,120}$/;
const MAX_REQUEST_CHARS = 20000;
const MAX_SCHEMA_CHARS = 20000;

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

/**
 * Status banner for a new schema. The example document itself is not sent to the chat: it is a
 * full document body, and document content only goes to Open WebUI as an uploaded file.
 */
async function emitExample(ctx: McpContext, name: string): Promise<void> {
  const ui = openWebUIEvents(ctx);
  if (!ui.available) return;
  await ui.status(`Schema "${name}" generated`, true);
}

// ---- images -----------------------------------------------------------------------------------------

/** An image the user supplied: an Open WebUI file id, or a file on the Open Terminal (directory + name). */
type ImageInput =
  | { kind: "owui"; fileId: string }
  | { kind: "terminal"; dir: string; name: string };

/** Parses the image inputs from the tool arguments. */
function parseImageInputs(args: Record<string, unknown>): ImageInput[] {
  const inputs: ImageInput[] = [];
  const owuiIds = args.open_webui_file_ids;
  if (owuiIds !== undefined) {
    if (!Array.isArray(owuiIds)) throw new Error('"open_webui_file_ids" must be an array of file ids');
    for (const id of owuiIds) {
      if (typeof id !== "string" || id.trim() === "") {
        throw new Error('"open_webui_file_ids" entries must be non-empty strings');
      }
      inputs.push({ kind: "owui", fileId: id.trim() });
    }
  }
  const terminalFiles = args.terminal_files;
  if (terminalFiles !== undefined) {
    if (!Array.isArray(terminalFiles)) throw new Error('"terminal_files" must be an array');
    for (const f of terminalFiles) {
      if (!f || typeof f !== "object") throw new Error('"terminal_files" entries must be objects');
      const rec = f as Record<string, unknown>;
      if (typeof rec.path !== "string" || rec.path.trim() === "") {
        throw new Error('"terminal_files[].path" (the directory on the Open Terminal) is required');
      }
      if (typeof rec.name !== "string" || rec.name.trim() === "") {
        throw new Error('"terminal_files[].name" (the file name) is required');
      }
      const name = rec.name.trim();
      if (name.includes("/") || name.includes("\\") || name === "." || name === ".." || /[\r\n\0]/.test(name)) {
        throw new Error('"terminal_files[].name" must be a plain file name, without a directory');
      }
      inputs.push({ kind: "terminal", dir: rec.path.trim().replace(/\/+$/, "") || "/", name });
    }
  }
  return inputs;
}

/**
 * Downloads each supplied image and converts it to a base64 data URL. The i-th file is mapped to
 * the i-th key in the schema's `images` array (or `image-<n>` when the schema has no such key).
 * Returns the placeholders to give the model (key + description) and the key -> dataUrl map used
 * to embed the images into the final Markdown.
 */
async function resolveImages(
  sub: string,
  userId: string | undefined,
  inputs: ImageInput[],
  schema: Record<string, unknown>,
): Promise<{ placeholders: ImagePlaceholder[]; dataUrls: Map<string, string> }> {
  const schemaImages = (Array.isArray(schema.images) ? schema.images : []) as {
    key?: unknown;
    description?: unknown;
  }[];
  const placeholders: ImagePlaceholder[] = [];
  const dataUrls = new Map<string, string>();
  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i];
    const img = schemaImages[i];
    const rawKey = img?.key;
    const key = typeof rawKey === "string" && rawKey ? rawKey : `image-${i + 1}`;
    const rawDescription = img?.description;
    const description = typeof rawDescription === "string" ? rawDescription : "";
    const file =
      input.kind === "owui"
        ? await downloadOwuiFile(sub, input.fileId)
        : await downloadTerminalFile(joinPath(input.dir, input.name), userId);
    const mime = imageMime(file.filename, file.contentType);
    if (!mime) {
      const ref = input.kind === "owui" ? `Open WebUI file ${input.fileId}` : `Open Terminal file ${input.name}`;
      throw new Error(`${ref} is not a recognized image (png, jpg, webp, gif, svg, ...)`);
    }
    placeholders.push({ key, description });
    dataUrls.set(key, toDataUrl(file.bytes, mime));
  }
  return { placeholders, dataUrls };
}

/** Directory + file name -> one absolute-looking path, without a doubled slash. */
function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

/**
 * Replaces the model's image placeholders with the embedded data URLs. Both forms are handled:
 * `![alt](image:<key>)` becomes `![alt](data:...)`, and a bare `image:<key>` becomes the data URL.
 * An unknown key is left as written.
 */
export function embedImages(text: string, dataUrls: Map<string, string>): string {
  return text
    .replace(/\(image:([A-Za-z0-9._-]+)\)/g, (match, key: string) => {
      const dataUrl = dataUrls.get(key);
      return dataUrl ? `(${dataUrl})` : match;
    })
    // A key may contain dots, but a trailing dot ends the sentence, not the key ("image:logo.").
    .replace(/image:([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)/g, (match, key: string) => {
      const dataUrl = dataUrls.get(key);
      return dataUrl ?? match;
    });
}

/**
 * Renders a structured document as Markdown. Nested objects become headings; scalar values become
 * `**key**: value` lines. `image:<key>` placeholders in the text are replaced with the embedded
 * data URLs.
 */
export function renderMarkdown(value: unknown, dataUrls: Map<string, string>, depth = 1): string {
  if (typeof value === "string") return embedImages(value, dataUrls);
  if (Array.isArray(value)) {
    return value.map((item) => renderMarkdown(item, dataUrls, depth)).join("\n");
  }
  if (value && typeof value === "object") {
    const lines: string[] = [];
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (val && typeof val === "object" && !Array.isArray(val)) {
        lines.push("#".repeat(Math.min(depth, 6)) + " " + key);
        lines.push(renderMarkdown(val, dataUrls, depth + 1));
      } else {
        lines.push(`**${key}**: ${renderMarkdown(val, dataUrls, depth)}`);
      }
    }
    return lines.join("\n");
  }
  return value === undefined || value === null ? "" : String(value);
}

/**
 * Makes sure every supplied image reaches the document. A picture the model did not place (or placed
 * under a form the embedding does not recognize) is appended in an "Images" section, so no image is
 * silently dropped.
 */
export function appendMissingImages(
  markdown: string,
  dataUrls: Map<string, string>,
  placeholders: ImagePlaceholder[],
): string {
  const missing = placeholders.filter((p) => {
    const url = dataUrls.get(p.key);
    return url !== undefined && !markdown.includes(url);
  });
  if (missing.length === 0) return markdown;
  const lines = ["", "## Images", ""];
  for (const p of missing) {
    lines.push(`![${p.description || p.key}](${dataUrls.get(p.key)})`, "");
  }
  return markdown.trimEnd() + "\n" + lines.join("\n").trimEnd() + "\n";
}

/**
 * Uploads the rendered Markdown to Open WebUI and returns its file id and filename. Returns null
 * when the Open WebUI API key is not stored (the caller then omits the file reference).
 */
async function uploadMarkdown(
  sub: string,
  filename: string,
  markdown: string,
): Promise<{ id: string; filename: string } | null> {
  try {
    return await uploadOwuiFile(sub, filename, new TextEncoder().encode(markdown), "text/markdown");
  } catch (err) {
    console.warn("docgen: markdown upload failed:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Tells the chat the document is ready: a status banner, plus a `files` event that attaches the
 * uploaded Markdown file (id and name only). The document content is never sent to the chat.
 */
async function emitDocumentReady(
  ctx: McpContext,
  title: string,
  uploaded: { id: string; filename: string } | null,
): Promise<void> {
  const ui = openWebUIEvents(ctx);
  if (!ui.available) return;
  if (uploaded) {
    await ui.send({
      type: "files",
      data: { files: [{ type: "file", id: uploaded.id, name: uploaded.filename }] },
    });
  }
  await ui.status(`Document "${title}" generated${uploaded ? ` (${uploaded.filename})` : ""}`, true);
}

// ---- schema generation --------------------------------------------------------------------------------

const generateSchemaTool: McpTool = {
  name: "docgen_generate_schema",
  description:
    "Design a document schema: a JSON Schema whose properties are the document's sections or fields. " +
    "The schema is returned as a JSON string, in the form zod's toJSONSchema(schema) produces. Nested " +
    "objects express the section hierarchy; the top-level description carries the tone, register and mood. " +
    "The result is cached for the user under `name`; when use_cache is true and a cached schema with that " +
    "name exists, it is returned without calling the model. A status banner is sent to the Open WebUI chat.",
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

    // The model's JSON Schema becomes a Zod schema; its JSON string is what gets cached and returned.
    const jsonSchema = await generateSchema({ request, style, tier });
    const schema = schemaToJsonString(jsonSchema);
    putCachedSchema(sub, name, typeof jsonSchema.description === "string" ? jsonSchema.description : "", schema);
    // Emit an example Markdown document (built from the schema's descriptions, no LLM call).
    await emitExample(ctx, name);
    return JSON.stringify({ name, cached: false, schema }, null, 2);
  },
};

// ---- document generation ------------------------------------------------------------------------------

const generateDocumentTool: McpTool = {
  name: "docgen_generate_document",
  description:
    "Generate a structured document matching a schema. Provide the schema inline (`schema`, a JSON " +
    "string or object) or reference a cached one by `schema_name`. The agent may call the docling and " +
    "bookstack MCP tools to retrieve additional content. Images can be supplied by Open WebUI file id " +
    "(`open_webui_file_ids`) or from the Open Terminal (`terminal_files`, directory + file name); they are " +
    "downloaded, embedded into the document as base64 data URLs, and the finished Markdown is uploaded to " +
    "Open WebUI as a file. The tool returns the uploaded file id (not the document content).",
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
      open_webui_file_ids: {
        type: "array",
        items: { type: "string" },
        description:
          "Open WebUI file ids of images to embed, in the order of the schema's `images` array.",
      },
      terminal_files: {
        type: "array",
        items: {
          type: "object",
          properties: {
            path: { type: "string", description: "Directory on the Open Terminal that holds the image" },
            name: { type: "string", description: "File name of the image in that directory" },
          },
          required: ["path", "name"],
        },
        description:
          "Images to embed from the Open Terminal (directory `path` + file `name`), in the order of the " +
          "schema's `images` array.",
      },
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

    // The schema JSON string: cached, or inline (a JSON string or object). It is rebuilt into a Zod schema below.
    let schemaText: string;
    let title: string;
    if (args.schema !== undefined) {
      title = "document";
      if (typeof args.schema === "string") {
        schemaText = args.schema;
      } else if (args.schema && typeof args.schema === "object") {
        schemaText = JSON.stringify(args.schema);
      } else {
        throw new Error('"schema" must be a JSON object');
      }
    } else if (typeof args.schema_name === "string" && args.schema_name) {
      title = args.schema_name;
      const cached = getCachedSchema(sub, args.schema_name);
      if (!cached) {
        throw new Error(`No cached schema named "${args.schema_name}". Generate it first (docgen_generate_schema).`);
      }
      schemaText = cached.schema;
    } else {
      throw new Error('Provide "schema" (inline) or "schema_name" (cached)');
    }

    let jsonSchema: Record<string, unknown>;
    try {
      jsonSchema = JSON.parse(schemaText) as Record<string, unknown>;
    } catch {
      throw new Error('"schema" must be a valid JSON object');
    }
    // Rebuild the Zod schema from the JSON string. An inline schema is canonicalised the same way.
    const zodSchema = zodSchemaFromJson(jsonSchema);
    const canonicalText = args.schema !== undefined ? schemaToJsonString(jsonSchema) : schemaText;

    // Download the supplied images and turn them into base64 data URLs (mapped to the schema's
    // `images` keys). This happens before generation so the model can reference them by key.
    const imageInputs = parseImageInputs(args);
    const callerId = ctx.headers.get("x-openwebui-user-id") ?? undefined;
    const { placeholders, dataUrls } = await resolveImages(sub, callerId, imageInputs, jsonSchema);

    const ui = openWebUIEvents(ctx);
    await ui.status("Generating document...");
    try {
      const doc = await generateDocument({
        zodSchema,
        schemaJson: canonicalText,
        request,
        style,
        images: placeholders,
        ctx,
        tier,
      });
      const markdown = appendMissingImages(renderMarkdown(doc, dataUrls), dataUrls, placeholders);
      const filename = `${title}.md`;
      const uploaded = await uploadMarkdown(sub, filename, markdown);
      await emitDocumentReady(ctx, title, uploaded);
      return JSON.stringify(
        {
          title,
          file_id: uploaded?.id ?? null,
          filename: uploaded?.filename ?? null,
          markdown_chars: markdown.length,
          images: placeholders.map((p) => p.key),
        },
        null,
        2,
      );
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
