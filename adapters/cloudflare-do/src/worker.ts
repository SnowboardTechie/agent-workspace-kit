import {
  createWorkspaceHandler,
  WorkspaceEngine,
  type IncomingWorkItem,
  type ModelClient,
  type ProviderPolicy,
  type ScheduledWakeup,
  type VaultStore,
  type WorkspaceEngineConfig,
} from "@agent-workspace-kit/core";
import {
  CloudflareDurableStore,
  type DoIdLike,
  type DoNamespaceLike,
  type DoStateLike,
  type DoStorageLike,
  type ExecutionContextLike,
  type FetchLike,
} from "./do-store.ts";
import { GitHubApiVaultStore, KvOverlayVaultStore } from "./git-api-vault.ts";
import { CloudflareBoundaryModelClient } from "./http-model-client.ts";
import {
  cancelStreamQuietly,
  DEFAULT_MAX_INCOMING_BODY_BYTES,
  parseContentLengthHeader,
  PayloadTooLargeError,
  readBoundedBytes,
} from "./http-utils.ts";
import { summarizeSafeError } from "./redact.ts";

const WORKSPACE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const WORKSPACE_NAME_KEY = "do:workspaceName";
const WORKSPACE_NAME_HEADER = "x-workspace-name";
const DEFAULT_MAX_WAKEUPS_PER_ALARM = 25;

/**
 * Cloudflare Worker environment bindings and secrets for `agent-workspace-kit`.
 *
 * Non-secret configuration lives in `wrangler.toml` (`[vars]`); secrets are
 * injected exclusively via `wrangler secret put` (or `.dev.vars` locally).
 */
export interface WorkspaceWorkerEnv<TId extends DoIdLike = DoIdLike> {
  readonly WORKSPACES: DoNamespaceLike<TId>;

  // Operator auth & exposure flags
  readonly OPERATOR_TOKEN?: string;
  readonly OPERATOR_NAME?: string;
  readonly ALLOW_UNAUTHENTICATED_DEV?: string;
  readonly ALLOW_PUBLIC_METRICS?: string;

  // Workspace defaults & policy
  readonly DEFAULT_WORKSPACE?: string;
  readonly ALLOWED_PROVIDERS?: string;
  readonly DENIED_PROVIDERS?: string;
  readonly MAX_ADMIT_PER_CYCLE?: string;
  readonly MAX_CONCURRENCY?: string;

  // Model provider API keys (Worker secrets)
  readonly ANTHROPIC_API_KEY?: string;
  readonly OPENAI_API_KEY?: string;
  readonly GEMINI_API_KEY?: string;
  readonly CUSTOM_MODEL_API_KEY?: string;

  // Optional model provider endpoints / OpenAI-compatible gateway URL
  readonly ANTHROPIC_BASE_URL?: string;
  readonly OPENAI_BASE_URL?: string;
  readonly GEMINI_BASE_URL?: string;
  readonly CUSTOM_MODEL_BASE_URL?: string;

  // Optional GitHub Contents API vault configuration
  readonly GITHUB_TOKEN?: string;
  readonly GITHUB_OWNER?: string;
  readonly GITHUB_REPO?: string;
  readonly GITHUB_BRANCH?: string;
  readonly GITHUB_ROOT_PREFIX?: string;
  readonly GITHUB_API_BASE_URL?: string;
}

export interface WakeupPollResult {
  readonly items?: readonly IncomingWorkItem[];
  readonly process?: boolean;
}

export type WakeupPollHook = (
  wakeup: ScheduledWakeup,
  context: {
    readonly workspace: string;
    readonly engine: WorkspaceEngine;
    readonly store: CloudflareDurableStore;
  },
) => Promise<WakeupPollResult | void> | WakeupPollResult | void;

export interface AlarmRunSummary {
  readonly processedWakeups: readonly string[];
  readonly remainingDueWakeups: number;
  readonly admittedCount: number;
  readonly processedItemsCount: number;
  readonly nextAlarmAtMs: number | null;
}

export interface WorkspaceDurableObjectOptions {
  readonly workspaceName?: string;
  readonly fetch?: FetchLike;
  readonly now?: () => Date;
  readonly modelClient?: ModelClient;
  readonly vault?: VaultStore;
  readonly seedFiles?: Readonly<Record<string, string>>;
  readonly onWakeupPoll?: WakeupPollHook;
  readonly executeLiveAction?: WorkspaceEngineConfig["executeLiveAction"];
  /** Maximum incoming HTTP request body size in bytes (default 2 MiB). */
  readonly maxBodyBytes?: number;
  /** Maximum due wakeups processed per `alarm()` tick (default 25). */
  readonly maxWakeupsPerAlarm?: number;
}

export interface WorkerFetchHandlerOptions {
  /** Maximum incoming HTTP request body size in bytes (default 2 MiB). */
  readonly maxBodyBytes?: number;
}

export type AuthDecision =
  | { readonly ok: true; readonly operator: string }
  | { readonly ok: false; readonly status: 401 | 503; readonly code: string; readonly message: string };

interface SubtleCryptoWithTimingSafeEqual {
  timingSafeEqual?(a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer): boolean;
}

/**
 * Constant-time UTF-8 string comparison using Web-standard `TextEncoder`.
 *
 * Prefers Cloudflare Workers' native `crypto.subtle.timingSafeEqual` when
 * available (padding to equal length while also checking byte length without
 * short-circuiting), and falls back cleanly to a constant-time XOR loop on
 * runtimes that do not expose `SubtleCrypto.timingSafeEqual`.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const equalLength = aBytes.byteLength === bBytes.byteLength;

  const subtle = globalThis.crypto?.subtle as SubtleCryptoWithTimingSafeEqual | undefined;
  if (subtle && typeof subtle.timingSafeEqual === "function") {
    const maxLen = Math.max(aBytes.byteLength, bBytes.byteLength, 1);
    const aBuf = new Uint8Array(maxLen);
    const bBuf = new Uint8Array(maxLen);
    aBuf.set(aBytes);
    bBuf.set(bBytes);
    const bytesEqual = subtle.timingSafeEqual(aBuf, bBuf);
    return bytesEqual && equalLength;
  }

  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = header.trim().match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? null;
}

/**
 * Authenticate an incoming HTTP/SSE request against `env.OPERATOR_TOKEN`.
 *
 * Security defaults:
 * - Fails closed with HTTP 503 if `OPERATOR_TOKEN` is unset unless
 *   `ALLOW_UNAUTHENTICATED_DEV === "true"`.
 * - Allows unauthenticated `GET /metrics` ONLY when `ALLOW_PUBLIC_METRICS === "true"`
 *   AND the target workspace is the configured `DEFAULT_WORKSPACE` (or bare `/metrics`).
 *   Arbitrary `/workspaces/:name/metrics` paths still require `OPERATOR_TOKEN`.
 */
export function authorizeWorkerRequest(
  request: Request,
  env: Pick<
    WorkspaceWorkerEnv,
    | "OPERATOR_TOKEN"
    | "OPERATOR_NAME"
    | "ALLOW_UNAUTHENTICATED_DEV"
    | "ALLOW_PUBLIC_METRICS"
    | "DEFAULT_WORKSPACE"
  >,
  internalPath: string,
  workspaceName?: string,
): AuthDecision {
  const method = request.method.toUpperCase();
  const defaultWorkspace = env.DEFAULT_WORKSPACE?.trim() || "default";
  const isDefaultWorkspace = workspaceName === undefined || workspaceName === defaultWorkspace;
  const isMetrics = method === "GET" && internalPath === "/metrics";
  const publicMetrics = isTrueFlag(env.ALLOW_PUBLIC_METRICS);
  const allowDev = isTrueFlag(env.ALLOW_UNAUTHENTICATED_DEV);
  const expectedToken = env.OPERATOR_TOKEN?.trim() ?? "";
  const operator = env.OPERATOR_NAME?.trim() || "operator";

  if (isMetrics && publicMetrics && isDefaultWorkspace) {
    return { ok: true, operator: "metrics" };
  }

  if (!expectedToken) {
    if (allowDev) {
      return { ok: true, operator };
    }
    return {
      ok: false,
      status: 503,
      code: "auth-not-configured",
      message: "OPERATOR_TOKEN secret is not configured; refusing requests (fail-closed)",
    };
  }

  const presented = extractBearerToken(request);
  if (!presented || !constantTimeEqual(presented, expectedToken)) {
    return {
      ok: false,
      status: 401,
      code: "unauthorized",
      message: "valid Bearer token required",
    };
  }

  return { ok: true, operator };
}

export type WorkspaceRouteResolution =
  | { readonly ok: true; readonly workspaceName: string; readonly internalPath: string }
  | { readonly ok: false; readonly status: 400; readonly code: string; readonly message: string };

/**
 * Route `/workspaces/:name/*` to the named Durable Object or fall back to
 * `defaultWorkspace` for bare `/api/*` and `/metrics` paths.
 */
export function resolveWorkspaceRoute(
  pathname: string,
  defaultWorkspace = "default",
): WorkspaceRouteResolution {
  const cleanDefault = defaultWorkspace.trim() || "default";

  if (pathname === "/workspaces" || pathname === "/workspaces/") {
    return {
      ok: false,
      status: 400,
      code: "invalid-workspace",
      message: "workspace name is required under /workspaces/:name/*",
    };
  }

  if (pathname.startsWith("/workspaces/")) {
    const afterPrefix = pathname.slice("/workspaces/".length);
    const slashIdx = afterPrefix.indexOf("/");
    const rawSegment = slashIdx === -1 ? afterPrefix : afterPrefix.slice(0, slashIdx);
    const remainder = slashIdx === -1 ? "" : afterPrefix.slice(slashIdx);

    let decodedName: string;
    try {
      decodedName = decodeURIComponent(rawSegment);
    } catch {
      return {
        ok: false,
        status: 400,
        code: "invalid-workspace",
        message: "malformed workspace name encoding",
      };
    }

    if (!WORKSPACE_NAME_RE.test(decodedName)) {
      return {
        ok: false,
        status: 400,
        code: "invalid-workspace",
        message: `invalid workspace name "${decodedName}"`,
      };
    }

    return {
      ok: true,
      workspaceName: decodedName,
      internalPath: remainder || "/",
    };
  }

  if (!WORKSPACE_NAME_RE.test(cleanDefault)) {
    return {
      ok: false,
      status: 400,
      code: "invalid-workspace",
      message: `invalid DEFAULT_WORKSPACE "${cleanDefault}"`,
    };
  }

  return {
    ok: true,
    workspaceName: cleanDefault,
    internalPath: pathname || "/",
  };
}

export function parseProviderPolicyFromEnv(
  env: Pick<WorkspaceWorkerEnv, "ALLOWED_PROVIDERS" | "DENIED_PROVIDERS">,
): ProviderPolicy {
  const allowedProviders = splitCsv(env.ALLOWED_PROVIDERS);
  const denied = splitCsv(env.DENIED_PROVIDERS);
  return {
    allowedProviders,
    deniedProviders: denied.length > 0 ? denied : undefined,
  };
}

export function createBoundaryModelClientFromEnv(
  env: WorkspaceWorkerEnv,
  providerPolicy: ProviderPolicy,
  fetchImpl?: FetchLike,
): CloudflareBoundaryModelClient {
  return new CloudflareBoundaryModelClient({
    providerPolicy,
    secrets: {
      anthropicApiKey: env.ANTHROPIC_API_KEY,
      openaiApiKey: env.OPENAI_API_KEY,
      geminiApiKey: env.GEMINI_API_KEY,
      customApiKey: env.CUSTOM_MODEL_API_KEY,
    },
    endpoints: {
      anthropicBaseUrl: env.ANTHROPIC_BASE_URL,
      openaiBaseUrl: env.OPENAI_BASE_URL,
      geminiBaseUrl: env.GEMINI_BASE_URL,
      customBaseUrl: env.CUSTOM_MODEL_BASE_URL,
    },
    fetch: fetchImpl,
  });
}

export function createVaultFromEnv(
  storage: DoStorageLike,
  env: WorkspaceWorkerEnv,
  options: {
    readonly seedFiles?: Readonly<Record<string, string>>;
    readonly fetch?: FetchLike;
    readonly now?: () => Date;
  } = {},
): VaultStore {
  if (env.GITHUB_OWNER?.trim() && env.GITHUB_REPO?.trim() && env.GITHUB_TOKEN?.trim()) {
    return new GitHubApiVaultStore({
      owner: env.GITHUB_OWNER,
      repo: env.GITHUB_REPO,
      token: env.GITHUB_TOKEN,
      branch: env.GITHUB_BRANCH,
      rootPrefix: env.GITHUB_ROOT_PREFIX,
      apiBaseUrl: env.GITHUB_API_BASE_URL,
      fetch: options.fetch,
    });
  }
  return new KvOverlayVaultStore(storage, {
    seed: options.seedFiles,
    now: options.now,
  });
}

/**
 * Durable Object hosting a single isolated `agent-workspace-kit` workspace.
 *
 * - Persists all items, drafts, gates, feeds, idempotency claims, and wakeups
 *   in native Durable Object transactional storage (`CloudflareDurableStore`).
 * - Delegates HTTP/SSE routes directly to `@agent-workspace-kit/core`'s
 *   `createWorkspaceHandler`, maintaining 100% API parity with the local adapter
 *   and Rust Rex TUI.
 * - Executes scheduled wakeups and queued work inside `alarm()`, then reschedules
 *   the next earliest alarm if additional wakeups remain.
 * - Keeps all external write gates in `"shadow"` mode by default unless changed
 *   by an authenticated operator.
 */
export class WorkspaceDurableObject {
  readonly store: CloudflareDurableStore;
  readonly vault: VaultStore;
  readonly providerPolicy: ProviderPolicy;

  readonly #ctx: DoStateLike;
  readonly #env: WorkspaceWorkerEnv;
  readonly #modelClient: ModelClient;
  readonly #now: () => Date;
  readonly #options: WorkspaceDurableObjectOptions;
  readonly #maxAdmitPerCycle: number;
  readonly #maxConcurrency: number;
  readonly #maxBodyBytes: number;
  readonly #maxWakeupsPerAlarm: number;

  #engine?: WorkspaceEngine;
  #engineInit?: Promise<WorkspaceEngine>;
  #workspaceNamePersisted = false;

  constructor(
    ctx: DoStateLike,
    env: WorkspaceWorkerEnv,
    options: WorkspaceDurableObjectOptions = {},
  ) {
    this.#ctx = ctx;
    this.#env = env;
    this.#options = options;
    this.#now = options.now ?? (() => new Date());

    this.store = new CloudflareDurableStore(ctx.storage, { now: this.#now });
    this.vault =
      options.vault ??
      createVaultFromEnv(ctx.storage, env, {
        seedFiles: options.seedFiles,
        fetch: options.fetch,
        now: this.#now,
      });
    this.providerPolicy = parseProviderPolicyFromEnv(env);
    this.#modelClient =
      options.modelClient ??
      createBoundaryModelClientFromEnv(env, this.providerPolicy, options.fetch);

    this.#maxAdmitPerCycle = parsePositiveInt(env.MAX_ADMIT_PER_CYCLE, 5);
    this.#maxConcurrency = parsePositiveInt(env.MAX_CONCURRENCY, 2);
    this.#maxBodyBytes = Math.max(
      1,
      Math.floor(options.maxBodyBytes ?? DEFAULT_MAX_INCOMING_BODY_BYTES),
    );
    this.#maxWakeupsPerAlarm = Math.max(
      1,
      Math.floor(options.maxWakeupsPerAlarm ?? DEFAULT_MAX_WAKEUPS_PER_ALARM),
    );
  }

  async getEngine(
    workspaceNameHint?: string,
    options: { readonly persistWorkspaceName?: boolean } = {},
  ): Promise<WorkspaceEngine> {
    const persistWorkspaceName = options.persistWorkspaceName ?? true;
    if (!this.#engine) {
      if (!this.#engineInit) {
        const init = async (): Promise<WorkspaceEngine> => {
          const name = await this.#resolveWorkspaceName(workspaceNameHint, persistWorkspaceName);
          const engine = new WorkspaceEngine({
            workspace: name,
            runtimeAdapter: "cloudflare-do",
            store: this.store,
            vault: this.vault,
            modelClient: this.#modelClient,
            providerPolicy: this.providerPolicy,
            now: this.#now,
            catchup: {
              maxAdmitPerCycle: this.#maxAdmitPerCycle,
              maxConcurrency: this.#maxConcurrency,
            },
            executeLiveAction: this.#options.executeLiveAction,
          });
          this.#engine = engine;
          return engine;
        };
        this.#engineInit = this.#ctx.blockConcurrencyWhile
          ? this.#ctx.blockConcurrencyWhile(init)
          : init();
      }
      await this.#engineInit;
    }

    const engine = this.#engine!;
    if (persistWorkspaceName && !this.#workspaceNamePersisted) {
      await this.#persistWorkspaceName(engine.workspace);
    }
    return engine;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const hint = request.headers.get(WORKSPACE_NAME_HEADER)?.trim() || undefined;
    const defaultWorkspace = this.#env.DEFAULT_WORKSPACE?.trim() || "default";
    const targetWorkspace =
      (this.#options.workspaceName && WORKSPACE_NAME_RE.test(this.#options.workspaceName)
        ? this.#options.workspaceName
        : undefined) ??
      (hint && WORKSPACE_NAME_RE.test(hint) ? hint : undefined) ??
      (this.#ctx.id.name && WORKSPACE_NAME_RE.test(this.#ctx.id.name)
        ? this.#ctx.id.name
        : undefined) ??
      defaultWorkspace;

    const auth = authorizeWorkerRequest(request, this.#env, url.pathname, targetWorkspace);
    if (!auth.ok) {
      return authErrorResponse(auth);
    }

    let routedRequest = request;
    if (method !== "GET" && method !== "HEAD") {
      const bodyResult = await readBoundedRequestBody(request, this.#maxBodyBytes);
      if (!bodyResult.ok) {
        return bodyResult.response;
      }
      if (bodyResult.hasBody) {
        const headers = new Headers(request.headers);
        headers.delete("transfer-encoding");
        headers.set("content-length", String(bodyResult.body.byteLength));
        routedRequest = new Request(request.url, {
          method,
          headers,
          body: bodyResult.body.byteLength > 0 ? bodyResult.body : undefined,
        });
      }
    }

    const isReadOnlyMetrics = method === "GET" && url.pathname === "/metrics";
    const engine = await this.getEngine(hint, { persistWorkspaceName: !isReadOnlyMetrics });
    const handler = createWorkspaceHandler(engine, {
      authenticate: () => ({ operator: auth.operator }),
    });
    return handler(routedRequest);
  }

  /**
   * Cloudflare Durable Object `alarm()` handler.
   * Reads due `ScheduledWakeup` entries (bounded per tick to prevent timeout /
   * starvation), triggers configured poll hooks or payload-backed polls under
   * catch-up limits, drains queued work, clears completed wakeups, and
   * reschedules the next earliest alarm (immediately if more due wakeups remain).
   */
  async alarm(): Promise<void> {
    await this.runAlarm();
  }

  /**
   * Executes one alarm cycle and returns structured metrics for tests and telemetry.
   */
  async runAlarm(): Promise<AlarmRunSummary> {
    const engine = await this.getEngine();
    const nowMs = this.#now().getTime();
    const due = await this.store.listDueWakeups(nowMs);
    const batch = due.slice(0, this.#maxWakeupsPerAlarm);

    const processedWakeups: string[] = [];
    let admittedCount = 0;
    let shouldProcess = true;

    for (const wakeup of batch) {
      try {
        if (this.#options.onWakeupPoll) {
          const hookRes = await this.#options.onWakeupPoll(wakeup, {
            workspace: engine.workspace,
            engine,
            store: this.store,
          });
          if (hookRes?.items && hookRes.items.length > 0) {
            const batchRes = await engine.admitPolledBatch(hookRes.items);
            admittedCount += batchRes.admitted.length;
          }
          if (hookRes?.process === false) {
            shouldProcess = false;
          }
        }

        if (Array.isArray(wakeup.payload.items) && wakeup.payload.items.length > 0) {
          const batchRes = await engine.admitPolledBatch(
            wakeup.payload.items as readonly IncomingWorkItem[],
          );
          admittedCount += batchRes.admitted.length;
        }
      } catch (err) {
        const rawMessage = err instanceof Error ? err.message : String(err);
        const safeMessage = summarizeSafeError(rawMessage, this.#knownSecrets());
        await engine.appendFeed(
          "error",
          "alarm.wakeup_failed",
          `Wakeup ${wakeup.id} (${wakeup.kind}) failed: ${safeMessage}`,
        );
      } finally {
        await this.store.clearWakeup(wakeup.id);
        processedWakeups.push(wakeup.id);
      }
    }

    const processedItems = shouldProcess ? await engine.processQueued() : [];
    const afterMs = this.#now().getTime();
    const remainingDue = await this.store.listDueWakeups(afterMs);
    let nextAlarmAtMs = await this.store.syncAlarm();

    if (remainingDue.length > 0) {
      // Re-arm immediately so deferred due wakeups drain on the next alarm tick.
      await this.#ctx.storage.setAlarm(afterMs);
      nextAlarmAtMs = afterMs;
    }

    if (processedWakeups.length > 0) {
      const deferredNote =
        remainingDue.length > 0
          ? ` (${remainingDue.length} due wakeup(s) deferred to next tick)`
          : "";
      await engine.appendFeed(
        "info",
        "alarm.completed",
        `Alarm processed ${processedWakeups.length} wakeup(s) and ${processedItems.length} queued item(s)${deferredNote}`,
      );
    }

    return {
      processedWakeups,
      remainingDueWakeups: remainingDue.length,
      admittedCount,
      processedItemsCount: processedItems.length,
      nextAlarmAtMs,
    };
  }

  async #resolveWorkspaceName(hint: string | undefined, persist: boolean): Promise<string> {
    if (this.#options.workspaceName && WORKSPACE_NAME_RE.test(this.#options.workspaceName)) {
      this.#workspaceNamePersisted = true;
      return this.#options.workspaceName;
    }
    const stored = await this.#ctx.storage.get<string>(WORKSPACE_NAME_KEY);
    const chosen =
      (hint && WORKSPACE_NAME_RE.test(hint) ? hint : undefined) ??
      (this.#ctx.id.name && WORKSPACE_NAME_RE.test(this.#ctx.id.name)
        ? this.#ctx.id.name
        : undefined) ??
      (stored && WORKSPACE_NAME_RE.test(stored) ? stored : undefined) ??
      this.#env.DEFAULT_WORKSPACE?.trim() ??
      "default";

    if (stored === chosen) {
      this.#workspaceNamePersisted = true;
    } else if (persist) {
      await this.#ctx.storage.put(WORKSPACE_NAME_KEY, chosen);
      this.#workspaceNamePersisted = true;
    }
    return chosen;
  }

  async #persistWorkspaceName(name: string): Promise<void> {
    if (this.#options.workspaceName && WORKSPACE_NAME_RE.test(this.#options.workspaceName)) {
      this.#workspaceNamePersisted = true;
      return;
    }
    const stored = await this.#ctx.storage.get<string>(WORKSPACE_NAME_KEY);
    if (stored !== name) {
      await this.#ctx.storage.put(WORKSPACE_NAME_KEY, name);
    }
    this.#workspaceNamePersisted = true;
  }

  #knownSecrets(): readonly (string | undefined)[] {
    return [
      this.#env.OPERATOR_TOKEN,
      this.#env.ANTHROPIC_API_KEY,
      this.#env.OPENAI_API_KEY,
      this.#env.GEMINI_API_KEY,
      this.#env.CUSTOM_MODEL_API_KEY,
      this.#env.GITHUB_TOKEN,
    ];
  }
}

/**
 * Create the Cloudflare Worker `fetch` entrypoint routing requests to matching
 * `WorkspaceDurableObject` stubs after enforcing fail-closed Bearer auth and
 * bounded request body limits.
 */
export function createWorkerFetchHandler<TId extends DoIdLike = DoIdLike>(
  options: WorkerFetchHandlerOptions = {},
): {
  fetch(
    request: Request,
    env: WorkspaceWorkerEnv<TId>,
    _ctx?: ExecutionContextLike,
  ): Promise<Response>;
} {
  const maxBodyBytes = Math.max(
    1,
    Math.floor(options.maxBodyBytes ?? DEFAULT_MAX_INCOMING_BODY_BYTES),
  );

  return {
    async fetch(
      request: Request,
      env: WorkspaceWorkerEnv<TId>,
      _ctx?: ExecutionContextLike,
    ): Promise<Response> {
      const url = new URL(request.url);
      const route = resolveWorkspaceRoute(url.pathname, env.DEFAULT_WORKSPACE ?? "default");
      if (!route.ok) {
        return jsonError(route.status, route.code, route.message);
      }

      const auth = authorizeWorkerRequest(request, env, route.internalPath, route.workspaceName);
      if (!auth.ok) {
        return authErrorResponse(auth);
      }

      const method = request.method.toUpperCase();
      const bodyResult = await readBoundedRequestBody(request, maxBodyBytes);
      if (!bodyResult.ok) {
        return bodyResult.response;
      }

      const id = env.WORKSPACES.idFromName(route.workspaceName);
      const stub = env.WORKSPACES.get(id);

      const forwardedUrl = new URL(request.url);
      forwardedUrl.pathname = route.internalPath;

      const headers = new Headers(request.headers);
      headers.set(WORKSPACE_NAME_HEADER, route.workspaceName);
      if (bodyResult.hasBody) {
        headers.delete("transfer-encoding");
        headers.set("content-length", String(bodyResult.body.byteLength));
      }

      const forwardedRequest = new Request(forwardedUrl.toString(), {
        method,
        headers,
        body: bodyResult.hasBody && bodyResult.body.byteLength > 0 ? bodyResult.body : undefined,
      });

      return stub.fetch(forwardedRequest);
    },
  };
}

const defaultWorker = createWorkerFetchHandler();
export default defaultWorker;

type BoundedRequestBodyResult =
  | { readonly ok: true; readonly hasBody: false }
  | { readonly ok: true; readonly hasBody: true; readonly body: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly response: Response };

async function readBoundedRequestBody(
  request: Request,
  maxBodyBytes: number,
): Promise<BoundedRequestBodyResult> {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD") {
    return { ok: true, hasBody: false };
  }

  const declared = parseContentLengthHeader(request.headers);
  if (declared !== null && declared > maxBodyBytes) {
    await cancelStreamQuietly(request.body);
    return { ok: false, response: payloadTooLargeResponse(maxBodyBytes) };
  }

  if (request.body === null) {
    return { ok: true, hasBody: false };
  }

  try {
    const body = await readBoundedBytes(request, maxBodyBytes);
    return { ok: true, hasBody: true, body };
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return { ok: false, response: payloadTooLargeResponse(maxBodyBytes) };
    }
    throw err;
  }
}

function payloadTooLargeResponse(maxBodyBytes: number): Response {
  return jsonError(
    413,
    "payload-too-large",
    `request body exceeds maximum size of ${maxBodyBytes} bytes`,
  );
}

function authErrorResponse(
  decision: Extract<AuthDecision, { readonly ok: false }>,
): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };
  if (decision.status === 401) {
    headers["www-authenticate"] = 'Bearer realm="agent-workspace-kit"';
  }
  return new Response(
    JSON.stringify({ error: { code: decision.code, message: decision.message } }),
    { status: decision.status, headers },
  );
}

function jsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function splitCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function isTrueFlag(raw: string | undefined): boolean {
  return raw?.trim().toLowerCase() === "true";
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
