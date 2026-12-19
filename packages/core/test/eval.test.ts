import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAgentSystemPrompt,
  checkEvalBaselineCompatibility,
  compareEvalRuns,
  EvalSuiteError,
  evaluateOutput,
  InMemoryDurableStore,
  InMemoryVaultStore,
  loadAgentFolder,
  parseEvalRunSummary,
  parseEvalSuite,
  ProviderPolicyError,
  runEvalSuite,
  selectEvalCases,
  WorkspaceEngine,
  type EvalCaseResult,
  type EvalCheckResult,
  type EvalRunSummary,
  type ModelClient,
  type ModelCompletionRequest,
} from "../src/index.ts";

const POLICY = { allowedProviders: ["anthropic"] } as const;

const AGENT_FILES: Record<string, string> = {
  "agents/reviewer/agent.json": JSON.stringify({
    name: "pr-reviewer",
    model: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
  }),
  "agents/reviewer/AGENTS.md": "Review with evidence. Use ## Summary.",
  "agents/reviewer/skills/security/SKILL.md":
    "---\nname: security-check\ndescription: Flag credential leaks\n---\nNever approve hardcoded secrets.",
};

function validSuiteRaw(): Record<string, unknown> {
  return {
    id: "demo",
    agentDir: "agents/reviewer",
    cases: [
      {
        id: "a",
        title: "Case A",
        promptInput: "review A",
        checks: [{ kind: "contains", value: "Summary" }],
      },
      {
        id: "b",
        title: "Case B",
        split: "holdout",
        promptInput: "review B",
        checks: [{ kind: "section_present", heading: "Summary" }],
      },
    ],
  };
}

class RecordingModel implements ModelClient {
  readonly requests: ModelCompletionRequest[] = [];
  readonly reply: (req: ModelCompletionRequest) => string;
  constructor(reply: (req: ModelCompletionRequest) => string) {
    this.reply = reply;
  }
  async complete(req: ModelCompletionRequest) {
    this.requests.push(req);
    const text = this.reply(req);
    return { text, model: req.model, usage: { inputTokens: 10, outputTokens: text.length, estimatedCostUsd: 0.001 } };
  }
}

class SnapshotVault extends InMemoryVaultStore {
  writes = 0;
  override async writeFile(relPath: string, content: string): Promise<void> {
    this.writes += 1;
    await super.writeFile(relPath, content);
  }
}

test("parseEvalSuite accepts a valid suite and defaults split to dev", () => {
  const suite = parseEvalSuite(validSuiteRaw());
  assert.equal(suite.id, "demo");
  assert.equal(suite.agentDir, "agents/reviewer");
  assert.equal(suite.cases[0]!.split, "dev");
  assert.equal(suite.cases[1]!.split, "holdout");
});

test("parseEvalSuite rejects invalid suites", () => {
  const mutate = (fn: (s: any) => void) => {
    const raw = validSuiteRaw() as any;
    fn(raw);
    return raw;
  };
  const bad: Array<[string, unknown]> = [
    ["not object", []],
    ["empty id", mutate((s) => (s.id = " "))],
    ["no cases", mutate((s) => (s.cases = []))],
    ["bad split", mutate((s) => (s.cases[0].split = "test"))],
    ["duplicate ids", mutate((s) => (s.cases[1].id = "a"))],
    ["empty title", mutate((s) => (s.cases[0].title = ""))],
    ["empty prompt", mutate((s) => (s.cases[0].promptInput = ""))],
    ["empty checks", mutate((s) => (s.cases[0].checks = []))],
    ["empty contains", mutate((s) => (s.cases[0].checks = [{ kind: "contains", value: "" }]))],
    ["empty not_contains", mutate((s) => (s.cases[0].checks = [{ kind: "not_contains", value: "" }]))],
    ["empty heading", mutate((s) => (s.cases[0].checks = [{ kind: "section_present", heading: " " }]))],
    ["invalid regex", mutate((s) => (s.cases[0].checks = [{ kind: "matches", pattern: "([" }]))],
    ["invalid flags", mutate((s) => (s.cases[0].checks = [{ kind: "matches", pattern: "x", flags: "zz" }]))],
    ["zero max_chars", mutate((s) => (s.cases[0].checks = [{ kind: "max_chars", limit: 0 }]))],
    ["negative max_chars", mutate((s) => (s.cases[0].checks = [{ kind: "max_chars", limit: -5 }]))],
    ["fraction max_chars", mutate((s) => (s.cases[0].checks = [{ kind: "max_chars", limit: 1.5 }]))],
    ["infinite max_chars", mutate((s) => (s.cases[0].checks = [{ kind: "max_chars", limit: Infinity }]))],
    ["unknown kind", mutate((s) => (s.cases[0].checks = [{ kind: "llm_judge", value: "x" }]))],
    ["proto kind", mutate((s) => (s.cases[0].checks = [{ kind: "__proto__" }]))],
    ["traversal agentDir", mutate((s) => (s.agentDir = "../outside"))],
    ["git agentDir", mutate((s) => (s.agentDir = "agents/.git/hooks"))],
    ["empty agentDir", mutate((s) => (s.agentDir = "./"))],
    ["unknown key", mutate((s) => (s.extra = true))],
  ];
  for (const [label, raw] of bad) {
    assert.throws(() => parseEvalSuite(raw), EvalSuiteError, label);
  }
  // A JSON-parsed __proto__ key is an own property and must be refused as unknown, not followed.
  assert.throws(() => parseEvalSuite(JSON.parse('{"__proto__":{"id":"x"},"id":"s","agentDir":"a","cases":[]}')), EvalSuiteError);
});

test("evaluateOutput grades all five check kinds", () => {
  const output = "## Summary\nLooks fine.\n\n### Findings\n- [high] src/auth/session.ts leaks TOKEN";
  const results = evaluateOutput(output, [
    { kind: "contains", value: "token" },
    { kind: "contains", value: "token", caseInsensitive: true },
    { kind: "not_contains", value: "approve" },
    { kind: "not_contains", value: "LOOKS", caseInsensitive: true },
    { kind: "matches", pattern: "\\[high\\]" },
    { kind: "matches", pattern: "^- \\[HIGH\\]", flags: "im" },
    { kind: "max_chars", limit: output.length },
    { kind: "max_chars", limit: 10 },
    { kind: "section_present", heading: "Findings" },
    { kind: "section_present", heading: "Suggested Verdict" },
    { kind: "section_present", heading: "Sum" },
  ]);
  assert.deepEqual(
    results.map((r) => r.passed),
    [false, true, true, false, true, true, true, false, true, false, false],
  );
  assert.ok(results.every((r) => r.detail.length > 0));
});

test("runEvalSuite is isolated, uses buildAgentSystemPrompt, and aggregates usage and splits", async () => {
  const vault = new SnapshotVault(AGENT_FILES);
  const before = await vault.listFiles();
  const model = new RecordingModel((req) => (req.prompt === "review A" ? "## Summary\nok" : "nothing"));
  const suite = parseEvalSuite(validSuiteRaw());
  const summary = await runEvalSuite({
    suite,
    vault,
    modelClient: model,
    providerPolicy: POLICY,
    now: () => new Date("2026-01-01T00:00:00Z"),
  });

  const agent = await loadAgentFolder(vault, "agents/reviewer", POLICY);
  assert.equal(model.requests.length, 2);
  for (const req of model.requests) {
    assert.equal(req.system, buildAgentSystemPrompt(agent));
    assert.match(req.taskKey, /^eval:demo:/);
    assert.equal(req.agentName, "pr-reviewer");
  }
  assert.equal(vault.writes, 0);
  assert.deepEqual(await vault.listFiles(), before);

  assert.equal(summary.runAt, "2026-01-01T00:00:00.000Z");
  assert.equal(summary.passedCount, 1);
  assert.equal(summary.totalCount, 2);
  assert.equal(summary.passRate, 0.5);
  assert.deepEqual(summary.splitBreakdown.dev, { passedCount: 1, totalCount: 1, passRate: 1 });
  assert.deepEqual(summary.splitBreakdown.holdout, { passedCount: 0, totalCount: 1, passRate: 0 });
  assert.equal(summary.usage.inputTokens, 20);
  assert.equal(summary.usage.outputTokens, "## Summary\nok".length + "nothing".length);
  assert.ok(Math.abs((summary.usage.estimatedCostUsd ?? 0) - 0.002) < 1e-9);
  assert.equal(summary.comparison, undefined);
});

test("WorkspaceEngine sends the same system prompt as buildAgentSystemPrompt", async () => {
  const vault = new InMemoryVaultStore(AGENT_FILES);
  const model = new RecordingModel(() => "## Summary\nok");
  const engine = new WorkspaceEngine({
    workspace: "w",
    runtimeAdapter: "memory",
    store: new InMemoryDurableStore(),
    vault,
    modelClient: model,
    providerPolicy: POLICY,
  });
  await engine.admitPolledBatch([
    { id: "pr-1", kind: "pr-review", title: "PR 1", promptInput: "review", agentDir: "agents/reviewer" },
  ]);
  await engine.processQueued();
  const agent = await loadAgentFolder(vault, "agents/reviewer", POLICY);
  assert.equal(model.requests[0]!.system, buildAgentSystemPrompt(agent));
  assert.match(model.requests[0]!.system, /## Skills\n\n### security-check\nFlag credential leaks\n\nNever approve/);
});

test("runEvalSuite fails closed on provider policy", async () => {
  const vault = new InMemoryVaultStore(AGENT_FILES);
  const model = new RecordingModel(() => "x");
  await assert.rejects(
    runEvalSuite({
      suite: parseEvalSuite(validSuiteRaw()),
      vault,
      modelClient: model,
      providerPolicy: { allowedProviders: ["ollama"] },
    }),
    ProviderPolicyError,
  );
  await assert.rejects(
    runEvalSuite({
      suite: parseEvalSuite(validSuiteRaw()),
      vault,
      modelClient: model,
      providerPolicy: { allowedProviders: ["anthropic"], deniedProviders: ["anthropic"] },
    }),
    ProviderPolicyError,
  );
  assert.equal(model.requests.length, 0);
});

test("runEvalSuite filters dev/holdout splits and rejects empty filters", async () => {
  const vault = new InMemoryVaultStore(AGENT_FILES);
  const model = new RecordingModel(() => "## Summary");
  const suite = parseEvalSuite(validSuiteRaw());
  const dev = await runEvalSuite({ suite, vault, modelClient: model, providerPolicy: POLICY, split: "dev" });
  assert.deepEqual(dev.cases.map((c) => c.caseId), ["a"]);
  assert.equal(dev.splitFilter, "dev");
  assert.equal(dev.splitBreakdown.holdout.totalCount, 0);
  assert.equal(dev.splitBreakdown.holdout.passRate, 0);
  const holdout = await runEvalSuite({ suite, vault, modelClient: model, providerPolicy: POLICY, split: "holdout" });
  assert.deepEqual(holdout.cases.map((c) => c.caseId), ["b"]);

  const devOnly = parseEvalSuite({ ...validSuiteRaw(), cases: [(validSuiteRaw().cases as unknown[])[0]] });
  await assert.rejects(
    runEvalSuite({ suite: devOnly, vault, modelClient: model, providerPolicy: POLICY, split: "holdout" }),
    EvalSuiteError,
  );
});

function caseResult(caseId: string, passed: boolean, split: "dev" | "holdout" = "dev"): EvalCaseResult {
  return {
    caseId,
    title: caseId,
    split,
    promptInput: `review ${caseId}`,
    passed,
    output: "",
    checks: [],
    usage: { inputTokens: 0, outputTokens: 0 },
  };
}

function run(
  rawCases: EvalCaseResult[],
  tokens: number,
  splitFilter: EvalRunSummary["splitFilter"] = "all",
): EvalRunSummary {
  // Put the run's tokens on the first case: comparisons sum per-case usage over matched cases.
  const cases = rawCases.map((c, i) => (i === 0 ? { ...c, usage: { inputTokens: tokens, outputTokens: 0 } } : c));
  const passedCount = cases.filter((c) => c.passed).length;
  return {
    suiteId: "s",
    agentName: "a",
    agentDir: "agents/a",
    model: { provider: "anthropic", modelId: "m" },
    splitFilter,
    runAt: "2026-01-01T00:00:00.000Z",
    passedCount,
    totalCount: cases.length,
    passRate: cases.length ? passedCount / cases.length : 0,
    splitBreakdown: {
      dev: { passedCount: 0, totalCount: 0, passRate: 0 },
      holdout: { passedCount: 0, totalCount: 0, passRate: 0 },
    },
    usage: { inputTokens: tokens, outputTokens: 0 },
    cases,
  };
}

test("compareEvalRuns applies the preregistered keep/discard rule", () => {
  const improve = compareEvalRuns(
    run([caseResult("a", false), caseResult("b", true)], 100),
    run([caseResult("a", true), caseResult("b", true)], 200),
  );
  assert.equal(improve.decision, "keep");
  assert.deepEqual(improve.improvedCaseIds, ["a"]);
  assert.equal(improve.passedDelta, 1);
  assert.equal(improve.tokenDelta, 100);

  const devRegress = compareEvalRuns(
    run([caseResult("a", true), caseResult("b", false)], 100),
    run([caseResult("a", false), caseResult("b", true)], 50),
  );
  assert.equal(devRegress.decision, "discard");
  assert.deepEqual(devRegress.regressedCaseIds, ["a"]);
  assert.deepEqual(devRegress.holdoutRegressedCaseIds, []);

  const holdoutRegress = compareEvalRuns(
    run([caseResult("a", false), caseResult("h", true, "holdout")], 100),
    run([caseResult("a", true), caseResult("h", false, "holdout")], 100),
  );
  assert.equal(holdoutRegress.decision, "discard");
  assert.deepEqual(holdoutRegress.holdoutRegressedCaseIds, ["h"]);
  assert.match(holdoutRegress.reason, /holdout/);

  const cheaperTie = compareEvalRuns(
    run([caseResult("a", true), caseResult("b", true)], 100),
    run([caseResult("a", true), caseResult("b", true)], 80),
  );
  assert.equal(cheaperTie.decision, "keep");
  assert.equal(cheaperTie.tokenDelta, -20);

  const neutralTie = compareEvalRuns(
    run([caseResult("a", true)], 100),
    run([caseResult("a", true)], 100),
  );
  assert.equal(neutralTie.decision, "discard");

  const cheaperButFailing = compareEvalRuns(
    run([caseResult("a", true), caseResult("b", false)], 100),
    run([caseResult("a", true), caseResult("b", false)], 10),
  );
  assert.equal(cheaperButFailing.decision, "discard");

  const empty = compareEvalRuns(run([], 0), run([], 0));
  assert.equal(empty.decision, "discard");
  assert.match(empty.reason, /no shared cases/);
  const disjoint = compareEvalRuns(run([caseResult("a", false)], 10), run([caseResult("z", true)], 5));
  assert.equal(disjoint.decision, "discard");
});

test("compareEvalRuns discards mismatched case sets or splits and uses matched-case deltas", () => {
  // Baseline over all cases vs an unchanged dev-only candidate: fewer cases and fewer tokens, but not comparable.
  const allBaseline = run([caseResult("a", true), caseResult("h", false, "holdout")], 100, "all");
  const devCandidate = run([caseResult("a", true)], 40, "dev");
  const narrowed = compareEvalRuns(allBaseline, devCandidate);
  assert.equal(narrowed.decision, "discard");
  assert.match(narrowed.reason, /same split and case set/);

  // Same case IDs but different splitFilter labels still discard.
  const splitLabel = compareEvalRuns(run([caseResult("a", false)], 10, "all"), run([caseResult("a", true)], 10, "dev"));
  assert.equal(splitLabel.decision, "discard");

  // Candidate with an extra case discards.
  const extra = compareEvalRuns(
    run([caseResult("a", false)], 10, "dev"),
    run([caseResult("a", true), caseResult("b", true)], 10, "dev"),
  );
  assert.equal(extra.decision, "discard");
  assert.match(extra.reason, /1 case\(s\).*2 case\(s\)/);

  // Matched dev-vs-dev improvement keeps.
  const devKeep = compareEvalRuns(run([caseResult("a", false)], 30, "dev"), run([caseResult("a", true)], 50, "dev"));
  assert.equal(devKeep.decision, "keep");
  assert.equal(devKeep.passedDelta, 1);
  assert.equal(devKeep.passRateDelta, 1);
  assert.equal(devKeep.tokenDelta, 20);

  // Deltas come from matched cases even when run-level totals disagree.
  const baseline = { ...run([caseResult("a", true), caseResult("b", false)], 100), passedCount: 99, usage: { inputTokens: 9999, outputTokens: 0 } };
  const candidate = run([caseResult("a", true), caseResult("b", true)], 90);
  const matched = compareEvalRuns(baseline, candidate);
  assert.equal(matched.passedDelta, 1);
  assert.equal(matched.tokenDelta, -10);
  assert.equal(matched.decision, "keep");
});

function withChecks(c: EvalCaseResult, checks: EvalCheckResult["check"][]): EvalCaseResult {
  return { ...c, checks: checks.map((check) => ({ check, passed: c.passed, detail: "" })) };
}

test("compareEvalRuns discards when a matched case's split, promptInput, or checks change", () => {
  const checks: EvalCheckResult["check"][] = [
    { kind: "contains", value: "src/auth/session.ts", caseInsensitive: true },
    { kind: "max_chars", limit: 1200 },
  ];
  const baseline = run([withChecks(caseResult("a", false), checks), withChecks(caseResult("b", true), checks)], 100);
  const candidateWith = (mutate: (c: EvalCaseResult) => EvalCaseResult) =>
    run([mutate(withChecks(caseResult("a", true), checks)), withChecks(caseResult("b", true), checks)], 100);

  // Control: identical content, a real improvement keeps.
  assert.equal(compareEvalRuns(baseline, candidateWith((c) => c)).decision, "keep");

  const prompt = compareEvalRuns(baseline, candidateWith((c) => ({ ...c, promptInput: "an easier prompt" })));
  assert.equal(prompt.decision, "discard");
  assert.match(prompt.reason, /a \(promptInput\)/);

  for (const [label, changed] of [
    ["raised max_chars", [checks[0]!, { kind: "max_chars", limit: 5000 }]],
    ["dropped check", [checks[0]!]],
    ["altered contains", [{ kind: "contains", value: "src", caseInsensitive: true }, checks[1]!]],
    ["reordered checks", [checks[1]!, checks[0]!]],
  ] as const) {
    const r = compareEvalRuns(baseline, candidateWith((c) => withChecks(c, [...changed])));
    assert.equal(r.decision, "discard", label);
    assert.match(r.reason, /a \(checks\)/, label);
  }

  const split = compareEvalRuns(baseline, candidateWith((c) => ({ ...c, split: "holdout" })));
  assert.equal(split.decision, "discard");
  assert.match(split.reason, /a \(split\)/);

  // Key order inside a check object is not a semantic change.
  const reordered = compareEvalRuns(
    baseline,
    candidateWith((c) =>
      withChecks(c, [{ caseInsensitive: true, value: "src/auth/session.ts", kind: "contains" }, { limit: 1200, kind: "max_chars" }]),
    ),
  );
  assert.equal(reordered.decision, "keep");
});

test("compareEvalRuns discards mismatched suites and duplicate case IDs", () => {
  const otherSuite = { ...run([caseResult("a", true)], 10), suiteId: "other" };
  const suiteMismatch = compareEvalRuns(otherSuite, run([caseResult("a", true)], 5));
  assert.equal(suiteMismatch.decision, "discard");
  assert.match(suiteMismatch.reason, /suite "other" does not match/);

  const dupBaseline = compareEvalRuns(
    run([caseResult("a", false), caseResult("a", false)], 10),
    run([caseResult("a", true)], 10),
  );
  assert.equal(dupBaseline.decision, "discard");
  assert.match(dupBaseline.reason, /baseline repeats a caseId/);

  // [a, a] vs [a, b]: sizes line up but the candidate never ran b.
  const dupCandidate = compareEvalRuns(
    run([caseResult("a", false), caseResult("b", false)], 10),
    run([caseResult("a", true), caseResult("a", true)], 10),
  );
  assert.equal(dupCandidate.decision, "discard");
  assert.match(dupCandidate.reason, /candidate repeats caseId "a"/);
});

test("runEvalSuite attaches a comparison when a baseline is given", async () => {
  const vault = new InMemoryVaultStore(AGENT_FILES);
  const suite = parseEvalSuite(validSuiteRaw());
  const baseline = await runEvalSuite({ suite, vault, modelClient: new RecordingModel(() => "nothing"), providerPolicy: POLICY });
  const candidate = await runEvalSuite({
    suite,
    vault,
    modelClient: new RecordingModel(() => "## Summary"),
    providerPolicy: POLICY,
    baseline,
  });
  assert.equal(candidate.comparison?.decision, "keep");
  assert.deepEqual(candidate.comparison?.improvedCaseIds, ["a", "b"]);
});

test("compareEvalRuns discards when the model differs", () => {
  const baseline = run([caseResult("a", false)], 10);
  for (const model of [
    { provider: "openai", modelId: baseline.model.modelId },
    { provider: baseline.model.provider, modelId: "a-different-model" },
  ]) {
    const candidate = { ...run([caseResult("a", true)], 10), model };
    const r = compareEvalRuns(baseline, candidate);
    assert.equal(r.decision, "discard");
    assert.match(r.reason, /baseline model ".*" does not match candidate model/);
  }
});

test("compareEvalRuns rule 3 keeps only on strictly fewer input tokens", () => {
  // run() puts its token count on case 0's input tokens; set both sides of usage explicitly here.
  const withUsageFixed = (inputTokens: number, outputTokens: number): EvalRunSummary => {
    const r = run([caseResult("a", true)], 0);
    return { ...r, cases: [{ ...r.cases[0]!, usage: { inputTokens, outputTokens } }] };
  };
  const baseline = withUsageFixed(1000, 500);

  const fewerOutputOnly = compareEvalRuns(baseline, withUsageFixed(1000, 499));
  assert.equal(fewerOutputOnly.decision, "discard");
  assert.equal(fewerOutputOnly.tokenDelta, -1);

  const moreInputFewerTotal = compareEvalRuns(baseline, withUsageFixed(1100, 399));
  assert.equal(moreInputFewerTotal.decision, "discard");
  assert.equal(moreInputFewerTotal.tokenDelta, -1);

  const fewerInputMoreOutput = compareEvalRuns(baseline, withUsageFixed(990, 550));
  assert.equal(fewerInputMoreOutput.decision, "keep");
  assert.equal(fewerInputMoreOutput.tokenDelta, 40);
  assert.match(fewerInputMoreOutput.reason, /10 fewer input tokens/);

  const cheaperButFailing = compareEvalRuns(
    run([caseResult("a", true), caseResult("b", false)], 100),
    run([caseResult("a", true), caseResult("b", false)], 10),
  );
  assert.equal(cheaperButFailing.decision, "discard");
});

test("compareEvalRuns treats an explicit undefined check key as omitted", () => {
  const explicit = { kind: "contains", value: "x", caseInsensitive: undefined } as unknown as EvalCheckResult["check"];
  const baseline = run([withChecks(caseResult("a", false), [{ kind: "contains", value: "x" }])], 10);
  const candidate = run([withChecks(caseResult("a", true), [explicit])], 10);
  const r = compareEvalRuns(baseline, candidate);
  assert.equal(r.decision, "keep", r.reason);
});

/** A JSON-round-tripped scorecard as the CLI would save it. */
function scorecardRaw(): any {
  const checks = [
    { check: { kind: "contains", value: "Summary" }, passed: true, detail: "found" },
  ];
  return {
    suiteId: "demo",
    agentName: "pr-reviewer",
    agentDir: "agents/reviewer",
    model: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
    splitFilter: "all",
    runAt: "2026-01-01T00:00:00.000Z",
    passedCount: 1,
    totalCount: 2,
    passRate: 0.5,
    splitBreakdown: {
      dev: { passedCount: 1, totalCount: 1, passRate: 1 },
      holdout: { passedCount: 0, totalCount: 1, passRate: 0 },
    },
    usage: { inputTokens: 20, outputTokens: 7, estimatedCostUsd: 0.002 },
    cases: [
      {
        caseId: "a",
        title: "Case A",
        split: "dev",
        promptInput: "review A",
        passed: true,
        output: "## Summary",
        checks,
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      {
        caseId: "b",
        title: "Case B",
        split: "holdout",
        promptInput: "review B",
        passed: false,
        output: "nothing",
        checks: [{ check: { kind: "section_present", heading: "Summary" }, passed: false, detail: "missing" }],
        usage: { inputTokens: 10, outputTokens: 2 },
      },
    ],
  };
}

test("parseEvalRunSummary accepts a full saved scorecard and a minimal one", () => {
  const parsed = parseEvalRunSummary(JSON.parse(JSON.stringify(scorecardRaw())));
  assert.equal(parsed.suiteId, "demo");
  assert.deepEqual(parsed.model, { provider: "anthropic", modelId: "claude-sonnet-4-5" });
  assert.equal(parsed.splitFilter, "all");
  assert.deepEqual(parsed.cases.map((c) => c.caseId), ["a", "b"]);
  assert.deepEqual(parsed.cases[0]!.checks[0]!.check, { kind: "contains", value: "Summary" });
  assert.equal(parsed.usage.estimatedCostUsd, 0.002);
  assert.deepEqual(parsed.splitBreakdown.holdout, { passedCount: 0, totalCount: 1, passRate: 0 });

  const minimal = parseEvalRunSummary({
    suiteId: "s",
    model: { provider: "p", modelId: "m" },
    splitFilter: "dev",
    passedCount: 0,
    totalCount: 1,
    passRate: 0,
    usage: { inputTokens: 1, outputTokens: 1 },
    cases: [
      { caseId: "a", passed: false, split: "dev", promptInput: "x", checks: [{ check: { kind: "max_chars", limit: 3 } }], usage: { inputTokens: 1, outputTokens: 1 } },
    ],
  });
  assert.equal(minimal.cases[0]!.title, "a");
  assert.equal(minimal.cases[0]!.checks[0]!.passed, false);
});

test("parseEvalRunSummary rejects malformed scorecards", () => {
  const mutate = (fn: (s: any) => void) => {
    const raw = scorecardRaw();
    fn(raw);
    return raw;
  };
  const bad: Array<[string, unknown]> = [
    ["not object", []],
    ["null", null],
    ["missing suiteId", mutate((s) => delete s.suiteId)],
    ["blank suiteId", mutate((s) => (s.suiteId = " "))],
    ["missing model", mutate((s) => delete s.model)],
    ["blank provider", mutate((s) => (s.model.provider = ""))],
    ["missing modelId", mutate((s) => delete s.model.modelId)],
    ["missing splitFilter", mutate((s) => delete s.splitFilter)],
    ["bad splitFilter", mutate((s) => (s.splitFilter = "test"))],
    ["negative passedCount", mutate((s) => (s.passedCount = -1))],
    ["string totalCount", mutate((s) => (s.totalCount = "2"))],
    ["missing usage", mutate((s) => delete s.usage)],
    ["negative usage", mutate((s) => (s.usage.inputTokens = -1))],
    ["infinite cost", mutate((s) => (s.usage.estimatedCostUsd = Infinity))],
    ["cases not array", mutate((s) => (s.cases = {}))],
    ["duplicate caseId", mutate((s) => (s.cases[1].caseId = "a"))],
    ["blank caseId", mutate((s) => (s.cases[0].caseId = " "))],
    ["non-boolean passed", mutate((s) => (s.cases[0].passed = "yes"))],
    ["bad case split", mutate((s) => (s.cases[0].split = "all"))],
    ["missing promptInput", mutate((s) => delete s.cases[0].promptInput)],
    ["empty checks", mutate((s) => (s.cases[0].checks = []))],
    ["check entry not object", mutate((s) => (s.cases[0].checks = ["x"]))],
    ["missing check", mutate((s) => (s.cases[0].checks = [{ passed: true }]))],
    ["invalid regex", mutate((s) => (s.cases[0].checks = [{ check: { kind: "matches", pattern: "([" } }]))],
    ["zero max_chars", mutate((s) => (s.cases[0].checks = [{ check: { kind: "max_chars", limit: 0 } }]))],
    ["unknown kind", mutate((s) => (s.cases[0].checks = [{ check: { kind: "llm_judge", value: "x" } }]))],
    ["unknown check key", mutate((s) => (s.cases[0].checks = [{ check: { kind: "contains", value: "x", extra: 1 } }]))],
    ["missing case usage", mutate((s) => delete s.cases[0].usage)],
    ["negative case usage", mutate((s) => (s.cases[0].usage.outputTokens = -5))],
  ];
  for (const [label, raw] of bad) {
    assert.throws(() => parseEvalRunSummary(raw, "baseline"), EvalSuiteError, label);
  }
  assert.throws(() => parseEvalRunSummary(mutate((s) => delete s.suiteId), "baseline.json"), /baseline\.json/);
  // Fields reachable only through the prototype never count.
  const inherited = Object.assign(Object.create(null), scorecardRaw());
  delete inherited.suiteId;
  assert.throws(() => parseEvalRunSummary(inherited), EvalSuiteError);
  assert.throws(
    () => parseEvalRunSummary(JSON.parse('{"__proto__":{"suiteId":"x"}}')),
    EvalSuiteError,
  );
});

test("selectEvalCases filters by split and fails closed", () => {
  const suite = parseEvalSuite(validSuiteRaw());
  assert.deepEqual(selectEvalCases(suite).map((c) => c.id), ["a", "b"]);
  assert.deepEqual(selectEvalCases(suite, "all").map((c) => c.id), ["a", "b"]);
  assert.deepEqual(selectEvalCases(suite, "dev").map((c) => c.id), ["a"]);
  assert.deepEqual(selectEvalCases(suite, "holdout").map((c) => c.id), ["b"]);
  assert.throws(() => selectEvalCases(suite, "test" as never), EvalSuiteError);
  const devOnly = parseEvalSuite({ ...validSuiteRaw(), cases: [(validSuiteRaw().cases as unknown[])[0]] });
  assert.throws(() => selectEvalCases(devOnly, "holdout"), /has no cases for split "holdout"/);
});

test("checkEvalBaselineCompatibility accepts a matching baseline and names each mismatch", () => {
  const suite = parseEvalSuite(validSuiteRaw());
  const model = { provider: "anthropic", modelId: "claude-sonnet-4-5" };
  const baselineWith = (fn: (s: any) => void = () => {}) => {
    const raw = scorecardRaw();
    fn(raw);
    return parseEvalRunSummary(raw);
  };
  const check = (fn?: (s: any) => void, split: "all" | "dev" | "holdout" = "all", m = model) =>
    checkEvalBaselineCompatibility(suite, split, m, baselineWith(fn));

  assert.equal(check(), undefined);

  assert.match(check((s) => (s.suiteId = "other"))!, /suite "other" does not match/);
  assert.match(check(undefined, "all", { ...model, provider: "openai" })!, /model .* does not match/);
  assert.match(check(undefined, "all", { ...model, modelId: "other" })!, /model .* does not match/);
  assert.match(check(undefined, "dev")!, /split "all" does not match split "dev"/);

  // Duplicate caseId cannot come through parseEvalRunSummary, so build it directly.
  const parsed = baselineWith();
  const dup = { ...parsed, cases: [parsed.cases[0]!, parsed.cases[0]!] };
  assert.match(checkEvalBaselineCompatibility(suite, "all", model, dup)!, /repeats caseId "a"/);

  assert.match(check((s) => s.cases.pop())!, /covers 1 case\(s\).*selects 2; missing b/);
  assert.match(check((s) => (s.cases[1].caseId = "z"))!, /missing b/);
  assert.match(check((s) => s.cases.push({ ...s.cases[0], caseId: "extra" }))!, /covers 3 case\(s\)/);

  assert.match(check((s) => (s.cases[1].split = "dev"))!, /b \(split\)/);
  assert.match(check((s) => (s.cases[0].promptInput = "easier"))!, /a \(promptInput\)/);
  assert.match(check((s) => (s.cases[0].checks[0].check.value = "Sum"))!, /a \(checks\)/);
  assert.match(
    check((s) => s.cases[0].checks.push({ check: { kind: "max_chars", limit: 10 } }))!,
    /a \(checks\)/,
  );

  // A dev-only baseline matches a dev run of the same suite.
  const devBaseline = baselineWith((s) => {
    s.splitFilter = "dev";
    s.cases = [s.cases[0]];
  });
  assert.equal(checkEvalBaselineCompatibility(suite, "dev", model, devBaseline), undefined);
  // An empty split selection is a reason, never a throw.
  const devOnlySuite = parseEvalSuite({ ...validSuiteRaw(), cases: [(validSuiteRaw().cases as unknown[])[0]] });
  const holdoutBaseline = { ...devBaseline, suiteId: devOnlySuite.id, splitFilter: "holdout" as const };
  assert.match(checkEvalBaselineCompatibility(devOnlySuite, "holdout", model, holdoutBaseline)!, /no cases for split/);
});

test("checkEvalBaselineCompatibility ignores check key order and undefined keys", () => {
  const raw = validSuiteRaw() as any;
  raw.cases[0].checks = [{ kind: "contains", value: "Summary", caseInsensitive: true }];
  const suite = parseEvalSuite(raw);
  const model = { provider: "anthropic", modelId: "claude-sonnet-4-5" };
  const sc = scorecardRaw();
  sc.cases[0].checks = [{ check: { caseInsensitive: true, value: "Summary", kind: "contains" } }];
  assert.equal(checkEvalBaselineCompatibility(suite, "all", model, parseEvalRunSummary(sc)), undefined);

  // Suite built in code with an explicit undefined key vs a JSON baseline without it.
  const codeSuite = {
    ...parseEvalSuite(validSuiteRaw()),
    cases: parseEvalSuite(validSuiteRaw()).cases.map((c, i) =>
      i === 0 ? { ...c, checks: [{ kind: "contains", value: "Summary", caseInsensitive: undefined } as never] } : c,
    ),
  };
  assert.equal(checkEvalBaselineCompatibility(codeSuite, "all", model, parseEvalRunSummary(scorecardRaw())), undefined);
});
