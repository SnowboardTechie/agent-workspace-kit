import type { DurableStore, ScheduledWakeup } from "@agent-workspace-kit/core";

/**
 * Minimal structural TypeScript interfaces matching Cloudflare Workers &
 * Durable Objects runtime APIs.
 *
 * Kept intentionally lightweight so `@agent-workspace-kit/adapter-cloudflare-do`
 * compiles both alongside `@cloudflare/workers-types` and standalone with zero
 * heavy runtime dependency lock-in.
 */

export interface DoListOptions {
  readonly start?: string;
  readonly startAfter?: string;
  readonly end?: string;
  readonly prefix?: string;
  readonly reverse?: boolean;
  readonly limit?: number;
}

export interface DoTransactionLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(options?: DoListOptions): Promise<Map<string, T>>;
  getAlarm?(): Promise<number | null>;
  setAlarm?(scheduledTime: number | Date): Promise<void>;
  deleteAlarm?(): Promise<void>;
  rollback?(): void;
}

export interface DoStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(options?: DoListOptions): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
  transaction<T>(closure: (txn: DoTransactionLike) => Promise<T>): Promise<T>;
}

export interface DoIdLike {
  toString(): string;
  readonly name?: string;
}

export interface DoStubLike {
  fetch(request: Request): Promise<Response>;
}

export interface DoNamespaceLike<TId extends DoIdLike = DoIdLike> {
  idFromName(name: string): TId;
  get(id: TId): DoStubLike;
}

export interface DoStateLike {
  readonly id: DoIdLike;
  readonly storage: DoStorageLike;
  waitUntil?(promise: Promise<unknown>): void;
  blockConcurrencyWhile?<T>(callback: () => Promise<T>): Promise<T>;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface IdempotencyRecord {
  readonly key: string;
  readonly claimedAt: string;
  readonly metadata?: Record<string, unknown>;
}

export interface CloudflareDurableStoreOptions {
  /** Optional namespace prefix inside Durable Object storage (default `""`). */
  readonly keyPrefix?: string;
  /** Clock provider for deterministic tests (default `() => new Date()`). */
  readonly now?: () => Date;
}

/**
 * Native Cloudflare Durable Objects `DurableStore` implementation.
 *
 * Maps `packages/core` durability directly onto Cloudflare's transactional
 * `DurableObjectStorage` and `setAlarm()`/`deleteAlarm()` APIs — zero Pi
 * Durable dependency required.
 *
 * Storage key namespaces are separated (`kv:`, `idem:`, `wakeup:`) so core KV
 * scans never collide with idempotency claims, wakeups, or `KvOverlayVaultStore`
 * files sharing the same Durable Object storage instance.
 */
export class CloudflareDurableStore implements DurableStore {
  readonly #storage: DoStorageLike;
  readonly #kvPrefix: string;
  readonly #idemPrefix: string;
  readonly #wakeupPrefix: string;
  readonly #now: () => Date;

  constructor(storage: DoStorageLike, options: CloudflareDurableStoreOptions = {}) {
    const base = options.keyPrefix ?? "";
    this.#storage = storage;
    this.#kvPrefix = `${base}kv:`;
    this.#idemPrefix = `${base}idem:`;
    this.#wakeupPrefix = `${base}wakeup:`;
    this.#now = options.now ?? (() => new Date());
  }

  async get<T>(key: string): Promise<T | undefined> {
    return this.#storage.get<T>(`${this.#kvPrefix}${key}`);
  }

  async put<T>(key: string, value: T): Promise<void> {
    await this.#storage.put(`${this.#kvPrefix}${key}`, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.#storage.delete(`${this.#kvPrefix}${key}`);
  }

  async list<T>(
    prefix: string,
  ): Promise<ReadonlyArray<{ readonly key: string; readonly value: T }>> {
    const entries = await this.#storage.list<T>({ prefix: `${this.#kvPrefix}${prefix}` });
    const out: Array<{ readonly key: string; readonly value: T }> = [];
    for (const [fullKey, value] of entries.entries()) {
      out.push({
        key: fullKey.slice(this.#kvPrefix.length),
        value,
      });
    }
    out.sort((a, b) => a.key.localeCompare(b.key));
    return out;
  }

  /**
   * Claim an idempotency key atomically inside a Durable Object storage
   * transaction. Returns `true` only on the first caller.
   */
  async claimIdempotencyKey(
    key: string,
    metadata?: Record<string, unknown>,
  ): Promise<boolean> {
    const fullKey = `${this.#idemPrefix}${key}`;
    return this.#storage.transaction(async (txn) => {
      const existing = await txn.get<IdempotencyRecord>(fullKey);
      if (existing !== undefined) {
        return false;
      }
      const record: IdempotencyRecord = {
        key,
        claimedAt: this.#now().toISOString(),
        metadata,
      };
      await txn.put(fullKey, record);
      return true;
    });
  }

  /**
   * Persist a scheduled wakeup record and ensure the Durable Object alarm is
   * set to the earliest pending wakeup timestamp.
   */
  async scheduleWakeup(wakeup: ScheduledWakeup): Promise<void> {
    const { earliest, appliedInTxn } = await this.#storage.transaction(async (txn) => {
      await txn.put(`${this.#wakeupPrefix}${wakeup.id}`, wakeup);
      return this.#syncAlarmInTxn(txn);
    });
    if (!appliedInTxn) {
      await this.#applyAlarmOnStorage(earliest);
    }
  }

  async listWakeups(): Promise<readonly ScheduledWakeup[]> {
    const entries = await this.#storage.list<ScheduledWakeup>({
      prefix: this.#wakeupPrefix,
    });
    return sortWakeups([...entries.values()]);
  }

  async listDueWakeups(nowMs: number = this.#now().getTime()): Promise<readonly ScheduledWakeup[]> {
    const all = await this.listWakeups();
    return all.filter((w) => w.runAtMs <= nowMs);
  }

  async clearWakeup(id: string): Promise<void> {
    const { earliest, appliedInTxn } = await this.#storage.transaction(async (txn) => {
      await txn.delete(`${this.#wakeupPrefix}${id}`);
      return this.#syncAlarmInTxn(txn);
    });
    if (!appliedInTxn) {
      await this.#applyAlarmOnStorage(earliest);
    }
  }

  /**
   * Reconcile the Durable Object alarm with the earliest stored wakeup.
   * Returns the scheduled alarm timestamp in ms, or `null` when no wakeups remain.
   */
  async syncAlarm(): Promise<number | null> {
    const { earliest, appliedInTxn } = await this.#storage.transaction(async (txn) => {
      return this.#syncAlarmInTxn(txn);
    });
    if (!appliedInTxn) {
      await this.#applyAlarmOnStorage(earliest);
    }
    return earliest;
  }

  async #syncAlarmInTxn(
    txn: DoTransactionLike,
  ): Promise<{ readonly earliest: number | null; readonly appliedInTxn: boolean }> {
    const entries = await txn.list<ScheduledWakeup>({ prefix: this.#wakeupPrefix });
    const sorted = sortWakeups([...entries.values()]);
    const earliest = sorted[0]?.runAtMs ?? null;

    if (txn.setAlarm && txn.deleteAlarm && txn.getAlarm) {
      if (earliest !== null) {
        await txn.setAlarm(earliest);
      } else {
        const current = await txn.getAlarm();
        if (current !== null) {
          await txn.deleteAlarm();
        }
      }
      return { earliest, appliedInTxn: true };
    }

    return { earliest, appliedInTxn: false };
  }

  async #applyAlarmOnStorage(earliest: number | null): Promise<void> {
    if (earliest !== null) {
      await this.#storage.setAlarm(earliest);
    } else {
      const current = await this.#storage.getAlarm();
      if (current !== null) {
        await this.#storage.deleteAlarm();
      }
    }
  }
}

function sortWakeups(wakeups: ScheduledWakeup[]): ScheduledWakeup[] {
  return wakeups.sort((a, b) => a.runAtMs - b.runAtMs || a.id.localeCompare(b.id));
}
