import type { DurableStore } from "./runtime.ts";
import type { GateEvalSummary, GateHolder, GateMode, GateRecord, VerdictValue } from "./types.ts";

const GATE_PREFIX = "gate:";

export function gateKey(scope: string, action: string): string {
  return `${GATE_PREFIX}${encodeURIComponent(scope)}:${encodeURIComponent(action)}`;
}

export interface GateDecision {
  readonly allowLiveWrite: boolean;
  readonly mode: GateMode;
  readonly reason: string;
}

/**
 * Shadow-mode-by-default write-permission gate engine.
 *
 * Every external write action starts in `"shadow"` mode: agents record proposed
 * actions for human review without mutating external systems. A `"reject"`
 * verdict automatically demotes a `"live"` gate back to `"shadow"`.
 */
export class GateController {
  readonly #store: DurableStore;
  readonly #now: () => Date;
  readonly #defaultHolder: GateHolder;

  constructor(
    store: DurableStore,
    options: { now?: () => Date; defaultHolder?: GateHolder } = {},
  ) {
    this.#store = store;
    this.#now = options.now ?? (() => new Date());
    this.#defaultHolder = options.defaultHolder ?? { kind: "human", id: "operator" };
  }

  async getGate(scope: string, action: string): Promise<GateRecord> {
    const existing = await this.#store.get<GateRecord>(gateKey(scope, action));
    if (existing) return existing;
    return {
      scope,
      action,
      mode: "shadow",
      holder: this.#defaultHolder,
      consecutiveApprovals: 0,
      updatedAt: this.#now().toISOString(),
      updatedBy: "default",
      reason: "default shadow mode",
    };
  }

  async listGates(): Promise<readonly GateRecord[]> {
    const rows = await this.#store.list<GateRecord>(GATE_PREFIX);
    return rows.map((r) => r.value);
  }

  async evaluate(scope: string, action: string): Promise<GateDecision> {
    const gate = await this.getGate(scope, action);
    if (gate.mode === "live") {
      return { allowLiveWrite: true, mode: "live", reason: "gate is live" };
    }
    if (gate.mode === "paused") {
      return {
        allowLiveWrite: false,
        mode: "paused",
        reason: gate.reason ?? "gate is paused",
      };
    }
    return {
      allowLiveWrite: false,
      mode: "shadow",
      reason: gate.reason ?? "gate is in shadow mode (default)",
    };
  }

  async setMode(
    scope: string,
    action: string,
    mode: GateMode,
    updatedBy: string,
    reason?: string,
    holder?: GateHolder,
  ): Promise<GateRecord> {
    const current = await this.getGate(scope, action);
    const next: GateRecord = {
      ...current,
      mode,
      holder: holder ?? current.holder,
      updatedAt: this.#now().toISOString(),
      updatedBy,
      reason,
    };
    await this.#store.put(gateKey(scope, action), next);
    return next;
  }

  async recordVerdict(
    scope: string,
    action: string,
    verdict: VerdictValue,
    by: string,
    note?: string,
  ): Promise<GateRecord> {
    const current = await this.getGate(scope, action);
    const now = this.#now().toISOString();
    let next: GateRecord;
    if (verdict === "approve") {
      next = {
        ...current,
        consecutiveApprovals: current.consecutiveApprovals + 1,
        updatedAt: now,
        updatedBy: by,
        reason: note ?? current.reason,
      };
    } else if (verdict === "reject") {
      // Safety invariant: any rejected proposal automatically demotes a live gate back to shadow.
      next = {
        ...current,
        mode: current.mode === "live" ? "shadow" : current.mode,
        consecutiveApprovals: 0,
        updatedAt: now,
        updatedBy: by,
        reason: note
          ? `demoted after rejection: ${note}`
          : "demoted to shadow after rejected proposal",
      };
    } else {
      next = {
        ...current,
        updatedAt: now,
        updatedBy: by,
      };
    }
    await this.#store.put(gateKey(scope, action), next);
    return next;
  }

  /**
   * Attach eval evidence to a gate as advisory input for the human operator.
   * Safety invariant: the gate's `mode` is preserved exactly; a passing eval
   * never promotes `shadow` to `live`.
   */
  async recordEvalSummary(
    scope: string,
    action: string,
    summary: GateEvalSummary,
    updatedBy: string,
  ): Promise<GateRecord> {
    const current = await this.getGate(scope, action);
    const next: GateRecord = {
      ...current,
      mode: current.mode,
      lastEval: {
        suiteId: summary.suiteId,
        runAt: summary.runAt,
        passedCount: summary.passedCount,
        totalCount: summary.totalCount,
        passRate: summary.passRate,
        ...(summary.holdoutPassRate !== undefined ? { holdoutPassRate: summary.holdoutPassRate } : {}),
        ...(summary.decision !== undefined ? { decision: summary.decision } : {}),
      },
      updatedAt: this.#now().toISOString(),
      updatedBy,
    };
    await this.#store.put(gateKey(scope, action), next);
    return next;
  }
}
