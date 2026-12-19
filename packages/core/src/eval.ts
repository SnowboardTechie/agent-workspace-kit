/**
 * Runtime-agnostic paired eval harness.
 *
 * An eval suite is a frozen set of prompt inputs with deterministic output
 * checks. `runEvalSuite` loads an agent folder exactly as `WorkspaceEngine`
 * does (same `buildAgentSystemPrompt`), runs each case through a
 * `ModelClient`, grades the outputs, and optionally compares the result to a
 * baseline run with a preregistered keep/discard rule.
 *
 * Isolation: the harness reads the agent folder through `VaultStore.readFile`
 * / `listFiles` only. It never writes to the vault, never touches a
 * `DurableStore`, and never touches a `GateController`, so eval runs cannot
 * create workspace items, claim idempotency keys, or change gate modes.
 */
import { buildAgentSystemPrompt, loadAgentFolder } from "./agent-folder.ts";
import { normalizeVaultPath, type ModelClient, type VaultStore } from "./runtime.ts";
import type { GateEvalSummary, ModelRef, ProviderPolicy, TokenUsage } from "./types.ts";

export type EvalSplit = "dev" | "holdout";

export type EvalCheck =
  | { readonly kind: "contains"; readonly value: string; readonly caseInsensitive?: boolean }
  | { readonly kind: "not_contains"; readonly value: string; readonly caseInsensitive?: boolean }
  | { readonly kind: "matches"; readonly pattern: string; readonly flags?: string }
  | { readonly kind: "max_chars"; readonly limit: number }
  | { readonly kind: "section_present"; readonly heading: string };

export interface EvalCase {
  readonly id: string;
  readonly title: string;
  readonly split?: EvalSplit;
  readonly promptInput: string;
  readonly checks: readonly EvalCheck[];
}

export interface EvalSuite {
  readonly id: string;
  readonly description?: string;
  readonly agentDir: string;
  readonly cases: readonly EvalCase[];
}

export interface EvalCheckResult {
  readonly check: EvalCheck;
  readonly passed: boolean;
  readonly detail: string;
}

export interface EvalCaseResult {
  readonly caseId: string;
  readonly title: string;
  readonly split: EvalSplit;
  /** The frozen prompt this case ran with; comparisons require it to match. */
  readonly promptInput: string;
  readonly passed: boolean;
  readonly output: string;
  readonly checks: readonly EvalCheckResult[];
  readonly usage: TokenUsage;
}

export interface EvalSplitStats {
  readonly passedCount: number;
  readonly totalCount: number;
  readonly passRate: number;
}

export interface EvalComparison {
  readonly passedDelta: number;
  readonly passRateDelta: number;
  readonly tokenDelta: number;
  readonly regressedCaseIds: readonly string[];
  readonly improvedCaseIds: readonly string[];
  readonly holdoutRegressedCaseIds: readonly string[];
  readonly decision: "keep" | "discard";
  readonly reason: string;
}

export interface EvalRunSummary {
  readonly suiteId: string;
  readonly agentName: string;
  readonly agentDir: string;
  readonly model: ModelRef;
  readonly splitFilter: "all" | EvalSplit;
  readonly runAt: string;
  readonly passedCount: number;
  readonly totalCount: number;
  readonly passRate: number;
  readonly splitBreakdown: {
    readonly dev: EvalSplitStats;
    readonly holdout: EvalSplitStats;
  };
  readonly usage: TokenUsage;
  readonly cases: readonly EvalCaseResult[];
  readonly comparison?: EvalComparison;
}

export class EvalSuiteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalSuiteError";
  }
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

type PlainRecord = Readonly<Record<string, unknown>>;

function isPlainObject(raw: unknown): raw is PlainRecord {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const proto = Object.getPrototypeOf(raw) as unknown;
  return proto === Object.prototype || proto === null;
}

/** Own-property read so keys like `__proto__` or `constructor` never resolve through the prototype. */
function own(rec: PlainRecord, key: string): unknown {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function assertKnownKeys(rec: PlainRecord, allowed: ReadonlySet<string>, where: string): void {
  for (const key of Object.keys(rec)) {
    if (!allowed.has(key)) {
      throw new EvalSuiteError(`${where} has an unknown key "${key}"`);
    }
  }
}

function requireNonEmptyString(rec: PlainRecord, key: string, where: string): string {
  const value = own(rec, key);
  if (typeof value !== "string" || value.trim() === "") {
    throw new EvalSuiteError(`${where} requires a non-empty string "${key}"`);
  }
  return value;
}

function optionalBoolean(rec: PlainRecord, key: string, where: string): boolean | undefined {
  const value = own(rec, key);
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new EvalSuiteError(`${where}: "${key}" must be a boolean`);
  }
  return value;
}

const SUITE_KEYS: ReadonlySet<string> = new Set(["id", "description", "agentDir", "cases"]);
const CASE_KEYS: ReadonlySet<string> = new Set(["id", "title", "split", "promptInput", "checks"]);
const CHECK_KEYS: Readonly<Record<EvalCheck["kind"], ReadonlySet<string>>> = {
  contains: new Set(["kind", "value", "caseInsensitive"]),
  not_contains: new Set(["kind", "value", "caseInsensitive"]),
  matches: new Set(["kind", "pattern", "flags"]),
  max_chars: new Set(["kind", "limit"]),
  section_present: new Set(["kind", "heading"]),
};

function parseCheck(raw: unknown, where: string): EvalCheck {
  if (!isPlainObject(raw)) throw new EvalSuiteError(`${where} must be a JSON object`);
  const kind = own(raw, "kind");
  if (typeof kind !== "string" || !Object.hasOwn(CHECK_KEYS, kind)) {
    throw new EvalSuiteError(`${where} has unknown check kind "${String(kind)}"`);
  }
  const k = kind as EvalCheck["kind"];
  assertKnownKeys(raw, CHECK_KEYS[k], where);
  switch (k) {
    case "contains":
    case "not_contains": {
      const value = own(raw, "value");
      if (typeof value !== "string" || value === "") {
        throw new EvalSuiteError(`${where} (${k}) requires a non-empty string "value"`);
      }
      const caseInsensitive = optionalBoolean(raw, "caseInsensitive", where);
      return { kind: k, value, ...(caseInsensitive !== undefined ? { caseInsensitive } : {}) };
    }
    case "matches": {
      const pattern = requireNonEmptyString(raw, "pattern", `${where} (matches)`);
      const flagsRaw = own(raw, "flags");
      if (flagsRaw !== undefined && typeof flagsRaw !== "string") {
        throw new EvalSuiteError(`${where} (matches): "flags" must be a string`);
      }
      try {
        new RegExp(pattern, flagsRaw);
      } catch (err) {
        throw new EvalSuiteError(
          `${where} (matches) has an invalid regex: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return { kind: "matches", pattern, ...(flagsRaw !== undefined ? { flags: flagsRaw } : {}) };
    }
    case "max_chars": {
      const limit = own(raw, "limit");
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
        throw new EvalSuiteError(`${where} (max_chars) requires a positive integer "limit"`);
      }
      return { kind: "max_chars", limit };
    }
    case "section_present": {
      const heading = requireNonEmptyString(raw, "heading", `${where} (section_present)`);
      return { kind: "section_present", heading: heading.trim() };
    }
  }
}

function parseCase(raw: unknown, where: string): EvalCase {
  if (!isPlainObject(raw)) throw new EvalSuiteError(`${where} must be a JSON object`);
  assertKnownKeys(raw, CASE_KEYS, where);
  const id = requireNonEmptyString(raw, "id", where).trim();
  const caseWhere = `${where} ("${id}")`;
  const title = requireNonEmptyString(raw, "title", caseWhere).trim();
  const splitRaw = own(raw, "split");
  let split: EvalSplit = "dev";
  if (splitRaw !== undefined) {
    if (splitRaw !== "dev" && splitRaw !== "holdout") {
      throw new EvalSuiteError(`${caseWhere} has invalid split "${String(splitRaw)}" (expected "dev" or "holdout")`);
    }
    split = splitRaw;
  }
  const promptInput = requireNonEmptyString(raw, "promptInput", caseWhere);
  const checksRaw = own(raw, "checks");
  if (!Array.isArray(checksRaw) || checksRaw.length === 0) {
    throw new EvalSuiteError(`${caseWhere} requires a non-empty "checks" array`);
  }
  const checks = checksRaw.map((c, i) => parseCheck(c, `${caseWhere} checks[${i}]`));
  return { id, title, split, promptInput, checks };
}

/**
 * Strictly validate a raw JSON value as an `EvalSuite`.
 * Unknown keys, empty fields, duplicate case IDs, invalid regexes, and
 * `agentDir` values that escape the vault root or touch `.git` are refused.
 */
export function parseEvalSuite(raw: unknown, where = "eval suite"): EvalSuite {
  if (!isPlainObject(raw)) throw new EvalSuiteError(`${where} must be a JSON object`);
  assertKnownKeys(raw, SUITE_KEYS, where);
  const id = requireNonEmptyString(raw, "id", where).trim();

  const descriptionRaw = own(raw, "description");
  if (descriptionRaw !== undefined && typeof descriptionRaw !== "string") {
    throw new EvalSuiteError(`${where}: "description" must be a string`);
  }

  const agentDirRaw = requireNonEmptyString(raw, "agentDir", where);
  let agentDir: string;
  try {
    agentDir = normalizeVaultPath(agentDirRaw);
  } catch (err) {
    throw new EvalSuiteError(
      `${where} has invalid agentDir "${agentDirRaw}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!agentDir || agentDir.split("/").some((p) => p.toLowerCase() === ".git")) {
    throw new EvalSuiteError(`${where} has invalid agentDir "${agentDirRaw}"`);
  }

  const casesRaw = own(raw, "cases");
  if (!Array.isArray(casesRaw) || casesRaw.length === 0) {
    throw new EvalSuiteError(`${where} requires a non-empty "cases" array`);
  }
  const seen = new Set<string>();
  const cases = casesRaw.map((c, i) => {
    const parsed = parseCase(c, `${where} cases[${i}]`);
    if (seen.has(parsed.id)) {
      throw new EvalSuiteError(`${where} has duplicate case id "${parsed.id}"`);
    }
    seen.add(parsed.id);
    return parsed;
  });

  return {
    id,
    ...(descriptionRaw !== undefined ? { description: descriptionRaw } : {}),
    agentDir,
    cases,
  };
}

// ---------------------------------------------------------------------------
// Grading
// ---------------------------------------------------------------------------

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function textIncludes(
  output: string,
  check: { readonly value: string; readonly caseInsensitive?: boolean },
): boolean {
  return check.caseInsensitive
    ? output.toLowerCase().includes(check.value.toLowerCase())
    : output.includes(check.value);
}

function evaluateCheck(output: string, check: EvalCheck): EvalCheckResult {
  switch (check.kind) {
    case "contains": {
      const passed = textIncludes(output, check);
      return { check, passed, detail: passed ? `found ${JSON.stringify(check.value)}` : `missing ${JSON.stringify(check.value)}` };
    }
    case "not_contains": {
      const passed = !textIncludes(output, check);
      return { check, passed, detail: passed ? `absent ${JSON.stringify(check.value)}` : `forbidden ${JSON.stringify(check.value)} present` };
    }
    case "matches": {
      const passed = new RegExp(check.pattern, check.flags).test(output);
      return { check, passed, detail: passed ? `matched /${check.pattern}/` : `no match for /${check.pattern}/` };
    }
    case "max_chars": {
      const passed = output.length <= check.limit;
      return { check, passed, detail: `${output.length}/${check.limit} chars` };
    }
    case "section_present": {
      const re = new RegExp(`^#{1,6}\\s+${escapeRegExp(check.heading)}(?:\\s|$)`, "im");
      const passed = re.test(output);
      return { check, passed, detail: passed ? `heading "${check.heading}" present` : `heading "${check.heading}" missing` };
    }
  }
}

/** Grade one model output against a list of deterministic checks. */
export function evaluateOutput(output: string, checks: readonly EvalCheck[]): readonly EvalCheckResult[] {
  return checks.map((check) => evaluateCheck(output, check));
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

/** Order-independent JSON for one flat `EvalCheck` object (keys sorted). */
function canonicalCheck(check: EvalCheck): string {
  const rec = check as unknown as Record<string, unknown>;
  return JSON.stringify(Object.keys(rec).sort().map((k) => [k, rec[k]]));
}

/** Same checks, in the same order, ignoring key order inside each check. */
function sameChecks(a: readonly EvalCheckResult[], b: readonly EvalCheckResult[]): boolean {
  return a.length === b.length && a.every((r, i) => canonicalCheck(r.check) === canonicalCheck(b[i]!.check));
}

function totalTokens(usage: TokenUsage): number {
  return usage.inputTokens + usage.outputTokens;
}

/**
 * Compare a candidate run to a baseline run with a preregistered rule.
 * Both runs must come from the same suite and model, cover exactly the same case IDs with
 * the same `splitFilter`, and each matched case must carry the same `split`,
 * `promptInput`, and `checks`; otherwise the result is `discard`. Deltas are
 * computed over the matched cases.
 *   1. any previously passing case now fails (dev or holdout) -> discard
 *   2. else any previously failing case now passes -> keep
 *   3. else all candidate cases pass and total tokens strictly drop -> keep
 *   4. otherwise -> discard (no measured gain)
 */
export function compareEvalRuns(baseline: EvalRunSummary, candidate: EvalRunSummary): EvalComparison {
  const baselineById = new Map(baseline.cases.map((c) => [c.caseId, c] as const));
  const regressedCaseIds: string[] = [];
  const improvedCaseIds: string[] = [];
  const holdoutRegressedCaseIds: string[] = [];
  let sharedCount = 0;
  let basePassed = 0;
  let candPassed = 0;
  let baseTokens = 0;
  let candTokens = 0;
  const seenCandidateIds = new Set<string>();
  let duplicateCandidateId: string | undefined;
  const contentMismatches: string[] = [];
  for (const cand of candidate.cases) {
    if (seenCandidateIds.has(cand.caseId)) {
      duplicateCandidateId ??= cand.caseId;
      continue;
    }
    seenCandidateIds.add(cand.caseId);
    const base = baselineById.get(cand.caseId);
    if (!base) continue;
    sharedCount += 1;
    const changed: string[] = [];
    if (base.split !== cand.split) changed.push("split");
    if (base.promptInput !== cand.promptInput) changed.push("promptInput");
    if (!sameChecks(base.checks, cand.checks)) changed.push("checks");
    if (changed.length > 0) contentMismatches.push(`${cand.caseId} (${changed.join(", ")})`);
    if (base.passed) basePassed += 1;
    if (cand.passed) candPassed += 1;
    baseTokens += totalTokens(base.usage);
    candTokens += totalTokens(cand.usage);
    if (base.passed && !cand.passed) {
      regressedCaseIds.push(cand.caseId);
      if (cand.split === "holdout" || base.split === "holdout") holdoutRegressedCaseIds.push(cand.caseId);
    } else if (!base.passed && cand.passed) {
      improvedCaseIds.push(cand.caseId);
    }
  }

  const passedDelta = candPassed - basePassed;
  const passRateDelta = sharedCount === 0 ? 0 : (candPassed - basePassed) / sharedCount;
  const tokenDelta = candTokens - baseTokens;
  const base = { passedDelta, passRateDelta, tokenDelta, regressedCaseIds, improvedCaseIds, holdoutRegressedCaseIds };

  if (baseline.suiteId !== candidate.suiteId) {
    return {
      ...base,
      decision: "discard",
      reason: `baseline suite "${baseline.suiteId}" does not match candidate suite "${candidate.suiteId}"`,
    };
  }
  if (baseline.model.provider !== candidate.model.provider || baseline.model.modelId !== candidate.model.modelId) {
    return {
      ...base,
      decision: "discard",
      reason: `baseline model "${baseline.model.provider}/${baseline.model.modelId}" does not match candidate model "${candidate.model.provider}/${candidate.model.modelId}"`,
    };
  }
  if (baselineById.size !== baseline.cases.length) {
    return { ...base, decision: "discard", reason: "baseline repeats a caseId; each case must appear once" };
  }
  if (duplicateCandidateId !== undefined) {
    return {
      ...base,
      decision: "discard",
      reason: `candidate repeats caseId "${duplicateCandidateId}"; each case must appear once`,
    };
  }
  if (candidate.totalCount === 0 || baseline.totalCount === 0 || sharedCount === 0) {
    return {
      ...base,
      decision: "discard",
      reason: "no shared cases between baseline and candidate; nothing comparable was measured",
    };
  }
  if (
    sharedCount !== baselineById.size ||
    sharedCount !== candidate.cases.length ||
    baseline.splitFilter !== candidate.splitFilter
  ) {
    return {
      ...base,
      decision: "discard",
      reason:
        `baseline and candidate must run the same split and case set ` +
        `(baseline split "${baseline.splitFilter}" with ${baselineById.size} case(s), ` +
        `candidate split "${candidate.splitFilter}" with ${candidate.cases.length} case(s), ${sharedCount} shared)`,
    };
  }
  if (contentMismatches.length > 0) {
    return {
      ...base,
      decision: "discard",
      reason: `matched cases changed between baseline and candidate: ${contentMismatches.join("; ")}; rerun the baseline on the same suite`,
    };
  }
  if (regressedCaseIds.length > 0) {
    const holdoutNote =
      holdoutRegressedCaseIds.length > 0 ? ` (holdout: ${holdoutRegressedCaseIds.join(", ")})` : "";
    return {
      ...base,
      decision: "discard",
      reason: `regressed previously passing case(s): ${regressedCaseIds.join(", ")}${holdoutNote}`,
    };
  }
  if (improvedCaseIds.length > 0) {
    return {
      ...base,
      decision: "keep",
      reason: `improved case(s) with zero regressions: ${improvedCaseIds.join(", ")}`,
    };
  }
  if (candPassed === sharedCount && tokenDelta < 0) {
    return {
      ...base,
      decision: "keep",
      reason: `all cases pass with ${-tokenDelta} fewer tokens (simpler/cheaper tie-breaker)`,
    };
  }
  return {
    ...base,
    decision: "discard",
    reason:
      candPassed === sharedCount
        ? "no measured gain: same results and not cheaper"
        : "no measured gain: same results with failing cases",
  };
}

/** Map a full `EvalRunSummary` to the compact advisory summary attached to a gate. */
export function toGateEvalSummary(run: EvalRunSummary): GateEvalSummary {
  return {
    suiteId: run.suiteId,
    runAt: run.runAt,
    passedCount: run.passedCount,
    totalCount: run.totalCount,
    passRate: run.passRate,
    ...(run.splitBreakdown.holdout.totalCount > 0 ? { holdoutPassRate: run.splitBreakdown.holdout.passRate } : {}),
    ...(run.comparison !== undefined ? { decision: run.comparison.decision } : {}),
  };
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface RunEvalSuiteOptions {
  readonly suite: EvalSuite;
  readonly vault: VaultStore;
  readonly modelClient: ModelClient;
  readonly providerPolicy: ProviderPolicy;
  readonly agentDir?: string;
  readonly split?: "all" | EvalSplit;
  readonly baseline?: EvalRunSummary;
  readonly now?: () => Date;
}

function splitStats(cases: readonly EvalCaseResult[], split: EvalSplit): EvalSplitStats {
  const inSplit = cases.filter((c) => c.split === split);
  const passedCount = inSplit.filter((c) => c.passed).length;
  return {
    passedCount,
    totalCount: inSplit.length,
    passRate: inSplit.length === 0 ? 0 : passedCount / inSplit.length,
  };
}

/**
 * Run an eval suite against one agent folder. Read-only and isolated: see the
 * module comment.
 */
export async function runEvalSuite(options: RunEvalSuiteOptions): Promise<EvalRunSummary> {
  const { suite, vault, modelClient, providerPolicy } = options;
  const now = options.now ?? (() => new Date());
  const splitFilter = options.split ?? "all";
  if (splitFilter !== "all" && splitFilter !== "dev" && splitFilter !== "holdout") {
    throw new EvalSuiteError(`invalid split filter "${String(splitFilter)}"`);
  }

  const agentDir = options.agentDir ?? suite.agentDir;
  // loadAgentFolder enforces the provider policy before any model call.
  const agent = await loadAgentFolder(vault, agentDir, providerPolicy);
  const system = buildAgentSystemPrompt(agent);

  const selected = suite.cases.filter(
    (c) => splitFilter === "all" || (c.split ?? "dev") === splitFilter,
  );
  if (selected.length === 0) {
    throw new EvalSuiteError(`suite "${suite.id}" has no cases for split "${splitFilter}"`);
  }

  const runAt = now().toISOString();
  const cases: EvalCaseResult[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let sawCost = false;

  for (const c of selected) {
    const response = await modelClient.complete({
      model: agent.model,
      system,
      prompt: c.promptInput,
      agentName: agent.name,
      taskKey: `eval:${suite.id}:${c.id}`,
    });
    const output = response.text;
    const checks = evaluateOutput(output, c.checks);
    const passed = checks.every((r) => r.passed);

    inputTokens += response.usage.inputTokens;
    outputTokens += response.usage.outputTokens;
    if (typeof response.usage.estimatedCostUsd === "number") {
      sawCost = true;
      costUsd += response.usage.estimatedCostUsd;
    }

    cases.push({
      caseId: c.id,
      title: c.title,
      split: c.split ?? "dev",
      promptInput: c.promptInput,
      passed,
      output,
      checks,
      usage: response.usage,
    });
  }

  const passedCount = cases.filter((c) => c.passed).length;
  const summary: EvalRunSummary = {
    suiteId: suite.id,
    agentName: agent.name,
    agentDir: normalizeVaultPath(agentDir),
    model: agent.model,
    splitFilter,
    runAt,
    passedCount,
    totalCount: cases.length,
    passRate: passedCount / cases.length,
    splitBreakdown: { dev: splitStats(cases, "dev"), holdout: splitStats(cases, "holdout") },
    usage: { inputTokens, outputTokens, ...(sawCost ? { estimatedCostUsd: costUsd } : {}) },
    cases,
  };

  if (options.baseline) {
    return { ...summary, comparison: compareEvalRuns(options.baseline, summary) };
  }
  return summary;
}
