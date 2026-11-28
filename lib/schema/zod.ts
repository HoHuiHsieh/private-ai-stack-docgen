import * as z from "zod";

/**
 * Zod schemas for document generation. The model produces a JSON Schema; docgen turns it into a Zod
 * schema with z.fromJSONSchema, and caches the Zod schema's JSON form (z.toJSONSchema) as a string.
 * Document generation rebuilds the Zod schema from that string.
 *
 * z.fromJSONSchema is marked experimental in zod 4, and it throws on JSON Schema it cannot represent.
 * The error is returned to the model as-is.
 */

/** A Zod schema built from a JSON Schema object. Throws when the JSON Schema cannot be converted. */
export function zodSchemaFromJson(jsonSchema: Record<string, unknown>): z.ZodType {
  return z.fromJSONSchema(jsonSchema as Parameters<typeof z.fromJSONSchema>[0]);
}

/**
 * The canonical JSON string for a schema: its Zod form serialized with z.toJSONSchema. This is what
 * the cache stores and what the tools return.
 */
export function schemaToJsonString(jsonSchema: Record<string, unknown>): string {
  return JSON.stringify(z.toJSONSchema(zodSchemaFromJson(jsonSchema)), null, 2);
}
