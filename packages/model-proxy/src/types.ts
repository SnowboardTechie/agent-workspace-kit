import type {
  ModelCompletionRequest,
  ModelCompletionResponse,
  ProviderPolicy,
} from "@agent-workspace-kit/core";

export type ProviderKind =
  | "anthropic"
  | "openai"
  | "gemini"
  | "bedrock"
  | "openai-compatible"
  | "ollama";

export interface ProviderConfig {
  readonly kind: ProviderKind;
  /** Optional base URL override (required for `openai-compatible`, defaults exist for others). */
  readonly baseUrl?: string;
  /** Direct API key value (prefer `apiKeyEnv` or `apiKeyFile` in production configs). */
  readonly apiKey?: string;
  /** Environment variable holding the provider API key (resolved inside the proxy process only). */
  readonly apiKeyEnv?: string;
  /** Local file path holding the provider API key (trimmed UTF-8 text). */
  readonly apiKeyFile?: string;
  /** Optional custom HTTP header name when sending the API key for compatible gateways. */
  readonly authHeader?: string;
  /** Optional prefix for `authHeader` (e.g. `"Bearer "`). Defaults to `"Bearer "` for Authorization. */
  readonly authPrefix?: string;
  /** Optional static extra headers (e.g. Anthropic version or gateway routing header). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional AWS region when `kind` is `"bedrock"`. */
  readonly region?: string;
  /** Optional request timeout in milliseconds (default 60_000). */
  readonly timeoutMs?: number;
}

export interface ModelProxyGrant {
  readonly workspace: string;
  readonly policy: ProviderPolicy;
}

export interface ModelProxyConfigFile {
  readonly host?: string;
  readonly port?: number;
  readonly providers: Readonly<Record<string, ProviderConfig>>;
  readonly grants?: Readonly<Record<string, ModelProxyGrant>>;
}

export interface UpstreamCallContext {
  readonly providerName: string;
  readonly providerConfig: ProviderConfig;
  readonly apiKey: string | undefined;
  readonly request: ModelCompletionRequest;
  readonly signal?: AbortSignal;
}

/**
 * Pluggable upstream transport used by `ModelProxyServer`.
 * Defaults to the built-in HTTP provider adapters; tests can inject a
 * deterministic in-process or mock upstream without hitting external APIs.
 */
export type ModelUpstreamTransport = (
  ctx: UpstreamCallContext,
) => Promise<ModelCompletionResponse>;

export interface ModelProxyServerOptions {
  /** Bind address. Defaults to `"127.0.0.1"`. Non-loopback binds are refused unless `allowNonLoopback: true`. */
  readonly host?: string;
  /** Bind port. Defaults to `0` (ephemeral loopback port). */
  readonly port?: number;
  /** Explicit opt-in required to bind to a non-loopback address. Defaults to `false`. */
  readonly allowNonLoopback?: boolean;
  /** BYO provider configurations keyed by provider name (e.g. `"anthropic"`, `"openai"`, `"ollama"`). */
  readonly providers: Readonly<Record<string, ProviderConfig>>;
  /** Initial static grants keyed by opaque placeholder bearer token. */
  readonly grants?: Readonly<Record<string, ModelProxyGrant>>;
  /** Environment map used to resolve `apiKeyEnv`. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Base directory for resolving relative `apiKeyFile` paths. Defaults to `process.cwd()`. */
  readonly baseDir?: string;
  /** Optional pluggable upstream transport (for custom providers or deterministic tests). */
  readonly upstream?: ModelUpstreamTransport;
  /** Optional custom `fetch` implementation used by built-in HTTP upstream adapters. */
  readonly fetch?: typeof fetch;
  /** Maximum request body bytes accepted on `/v1/complete` (default 2 MiB). */
  readonly maxBodyBytes?: number;
  /** Maximum upstream response body bytes buffered by the proxy (default 8 MiB). */
  readonly maxUpstreamResponseBytes?: number;
}

export class ModelProxyError extends Error {
  readonly status: number;
  readonly code: string;
  readonly provider?: string;

  constructor(status: number, code: string, message: string, provider?: string) {
    super(message);
    this.name = "ModelProxyError";
    this.status = status;
    this.code = code;
    this.provider = provider;
  }
}
