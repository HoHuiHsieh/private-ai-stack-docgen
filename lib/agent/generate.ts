import { createAgent, providerStrategy } from "langchain";
import type * as z from "zod";
import type { McpContext } from "../mcp/server";
import { buildModel } from "./model";
import { loadMcpTools } from "./mcp-tools";

/**
 * Generates document schemas and structured documents with LangChain agents.
 *
 * Both use the models.json LLM tier and `providerStrategy` to force the model's final
 * answer to match a JSON schema.
 *
 *   - generateSchema: the schema is a JSON Schema object describing a document. It may be
 *     nested (one property per section, each value itself a JSON Schema object) and its
 *     description carries the tone, register and mood. No tools are used.
 *   - generateDocument: the schema is the document's shape; the agent may call the stack's
 *     MCP tools (docling, bookstack) to retrieve additional content before writing.
 *
 *   const agent = createAgent({
 *     model,                                  // local model from models.json
 *     tools: [docling_tools, bookstack_tools],// MCP services in this private-ai-stack
 *     responseFormat: providerStrategy(schema)
 *   });
 *   const result = await agent.invoke({ messages: [system, ai(schema), user(request)] });
 */

const SCHEMA_SYSTEM_PROMPT =
  "You design JSON Schemas that describe the structure of a document. Given a request, produce a " +
  "single JSON Schema object (type 'object') whose properties are the document's sections or fields. " +
  "Use nested objects for the section hierarchy: each section is a property whose value is itself a " +
  "JSON Schema object. Every property needs a clear description. Put the document's tone, register and " +
  "mood in the top-level description. List the fields that must always be present in 'required'. " +
  "If the document should contain images (photos, logos, diagrams, screenshots), add a top-level " +
  "'images' property: an array of objects, each with a 'key' (a short unique id, e.g. 'logo') and a " +
  "'description' (what the image shows and where it belongs in the document). The actual image files " +
  "are supplied separately by file id; the schema only names the placeholders. " +
  "Return only the JSON Schema object.";

const DOCUMENT_SYSTEM_PROMPT =
  "You generate structured documents. You are given a JSON schema that describes the document's " +
  "structure, including its sections (nested objects) and the tone, register and mood to use. " +
  "Produce the document content that exactly matches the schema: every required field present, " +
  "each section filled with appropriate, well-written content. If the request refers to material you " +
  "do not have, use the available tools to retrieve it before writing. " +
  "When the schema has an 'images' list, place each image in the document at the spot its " +
  "description indicates, using the Markdown placeholder ![<key>](image:<key>) where <key> is the " +
  "image's key. Do not invent image URLs; only use the image:<key> placeholders. " +
  "Return only the structured document, with no commentary outside the schema fields.";

/** An image placeholder: a key the model references and a description of the image. */
export type ImagePlaceholder = { key: string; description?: string };

/** A JSON Schema object (the shape providerStrategy accepts). */
type JsonSchemaFormat = {
  type: "null" | "boolean" | "object" | "array" | "number" | "string" | "integer";
  description?: string;
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
  [key: string]: unknown;
};

/** The shape of a document schema: a JSON Schema object, with nested sections allowed. */
const SCHEMA_META: JsonSchemaFormat = {
  type: "object",
  description: "A JSON Schema object describing the structure of a document.",
  properties: {
    type: { type: "string", description: "Must be 'object'." },
    description: {
      type: "string",
      description: "Human-readable description of the document, including its tone, register and mood.",
    },
    properties: {
      type: "object",
      description:
        "One entry per document section or field. Each value is itself a JSON Schema object; use nested " +
        "objects for the section hierarchy.",
      additionalProperties: true,
    },
    required: {
      type: "array",
      items: { type: "string" },
      description: "Field names that must be present.",
    },
    images: {
      type: "array",
      description:
        "Optional. Image placeholders for the document. Each item is an object with 'key' (a short " +
        "unique id) and 'description' (what the image shows and where it belongs).",
      items: {
        type: "object",
        properties: {
          key: { type: "string", description: "Short unique id for the image, e.g. 'logo'." },
          description: { type: "string", description: "What the image shows and where it belongs." },
        },
        required: ["key", "description"],
      },
    },
  },
  required: ["type", "description", "properties"],
  additionalProperties: true,
};

export type StyleOptions = {
  tone?: string;
  register?: string;
  mood?: string;
};

/** The style clauses to weave into a prompt, e.g. " Tone: professional. Register: formal. Mood: warm." */
function styleClause(style: StyleOptions): string {
  const parts = [
    style.tone ? `Tone: ${style.tone}` : "",
    style.register ? `Register: ${style.register}` : "",
    style.mood ? `Mood: ${style.mood}` : "",
  ].filter(Boolean);
  return parts.length ? ` ${parts.join(". ")}.` : "";
}

/** Designs a document schema (a JSON Schema object) from a request. No tools are used. */
export async function generateSchema(opts: {
  request: string;
  style: StyleOptions;
  tier?: string;
}): Promise<Record<string, unknown>> {
  const model = buildModel(opts.tier ?? "fast");
  const agent = createAgent({
    model,
    responseFormat: providerStrategy(SCHEMA_META),
  });
  const result = await agent.invoke({
    messages: [
      { role: "system", content: SCHEMA_SYSTEM_PROMPT },
      { role: "user", content: `${opts.request}${styleClause(opts.style)}` },
    ],
  });
  const response = (result as { structuredResponse?: unknown }).structuredResponse;
  if (!response || typeof response !== "object") {
    throw new Error("The model did not return a schema");
  }
  return response as Record<string, unknown>;
}

/** Builds the user message for document generation, including the image placeholders. */
function documentUserMessage(request: string, style: StyleOptions, images: ImagePlaceholder[]): string {
  let message = `${request}${styleClause(style)}`;
  if (images.length > 0) {
    const list = images
      .map((img) => `- ${img.key}: ${img.description ?? ""}`.trim())
      .join("\n");
    message +=
      `\n\nImages available (reference them with the placeholder ![<key>](image:<key>)):\n${list}`;
  }
  return message;
}

/**
 * Generates a structured document matching the given Zod schema (rebuilt from the cached JSON string).
 * The agent may call the MCP tools.
 */
export async function generateDocument(opts: {
  zodSchema: z.ZodType;
  schemaJson: string;
  request: string;
  style: StyleOptions;
  images?: ImagePlaceholder[];
  ctx: McpContext;
  tier?: string;
}): Promise<Record<string, unknown>> {
  const model = buildModel(opts.tier ?? "fast");
  const tools = await loadMcpTools(opts.ctx);

  const agent = createAgent({
    model,
    tools,
    responseFormat: providerStrategy(opts.zodSchema),
  });

  const result = await agent.invoke({
    messages: [
      { role: "system", content: DOCUMENT_SYSTEM_PROMPT },
      { role: "ai", content: opts.schemaJson },
      { role: "user", content: documentUserMessage(opts.request, opts.style, opts.images ?? []) },
    ],
  });

  const response = (result as { structuredResponse?: unknown }).structuredResponse;
  if (!response || typeof response !== "object") {
    throw new Error("The model did not return a structured document");
  }
  return response as Record<string, unknown>;
}
