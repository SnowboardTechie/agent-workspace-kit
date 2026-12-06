import type {
  ModelClient,
  ModelCompletionRequest,
  ModelCompletionResponse,
} from "@agent-workspace-kit/core";
import { redactSecrets } from "./secrets.ts";
import { ModelProxyError } from "./types.ts";

export interface ModelProxyClientOptions {
  /** Base URL of the loopback model proxy (e.g. `http://127.0.0.1:41234`). */
  readonly baseUrl: string;
  /** Scoped opaque placeholder bearer token issued by the model proxy. */
  readonly grantToken: string;
  /** Optional custom `fetch` implementation. */
  readonly fetch?: typeof fetch;
  /** Optional request timeout in milliseconds (default 65_000). */
  readonly timeoutMs?: number;
}

/**
 * `ModelClient` implementation that speaks exclusively to the credential-isolating
 * model proxy using a scoped placeholder bearer token.
 */
export class ModelProxyClient implements ModelClient {
  readonly #endpoint: string;
  readonly #grantToken: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: ModelProxyClientOptions) {
    if (!options.baseUrl.trim()) {
      throw new Error("ModelProxyClient requires a non-empty baseUrl");
    }
    if (!options.grantToken.trim()) {
      throw new Error("ModelProxyClient requires a non-empty grantToken");
    }
    this.#endpoint = `${options.baseUrl.replace(/\/+$/, "")}/v1/complete`;
    this.#grantToken = options.grantToken.trim();
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? 65_000;
  }

  async complete(req: ModelCompletionRequest): Promise<ModelCompletionResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      let res: Response;
      try {
        res = await this.#fetch(this.#endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.#grantToken}`,
          },
          body: JSON.stringify(req),
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ModelProxyError(
          503,
          "proxy_unreachable",
          `model proxy request failed: ${redactSecrets(msg, [this.#grantToken])}`,
          req.model.provider,
        );
      }

      const rawText = await res.text();
      if (!res.ok) {
        let code = "proxy_error";
        let message = `model proxy returned HTTP ${res.status}`;
        let provider: string | undefined = req.model.provider;
        try {
          const parsed = JSON.parse(rawText) as {
            error?: { code?: unknown; message?: unknown; provider?: unknown };
          };
          if (typeof parsed.error?.code === "string") code = parsed.error.code;
          if (typeof parsed.error?.message === "string") message = parsed.error.message;
          if (typeof parsed.error?.provider === "string") provider = parsed.error.provider;
        } catch {
          if (rawText.trim()) {
            message = `${message}: ${rawText.slice(0, 200)}`;
          }
        }
        throw new ModelProxyError(
          res.status,
          code,
          redactSecrets(message, [this.#grantToken]),
          provider,
        );
      }

      const parsed = JSON.parse(rawText) as ModelCompletionResponse;
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }
}
