import { assertProviderAllowed, loadAgentFolder } from "./agent-folder.ts";
import { GateController } from "./gates.ts";
import { MemoryEventBus, type DurableStore, type ModelClient, type VaultStore, type WorkspaceEventBus } from "./runtime.ts";
import type {
  AgentDefinition,
  FeedEvent,
  FeedLevel,
  GateMode,
  GateRecord,
  ProviderPolicy,
  TokenUsage,
  UsageTotals,
  VerdictValue,
  WorkspaceItem,
  WorkspaceStatus,
} from "./types.ts";

const ITEM_PREFIX = "item:";
const FEED_KEY = "meta:feed";
const META_KEY = "meta:workspace";
const MAX_FEED_EVENTS = 250;

export interface WorkspaceMeta {
  readonly paused: boolean;
  readonly pauseReason?: string;
  readonly lastPollAt?: string;
}

export interface IncomingWorkItem {
  /** Deterministic idempotency key (e.g. `owner/repo#42@<head-sha>`). */
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly sourceUrl?: string;
  readonly promptInput: string;
  readonly agentDir: string;
  readonly proposedAction?: {
    readonly scope: string;
    readonly action: string;
    readonly summary: string;
    readonly payload: Record<string, unknown>;
  };
}

export interface WakeCatchupOptions {
  /** Maximum new items admitted in a single wake/poll cycle (prevents weekend catch-up storms). */
  readonly maxAdmitPerCycle: number;
  /** Maximum items processed concurrently in one drain call. */
  readonly maxConcurrency: number;
}

export interface WorkspaceEngineConfig {
  readonly workspace: string;
  readonly runtimeAdapter: string;
  readonly store: DurableStore;
  readonly vault: VaultStore;
  readonly modelClient: ModelClient;
  readonly providerPolicy: ProviderPolicy;
  readonly events?: WorkspaceEventBus;
  readonly now?: () => Date;
  readonly catchup?: Partial<WakeCatchupOptions>;
  /** Optional external write executor called ONLY when the matching gate is `"live"`. */
  readonly executeLiveAction?: (
    scope: string,
    action: string,
    payload: Record<string, unknown>,
  ) => Promise<void>;
}

/**
 * Runtime-agnostic workspace coordinator.
 *
 * Works identically inside a MacBook Pro local adapter (Pi Durable + SQLite)
 * or a Cloudflare Durable Object (`DurableObject` + alarms).
 */
export class WorkspaceEngine {
  readonly workspace: string;
  readonly runtimeAdapter: string;
  readonly store: DurableStore;
  readonly vault: VaultStore;
  readonly gates: GateController;
  readonly events: WorkspaceEventBus;
  readonly providerPolicy: ProviderPolicy;
  readonly #modelClient: ModelClient;
  readonly #now: () => Date;
  readonly #catchup: WakeCatchupOptions;
  readonly #executeLiveAction?: WorkspaceEngineConfig["executeLiveAction"];
  readonly #inFlight = new Set<string>();

  constructor(config: WorkspaceEngineConfig) {
    this.workspace = config.workspace;
    this.runtimeAdapter = config.runtimeAdapter;
    this.store = config.store;
    this.vault = config.vault;
    this.providerPolicy = config.providerPolicy;
    this.#modelClient = config.modelClient;
    this.#now = config.now ?? (() => new Date());
    this.events = config.events ?? new MemoryEventBus(this.#now);
    this.gates = new GateController(this.store, { now: this.#now });
    this.#catchup = {
      maxAdmitPerCycle: Math.max(1, config.catchup?.maxAdmitPerCycle ?? 5),
      maxConcurrency: Math.max(1, config.catchup?.maxConcurrency ?? 2),
    };
    this.#executeLiveAction = config.executeLiveAction;
  }

  async #meta(): Promise<WorkspaceMeta> {
    return (await this.store.get<WorkspaceMeta>(META_KEY)) ?? { paused: false };
  }

  async setPaused(paused: boolean, reason?: string): Promise<WorkspaceMeta> {
    const current = await this.#meta();
    const next: WorkspaceMeta = {
      ...current,
      paused,
      pauseReason: paused ? reason ?? "paused by operator" : undefined,
    };
    await this.store.put(META_KEY, next);
    await this.appendFeed(
      paused ? "attention" : "info",
      paused ? "workspace.paused" : "workspace.resumed",
      paused ? `Workspace paused: ${next.pauseReason}` : "Workspace resumed",
    );
    this.events.publish("status.updated", await this.status());
    return next;
  }

  async appendFeed(
    level: FeedLevel,
    kind: string,
    summary: string,
    extra: { itemId?: string; detail?: string } = {},
  ): Promise<FeedEvent> {
    const existing = (await this.store.get<FeedEvent[]>(FEED_KEY)) ?? [];
    const seq = (existing[existing.length - 1]?.seq ?? 0) + 1;
    const entry: FeedEvent = {
      seq,
      at: this.#now().toISOString(),
      level,
      kind,
      summary,
      itemId: extra.itemId,
      detail: extra.detail,
    };
    const bounded = [...existing, entry].slice(-MAX_FEED_EVENTS);
    await this.store.put(FEED_KEY, bounded);
    this.events.publish("feed.appended", entry);
    return entry;
  }

  async listFeed(limit = 50): Promise<readonly FeedEvent[]> {
    const clamped = Math.max(1, Math.min(MAX_FEED_EVENTS, Math.floor(limit)));
    const existing = (await this.store.get<FeedEvent[]>(FEED_KEY)) ?? [];
    return existing.slice(-clamped).reverse();
  }

  async listItems(): Promise<readonly WorkspaceItem[]> {
    const rows = await this.store.list<WorkspaceItem>(ITEM_PREFIX);
    return rows
      .map((r) => r.value)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getItem(id: string): Promise<WorkspaceItem | undefined> {
    return this.store.get<WorkspaceItem>(`${ITEM_PREFIX}${id}`);
  }

  /**
   * Admit a batch of polled items with idempotency and a strict per-cycle
   * catch-up cap (protects laptops waking from sleep and cloud polls after outages).
   */
  async admitPolledBatch(
    incoming: readonly IncomingWorkItem[],
  ): Promise<{
    readonly admitted: readonly WorkspaceItem[];
    readonly deferredCount: number;
    readonly duplicateCount: number;
    readonly skippedPaused: boolean;
  }> {
    const meta = await this.#meta();
    const now = this.#now().toISOString();
    await this.store.put(META_KEY, { ...meta, lastPollAt: now });

    if (meta.paused) {
      return { admitted: [], deferredCount: incoming.length, duplicateCount: 0, skippedPaused: true };
    }

    const admitted: WorkspaceItem[] = [];
    let duplicateCount = 0;
    let deferredCount = 0;

    for (const candidate of incoming) {
      const existing = await this.getItem(candidate.id);
      if (existing) {
        duplicateCount += 1;
        continue;
      }
      if (admitted.length >= this.#catchup.maxAdmitPerCycle) {
        deferredCount += 1;
        continue;
      }
      const claimed = await this.store.claimIdempotencyKey(`admit:${candidate.id}`, {
        at: now,
      });
      if (!claimed) {
        duplicateCount += 1;
        continue;
      }

      const item: WorkspaceItem = {
        id: candidate.id,
        kind: candidate.kind,
        title: candidate.title,
        subtitle: candidate.subtitle,
        state: "queued",
        sourceUrl: candidate.sourceUrl,
        createdAt: now,
        updatedAt: now,
      };
      await this.store.put(`${ITEM_PREFIX}${item.id}`, item);
      await this.store.put(`input:${item.id}`, candidate);
      this.events.publish("item.updated", item);
      admitted.push(item);
    }

    if (admitted.length > 0 || deferredCount > 0) {
      await this.appendFeed(
        deferredCount > 0 ? "attention" : "info",
        "poll.batch",
        `Poll admitted ${admitted.length} item(s)${deferredCount > 0 ? ` (${deferredCount} deferred by wake catch-up cap)` : ""}`,
      );
    }
    return { admitted, deferredCount, duplicateCount, skippedPaused: false };
  }

  /**
   * Process queued items up to `maxConcurrency`, loading the agent folder,
   * enforcing `ProviderPolicy`, calling the proxied `ModelClient`, writing a
   * Markdown draft to the vault, and applying shadow-mode write gates.
   */
  async processQueued(): Promise<readonly WorkspaceItem[]> {
    const meta = await this.#meta();
    if (meta.paused) return [];

    const all = await this.listItems();
    const candidates = all.filter((i) => i.state === "queued" && !this.#inFlight.has(i.id));
    const toRun: WorkspaceItem[] = [];

    for (const item of candidates) {
      if (toRun.length >= this.#catchup.maxConcurrency) break;
      if (this.#inFlight.size >= this.#catchup.maxConcurrency) break;
      if (this.#inFlight.has(item.id)) continue;

      this.#inFlight.add(item.id);
      let claimed = false;
      try {
        claimed = await this.store.claimIdempotencyKey(`run:${item.id}`, {
          at: this.#now().toISOString(),
        });
      } catch (err) {
        this.#inFlight.delete(item.id);
        throw err;
      }
      if (!claimed) {
        this.#inFlight.delete(item.id);
        continue;
      }

      let latest: WorkspaceItem | undefined;
      try {
        latest = await this.getItem(item.id);
      } catch (err) {
        this.#inFlight.delete(item.id);
        throw err;
      }
      if (!latest || latest.state !== "queued") {
        this.#inFlight.delete(item.id);
        continue;
      }

      toRun.push(latest);
    }

    const results = await Promise.all(
      toRun.map(async (item) => {
        try {
          return await this.#runOne(item);
        } finally {
          this.#inFlight.delete(item.id);
        }
      }),
    );
    return results;
  }

  async #runOne(item: WorkspaceItem): Promise<WorkspaceItem> {
    const input = await this.store.get<IncomingWorkItem>(`input:${item.id}`);
    if (!input) {
      return this.#failItem(item, "missing persisted task input");
    }

    const running: WorkspaceItem = {
      ...item,
      state: "running",
      updatedAt: this.#now().toISOString(),
    };
    await this.store.put(`${ITEM_PREFIX}${item.id}`, running);
    this.events.publish("item.updated", running);

    let agent: AgentDefinition;
    try {
      agent = await loadAgentFolder(this.vault, input.agentDir, this.providerPolicy);
      assertProviderAllowed(agent.model, this.providerPolicy);
    } catch (err) {
      return this.#failItem(
        running,
        err instanceof Error ? err.message : String(err),
      );
    }

    const skillBlock =
      agent.skills.length > 0
        ? "\n\n## Skills\n\n" +
          agent.skills
            .map((s) => `### ${s.name}\n${s.description ? `${s.description}\n\n` : ""}${s.content}`)
            .join("\n\n")
        : "";

    try {
      const response = await this.#modelClient.complete({
        model: agent.model,
        system: `${agent.instructions}${skillBlock}`,
        prompt: input.promptInput,
        agentName: agent.name,
        taskKey: item.id,
      });

      const vaultPath = `drafts/${safeDraftSlug(item.id)}.md`;
      await this.vault.writeFile(
        vaultPath,
        response.text,
        `workspace(${this.workspace}): save draft for ${item.id}`,
      );

      let proposedAction = item.proposedAction;
      if (input.proposedAction) {
        const decision = await this.gates.evaluate(
          input.proposedAction.scope,
          input.proposedAction.action,
        );
        if (decision.allowLiveWrite && this.#executeLiveAction) {
          await this.#executeLiveAction(
            input.proposedAction.scope,
            input.proposedAction.action,
            input.proposedAction.payload,
          );
          proposedAction = {
            ...input.proposedAction,
            executed: true,
          };
        } else {
          proposedAction = {
            ...input.proposedAction,
            executed: false,
            shadowReason: decision.reason,
          };
        }
      }

      const completed: WorkspaceItem = {
        ...running,
        state: "needs_review",
        vaultPath,
        draftMarkdown: response.text,
        proposedAction,
        agentName: agent.name,
        model: response.model,
        usage: response.usage,
        updatedAt: this.#now().toISOString(),
      };
      await this.store.put(`${ITEM_PREFIX}${item.id}`, completed);
      this.events.publish("item.updated", completed);
      await this.appendFeed("attention", "draft.ready", `Draft ready for ${item.title}`, {
        itemId: item.id,
        detail: proposedAction && !proposedAction.executed ? proposedAction.shadowReason : undefined,
      });
      return completed;
    } catch (err) {
      return this.#failItem(
        running,
        err instanceof Error ? err.message : String(err),
        agent,
      );
    }
  }

  async #failItem(
    item: WorkspaceItem,
    error: string,
    agent?: AgentDefinition,
  ): Promise<WorkspaceItem> {
    const failed: WorkspaceItem = {
      ...item,
      state: "failed",
      agentName: agent?.name ?? item.agentName,
      model: agent?.model ?? item.model,
      error,
      updatedAt: this.#now().toISOString(),
    };
    await this.store.put(`${ITEM_PREFIX}${item.id}`, failed);
    this.events.publish("item.updated", failed);
    await this.appendFeed("error", "item.failed", `Failed ${item.title}: ${error}`, {
      itemId: item.id,
    });
    return failed;
  }

  async submitVerdict(
    itemId: string,
    value: VerdictValue,
    by: string,
    note?: string,
  ): Promise<WorkspaceItem | undefined> {
    const existing = await this.getItem(itemId);
    if (!existing) return undefined;

    const now = this.#now().toISOString();
    const nextState =
      value === "approve" ? "approved" : value === "reject" ? "rejected" : "needs_review";
    const updated: WorkspaceItem = {
      ...existing,
      state: nextState,
      verdict: value === "clear" ? undefined : { value, by, at: now, note },
      updatedAt: now,
    };
    await this.store.put(`${ITEM_PREFIX}${itemId}`, updated);
    this.events.publish("item.updated", updated);

    if (existing.proposedAction) {
      const gate = await this.gates.recordVerdict(
        existing.proposedAction.scope,
        existing.proposedAction.action,
        value,
        by,
        note,
      );
      this.events.publish("gate.updated", gate);
    }

    await this.appendFeed("info", "item.verdict", `${by} marked ${existing.title} as ${value}`, {
      itemId,
      detail: note,
    });
    return updated;
  }

  async setGateMode(
    scope: string,
    action: string,
    mode: GateMode,
    by: string,
    reason?: string,
  ): Promise<GateRecord> {
    const gate = await this.gates.setMode(scope, action, mode, by, reason);
    this.events.publish("gate.updated", gate);
    await this.appendFeed(
      mode === "live" ? "attention" : "info",
      "gate.changed",
      `Gate ${scope}/${action} set to ${mode} by ${by}`,
      { detail: reason },
    );
    return gate;
  }

  async status(): Promise<WorkspaceStatus> {
    const [meta, items, gates] = await Promise.all([
      this.#meta(),
      this.listItems(),
      this.gates.listGates(),
    ]);
    const usage = summarizeUsage(items);
    return {
      workspace: this.workspace,
      runtimeAdapter: this.runtimeAdapter,
      healthy: true,
      paused: meta.paused,
      pauseReason: meta.pauseReason,
      allowedProviders: this.providerPolicy.allowedProviders,
      counts: {
        total: items.length,
        needsReview: items.filter((i) => i.state === "needs_review").length,
        running: items.filter((i) => i.state === "running").length,
        queued: items.filter((i) => i.state === "queued").length,
        failed: items.filter((i) => i.state === "failed").length,
      },
      gates,
      usage,
      latestSeq: this.events.latestSeq(),
      lastPollAt: meta.lastPollAt,
      updatedAt: this.#now().toISOString(),
    };
  }
}

function fnv1a32Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

const MAX_SLUG_PREFIX_LENGTH = 80;

function safeDraftSlug(itemId: string): string {
  const cleaned = itemId
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  const prefix = cleaned.slice(0, MAX_SLUG_PREFIX_LENGTH).replace(/[.-]+$/g, "") || "item";
  return `${prefix}-${fnv1a32Hex(itemId)}`;
}

function summarizeUsage(items: readonly WorkspaceItem[]): UsageTotals {
  let inputTokens = 0;
  let outputTokens = 0;
  let estimatedCostUsd = 0;
  const byAgent: Record<string, { inputTokens: number; outputTokens: number; estimatedCostUsd: number }> = {};
  const byProvider: Record<string, { inputTokens: number; outputTokens: number; estimatedCostUsd: number }> = {};

  const getOrCreateAcc = (
    map: Record<string, { inputTokens: number; outputTokens: number; estimatedCostUsd: number }>,
    key: string,
  ) => {
    if (!Object.hasOwn(map, key)) {
      Object.defineProperty(map, key, {
        value: { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return map[key]!;
  };

  for (const item of items) {
    if (!item.usage) continue;
    const cost = item.usage.estimatedCostUsd ?? 0;
    inputTokens += item.usage.inputTokens;
    outputTokens += item.usage.outputTokens;
    estimatedCostUsd += cost;

    if (item.agentName) {
      const acc = getOrCreateAcc(byAgent, item.agentName);
      acc.inputTokens += item.usage.inputTokens;
      acc.outputTokens += item.usage.outputTokens;
      acc.estimatedCostUsd += cost;
    }
    if (item.model?.provider) {
      const acc = getOrCreateAcc(byProvider, item.model.provider);
      acc.inputTokens += item.usage.inputTokens;
      acc.outputTokens += item.usage.outputTokens;
      acc.estimatedCostUsd += cost;
    }
  }

  return { inputTokens, outputTokens, estimatedCostUsd, byAgent, byProvider };
}
