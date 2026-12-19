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
import type { ModelRef, ProviderPolicy, TokenUsage } from "./types.ts";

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

function isSplitFilter(raw: unknown): raw is "all" | EvalSplit {
  return raw === "all" || raw === "dev" || raw === "holdout";
}

function requireNonNegativeNumber(rec: PlainRecord, key: string, where: string): number {
  const value = own(rec, key);
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new EvalSuiteError(`${where} requires a finite non-negative number "${key}"`);
  }
  return value;
}

function optionalString(rec: PlainRecord, key: string, where: string): string | undefined {
  const value = own(rec, key);
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new EvalSuiteError(`${where}: "${key}" must be a string`);
  return value;
}

function parseUsage(raw: unknown, where: string): TokenUsage {
  if (!isPlainObject(raw)) throw new EvalSuiteError(`${where} requires a "usage" object`);
  const usageWhere = `${where} usage`;
  const inputTokens = requireNonNegativeNumber(raw, "inputTokens", usageWhere);
  const outputTokens = requireNonNegativeNumber(raw, "outputTokens", usageWhere);
  const estimatedCostUsd =
    own(raw, "estimatedCostUsd") === undefined ? undefined : requireNonNegativeNumber(raw, "estimatedCostUsd", usageWhere);
  return { inputTokens, outputTokens, ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}) };
}

function parseCheckResult(raw: unknown, where: string): EvalCheckResult {
  if (!isPlainObject(raw)) throw new EvalSuiteError(`${where} must be a JSON object`);
  const check = parseCheck(own(raw, "check"), `${where} check`);
  const passed = optionalBoolean(raw, "passed", where) ?? false;
  const detail = optionalString(raw, "detail", where) ?? "";
  return { check, passed, detail };
}

function parseCaseResult(raw: unknown, where: string): EvalCaseResult {
  if (!isPlainObject(raw)) throw new EvalSuiteError(`${where} must be a JSON object`);
  const caseId = requireNonEmptyString(raw, "caseId", where);
  const caseWhere = `${where} ("${caseId}")`;
  const passed = own(raw, "passed");
  if (typeof passed !== "boolean") throw new EvalSuiteError(`${caseWhere} requires a boolean "passed"`);
  const split = own(raw, "split");
  if (split !== "dev" && split !== "holdout") {
    throw new EvalSuiteError(`${caseWhere} has invalid split "${String(split)}" (expected "dev" or "holdout")`);
  }
  const promptInput = requireNonEmptyString(raw, "promptInput", caseWhere);
  const checksRaw = own(raw, "checks");
  if (!Array.isArray(checksRaw) || checksRaw.length === 0) {
    throw new EvalSuiteError(`${caseWhere} requires a non-empty "checks" array`);
  }
  const checks = checksRaw.map((r, i) => parseCheckResult(r, `${caseWhere} checks[${i}]`));
  const usage = parseUsage(own(raw, "usage"), caseWhere);
  return {
    caseId,
    title: optionalString(raw, "title", caseWhere) ?? caseId,
    split,
    promptInput,
    passed,
    output: optionalString(raw, "output", caseWhere) ?? "",
    checks,
    usage,
  };
}

/**
 * Validate a raw JSON value (a saved scorecard) as an `EvalRunSummary` baseline.
 * Fields a comparison depends on (suite, model, split filter, counts, usage, and
 * each case's ID, result, split, prompt, checks, and usage) are validated
 * strictly, with every check re-parsed through the suite check schema.
 * Descriptive fields (`agentName`, `agentDir`, `runAt`, `title`, `output`,
 * check `passed`/`detail`) are optional; `splitBreakdown` is recomputed from
 * the cases and a stored `comparison` is dropped. Extra keys are ignored, and
 * every read is an own-property read.
 */
export function parseEvalRunSummary(raw: unknown, where = "eval scorecard"): EvalRunSummary {
  if (!isPlainObject(raw)) throw new EvalSuiteError(`${where} must be a JSON object`);
  const suiteId = requireNonEmptyString(raw, "suiteId", where);
  const modelRaw = own(raw, "model");
  if (!isPlainObject(modelRaw)) throw new EvalSuiteError(`${where} requires a "model" object`);
  const model: ModelRef = {
    provider: requireNonEmptyString(modelRaw, "provider", `${where} model`),
    modelId: requireNonEmptyString(modelRaw, "modelId", `${where} model`),
  };
  const splitFilter = own(raw, "splitFilter");
  if (!isSplitFilter(splitFilter)) {
    throw new EvalSuiteError(`${where} has invalid splitFilter "${String(splitFilter)}" (expected "all", "dev", or "holdout")`);
  }
  const passedCount = requireNonNegativeNumber(raw, "passedCount", where);
  const totalCount = requireNonNegativeNumber(raw, "totalCount", where);
  const passRate = requireNonNegativeNumber(raw, "passRate", where);
  const usage = parseUsage(own(raw, "usage"), where);
  const casesRaw = own(raw, "cases");
  if (!Array.isArray(casesRaw)) throw new EvalSuiteError(`${where} requires a "cases" array`);
  const seen = new Set<string>();
  const cases = casesRaw.map((c, i) => {
    const parsed = parseCaseResult(c, `${where} cases[${i}]`);
    if (seen.has(parsed.caseId)) {
      throw new EvalSuiteError(`${where} has duplicate caseId "${parsed.caseId}"`);
    }
    seen.add(parsed.caseId);
    return parsed;
  });
  return {
    suiteId,
    agentName: optionalString(raw, "agentName", where) ?? "",
    agentDir: optionalString(raw, "agentDir", where) ?? "",
    model,
    splitFilter,
    runAt: optionalString(raw, "runAt", where) ?? "",
    passedCount,
    totalCount,
    passRate,
    splitBreakdown: { dev: splitStats(cases, "dev"), holdout: splitStats(cases, "holdout") },
    usage,
    cases,
  };
}

/**
 * The suite cases a run with `splitFilter` covers (a case without `split` is
 * `dev`). Throws `EvalSuiteError` on an invalid filter or when no case matches.
 */
export function selectEvalCases(suite: EvalSuite, splitFilter: "all" | EvalSplit = "all"): readonly EvalCase[] {
  if (!isSplitFilter(splitFilter)) {
    throw new EvalSuiteError(`invalid split filter "${String(splitFilter)}"`);
  }
  const selected = suite.cases.filter((c) => splitFilter === "all" || (c.split ?? "dev") === splitFilter);
  if (selected.length === 0) {
    throw new EvalSuiteError(`suite "${suite.id}" has no cases for split "${splitFilter}"`);
  }
  return selected;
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

/**
 * Order-independent JSON for one flat `EvalCheck` object: keys sorted, and keys
 * whose value is `undefined` dropped (so `{ caseInsensitive: undefined }` equals
 * an omitted key, as it does after a JSON round trip).
 */
function canonicalCheck(check: EvalCheck): string {
  const rec = check as unknown as Record<string, unknown>;
  return JSON.stringify(
    Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort()
      .map((k) => [k, rec[k]]),
  );
}

/** Same checks, in the same order, ignoring key order and undefined keys inside each check. */
function sameChecks(a: readonly EvalCheck[], b: readonly EvalCheck[]): boolean {
  return a.length === b.length && a.every((check, i) => canonicalCheck(check) === canonicalCheck(b[i]!));
}

interface ComparableCase {
  readonly split: EvalSplit;
  readonly promptInput: string;
  readonly checks: readonly EvalCheck[];
}

/** Names of the frozen fields (`split`, `promptInput`, `checks`) that differ between two cases. */
function changedCaseFields(a: ComparableCase, b: ComparableCase): string[] {
  const changed: string[] = [];
  if (a.split !== b.split) changed.push("split");
  if (a.promptInput !== b.promptInput) changed.push("promptInput");
  if (!sameChecks(a.checks, b.checks)) changed.push("checks");
  return changed;
}

function resultChecks(c: EvalCaseResult): readonly EvalCheck[] {
  return c.checks.map((r) => r.check);
}

/**
 * Pre-run check that `baseline` can be compared with a run of `suite` on
 * `model` with `splitFilter`. Returns `undefined` when compatible, or a reason
 * when the baseline's suite, model, split filter, case set, or any matched
 * case's `split`, `promptInput`, or `checks` differ. Never throws: an invalid
 * or empty split selection is also returned as a reason.
 */
export function checkEvalBaselineCompatibility(
  suite: EvalSuite,
  splitFilter: "all" | EvalSplit,
  model: ModelRef,
  baseline: EvalRunSummary,
): string | undefined {
  if (baseline.suiteId !== suite.id) {
    return `baseline suite "${baseline.suiteId}" does not match suite "${suite.id}"`;
  }
  if (baseline.model.provider !== model.provider || baseline.model.modelId !== model.modelId) {
    return `baseline model "${baseline.model.provider}/${baseline.model.modelId}" does not match model "${model.provider}/${model.modelId}"`;
  }
  if (baseline.splitFilter !== splitFilter) {
    return `baseline split "${baseline.splitFilter}" does not match split "${String(splitFilter)}"`;
  }
  const baselineById = new Map<string, EvalCaseResult>();
  for (const c of baseline.cases) {
    if (baselineById.has(c.caseId)) return `baseline repeats caseId "${c.caseId}"; each case must appear once`;
    baselineById.set(c.caseId, c);
  }
  let selected: readonly EvalCase[];
  try {
    selected = selectEvalCases(suite, splitFilter);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  const missing = selected.filter((c) => !baselineById.has(c.id)).map((c) => c.id);
  if (selected.length === 0 || baseline.cases.length !== selected.length || missing.length > 0) {
    const missingNote = missing.length > 0 ? `; missing ${missing.join(", ")}` : "";
    return (
      `baseline covers ${baseline.cases.length} case(s) but split "${splitFilter}" of suite "${suite.id}" ` +
      `selects ${selected.length}${missingNote}`
    );
  }
  const mismatches: string[] = [];
  for (const c of selected) {
    const base = baselineById.get(c.id)!;
    const changed = changedCaseFields(
      { split: c.split ?? "dev", promptInput: c.promptInput, checks: c.checks },
      { split: base.split, promptInput: base.promptInput, checks: resultChecks(base) },
    );
    if (changed.length > 0) mismatches.push(`${c.id} (${changed.join(", ")})`);
  }
  if (mismatches.length > 0) {
    return `suite cases changed since the baseline: ${mismatches.join("; ")}; rerun the baseline on the current suite`;
  }
  return undefined;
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
 *   3. else all candidate cases pass and input tokens strictly drop -> keep
 *      (input tokens only, so live output-token noise never triggers `keep`)
 *   4. otherwise -> discard (no measured gain)
 * `tokenDelta` still reports the input + output token change.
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
  let baseInputTokens = 0;
  let candInputTokens = 0;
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
    const changed = changedCaseFields(
      { split: base.split, promptInput: base.promptInput, checks: resultChecks(base) },
      { split: cand.split, promptInput: cand.promptInput, checks: resultChecks(cand) },
    );
    if (changed.length > 0) contentMismatches.push(`${cand.caseId} (${changed.join(", ")})`);
    if (base.passed) basePassed += 1;
    if (cand.passed) candPassed += 1;
    baseTokens += totalTokens(base.usage);
    candTokens += totalTokens(cand.usage);
    baseInputTokens += base.usage.inputTokens;
    candInputTokens += cand.usage.inputTokens;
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
  const inputTokenDelta = candInputTokens - baseInputTokens;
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
  if (candPassed === sharedCount && inputTokenDelta < 0) {
    return {
      ...base,
      decision: "keep",
      reason: `all cases pass with ${-inputTokenDelta} fewer input tokens (simpler/cheaper prompt tie-breaker)`,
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
  const selected = selectEvalCases(suite, splitFilter);

  const agentDir = options.agentDir ?? suite.agentDir;
  // loadAgentFolder enforces the provider policy before any model call.
  const agent = await loadAgentFolder(vault, agentDir, providerPolicy);
  const system = buildAgentSystemPrompt(agent);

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
