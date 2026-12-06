import type {
  AgentDefinition,
  DurableStore,
  ModelRef,
  ScheduledWakeup,
  ThinkingLevel,
} from "@agent-workspace-kit/core";
import { SqliteDurableStore, type SqliteDurableStoreOptions } from "./sqlite-store.ts";

/**
 * Pi Durable `pi.agent` configuration shape produced from a portable
 * `@agent-workspace-kit/core` `AgentDefinition`.
 */
export interface PiDurableAgentConfig {
  readonly model: ModelRef;
  readonly thinkingLevel: ThinkingLevel;
  readonly instructions: string;
  readonly tools: readonly string[];
  readonly maxTurns: number;
}

/**
 * Convert a portable plain-file `AgentDefinition` into Pi Durable's
 * per-conversation `pi.agent` configuration payload (with skills folded into
 * the agent's instructions section).
 */
export function toPiDurableAgentConfig(agent: AgentDefinition): PiDurableAgentConfig {
  const skillSection =
    agent.skills.length > 0
      ? "\n\n## Skills\n\n" +
        agent.skills
          .map((s) => `### ${s.name}\n${s.description ? `${s.description}\n\n` : ""}${s.content}`)
          .join("\n\n")
      : "";
  return {
    model: { ...agent.model },
    thinkingLevel: agent.thinkingLevel,
    instructions: `${agent.instructions}${skillSection}`,
    tools: [...agent.tools],
    maxTurns: agent.maxTurns,
  };
}

/**
 * Structural transaction interface matching a Pi Durable atomic document commit.
 */
export interface PiDurableDocStoreTx {
  getDoc<T>(docName: string): Promise<T | undefined> | T | undefined;
  setDoc<T>(docName: string, value: T): Promise<void> | void;
}

/**
 * Structural harness bridge contract for `@earendil-works/pi-durable`.
 *
 * Applications that install `@earendil-works/pi-durable` can bind their open
 * Harness (backed by Pi Durable's SQLite storage, documents, tasks, and
 * `sleepUntil` wakeups) through this lightweight bridge while keeping
 * `@agent-workspace-kit/adapter-local` zero-native-compile by default.
 */
export interface PiDurableHarnessBridge {
  /** Resume scheduled tasks after opening storage (maps to `harness.resume()`). */
  resume(): Promise<void>;
  /**
   * Perform an atomic commit against Pi Durable's typed documents
   * (maps to `harness.commit(...)` / `defineDoc`).
   */
  commit<R>(fn: (tx: PiDurableDocStoreTx) => Promise<R> | R): Promise<R>;
  /**
   * Optional hook invoked whenever a durable wakeup is scheduled (maps to a
   * sleeping Pi Durable task using `runtime.sleepUntil(runAtMs)`).
   */
  onWakeupScheduled?(wakeup: ScheduledWakeup): Promise<void>;
  /** Optional hook invoked when a scheduled wakeup is cleared. */
  onWakeupCleared?(id: string): Promise<void>;
  /**
   * Graceful shutdown (maps to `harness.close()`, returning in-flight work to
   * `pending` uncounted rather than treating shutdown as a crash).
   */
  close(): Promise<void>;
}

export interface PiDurableAvailability {
  readonly installed: boolean;
  readonly packageName: string;
}

/**
 * Probe whether optional peer `@earendil-works/pi-durable` is resolvable in
 * the current Node environment without requiring it at install time.
 */
export async function detectPiDurablePackage(): Promise<PiDurableAvailability> {
  const packageName = "@earendil-works/pi-durable";
  try {
    await import(packageName);
    return { installed: true, packageName };
  } catch {
    return { installed: false, packageName };
  }
}

interface WorkspaceStateDoc {
  readonly kv: Record<string, string>;
  readonly idempotency: Record<string, { readonly at: string; readonly metadata?: Record<string, unknown> }>;
  readonly wakeups: Record<string, ScheduledWakeup>;
}

const DEFAULT_STATE_DOC_NAME = "agent-workspace-kit.state";

function emptyStateDoc(): WorkspaceStateDoc {
  return { kv: {}, idempotency: {}, wakeups: {} };
}

/**
 * `DurableStore` implementation layered over a `PiDurableHarnessBridge` atomic
 * document commit loop.
 */
class PiDurableBridgeStore implements DurableStore {
  readonly #bridge: PiDurableHarnessBridge;
  readonly #docName: string;
  readonly #now: () => Date;

  constructor(
    bridge: PiDurableHarnessBridge,
    docName: string,
    now: () => Date,
  ) {
    this.#bridge = bridge;
    this.#docName = docName;
    this.#now = now;
  }

  async #readDoc(): Promise<WorkspaceStateDoc> {
    return this.#bridge.commit(async (tx) => {
      return (await tx.getDoc<WorkspaceStateDoc>(this.#docName)) ?? emptyStateDoc();
    });
  }

  async get<T>(key: string): Promise<T | undefined> {
    const doc = await this.#readDoc();
    if (!Object.hasOwn(doc.kv, key)) return undefined;
    const raw = doc.kv[key];
    return raw === undefined ? undefined : (JSON.parse(raw) as T);
  }

  async put<T>(key: string, value: T): Promise<void> {
    await this.#bridge.commit(async (tx) => {
      const doc = (await tx.getDoc<WorkspaceStateDoc>(this.#docName)) ?? emptyStateDoc();
      await tx.setDoc<WorkspaceStateDoc>(this.#docName, {
        ...doc,
        kv: { ...doc.kv, [key]: JSON.stringify(value) },
      });
    });
  }

  async delete(key: string): Promise<boolean> {
    return this.#bridge.commit(async (tx) => {
      const doc = (await tx.getDoc<WorkspaceStateDoc>(this.#docName)) ?? emptyStateDoc();
      if (!Object.hasOwn(doc.kv, key)) return false;
      const nextKv = { ...doc.kv };
      delete nextKv[key];
      await tx.setDoc<WorkspaceStateDoc>(this.#docName, { ...doc, kv: nextKv });
      return true;
    });
  }

  async list<T>(
    prefix: string,
  ): Promise<ReadonlyArray<{ readonly key: string; readonly value: T }>> {
    const doc = await this.#readDoc();
    const out: Array<{ readonly key: string; readonly value: T }> = [];
    for (const [key, raw] of Object.entries(doc.kv)) {
      if (key.startsWith(prefix)) {
        out.push({ key, value: JSON.parse(raw) as T });
      }
    }
    out.sort((a, b) => a.key.localeCompare(b.key));
    return out;
  }

  async claimIdempotencyKey(
    key: string,
    metadata?: Record<string, unknown>,
  ): Promise<boolean> {
    return this.#bridge.commit(async (tx) => {
      const doc = (await tx.getDoc<WorkspaceStateDoc>(this.#docName)) ?? emptyStateDoc();
      if (Object.hasOwn(doc.idempotency, key)) return false;
      await tx.setDoc<WorkspaceStateDoc>(this.#docName, {
        ...doc,
        idempotency: {
          ...doc.idempotency,
          [key]: { at: this.#now().toISOString(), metadata },
        },
      });
      return true;
    });
  }

  async scheduleWakeup(wakeup: ScheduledWakeup): Promise<void> {
    await this.#bridge.commit(async (tx) => {
      const doc = (await tx.getDoc<WorkspaceStateDoc>(this.#docName)) ?? emptyStateDoc();
      await tx.setDoc<WorkspaceStateDoc>(this.#docName, {
        ...doc,
        wakeups: { ...doc.wakeups, [wakeup.id]: wakeup },
      });
    });
    if (this.#bridge.onWakeupScheduled) {
      await this.#bridge.onWakeupScheduled(wakeup);
    }
  }

  async listWakeups(): Promise<readonly ScheduledWakeup[]> {
    const doc = await this.#readDoc();
    return Object.values(doc.wakeups).sort((a, b) => a.runAtMs - b.runAtMs);
  }

  async clearWakeup(id: string): Promise<void> {
    await this.#bridge.commit(async (tx) => {
      const doc = (await tx.getDoc<WorkspaceStateDoc>(this.#docName)) ?? emptyStateDoc();
      if (!Object.hasOwn(doc.wakeups, id)) return;
      const nextWakeups = { ...doc.wakeups };
      delete nextWakeups[id];
      await tx.setDoc<WorkspaceStateDoc>(this.#docName, { ...doc, wakeups: nextWakeups });
    });
    if (this.#bridge.onWakeupCleared) {
      await this.#bridge.onWakeupCleared(id);
    }
  }
}

export interface PiDurableRuntimeAdapterOptions {
  /** Path to SQLite database file (or `":memory:"`) when running standalone `node:sqlite`. */
  readonly dbPath?: string;
  /** Optional Pi Durable harness bridge. When provided, runs in `"pi-durable"` mode. */
  readonly harnessBridge?: PiDurableHarnessBridge;
  /** Document name used inside the Pi Durable harness bridge (default `"agent-workspace-kit.state"`). */
  readonly stateDocName?: string;
  /** Optional clock override. */
  readonly now?: () => Date;
  /** Additional SQLite options for standalone mode. */
  readonly sqliteOptions?: SqliteDurableStoreOptions;
}

/**
 * Local runtime adapter unifying zero-native-compile `node:sqlite` (WAL) with
 * a pluggable `@earendil-works/pi-durable` Harness bridge.
 */
export class PiDurableRuntimeAdapter {
  readonly mode: "pi-durable" | "sqlite";
  readonly runtimeAdapterName: string;
  readonly store: DurableStore;
  readonly #sqlite?: SqliteDurableStore;
  readonly #bridge?: PiDurableHarnessBridge;
  #started = false;
  #closed = false;

  constructor(options: PiDurableRuntimeAdapterOptions = {}) {
    const now = options.now ?? (() => new Date());
    if (options.harnessBridge) {
      this.mode = "pi-durable";
      this.runtimeAdapterName = "local-pi-durable";
      this.#bridge = options.harnessBridge;
      this.store = new PiDurableBridgeStore(
        options.harnessBridge,
        options.stateDocName ?? DEFAULT_STATE_DOC_NAME,
        now,
      );
    } else {
      const dbPath = options.dbPath ?? ":memory:";
      this.mode = "sqlite";
      this.runtimeAdapterName = "local-sqlite";
      this.#sqlite = new SqliteDurableStore(dbPath, {
        ...options.sqliteOptions,
        now,
      });
      this.store = this.#sqlite;
    }
  }

  get sqliteStore(): SqliteDurableStore | undefined {
    return this.#sqlite;
  }

  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    if (this.#bridge) {
      await this.#bridge.resume();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#bridge) {
      await this.#bridge.close();
    }
    if (this.#sqlite) {
      this.#sqlite.close();
    }
  }
}
