import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import {
  createWorkspaceHandler,
  gateKey,
  WorkspaceEngine,
  type DurableStore,
  type ModelClient,
  type WorkspaceRouterOptions,
} from "@agent-workspace-kit/core";
import {
  isLoopbackHost,
  ModelProxyClient,
  startModelProxyServer,
  type ModelProxyServer,
  type ModelUpstreamTransport,
} from "@agent-workspace-kit/model-proxy";
import { loadWorkspaceConfig, type ResolvedWorkspaceConfig } from "./config.ts";
import {
  PiDurableRuntimeAdapter,
  type PiDurableHarnessBridge,
} from "./pi-durable-adapter.ts";
import { FsGitVaultStore } from "./vault-store.ts";

export interface LocalWorkspaceServerOptions {
  /** Directory containing `workspace.json`, `agents/`, and `vault/`. */
  readonly workspaceDir: string;
  /** Override SQLite state directory (defaults to `workspace.json`'s `stateDir`). */
  readonly stateDir?: string;
  /** Loopback host for TCP mode (defaults to `"127.0.0.1"`). */
  readonly host?: string;
  /** TCP port (defaults to `8787`; pass `0` for an ephemeral port). Ignored when `socketPath` is set. */
  readonly port?: number;
  /** Explicit opt-in required to bind TCP on a non-loopback host. */
  readonly allowNonLoopback?: boolean;
  /** Listen on a local Unix domain socket instead of TCP. */
  readonly socketPath?: string;
  /** Port for the auto-started loopback model proxy (defaults to `0`, ephemeral). */
  readonly proxyPort?: number;
  /** Environment map passed to the model proxy for resolving `apiKeyEnv`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Optional custom upstream transport for the auto-started model proxy (great for tests). */
  readonly upstream?: ModelUpstreamTransport;
  /** Optional custom `fetch` implementation for the auto-started model proxy. */
  readonly fetch?: typeof fetch;
  /** Optional custom `ModelClient` (skips auto-starting the model proxy when provided). */
  readonly modelClient?: ModelClient;
  /** Optional Pi Durable harness bridge (uses `node:sqlite` WAL store by default). */
  readonly piDurableHarness?: PiDurableHarnessBridge;
  /** Automatically git-commit vault writes when the vault lives in a Git repository. */
  readonly autoCommit?: boolean;
  /** Optional request authenticator forwarded to `createWorkspaceHandler`. */
  readonly authenticate?: WorkspaceRouterOptions["authenticate"];
  /** Maximum HTTP request body bytes accepted by the local server (default 2 MiB). */
  readonly maxBodyBytes?: number;
  /** Optional external live-action executor called ONLY when a gate is `"live"`. */
  readonly executeLiveAction?: (
    scope: string,
    action: string,
    payload: Record<string, unknown>,
  ) => Promise<void>;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => Date;
}

export interface LocalWorkspaceServer {
  readonly config: ResolvedWorkspaceConfig;
  readonly engine: WorkspaceEngine;
  readonly adapter: PiDurableRuntimeAdapter;
  readonly store: DurableStore;
  readonly vault: FsGitVaultStore;
  readonly proxy: ModelProxyServer | undefined;
  readonly url: string | undefined;
  readonly socketPath: string | undefined;
  close(): Promise<void>;
}

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;

class PayloadTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`request body exceeds maximum size of ${maxBytes} bytes`);
    this.name = "PayloadTooLargeError";
    this.maxBytes = maxBytes;
  }
}

function unlinkSocketIfPresent(socketPath: string): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return;
    }
    throw err;
  }
  if (!st.isSocket()) {
    throw new Error(`refusing to unlink non-socket path at socketPath "${socketPath}"`);
  }
  unlinkSync(socketPath);
}

function readNodeRequestBody(
  req: IncomingMessage,
  maxBodyBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolveBody, rejectBody) => {
    const contentLengthRaw = req.headers["content-length"];
    if (typeof contentLengthRaw === "string") {
      const declared = Number(contentLengthRaw);
      if (Number.isFinite(declared) && declared > maxBodyBytes) {
        req.pause();
        rejectBody(new PayloadTooLargeError(maxBodyBytes));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBodyBytes) {
        settled = true;
        cleanup();
        req.pause();
        chunks.length = 0;
        rejectBody(new PayloadTooLargeError(maxBodyBytes));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const merged = Buffer.concat(chunks, total);
      resolveBody(new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength).slice());
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectBody(err);
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

async function nodeReqToWebRequest(
  req: IncomingMessage,
  baseOrigin: string,
  maxBodyBytes: number,
): Promise<Request> {
  const method = (req.method ?? "GET").toUpperCase();
  const url = new URL(req.url ?? "/", baseOrigin);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }

  let body: Uint8Array<ArrayBuffer> | undefined;
  if (method !== "GET" && method !== "HEAD") {
    body = await readNodeRequestBody(req, maxBodyBytes);
  }

  return new Request(url, { method, headers, body });
}

async function writeWebResponseToNode(
  webRes: Response,
  res: ServerResponse,
  activeClosers: Set<() => void>,
): Promise<void> {
  const headerObj: Record<string, string> = {};
  webRes.headers.forEach((value, key) => {
    headerObj[key] = value;
  });
  const isEventStream = (webRes.headers.get("content-type") ?? "").includes("text/event-stream");
  if (isEventStream) {
    headerObj["connection"] = "keep-alive";
    headerObj["x-accel-buffering"] = "no";
  }

  res.writeHead(webRes.status, headerObj);

  if (!webRes.body) {
    res.end();
    return;
  }

  if (isEventStream) {
    res.flushHeaders();
  }

  const reader = webRes.body.getReader();
  let cancelled = false;
  const abortStream = () => {
    if (cancelled) return;
    cancelled = true;
    void reader.cancel().catch(() => {});
    if (!res.writableEnded) {
      res.end();
    }
  };
  activeClosers.add(abortStream);
  res.once("close", abortStream);

  try {
    while (!cancelled) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0 && !res.writableEnded) {
        res.write(value);
      }
    }
  } catch {
    // Client disconnected or server shutting down.
  } finally {
    res.off("close", abortStream);
    activeClosers.delete(abortStream);
    if (!res.writableEnded) {
      res.end();
    }
  }
}

/**
 * Start a single-command local agent workspace server:
 * - Opens local durable state (`node:sqlite` WAL or Pi Durable harness bridge)
 * - Mounts the local Git-backed Markdown vault (with traversal protection)
 * - Auto-starts the credential-isolating loopback model proxy with an ephemeral
 *   per-process scoped grant placeholder
 * - Serves `@agent-workspace-kit/core`'s HTTP/SSE API on `127.0.0.1:<port>` or
 *   a Unix domain socket
 */
export async function startLocalWorkspaceServer(
  options: LocalWorkspaceServerOptions,
): Promise<LocalWorkspaceServer> {
  const config = loadWorkspaceConfig(options.workspaceDir, {
    stateDirOverride: options.stateDir,
    env: options.env,
  });

  const maxBodyBytes =
    typeof options.maxBodyBytes === "number" &&
    Number.isFinite(options.maxBodyBytes) &&
    options.maxBodyBytes > 0
      ? Math.floor(options.maxBodyBytes)
      : DEFAULT_MAX_BODY_BYTES;

  const host = options.host ?? "127.0.0.1";
  const socketPath = options.socketPath ? resolve(options.socketPath) : undefined;
  if (!socketPath && !options.allowNonLoopback && !isLoopbackHost(host)) {
    throw new Error(
      `refusing to bind local workspace server to non-loopback host "${host}" without allowNonLoopback: true`,
    );
  }

  const stateDirExisted = existsSync(config.stateDir);
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  if (!stateDirExisted) {
    chmodSync(config.stateDir, 0o700);
  }

  const dbPath = join(config.stateDir, "workspace.sqlite");
  const adapter = new PiDurableRuntimeAdapter({
    dbPath,
    harnessBridge: options.piDurableHarness,
    now: options.now,
  });
  await adapter.start();

  let proxy: ModelProxyServer | undefined;
  let httpServer: Server | undefined;
  const activeClosers = new Set<() => void>();
  const sockets = new Set<Socket>();

  try {
    const readOnlyMounts: Record<string, string> = {};
    if (
      config.agentsDir !== config.vaultDir &&
      !config.agentsDir.startsWith(config.vaultDir + "/") &&
      existsSync(config.agentsDir)
    ) {
      readOnlyMounts["agents"] = config.agentsDir;
    }

    const vault = new FsGitVaultStore(config.vaultDir, {
      autoCommit: options.autoCommit ?? false,
      readOnlyMounts,
    });

    let modelClient: ModelClient;
    if (options.modelClient) {
      modelClient = options.modelClient;
    } else {
      proxy = await startModelProxyServer({
        host: "127.0.0.1",
        port: options.proxyPort ?? 0,
        providers: config.providers,
        env: options.env,
        baseDir: config.workspaceDir,
        upstream: options.upstream,
        fetch: options.fetch,
      });
      const grantToken = proxy.issueGrant({
        workspace: config.workspace,
        policy: config.providerPolicy,
      });
      modelClient = new ModelProxyClient({
        baseUrl: proxy.url,
        grantToken,
        fetch: options.fetch,
      });
    }

    const engine = new WorkspaceEngine({
      workspace: config.workspace,
      runtimeAdapter: adapter.runtimeAdapterName,
      store: adapter.store,
      vault,
      modelClient,
      providerPolicy: config.providerPolicy,
      catchup: config.catchup,
      executeLiveAction: options.executeLiveAction,
      now: options.now,
    });

    // Seed configured initial gates only when no persisted record exists yet,
    // so operator promotions/demotions survive restarts cleanly.
    const existingGates = await engine.gates.listGates();
    const existingKeys = new Set(existingGates.map((g) => gateKey(g.scope, g.action)));
    for (const gateCfg of config.gates) {
      const k = gateKey(gateCfg.scope, gateCfg.action);
      if (!existingKeys.has(k)) {
        await engine.gates.setMode(
          gateCfg.scope,
          gateCfg.action,
          gateCfg.mode,
          "workspace-config",
          gateCfg.reason ?? "configured default",
        );
      }
    }

    const handler = createWorkspaceHandler(engine, {
      authenticate: options.authenticate,
      maxBodyBytes,
    });

    let boundUrl: string | undefined;
    httpServer = createServer((req, res) => {
      const origin = boundUrl ?? "http://localhost";
      void (async () => {
        try {
          const webReq = await nodeReqToWebRequest(req, origin, maxBodyBytes);
          const webRes = await handler(webReq);
          await writeWebResponseToNode(webRes, res, activeClosers);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            if (!res.headersSent) {
              const payload = JSON.stringify({
                error: {
                  code: "payload-too-large",
                  message: err.message,
                },
              });
              res.writeHead(413, {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
                connection: "close",
                "content-length": Buffer.byteLength(payload),
              });
              res.end(payload);
            } else if (!res.writableEnded) {
              res.end();
            }
            return;
          }
          if (!res.headersSent) {
            const payload = JSON.stringify({
              error: {
                code: "internal_error",
                message: err instanceof Error ? err.message : String(err),
              },
            });
            res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
            res.end(payload);
          } else if (!res.writableEnded) {
            res.end();
          }
        }
      })();
    });

    httpServer.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });

    if (socketPath) {
      const socketDir = dirname(socketPath);
      const socketDirExisted = existsSync(socketDir);
      mkdirSync(socketDir, { recursive: true, mode: 0o700 });
      if (!socketDirExisted) {
        chmodSync(socketDir, 0o700);
      }
      unlinkSocketIfPresent(socketPath);
      await new Promise<void>((resolveListen, rejectListen) => {
        httpServer!.once("error", rejectListen);
        httpServer!.listen(socketPath, () => {
          httpServer!.off("error", rejectListen);
          resolveListen();
        });
      });
      chmodSync(socketPath, 0o600);
    } else {
      const port = options.port ?? 8787;
      await new Promise<void>((resolveListen, rejectListen) => {
        httpServer!.once("error", rejectListen);
        httpServer!.listen(port, host, () => {
          httpServer!.off("error", rejectListen);
          resolveListen();
        });
      });
      const addr = httpServer.address() as AddressInfo;
      const hostPart = addr.family === "IPv6" ? `[${addr.address}]` : addr.address;
      boundUrl = `http://${hostPart}:${addr.port}`;
    }

    let closed = false;
    return {
      config,
      engine,
      adapter,
      store: adapter.store,
      vault,
      proxy,
      url: boundUrl,
      socketPath,
      async close(): Promise<void> {
        if (closed) return;
        closed = true;

        for (const closeStream of [...activeClosers]) {
          closeStream();
        }
        for (const socket of [...sockets]) {
          socket.destroy();
        }

        if (httpServer) {
          await new Promise<void>((resolveClose) => {
            httpServer!.close(() => resolveClose());
          });
        }
        if (socketPath) {
          try {
            unlinkSocketIfPresent(socketPath);
          } catch {
            // ignore already-removed or non-socket path during close
          }
        }
        if (proxy) {
          await proxy.close();
        }
        await adapter.close();
      },
    };
  } catch (err) {
    if (proxy) await proxy.close().catch(() => {});
    await adapter.close().catch(() => {});
    throw err;
  }
}
