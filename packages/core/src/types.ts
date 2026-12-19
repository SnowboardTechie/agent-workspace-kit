/**
 * Runtime-agnostic data contracts for agent-workspace-kit.
 *
 * This module must never import Node built-ins (`node:*`), Pi Durable, or
 * Cloudflare Workers globals. Every adapter (local laptop, Cloudflare Durable
 * Objects, or a team's custom host) speaks these exact types.
 */

export type ThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface ModelRef {
  readonly provider: string;
  readonly modelId: string;
}

export interface ProviderPolicy {
  /** Only providers listed here may run in this workspace. Empty array refuses all model calls. */
  readonly allowedProviders: readonly string[];
  /** Optional explicit denylist (takes precedence over allowedProviders). */
  readonly deniedProviders?: readonly string[];
}

export interface SkillDefinition {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly path: string;
}

export interface AgentSettings {
  readonly name?: string;
  readonly description?: string;
  readonly model?: ModelRef;
  readonly thinkingLevel?: ThinkingLevel;
  readonly tools?: readonly string[];
  readonly maxTurns?: number;
}

export interface AgentDefinition {
  readonly name: string;
  readonly description: string;
  readonly model: ModelRef;
  readonly thinkingLevel: ThinkingLevel;
  readonly instructions: string;
  readonly skills: readonly SkillDefinition[];
  readonly tools: readonly string[];
  readonly maxTurns: number;
}

export type GateMode = "shadow" | "live" | "paused";

export type GateHolder =
  | { readonly kind: "human"; readonly id: string }
  | { readonly kind: "agent"; readonly id: string };

/**
 * Advisory eval evidence attached to a gate record. Recording an eval summary
 * never changes a gate's mode: promotion stays a human decision.
 */
export interface GateEvalSummary {
  readonly suiteId: string;
  readonly runAt: string;
  readonly passedCount: number;
  readonly totalCount: number;
  readonly passRate: number;
  readonly holdoutPassRate?: number;
  readonly decision?: "keep" | "discard";
}

export interface GateRecord {
  readonly scope: string;
  readonly action: string;
  readonly mode: GateMode;
  readonly holder: GateHolder;
  readonly consecutiveApprovals: number;
  readonly updatedAt: string;
  readonly updatedBy: string;
  readonly reason?: string;
  /** Latest advisory eval evidence (never auto-promotes the gate). */
  readonly lastEval?: GateEvalSummary;
}

export type VerdictValue = "approve" | "reject" | "clear";

export interface ItemVerdict {
  readonly value: VerdictValue;
  readonly by: string;
  readonly at: string;
  readonly note?: string;
}

export type WorkspaceItemState =
  | "queued"
  | "running"
  | "needs_review"
  | "approved"
  | "rejected"
  | "failed"
  | "skipped";

export interface ProposedExternalAction {
  readonly scope: string;
  readonly action: string;
  readonly summary: string;
  readonly payload: Record<string, unknown>;
  readonly executed: boolean;
  readonly shadowReason?: string;
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly estimatedCostUsd?: number;
}

export interface WorkspaceItem {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly state: WorkspaceItemState;
  readonly sourceUrl?: string;
  readonly vaultPath?: string;
  readonly draftMarkdown?: string;
  readonly proposedAction?: ProposedExternalAction;
  readonly verdict?: ItemVerdict;
  readonly agentName?: string;
  readonly model?: ModelRef;
  readonly usage?: TokenUsage;
  readonly error?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type FeedLevel = "info" | "attention" | "error";

export interface FeedEvent {
  readonly seq: number;
  readonly at: string;
  readonly level: FeedLevel;
  readonly kind: string;
  readonly summary: string;
  readonly itemId?: string;
  readonly detail?: string;
}

export interface ScheduledWakeup {
  readonly id: string;
  readonly kind: string;
  readonly runAtMs: number;
  readonly payload: Record<string, unknown>;
}

export interface UsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly estimatedCostUsd: number;
  readonly byAgent: Record<string, TokenUsage>;
  readonly byProvider: Record<string, TokenUsage>;
}

export interface WorkspaceStatus {
  readonly workspace: string;
  readonly runtimeAdapter: string;
  readonly healthy: boolean;
  readonly paused: boolean;
  readonly pauseReason?: string;
  readonly allowedProviders: readonly string[];
  readonly counts: {
    readonly total: number;
    readonly needsReview: number;
    readonly running: number;
    readonly queued: number;
    readonly failed: number;
  };
  readonly gates: readonly GateRecord[];
  readonly usage: UsageTotals;
  readonly latestSeq: number;
  readonly lastPollAt?: string;
  readonly updatedAt: string;
}

export interface WorkspaceEventEnvelope {
  readonly seq: number;
  readonly at: string;
  readonly type: "item.updated" | "gate.updated" | "feed.appended" | "status.updated";
  readonly payload: unknown;
}
