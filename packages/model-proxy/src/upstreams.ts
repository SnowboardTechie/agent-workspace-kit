import type { ModelCompletionResponse, TokenUsage } from "@agent-workspace-kit/core";
import { redactSecrets } from "./secrets.ts";
import { ModelProxyError, type ModelUpstreamTransport, type UpstreamCallContext } from "./types.ts";

const DEFAULT_BASE_URLS: Readonly<Record<string, string>> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com",
  gemini: "https://generativelanguage.googleapis.com",
  ollama: "http://127.0.0.1:11434",
};

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_UPSTREAM_ERROR_SNIPPET = 400;
const BEDROCK_REGION_RE = /^[a-z0-9-]+$/;

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function requireApiKey(ctx: UpstreamCallContext): string {
  if (!ctx.apiKey) {
    throw new ModelProxyError(
      502,
      "missing_provider_credential",
      `provider "${ctx.providerName}" has no credential configured in the model proxy`,
      ctx.providerName,
    );
  }
  return ctx.apiKey;
}

function normalizeHeaders(
  raw?: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) {
    const lower = k.trim().toLowerCase();
    if (lower) {
      out[lower] = v;
    }
  }
  return out;
}

async function readResponseTextBounded(
  res: Response,
  maxBytes: number,
  providerName: string,
): Promise<string> {
  const contentLengthRaw = res.headers.get("content-length");
  if (contentLengthRaw !== null) {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new ModelProxyError(
        502,
        "upstream_response_too_large",
        `upstream provider "${providerName}" response exceeds maximum size of ${maxBytes} bytes`,
        providerName,
      );
    }
  }

  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new ModelProxyError(
        502,
        "upstream_response_too_large",
        `upstream provider "${providerName}" response exceeds maximum size of ${maxBytes} bytes`,
        providerName,
      );
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ModelProxyError(
          502,
          "upstream_response_too_large",
          `upstream provider "${providerName}" response exceeds maximum size of ${maxBytes} bytes`,
          providerName,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Create the default HTTP upstream transport supporting Anthropic, OpenAI,
 * Google Gemini, AWS Bedrock / OpenAI-compatible gateways, and local Ollama.
 *
 * Security invariants:
 * - Always sets `redirect: "manual"` so credentials are never carried across HTTP redirects.
 * - Scrubs all known secrets from upstream error responses before returning them.
 * - Caps buffered upstream response size so a misbehaving upstream cannot OOM the proxy.
 */
export function createHttpUpstreamTransport(
  options: {
    readonly fetch?: typeof fetch;
    readonly getKnownSecrets?: () => Iterable<string>;
    readonly maxResponseBytes?: number;
  } = {},
): ModelUpstreamTransport {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const maxResponseBytes =
    typeof options.maxResponseBytes === "number" &&
    Number.isFinite(options.maxResponseBytes) &&
    options.maxResponseBytes > 0
      ? Math.floor(options.maxResponseBytes)
      : DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES;

  return async (ctx: UpstreamCallContext): Promise<ModelCompletionResponse> => {
    const { providerName, providerConfig, apiKey, request } = ctx;
    const kind = providerConfig.kind;
    const timeoutMs = providerConfig.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const abortFromCaller = () => controller.abort();
    ctx.signal?.addEventListener("abort", abortFromCaller, { once: true });

    const knownSecrets = new Set<string>(options.getKnownSecrets ? options.getKnownSecrets() : []);
    if (apiKey) knownSecrets.add(apiKey);
    if (providerConfig.headers) {
      for (const value of Object.values(providerConfig.headers)) {
        if (typeof value === "string" && value.trim().length > 0) {
          const trimmed = value.trim();
          knownSecrets.add(trimmed);
          const bearerMatch = trimmed.match(/^Bearer\s+(\S+)$/i);
          if (bearerMatch?.[1]) {
            knownSecrets.add(bearerMatch[1]);
          }
        }
      }
    }

    try {
      const built = buildUpstreamHttpRequest(ctx);
      let res: Response;
      try {
        res = await fetchImpl(built.url, {
          method: "POST",
          headers: built.headers,
          body: JSON.stringify(built.body),
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        throw new ModelProxyError(
          502,
          "upstream_network_error",
          `upstream request to provider "${providerName}" failed: ${redactSecrets(rawMsg, knownSecrets)}`,
          providerName,
        );
      }

      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        throw new ModelProxyError(
          502,
          "upstream_redirect_refused",
          `upstream provider "${providerName}" returned redirect HTTP ${res.status} (refused to prevent credential forwarding)`,
          providerName,
        );
      }

      const rawText = await readResponseTextBounded(res, maxResponseBytes, providerName);
      if (!res.ok) {
        const snippet = redactSecrets(rawText.slice(0, MAX_UPSTREAM_ERROR_SNIPPET), knownSecrets);
        throw new ModelProxyError(
          502,
          "upstream_http_error",
          `upstream provider "${providerName}" returned HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`,
          providerName,
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new ModelProxyError(
          502,
          "upstream_invalid_json",
          `upstream provider "${providerName}" returned invalid JSON`,
          providerName,
        );
      }

      return parseUpstreamResponse(kind, providerName, request.model.modelId, parsed);
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", abortFromCaller);
    }
  };
}

interface BuiltHttpRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

function buildUpstreamHttpRequest(ctx: UpstreamCallContext): BuiltHttpRequest {
  const { providerName, providerConfig, request } = ctx;
  const kind = providerConfig.kind;
  const maxTokens = request.maxTokens ?? 2048;
  const extraHeaders = normalizeHeaders(providerConfig.headers);

  if (kind === "anthropic") {
    const key = requireApiKey(ctx);
    const base = trimTrailingSlash(providerConfig.baseUrl ?? DEFAULT_BASE_URLS.anthropic!);
    const authHeaderName = (providerConfig.authHeader ?? "x-api-key").trim().toLowerCase();
    return {
      url: `${base}/v1/messages`,
      headers: {
        "anthropic-version": "2023-06-01",
        ...extraHeaders,
        "content-type": "application/json",
        [authHeaderName]: `${providerConfig.authPrefix ?? ""}${key}`,
      },
      body: {
        model: request.model.modelId,
        max_tokens: maxTokens,
        system: request.system,
        messages: [{ role: "user", content: request.prompt }],
      },
    };
  }

  if (kind === "openai" || kind === "openai-compatible" || kind === "bedrock") {
    if (kind === "bedrock" && providerConfig.region !== undefined) {
      if (!BEDROCK_REGION_RE.test(providerConfig.region)) {
        throw new ModelProxyError(
          502,
          "invalid_provider_config",
          `provider "${providerName}" has invalid bedrock region`,
          providerName,
        );
      }
    }
    const base = trimTrailingSlash(
      providerConfig.baseUrl ??
        (kind === "openai"
          ? DEFAULT_BASE_URLS.openai!
          : kind === "bedrock" && providerConfig.region
            ? `https://bedrock-runtime.${providerConfig.region}.amazonaws.com/openai`
            : ""),
    );
    if (!base) {
      throw new ModelProxyError(
        502,
        "missing_provider_base_url",
        `provider "${providerName}" (${kind}) requires "baseUrl" (or "region" for bedrock)`,
        providerName,
      );
    }
    const headers: Record<string, string> = {
      ...extraHeaders,
      "content-type": "application/json",
    };
    const key = kind === "openai" ? requireApiKey(ctx) : ctx.apiKey;
    if (key) {
      const headerName = (providerConfig.authHeader ?? "authorization").trim().toLowerCase();
      const prefix =
        providerConfig.authPrefix ?? (headerName === "authorization" ? "Bearer " : "");
      headers[headerName] = `${prefix}${key}`;
    }
    return {
      url: `${base}/v1/chat/completions`,
      headers,
      body: {
        model: request.model.modelId,
        max_tokens: maxTokens,
        messages: [
          { role: "system", content: request.system },
          { role: "user", content: request.prompt },
        ],
      },
    };
  }

  if (kind === "gemini") {
    const key = requireApiKey(ctx);
    const base = trimTrailingSlash(providerConfig.baseUrl ?? DEFAULT_BASE_URLS.gemini!);
    const encodedModel = encodeURIComponent(request.model.modelId);
    const authHeaderName = (providerConfig.authHeader ?? "x-goog-api-key").trim().toLowerCase();
    return {
      url: `${base}/v1beta/models/${encodedModel}:generateContent`,
      headers: {
        ...extraHeaders,
        "content-type": "application/json",
        [authHeaderName]: `${providerConfig.authPrefix ?? ""}${key}`,
      },
      body: {
        systemInstruction: {
          parts: [{ text: request.system }],
        },
        contents: [
          {
            role: "user",
            parts: [{ text: request.prompt }],
          },
        ],
        generationConfig: {
          maxOutputTokens: maxTokens,
        },
      },
    };
  }

  // kind === "ollama"
  const base = trimTrailingSlash(providerConfig.baseUrl ?? DEFAULT_BASE_URLS.ollama!);
  const headers: Record<string, string> = {
    ...extraHeaders,
    "content-type": "application/json",
  };
  if (ctx.apiKey) {
    const headerName = (providerConfig.authHeader ?? "authorization").trim().toLowerCase();
    const prefix =
      providerConfig.authPrefix ?? (headerName === "authorization" ? "Bearer " : "");
    headers[headerName] = `${prefix}${ctx.apiKey}`;
  }
  return {
    url: `${base}/api/chat`,
    headers,
    body: {
      model: request.model.modelId,
      stream: false,
      messages: [
        { role: "system", content: request.system },
        { role: "user", content: request.prompt },
      ],
    },
  };
}

function parseUpstreamResponse(
  kind: string,
  providerName: string,
  modelId: string,
  raw: unknown,
): ModelCompletionResponse {
  const data = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;

  if (kind === "anthropic") {
    const content = Array.isArray(data.content) ? data.content : [];
    const text = content
      .filter(
        (b): b is { type?: string; text?: string } =>
          Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text"),
      )
      .map((b) => (typeof b.text === "string" ? b.text : ""))
      .join("\n")
      .trim();
    const rawUsage = (data.usage && typeof data.usage === "object"
      ? data.usage
      : {}) as Record<string, unknown>;
    const usage: TokenUsage = {
      inputTokens: asNumber(rawUsage.input_tokens),
      outputTokens: asNumber(rawUsage.output_tokens),
    };
    return {
      text,
      model: {
        provider: providerName,
        modelId: typeof data.model === "string" ? data.model : modelId,
      },
      usage,
    };
  }

  if (kind === "openai" || kind === "openai-compatible" || kind === "bedrock") {
    const choices = Array.isArray(data.choices) ? data.choices : [];
    const first = choices[0] as { message?: { content?: unknown } } | undefined;
    const text = typeof first?.message?.content === "string" ? first.message.content : "";
    const rawUsage = (data.usage && typeof data.usage === "object"
      ? data.usage
      : {}) as Record<string, unknown>;
    const usage: TokenUsage = {
      inputTokens: asNumber(rawUsage.prompt_tokens ?? rawUsage.input_tokens),
      outputTokens: asNumber(rawUsage.completion_tokens ?? rawUsage.output_tokens),
    };
    return {
      text,
      model: {
        provider: providerName,
        modelId: typeof data.model === "string" ? data.model : modelId,
      },
      usage,
    };
  }

  if (kind === "gemini") {
    const candidates = Array.isArray(data.candidates) ? data.candidates : [];
    const first = candidates[0] as { content?: { parts?: unknown[] } } | undefined;
    const parts = Array.isArray(first?.content?.parts) ? first.content.parts : [];
    const text = parts
      .map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string"
        ? (p as { text: string }).text
        : ""))
      .join("")
      .trim();
    const rawUsage = (data.usageMetadata && typeof data.usageMetadata === "object"
      ? data.usageMetadata
      : {}) as Record<string, unknown>;
    const usage: TokenUsage = {
      inputTokens: asNumber(rawUsage.promptTokenCount),
      outputTokens: asNumber(rawUsage.candidatesTokenCount),
    };
    return {
      text,
      model: {
        provider: providerName,
        modelId,
      },
      usage,
    };
  }

  // ollama
  const msg = (data.message && typeof data.message === "object"
    ? data.message
    : {}) as Record<string, unknown>;
  const text =
    typeof msg.content === "string"
      ? msg.content
      : typeof data.response === "string"
        ? data.response
        : "";
  const usage: TokenUsage = {
    inputTokens: asNumber(data.prompt_eval_count),
    outputTokens: asNumber(data.eval_count),
  };
  return {
    text,
    model: {
      provider: providerName,
      modelId: typeof data.model === "string" ? data.model : modelId,
    },
    usage,
  };
}
