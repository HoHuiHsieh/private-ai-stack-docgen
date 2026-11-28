# docgen

> This directory is a sub-project of [`private-ai-stack`](https://github.com/HoHuiHsieh/private-ai-stack).

Structured document schema and content generation. A LangChain agent designs a document schema
(a JSON Schema object, possibly nested for the section hierarchy, with the tone, register and mood
in the description) and then generates the document content that matches it. The agent can call the
stack's other MCP servers (docling, bookstack) to retrieve additional content. Generated documents
are pushed to the Open WebUI chat as chunked markdown code-block events.

## Containers

| Service | Role | Ports |
|---|---|---|
| `docgen` | MCP `/api/mcp/docgen` (schema + document generation, cache and secret management) | none (internal) |

Start: `./start.sh prod docgen` (or `./start.sh dev docgen` for hot reload). Start the root stack first.

## Configuration

- **`models.json`** (root, gitignored): the LLM used for generation. The default tier is `fast`
  (the local model); any tier can be chosen per request with the `llm_tier` argument.
- **Env files** (`env/`, created from the `.example` files, never committed):
  - `.env.docgen`: `MCP_JWKS_URL`, `MCP_JWT_ISSUER`, `MCP_JWT_AUDIENCE`, `OIDC_ISSUER`,
    `APP_PUBLIC_URL`, `AGENT_DATABASE_URL`, `PG_POOL_MAX`, `SECRETS_ENCRYPTION_KEY`,
    `OPEN_WEBUI_URL`, `DOCLING_MCP_URL`, `BOOKSTACK_MCP_URL`.

## Secrets

The Open WebUI API key is stored encrypted in the shared `service_secrets` table (the agent
database), keyed by the owner (the Keycloak `sub`) and service `docgen`. It is set through the
`docgen_set_open_webui_key` MCP tool (secure form), never by editing files. Values are never shown
back to the model.

| Name | Set by | Scope | Purpose |
|---|---|---|---|
| `open_webui_api_key` | `docgen_set_open_webui_key` (secure form) | owner | Pushes generated documents to the Open WebUI chat |

## Schema cache

Generated schemas are cached per user in a single local SQLite database (`/app/data/schemas.sqlite`,
the `docgen_data` volume). All users share the one file; the `owner` column (the Keycloak `sub`) is
part of the primary key and every query filters on it, so one user's schemas are never visible to
another. A schema is a JSON Schema object; nested objects express the section hierarchy, and the
top-level description carries the tone, register and mood.

## MCP tools

Endpoint: `POST /api/mcp/docgen` (Keycloak bearer token).

| Tool | Arguments | What it does |
|---|---|---|
| `docgen_generate_schema` | `name`, `request`, `tone`, `register`, `mood`, `use_cache`, `llm_tier` | Designs a document schema (nested sections, tone/register/mood in the description). Cached per user under `name`; reuses the cache when `use_cache` is true. On a new schema, pushes an example Markdown document (built from the schema's descriptions, no LLM call) to the chat as a code block |
| `docgen_generate_document` | `schema_name` or `schema`, `request`, `tone`, `register`, `mood`, `llm_tier` | Generates the document matching the schema (cached by name, or inline). The agent may call the docling/bookstack MCP tools. Pushes the result to the Open WebUI chat as a markdown code block |
| `docgen_list_schemas` | none | Lists the user's cached schemas |
| `docgen_get_schema` | `name` | Gets one cached schema, including its full JSON Schema object |
| `docgen_delete_schema` | `name` | Deletes one cached schema |
| `docgen_set_open_webui_key` | none (secure form) | Stores the Open WebUI API key |
| `docgen_check_open_webui_key` | none | Reports whether the key is set (presence and timestamp only) |

## Open WebUI events

Two kinds of content are emitted to the calling chat as a code block, split into chunks:

- **Schema example** — when `docgen_generate_schema` produces a new schema, an example Markdown
  document is built from the schema's descriptions (no LLM call) and pushed as a ` ```markdown `
  code block.
- **Document** — when `docgen_generate_document` finishes, the generated document is pushed as a
  ` ```json ` code block.

Open WebUI must forward the chat and message ids with the MCP request (globally via
`ENABLE_FORWARD_USER_INFO_HEADERS=True`, or per connection with the `X-Chat-Id` / `X-Message-Id`
headers). Without the ids or the stored API key, events are skipped and the tool still returns its
result.

## Verify

- `docker compose --env-file .env -f services/docgen/docker-compose.yml ps`
- `docgen_generate_schema` returns a schema and caches it; `docgen_list_schemas` shows it.
- `docgen_generate_document` returns the document and pushes it to the Open WebUI chat.
