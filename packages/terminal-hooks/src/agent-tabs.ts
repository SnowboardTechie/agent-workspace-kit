import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  createInitialAgentTabState,
  reconcileAgentTabs,
  sanitizeTabLabel,
  type AgentTabAction,
  type AgentTabCandidate,
  type AgentTabRecord,
  type AgentTabState,
  type InteractionState,
  type LiveWindowInfo,
} from "@agent-workspace-kit/core";
import { inspectPiSessionInteraction, writeFileAtomic, writePiBriefingSessionFile } from "./pi-session.ts";
import type { InitialWindowOptions, OpenedWindow, RexTabsClient } from "./rex-tabs.ts";

// ---------------------------------------------------------------------------------------------
// Harness adapters
// ---------------------------------------------------------------------------------------------

export interface HarnessLaunchContext {
  readonly itemId: string;
  readonly title: string;
  readonly tabLabel: string;
  readonly cwd: string;
  readonly briefingPath: string;
  readonly briefingMarkdown: string;
  /** Private directory the adapter may write seeded conversation files into. */
  readonly sessionsDir: string;
}

export interface HarnessLaunch {
  readonly command: readonly string[];
  /** Conversation reference to persist for resume and interaction checks. */
  readonly sessionRef?: string;
  readonly env?: Record<string, string>;
}

/** Plug-in point for the coding-agent harness that runs inside each Agent Tab. */
export interface HarnessAdapter {
  readonly name: string;
  /** Environment applied to resume commands (launches carry their own via `HarnessLaunch.env`). */
  readonly commandEnv?: Record<string, string>;
  prepareLaunch(ctx: HarnessLaunchContext): Promise<HarnessLaunch>;
  /** Command that re-opens the recorded conversation, or `null` when it cannot be resumed. */
  resumeCommand(ctx: { readonly record: AgentTabRecord }): readonly string[] | null;
  /** Discover a conversation reference after launch (for harnesses that pick their own IDs). */
  discoverSessionRef?(ctx: { readonly record: AgentTabRecord; readonly processInfo: unknown }): Promise<string | undefined>;
  /** Must resolve `"unknown"` rather than reject when the conversation cannot be read. */
  inspectInteraction(ctx: { readonly record: AgentTabRecord }): Promise<InteractionState>;
}

export interface PiHarnessAdapterOptions {
  /** Pi binary (default `pi` on PATH). */
  readonly piBin?: string;
  /** Extra environment for Pi; `PI_REX_NO_RENAME=1` is always set so tab titles stay stable. */
  readonly env?: Record<string, string>;
  /** `customType` of the seeded briefing message. */
  readonly customType?: string;
}

/**
 * Built-in Pi adapter: seeds a Pi v3 session file whose first entry is the briefing as a displayed
 * `custom_message` (zero model tokens until the user speaks), opens it with `pi --session <file>`,
 * resumes the same file, and reads it back to classify interaction.
 */
export function createPiHarnessAdapter(options: PiHarnessAdapterOptions = {}): HarnessAdapter {
  const piBin = options.piBin ?? "pi";
  const env = { ...(options.env ?? {}), PI_REX_NO_RENAME: "1" };
  return {
    name: "pi",
    commandEnv: env,
    async prepareLaunch(ctx) {
      const sessionId = randomUUID();
      const sessionFile = resolveInside(ctx.sessionsDir, `${sessionId}.jsonl`);
      writePiBriefingSessionFile(sessionFile, {
        sessionId,
        cwd: ctx.cwd,
        title: ctx.title,
        briefingMarkdown: ctx.briefingMarkdown,
        ...(options.customType !== undefined ? { customType: options.customType } : {}),
      });
      return { command: [piBin, "--session", sessionFile], sessionRef: sessionFile, env };
    },
    resumeCommand({ record }) {
      return record.sessionRef ? [piBin, "--session", record.sessionRef] : null;
    },
    async inspectInteraction({ record }) {
      return record.sessionRef ? inspectPiSessionInteraction(record.sessionRef) : "unknown";
    },
  };
}

// ---------------------------------------------------------------------------------------------
// State store
// ---------------------------------------------------------------------------------------------

export const AGENT_TABS_STATE_FILE = "state.json";
export const AGENT_TABS_BRIEFINGS_DIR = "briefings";
export const AGENT_TABS_SESSIONS_DIR = "sessions";

/** Resolve `name` inside `baseDir`, refusing absolute paths and `..` traversal. */
export function resolveInside(baseDir: string, name: string): string {
  if (name === "" || path.isAbsolute(name) || name.split(/[\\/]/).includes("..")) {
    throw new Error(`Refusing path ${JSON.stringify(name)} outside ${baseDir}`);
  }
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, name);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`Refusing path ${JSON.stringify(name)} outside ${baseDir}`);
  }
  return resolved;
}

/** Turn an arbitrary identifier into a collision-resistant, traversal-free file stem. */
export function safeFileStem(raw: string): string {
  const readable = raw
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._-]+/, "")
    .slice(0, 48);
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 10);
  return readable ? `${readable}-${digest}` : digest;
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function isAgentTabState(value: unknown): value is AgentTabState {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.schemaVersion === 1 &&
    typeof rec.sessionLabel === "string" &&
    typeof rec.seededAtMs === "number" &&
    typeof rec.records === "object" &&
    rec.records !== null &&
    !Array.isArray(rec.records)
  );
}

/**
 * Load `state.json` from `stateDir`, or a fresh state when none exists. Throws on a malformed or
 * unsupported file instead of overwriting it.
 */
export function loadAgentTabState(stateDir: string, sessionLabel: string, nowMs: number): AgentTabState {
  const file = resolveInside(stateDir, AGENT_TABS_STATE_FILE);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return createInitialAgentTabState(sessionLabel, nowMs);
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Agent Tabs state ${file} is not valid JSON; move it aside to reset`);
  }
  if (!isAgentTabState(parsed)) {
    throw new Error(`Agent Tabs state ${file} has an unsupported shape or schemaVersion`);
  }
  return parsed;
}

export function saveAgentTabState(stateDir: string, state: AgentTabState): void {
  ensurePrivateDir(stateDir);
  writeFileAtomic(resolveInside(stateDir, AGENT_TABS_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
}

/** Write a candidate's briefing to `<stateDir>/briefings/` (`0700` dir, `0600` file). */
export function writeBriefingFile(
  stateDir: string,
  itemId: string,
  revision: string,
  markdown: string,
): string {
  const dir = resolveInside(stateDir, AGENT_TABS_BRIEFINGS_DIR);
  ensurePrivateDir(dir);
  const file = resolveInside(dir, `${safeFileStem(`${itemId}@${revision}`)}.md`);
  writeFileAtomic(file, markdown);
  return file;
}

// ---------------------------------------------------------------------------------------------
// Host runner
// ---------------------------------------------------------------------------------------------

export interface AgentTabsRunnerOptions {
  /** Private, host-only state directory (`state.json`, `briefings/`, `sessions/`). */
  readonly stateDir: string;
  /** Label of the sibling Rex session that holds the Agent Tabs. */
  readonly sessionLabel: string;
  readonly rex: RexTabsClient;
  readonly harness: HarnessAdapter;
  /** Clock (default `Date.now`). */
  readonly now?: () => number;
  /** First window of the sibling session when it has to be created (default a `Home` shell). */
  readonly homeWindow?: InitialWindowOptions;
  readonly pruneAfterMs?: number;
}

export interface ReconcileWorkspaceAgentTabsOptions extends AgentTabsRunnerOptions {
  readonly candidates: readonly AgentTabCandidate[];
  readonly retireItemIds?: readonly string[];
  /** Plan only: no Rex mutations, no file writes. */
  readonly dryRun?: boolean;
}

export interface AgentTabActionError {
  readonly itemId: string;
  readonly action: AgentTabAction["type"] | "inspect" | "open";
  readonly message: string;
}

export interface WorkspaceReconcileReport {
  readonly actions: readonly AgentTabAction[];
  readonly restarted: boolean;
  readonly sessionCreated: boolean;
  readonly state: AgentTabState;
  readonly errors: readonly AgentTabActionError[];
  readonly dryRun: boolean;
}

export interface OpenWorkspaceAgentTabOptions extends AgentTabsRunnerOptions {
  readonly candidate: AgentTabCandidate;
}

export interface OpenWorkspaceAgentTabResult {
  readonly itemId: string;
  readonly outcome: "focused" | "opened";
  readonly windowId: string;
  readonly report: WorkspaceReconcileReport;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface PassContext {
  readonly opts: AgentTabsRunnerOptions;
  readonly session: string;
  readonly nowMs: number;
  readonly sessionsDir: string;
  readonly records: Record<string, AgentTabRecord>;
  readonly errors: AgentTabActionError[];
}

async function discoverRef(ctx: PassContext, record: AgentTabRecord, opened: OpenedWindow): Promise<string | undefined> {
  const { harness, rex } = ctx.opts;
  if (record.sessionRef || !harness.discoverSessionRef) return record.sessionRef;
  try {
    const processInfo = await rex.inspectBlockProcess(ctx.session, opened.blockId);
    return await harness.discoverSessionRef({ record, processInfo });
  } catch (error) {
    ctx.errors.push({ itemId: record.itemId, action: "inspect", message: message(error) });
    return undefined;
  }
}

/** Seed and open a fresh conversation for `candidate`, patching the record in `ctx.records`. */
async function launchCandidate(
  ctx: PassContext,
  candidate: AgentTabCandidate,
  focus: boolean,
  action: AgentTabActionError["action"],
): Promise<AgentTabRecord | undefined> {
  const { harness, rex, stateDir } = ctx.opts;
  const base: AgentTabRecord = ctx.records[candidate.itemId] ?? {
    itemId: candidate.itemId,
    kind: candidate.kind,
    revision: candidate.revision,
    title: candidate.title,
    tabLabel: sanitizeTabLabel(candidate.tabLabel),
    harness: harness.name,
    cwd: candidate.cwd,
    status: "active",
    openedAtMs: ctx.nowMs,
    updatedAtMs: ctx.nowMs,
    ...(candidate.expiresAtMs !== undefined ? { expiresAtMs: candidate.expiresAtMs } : {}),
    ...(candidate.metadata !== undefined ? { metadata: { ...candidate.metadata } } : {}),
  };
  let launch: HarnessLaunch;
  let briefingPath: string;
  try {
    briefingPath = writeBriefingFile(stateDir, candidate.itemId, candidate.revision, candidate.briefingMarkdown);
    launch = await harness.prepareLaunch({
      itemId: candidate.itemId,
      title: candidate.title,
      tabLabel: base.tabLabel,
      cwd: candidate.cwd,
      briefingPath,
      briefingMarkdown: candidate.briefingMarkdown,
      sessionsDir: ctx.sessionsDir,
    });
  } catch (error) {
    // Nothing usable was created: forget the record so the next pass spawns again.
    delete ctx.records[candidate.itemId];
    ctx.errors.push({ itemId: candidate.itemId, action, message: message(error) });
    return undefined;
  }
  let record: AgentTabRecord = {
    ...base,
    status: "active",
    harness: harness.name,
    briefingPath,
    ...(launch.sessionRef !== undefined ? { sessionRef: launch.sessionRef } : {}),
  };
  ctx.records[candidate.itemId] = record;
  try {
    const opened = await rex.openWindow({
      session: ctx.session,
      windowLabel: record.tabLabel,
      cwd: candidate.cwd,
      command: launch.command,
      focus,
      ...(launch.env ? { env: launch.env } : {}),
    });
    const sessionRef = await discoverRef(ctx, record, opened);
    record = {
      ...record,
      windowId: opened.windowId,
      blockId: opened.blockId,
      updatedAtMs: ctx.nowMs,
      ...(sessionRef !== undefined ? { sessionRef } : {}),
    };
    ctx.records[candidate.itemId] = record;
    return record;
  } catch (error) {
    // Keep the seeded conversation; the next pass resumes it because no window is recorded.
    ctx.errors.push({ itemId: candidate.itemId, action, message: message(error) });
    return undefined;
  }
}

async function resumeRecord(
  ctx: PassContext,
  record: AgentTabRecord,
  candidate: AgentTabCandidate | undefined,
  focus: boolean,
): Promise<AgentTabRecord | undefined> {
  const { harness, rex } = ctx.opts;
  const command = harness.resumeCommand({ record });
  if (command === null || command.length === 0) {
    if (candidate) return launchCandidate(ctx, candidate, focus, "resume");
    ctx.errors.push({ itemId: record.itemId, action: "resume", message: "harness cannot resume this record" });
    return undefined;
  }
  try {
    const opened = await rex.openWindow({
      session: ctx.session,
      windowLabel: record.tabLabel,
      cwd: record.cwd ?? candidate?.cwd ?? ctx.opts.stateDir,
      command,
      focus,
      ...(harness.commandEnv ? { env: harness.commandEnv } : {}),
    });
    const sessionRef = await discoverRef(ctx, record, opened);
    const next: AgentTabRecord = {
      ...record,
      windowId: opened.windowId,
      blockId: opened.blockId,
      updatedAtMs: ctx.nowMs,
      ...(sessionRef !== undefined ? { sessionRef } : {}),
    };
    ctx.records[record.itemId] = next;
    return next;
  } catch (error) {
    ctx.errors.push({ itemId: record.itemId, action: "resume", message: message(error) });
    return undefined;
  }
}

async function closeQuietly(ctx: PassContext, itemId: string, action: AgentTabActionError["action"], windowId: string) {
  try {
    await ctx.opts.rex.closeWindow(ctx.session, windowId);
  } catch (error) {
    ctx.errors.push({ itemId, action, message: message(error) });
  }
}

async function performAction(ctx: PassContext, action: AgentTabAction): Promise<void> {
  switch (action.type) {
    case "spawn":
      await launchCandidate(ctx, action.candidate, false, "spawn");
      return;
    case "resume": {
      const record = ctx.records[action.itemId] ?? action.record;
      await resumeRecord(ctx, record, action.candidate, false);
      return;
    }
    case "retire":
      if (action.windowId) await closeQuietly(ctx, action.itemId, "retire", action.windowId);
      return;
    case "refresh_briefing":
      if (action.closeWindowId) await closeQuietly(ctx, action.itemId, "refresh_briefing", action.closeWindowId);
      await launchCandidate(ctx, action.candidate, false, "refresh_briefing");
      return;
    case "mark_dismissed":
    case "noop":
      return;
  }
}

async function inspectActive(
  harness: HarnessAdapter,
  state: AgentTabState,
  errors: AgentTabActionError[],
): Promise<Record<string, InteractionState>> {
  const interactions: Record<string, InteractionState> = {};
  for (const record of Object.values(state.records)) {
    if (record.status !== "active") continue;
    try {
      interactions[record.itemId] = await harness.inspectInteraction({ record });
    } catch (error) {
      interactions[record.itemId] = "unknown";
      errors.push({ itemId: record.itemId, action: "inspect", message: message(error) });
    }
  }
  return interactions;
}

interface PassResult {
  readonly report: WorkspaceReconcileReport;
  readonly ctx: PassContext | undefined;
}

async function runPass(opts: ReconcileWorkspaceAgentTabsOptions): Promise<PassResult> {
  const nowMs = (opts.now ?? Date.now)();
  const dryRun = opts.dryRun === true;
  const { rex, harness, stateDir } = opts;
  const errors: AgentTabActionError[] = [];

  const whoami = await rex.whoami();
  const loaded = loadAgentTabState(stateDir, opts.sessionLabel, nowMs);
  const state: AgentTabState =
    loaded.sessionLabel === opts.sessionLabel
      ? loaded
      : { ...createInitialAgentTabState(opts.sessionLabel, nowMs), records: loaded.records };

  let sessionId: string | undefined;
  let sessionCreated = false;
  let liveWindows: LiveWindowInfo[] = [];
  if (dryRun) {
    sessionId = (await rex.listSessions()).find((s) => s.label === opts.sessionLabel)?.sessionId;
    if (sessionId !== undefined) liveWindows = await rex.listWindows(opts.sessionLabel);
  } else {
    const ensured = await rex.ensureSession(opts.sessionLabel, opts.homeWindow);
    sessionId = ensured.sessionId;
    sessionCreated = ensured.created;
    liveWindows = await rex.listWindows(opts.sessionLabel);
  }

  const interactions = await inspectActive(harness, state, errors);
  const plan = reconcileAgentTabs({
    state,
    candidates: opts.candidates,
    liveWindows,
    liveServerInstanceId: whoami.instanceId,
    ...(sessionId !== undefined ? { liveSessionId: sessionId } : {}),
    nowMs,
    harness: harness.name,
    interactions,
    ...(opts.retireItemIds ? { retireItemIds: opts.retireItemIds } : {}),
    ...(opts.pruneAfterMs !== undefined ? { pruneAfterMs: opts.pruneAfterMs } : {}),
  });

  if (dryRun) {
    return {
      report: { actions: plan.actions, restarted: plan.restarted, sessionCreated, state: plan.nextState, errors, dryRun },
      ctx: undefined,
    };
  }

  ensurePrivateDir(stateDir);
  const sessionsDir = resolveInside(stateDir, AGENT_TABS_SESSIONS_DIR);
  ensurePrivateDir(sessionsDir);
  const ctx: PassContext = {
    opts,
    session: opts.sessionLabel,
    nowMs,
    sessionsDir,
    records: { ...plan.nextState.records },
    errors,
  };
  const snapshot = (): AgentTabState => ({ ...plan.nextState, records: { ...ctx.records } });
  try {
    for (const action of plan.actions) {
      await performAction(ctx, action);
    }
  } finally {
    saveAgentTabState(stateDir, snapshot());
  }
  return {
    report: { actions: plan.actions, restarted: plan.restarted, sessionCreated, state: snapshot(), errors, dryRun },
    ctx,
  };
}

/**
 * One end-to-end reconciliation pass: reads the live Rex server and sibling session, inspects
 * interaction for every active tab, plans with `reconcileAgentTabs`, performs the actions, and
 * persists the next state atomically. Per-item failures are collected in `errors`; only failures
 * that prevent planning (Rex unreachable, unreadable state) reject.
 */
export async function reconcileWorkspaceAgentTabs(
  opts: ReconcileWorkspaceAgentTabsOptions,
): Promise<WorkspaceReconcileReport> {
  return (await runPass(opts)).report;
}

/**
 * On-demand open: reconcile (so restarts and manual closes are recorded first), then focus the
 * item's live tab if it has one, or open it now with focus, even when it was dismissed or is not
 * scheduled to open yet.
 */
export async function openWorkspaceAgentTab(
  opts: OpenWorkspaceAgentTabOptions,
): Promise<OpenWorkspaceAgentTabResult> {
  const { candidate, ...runner } = opts;
  const { report, ctx } = await runPass({ ...runner, candidates: [candidate] });
  if (!ctx) throw new Error("openWorkspaceAgentTab: reconcile pass did not run");
  const itemId = candidate.itemId;
  const finish = (outcome: OpenWorkspaceAgentTabResult["outcome"], windowId: string) => {
    saveAgentTabState(opts.stateDir, { ...report.state, records: { ...ctx.records } });
    return {
      itemId,
      outcome,
      windowId,
      report: { ...report, state: { ...report.state, records: { ...ctx.records } } },
    };
  };

  const existing = ctx.records[itemId];
  if (existing?.status === "active" && existing.windowId !== undefined) {
    try {
      await opts.rex.focusWindow(ctx.session, existing.windowId);
      return finish("focused", existing.windowId);
    } catch (error) {
      ctx.errors.push({ itemId, action: "open", message: message(error) });
    }
  }

  let opened: AgentTabRecord | undefined;
  if (existing?.status === "active" && existing.revision === candidate.revision && existing.sessionRef) {
    opened = await resumeRecord(ctx, { ...existing }, candidate, true);
  } else {
    if (existing && existing.status !== "active") delete ctx.records[itemId];
    if (existing?.status === "active" && existing.revision !== candidate.revision) delete ctx.records[itemId];
    opened = await launchCandidate(ctx, candidate, true, "open");
  }
  if (!opened?.windowId) {
    saveAgentTabState(opts.stateDir, { ...report.state, records: { ...ctx.records } });
    const last = ctx.errors.at(-1);
    throw new Error(`openWorkspaceAgentTab: could not open ${itemId}${last ? `: ${last.message}` : ""}`);
  }
  return finish("opened", opened.windowId);
}
