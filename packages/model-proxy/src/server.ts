import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  assertProviderAllowed,
  ProviderPolicyError,
  type ModelCompletionRequest,
} from "@agent-workspace-kit/core";
import { redactSecrets, resolveProviderSecret } from "./secrets.ts";
import {
  ModelProxyError,
  type ModelProxyGrant,
  type ModelProxyServerOptions,
  type ModelUpstreamTransport,
  type ProviderConfig,
} from "./types.ts";
import { createHttpUpstreamTransport } from "./upstreams.ts";

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (LOOPBACK_HOSTS.has(normalized)) return true;
  // IPv4 127.0.0.0/8 loopback block
  if (/^127\.(?:[0-9]{1,3})\.(?:[0-9]{1,3})\.(?:[0-9]{1,3})$/.test(normalized)) {
    return normalized.split(".").every((octet) => Number(octet) <= 255);
  }
  return false;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBodyUtf8(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw new ModelProxyError(413, "payload_too_large", "request body exceeds maximum size");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const raw = req.headers.authorization;
  if (typeof raw !== "string") return undefined;
  const match = raw.match(/^Bearer\s+(\S+)$/i);
  return match?.[1];
}

function validateCompletionRequest(raw: unknown): ModelCompletionRequest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ModelProxyError(400, "invalid_request", "request body must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  const modelObj = obj.model as Record<string, unknown> | undefined;
  const provider = typeof modelObj?.provider === "string" ? modelObj.provider.trim() : "";
  const modelId = typeof modelObj?.modelId === "string" ? modelObj.modelId.trim() : "";
  if (!provider || !modelId) {
    throw new ModelProxyError(
      400,
      "invalid_request",
      'request requires "model.provider" and "model.modelId"',
    );
  }
  if (typeof obj.system !== "string" || typeof obj.prompt !== "string") {
    throw new ModelProxyError(
      400,
      "invalid_request",
      'request requires string "system" and "prompt" fields',
    );
  }
  const agentName = typeof obj.agentName === "string" ? obj.agentName.trim() : "";
  const taskKey = typeof obj.taskKey === "string" ? obj.taskKey.trim() : "";
  if (!agentName || !taskKey) {
    throw new ModelProxyError(
      400,
      "invalid_request",
      'request requires non-empty "agentName" and "taskKey"',
    );
  }
  const maxTokens =
    obj.maxTokens === undefined
      ? undefined
      : typeof obj.maxTokens === "number" && Number.isInteger(obj.maxTokens) && obj.maxTokens > 0
        ? obj.maxTokens
        : (() => {
            throw new ModelProxyError(
              400,
              "invalid_request",
              '"maxTokens" must be a positive integer',
            );
          })();

  return {
    model: { provider, modelId },
    system: obj.system,
    prompt: obj.prompt,
    maxTokens,
    agentName,
    taskKey,
  };
}

/**
 * Loopback credential-isolating model proxy.
 *
 * Agents and workspace processes only ever receive an opaque scoped bearer
 * grant placeholder (`awk_grant_...`). Real provider API keys stay inside this
 * proxy boundary and are swapped in strictly for allowed providers.
 */
export class ModelProxyServer {
  readonly #host: string;
  readonly #port: number;
  readonly #providers: Readonly<Record<string, ProviderConfig>>;
  readonly #grants = new Map<string, ModelProxyGrant>();
  readonly #env?: Readonly<Record<string, string | undefined>>;
  readonly #baseDir?: string;
  readonly #upstream: ModelUpstreamTransport;
  readonly #maxBodyBytes: number;
  readonly #server: Server;
  #boundUrl: string | undefined;

  constructor(options: ModelProxyServerOptions) {
    const host = options.host ?? "127.0.0.1";
    if (!options.allowNonLoopback && !isLoopbackHost(host)) {
      throw new ModelProxyError(
        400,
        "non_loopback_bind_refused",
        `refusing to bind model proxy to non-loopback host "${host}" without allowNonLoopback: true`,
      );
    }

    this.#host = host;
    this.#port = options.port ?? 0;
    this.#providers = { ...options.providers };
    this.#env = options.env;
    this.#baseDir = options.baseDir;
    this.#maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

    if (options.grants) {
      for (const [token, grant] of Object.entries(options.grants)) {
        this.#grants.set(token, grant);
      }
    }

    this.#upstream =
      options.upstream ??
      createHttpUpstreamTransport({
        fetch: options.fetch,
        getKnownSecrets: () => this.#collectKnownSecrets(),
        maxResponseBytes: options.maxUpstreamResponseBytes,
      });

    this.#server = createServer((req, res) => {
      void this.#handleHttp(req, res);
    });
  }

  get url(): string {
    if (!this.#boundUrl) {
      throw new Error("ModelProxyServer is not listening yet");
    }
    return this.#boundUrl;
  }

  /**
   * Issue a new scoped ephemeral grant placeholder for a workspace.
   */
  issueGrant(grant: ModelProxyGrant): string {
    const token = `awk_grant_${randomBytes(24).toString("hex")}`;
    this.#grants.set(token, grant);
    return token;
  }

  /**
   * Revoke an existing grant placeholder immediately.
   */
  revokeGrant(token: string): boolean {
    return this.#grants.delete(token);
  }

  async listen(): Promise<string> {
    if (this.#boundUrl) return this.#boundUrl;
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        this.#server.off("listening", onListening);
        rejectListen(err);
      };
      const onListening = () => {
        this.#server.off("error", onError);
        resolveListen();
      };
      this.#server.once("error", onError);
      this.#server.once("listening", onListening);
      this.#server.listen(this.#port, this.#host);
    });
    const addr = this.#server.address() as AddressInfo;
    const hostPart = addr.family === "IPv6" ? `[${addr.address}]` : addr.address;
    this.#boundUrl = `http://${hostPart}:${addr.port}`;
    return this.#boundUrl;
  }

  async close(): Promise<void> {
    if (!this.#boundUrl) return;
    this.#boundUrl = undefined;
    await new Promise<void>((resolveClose, rejectClose) => {
      this.#server.close((err) => {
        if (err) rejectClose(err);
        else resolveClose();
      });
    });
  }

  #lookupGrant(presented: string): ModelProxyGrant | undefined {
    let matched: ModelProxyGrant | undefined;
    for (const [token, grant] of this.#grants.entries()) {
      if (constantTimeEquals(token, presented)) {
        matched = grant;
      }
    }
    return matched;
  }

  #collectKnownSecrets(): Set<string> {
    const secrets = new Set<string>();
    for (const token of this.#grants.keys()) {
      secrets.add(token);
    }
    for (const cfg of Object.values(this.#providers)) {
      try {
        const key = resolveProviderSecret(cfg, { env: this.#env, baseDir: this.#baseDir });
        if (key) secrets.add(key);
      } catch {
        // Ignore missing secret file while building redaction set.
      }
      if (cfg.headers) {
        for (const value of Object.values(cfg.headers)) {
          if (typeof value === "string" && value.trim().length > 0) {
            const trimmed = value.trim();
            secrets.add(trimmed);
            const bearerMatch = trimmed.match(/^Bearer\s+(\S+)$/i);
            if (bearerMatch?.[1]) {
              secrets.add(bearerMatch[1]);
            }
          }
        }
      }
    }
    return secrets;
  }

  async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

    if (method === "GET" && urlPath === "/healthz") {
      sendJson(res, 200, {
        ok: true,
        providers: Object.keys(this.#providers).sort(),
      });
      return;
    }

    if (method !== "POST" || urlPath !== "/v1/complete") {
      sendJson(res, 404, {
        error: { code: "not_found", message: `no route for ${method} ${urlPath}` },
      });
      return;
    }

    const token = extractBearerToken(req);
    if (!token) {
      sendJson(res, 401, {
        error: { code: "unauthorized", message: "missing bearer grant token" },
      });
      return;
    }

    const grant = this.#lookupGrant(token);
    if (!grant) {
      sendJson(res, 401, {
        error: { code: "unauthorized", message: "unknown or revoked grant token" },
      });
      return;
    }

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.once("close", onClose);

    try {
      const rawBody = await readBodyUtf8(req, this.#maxBodyBytes);
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        throw new ModelProxyError(400, "invalid_json", "request body must be valid JSON");
      }

      const completionReq = validateCompletionRequest(parsed);

      try {
        assertProviderAllowed(completionReq.model, grant.policy);
      } catch (err) {
        if (err instanceof ProviderPolicyError) {
          throw new ModelProxyError(
            403,
            "provider_not_allowed",
            err.message,
            err.provider,
          );
        }
        throw err;
      }

      const providerName = completionReq.model.provider;
      const providerConfig = Object.hasOwn(this.#providers, providerName)
        ? this.#providers[providerName]
        : undefined;
      if (!providerConfig) {
        throw new ModelProxyError(
          404,
          "provider_not_configured",
          `provider "${providerName}" is allowed by policy but not configured in the model proxy`,
          providerName,
        );
      }

      let apiKey: string | undefined;
      try {
        apiKey = resolveProviderSecret(providerConfig, {
          env: this.#env,
          baseDir: this.#baseDir,
        });
      } catch {
        throw new ModelProxyError(
          502,
          "provider_secret_unreadable",
          `failed to read configured secret for provider "${providerName}"`,
          providerName,
        );
      }

      const response = await this.#upstream({
        providerName: completionReq.model.provider,
        providerConfig,
        apiKey,
        request: completionReq,
        signal: abortController.signal,
      });

      sendJson(res, 200, response);
    } catch (err) {
      const secrets = this.#collectKnownSecrets();
      if (token) secrets.add(token);

      if (err instanceof ModelProxyError) {
        sendJson(res, err.status, {
          error: {
            code: err.code,
            provider: err.provider,
            message: redactSecrets(err.message, secrets),
          },
        });
        return;
      }

      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 502, {
        error: {
          code: "upstream_error",
          message: redactSecrets(msg, secrets),
        },
      });
    } finally {
      res.off("close", onClose);
    }
  }
}

export async function startModelProxyServer(
  options: ModelProxyServerOptions,
): Promise<ModelProxyServer> {
  const server = new ModelProxyServer(options);
  await server.listen();
  return server;
}
