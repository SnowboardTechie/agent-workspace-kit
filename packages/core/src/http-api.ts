import { normalizeVaultPath } from "./runtime.ts";
import type { GateMode, VerdictValue } from "./types.ts";
import type { IncomingWorkItem, WorkspaceEngine } from "./workflow.ts";

export interface RouterAuthContext {
  readonly operator: string;
}

export interface WorkspaceRouterOptions {
  /**
   * Optional request authenticator. Return `{ operator }` if authorized or
   * `null` to return HTTP 401. Defaults to `"operator"` for loopback/local
   * Unix-socket hosts.
   */
  readonly authenticate?: (request: Request) => Promise<RouterAuthContext | null> | RouterAuthContext | null;
  /**
   * Maximum JSON request body size in bytes (default 2 MiB). Requests
   * exceeding this limit receive HTTP 413 (`payload-too-large`).
   */
  readonly maxBodyBytes?: number;
  /**
   * Allow unauthenticated `GET /metrics` requests even when `authenticate` is
   * provided. Defaults to `false` when `authenticate` is provided, and `true`
   * when `authenticate` is omitted (local loopback / Unix-socket hosts).
   */
  readonly allowPublicMetrics?: boolean;
}

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_POLL_ITEMS = 200;
const MAX_ITEM_ID_LENGTH = 256;
const MAX_ITEM_KIND_LENGTH = 64;
const MAX_ITEM_TITLE_LENGTH = 512;
const MAX_ITEM_SUBTITLE_LENGTH = 1024;
const MAX_ITEM_SOURCE_URL_LENGTH = 2048;
const MAX_ITEM_PROMPT_BYTES = 256 * 1024;
const MAX_AGENT_DIR_LENGTH = 512;
const MAX_ACTION_SCOPE_LENGTH = 256;
const MAX_ACTION_NAME_LENGTH = 128;
const MAX_ACTION_SUMMARY_LENGTH = 512;

const UTF8_ENCODER = new TextEncoder();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse({ error: { code, message } }, status);
}

const VALID_VERDICTS: ReadonlySet<string> = new Set<VerdictValue>(["approve", "reject", "clear"]);
const VALID_GATE_MODES: ReadonlySet<string> = new Set<GateMode>(["shadow", "live", "paused"]);

function safeDecodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Runtime-agnostic Web-Standard `Request -> Response` HTTP/SSE router.
 *
 * Mountable directly inside:
 * - Node's `http.createServer` (MacBook Pro / local adapter), and
 * - Cloudflare Workers / Durable Object `fetch(request)` (cloud adapter).
 *
 * The stateless Rust Rex TUI consumes this exact API regardless of host.
 */
export function createWorkspaceHandler(
  engine: WorkspaceEngine,
  options: WorkspaceRouterOptions = {},
): (request: Request) => Promise<Response> {
  const maxBodyBytes =
    typeof options.maxBodyBytes === "number" &&
    Number.isFinite(options.maxBodyBytes) &&
    options.maxBodyBytes > 0
      ? Math.floor(options.maxBodyBytes)
      : DEFAULT_MAX_BODY_BYTES;
  const allowPublicMetrics = options.allowPublicMetrics ?? !options.authenticate;

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    // `/metrics` requires auth when `options.authenticate` is configured unless
    // `allowPublicMetrics: true` is explicitly opted in.
    if (method === "GET" && path === "/metrics") {
      if (!allowPublicMetrics) {
        const metricsAuth = options.authenticate
          ? await options.authenticate(request)
          : { operator: "operator" };
        if (!metricsAuth) {
          return errorResponse(401, "unauthorized", "authentication required");
        }
      }
      const s = await engine.status();
      const lines = [
        "# HELP agent_workspace_up Workspace service is serving.",
        "# TYPE agent_workspace_up gauge",
        "agent_workspace_up 1",
        "# HELP agent_workspace_paused 1 when workspace admission is paused.",
        "# TYPE agent_workspace_paused gauge",
        `agent_workspace_paused ${s.paused ? 1 : 0}`,
        "# HELP agent_workspace_items_total Items by state.",
        "# TYPE agent_workspace_items_total gauge",
        `agent_workspace_items_total{state="needs_review"} ${s.counts.needsReview}`,
        `agent_workspace_items_total{state="running"} ${s.counts.running}`,
        `agent_workspace_items_total{state="queued"} ${s.counts.queued}`,
        `agent_workspace_items_total{state="failed"} ${s.counts.failed}`,
        "# HELP agent_workspace_tokens_total Cumulative tokens recorded by the workspace.",
        "# TYPE agent_workspace_tokens_total counter",
        `agent_workspace_tokens_total{direction="input"} ${s.usage.inputTokens}`,
        `agent_workspace_tokens_total{direction="output"} ${s.usage.outputTokens}`,
        "",
      ];
      return new Response(lines.join("\n"), {
        status: 200,
        headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" },
      });
    }

    const auth = options.authenticate ? await options.authenticate(request) : { operator: "operator" };
    if (!auth) {
      return errorResponse(401, "unauthorized", "authentication required");
    }

    if (method === "GET" && path === "/api/status") {
      return jsonResponse(await engine.status());
    }

    if (method === "GET" && path === "/api/items") {
      return jsonResponse({ items: await engine.listItems() });
    }

    if (method === "GET" && path === "/api/gates") {
      return jsonResponse({ gates: await engine.gates.listGates() });
    }

    if (method === "GET" && path === "/api/feed") {
      const rawLimit = Number(url.searchParams.get("limit") ?? "50");
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50;
      return jsonResponse({ events: await engine.listFeed(limit) });
    }

    if (method === "GET" && path === "/api/events") {
      const encoder = new TextEncoder();
      let unsubscribe: (() => void) | undefined;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const snapshot = await engine.status();
          controller.enqueue(
            encoder.encode(`event: status.updated\ndata: ${JSON.stringify(snapshot)}\n\n`),
          );
          unsubscribe = engine.events.subscribe((ev) => {
            try {
              controller.enqueue(
                encoder.encode(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`),
              );
            } catch {
              unsubscribe?.();
            }
          });
        },
        cancel() {
          unsubscribe?.();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        },
      });
    }

    if (method === "POST" && path === "/api/pause") {
      const bodyResult = await readJsonObject(request, maxBodyBytes);
      if (!bodyResult.ok) return errorResponse(bodyResult.status, bodyResult.code, bodyResult.message);
      const body = bodyResult.value;
      const paused = typeof body.paused === "boolean" ? body.paused : true;
      const reason = typeof body.reason === "string" ? body.reason : undefined;
      return jsonResponse(await engine.setPaused(paused, reason));
    }

    if (method === "POST" && path === "/api/poll") {
      const bodyResult = await readJsonObject(request, maxBodyBytes);
      if (!bodyResult.ok) return errorResponse(bodyResult.status, bodyResult.code, bodyResult.message);
      const body = bodyResult.value;
      if (body.process !== undefined && typeof body.process !== "boolean") {
        return errorResponse(400, "invalid-body", '"process" must be a boolean when provided');
      }
      const validated = validatePollItems(body.items);
      if (!validated.ok) {
        return errorResponse(400, validated.code, validated.message);
      }
      const admitted = await engine.admitPolledBatch(validated.items);
      const processed = body.process === false ? [] : await engine.processQueued();
      return jsonResponse({ ...admitted, processed });
    }

    const itemVerdictMatch = path.match(/^\/api\/items\/([^/]+)\/verdict$/);
    if (method === "POST" && itemVerdictMatch) {
      const id = safeDecodeSegment(itemVerdictMatch[1]!);
      if (id === null) return errorResponse(400, "invalid-path", "malformed URL path encoding");
      const bodyResult = await readJsonObject(request, maxBodyBytes);
      if (!bodyResult.ok) return errorResponse(bodyResult.status, bodyResult.code, bodyResult.message);
      const body = bodyResult.value;
      if (typeof body.value !== "string" || !VALID_VERDICTS.has(body.value)) {
        return errorResponse(400, "invalid-verdict", 'value must be "approve", "reject", or "clear"');
      }
      const note = typeof body.note === "string" ? body.note : undefined;
      const updated = await engine.submitVerdict(id, body.value as VerdictValue, auth.operator, note);
      if (!updated) return errorResponse(404, "not-found", `unknown item: ${id}`);
      return jsonResponse({ item: updated });
    }

    const itemMatch = path.match(/^\/api\/items\/([^/]+)$/);
    if (method === "GET" && itemMatch) {
      const id = safeDecodeSegment(itemMatch[1]!);
      if (id === null) return errorResponse(400, "invalid-path", "malformed URL path encoding");
      const item = await engine.getItem(id);
      if (!item) return errorResponse(404, "not-found", `unknown item: ${id}`);
      return jsonResponse({ item });
    }

    const gateMatch = path.match(/^\/api\/gates\/([^/]+)\/([^/]+)$/);
    if (method === "POST" && gateMatch) {
      const scope = safeDecodeSegment(gateMatch[1]!);
      const action = safeDecodeSegment(gateMatch[2]!);
      if (scope === null || action === null) {
        return errorResponse(400, "invalid-path", "malformed URL path encoding");
      }
      const bodyResult = await readJsonObject(request, maxBodyBytes);
      if (!bodyResult.ok) return errorResponse(bodyResult.status, bodyResult.code, bodyResult.message);
      const body = bodyResult.value;
      if (typeof body.mode !== "string" || !VALID_GATE_MODES.has(body.mode)) {
        return errorResponse(400, "invalid-mode", 'mode must be "shadow", "live", or "paused"');
      }
      const reason = typeof body.reason === "string" ? body.reason : undefined;
      const gate = await engine.setGateMode(scope, action, body.mode as GateMode, auth.operator, reason);
      return jsonResponse({ gate });
    }

    return errorResponse(404, "not-found", `no route for ${method} ${path}`);
  };
}

type ReadJsonResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

async function readJsonObject(request: Request, maxBodyBytes: number): Promise<ReadJsonResult> {
  const contentLengthRaw = request.headers.get("content-length");
  if (contentLengthRaw !== null) {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      await request.body?.cancel().catch(() => {});
      return {
        ok: false,
        status: 413,
        code: "payload-too-large",
        message: `request body exceeds maximum size of ${maxBodyBytes} bytes`,
      };
    }
  }

  let text: string;
  try {
    if (request.body) {
      const reader = request.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxBodyBytes) {
            await reader.cancel().catch(() => {});
            return {
              ok: false,
              status: 413,
              code: "payload-too-large",
              message: `request body exceeds maximum size of ${maxBodyBytes} bytes`,
            };
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      text = new TextDecoder().decode(merged);
    } else {
      const buf = await request.arrayBuffer();
      if (buf.byteLength > maxBodyBytes) {
        return {
          ok: false,
          status: 413,
          code: "payload-too-large",
          message: `request body exceeds maximum size of ${maxBodyBytes} bytes`,
        };
      }
      text = new TextDecoder().decode(buf);
    }
  } catch {
    return {
      ok: false,
      status: 400,
      code: "invalid-json",
      message: "failed to read request body",
    };
  }

  try {
    const parsed: unknown = JSON.parse(text);
    if (isPlainObject(parsed)) {
      return { ok: true, value: parsed };
    }
    return { ok: false, status: 400, code: "invalid-json", message: "expected JSON object" };
  } catch {
    return { ok: false, status: 400, code: "invalid-json", message: "expected JSON object" };
  }
}

type ValidatePollItemsResult =
  | { readonly ok: true; readonly items: readonly IncomingWorkItem[] }
  | { readonly ok: false; readonly code: string; readonly message: string };

function validatePollItems(rawItems: unknown): ValidatePollItemsResult {
  if (!Array.isArray(rawItems)) {
    return { ok: false, code: "invalid-body", message: 'expected JSON object with "items" array' };
  }
  if (rawItems.length > MAX_POLL_ITEMS) {
    return {
      ok: false,
      code: "invalid-body",
      message: `"items" array exceeds maximum length of ${MAX_POLL_ITEMS}`,
    };
  }

  const out: IncomingWorkItem[] = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const raw = rawItems[i];
    if (!isPlainObject(raw)) {
      return { ok: false, code: "invalid-item", message: `items[${i}] must be a plain object` };
    }

    if (
      typeof raw.id !== "string" ||
      raw.id.trim().length === 0 ||
      raw.id.length > MAX_ITEM_ID_LENGTH ||
      raw.id.includes("\0")
    ) {
      return {
        ok: false,
        code: "invalid-item",
        message: `items[${i}].id must be a non-empty string (<= ${MAX_ITEM_ID_LENGTH} chars)`,
      };
    }

    if (
      typeof raw.kind !== "string" ||
      raw.kind.trim().length === 0 ||
      raw.kind.length > MAX_ITEM_KIND_LENGTH ||
      raw.kind.includes("\0")
    ) {
      return {
        ok: false,
        code: "invalid-item",
        message: `items[${i}].kind must be a non-empty string (<= ${MAX_ITEM_KIND_LENGTH} chars)`,
      };
    }

    if (
      typeof raw.title !== "string" ||
      raw.title.trim().length === 0 ||
      raw.title.length > MAX_ITEM_TITLE_LENGTH
    ) {
      return {
        ok: false,
        code: "invalid-item",
        message: `items[${i}].title must be a non-empty string (<= ${MAX_ITEM_TITLE_LENGTH} chars)`,
      };
    }

    if (
      typeof raw.promptInput !== "string" ||
      UTF8_ENCODER.encode(raw.promptInput).byteLength > MAX_ITEM_PROMPT_BYTES
    ) {
      return {
        ok: false,
        code: "invalid-item",
        message: `items[${i}].promptInput must be a string (<= ${MAX_ITEM_PROMPT_BYTES} bytes)`,
      };
    }

    if (
      typeof raw.agentDir !== "string" ||
      raw.agentDir.trim().length === 0 ||
      raw.agentDir.length > MAX_AGENT_DIR_LENGTH ||
      raw.agentDir.includes("\0")
    ) {
      return {
        ok: false,
        code: "invalid-item",
        message: `items[${i}].agentDir must be a non-empty relative path`,
      };
    }

    let normalizedAgentDir: string;
    try {
      normalizedAgentDir = normalizeVaultPath(raw.agentDir);
    } catch {
      return {
        ok: false,
        code: "invalid-item",
        message: `items[${i}].agentDir must not escape vault root`,
      };
    }
    if (
      !normalizedAgentDir ||
      normalizedAgentDir.split("/").some((segment) => segment.toLowerCase() === ".git")
    ) {
      return {
        ok: false,
        code: "invalid-item",
        message: `items[${i}].agentDir is invalid or references .git`,
      };
    }

    let subtitle: string | undefined;
    if (raw.subtitle !== undefined) {
      if (typeof raw.subtitle !== "string" || raw.subtitle.length > MAX_ITEM_SUBTITLE_LENGTH) {
        return {
          ok: false,
          code: "invalid-item",
          message: `items[${i}].subtitle must be a string (<= ${MAX_ITEM_SUBTITLE_LENGTH} chars)`,
        };
      }
      subtitle = raw.subtitle;
    }

    let sourceUrl: string | undefined;
    if (raw.sourceUrl !== undefined) {
      if (
        typeof raw.sourceUrl !== "string" ||
        raw.sourceUrl.length === 0 ||
        raw.sourceUrl.length > MAX_ITEM_SOURCE_URL_LENGTH
      ) {
        return {
          ok: false,
          code: "invalid-item",
          message: `items[${i}].sourceUrl must be a valid http(s) URL`,
        };
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(raw.sourceUrl);
      } catch {
        return {
          ok: false,
          code: "invalid-item",
          message: `items[${i}].sourceUrl must be a valid http(s) URL`,
        };
      }
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        return {
          ok: false,
          code: "invalid-item",
          message: `items[${i}].sourceUrl must use http: or https: protocol`,
        };
      }
      sourceUrl = raw.sourceUrl;
    }

    let proposedAction: IncomingWorkItem["proposedAction"];
    if (raw.proposedAction !== undefined) {
      if (!isPlainObject(raw.proposedAction)) {
        return {
          ok: false,
          code: "invalid-item",
          message: `items[${i}].proposedAction must be a plain object`,
        };
      }
      const pa = raw.proposedAction;
      if (
        typeof pa.scope !== "string" ||
        pa.scope.trim().length === 0 ||
        pa.scope.length > MAX_ACTION_SCOPE_LENGTH
      ) {
        return {
          ok: false,
          code: "invalid-item",
          message: `items[${i}].proposedAction.scope must be a non-empty string`,
        };
      }
      if (
        typeof pa.action !== "string" ||
        pa.action.trim().length === 0 ||
        pa.action.length > MAX_ACTION_NAME_LENGTH
      ) {
        return {
          ok: false,
          code: "invalid-item",
          message: `items[${i}].proposedAction.action must be a non-empty string`,
        };
      }
      if (
        typeof pa.summary !== "string" ||
        pa.summary.trim().length === 0 ||
        pa.summary.length > MAX_ACTION_SUMMARY_LENGTH
      ) {
        return {
          ok: false,
          code: "invalid-item",
          message: `items[${i}].proposedAction.summary must be a non-empty string`,
        };
      }
      if (!isPlainObject(pa.payload)) {
        return {
          ok: false,
          code: "invalid-item",
          message: `items[${i}].proposedAction.payload must be a plain object`,
        };
      }
      proposedAction = {
        scope: pa.scope,
        action: pa.action,
        summary: pa.summary,
        payload: pa.payload,
      };
    }

    out.push({
      id: raw.id,
      kind: raw.kind,
      title: raw.title,
      subtitle,
      sourceUrl,
      promptInput: raw.promptInput,
      agentDir: normalizedAgentDir,
      proposedAction,
    });
  }

  return { ok: true, items: out };
}
