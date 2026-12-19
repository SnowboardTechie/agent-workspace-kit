import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAgentSystemPrompt,
  compareEvalRuns,
  toGateEvalSummary,
  EvalSuiteError,
  evaluateOutput,
  GateController,
  InMemoryDurableStore,
  InMemoryVaultStore,
  loadAgentFolder,
  parseEvalSuite,
  ProviderPolicyError,
  runEvalSuite,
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

test("toGateEvalSummary and recordEvalSummary keep only the compact advisory fields", async () => {
  const devOnly = run([caseResult("a", true)], 10);
  assert.deepEqual(toGateEvalSummary(devOnly), {
    suiteId: "s",
    runAt: "2026-01-01T00:00:00.000Z",
    passedCount: 1,
    totalCount: 1,
    passRate: 1,
  });

  const withHoldout: EvalRunSummary = {
    ...run([caseResult("a", true), caseResult("h", false, "holdout")], 10),
    splitBreakdown: {
      dev: { passedCount: 1, totalCount: 1, passRate: 1 },
      holdout: { passedCount: 0, totalCount: 1, passRate: 0 },
    },
  };
  const compared = { ...withHoldout, comparison: compareEvalRuns(withHoldout, withHoldout) };
  const compact = toGateEvalSummary(compared);
  assert.equal(compact.holdoutPassRate, 0);
  assert.equal(compact.decision, "discard");
  assert.deepEqual(Object.keys(compact).sort(), [
    "decision", "holdoutPassRate", "passRate", "passedCount", "runAt", "suiteId", "totalCount",
  ]);

  // Passing a full EvalRunSummary straight in must not persist cases, outputs, or prompts.
  const gates = new GateController(new InMemoryDurableStore());
  const recorded = await gates.recordEvalSummary("org/repo", "post_review", compared, "eval-runner");
  assert.equal(recorded.mode, "shadow");
  assert.deepEqual(recorded.lastEval, {
    suiteId: "s",
    runAt: "2026-01-01T00:00:00.000Z",
    passedCount: 1,
    totalCount: 2,
    passRate: 0.5,
  });
  const stored = JSON.stringify(await gates.getGate("org/repo", "post_review"));
  for (const leaked of ["cases", "output", "promptInput", "splitBreakdown", "comparison"]) {
    assert.ok(!stored.includes(`"${leaked}"`), leaked);
  }
});

test("GateController.recordEvalSummary records lastEval and never promotes shadow to live", async () => {
  const store = new InMemoryDurableStore();
  const gates = new GateController(store, { now: () => new Date("2026-02-02T00:00:00Z") });
  await gates.setMode("org/repo", "post_review", "shadow", "operator", "default");
  const recorded = await gates.recordEvalSummary(
    "org/repo",
    "post_review",
    { suiteId: "s", runAt: "2026-02-01T00:00:00Z", passedCount: 3, totalCount: 3, passRate: 1, holdoutPassRate: 1, decision: "keep" },
    "eval-runner",
  );
  assert.equal(recorded.mode, "shadow");
  assert.equal(recorded.lastEval?.passRate, 1);
  assert.equal(recorded.updatedBy, "eval-runner");
  assert.equal((await gates.evaluate("org/repo", "post_review")).allowLiveWrite, false);
  assert.equal((await gates.getGate("org/repo", "post_review")).lastEval?.decision, "keep");

  await gates.setMode("org/repo", "pause_me", "paused", "operator", "hold");
  const paused = await gates.recordEvalSummary(
    "org/repo",
    "pause_me",
    { suiteId: "s", runAt: "x", passedCount: 0, totalCount: 1, passRate: 0 },
    "eval-runner",
  );
  assert.equal(paused.mode, "paused");
  assert.equal(paused.reason, "hold");
});
