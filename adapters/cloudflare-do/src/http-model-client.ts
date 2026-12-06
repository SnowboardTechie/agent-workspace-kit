import {
  assertProviderAllowed,
  type ModelClient,
  type ModelCompletionRequest,
  type ModelCompletionResponse,
  type ProviderPolicy,
  type TokenUsage,
} from "@agent-workspace-kit/core";
import type { FetchLike } from "./do-store.ts";
import {
  cancelStreamQuietly,
  DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES,
  isRedirectResponse,
  PayloadTooLargeError,
  readBoundedText,
  readTruncatedText,
  sanitizeAsciiHeaderValue,
  validateUpstreamBaseUrl,
} from "./http-utils.ts";
import { summarizeSafeError } from "./redact.ts";

export class ModelBoundaryError extends Error {
  readonly provider: string;
  readonly status?: number;

  constructor(provider: string, message: string, status?: number) {
    super(message);
    this.name = "ModelBoundaryError";
    this.provider = provider;
    this.status = status;
  }
}

export interface ModelProviderSecrets {
  readonly anthropicApiKey?: string;
  readonly openaiApiKey?: string;
  readonly geminiApiKey?: string;
  readonly customApiKey?: string;
  /** Optional provider-name -> API key map for additional OpenAI-compatible providers. */
  readonly providerApiKeys?: Readonly<Record<string, string | undefined>>;
}

export interface ModelProviderEndpoints {
  readonly anthropicBaseUrl?: string;
  readonly openaiBaseUrl?: string;
  readonly geminiBaseUrl?: string;
  /** OpenAI-compatible or custom model-proxy base URL (used for provider `"custom"` or fallback). */
  readonly customBaseUrl?: string;
  /** Optional provider-name -> OpenAI-compatible base URL map. */
  readonly providerBaseUrls?: Readonly<Record<string, string | undefined>>;
}

export interface CloudflareBoundaryModelClientConfig {
  readonly providerPolicy: ProviderPolicy;
  readonly secrets: ModelProviderSecrets;
  readonly endpoints?: ModelProviderEndpoints;
  readonly defaultMaxTokens?: number;
  readonly anthropicVersion?: string;
  /** Outbound request timeout in ms (default `60_000`, i.e. 60 seconds). */
  readonly requestTimeoutMs?: number;
  /** Maximum upstream response body size in bytes (default 8 MiB). */
  readonly maxResponseBytes?: number;
  /**
   * Opt-in escape hatch allowing `http://` upstream endpoints strictly for
   * local/offline tests. Never enabled by default and never wired from env.
   */
  readonly allowInsecureHttpForTests?: boolean;
  /**
   * Opt-in to send sanitized printable-ASCII `x-workspace-agent`/`x-workspace-task`
   * headers to custom gateways (never sent to `"openai"` and omitted by default
   * so internal names are not leaked to third-party endpoints).
   */
  readonly sendWorkspaceMetadataHeaders?: boolean;
  /** Injectable Web-standard `fetch` for deterministic offline tests. */
  readonly fetch?: FetchLike;
}

const DEFAULT_ANTHROPIC_BASE = "https://api.anthropic.com";
const DEFAULT_OPENAI_BASE = "https://api.openai.com";
const DEFAULT_GEMINI_BASE = "https://generativelanguage.googleapis.com";
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 2048;
const DEFAULT_MODEL_TIMEOUT_MS = 60_000;

/**
 * Worker/DO trusted-boundary `ModelClient` implementation.
 *
 * Security invariants:
 * 1. Enforces `assertProviderAllowed(req.model, policy)` BEFORE any secret
 *    lookup or outbound HTTP call.
 * 2. Keeps all provider API keys inside private fields populated from Worker
 *    `env` secrets; keys are never serialized, passed to tool results, placed
 *    in URL query parameters, or echoed in thrown error messages.
 * 3. Enforces `https://` upstream endpoints (unless explicitly opted into for
 *    tests), `redirect: "manual"` with explicit 3xx rejection so credentials
 *    are never forwarded across redirects, `AbortController` request timeouts,
 *    and bounded upstream response reads.
 * 4. Supports Anthropic Messages API, OpenAI Chat Completions API, Google
 *    Gemini API, and custom OpenAI-compatible/proxy endpoints over Web `fetch`.
 */
export class CloudflareBoundaryModelClient implements ModelClient {
  readonly #policy: ProviderPolicy;
  readonly #secrets: ModelProviderSecrets;
  readonly #endpoints: ModelProviderEndpoints;
  readonly #defaultMaxTokens: number;
  readonly #anthropicVersion: string;
  readonly #requestTimeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #allowInsecureHttpForTests: boolean;
  readonly #sendWorkspaceMetadataHeaders: boolean;
  readonly #fetch: FetchLike;

  constructor(config: CloudflareBoundaryModelClientConfig) {
    this.#policy = config.providerPolicy;
    this.#secrets = {
      anthropicApiKey: normalizeSecret(config.secrets.anthropicApiKey),
      openaiApiKey: normalizeSecret(config.secrets.openaiApiKey),
      geminiApiKey: normalizeSecret(config.secrets.geminiApiKey),
      customApiKey: normalizeSecret(config.secrets.customApiKey),
      providerApiKeys: config.secrets.providerApiKeys
        ? Object.fromEntries(
            Object.entries(config.secrets.providerApiKeys).map(([k, v]) => [k, normalizeSecret(v)]),
          )
        : undefined,
    };
    this.#allowInsecureHttpForTests = config.allowInsecureHttpForTests === true;
    this.#sendWorkspaceMetadataHeaders = config.sendWorkspaceMetadataHeaders === true;
    this.#endpoints = this.#validateConfiguredEndpoints(config.endpoints ?? {});
    this.#defaultMaxTokens = Math.max(1, Math.floor(config.defaultMaxTokens ?? DEFAULT_MAX_TOKENS));
    this.#anthropicVersion = config.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    this.#requestTimeoutMs = Math.max(
      1,
      Math.floor(config.requestTimeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS),
    );
    this.#maxResponseBytes = Math.max(
      1,
      Math.floor(config.maxResponseBytes ?? DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES),
    );
    this.#fetch = config.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async complete(req: ModelCompletionRequest): Promise<ModelCompletionResponse> {
    // Always enforce workspace provider allowlist/denylist before touching secrets or network.
    assertProviderAllowed(req.model, this.#policy);

    const provider = req.model.provider.trim();
    const modelId = req.model.modelId.trim();
    if (!modelId) {
      throw new ModelBoundaryError(provider, "model.modelId must be non-empty");
    }

    const maxTokens = req.maxTokens ?? this.#defaultMaxTokens;

    if (provider === "anthropic") {
      return this.#completeAnthropic(req, modelId, maxTokens);
    }
    if (provider === "openai") {
      const apiKey = this.#secretFor(provider, this.#secrets.openaiApiKey);
      if (!apiKey) {
        throw new ModelBoundaryError(provider, 'missing API key secret for provider "openai"');
      }
      const baseUrl = trimTrailingSlashes(this.#endpoints.openaiBaseUrl ?? DEFAULT_OPENAI_BASE);
      return this.#completeOpenAiCompatible(req, provider, modelId, maxTokens, baseUrl, apiKey);
    }
    if (provider === "google" || provider === "gemini") {
      return this.#completeGemini(req, provider, modelId, maxTokens);
    }

    const customUrl =
      this.#endpoints.providerBaseUrls?.[provider] ??
      (provider === "custom" ? this.#endpoints.customBaseUrl : undefined);
    if (!customUrl) {
      throw new ModelBoundaryError(
        provider,
        `no endpoint configured for provider "${provider}"`,
      );
    }
    const apiKey = this.#secretFor(provider, this.#secrets.customApiKey);
    return this.#completeOpenAiCompatible(
      req,
      provider,
      modelId,
      maxTokens,
      trimTrailingSlashes(customUrl),
      apiKey,
    );
  }

  async #completeAnthropic(
    req: ModelCompletionRequest,
    modelId: string,
    maxTokens: number,
  ): Promise<ModelCompletionResponse> {
    const provider = "anthropic";
    const apiKey = this.#secretFor(provider, this.#secrets.anthropicApiKey);
    if (!apiKey) {
      throw new ModelBoundaryError(provider, 'missing API key secret for provider "anthropic"');
    }

    const baseUrl = trimTrailingSlashes(this.#endpoints.anthropicBaseUrl ?? DEFAULT_ANTHROPIC_BASE);
    const url = baseUrl.endsWith("/v1/messages") ? baseUrl : `${baseUrl}/v1/messages`;

    const data = (await this.#postJson(
      provider,
      url,
      {
        "x-api-key": apiKey,
        "anthropic-version": this.#anthropicVersion,
      },
      {
        model: modelId,
        max_tokens: maxTokens,
        system: req.system,
        messages: [{ role: "user", content: req.prompt }],
      },
    )) as {
      readonly model?: unknown;
      readonly content?: ReadonlyArray<{ readonly type?: unknown; readonly text?: unknown }>;
      readonly usage?: { readonly input_tokens?: unknown; readonly output_tokens?: unknown };
    };

    const text = Array.isArray(data.content)
      ? data.content
          .filter((b) => b && b.type === "text" && typeof b.text === "string")
          .map((b) => b.text as string)
          .join("\n")
      : "";

    const usage: TokenUsage = {
      inputTokens: readCount(data.usage?.input_tokens),
      outputTokens: readCount(data.usage?.output_tokens),
    };

    return {
      text,
      model: {
        provider,
        modelId: typeof data.model === "string" && data.model.trim() ? data.model : modelId,
      },
      usage,
    };
  }

  async #completeOpenAiCompatible(
    req: ModelCompletionRequest,
    provider: string,
    modelId: string,
    maxTokens: number,
    baseUrl: string,
    apiKey: string | undefined,
  ): Promise<ModelCompletionResponse> {
    const url = baseUrl.endsWith("/chat/completions")
      ? baseUrl
      : baseUrl.endsWith("/v1")
        ? `${baseUrl}/chat/completions`
        : `${baseUrl}/v1/chat/completions`;

    const headers: Record<string, string> = {};
    if (this.#sendWorkspaceMetadataHeaders && provider !== "openai") {
      const safeAgent = sanitizeAsciiHeaderValue(req.agentName, 64);
      const safeTask = sanitizeAsciiHeaderValue(req.taskKey, 64);
      if (safeAgent) headers["x-workspace-agent"] = safeAgent;
      if (safeTask) headers["x-workspace-task"] = safeTask;
    }
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`;
    }

    const data = (await this.#postJson(provider, url, headers, {
      model: modelId,
      max_tokens: maxTokens,
      messages: [
        { role: "system", content: req.system },
        { role: "user", content: req.prompt },
      ],
    })) as {
      readonly model?: unknown;
      readonly choices?: ReadonlyArray<{
        readonly message?: {
          readonly content?: unknown;
        };
      }>;
      readonly usage?: { readonly prompt_tokens?: unknown; readonly completion_tokens?: unknown };
    };

    const rawContent = data.choices?.[0]?.message?.content;
    let text = "";
    if (typeof rawContent === "string") {
      text = rawContent;
    } else if (Array.isArray(rawContent)) {
      text = rawContent
        .filter(
          (part): part is { readonly type?: unknown; readonly text: string } =>
            Boolean(part) && typeof (part as { text?: unknown }).text === "string",
        )
        .map((part) => part.text)
        .join("\n");
    }

    const usage: TokenUsage = {
      inputTokens: readCount(data.usage?.prompt_tokens),
      outputTokens: readCount(data.usage?.completion_tokens),
    };

    return {
      text,
      model: {
        provider,
        modelId: typeof data.model === "string" && data.model.trim() ? data.model : modelId,
      },
      usage,
    };
  }

  async #completeGemini(
    req: ModelCompletionRequest,
    provider: string,
    modelId: string,
    maxTokens: number,
  ): Promise<ModelCompletionResponse> {
    const apiKey = this.#secretFor(provider, this.#secrets.geminiApiKey);
    if (!apiKey) {
      throw new ModelBoundaryError(provider, `missing API key secret for provider "${provider}"`);
    }

    const baseUrl = trimTrailingSlashes(this.#endpoints.geminiBaseUrl ?? DEFAULT_GEMINI_BASE);
    // Pass API key exclusively via header — never in the request URL query string.
    const url = `${baseUrl}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;

    const data = (await this.#postJson(
      provider,
      url,
      { "x-goog-api-key": apiKey },
      {
        system_instruction: { parts: [{ text: req.system }] },
        contents: [{ role: "user", parts: [{ text: req.prompt }] }],
        generationConfig: { maxOutputTokens: maxTokens },
      },
    )) as {
      readonly candidates?: ReadonlyArray<{
        readonly content?: {
          readonly parts?: ReadonlyArray<{ readonly text?: unknown }>;
        };
      }>;
      readonly usageMetadata?: {
        readonly promptTokenCount?: unknown;
        readonly candidatesTokenCount?: unknown;
      };
    };

    const parts = data.candidates?.[0]?.content?.parts;
    const text = Array.isArray(parts)
      ? parts
          .filter((p): p is { readonly text: string } => Boolean(p) && typeof p.text === "string")
          .map((p) => p.text)
          .join("")
      : "";

    const usage: TokenUsage = {
      inputTokens: readCount(data.usageMetadata?.promptTokenCount),
      outputTokens: readCount(data.usageMetadata?.candidatesTokenCount),
    };

    return {
      text,
      model: { provider, modelId },
      usage,
    };
  }

  async #postJson(
    provider: string,
    url: string,
    extraHeaders: Record<string, string>,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    this.#validateUrlForProvider(provider, url);

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#requestTimeoutMs);

    try {
      let res: Response;
      try {
        res = await this.#fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...extraHeaders,
          },
          body: JSON.stringify(body),
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (err) {
        if (timedOut) {
          throw new ModelBoundaryError(
            provider,
            `model request to "${provider}" timed out after ${this.#requestTimeoutMs}ms`,
          );
        }
        const raw = err instanceof Error ? err.message : String(err);
        const safe = summarizeSafeError(raw, this.#allSecretValues());
        throw new ModelBoundaryError(provider, `model request to "${provider}" failed: ${safe}`);
      }

      if (isRedirectResponse(res)) {
        await cancelStreamQuietly(res.body);
        throw new ModelBoundaryError(
          provider,
          `provider "${provider}" returned redirect HTTP ${res.status} (refused to prevent credential forwarding)`,
          res.status,
        );
      }

      if (!res.ok) {
        let safeDetail = "";
        try {
          safeDetail = summarizeSafeError(await readTruncatedText(res), this.#allSecretValues());
        } catch {
          safeDetail = "";
        }
        const suffix = safeDetail ? `: ${safeDetail}` : "";
        throw new ModelBoundaryError(
          provider,
          `provider "${provider}" returned HTTP ${res.status}${suffix}`,
          res.status,
        );
      }

      let rawText: string;
      try {
        rawText = await readBoundedText(res, this.#maxResponseBytes);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          throw new ModelBoundaryError(
            provider,
            `provider "${provider}" response exceeded maximum size of ${this.#maxResponseBytes} bytes`,
            res.status,
          );
        }
        if (timedOut) {
          throw new ModelBoundaryError(
            provider,
            `model response from "${provider}" timed out after ${this.#requestTimeoutMs}ms`,
            res.status,
          );
        }
        const raw = err instanceof Error ? err.message : String(err);
        const safe = summarizeSafeError(raw, this.#allSecretValues());
        throw new ModelBoundaryError(
          provider,
          `failed reading response from provider "${provider}": ${safe}`,
          res.status,
        );
      }

      try {
        return JSON.parse(rawText) as unknown;
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        const safe = summarizeSafeError(raw, this.#allSecretValues());
        throw new ModelBoundaryError(
          provider,
          `invalid JSON response from provider "${provider}": ${safe}`,
          res.status,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  #validateConfiguredEndpoints(endpoints: ModelProviderEndpoints): ModelProviderEndpoints {
    const providerBaseUrls = endpoints.providerBaseUrls
      ? Object.fromEntries(
          Object.entries(endpoints.providerBaseUrls).map(([provider, rawUrl]) => [
            provider,
            this.#validateOptionalBaseUrl(provider, rawUrl),
          ]),
        )
      : undefined;

    return {
      anthropicBaseUrl: this.#validateOptionalBaseUrl("anthropic", endpoints.anthropicBaseUrl),
      openaiBaseUrl: this.#validateOptionalBaseUrl("openai", endpoints.openaiBaseUrl),
      geminiBaseUrl: this.#validateOptionalBaseUrl("gemini", endpoints.geminiBaseUrl),
      customBaseUrl: this.#validateOptionalBaseUrl("custom", endpoints.customBaseUrl),
      providerBaseUrls,
    };
  }

  #validateOptionalBaseUrl(provider: string, rawUrl: string | undefined): string | undefined {
    const trimmed = rawUrl?.trim();
    if (!trimmed) return undefined;
    return this.#validateUrlForProvider(provider, trimmed);
  }

  #validateUrlForProvider(provider: string, rawUrl: string): string {
    try {
      return validateUpstreamBaseUrl(rawUrl, {
        allowInsecureHttpForTests: this.#allowInsecureHttpForTests,
        label: `model endpoint for provider "${provider}"`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ModelBoundaryError(provider, msg);
    }
  }

  #secretFor(provider: string, fallback: string | undefined): string | undefined {
    return this.#secrets.providerApiKeys?.[provider] ?? fallback;
  }

  #allSecretValues(): readonly (string | undefined)[] {
    const extra = this.#secrets.providerApiKeys ? Object.values(this.#secrets.providerApiKeys) : [];
    return [
      this.#secrets.anthropicApiKey,
      this.#secrets.openaiApiKey,
      this.#secrets.geminiApiKey,
      this.#secrets.customApiKey,
      ...extra,
    ];
  }
}

function normalizeSecret(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function trimTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

function readCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}
