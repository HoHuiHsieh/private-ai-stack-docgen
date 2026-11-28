# docgen

> This directory is a sub-project of [`private-ai-stack`](https://github.com/HoHuiHsieh/private-ai-stack).

Structured document schema and content generation. A LangChain agent designs a document schema
(a JSON Schema object, possibly nested for the section hierarchy, with the tone, register and mood
in the description) and then generates the document content that matches it. The agent can call the
stack's other MCP servers (docling, bookstack) to retrieve additional content.

Documents can embed images: the schema declares image placeholders, the caller supplies the image
files (by Open WebUI file id or from the Open Terminal), docgen downloads them, embeds them into the
Markdown as base64 data URLs, and uploads the finished Markdown to Open WebUI. The tool returns the
uploaded file id — not the document content.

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
    `OPEN_WEBUI_URL`, `OPEN_TERMINAL_URL`, `OPEN_TERMINAL_API_KEY` (Open Terminal image reads),
    `DOCLING_MCP_URL`, `BOOKSTACK_MCP_URL`.

## Secrets

The Open WebUI API key is stored encrypted in the shared `service_secrets` table (the agent
database), keyed by the owner (the Keycloak `sub`) and service `docgen`. It is set through the
`docgen_set_open_webui_key` MCP tool (secure form), never by editing files. Values are never shown
back to the model.

| Name | Set by | Scope | Purpose |
|---|---|---|---|
| `open_webui_api_key` | `docgen_set_open_webui_key` (secure form) | owner | Pushes chat events, downloads Open WebUI file images, and uploads the generated Markdown |

## Schema cache

Generated schemas are cached per user in a single local SQLite database (`/app/data/schemas.sqlite`,
the `docgen_data` volume). All users share the one file; the `owner` column (the Keycloak `sub`) is
part of the primary key and every query filters on it, so one user's schemas are never visible to
another. A schema is stored as a JSON string: the Zod schema serialized with `z.toJSONSchema`. Nested objects express the section hierarchy, and the
top-level description carries the tone, register and mood.

## MCP tools

Endpoint: `POST /api/mcp/docgen` (Keycloak bearer token).

| Tool | Arguments | What it does |
|---|---|---|
| `docgen_generate_schema` | `name`, `request`, `tone`, `register`, `mood`, `use_cache`, `llm_tier` | Designs a document schema (the model's JSON Schema is converted with `z.fromJSONSchema` and cached as the Zod schema's JSON string, `z.toJSONSchema`; nested sections, tone/register/mood in the description, optional `images` placeholders). Cached per user under `name`; reuses the cache when `use_cache` is true. Returns the schema as a JSON string. On a new schema, sends a status banner to the chat (no document content) |
| `docgen_generate_document` | `schema_name` or `schema`, `request`, `tone`, `register`, `mood`, `open_webui_file_ids`, `terminal_files` (`path` + `name`), `llm_tier` | Generates the document matching the schema (cached by name, or inline). The JSON string is rebuilt into a Zod schema with `z.fromJSONSchema` and used as the structured-output format. The agent may call the docling/bookstack MCP tools. Images are downloaded, embedded as base64 data URLs, and the Markdown is uploaded to Open WebUI as a file. Returns `file_id`, `filename`, and `images` (keys), not the content |
| `docgen_list_schemas` | none | Lists the user's cached schemas |
| `docgen_get_schema` | `name` | Gets one cached schema, including its full JSON Schema object |
| `docgen_delete_schema` | `name` | Deletes one cached schema |
| `docgen_set_open_webui_key` | none (secure form) | Stores the Open WebUI API key |
| `docgen_check_open_webui_key` | none | Reports whether the key is set (presence and timestamp only) |

## Images and file upload

- **Schema placeholders** — `docgen_generate_schema` may add a top-level `images` array. Each item
  has a `key` (a short unique id) and a `description` (what the image shows and where it belongs).
  The schema only names the placeholders; the image files are supplied at generation time.
- **Supplying images** — `docgen_generate_document` accepts `open_webui_file_ids` (an array of
  Open WebUI file ids) and/or `terminal_files` (an array of `{ path, name }`: the directory on the
  Open Terminal and the file name in it). The i-th supplied image is mapped to the i-th `images` key
  in the schema (or `image-<n>` if the schema has no such key).
- **Download** — Open WebUI files come from `GET /api/v1/files/{id}/content`, with the user's Open WebUI
  API key. Terminal files come directly from the Open Terminal, `GET {OPEN_TERMINAL_URL}/files/view?path=<path>/<name>`,
  with `OPEN_TERMINAL_API_KEY`; in multi-user mode the caller's Open WebUI user id is sent as `X-User-Id`.
- **Embed** — each image is converted to a base64 data URL (`data:image/png;base64,...`). The model
  writes `![alt](image:<key>)`, and the rendered Markdown has the data URL in place of `image:<key>`.
- **Upload** — the finished Markdown is uploaded to Open WebUI (`POST /api/v1/files/`). The tool returns
  the new `file_id`, `filename`, and the image keys. The document content is never in the tool response.

## Open WebUI events

- **Schema status** — when `docgen_generate_schema` produces a new schema, a status banner is sent.
  No document content is sent to the chat.
- **Document ready** — when `docgen_generate_document` finishes, a `files` event attaches the uploaded
  Markdown file (`{ type: "files", data: { files: [{ type: "file", id, name }] }}`) and a status banner
  is sent. The document content is not chunked into the chat.

Open WebUI must forward the chat and message ids with the MCP request (globally via
`ENABLE_FORWARD_USER_INFO_HEADERS=True`, or per connection with the `X-Chat-Id` / `X-Message-Id`
headers). Without the ids or the stored API key, events are skipped and the tool still returns its
result.

## Verify

- `docker compose --env-file .env -f services/docgen/docker-compose.yml ps`
- `docgen_generate_schema` returns a schema (with an `images` array when images are requested) and
  caches it; `docgen_list_schemas` shows it.
- `docgen_generate_document` returns `{ file_id, filename, ... }`; the Markdown is uploaded to
  Open WebUI with the images embedded as data URLs.
