import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { DurableStore, ScheduledWakeup } from "@agent-workspace-kit/core";

export interface SqliteDurableStoreOptions {
  /** Optional clock override for deterministic tests. */
  readonly now?: () => Date;
  /** SQLite busy timeout in milliseconds (default 5000). */
  readonly busyTimeoutMs?: number;
}

/**
 * Zero-native-addon durable store backed by Node's built-in `node:sqlite`
 * (`DatabaseSync`) in WAL mode with `synchronous = FULL`.
 *
 * Persists workspace items, gates, feed entries, atomic idempotency claims,
 * and scheduled wakeups cleanly across process restarts and laptop sleep/wake.
 */
export class SqliteDurableStore implements DurableStore {
  readonly dbPath: string;
  readonly #db: DatabaseSync;
  readonly #now: () => Date;
  readonly #stmtGet: StatementSync;
  readonly #stmtPut: StatementSync;
  readonly #stmtDelete: StatementSync;
  readonly #stmtListAll: StatementSync;
  readonly #stmtListPrefix: StatementSync;
  readonly #stmtClaim: StatementSync;
  readonly #stmtUpsertWakeup: StatementSync;
  readonly #stmtListWakeups: StatementSync;
  readonly #stmtClearWakeup: StatementSync;
  #closed = false;

  constructor(dbPath: string, options: SqliteDurableStoreOptions = {}) {
    this.dbPath = dbPath;
    this.#now = options.now ?? (() => new Date());

    if (dbPath !== ":memory:") {
      const parentDir = dirname(dbPath);
      const existed = existsSync(parentDir);
      mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      if (!existed) {
        chmodSync(parentDir, 0o700);
      }
    }

    this.#db = new DatabaseSync(dbPath);
    const rawBusyMs = options.busyTimeoutMs ?? 5000;
    const busyMs =
      typeof rawBusyMs === "number" && Number.isFinite(rawBusyMs)
        ? Math.max(0, Math.floor(rawBusyMs))
        : 5000;
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = ${busyMs};
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        key TEXT PRIMARY KEY,
        metadata TEXT,
        claimed_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS wakeups (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        run_at_ms INTEGER NOT NULL,
        payload TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_wakeups_run_at ON wakeups (run_at_ms ASC, id ASC);
    `);

    if (dbPath !== ":memory:") {
      chmodSync(dbPath, 0o600);
      for (const suffix of ["-wal", "-shm"]) {
        const sidecar = `${dbPath}${suffix}`;
        if (existsSync(sidecar)) {
          try {
            chmodSync(sidecar, 0o600);
          } catch {
            // Sidecar may be transient on some platforms.
          }
        }
      }
    }

    this.#stmtGet = this.#db.prepare("SELECT value FROM kv WHERE key = ?");
    this.#stmtPut = this.#db.prepare(
      "INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    );
    this.#stmtDelete = this.#db.prepare("DELETE FROM kv WHERE key = ?");
    this.#stmtListAll = this.#db.prepare("SELECT key, value FROM kv ORDER BY key ASC");
    this.#stmtListPrefix = this.#db.prepare(
      "SELECT key, value FROM kv WHERE substr(key, 1, length(?)) = ? ORDER BY key ASC",
    );
    this.#stmtClaim = this.#db.prepare(
      "INSERT OR IGNORE INTO idempotency_keys (key, metadata, claimed_at) VALUES (?, ?, ?)",
    );
    this.#stmtUpsertWakeup = this.#db.prepare(
      "INSERT INTO wakeups (id, kind, run_at_ms, payload) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, run_at_ms = excluded.run_at_ms, payload = excluded.payload",
    );
    this.#stmtListWakeups = this.#db.prepare(
      "SELECT id, kind, run_at_ms, payload FROM wakeups ORDER BY run_at_ms ASC, id ASC",
    );
    this.#stmtClearWakeup = this.#db.prepare("DELETE FROM wakeups WHERE id = ?");
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  /**
   * Returns the active SQLite journal mode (e.g. `"wal"` for file-backed stores).
   */
  journalMode(): string {
    this.#assertOpen();
    const row = this.#db.prepare("PRAGMA journal_mode").get() as
      | { journal_mode?: unknown }
      | undefined;
    return typeof row?.journal_mode === "string" ? row.journal_mode.toLowerCase() : "";
  }

  async get<T>(key: string): Promise<T | undefined> {
    this.#assertOpen();
    const row = this.#stmtGet.get(key) as { value?: unknown } | undefined;
    if (!row || typeof row.value !== "string") return undefined;
    return JSON.parse(row.value) as T;
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.#assertOpen();
    this.#stmtPut.run(key, JSON.stringify(value), this.#now().toISOString());
  }

  async delete(key: string): Promise<boolean> {
    this.#assertOpen();
    const res = this.#stmtDelete.run(key);
    return Number(res.changes) > 0;
  }

  async list<T>(
    prefix: string,
  ): Promise<ReadonlyArray<{ readonly key: string; readonly value: T }>> {
    this.#assertOpen();
    const rows = (
      prefix === "" ? this.#stmtListAll.all() : this.#stmtListPrefix.all(prefix, prefix)
    ) as Array<{ key: string; value: string }>;
    return rows.map((row) => ({
      key: row.key,
      value: JSON.parse(row.value) as T,
    }));
  }

  async claimIdempotencyKey(
    key: string,
    metadata?: Record<string, unknown>,
  ): Promise<boolean> {
    this.#assertOpen();
    const res = this.#stmtClaim.run(
      key,
      metadata ? JSON.stringify(metadata) : null,
      this.#now().toISOString(),
    );
    return Number(res.changes) === 1;
  }

  async scheduleWakeup(wakeup: ScheduledWakeup): Promise<void> {
    this.#assertOpen();
    this.#stmtUpsertWakeup.run(
      wakeup.id,
      wakeup.kind,
      Math.floor(wakeup.runAtMs),
      JSON.stringify(wakeup.payload),
    );
  }

  async listWakeups(): Promise<readonly ScheduledWakeup[]> {
    this.#assertOpen();
    const rows = this.#stmtListWakeups.all() as Array<{
      id: string;
      kind: string;
      run_at_ms: number;
      payload: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      runAtMs: Number(row.run_at_ms),
      payload: JSON.parse(row.payload) as Record<string, unknown>,
    }));
  }

  async clearWakeup(id: string): Promise<void> {
    this.#assertOpen();
    this.#stmtClearWakeup.run(id);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new Error(`SqliteDurableStore (${this.dbPath}) is already closed`);
    }
  }
}
