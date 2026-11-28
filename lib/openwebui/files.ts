import { getSecret } from "../secrets/store";
import { OPEN_WEBUI_SERVICE, OPEN_WEBUI_KEY_SECRET } from "./events";

/**
 * Open WebUI file operations for docgen:
 *
 *   - downloadOwuiFile:     GET  {OPEN_WEBUI_URL}/api/v1/files/{id}/content   (raw bytes)
 *   - downloadTerminalFile: GET  {OPEN_TERMINAL_URL}/files/view?path=...     (raw bytes, terminal key)
 *   - uploadOwuiFile:      POST {OPEN_WEBUI_URL}/api/v1/files/  (multipart) -> { id, filename }
 *
 * Open WebUI calls use the user's stored Open WebUI API key (the docgen secret open_webui_api_key,
 * set with the docgen_set_open_webui_key tool). Open Terminal calls use OPEN_TERMINAL_API_KEY from
 * env. They throw on failure; the caller decides whether a missing key or a failed download is fatal.
 */

export type DownloadedFile = {
  bytes: Uint8Array;
  contentType: string;
  filename: string;
};

const FILE_TIMEOUT_MS = 30_000;

async function apiKey(sub: string): Promise<string> {
  const key = await getSecret(sub, OPEN_WEBUI_SERVICE, OPEN_WEBUI_KEY_SECRET);
  if (!key) throw new Error("No Open WebUI API key is stored. Set it with docgen_set_open_webui_key first.");
  return key;
}

function baseUrl(): string {
  const base = process.env.OPEN_WEBUI_URL?.trim();
  if (!base) throw new Error("OPEN_WEBUI_URL is not set");
  return base.replace(/\/$/, "");
}

function filenameFromDisposition(disposition: string | null, fallback: string): string {
  if (!disposition) return fallback;
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(disposition);
  if (star) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      return star[1];
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(disposition);
  return plain ? plain[1] : fallback;
}

async function fetchBytes(url: string, apiKey: string): Promise<DownloadedFile> {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${apiKey}` },
    cache: "no-store",
    signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Open WebUI file download failed: HTTP ${res.status}`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const contentType = res.headers.get("content-type") ?? "application/octet-stream";
  const filename = filenameFromDisposition(res.headers.get("content-disposition"), "file");
  return { bytes, contentType, filename };
}

/** Downloads an Open WebUI file by its file id (raw bytes). */
export async function downloadOwuiFile(sub: string, fileId: string): Promise<DownloadedFile> {
  const key = await apiKey(sub);
  return fetchBytes(`${baseUrl()}/api/v1/files/${encodeURIComponent(fileId)}/content`, key);
}

/**
 * Downloads a file from Open Terminal: GET {OPEN_TERMINAL_URL}/files/view?path=... (raw bytes).
 * Auth is the terminal's API key (OPEN_TERMINAL_API_KEY, from env). In multi-user mode the caller's
 * Open WebUI user id goes in X-User-Id so the file is read from that user's workspace.
 */
export async function downloadTerminalFile(path: string, userId: string | undefined): Promise<DownloadedFile> {
  const base = process.env.OPEN_TERMINAL_URL?.trim().replace(/\/$/, "");
  const key = process.env.OPEN_TERMINAL_API_KEY?.trim();
  if (!base || !key) throw new Error("Open Terminal is not configured (OPEN_TERMINAL_URL, OPEN_TERMINAL_API_KEY).");
  const headers: Record<string, string> = { Authorization: `Bearer ${key}` };
  if (userId) headers["X-User-Id"] = userId;
  const res = await fetch(`${base}/files/view?path=${encodeURIComponent(path)}`, {
    headers,
    cache: "no-store",
    signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Open Terminal file download failed: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const contentType = res.headers.get("content-type") ?? "application/octet-stream";
  const name = path.split("/").filter(Boolean).pop() ?? "file";
  return { bytes, contentType, filename: name };
}

/**
 * Uploads a file to Open WebUI and returns its file id and filename. The file is stored
 * under the user's account (the API key identifies the user).
 */
export async function uploadOwuiFile(
  sub: string,
  filename: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<{ id: string; filename: string }> {
  const key = await apiKey(sub);
  const buffer = new ArrayBuffer(bytes.length);
  new Uint8Array(buffer).set(bytes);
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: contentType }), filename);
  const res = await fetch(`${baseUrl()}/api/v1/files/?process=false`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: form,
    cache: "no-store",
    signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Open WebUI file upload failed: HTTP ${res.status}`);
  }
  const body = (await res.json()) as { id?: string; filename?: string };
  if (!body.id) throw new Error("Open WebUI file upload did not return a file id");
  return { id: body.id, filename: body.filename ?? filename };
}

/** Encodes bytes as a base64 data URL, e.g. data:image/png;base64,.... */
export function toDataUrl(bytes: Uint8Array, contentType: string): string {
  const base64 = Buffer.from(bytes).toString("base64");
  return `data:${contentType};base64,${base64}`;
}

/**
 * Resolves the image MIME type for a downloaded file, preferring the response content type
 * when it is an image, then the file extension. Returns undefined when the file is not a
 * recognized image.
 */
export function imageMime(filename: string, contentType: string): string | undefined {
  const ct = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (ct.startsWith("image/")) return ct;
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  const byExt: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    svg: "image/svg+xml",
    bmp: "image/bmp",
    avif: "image/avif",
  };
  return byExt[ext];
}
