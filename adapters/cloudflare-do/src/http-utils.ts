/**
 * Web-standard HTTP safety helpers shared across the Cloudflare DO adapter.
 *
 * Zero Node-only imports (`node:*`, `process`, `Buffer`) — safe in both
 * Cloudflare Workers/DO isolates and Node.js offline test runs.
 */

export const DEFAULT_MAX_INCOMING_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES = 8 * 1024 * 1024; // 8 MiB
export const DEFAULT_ERROR_SNIPPET_BYTES = 8 * 1024; // 8 KiB

export class PayloadTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number, message?: string) {
    super(message ?? `body exceeds maximum size of ${maxBytes} bytes`);
    this.name = "PayloadTooLargeError";
    this.maxBytes = maxBytes;
  }
}

export function parseContentLengthHeader(headers: Headers): number | null {
  const raw = headers.get("content-length");
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export async function cancelStreamQuietly(
  stream: ReadableStream<Uint8Array> | null,
): Promise<void> {
  if (!stream || stream.locked) return;
  try {
    await stream.cancel();
  } catch {
    // Ignore stream cancellation errors during error cleanup.
  }
}

async function cancelReaderQuietly(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // Ignore reader cancellation errors during error cleanup.
  }
}

/**
 * Read a `Request` or `Response` body into a `Uint8Array` while enforcing a
 * strict byte limit against both the `Content-Length` header and the actual
 * streamed byte count.
 */
export async function readBoundedBytes(
  source: Request | Response,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const declared = parseContentLengthHeader(source.headers);
  if (declared !== null && declared > maxBytes) {
    await cancelStreamQuietly(source.body);
    throw new PayloadTooLargeError(maxBytes);
  }

  if (source.body === null) {
    return new Uint8Array(new ArrayBuffer(0));
  }

  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await cancelReaderQuietly(reader);
        throw new PayloadTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released after cancel/error.
    }
  }

  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function readBoundedText(
  source: Request | Response,
  maxBytes: number,
): Promise<string> {
  const bytes = await readBoundedBytes(source, maxBytes);
  return new TextDecoder().decode(bytes);
}

/**
 * Read at most `maxBytes` of an error response body and cancel the remaining
 * stream so large upstream error pages cannot exhaust isolate memory.
 */
export async function readTruncatedText(
  source: Response,
  maxBytes = DEFAULT_ERROR_SNIPPET_BYTES,
): Promise<string> {
  if (source.body === null || maxBytes <= 0) {
    return "";
  }

  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await cancelReaderQuietly(reader);
        break;
      }

      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released after cancel/error.
    }
  }

  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(out);
}

export function isRedirectResponse(res: Response): boolean {
  return (res.status >= 300 && res.status < 400) || res.type === "opaqueredirect";
}

export interface ValidateBaseUrlOptions {
  /** Allow `http://` strictly for local/offline tests. Defaults to `false`. */
  readonly allowInsecureHttpForTests?: boolean;
  /** Descriptive label used in validation errors. */
  readonly label?: string;
}

/**
 * Validate an upstream base URL and normalize trailing slashes.
 *
 * Enforces `https://` by default, forbids embedded URL credentials, and rejects
 * query/fragment suffixes on base URLs.
 */
export function validateUpstreamBaseUrl(
  rawUrl: string,
  options: ValidateBaseUrlOptions = {},
): string {
  const label = options.label ?? "upstream base URL";
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error(`${label} must be non-empty`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }

  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain embedded credentials`);
  }

  if (parsed.search || parsed.hash) {
    throw new Error(`${label} must not contain query parameters or fragments`);
  }

  const allowHttp = options.allowInsecureHttpForTests === true;
  if (parsed.protocol !== "https:" && !(allowHttp && parsed.protocol === "http:")) {
    throw new Error(`${label} must use https:// (got "${parsed.protocol}")`);
  }

  return trimmed.replace(/\/+$/, "");
}

/**
 * Sanitize a string for safe inclusion in an outbound HTTP header value:
 * printable ASCII (`0x20..0x7E`) only, normalized spaces, max length 64.
 * Returns `undefined` if nothing remains.
 */
export function sanitizeAsciiHeaderValue(
  raw: string,
  maxLength = 64,
): string | undefined {
  const asciiOnly = raw.replace(/[^\x20-\x7e]/g, "");
  const compact = asciiOnly.replace(/\s+/g, " ").trim();
  if (!compact) return undefined;
  const bounded = compact.slice(0, Math.max(1, maxLength)).trim();
  return bounded.length > 0 ? bounded : undefined;
}
