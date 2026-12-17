/**
 * Agent Tabs: a pure, deterministic lifecycle and reconciliation engine for "one terminal tab per
 * work item" agent sessions.
 *
 * A workspace produces {@link AgentTabCandidate}s (a pull request to review, a meeting to prepare
 * for, a returned document to read). A host runner opens one harness conversation per candidate in a
 * sibling terminal session, seeded with the candidate's Markdown briefing, and persists an
 * {@link AgentTabState}. On every pass the runner feeds the previous state, the current candidates,
 * the live terminal windows, and per-tab interaction observations into {@link reconcileAgentTabs},
 * which returns the ordered actions to perform and the next state.
 *
 * Invariants:
 * - A server restart (instance ID change) never counts as the user closing tabs: every active tab
 *   is resumed instead of dismissed.
 * - A tab the user closed stays dismissed until its item arrives with a different `revision`.
 * - Tabs are retired automatically only when they are known to be untouched. Interacted, unknown,
 *   or unobserved tabs fail closed and stay open.
 *
 * This module is runtime-agnostic: no Node, Workers, or harness imports, no clocks, no randomness.
 */

export type AgentTabStatus = "active" | "dismissed" | "retired";

export type InteractionState = "untouched" | "interacted" | "unknown";

export interface AgentTabCandidate {
  /** Stable identity of the work item (for example `pr:42` or `meeting:2026-01-05-standup`). */
  readonly itemId: string;
  /** Free-form item kind used by callers for grouping (`pr`, `meeting`, `document`, ...). */
  readonly kind: string;
  /** Content revision; a different revision re-opens dismissed tabs and refreshes untouched ones. */
  readonly revision: string;
  readonly title: string;
  readonly tabLabel: string;
  readonly briefingMarkdown: string;
  readonly cwd: string;
  /** Earliest time the tab may open automatically. */
  readonly opensAtMs?: number;
  /** Time after which an untouched tab is retired. */
  readonly expiresAtMs?: number;
  readonly metadata?: Record<string, string>;
}

export interface AgentTabRecord {
  readonly itemId: string;
  readonly kind: string;
  readonly revision: string;
  readonly title: string;
  readonly tabLabel: string;
  /** Name of the harness adapter that owns the conversation (for example `pi`). */
  readonly harness: string;
  /** Harness-specific conversation reference (a session file path or conversation ID). */
  readonly sessionRef?: string;
  readonly briefingPath?: string;
  readonly windowId?: string;
  readonly blockId?: string;
  /** Working directory the conversation was opened in. */
  readonly cwd?: string;
  readonly status: AgentTabStatus;
  readonly openedAtMs: number;
  readonly updatedAtMs: number;
  readonly expiresAtMs?: number;
  readonly metadata?: Record<string, string>;
}

export interface AgentTabState {
  readonly schemaVersion: 1;
  /** Instance ID of the terminal server the recorded window IDs belong to. */
  readonly serverInstanceId?: string;
  readonly sessionLabel: string;
  readonly sessionId?: string;
  readonly seededAtMs: number;
  readonly records: Record<string, AgentTabRecord>;
}

export interface LiveWindowInfo {
  readonly windowId: string;
  readonly label: string;
  readonly blockIds: readonly string[];
}

export type SpawnReason = "new" | "new_revision";

export type NoopReason =
  /** Past retirement but the tab is interacted, unknown, or unobserved, so it stays open. */
  | "retirement_held"
  /** A new revision arrived but the open conversation is interacted, unknown, or unobserved. */
  | "revision_held";

export type AgentTabAction =
  | {
      readonly type: "spawn";
      readonly itemId: string;
      readonly reason: SpawnReason;
      readonly candidate: AgentTabCandidate;
    }
  | {
      /** Re-open the existing conversation (after a server restart or an unrecorded window). */
      readonly type: "resume";
      readonly itemId: string;
      readonly record: AgentTabRecord;
      readonly candidate?: AgentTabCandidate;
    }
  | {
      /** Close the window (when `windowId` is set) and mark the record retired. */
      readonly type: "retire";
      readonly itemId: string;
      readonly record: AgentTabRecord;
      readonly windowId?: string;
    }
  | {
      /** The user closed the window; remember the dismissal for this revision. */
      readonly type: "mark_dismissed";
      readonly itemId: string;
      readonly revision: string;
      readonly windowId?: string;
    }
  | {
      /** Replace an untouched tab with a fresh one seeded with the new revision's briefing. */
      readonly type: "refresh_briefing";
      readonly itemId: string;
      readonly candidate: AgentTabCandidate;
      readonly previous: AgentTabRecord;
      /** Live window of the previous revision to close first, if any. */
      readonly closeWindowId?: string;
    }
  | {
      readonly type: "noop";
      readonly itemId: string;
      readonly reason: NoopReason;
      readonly interaction: InteractionState | "unobserved";
    };

export interface ReconcileInput {
  readonly state: AgentTabState;
  readonly candidates: readonly AgentTabCandidate[];
  readonly liveWindows: readonly LiveWindowInfo[];
  readonly liveServerInstanceId?: string;
  /**
   * ID of the live sibling terminal session. When both this and `state.sessionId` are known and
   * differ, the session was recreated and the pass is treated as a restart. `null` means the server
   * was queried and the sibling session does not exist (also a restart when a session was
   * recorded); `undefined` means the caller did not check.
   */
  readonly liveSessionId?: string | null;
  readonly nowMs: number;
  /** Harness name recorded on newly spawned records. */
  readonly harness: string;
  readonly interactions?: Record<string, InteractionState>;
  /** Item IDs the caller wants retired now (still subject to fail-closed interaction checks). */
  readonly retireItemIds?: readonly string[];
  /**
   * Drop non-active records with no current candidate once they have been unchanged for this long.
   * Omit to keep every record.
   */
  readonly pruneAfterMs?: number;
}

export interface ReconcileResult {
  readonly actions: readonly AgentTabAction[];
  readonly nextState: AgentTabState;
  readonly restarted: boolean;
}

export const AGENT_TAB_STATE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_TAB_LABEL_MAX_LEN = 48;
export const FALLBACK_TAB_LABEL = "Agent Tab";

// C0/C1 controls plus BiDi embedding, override, isolate, and mark characters.
const UNSAFE_LABEL_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Make an arbitrary title safe to pass as a terminal tab or pane label: strips control and BiDi
 * characters, collapses whitespace, removes leading `-` (flag injection), and caps the length.
 * Returns {@link FALLBACK_TAB_LABEL} when nothing usable remains.
 */
export function sanitizeTabLabel(raw: string, maxLen: number = DEFAULT_TAB_LABEL_MAX_LEN): string {
  const limit = Number.isFinite(maxLen) && maxLen >= 2 ? Math.floor(maxLen) : DEFAULT_TAB_LABEL_MAX_LEN;
  const cleaned = String(raw)
    .replace(UNSAFE_LABEL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[-\s]+/, "")
    .trim();
  if (cleaned.length === 0) return FALLBACK_TAB_LABEL;
  const chars = Array.from(cleaned);
  if (chars.length <= limit) return cleaned;
  return `${chars.slice(0, limit - 1).join("").trimEnd()}…`;
}

export function createInitialAgentTabState(
  sessionLabel: string,
  nowMs: number,
  serverInstanceId?: string,
): AgentTabState {
  return {
    schemaVersion: AGENT_TAB_STATE_SCHEMA_VERSION,
    ...(serverInstanceId !== undefined ? { serverInstanceId } : {}),
    sessionLabel,
    seededAtMs: nowMs,
    records: {},
  };
}

function isOpenAt(candidate: AgentTabCandidate, nowMs: number): boolean {
  if (candidate.opensAtMs !== undefined && candidate.opensAtMs > nowMs) return false;
  if (candidate.expiresAtMs !== undefined && candidate.expiresAtMs <= nowMs) return false;
  return true;
}

function withoutWindow(record: AgentTabRecord): AgentTabRecord {
  const { windowId: _w, blockId: _b, ...rest } = record;
  return rest;
}

/** Own-property lookup that never falls through to `Object.prototype` (`toString`, `__proto__`). */
function getOwn<T>(map: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;
}

/** Define `key` as a plain own data property, safe even for `__proto__`. */
function setOwn<T>(map: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(map, key, { value, enumerable: true, configurable: true, writable: true });
}

/** Build the fresh `active` record a newly spawned tab starts from. */
export function recordFromCandidate(
  candidate: AgentTabCandidate,
  harness: string,
  nowMs: number,
): AgentTabRecord {
  return {
    itemId: candidate.itemId,
    kind: candidate.kind,
    revision: candidate.revision,
    title: candidate.title,
    tabLabel: sanitizeTabLabel(candidate.tabLabel),
    harness,
    cwd: candidate.cwd,
    status: "active",
    openedAtMs: nowMs,
    updatedAtMs: nowMs,
    ...(candidate.expiresAtMs !== undefined ? { expiresAtMs: candidate.expiresAtMs } : {}),
    ...(candidate.metadata !== undefined ? { metadata: { ...candidate.metadata } } : {}),
  };
}

function sameMetadata(a?: Record<string, string>, b?: Record<string, string>): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const ak = Object.keys(a).sort();
  const bk = Object.keys(b).sort();
  return ak.length === bk.length && ak.every((k, i) => k === bk[i] && a[k] === b[k]);
}

/** Carry the candidate's schedule and metadata onto a record without touching its conversation. */
function withCandidateSchedule(
  record: AgentTabRecord,
  candidate: AgentTabCandidate,
  nowMs: number,
): AgentTabRecord {
  if (record.expiresAtMs === candidate.expiresAtMs && sameMetadata(record.metadata, candidate.metadata)) {
    return record;
  }
  const { expiresAtMs: _e, metadata: _m, ...rest } = record;
  return {
    ...rest,
    updatedAtMs: nowMs,
    ...(candidate.expiresAtMs !== undefined ? { expiresAtMs: candidate.expiresAtMs } : {}),
    ...(candidate.metadata !== undefined ? { metadata: { ...candidate.metadata } } : {}),
  };
}

/**
 * Plan one reconciliation pass. Pure and deterministic: the same input always yields the same
 * actions (ordered by `itemId`) and next state. The caller performs the actions and patches
 * window/session references onto `nextState` as they complete.
 */
export function reconcileAgentTabs(input: ReconcileInput): ReconcileResult {
  const { state, nowMs, harness } = input;
  const interactions = input.interactions;
  const retireNow = new Set(input.retireItemIds ?? []);
  const liveWindowIds = new Set(input.liveWindows.map((w) => w.windowId));

  const serverChanged =
    state.serverInstanceId !== undefined &&
    input.liveServerInstanceId !== undefined &&
    state.serverInstanceId !== input.liveServerInstanceId;
  const sessionChanged =
    state.sessionId !== undefined &&
    input.liveSessionId !== undefined &&
    state.sessionId !== input.liveSessionId;
  const restarted = serverChanged || sessionChanged;

  const candidates = new Map<string, AgentTabCandidate>();
  for (const candidate of input.candidates) {
    if (!candidates.has(candidate.itemId)) candidates.set(candidate.itemId, candidate);
  }

  const itemIds = [...new Set([...Object.keys(state.records), ...candidates.keys()])].sort();
  const actions: AgentTabAction[] = [];
  const records: Record<string, AgentTabRecord> = {};

  for (const itemId of itemIds) {
    let record = getOwn(state.records, itemId);
    const candidate = candidates.get(itemId);
    // An item the caller asked to retire never opens or re-opens in the same pass.
    const openCandidate =
      candidate !== undefined && !retireNow.has(itemId) && isOpenAt(candidate, nowMs) ? candidate : undefined;
    const observed = getOwn(interactions, itemId);
    const interaction: InteractionState | "unobserved" = observed ?? "unobserved";
    const untouched = observed === "untouched";

    if (record?.status === "active") {
      const candidateExpired =
        candidate !== undefined && candidate.expiresAtMs !== undefined && candidate.expiresAtMs <= nowMs;
      if (candidate && (candidate.revision === record.revision || candidateExpired)) {
        record = withCandidateSchedule(record, candidate, nowMs);
      }
      const windowLive = record.windowId !== undefined && liveWindowIds.has(record.windowId);
      const newRevision =
        openCandidate !== undefined && openCandidate.revision !== record.revision ? openCandidate : undefined;

      // 1. Manual close (only when the server did not restart under us).
      if (!restarted && record.windowId !== undefined && !windowLive) {
        actions.push({
          type: "mark_dismissed",
          itemId,
          revision: record.revision,
          windowId: record.windowId,
        });
        record = { ...withoutWindow(record), status: "dismissed", updatedAtMs: nowMs };
        // fall through to the dismissed handling below so a newer revision re-opens now
      } else {
        const pastExpiry = record.expiresAtMs !== undefined && nowMs >= record.expiresAtMs;
        const explicitRetire = retireNow.has(itemId);

        // 2. Revision refresh for untouched tabs (preferred over expiry when a fresh revision is open).
        if (newRevision && untouched) {
          actions.push({
            type: "refresh_briefing",
            itemId,
            candidate: newRevision,
            previous: record,
            ...(windowLive ? { closeWindowId: record.windowId } : {}),
          });
          setOwn(records, itemId, recordFromCandidate(newRevision, harness, nowMs));
          continue;
        }

        // 3. Fail-closed retirement.
        if (pastExpiry || explicitRetire) {
          if (untouched) {
            actions.push({
              type: "retire",
              itemId,
              record,
              ...(windowLive ? { windowId: record.windowId } : {}),
            });
            setOwn(records, itemId, { ...withoutWindow(record), status: "retired", updatedAtMs: nowMs });
            continue;
          }
          actions.push({ type: "noop", itemId, reason: "retirement_held", interaction });
        } else if (newRevision) {
          // Interacted/unknown conversation: keep it, refresh schedule and metadata only.
          record = withCandidateSchedule(record, newRevision, nowMs);
          actions.push({ type: "noop", itemId, reason: "revision_held", interaction });
        }

        // 4. Restart recovery (unless the window already lives on the new server), or an active
        //    record whose window was never recorded.
        if ((restarted && !windowLive) || record.windowId === undefined) {
          actions.push({
            type: "resume",
            itemId,
            record,
            ...(candidate !== undefined ? { candidate } : {}),
          });
          setOwn(records, itemId, withoutWindow(record));
          continue;
        }

        setOwn(records, itemId, record);
        continue;
      }
    }

    // Dismissed or retired records re-open only for a different revision.
    if (record !== undefined && record.status !== "active") {
      if (openCandidate !== undefined && openCandidate.revision !== record.revision) {
        actions.push({ type: "spawn", itemId, reason: "new_revision", candidate: openCandidate });
        setOwn(records, itemId, recordFromCandidate(openCandidate, harness, nowMs));
        continue;
      }
      const prunable =
        candidate === undefined &&
        input.pruneAfterMs !== undefined &&
        nowMs - record.updatedAtMs >= input.pruneAfterMs;
      if (!prunable) setOwn(records, itemId, record);
      continue;
    }

    if (record === undefined && openCandidate !== undefined) {
      actions.push({ type: "spawn", itemId, reason: "new", candidate: openCandidate });
      setOwn(records, itemId, recordFromCandidate(openCandidate, harness, nowMs));
    }
  }

  const serverInstanceId = input.liveServerInstanceId ?? state.serverInstanceId;
  const sessionId =
    input.liveSessionId === null ? undefined : (input.liveSessionId ?? state.sessionId);
  const nextState: AgentTabState = {
    schemaVersion: AGENT_TAB_STATE_SCHEMA_VERSION,
    ...(serverInstanceId !== undefined ? { serverInstanceId } : {}),
    sessionLabel: state.sessionLabel,
    ...(sessionId !== undefined ? { sessionId } : {}),
    seededAtMs: state.seededAtMs,
    records,
  };
  return { actions, nextState, restarted };
}
