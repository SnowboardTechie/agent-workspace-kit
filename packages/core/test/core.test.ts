import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentFolderError,
  assertProviderAllowed,
  createWorkspaceHandler,
  GateController,
  gateKey,
  InMemoryDurableStore,
  InMemoryVaultStore,
  loadAgentFolder,
  parseAgentSettings,
  ProviderPolicyError,
  renderAgentInstructions,
  VALID_THINKING_LEVELS,
  WorkspaceEngine,
  type ModelClient,
} from "../src/index.ts";

function makeVault(): InMemoryVaultStore {
  return new InMemoryVaultStore({
    "agents/reviewer/agent.json": JSON.stringify({
      name: "pr-reviewer",
      description: "Reviews incoming pull requests in shadow mode",
      model: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
      thinkingLevel: "medium",
      tools: ["read_pr"],
      maxTurns: 8,
    }),
    "agents/reviewer/AGENTS.md": "You are a concise, evidence-first code reviewer.",
    "agents/reviewer/skills/security/SKILL.md":
      "---\nname: security-check\ndescription: Flag credential leaks\n---\nNever approve hardcoded secrets.",
  });
}

test("provider policy enforces allowedProviders and deniedProviders deterministically", () => {
  assertProviderAllowed(
    { provider: "anthropic", modelId: "claude-sonnet-4-5" },
    { allowedProviders: ["anthropic", "openai"] },
  );
  assert.throws(
    () =>
      assertProviderAllowed(
        { provider: "unknown-vendor", modelId: "x" },
        { allowedProviders: ["anthropic"] },
      ),
    ProviderPolicyError,
  );
  assert.throws(
    () =>
      assertProviderAllowed(
        { provider: "openai", modelId: "gpt-5" },
        { allowedProviders: ["anthropic", "openai"], deniedProviders: ["openai"] },
      ),
    ProviderPolicyError,
  );
});

test("agent folder loads manifest, instructions, and SKILL.md files and refuses disallowed provider", async () => {
  const vault = makeVault();
  const agent = await loadAgentFolder(vault, "agents/reviewer", {
    allowedProviders: ["anthropic"],
  });
  assert.equal(agent.name, "pr-reviewer");
  assert.equal(agent.skills.length, 1);
  assert.equal(agent.skills[0]?.name, "security-check");

  await assert.rejects(
    loadAgentFolder(vault, "agents/reviewer", { allowedProviders: ["bedrock"] }),
    ProviderPolicyError,
  );
});

test("gates default to shadow mode and demote from live to shadow on rejection", async () => {
  const store = new InMemoryDurableStore();
  const gates = new GateController(store);

  const initial = await gates.evaluate("org/repo", "post_review");
  assert.equal(initial.allowLiveWrite, false);
  assert.equal(initial.mode, "shadow");

  await gates.setMode("org/repo", "post_review", "live", "alice", "promoted after 5 clean drafts");
  assert.equal((await gates.evaluate("org/repo", "post_review")).allowLiveWrite, true);

  await gates.recordVerdict("org/repo", "post_review", "approve", "alice");
  assert.equal((await gates.getGate("org/repo", "post_review")).consecutiveApprovals, 1);

  const demoted = await gates.recordVerdict("org/repo", "post_review", "reject", "alice", "missed edge case");
  assert.equal(demoted.mode, "shadow");
  assert.equal(demoted.consecutiveApprovals, 0);
  assert.equal((await gates.evaluate("org/repo", "post_review")).allowLiveWrite, false);
});

test("workflow bounds wake catch-up, prevents duplicates, writes vault draft, and obeys shadow gate", async () => {
  const store = new InMemoryDurableStore();
  const vault = makeVault();
  const liveCalls: string[] = [];
  const modelClient: ModelClient = {
    async complete(req) {
      return {
        text: `# Review for ${req.taskKey}\n\nLooks clean.`,
        model: req.model,
        usage: { inputTokens: 100, outputTokens: 40, estimatedCostUsd: 0.002 },
      };
    },
  };

  const engine = new WorkspaceEngine({
    workspace: "demo",
    runtimeAdapter: "memory",
    store,
    vault,
    modelClient,
    providerPolicy: { allowedProviders: ["anthropic"] },
    catchup: { maxAdmitPerCycle: 2, maxConcurrency: 2 },
    async executeLiveAction(scope, action) {
      liveCalls.push(`${scope}:${action}`);
    },
  });

  const makeIncoming = (n: number) => ({
    id: `org/repo#${n}@abc${n}`,
    kind: "pr-review",
    title: `PR #${n}`,
    sourceUrl: `https://github.com/example/repo/pull/${n}`,
    promptInput: `Review PR #${n}`,
    agentDir: "agents/reviewer",
    proposedAction: {
      scope: "example/repo",
      action: "post_review",
      summary: `Post review on #${n}`,
      payload: { pr: n },
    },
  });

  // 3 items arrive after wake, but maxAdmitPerCycle = 2 defers the third.
  const first = await engine.admitPolledBatch([makeIncoming(1), makeIncoming(2), makeIncoming(3)]);
  assert.equal(first.admitted.length, 2);
  assert.equal(first.deferredCount, 1);

  // Re-polling the same batch skips duplicates and admits the deferred third item.
  const second = await engine.admitPolledBatch([makeIncoming(1), makeIncoming(2), makeIncoming(3)]);
  assert.equal(second.admitted.length, 1);
  assert.equal(second.duplicateCount, 2);

  const ran = await engine.processQueued();
  assert.equal(ran.length, 2);
  assert.equal(ran[0]?.state, "needs_review");
  assert.equal(ran[0]?.proposedAction?.executed, false);
  assert.equal(liveCalls.length, 0, "shadow mode must never call executeLiveAction");

  const draft = await vault.readFile(ran[0]!.vaultPath!);
  assert.ok(draft?.includes("# Review for"));
});

test("HTTP/SSE workspace router serves status, items, verdicts, gates, feed, metrics, and SSE stream", async () => {
  const store = new InMemoryDurableStore();
  const vault = makeVault();
  const engine = new WorkspaceEngine({
    workspace: "kit-demo",
    runtimeAdapter: "memory",
    store,
    vault,
    modelClient: {
      async complete(req) {
        return {
          text: "## Draft\n\nAll checks ok.",
          model: req.model,
          usage: { inputTokens: 50, outputTokens: 20, estimatedCostUsd: 0.001 },
        };
      },
    },
    providerPolicy: { allowedProviders: ["anthropic"] },
  });

  const handler = createWorkspaceHandler(engine, {
    authenticate(req) {
      return req.headers.get("x-operator") === "alice" ? { operator: "alice" } : null;
    },
  });

  // Unauthenticated API and /metrics calls return 401 when authenticate is configured.
  assert.equal((await handler(new Request("http://localhost/api/status"))).status, 401);
  assert.equal((await handler(new Request("http://localhost/metrics"))).status, 401);

  const headers = { "x-operator": "alice", "content-type": "application/json" };
  const metricsRes = await handler(new Request("http://localhost/metrics", { headers }));
  assert.equal(metricsRes.status, 200);
  assert.match(await metricsRes.text(), /agent_workspace_up 1/);
  const pollRes = await handler(
    new Request("http://localhost/api/poll", {
      method: "POST",
      headers,
      body: JSON.stringify({
        items: [
          {
            id: "pr-1",
            kind: "pr-review",
            title: "Fix docs typo",
            promptInput: "Review PR 1",
            agentDir: "agents/reviewer",
            proposedAction: {
              scope: "example/repo",
              action: "post_review",
              summary: "Post review comment",
              payload: { pr: 1 },
            },
          },
        ],
      }),
    }),
  );
  assert.equal(pollRes.status, 200);

  const verdictRes = await handler(
    new Request("http://localhost/api/items/pr-1/verdict", {
      method: "POST",
      headers,
      body: JSON.stringify({ value: "approve", note: "looks good" }),
    }),
  );
  assert.equal(verdictRes.status, 200);
  const verdictJson = (await verdictRes.json()) as { item: { state: string } };
  assert.equal(verdictJson.item.state, "approved");

  // SSE stream emits initial status snapshot.
  const sseRes = await handler(new Request("http://localhost/api/events", { headers }));
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = sseRes.body!.getReader();
  const chunk = await reader.read();
  const text = new TextDecoder().decode(chunk.value);
  assert.match(text, /event: status\.updated/);
  await reader.cancel();
});

test("router enforces maxBodyBytes (413), validates POST /api/poll items (400), and handles malformed URI paths (400)", async () => {
  const store = new InMemoryDurableStore();
  const vault = makeVault();
  const engine = new WorkspaceEngine({
    workspace: "validation-test",
    runtimeAdapter: "memory",
    store,
    vault,
    modelClient: {
      async complete(req) {
        return { text: "ok", model: req.model, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    },
    providerPolicy: { allowedProviders: ["anthropic"] },
  });

  const handler = createWorkspaceHandler(engine, { maxBodyBytes: 1024 });

  // 1. Oversized request body returns 413 payload-too-large (both via buffered body and streamed body).
  const hugePayload = JSON.stringify({ paused: true, reason: "x".repeat(2048) });
  const oversizedRes = await handler(
    new Request("http://localhost/api/pause", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: hugePayload,
    }),
  );
  assert.equal(oversizedRes.status, 413);
  const oversizedJson = (await oversizedRes.json()) as { error: { code: string } };
  assert.equal(oversizedJson.error.code, "payload-too-large");

  // Streamed body without content-length exceeding cap also returns 413.
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('{"paused":true,"reason":"'));
      controller.enqueue(encoder.encode("y".repeat(1200)));
      controller.enqueue(encoder.encode('"}'));
      controller.close();
    },
  });
  const streamedReq = new Request("http://localhost/api/pause", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: stream,
    // @ts-expect-error Node/undici requires duplex for ReadableStream request bodies.
    duplex: "half",
  });
  assert.equal((await handler(streamedReq)).status, 413);

  // 2. Malformed POST /api/poll items return HTTP 400 and never persist invalid records.
  const baseItem = {
    id: "ok-1",
    kind: "pr-review",
    title: "Valid title",
    promptInput: "Review this",
    agentDir: "agents/reviewer",
  };

  const invalidCases: Array<{ label: string; body: unknown }> = [
    { label: "null element", body: { items: [null] } },
    { label: "missing id", body: { items: [{ ...baseItem, id: undefined }] } },
    { label: "empty id", body: { items: [{ ...baseItem, id: "   " }] } },
    { label: "oversized id", body: { items: [{ ...baseItem, id: "a".repeat(257) }] } },
    { label: "oversized kind", body: { items: [{ ...baseItem, kind: "k".repeat(65) }] } },
    { label: "oversized title", body: { items: [{ ...baseItem, title: "t".repeat(513) }] } },
    { label: "non-string promptInput", body: { items: [{ ...baseItem, promptInput: 42 }] } },
    { label: "traversal agentDir", body: { items: [{ ...baseItem, agentDir: "../secrets" }] } },
    { label: "null-byte agentDir", body: { items: [{ ...baseItem, agentDir: "agents/rev\0iewer" }] } },
    { label: ".git agentDir", body: { items: [{ ...baseItem, agentDir: "agents/.GIT/hooks" }] } },
    { label: "file: sourceUrl", body: { items: [{ ...baseItem, sourceUrl: "file:///etc/passwd" }] } },
    { label: "javascript: sourceUrl", body: { items: [{ ...baseItem, sourceUrl: "javascript:alert(1)" }] } },
    { label: "invalid sourceUrl", body: { items: [{ ...baseItem, sourceUrl: "not a url" }] } },
    {
      label: "non-object proposedAction.payload",
      body: {
        items: [
          {
            ...baseItem,
            proposedAction: {
              scope: "org/repo",
              action: "post_review",
              summary: "Post",
              payload: ["not-plain-object"],
            },
          },
        ],
      },
    },
    {
      label: "missing proposedAction.scope",
      body: {
        items: [
          {
            ...baseItem,
            proposedAction: {
              scope: "",
              action: "post_review",
              summary: "Post",
              payload: {},
            },
          },
        ],
      },
    },
  ];

  // Use a separate handler with default maxBodyBytes so oversized-prompt & >200 items tests hit validation, not 413.
  const validationHandler = createWorkspaceHandler(engine);
  invalidCases.push({
    label: "oversized promptInput (> 256 KiB)",
    body: { items: [{ ...baseItem, promptInput: "p".repeat(256 * 1024 + 1) }] },
  });
  invalidCases.push({
    label: "too many items (> 200)",
    body: {
      items: Array.from({ length: 201 }, (_, idx) => ({ ...baseItem, id: `item-${idx}` })),
    },
  });

  for (const tc of invalidCases) {
    const res = await validationHandler(
      new Request("http://localhost/api/poll", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(tc.body),
      }),
    );
    assert.equal(res.status, 400, `expected 400 for case: ${tc.label}`);
  }
  assert.deepEqual(await engine.listItems(), [], "no malformed items should be persisted");

  // 3. Malformed percent-encoding in route params returns HTTP 400 (invalid-path), never 500.
  for (const req of [
    new Request("http://localhost/api/items/%E0%A4%A"),
    new Request("http://localhost/api/items/%ZZ/verdict", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: "approve" }),
    }),
    new Request("http://localhost/api/gates/%ZZ/post_review", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "shadow" }),
    }),
  ]) {
    const res = await validationHandler(req);
    assert.equal(res.status, 400, `expected 400 for malformed path ${req.url}`);
    const errJson = (await res.json()) as { error: { code: string } };
    assert.equal(errJson.error.code, "invalid-path");
  }
});

test("allowPublicMetrics defaults to false when authenticate is set, true when omitted or opted in", async () => {
  const engine = new WorkspaceEngine({
    workspace: "metrics-auth-test",
    runtimeAdapter: "memory",
    store: new InMemoryDurableStore(),
    vault: makeVault(),
    modelClient: {
      async complete(req) {
        return { text: "ok", model: req.model, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    },
    providerPolicy: { allowedProviders: ["anthropic"] },
  });

  // Loopback default (no authenticate): /metrics is open.
  const openHandler = createWorkspaceHandler(engine);
  assert.equal((await openHandler(new Request("http://localhost/metrics"))).status, 200);

  // Authenticated handler with explicit allowPublicMetrics: true leaves /metrics open, /api/* locked.
  const optInHandler = createWorkspaceHandler(engine, {
    authenticate: () => null,
    allowPublicMetrics: true,
  });
  assert.equal((await optInHandler(new Request("http://localhost/metrics"))).status, 200);
  assert.equal((await optInHandler(new Request("http://localhost/api/status"))).status, 401);
});

test("gateKey prevents delimiter collisions between scope and action", async () => {
  assert.notEqual(gateKey("a:b", "c"), gateKey("a", "b:c"));

  const store = new InMemoryDurableStore();
  const gates = new GateController(store);
  await gates.setMode("a:b", "c", "live", "alice", "scoped live");

  assert.equal((await gates.evaluate("a:b", "c")).allowLiveWrite, true);
  assert.equal((await gates.evaluate("a", "b:c")).allowLiveWrite, false);
  assert.equal((await gates.evaluate("a", "b:c")).mode, "shadow");
});

test("processQueued prevents concurrent double-execution and safe draft slugs avoid collisions and ENAMETOOLONG", async () => {
  const store = new InMemoryDurableStore();
  const vault = makeVault();
  const executedTaskKeys: string[] = [];

  const slowModelClient: ModelClient = {
    async complete(req) {
      executedTaskKeys.push(req.taskKey);
      await new Promise((r) => setTimeout(r, 25));
      return {
        text: `Draft for ${req.taskKey}`,
        model: req.model,
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    },
  };

  const makeEngine = () =>
    new WorkspaceEngine({
      workspace: "concurrency-test",
      runtimeAdapter: "memory",
      store,
      vault,
      modelClient: slowModelClient,
      providerPolicy: { allowedProviders: ["anthropic"] },
      catchup: { maxAdmitPerCycle: 10, maxConcurrency: 4 },
    });

  const engine1 = makeEngine();
  const engine2 = makeEngine();

  const longId = `org/repo#${"x".repeat(220)}@sha1`;
  await engine1.admitPolledBatch([
    {
      id: "a/b#1",
      kind: "pr-review",
      title: "Slash hash ID",
      promptInput: "p1",
      agentDir: "agents/reviewer",
    },
    {
      id: "a-b-1",
      kind: "pr-review",
      title: "Dash ID",
      promptInput: "p2",
      agentDir: "agents/reviewer",
    },
    {
      id: longId,
      kind: "pr-review",
      title: "Very long ID",
      promptInput: "p3",
      agentDir: "agents/reviewer",
    },
  ]);

  // Fire concurrent processQueued() calls across BOTH the same engine and a second engine sharing the store.
  const batches = await Promise.all([
    engine1.processQueued(),
    engine1.processQueued(),
    engine2.processQueued(),
  ]);
  const processed = batches.flat();
  assert.equal(processed.length, 3);
  assert.equal(executedTaskKeys.length, 3, "each queued item must execute exactly once");

  // Verify slug uniqueness and length cap.
  const byId = new Map(processed.map((item) => [item.id, item]));
  const pathA = byId.get("a/b#1")?.vaultPath;
  const pathB = byId.get("a-b-1")?.vaultPath;
  const pathLong = byId.get(longId)?.vaultPath;
  assert.ok(pathA && pathB && pathLong);
  assert.notEqual(pathA, pathB, "distinct IDs a/b#1 and a-b-1 must not collide");
  assert.equal(await vault.readFile(pathA), "Draft for a/b#1");
  assert.equal(await vault.readFile(pathB), "Draft for a-b-1");
  const filename = pathLong.split("/").pop()!;
  assert.ok(filename.length <= 100, `expected bounded draft filename, got length ${filename.length}`);
  assert.match(filename, /-[0-9a-f]{8}\.md$/);
});

test("loadAgentFolder normalizes agentDir via normalizeVaultPath and rejects traversal or .git", async () => {
  const vault = makeVault();
  const loaded = await loadAgentFolder(vault, "/./agents//reviewer/", {
    allowedProviders: ["anthropic"],
  });
  assert.equal(loaded.name, "pr-reviewer");

  for (const badDir of ["../escape", "agents/../../etc", "agents/.git", "agents/bad\0dir", ""]) {
    await assert.rejects(
      loadAgentFolder(vault, badDir, { allowedProviders: ["anthropic"] }),
      AgentFolderError,
      `expected AgentFolderError for agentDir=${JSON.stringify(badDir)}`,
    );
  }
});

test("parseAgentSettings, thinking levels, and renderAgentInstructions support cross-host agent folders", async () => {
  for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    assert.ok(VALID_THINKING_LEVELS.has(level));
    const parsed = parseAgentSettings({ thinkingLevel: level, tools: ["read"], maxTurns: 3 });
    assert.equal(parsed.thinkingLevel, level);
    assert.deepEqual(parsed.tools, ["read"]);
    assert.equal(parsed.maxTurns, 3);
  }

  assert.throws(
    () => parseAgentSettings({ extraKey: true }),
    AgentFolderError,
  );
  assert.throws(
    () => parseAgentSettings({ tools: ["read", "read"] }),
    AgentFolderError,
  );

  // loadAgentFolder defaults name to directory basename when omitted in agent.json
  const vault = new InMemoryVaultStore({
    "agents/builder/agent.json": JSON.stringify({
      model: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
      thinkingLevel: "xhigh",
    }),
    "agents/builder/AGENTS.md": "Build carefully.",
  });
  const loaded = await loadAgentFolder(vault, "agents/builder", {
    allowedProviders: ["anthropic"],
  });
  assert.equal(loaded.name, "builder");
  assert.equal(loaded.thinkingLevel, "xhigh");

  assert.equal(renderAgentInstructions("Base prompt.", []), "Base prompt.");
  assert.equal(
    renderAgentInstructions("Base prompt.\n", [
      { name: "alpha", content: "First skill.\n" },
      { name: "beta", content: "Second skill." },
    ]),
    'Base prompt.\n\n<skill name="alpha">\nFirst skill.\n</skill>\n\n<skill name="beta">\nSecond skill.\n</skill>\n',
  );
});
