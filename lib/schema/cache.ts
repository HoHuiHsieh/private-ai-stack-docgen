import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";

/**
 * Per-user cache of generated document schemas, in a local SQLite database.
 *
 * A schema is a JSON Schema object describing the structure of a document. It may be
 * nested: the top-level object has one property per section, and each section's value
 * is itself a JSON Schema object (the section hierarchy). The schema's description may
 * carry the tone, register and mood the document should use.
 *
 * The database file lives in /app/data (the docgen_data volume), one file per user so a
 * user's schemas are never visible to another. The file path is derived from the
 * Keycloak `sub`, which is validated to a safe character set before it is used.
 *
 * Env (name only, set in env/.env.docgen):
 *   DOCGEN_DATA_DIR   directory for the sqlite files, default /app/data
 */

const DATA_DIR = process.env.DOCGEN_DATA_DIR?.trim() || "/app/data";
const SUB = /^[A-Za-z0-9._-]{1,200}$/;

let db: DatabaseSync | null = null;

/** The user's schema database, opened (and created) on first use. */
function userDb(sub: string): DatabaseSync {
  if (!SUB.test(sub)) throw new Error("Invalid user id for the schema cache");
  if (!db) {
    mkdirSync(DATA_DIR, { recursive: true });
    db = new DatabaseSync(`${DATA_DIR}/schemas-${sub}.sqlite`);
    db.exec(
      `CREATE TABLE IF NOT EXISTS schemas (
         name        text PRIMARY KEY,
         description text NOT NULL,
         schema      text NOT NULL,
         created_at  text NOT NULL DEFAULT (datetime('now')),
         updated_at  text NOT NULL DEFAULT (datetime('now'))
       );`,
    );
  }
  return db;
}

export type CachedSchema = {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

type Row = { name: string; description: string; schema: string; created_at: string; updated_at: string };

function rowToCached(row: Row): CachedSchema {
  return {
    name: row.name,
    description: row.description,
    schema: JSON.parse(row.schema) as Record<string, unknown>,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const SELECT = "SELECT name, description, schema, created_at, updated_at FROM schemas";

/** The user's cached schema by name, or null. */
export function getCachedSchema(sub: string, name: string): CachedSchema | null {
  const row = userDb(sub).prepare(`${SELECT} WHERE name = ?`).get(name) as Row | undefined;
  return row ? rowToCached(row) : null;
}

/** All of the user's cached schemas (name, description, timestamps). */
export function listCachedSchemas(sub: string): CachedSchema[] {
  const rows = userDb(sub).prepare(`${SELECT} ORDER BY name`).all() as Row[];
  return rows.map(rowToCached);
}

/** Stores (or replaces) one of the user's cached schemas. */
export function putCachedSchema(sub: string, name: string, description: string, schema: Record<string, unknown>): void {
  userDb(sub)
    .prepare(
      `INSERT INTO schemas (name, description, schema, updated_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT (name) DO UPDATE SET
         description = excluded.description,
         schema = excluded.schema,
         updated_at = excluded.updated_at`,
    )
    .run(name, description, JSON.stringify(schema));
}

/** Deletes one of the user's cached schemas. Returns true if a row was removed. */
export function deleteCachedSchema(sub: string, name: string): boolean {
  const res = userDb(sub).prepare("DELETE FROM schemas WHERE name = ?").run(name);
  return (res.changes ?? 0) > 0;
}
