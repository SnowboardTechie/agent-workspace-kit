import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import {
  createInitialAgentTabState,
  reconcileAgentTabs,
  recordFromCandidate,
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
// State-directory lock
// ---------------------------------------------------------------------------------------------

export const AGENT_TABS_LOCK_FILE = "state.lock";
export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
export const DEFAULT_LOCK_STALE_MS = 300_000;
const LOCK_POLL_MS = 25;

interface LockContent {
  readonly pid: number;
  readonly acquiredAtMs: number;
  readonly token?: string;
}

function readLock(lockPath: string): { raw: string; content?: LockContent; mtimeMs: number } | undefined {
  try {
    const raw = readFileSync(lockPath, "utf8");
    const mtimeMs = statSync(lockPath).mtimeMs;
    try {
      const parsed = JSON.parse(raw) as Partial<LockContent>;
      if (typeof parsed.pid === "number" && typeof parsed.acquiredAtMs === "number") {
        return { raw, content: parsed as LockContent, mtimeMs };
      }
    } catch {
      // partially written by a concurrent acquirer, or corrupt
    }
    return { raw, mtimeMs };
  } catch {
    return undefined;
  }
}

function pidIsDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

const RECLAIM_GATE_STALE_MS = 5_000;

function lockIsStale(held: { content?: LockContent; mtimeMs: number }, staleMs: number): boolean {
  const ageMs = Date.now() - (held.content?.acquiredAtMs ?? held.mtimeMs);
  return (held.content !== undefined && pidIsDead(held.content.pid)) || ageMs >= staleMs;
}

/**
 * Remove `<stateDir>/state.lock` only if it is still exactly the lock judged stale (`staleRaw`) and
 * still stale. Reclaimers are serialized by a short-lived `state.lock.reclaim` gate file, and the
 * lock itself is never renamed or relinked, so a live holder's lock is never moved off disk.
 * Returns `true` when the stale lock was removed.
 */
export function reclaimStaleStateLock(
  stateDir: string,
  staleRaw: string,
  staleMs: number = DEFAULT_LOCK_STALE_MS,
): boolean {
  const lockPath = resolveInside(stateDir, AGENT_TABS_LOCK_FILE);
  const gatePath = `${lockPath}.reclaim`;
  let fd: number;
  try {
    fd = openSync(gatePath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // Another reclaimer holds the gate; clear it only if that reclaimer is gone or stuck.
    const gate = readLock(gatePath);
    if (gate && lockIsStale(gate, RECLAIM_GATE_STALE_MS)) rmSync(gatePath, { force: true });
    return false;
  }
  try {
    try {
      writeSync(fd, JSON.stringify({ pid: process.pid, acquiredAtMs: Date.now() }));
    } finally {
      closeSync(fd);
    }
    const current = readLock(lockPath);
    if (current !== undefined && current.raw === staleRaw && lockIsStale(current, staleMs)) {
      rmSync(lockPath, { force: true });
      return true;
    }
    return false;
  } finally {
    rmSync(gatePath, { force: true });
  }
}

async function acquireStateLock(
  stateDir: string,
  timeoutMs: number,
  staleMs: number,
): Promise<() => void> {
  ensurePrivateDir(stateDir);
  const lockPath = resolveInside(stateDir, AGENT_TABS_LOCK_FILE);
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, acquiredAtMs: Date.now(), token }));
      } finally {
        closeSync(fd);
      }
      return () => {
        // Release only our own lock.
        if (readLock(lockPath)?.content?.token === token) rmSync(lockPath, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    // An unreadable lock (a directory, no permission, or released between open and read) falls
    // through to the deadline check and poll below, so this loop always yields and terminates.
    const held = readLock(lockPath);
    if (
      held !== undefined &&
      lockIsStale(held, staleMs) &&
      reclaimStaleStateLock(stateDir, held.raw, staleMs) &&
      Date.now() < deadline
    ) {
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Agent Tabs state ${stateDir} is locked by pid ${held?.content?.pid ?? "unknown"}; try again later`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
}

// ---------------------------------------------------------------------------------------------
// Host runner
// ---------------------------------------------------------------------------------------------

export interface AgentTabsRunnerOptions {
  /** Private, host-only state directory (`state.json`, `state.lock`, `briefings/`, `sessions/`). */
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
  /** How long to wait for another pass holding the state lock (default 5 s). */
  readonly lockTimeoutMs?: number;
  /** Age after which a lock is reclaimed even if its process looks alive (default 5 min). */
  readonly lockStaleMs?: number;
}

export interface ReconcileWorkspaceAgentTabsOptions extends AgentTabsRunnerOptions {
  readonly candidates: readonly AgentTabCandidate[];
  readonly retireItemIds?: readonly string[];
  /** Plan only: no Rex mutations, no file writes, no lock. */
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
  /** `focused`: the tab was already live and was focused; `opened`: a window was opened with focus. */
  readonly outcome: "focused" | "opened";
  readonly windowId: string;
  readonly report: WorkspaceReconcileReport;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getOwn<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

function setOwn<T>(map: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(map, key, { value, enumerable: true, configurable: true, writable: true });
}

/**
 * Copy own entries into a fresh map without prototype pitfalls: a null-prototype map for internal
 * lookups, or a plain JSON-friendly object for persisted state.
 */
function copyRecords<T>(source: Readonly<Record<string, T>>, nullProto: boolean): Record<string, T> {
  const out = (nullProto ? Object.create(null) : {}) as Record<string, T>;
  for (const key of Object.keys(source)) setOwn(out, key, source[key]!);
  return out;
}

interface PassContext {
  readonly opts: AgentTabsRunnerOptions;
  readonly session: string;
  readonly nowMs: number;
  readonly sessionsDir: string;
  /** Null-prototype map of records being updated by this pass. */
  readonly records: Record<string, AgentTabRecord>;
  readonly errors: AgentTabActionError[];
  /** Item whose window this pass should open with focus. */
  readonly focusItemId?: string;
  /** Window opened with focus for `focusItemId` during this pass, if any. */
  focusedWindowId?: string;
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

function noteFocused(ctx: PassContext, itemId: string, focus: boolean, windowId: string): void {
  if (focus && itemId === ctx.focusItemId) ctx.focusedWindowId = windowId;
}

/** Seed and open a fresh conversation for `candidate`, patching the record in `ctx.records`. */
async function launchCandidate(
  ctx: PassContext,
  candidate: AgentTabCandidate,
  focus: boolean,
  action: AgentTabActionError["action"],
): Promise<AgentTabRecord | undefined> {
  const { harness, rex, stateDir } = ctx.opts;
  const itemId = candidate.itemId;
  // Always start from the candidate so a fallback launch never inherits a stale revision, title,
  // label, cwd, window, or conversation from an older record.
  const base = recordFromCandidate(candidate, harness.name, ctx.nowMs);
  let launch: HarnessLaunch;
  let briefingPath: string;
  try {
    briefingPath = writeBriefingFile(stateDir, itemId, candidate.revision, candidate.briefingMarkdown);
    launch = await harness.prepareLaunch({
      itemId,
      title: candidate.title,
      tabLabel: base.tabLabel,
      cwd: candidate.cwd,
      briefingPath,
      briefingMarkdown: candidate.briefingMarkdown,
      sessionsDir: ctx.sessionsDir,
    });
  } catch (error) {
    // Nothing usable was created: forget the record so the next pass spawns again.
    delete ctx.records[itemId];
    ctx.errors.push({ itemId, action, message: message(error) });
    return undefined;
  }
  let record: AgentTabRecord = {
    ...base,
    briefingPath,
    ...(launch.sessionRef !== undefined ? { sessionRef: launch.sessionRef } : {}),
  };
  setOwn(ctx.records, itemId, record);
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
    setOwn(ctx.records, itemId, record);
    noteFocused(ctx, itemId, focus, opened.windowId);
    return record;
  } catch (error) {
    // Keep the seeded conversation; the next pass resumes it because no window is recorded.
    ctx.errors.push({ itemId, action, message: message(error) });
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
    setOwn(ctx.records, record.itemId, next);
    noteFocused(ctx, record.itemId, focus, opened.windowId);
    return next;
  } catch (error) {
    ctx.errors.push({ itemId: record.itemId, action: "resume", message: message(error) });
    return undefined;
  }
}

async function closeQuietly(
  ctx: PassContext,
  itemId: string,
  action: AgentTabActionError["action"],
  windowId: string,
): Promise<boolean> {
  try {
    await ctx.opts.rex.closeWindow(ctx.session, windowId);
    return true;
  } catch (error) {
    ctx.errors.push({ itemId, action, message: message(error) });
    return false;
  }
}

async function performAction(ctx: PassContext, action: AgentTabAction): Promise<void> {
  const focus = action.itemId === ctx.focusItemId;
  switch (action.type) {
    case "spawn":
      await launchCandidate(ctx, action.candidate, focus, "spawn");
      return;
    case "resume": {
      const record = getOwn(ctx.records, action.itemId) ?? action.record;
      await resumeRecord(ctx, record, action.candidate, focus);
      return;
    }
    case "retire":
      if (action.windowId && !(await closeQuietly(ctx, action.itemId, "retire", action.windowId))) {
        // The window is still open: keep the record active so the next pass retries.
        setOwn(ctx.records, action.itemId, action.record);
      }
      return;
    case "refresh_briefing":
      if (
        action.closeWindowId &&
        !(await closeQuietly(ctx, action.itemId, "refresh_briefing", action.closeWindowId))
      ) {
        // The old window is still open: keep the old conversation rather than opening a second one.
        setOwn(ctx.records, action.itemId, action.previous);
        return;
      }
      await launchCandidate(ctx, action.candidate, focus, "refresh_briefing");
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
  const interactions = Object.create(null) as Record<string, InteractionState>;
  for (const record of Object.values(state.records)) {
    if (record.status !== "active") continue;
    try {
      setOwn(interactions, record.itemId, await harness.inspectInteraction({ record }));
    } catch (error) {
      setOwn(interactions, record.itemId, "unknown");
      errors.push({ itemId: record.itemId, action: "inspect", message: message(error) });
    }
  }
  return interactions;
}

interface PassResult {
  readonly report: WorkspaceReconcileReport;
  readonly ctx: PassContext | undefined;
}

interface PassOptions extends ReconcileWorkspaceAgentTabsOptions {
  readonly focusItemId?: string;
}

/** One pass. Callers performing a non-dry pass must hold the state lock. */
async function runPass(opts: PassOptions): Promise<PassResult> {
  const nowMs = (opts.now ?? Date.now)();
  const dryRun = opts.dryRun === true;
  const { rex, harness, stateDir } = opts;
  const errors: AgentTabActionError[] = [];

  const whoami = await rex.whoami();
  const loaded = loadAgentTabState(stateDir, opts.sessionLabel, nowMs);
  // A renamed sibling session keeps the recorded server/session IDs, so the planner sees the
  // session change as a restart and resumes tabs instead of marking them dismissed.
  const state: AgentTabState =
    loaded.sessionLabel === opts.sessionLabel ? loaded : { ...loaded, sessionLabel: opts.sessionLabel };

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
    // `null`: the server was queried and the sibling session is gone, which dry runs must also see.
    liveSessionId: sessionId ?? null,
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

  const sessionsDir = resolveInside(stateDir, AGENT_TABS_SESSIONS_DIR);
  ensurePrivateDir(sessionsDir);
  const ctx: PassContext = {
    opts,
    session: opts.sessionLabel,
    nowMs,
    sessionsDir,
    records: copyRecords(plan.nextState.records, true),
    errors,
    ...(opts.focusItemId !== undefined ? { focusItemId: opts.focusItemId } : {}),
  };
  const snapshot = (): AgentTabState => ({ ...plan.nextState, records: copyRecords(ctx.records, false) });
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

async function withStateLock<T>(opts: AgentTabsRunnerOptions, body: () => Promise<T>): Promise<T> {
  const release = await acquireStateLock(
    opts.stateDir,
    opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    opts.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
  );
  try {
    return await body();
  } finally {
    release();
  }
}

/**
 * One end-to-end reconciliation pass: reads the live Rex server and sibling session, inspects
 * interaction for every active tab, plans with `reconcileAgentTabs`, performs the actions, and
 * persists the next state atomically. Non-dry passes hold an exclusive `state.lock` in the state
 * directory so overlapping triggers never open duplicate windows. Per-item failures are collected in
 * `errors`; only failures that prevent planning (Rex unreachable, unreadable state, lock timeout)
 * reject.
 */
export async function reconcileWorkspaceAgentTabs(
  opts: ReconcileWorkspaceAgentTabsOptions,
): Promise<WorkspaceReconcileReport> {
  if (opts.dryRun === true) return (await runPass(opts)).report;
  return withStateLock(opts, async () => (await runPass(opts)).report);
}

/**
 * On-demand open: reconcile (so restarts and manual closes are recorded first, opening the target
 * with focus if the pass spawns or resumes it), then focus the item's live tab if it already had
 * one, or open it now with focus, even when it was dismissed or is not scheduled to open yet. The
 * whole sequence runs under the state lock.
 */
export async function openWorkspaceAgentTab(
  opts: OpenWorkspaceAgentTabOptions,
): Promise<OpenWorkspaceAgentTabResult> {
  // A single-candidate pass must not prune records of other items (they look candidate-less here).
  const { candidate, pruneAfterMs: _pruneAfterMs, ...runner } = opts;
  const itemId = candidate.itemId;
  return withStateLock(opts, async () => {
    const { report, ctx } = await runPass({ ...runner, candidates: [candidate], focusItemId: itemId });
    if (!ctx) throw new Error("openWorkspaceAgentTab: reconcile pass did not run");

    // runPass already persisted state.json for both of these outcomes.
    if (ctx.focusedWindowId !== undefined) {
      return { itemId, outcome: "opened", windowId: ctx.focusedWindowId, report };
    }

    const existing = getOwn(ctx.records, itemId);
    if (existing?.status === "active" && existing.windowId !== undefined) {
      try {
        await opts.rex.focusWindow(ctx.session, existing.windowId);
        return { itemId, outcome: "focused", windowId: existing.windowId, report };
      } catch (error) {
        ctx.errors.push({ itemId, action: "open", message: message(error) });
      }
    }

    // The pass already tried to open this item with focus and failed: report that rather than
    // trying again (which would double the wait and risk a duplicate window).
    const failedInPass = ctx.errors.find(
      (e) =>
        e.itemId === itemId &&
        (e.action === "spawn" || e.action === "resume" || e.action === "refresh_briefing"),
    );
    if (failedInPass) {
      throw new Error(`openWorkspaceAgentTab: could not open ${itemId}: ${failedInPass.message}`);
    }

    // Re-open the operator's existing conversation when there is one: any active record (including
    // one held at an older revision because it was interacted with), or a dismissed record of the
    // same revision. Retired records and dismissed older revisions start a fresh conversation.
    const canResumeExisting =
      existing?.sessionRef !== undefined &&
      (existing.status === "active" ||
        (existing.status === "dismissed" && existing.revision === candidate.revision));
    let opened: AgentTabRecord | undefined;
    if (canResumeExisting) {
      opened = await resumeRecord(ctx, { ...existing, status: "active" }, candidate, true);
    } else {
      opened = await launchCandidate(ctx, candidate, true, "open");
    }
    const state = { ...report.state, records: copyRecords(ctx.records, false) };
    saveAgentTabState(opts.stateDir, state);
    if (!opened?.windowId) {
      const last = ctx.errors.at(-1);
      throw new Error(`openWorkspaceAgentTab: could not open ${itemId}${last ? `: ${last.message}` : ""}`);
    }
    return { itemId, outcome: "opened", windowId: opened.windowId, report: { ...report, state } };
  });
}
