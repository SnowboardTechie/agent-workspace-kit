import type { ModelRef, ScheduledWakeup, TokenUsage, WorkspaceEventEnvelope } from "./types.ts";

/**
 * Abstract durable runtime/storage seam.
 *
 * Implemented locally by `@agent-workspace-kit/adapter-local` (Pi Durable +
 * SQLite) and in the cloud by `@agent-workspace-kit/adapter-cloudflare-do`
 * (native Cloudflare Durable Object transactional storage + alarms).
 */
export interface DurableStore {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T>(prefix: string): Promise<ReadonlyArray<{ readonly key: string; readonly value: T }>>;
  /**
   * Claim an idempotency key atomically. Returns `true` only on the first
   * caller to claim `key`; subsequent callers receive `false`.
   */
  claimIdempotencyKey(key: string, metadata?: Record<string, unknown>): Promise<boolean>;
  /**
   * Persist a scheduled wakeup (maps to Pi Durable `sleepUntil` / timer locally
   * or `ctx.storage.setAlarm()` on Cloudflare Durable Objects).
   */
  scheduleWakeup(wakeup: ScheduledWakeup): Promise<void>;
  listWakeups(): Promise<readonly ScheduledWakeup[]>;
  clearWakeup(id: string): Promise<void>;
}

/**
 * Abstract Git-backed Markdown workspace vault seam.
 * Local adapters read/write the checkout on disk; cloud adapters speak Git APIs.
 */
export interface VaultStore {
  readFile(relPath: string): Promise<string | undefined>;
  writeFile(relPath: string, content: string, commitMessage?: string): Promise<void>;
  listFiles(prefix?: string): Promise<readonly string[]>;
}

/**
 * Abstract tool execution seam (`ExecutionEnv` / capability boundary).
 * Core workflows never assume local `bash` or filesystem access.
 */
export interface ToolInvocationResult {
  readonly ok: boolean;
  readonly output: string;
  readonly error?: string;
  readonly usage?: TokenUsage;
}

export interface ToolEnv {
  listTools(): Promise<readonly string[]>;
  invokeTool(name: string, args: Record<string, unknown>): Promise<ToolInvocationResult>;
}

/**
 * Abstract model client seam.
 * By design, implementations route requests through a credential-isolating
 * model proxy (locally) or trusted Worker/DO secret boundary (on Cloudflare)
 * and enforce workspace `ProviderPolicy`.
 */
export interface ModelCompletionRequest {
  readonly model: ModelRef;
  readonly system: string;
  readonly prompt: string;
  readonly maxTokens?: number;
  readonly agentName: string;
  readonly taskKey: string;
}

export interface ModelCompletionResponse {
  readonly text: string;
  readonly model: ModelRef;
  readonly usage: TokenUsage;
}

export interface ModelClient {
  complete(req: ModelCompletionRequest): Promise<ModelCompletionResponse>;
}

/**
 * Lightweight event bus for live SSE updates and audit feeds.
 */
export type WorkspaceEventListener = (event: WorkspaceEventEnvelope) => void;

export interface WorkspaceEventBus {
  publish(type: WorkspaceEventEnvelope["type"], payload: unknown): WorkspaceEventEnvelope;
  subscribe(listener: WorkspaceEventListener): () => void;
  latestSeq(): number;
}

export class MemoryEventBus implements WorkspaceEventBus {
  #seq = 0;
  #listeners = new Set<WorkspaceEventListener>();
  readonly #now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.#now = now;
  }

  publish(type: WorkspaceEventEnvelope["type"], payload: unknown): WorkspaceEventEnvelope {
    this.#seq += 1;
    const envelope: WorkspaceEventEnvelope = {
      seq: this.#seq,
      at: this.#now().toISOString(),
      type,
      payload,
    };
    for (const listener of this.#listeners) {
      try {
        listener(envelope);
      } catch {
        // Never allow one disconnected SSE listener to break workspace commits.
      }
    }
    return envelope;
  }

  subscribe(listener: WorkspaceEventListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  latestSeq(): number {
    return this.#seq;
  }
}

/**
 * Deterministic in-memory DurableStore for core unit tests and local dry runs.
 */
export class InMemoryDurableStore implements DurableStore {
  readonly #kv = new Map<string, string>();
  readonly #idempotency = new Set<string>();
  readonly #wakeups = new Map<string, ScheduledWakeup>();

  async get<T>(key: string): Promise<T | undefined> {
    const raw = this.#kv.get(key);
    return raw === undefined ? undefined : (JSON.parse(raw) as T);
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.#kv.set(key, JSON.stringify(value));
  }

  async delete(key: string): Promise<boolean> {
    return this.#kv.delete(key);
  }

  async list<T>(prefix: string): Promise<ReadonlyArray<{ readonly key: string; readonly value: T }>> {
    const out: Array<{ readonly key: string; readonly value: T }> = [];
    for (const [key, raw] of this.#kv.entries()) {
      if (key.startsWith(prefix)) {
        out.push({ key, value: JSON.parse(raw) as T });
      }
    }
    out.sort((a, b) => a.key.localeCompare(b.key));
    return out;
  }

  async claimIdempotencyKey(key: string): Promise<boolean> {
    if (this.#idempotency.has(key)) return false;
    this.#idempotency.add(key);
    return true;
  }

  async scheduleWakeup(wakeup: ScheduledWakeup): Promise<void> {
    this.#wakeups.set(wakeup.id, wakeup);
  }

  async listWakeups(): Promise<readonly ScheduledWakeup[]> {
    return [...this.#wakeups.values()].sort((a, b) => a.runAtMs - b.runAtMs);
  }

  async clearWakeup(id: string): Promise<void> {
    this.#wakeups.delete(id);
  }
}

/**
 * In-memory VaultStore for tests and preview runs.
 */
export class InMemoryVaultStore implements VaultStore {
  readonly #files = new Map<string, string>();

  constructor(initial: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.#files.set(normalizeVaultPath(k), v);
    }
  }

  async readFile(relPath: string): Promise<string | undefined> {
    return this.#files.get(normalizeVaultPath(relPath));
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    this.#files.set(normalizeVaultPath(relPath), content);
  }

  async listFiles(prefix = ""): Promise<readonly string[]> {
    const normPrefix = prefix === "" ? "" : normalizeVaultPath(prefix);
    return [...this.#files.keys()]
      .filter((k) => normPrefix === "" || k === normPrefix || k.startsWith(`${normPrefix}/`))
      .sort();
  }
}

export function normalizeVaultPath(raw: string): string {
  if (raw.includes("\0")) {
    throw new Error("vault path contains null byte");
  }
  const cleaned = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = cleaned.split("/").filter((p) => p.length > 0 && p !== ".");
  if (parts.some((p) => p === "..")) {
    throw new Error(`vault path escapes root: ${raw}`);
  }
  return parts.join("/");
}
