import assert from "node:assert/strict";
import test from "node:test";
import {
  FALLBACK_TAB_LABEL,
  createInitialAgentTabState,
  reconcileAgentTabs,
  sanitizeTabLabel,
  type AgentTabCandidate,
  type AgentTabRecord,
  type AgentTabState,
  type LiveWindowInfo,
  type ReconcileInput,
} from "../src/index.ts";

const NOW = 1_000_000;
const SERVER_A = "server-a";
const SERVER_B = "server-b";

function candidate(itemId: string, overrides: Partial<AgentTabCandidate> = {}): AgentTabCandidate {
  return {
    itemId,
    kind: "pr",
    revision: "r1",
    title: `Review ${itemId}`,
    tabLabel: `Review ${itemId}`,
    briefingMarkdown: `# ${itemId}\n`,
    cwd: "/work/repo",
    ...overrides,
  };
}

function record(itemId: string, overrides: Partial<AgentTabRecord> = {}): AgentTabRecord {
  return {
    itemId,
    kind: "pr",
    revision: "r1",
    title: `Review ${itemId}`,
    tabLabel: `Review ${itemId}`,
    harness: "pi",
    sessionRef: `/sessions/${itemId}.jsonl`,
    windowId: `window:${itemId}`,
    blockId: `block:${itemId}`,
    status: "active",
    openedAtMs: NOW - 5_000,
    updatedAtMs: NOW - 5_000,
    ...overrides,
  };
}

function stateWith(records: AgentTabRecord[], serverInstanceId: string | null = SERVER_A): AgentTabState {
  return {
    schemaVersion: 1,
    ...(serverInstanceId !== null ? { serverInstanceId } : {}),
    sessionLabel: "Agent Tabs",
    seededAtMs: NOW - 10_000,
    records: Object.fromEntries(records.map((r) => [r.itemId, r])),
  };
}

function live(...itemIds: string[]): LiveWindowInfo[] {
  return itemIds.map((id) => ({ windowId: `window:${id}`, label: `Review ${id}`, blockIds: [`block:${id}`] }));
}

function run(partial: Partial<ReconcileInput> & Pick<ReconcileInput, "state">) {
  return reconcileAgentTabs({
    candidates: [],
    liveWindows: [],
    liveServerInstanceId: SERVER_A,
    nowMs: NOW,
    harness: "pi",
    ...partial,
  });
}

test("sanitizeTabLabel strips controls, BiDi, leading dashes, collapses whitespace, caps length", () => {
  assert.equal(sanitizeTabLabel("  PR\u202E   #9\x1b[31m\n  "), "PR #9 [31m");
  assert.equal(sanitizeTabLabel("--help"), "help");
  assert.equal(sanitizeTabLabel("- - -x"), "x");
  assert.equal(sanitizeTabLabel(""), FALLBACK_TAB_LABEL);
  assert.equal(sanitizeTabLabel("\u0000\u0007 -- "), FALLBACK_TAB_LABEL);
  const long = sanitizeTabLabel("a".repeat(100), 10);
  assert.equal(Array.from(long).length, 10);
  assert.ok(long.endsWith("…"));
  assert.equal(sanitizeTabLabel("short", 10), "short");
  assert.equal(Array.from(sanitizeTabLabel("x".repeat(200))).length, 48);
  assert.equal(sanitizeTabLabel("abc", Number.NaN), "abc");
});

test("createInitialAgentTabState seeds an empty schema-1 state", () => {
  assert.deepEqual(createInitialAgentTabState("Agent Tabs", NOW), {
    schemaVersion: 1,
    sessionLabel: "Agent Tabs",
    seededAtMs: NOW,
    records: {},
  });
  assert.equal(createInitialAgentTabState("Agent Tabs", NOW, SERVER_A).serverInstanceId, SERVER_A);
});

test("spawns new open candidates in itemId order and skips not-yet-open or expired ones", () => {
  const result = run({
    state: createInitialAgentTabState("Agent Tabs", NOW),
    candidates: [
      candidate("b", { tabLabel: "--Review\x1b b" }),
      candidate("a", { metadata: { url: "https://example.com/a" } }),
      candidate("later", { opensAtMs: NOW + 1 }),
      candidate("gone", { expiresAtMs: NOW }),
      candidate("edge", { opensAtMs: NOW, expiresAtMs: NOW + 1 }),
    ],
  });
  assert.equal(result.restarted, false);
  assert.deepEqual(
    result.actions.map((a) => [a.type, a.itemId]),
    [
      ["spawn", "a"],
      ["spawn", "b"],
      ["spawn", "edge"],
    ],
  );
  assert.equal(result.nextState.serverInstanceId, SERVER_A);
  assert.equal(result.nextState.records.b?.tabLabel, "Review b");
  assert.equal(result.nextState.records.b?.status, "active");
  assert.equal(result.nextState.records.b?.harness, "pi");
  assert.deepEqual(result.nextState.records.a?.metadata, { url: "https://example.com/a" });
  assert.equal(result.nextState.records.later, undefined);
});

test("active record with a live window and the same revision is left alone (no duplicate spawn)", () => {
  const state = stateWith([record("a")]);
  const result = run({ state, candidates: [candidate("a"), candidate("a")], liveWindows: live("a") });
  assert.deepEqual(result.actions, []);
  assert.deepEqual(result.nextState.records.a, state.records.a);
});

test("same-revision candidate updates expiry and metadata on the active record", () => {
  const state = stateWith([record("a", { expiresAtMs: NOW + 10 })]);
  const result = run({
    state,
    candidates: [candidate("a", { expiresAtMs: NOW + 99, metadata: { k: "v" } })],
    liveWindows: live("a"),
  });
  assert.deepEqual(result.actions, []);
  assert.equal(result.nextState.records.a?.expiresAtMs, NOW + 99);
  assert.deepEqual(result.nextState.records.a?.metadata, { k: "v" });
  assert.equal(result.nextState.records.a?.windowId, "window:a");
});

test("manual close marks the record dismissed and never respawns the same revision", () => {
  const first = run({ state: stateWith([record("a")]), candidates: [candidate("a")], liveWindows: [] });
  assert.deepEqual(first.actions, [
    { type: "mark_dismissed", itemId: "a", revision: "r1", windowId: "window:a" },
  ]);
  const dismissed = first.nextState.records.a;
  assert.equal(dismissed?.status, "dismissed");
  assert.equal(dismissed?.windowId, undefined);
  assert.equal(dismissed?.blockId, undefined);

  const second = run({ state: first.nextState, candidates: [candidate("a")], liveWindows: [] });
  assert.deepEqual(second.actions, []);
  assert.equal(second.nextState.records.a?.status, "dismissed");
});

test("a dismissed record re-opens when its item arrives with a different revision", () => {
  const state = stateWith([record("a", { status: "dismissed", windowId: undefined, blockId: undefined })]);
  const result = run({ state, candidates: [candidate("a", { revision: "r2" })] });
  assert.equal(result.actions.length, 1);
  const action = result.actions[0]!;
  assert.equal(action.type, "spawn");
  assert.equal(action.type === "spawn" && action.reason, "new_revision");
  assert.equal(result.nextState.records.a?.revision, "r2");
  assert.equal(result.nextState.records.a?.status, "active");
});

test("manual close and a new revision in the same pass dismisses then respawns", () => {
  const result = run({
    state: stateWith([record("a")]),
    candidates: [candidate("a", { revision: "r2" })],
    liveWindows: [],
    interactions: { a: "interacted" },
  });
  assert.deepEqual(
    result.actions.map((a) => a.type),
    ["mark_dismissed", "spawn"],
  );
  assert.equal(result.nextState.records.a?.revision, "r2");
});

test("retired records stay retired for the same revision and re-open for a new one", () => {
  const state = stateWith([record("a", { status: "retired", windowId: undefined })]);
  assert.deepEqual(run({ state, candidates: [candidate("a")] }).actions, []);
  const reopened = run({ state, candidates: [candidate("a", { revision: "r2" })] });
  assert.deepEqual(
    reopened.actions.map((a) => a.type),
    ["spawn"],
  );
});

test("server restart resumes every active record instead of dismissing missing windows", () => {
  const state = stateWith(
    [
      record("a"),
      record("b", { expiresAtMs: NOW - 1 }),
      record("c", { status: "dismissed", windowId: undefined }),
    ],
    SERVER_A,
  );
  const result = run({
    state,
    candidates: [candidate("a"), candidate("c")],
    liveWindows: [],
    liveServerInstanceId: SERVER_B,
    interactions: { a: "untouched", b: "interacted" },
  });
  assert.equal(result.restarted, true);
  assert.deepEqual(
    result.actions.map((a) => [a.type, a.itemId]),
    [
      ["resume", "a"],
      ["noop", "b"],
      ["resume", "b"],
    ],
  );
  assert.ok(result.actions.every((a) => a.type !== "mark_dismissed"));
  assert.equal(result.nextState.serverInstanceId, SERVER_B);
  assert.equal(result.nextState.records.a?.status, "active");
  assert.equal(result.nextState.records.a?.windowId, undefined);
  assert.equal(result.nextState.records.a?.sessionRef, "/sessions/a.jsonl");
  assert.equal(result.nextState.records.b?.status, "active");
  assert.equal(result.nextState.records.c?.status, "dismissed");
});

test("server restart still retires an expired untouched record", () => {
  const result = run({
    state: stateWith([record("a", { expiresAtMs: NOW })], SERVER_A),
    liveServerInstanceId: SERVER_B,
    interactions: { a: "untouched" },
  });
  assert.deepEqual(
    result.actions.map((a) => a.type),
    ["retire"],
  );
  const retire = result.actions[0]!;
  assert.equal(retire.type === "retire" && retire.windowId, undefined);
  assert.equal(result.nextState.records.a?.status, "retired");
});

test("no restart is inferred when either instance ID is unknown", () => {
  const unknownPrior = run({
    state: stateWith([record("a")], null),
    liveWindows: live("a"),
    liveServerInstanceId: SERVER_B,
  });
  assert.equal(unknownPrior.restarted, false);
  assert.equal(unknownPrior.nextState.serverInstanceId, SERVER_B);

  const unknownLive = reconcileAgentTabs({
    state: stateWith([record("a")]),
    candidates: [],
    liveWindows: [],
    nowMs: NOW,
    harness: "pi",
  });
  assert.equal(unknownLive.restarted, false);
  assert.deepEqual(
    unknownLive.actions.map((a) => a.type),
    ["mark_dismissed"],
  );
  assert.equal(unknownLive.nextState.serverInstanceId, SERVER_A);
});

test("an active record with no recorded window is resumed", () => {
  const state = stateWith([record("a", { windowId: undefined, blockId: undefined })]);
  const result = run({ state, candidates: [candidate("a")] });
  assert.deepEqual(
    result.actions.map((a) => a.type),
    ["resume"],
  );
  const resume = result.actions[0]!;
  assert.equal(resume.type === "resume" && resume.candidate?.itemId, "a");
});

test("new revision refreshes an untouched tab and closes its live window", () => {
  const state = stateWith([record("a")]);
  const result = run({
    state,
    candidates: [candidate("a", { revision: "r2", briefingMarkdown: "# new" })],
    liveWindows: live("a"),
    interactions: { a: "untouched" },
  });
  assert.equal(result.actions.length, 1);
  const action = result.actions[0]!;
  assert.equal(action.type, "refresh_briefing");
  if (action.type === "refresh_briefing") {
    assert.equal(action.closeWindowId, "window:a");
    assert.equal(action.candidate.revision, "r2");
    assert.equal(action.previous.revision, "r1");
  }
  assert.equal(result.nextState.records.a?.revision, "r2");
  assert.equal(result.nextState.records.a?.windowId, undefined);
});

for (const interaction of ["interacted", "unknown", undefined] as const) {
  test(`new revision leaves a ${interaction ?? "unobserved"} conversation undisturbed`, () => {
    const state = stateWith([record("a", { expiresAtMs: NOW + 10 })]);
    const result = run({
      state,
      candidates: [candidate("a", { revision: "r2", expiresAtMs: NOW + 500, metadata: { m: "1" } })],
      liveWindows: live("a"),
      ...(interaction ? { interactions: { a: interaction } } : {}),
    });
    assert.deepEqual(result.actions, [
      { type: "noop", itemId: "a", reason: "revision_held", interaction: interaction ?? "unobserved" },
    ]);
    const next = result.nextState.records.a;
    assert.equal(next?.revision, "r1");
    assert.equal(next?.windowId, "window:a");
    assert.equal(next?.expiresAtMs, NOW + 500);
    assert.deepEqual(next?.metadata, { m: "1" });
  });
}

test("expired untouched tab is retired with its live window", () => {
  const result = run({
    state: stateWith([record("a", { expiresAtMs: NOW })]),
    liveWindows: live("a"),
    interactions: { a: "untouched" },
  });
  assert.equal(result.actions.length, 1);
  const action = result.actions[0]!;
  assert.equal(action.type, "retire");
  assert.equal(action.type === "retire" && action.windowId, "window:a");
  assert.equal(result.nextState.records.a?.status, "retired");
  assert.equal(result.nextState.records.a?.windowId, undefined);
});

for (const interaction of ["interacted", "unknown", undefined] as const) {
  test(`fail-closed retirement keeps a ${interaction ?? "omitted"} tab active`, () => {
    const result = run({
      state: stateWith([record("a", { expiresAtMs: NOW - 1 }), record("b")]),
      liveWindows: live("a", "b"),
      retireItemIds: ["b"],
      ...(interaction ? { interactions: { a: interaction, b: interaction } } : {}),
    });
    assert.deepEqual(
      result.actions.map((a) => [a.type, a.itemId]),
      [
        ["noop", "a"],
        ["noop", "b"],
      ],
    );
    assert.ok(result.actions.every((a) => a.type === "noop" && a.reason === "retirement_held"));
    assert.equal(result.nextState.records.a?.status, "active");
    assert.equal(result.nextState.records.b?.status, "active");
    assert.equal(result.nextState.records.a?.windowId, "window:a");
  });
}

test("retireItemIds retires untouched tabs even before expiry, and wins over refresh", () => {
  const result = run({
    state: stateWith([record("a"), record("b")]),
    candidates: [candidate("b", { revision: "r2" })],
    liveWindows: live("a", "b"),
    retireItemIds: ["a", "b"],
    interactions: { a: "untouched", b: "untouched" },
  });
  assert.deepEqual(
    result.actions.map((a) => [a.type, a.itemId]),
    [
      ["retire", "a"],
      ["retire", "b"],
    ],
  );
});

test("a fresh open revision on an expired untouched tab refreshes rather than retires", () => {
  const result = run({
    state: stateWith([record("a", { expiresAtMs: NOW - 1 })]),
    candidates: [candidate("a", { revision: "r2", expiresAtMs: NOW + 100 })],
    liveWindows: live("a"),
    interactions: { a: "untouched" },
  });
  assert.deepEqual(
    result.actions.map((a) => a.type),
    ["refresh_briefing"],
  );
});

test("active records absent from candidates stay active until expiry", () => {
  const result = run({
    state: stateWith([record("a")]),
    liveWindows: live("a"),
    interactions: { a: "untouched" },
  });
  assert.deepEqual(result.actions, []);
  assert.equal(result.nextState.records.a?.status, "active");
});

test("pruneAfterMs drops stale non-active records without candidates only", () => {
  const state = stateWith([
    record("old", { status: "retired", windowId: undefined, updatedAtMs: NOW - 100 }),
    record("fresh", { status: "dismissed", windowId: undefined, updatedAtMs: NOW - 10 }),
    record("wanted", { status: "dismissed", windowId: undefined, updatedAtMs: NOW - 100 }),
  ]);
  const result = run({ state, candidates: [candidate("wanted")], pruneAfterMs: 50 });
  assert.deepEqual(Object.keys(result.nextState.records).sort(), ["fresh", "wanted"]);
  assert.deepEqual(Object.keys(run({ state }).nextState.records).sort(), ["fresh", "old", "wanted"]);
});

test("reconcile is deterministic and does not mutate its input", () => {
  const state = stateWith([record("a"), record("b", { expiresAtMs: NOW })]);
  const snapshot = JSON.stringify(state);
  const input: ReconcileInput = {
    state,
    candidates: [candidate("c"), candidate("a", { revision: "r2" })],
    liveWindows: live("b"),
    liveServerInstanceId: SERVER_A,
    nowMs: NOW,
    harness: "pi",
    interactions: { b: "untouched" },
  };
  const one = reconcileAgentTabs(input);
  const two = reconcileAgentTabs(input);
  assert.deepEqual(one, two);
  assert.equal(JSON.stringify(state), snapshot);
  assert.equal(one.nextState.seededAtMs, state.seededAtMs);
  assert.equal(one.nextState.sessionLabel, "Agent Tabs");
});

test("a recreated sibling session (session ID change) is treated as a restart", () => {
  const state: AgentTabState = { ...stateWith([record("a")]), sessionId: "session:old" };
  const result = run({ state, liveSessionId: "session:new" });
  assert.equal(result.restarted, true);
  assert.deepEqual(
    result.actions.map((a) => a.type),
    ["resume"],
  );
  assert.equal(result.nextState.sessionId, "session:new");
  const same = run({ state, liveSessionId: "session:old", liveWindows: live("a") });
  assert.equal(same.restarted, false);
  assert.deepEqual(same.actions, []);
});

test("after a restart, a record whose window already lives on the new server is not resumed again", () => {
  const result = run({
    state: stateWith([record("a"), record("b")], SERVER_A),
    liveServerInstanceId: SERVER_B,
    liveWindows: live("a"),
  });
  assert.equal(result.restarted, true);
  assert.deepEqual(
    result.actions.map((a) => [a.type, a.itemId]),
    [["resume", "b"]],
  );
  assert.equal(result.nextState.records.a?.windowId, "window:a");
});

test("spawned records remember the candidate cwd", () => {
  const result = run({ state: createInitialAgentTabState("Agent Tabs", NOW), candidates: [candidate("a")] });
  assert.equal(result.nextState.records.a?.cwd, "/work/repo");
});

test("an untouched tab retires when a newer revision arrives already expired", () => {
  const result = run({
    state: stateWith([record("a")]),
    candidates: [candidate("a", { revision: "r2", expiresAtMs: NOW - 1 })],
    liveWindows: live("a"),
    interactions: { a: "untouched" },
  });
  assert.deepEqual(
    result.actions.map((a) => a.type),
    ["retire"],
  );
  assert.equal(result.nextState.records.a?.status, "retired");
  assert.equal(result.nextState.records.a?.expiresAtMs, NOW - 1);

  const held = run({
    state: stateWith([record("a")]),
    candidates: [candidate("a", { revision: "r2", expiresAtMs: NOW - 1 })],
    liveWindows: live("a"),
    interactions: { a: "interacted" },
  });
  assert.deepEqual(
    held.actions.map((a) => a.type),
    ["noop"],
  );
  assert.equal(held.nextState.records.a?.status, "active");
});

test("prototype-named item IDs (toString, __proto__) are handled as ordinary own keys", () => {
  const fresh = run({
    state: createInitialAgentTabState("Agent Tabs", NOW),
    candidates: [candidate("toString"), candidate("__proto__"), candidate("hasOwnProperty")],
  });
  assert.deepEqual(
    fresh.actions.map((a) => [a.type, a.itemId]),
    [
      ["spawn", "__proto__"],
      ["spawn", "hasOwnProperty"],
      ["spawn", "toString"],
    ],
  );
  const records = fresh.nextState.records;
  assert.ok(Object.hasOwn(records, "toString"));
  assert.ok(Object.hasOwn(records, "__proto__"));
  assert.equal(Object.getPrototypeOf(records), Object.prototype);
  assert.deepEqual(Object.keys(records).sort(), ["__proto__", "hasOwnProperty", "toString"]);

  // Round-trip through JSON (as persisted state) and reconcile again: nothing respawns.
  const reloaded = JSON.parse(JSON.stringify(fresh.nextState)) as AgentTabState;
  const withWindows: AgentTabState = {
    ...reloaded,
    records: Object.fromEntries(
      Object.entries(reloaded.records).map(([k, r]) => [k, { ...r, windowId: `window:${k}` }]),
    ),
  };
  const again = run({
    state: withWindows,
    candidates: [candidate("toString"), candidate("__proto__"), candidate("hasOwnProperty")],
    liveWindows: live("toString", "__proto__", "hasOwnProperty"),
  });
  assert.deepEqual(again.actions, []);

  // Inherited names in interactions or records never leak in as observations or records.
  const none = run({ state: createInitialAgentTabState("Agent Tabs", NOW), interactions: {} });
  assert.deepEqual(none.actions, []);
  const retire = run({
    state: stateWith([record("toString", { expiresAtMs: NOW })]),
    liveWindows: live("toString"),
    interactions: { toString: "untouched" as const },
  });
  assert.deepEqual(
    retire.actions.map((a) => a.type),
    ["retire"],
  );
  const held = run({ state: stateWith([record("toString", { expiresAtMs: NOW })]), liveWindows: live("toString") });
  assert.deepEqual(held.actions, [
    { type: "noop", itemId: "toString", reason: "retirement_held", interaction: "unobserved" },
  ]);
});

test("liveSessionId null (sibling session gone) is a restart and clears the recorded session ID", () => {
  const state: AgentTabState = { ...stateWith([record("a")]), sessionId: "session:old" };
  const gone = run({ state, liveSessionId: null });
  assert.equal(gone.restarted, true);
  assert.deepEqual(
    gone.actions.map((a) => a.type),
    ["resume"],
  );
  assert.equal(gone.nextState.sessionId, undefined);
  assert.ok(!("sessionId" in gone.nextState));

  // Omitted means unknown: no restart is inferred from it, and the recorded ID is kept.
  const unknown = run({ state, liveWindows: live("a") });
  assert.equal(unknown.restarted, false);
  assert.equal(unknown.nextState.sessionId, "session:old");

  // No session recorded yet: null is not a restart.
  const fresh = run({ state: stateWith([record("a")]), liveSessionId: null, liveWindows: live("a") });
  assert.equal(fresh.restarted, false);
  assert.deepEqual(fresh.actions, []);
});

test("an item in both candidates and retireItemIds never spawns in that pass", () => {
  const fresh = run({
    state: createInitialAgentTabState("Agent Tabs", NOW),
    candidates: [candidate("a"), candidate("b")],
    retireItemIds: ["a"],
  });
  assert.deepEqual(
    fresh.actions.map((a) => [a.type, a.itemId]),
    [["spawn", "b"]],
  );
  assert.equal(fresh.nextState.records.a, undefined);

  const reopened = run({
    state: stateWith([record("c", { status: "dismissed", windowId: undefined })]),
    candidates: [candidate("c", { revision: "r2" })],
    retireItemIds: ["c"],
  });
  assert.deepEqual(reopened.actions, []);
  assert.equal(reopened.nextState.records.c?.status, "dismissed");
});

test("a manually closed tab with a newer revision and an explicit retire is only dismissed", () => {
  const result = run({
    state: stateWith([record("a")]),
    candidates: [candidate("a", { revision: "r2" })],
    liveWindows: [],
    retireItemIds: ["a"],
    interactions: { a: "untouched" },
  });
  assert.deepEqual(result.actions, [{ type: "mark_dismissed", itemId: "a", revision: "r1", windowId: "window:a" }]);
  assert.equal(result.nextState.records.a?.status, "dismissed");
  assert.equal(result.nextState.records.a?.revision, "r1");
});
