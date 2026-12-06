import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  loadAgentFolder,
  ProviderPolicyError,
  type IncomingWorkItem,
  type ModelClient,
} from "@agent-workspace-kit/core";
import {
  assertSafeVaultRelPath,
  CloudflareBoundaryModelClient,
  CloudflareDurableStore,
  constantTimeEqual,
  createWorkerFetchHandler,
  encodeUtf8Base64,
  GitHubApiVaultStore,
  GitHubVaultError,
  KvOverlayVaultStore,
  ModelBoundaryError,
  VaultPathError,
  WorkspaceDurableObject,
  type DoIdLike,
  type DoListOptions,
  type DoNamespaceLike,
  type DoStateLike,
  type DoStorageLike,
  type DoStubLike,
  type DoTransactionLike,
  type FetchLike,
  type WorkspaceDurableObjectOptions,
  type WorkspaceWorkerEnv,
} from "../src/index.ts";

/**
 * Faithful in-process Cloudflare `DurableObjectStorage` simulator.
 *
 * - Clones values with `structuredClone` so instances cannot share JS references.
 * - Serializes `transaction(...)` calls and supports rollback on error/explicit call.
 * - Tracks `setAlarm`/`getAlarm`/`deleteAlarm` for simulated alarm wakeups across
 *   DO eviction and cold restarts.
 */
class FakeDurableObjectStorage implements DoStorageLike {
  #kv = new Map<string, unknown>();
  #alarmMs: number | null = null;
  #txnChain: Promise<unknown> = Promise.resolve();
  transactionCount = 0;
  putCount = 0;

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const val = this.#kv.get(key);
    return val === undefined ? undefined : (structuredClone(val) as T);
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.putCount += 1;
    this.#kv.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<boolean> {
    return this.#kv.delete(key);
  }

  async list<T = unknown>(options: DoListOptions = {}): Promise<Map<string, T>> {
    return listFromMap<T>(this.#kv, options);
  }

  async getAlarm(): Promise<number | null> {
    return this.#alarmMs;
  }

  async setAlarm(scheduledTime: number | Date): Promise<void> {
    this.#alarmMs = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
  }

  async deleteAlarm(): Promise<void> {
    this.#alarmMs = null;
  }

  async transaction<T>(closure: (txn: DoTransactionLike) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      this.transactionCount += 1;
      const snapshotKv = new Map<string, unknown>();
      for (const [k, v] of this.#kv.entries()) {
        snapshotKv.set(k, structuredClone(v));
      }
      let snapshotAlarm = this.#alarmMs;
      let rolledBack = false;

      const txn: DoTransactionLike = {
        async get<V = unknown>(key: string): Promise<V | undefined> {
          const val = snapshotKv.get(key);
          return val === undefined ? undefined : (structuredClone(val) as V);
        },
        async put<V>(key: string, value: V): Promise<void> {
          snapshotKv.set(key, structuredClone(value));
        },
        async delete(key: string): Promise<boolean> {
          return snapshotKv.delete(key);
        },
        async list<V = unknown>(options: DoListOptions = {}): Promise<Map<string, V>> {
          return listFromMap<V>(snapshotKv, options);
        },
        async getAlarm(): Promise<number | null> {
          return snapshotAlarm;
        },
        async setAlarm(scheduledTime: number | Date): Promise<void> {
          snapshotAlarm = typeof scheduledTime === "number" ? scheduledTime : scheduledTime.getTime();
        },
        async deleteAlarm(): Promise<void> {
          snapshotAlarm = null;
        },
        rollback(): void {
          rolledBack = true;
        },
      };

      const result = await closure(txn);
      if (!rolledBack) {
        this.#kv = snapshotKv;
        this.#alarmMs = snapshotAlarm;
      }
      return result;
    };

    const queued = this.#txnChain.then(run, run);
    this.#txnChain = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  /**
   * Simulate Cloudflare firing a scheduled alarm when clock reaches `nowMs`.
   * Clears the stored alarm right before invoking `target.alarm()`, matching
   * Cloudflare Durable Objects runtime semantics.
   */
  async fireAlarmIfDue(
    nowMs: number,
    target: { alarm(): Promise<void> },
  ): Promise<boolean> {
    if (this.#alarmMs === null || this.#alarmMs > nowMs) {
      return false;
    }
    this.#alarmMs = null;
    await target.alarm();
    return true;
  }
}

function listFromMap<T>(source: Map<string, unknown>, options: DoListOptions): Map<string, T> {
  const keys = [...source.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const filtered = keys.filter((k) => {
    if (options.prefix !== undefined && !k.startsWith(options.prefix)) return false;
    if (options.start !== undefined && k < options.start) return false;
    if (options.startAfter !== undefined && k <= options.startAfter) return false;
    if (options.end !== undefined && k >= options.end) return false;
    return true;
  });
  if (options.reverse) {
    filtered.reverse();
  }
  const limited = options.limit !== undefined ? filtered.slice(0, options.limit) : filtered;
  const out = new Map<string, T>();
  for (const k of limited) {
    out.set(k, structuredClone(source.get(k)) as T);
  }
  return out;
}

class FakeDoState implements DoStateLike {
  readonly id: DoIdLike;
  readonly storage: FakeDurableObjectStorage;

  constructor(name: string, storage = new FakeDurableObjectStorage()) {
    this.id = { name, toString: () => `do:${name}` };
    this.storage = storage;
  }

  async blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    return callback();
  }
}

class FakeDurableObjectNamespace implements DoNamespaceLike {
  readonly storages = new Map<string, FakeDurableObjectStorage>();
  readonly instances = new Map<string, WorkspaceDurableObject>();
  readonly #envProvider: () => WorkspaceWorkerEnv;
  readonly #optionsFactory: (name: string) => WorkspaceDurableObjectOptions;
  stubFetchCount = 0;

  constructor(
    envProvider: () => WorkspaceWorkerEnv,
    optionsFactory: (name: string) => WorkspaceDurableObjectOptions = () => ({}),
  ) {
    this.#envProvider = envProvider;
    this.#optionsFactory = optionsFactory;
  }

  idFromName(name: string): DoIdLike {
    return { name, toString: () => `do:${name}` };
  }

  get(id: DoIdLike): DoStubLike {
    const name = id.name ?? id.toString();
    return {
      fetch: async (request: Request): Promise<Response> => {
        this.stubFetchCount += 1;
        const instance = this.getOrCreateInstance(name);
        return instance.fetch(request);
      },
    };
  }

  getOrCreateInstance(name: string): WorkspaceDurableObject {
    let storage = this.storages.get(name);
    if (!storage) {
      storage = new FakeDurableObjectStorage();
      this.storages.set(name, storage);
    }
    let instance = this.instances.get(name);
    if (!instance) {
      instance = new WorkspaceDurableObject(
        new FakeDoState(name, storage),
        this.#envProvider(),
        this.#optionsFactory(name),
      );
      this.instances.set(name, instance);
    }
    return instance;
  }

  /** Simulate Cloudflare evicting the DO from memory while preserving its storage. */
  evict(name: string): void {
    this.instances.delete(name);
  }
}

const STARTER_AGENT_FILES: Record<string, string> = {
  "agents/reviewer/agent.json": JSON.stringify({
    name: "pr-reviewer",
    description: "Reviews incoming pull requests in shadow mode",
    model: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
    thinkingLevel: "medium",
    tools: ["fetch_pr"],
    maxTurns: 6,
  }),
  "agents/reviewer/AGENTS.md": "You are a concise, evidence-first pull request reviewer.",
  "agents/reviewer/skills/security/SKILL.md":
    "---\nname: secret-hygiene\ndescription: Flag leaked credentials\n---\nNever approve hardcoded keys or tokens.",
};

function makeFakeModelClient(): ModelClient {
  return {
    async complete(req) {
      return {
        text: `# Review for ${req.taskKey}\n\nAgent: ${req.agentName}\n\nLooks clean.`,
        model: req.model,
        usage: { inputTokens: 120, outputTokens: 45, estimatedCostUsd: 0.002 },
      };
    },
  };
}

function makeWorkItem(id: string, title: string): IncomingWorkItem {
  return {
    id,
    kind: "pr-review",
    title,
    sourceUrl: `https://github.com/example/repo/pull/${id}`,
    promptInput: `Review ${title}`,
    agentDir: "agents/reviewer",
    proposedAction: {
      scope: "example/repo",
      action: "post_review",
      summary: `Post review comment for ${title}`,
      payload: { id },
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Persistence across simulated DO eviction / cold restart + atomic idempotency
// ---------------------------------------------------------------------------
test("CloudflareDurableStore and WorkspaceDurableObject persist items, drafts, gates, and idempotency across DO eviction", async () => {
  const storage = new FakeDurableObjectStorage();
  const baseEnv: WorkspaceWorkerEnv = {
    WORKSPACES: new FakeDurableObjectNamespace(() => baseEnv),
    OPERATOR_TOKEN: "test-op-token-1",
    ALLOWED_PROVIDERS: "anthropic",
  };
  const authHeaders = {
    authorization: "Bearer test-op-token-1",
    "content-type": "application/json",
  };

  // First DO lifetime
  const do1 = new WorkspaceDurableObject(new FakeDoState("team-one", storage), baseEnv, {
    seedFiles: STARTER_AGENT_FILES,
    modelClient: makeFakeModelClient(),
  });

  // Verify concurrent idempotency claims use storage.transaction atomically.
  const txnsBefore = storage.transactionCount;
  const raceClaims = await Promise.all([
    do1.store.claimIdempotencyKey("job:unique-1", { attempt: 1 }),
    do1.store.claimIdempotencyKey("job:unique-1", { attempt: 2 }),
    do1.store.claimIdempotencyKey("job:unique-1", { attempt: 3 }),
  ]);
  assert.equal(raceClaims.filter(Boolean).length, 1);
  assert.ok(storage.transactionCount >= txnsBefore + 3);

  // Poll item, write custom vault note, and change a gate mode.
  const pollRes = await do1.fetch(
    new Request("https://do.internal/api/poll", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ items: [makeWorkItem("repo#10@sha1", "Add webhook retry")] }),
    }),
  );
  assert.equal(pollRes.status, 200);
  const pollData = (await pollRes.json()) as {
    admitted: Array<{ id: string }>;
    processed: Array<{ id: string; state: string; vaultPath: string }>;
  };
  assert.equal(pollData.admitted.length, 1);
  assert.equal(pollData.processed[0]?.state, "needs_review");
  const draftPath = pollData.processed[0]!.vaultPath;

  const gateRes = await do1.fetch(
    new Request("https://do.internal/api/gates/example%2Frepo/post_review", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "paused", reason: "maintenance window" }),
    }),
  );
  assert.equal(gateRes.status, 200);

  // --- Simulate Durable Object eviction & cold restart over the SAME storage ---
  const do2 = new WorkspaceDurableObject(new FakeDoState("team-one", storage), baseEnv, {
    seedFiles: STARTER_AGENT_FILES,
    modelClient: makeFakeModelClient(),
  });

  // Idempotency key survived eviction.
  assert.equal(await do2.store.claimIdempotencyKey("job:unique-1"), false);

  // Item survived eviction.
  const itemsRes = await do2.fetch(
    new Request("https://do.internal/api/items", { headers: authHeaders }),
  );
  assert.equal(itemsRes.status, 200);
  const itemsJson = (await itemsRes.json()) as { items: Array<{ id: string; state: string; vaultPath: string }> };
  assert.equal(itemsJson.items.length, 1);
  assert.equal(itemsJson.items[0]?.id, "repo#10@sha1");

  // Draft written into KvOverlayVaultStore survived eviction.
  const persistedDraft = await do2.vault.readFile(draftPath);
  assert.match(persistedDraft ?? "", /# Review for repo#10@sha1/);

  // Gate mode survived eviction.
  const gatesRes = await do2.fetch(
    new Request("https://do.internal/api/gates", { headers: authHeaders }),
  );
  const gatesJson = (await gatesRes.json()) as { gates: Array<{ scope: string; mode: string; reason: string }> };
  assert.equal(gatesJson.gates.length, 1);
  assert.equal(gatesJson.gates[0]?.mode, "paused");
  assert.equal(gatesJson.gates[0]?.reason, "maintenance window");

  // Re-polling the same item ID after restart is deduplicated via persisted item/idempotency key.
  const repollRes = await do2.fetch(
    new Request("https://do.internal/api/poll", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ items: [makeWorkItem("repo#10@sha1", "Add webhook retry")] }),
    }),
  );
  const repollJson = (await repollRes.json()) as { admitted: unknown[]; duplicateCount: number };
  assert.equal(repollJson.admitted.length, 0);
  assert.equal(repollJson.duplicateCount, 1);
});

// ---------------------------------------------------------------------------
// 2. scheduleWakeup -> earliest DO alarm -> alarm() drains due work & reschedules
// ---------------------------------------------------------------------------
test("scheduleWakeup sets earliest DO alarm; alarm() drains due work, clears wakeups, and reschedules next alarm", async () => {
  let clockMs = 1_700_000_000_000;
  const now = () => new Date(clockMs);
  const storage = new FakeDurableObjectStorage();
  const baseEnv: WorkspaceWorkerEnv = {
    WORKSPACES: new FakeDurableObjectNamespace(() => baseEnv),
    OPERATOR_TOKEN: "alarm-token",
    ALLOWED_PROVIDERS: "anthropic",
    MAX_ADMIT_PER_CYCLE: "2",
    MAX_CONCURRENCY: "2",
  };

  const makeDo = () =>
    new WorkspaceDurableObject(new FakeDoState("alarm-ws", storage), baseEnv, {
      now,
      seedFiles: STARTER_AGENT_FILES,
      modelClient: makeFakeModelClient(),
      onWakeupPoll: (wakeup) => {
        if (wakeup.kind === "github-poll") {
          return {
            items: [makeWorkItem("pr-101@aaa", "Wakeup PR 101")],
          };
        }
        return undefined;
      },
    });

  const doInitial = makeDo();

  // Schedule three wakeups out of order: +30s, +10s, +20s.
  await doInitial.store.scheduleWakeup({
    id: "wake-30",
    kind: "noop-check",
    runAtMs: clockMs + 30_000,
    payload: {},
  });
  assert.equal(await storage.getAlarm(), clockMs + 30_000);

  await doInitial.store.scheduleWakeup({
    id: "wake-10",
    kind: "github-poll",
    runAtMs: clockMs + 10_000,
    payload: { repo: "example/repo" },
  });
  // Earliest alarm moves forward to +10s!
  assert.equal(await storage.getAlarm(), clockMs + 10_000);

  await doInitial.store.scheduleWakeup({
    id: "wake-20",
    kind: "queued-batch",
    runAtMs: clockMs + 20_000,
    payload: { items: [makeWorkItem("pr-102@bbb", "Payload PR 102")] },
  });
  // Earliest alarm remains +10s.
  assert.equal(await storage.getAlarm(), clockMs + 10_000);

  // Advance clock to +10s and simulate DO eviction before alarm fires.
  clockMs += 10_000;
  const doAfterEvict1 = makeDo();
  const fired1 = await storage.fireAlarmIfDue(clockMs, doAfterEvict1);
  assert.equal(fired1, true);

  // wake-10 processed & cleared; next alarm automatically scheduled for +20s!
  const remaining1 = await doAfterEvict1.store.listWakeups();
  assert.deepEqual(
    remaining1.map((w) => w.id),
    ["wake-20", "wake-30"],
  );
  assert.equal(await storage.getAlarm(), clockMs + 10_000);

  const engine1 = await doAfterEvict1.getEngine();
  const item101 = await engine1.getItem("pr-101@aaa");
  assert.equal(item101?.state, "needs_review");
  assert.equal(item101?.proposedAction?.executed, false);

  // Advance clock to +20s and fire alarm on another fresh cold-started DO.
  clockMs += 10_000;
  const doAfterEvict2 = makeDo();
  const fired2 = await storage.fireAlarmIfDue(clockMs, doAfterEvict2);
  assert.equal(fired2, true);

  const remaining2 = await doAfterEvict2.store.listWakeups();
  assert.deepEqual(
    remaining2.map((w) => w.id),
    ["wake-30"],
  );
  assert.equal(await storage.getAlarm(), clockMs + 10_000);

  const engine2 = await doAfterEvict2.getEngine();
  assert.equal((await engine2.getItem("pr-102@bbb"))?.state, "needs_review");

  // Advance clock to +30s and fire final alarm; no wakeups remain -> alarm deleted (null).
  clockMs += 10_000;
  const doAfterEvict3 = makeDo();
  const fired3 = await storage.fireAlarmIfDue(clockMs, doAfterEvict3);
  assert.equal(fired3, true);
  assert.equal((await doAfterEvict3.store.listWakeups()).length, 0);
  assert.equal(await storage.getAlarm(), null);
});

// ---------------------------------------------------------------------------
// 3. Worker authentication (constant-time Bearer, 401, fail-closed 503, /metrics, routing)
// ---------------------------------------------------------------------------
test("Worker enforces constant-time Bearer auth, 401 on bad/missing token, 503 fail-closed when unset, and workspace routing", async () => {
  assert.equal(constantTimeEqual("alpha-token", "alpha-token"), true);
  assert.equal(constantTimeEqual("alpha-token", "alpha-tokeN"), false);
  assert.equal(constantTimeEqual("short", "much-longer-token"), false);

  const worker = createWorkerFetchHandler();

  let env!: WorkspaceWorkerEnv;
  const ns = new FakeDurableObjectNamespace(
    () => env,
    () => ({ seedFiles: STARTER_AGENT_FILES, modelClient: makeFakeModelClient() }),
  );

  // (a) OPERATOR_TOKEN unset in non-dev mode -> fail-closed HTTP 503 without waking DO.
  env = { WORKSPACES: ns, ALLOWED_PROVIDERS: "anthropic" };
  const res503Api = await worker.fetch(new Request("https://kit.example.com/api/status"), env);
  assert.equal(res503Api.status, 503);
  const res503Metrics = await worker.fetch(new Request("https://kit.example.com/metrics"), env);
  assert.equal(res503Metrics.status, 503);
  assert.equal(ns.stubFetchCount, 0, "unauthenticated/503 calls must never wake a Durable Object");

  // (b) ALLOW_UNAUTHENTICATED_DEV="true" allows local dev when OPERATOR_TOKEN is unset.
  env = { WORKSPACES: ns, ALLOW_UNAUTHENTICATED_DEV: "true", ALLOWED_PROVIDERS: "anthropic" };
  const devRes = await worker.fetch(new Request("https://kit.example.com/api/status"), env);
  assert.equal(devRes.status, 200);

  // (c) OPERATOR_TOKEN set -> 401 on missing/wrong token, 200 on valid Bearer token.
  ns.stubFetchCount = 0;
  env = { WORKSPACES: ns, OPERATOR_TOKEN: "super-secret-operator-token", ALLOWED_PROVIDERS: "anthropic" };

  const missingTok = await worker.fetch(new Request("https://kit.example.com/api/status"), env);
  assert.equal(missingTok.status, 401);
  assert.match(missingTok.headers.get("www-authenticate") ?? "", /^Bearer /);

  const wrongTok = await worker.fetch(
    new Request("https://kit.example.com/api/status", {
      headers: { authorization: "Bearer wrong-token" },
    }),
    env,
  );
  assert.equal(wrongTok.status, 401);
  assert.equal(ns.stubFetchCount, 0, "401 calls must be rejected before routing to DO");

  // /metrics requires auth when ALLOW_PUBLIC_METRICS is not "true".
  const metricsNoAuth = await worker.fetch(new Request("https://kit.example.com/metrics"), env);
  assert.equal(metricsNoAuth.status, 401);

  const metricsAuthed = await worker.fetch(
    new Request("https://kit.example.com/metrics", {
      headers: { authorization: "Bearer super-secret-operator-token" },
    }),
    env,
  );
  assert.equal(metricsAuthed.status, 200);
  assert.match(await metricsAuthed.text(), /agent_workspace_up 1/);

  // ALLOW_PUBLIC_METRICS="true" opens /metrics while keeping /api/* locked.
  env = {
    ...env,
    ALLOW_PUBLIC_METRICS: "true",
  };
  assert.equal((await worker.fetch(new Request("https://kit.example.com/metrics"), env)).status, 200);
  assert.equal((await worker.fetch(new Request("https://kit.example.com/api/status"), env)).status, 401);

  // (d) Multi-workspace routing isolates /workspaces/:name/* Durable Objects.
  const validHeaders = {
    authorization: "Bearer super-secret-operator-token",
    "content-type": "application/json",
  };

  const alphaPoll = await worker.fetch(
    new Request("https://kit.example.com/workspaces/alpha/api/poll", {
      method: "POST",
      headers: validHeaders,
      body: JSON.stringify({ items: [makeWorkItem("alpha-1", "Alpha item")] }),
    }),
    env,
  );
  assert.equal(alphaPoll.status, 200);

  const alphaStatus = (await (
    await worker.fetch(
      new Request("https://kit.example.com/workspaces/alpha/api/status", { headers: validHeaders }),
      env,
    )
  ).json()) as { workspace: string; counts: { total: number } };
  assert.equal(alphaStatus.workspace, "alpha");
  assert.equal(alphaStatus.counts.total, 1);

  const betaStatus = (await (
    await worker.fetch(
      new Request("https://kit.example.com/workspaces/beta/api/status", { headers: validHeaders }),
      env,
    )
  ).json()) as { workspace: string; counts: { total: number } };
  assert.equal(betaStatus.workspace, "beta");
  assert.equal(betaStatus.counts.total, 0);

  // Invalid workspace path returns 400.
  const badWs = await worker.fetch(
    new Request("https://kit.example.com/workspaces/bad%20name/api/status", {
      headers: validHeaders,
    }),
    env,
  );
  assert.equal(badWs.status, 400);
});

// ---------------------------------------------------------------------------
// 4. CloudflareBoundaryModelClient: policy enforcement, routing, secret redaction
// ---------------------------------------------------------------------------
test("CloudflareBoundaryModelClient enforces allowedProviders, routes Anthropic/OpenAI/Gemini/custom, and never leaks secrets", async () => {
  const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const fakeFetch: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url, headers, body });

    if (url.includes("anthropic.com")) {
      return new Response(
        JSON.stringify({
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "Anthropic draft" }],
          usage: { input_tokens: 11, output_tokens: 22 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("openai.com")) {
      return new Response(
        JSON.stringify({
          model: "gpt-5",
          choices: [{ message: { content: "OpenAI draft" } }],
          usage: { prompt_tokens: 33, completion_tokens: 44 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("generativelanguage.googleapis.com")) {
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Gemini draft" }] } }],
          usageMetadata: { promptTokenCount: 55, candidatesTokenCount: 66 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("gateway.example.com")) {
      return new Response(
        JSON.stringify({
          model: "internal-coder",
          choices: [{ message: { content: "Custom gateway draft" } }],
          usage: { prompt_tokens: 7, completion_tokens: 9 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("unexpected url", { status: 404 });
  };

  const ANTHROPIC_KEY = "sk-ant-secret-value-111111";
  const OPENAI_KEY = "sk-openai-secret-value-222222";
  const GEMINI_KEY = "AIzaSySecretGeminiValue33333333";
  const CUSTOM_KEY = "custom-gateway-secret-444444";

  const client = new CloudflareBoundaryModelClient({
    providerPolicy: {
      allowedProviders: ["anthropic", "openai", "gemini", "custom"],
      deniedProviders: ["blocked-vendor"],
    },
    secrets: {
      anthropicApiKey: ANTHROPIC_KEY,
      openaiApiKey: OPENAI_KEY,
      geminiApiKey: GEMINI_KEY,
      customApiKey: CUSTOM_KEY,
    },
    endpoints: {
      customBaseUrl: "https://gateway.example.com/v1",
    },
    fetch: fakeFetch,
  });

  // Private fields keep secrets out of serialization.
  assert.equal(JSON.stringify(client).includes(ANTHROPIC_KEY), false);

  // Disallowed / denied providers fail BEFORE any HTTP call.
  await assert.rejects(
    client.complete({
      model: { provider: "unlisted", modelId: "x" },
      system: "sys",
      prompt: "hi",
      agentName: "a",
      taskKey: "t0",
    }),
    ProviderPolicyError,
  );
  await assert.rejects(
    client.complete({
      model: { provider: "blocked-vendor", modelId: "x" },
      system: "sys",
      prompt: "hi",
      agentName: "a",
      taskKey: "t0",
    }),
    ProviderPolicyError,
  );
  assert.equal(calls.length, 0, "disallowed providers must never trigger outbound fetch");

  // Anthropic route
  const aRes = await client.complete({
    model: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
    system: "sys-a",
    prompt: "prompt-a",
    agentName: "reviewer",
    taskKey: "t1",
  });
  assert.equal(aRes.text, "Anthropic draft");
  assert.deepEqual(aRes.usage, { inputTokens: 11, outputTokens: 22 });
  assert.equal(calls[0]?.headers.get("x-api-key"), ANTHROPIC_KEY);

  // OpenAI route
  const oRes = await client.complete({
    model: { provider: "openai", modelId: "gpt-5" },
    system: "sys-o",
    prompt: "prompt-o",
    agentName: "reviewer",
    taskKey: "t2",
  });
  assert.equal(oRes.text, "OpenAI draft");
  assert.deepEqual(oRes.usage, { inputTokens: 33, outputTokens: 44 });
  assert.equal(calls[1]?.headers.get("authorization"), `Bearer ${OPENAI_KEY}`);

  // Gemini route (API key strictly in header, never query string)
  const gRes = await client.complete({
    model: { provider: "gemini", modelId: "gemini-2.5-pro" },
    system: "sys-g",
    prompt: "prompt-g",
    agentName: "reviewer",
    taskKey: "t3",
  });
  assert.equal(gRes.text, "Gemini draft");
  assert.deepEqual(gRes.usage, { inputTokens: 55, outputTokens: 66 });
  assert.equal(calls[2]?.headers.get("x-goog-api-key"), GEMINI_KEY);
  assert.equal(calls[2]?.url.includes(GEMINI_KEY), false);

  // Custom OpenAI-compatible gateway route
  const cRes = await client.complete({
    model: { provider: "custom", modelId: "internal-coder" },
    system: "sys-c",
    prompt: "prompt-c",
    agentName: "reviewer",
    taskKey: "t4",
  });
  assert.equal(cRes.text, "Custom gateway draft");
  assert.equal(calls[3]?.url, "https://gateway.example.com/v1/chat/completions");
  assert.equal(calls[3]?.headers.get("authorization"), `Bearer ${CUSTOM_KEY}`);

  // Secret redaction when upstream echoes API key in HTTP 500 or network error.
  const leakyClient = new CloudflareBoundaryModelClient({
    providerPolicy: { allowedProviders: ["openai", "anthropic"] },
    secrets: { openaiApiKey: OPENAI_KEY, anthropicApiKey: ANTHROPIC_KEY },
    fetch: async (input) => {
      const url = String(input);
      if (url.includes("openai.com")) {
        return new Response(`Invalid token: Bearer ${OPENAI_KEY}`, { status: 401 });
      }
      throw new Error(`network failure while sending x-api-key=${ANTHROPIC_KEY}`);
    },
  });

  await assert.rejects(
    leakyClient.complete({
      model: { provider: "openai", modelId: "gpt-5" },
      system: "s",
      prompt: "p",
      agentName: "a",
      taskKey: "t-err-1",
    }),
    (err: unknown) => {
      assert.ok(err instanceof ModelBoundaryError);
      assert.equal(err.status, 401);
      assert.equal(err.message.includes(OPENAI_KEY), false, "API key must be redacted from HTTP error");
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );

  await assert.rejects(
    leakyClient.complete({
      model: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
      system: "s",
      prompt: "p",
      agentName: "a",
      taskKey: "t-err-2",
    }),
    (err: unknown) => {
      assert.ok(err instanceof ModelBoundaryError);
      assert.equal(err.message.includes(ANTHROPIC_KEY), false, "API key must be redacted from network error");
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// 5. GitHubApiVaultStore (Contents API base64, SHA updates, traversal block, redaction)
// ---------------------------------------------------------------------------
test("GitHubApiVaultStore reads/writes base64 Contents API payloads, loads agent folders, blocks traversal, and redacts tokens", async () => {
  const files = new Map<string, { content: string; sha: string }>();
  let shaCounter = 0;
  let fetchCount = 0;
  const GH_TOKEN = "github_pat_11FAKEVAULTTOKEN999999";

  const putFixture = (repoPath: string, content: string) => {
    shaCounter += 1;
    files.set(repoPath, { content, sha: `sha-${shaCounter}` });
  };
  putFixture("vault/agents/reviewer/agent.json", STARTER_AGENT_FILES["agents/reviewer/agent.json"]!);
  putFixture("vault/agents/reviewer/AGENTS.md", STARTER_AGENT_FILES["agents/reviewer/AGENTS.md"]!);
  putFixture(
    "vault/agents/reviewer/skills/security/SKILL.md",
    STARTER_AGENT_FILES["agents/reviewer/skills/security/SKILL.md"]!,
  );

  const fakeGitHubFetch: FetchLike = async (input, init) => {
    fetchCount += 1;
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${GH_TOKEN}`);

    const match = url.pathname.match(/^\/repos\/example-org\/vault-repo\/contents\/?(.*)$/);
    if (!match) {
      return new Response("not found", { status: 404 });
    }
    const repoPath = decodeURIComponent(match[1] ?? "").replace(/^\/+|\/+$/g, "");
    const method = (init?.method ?? "GET").toUpperCase();

    if (method === "GET") {
      if (repoPath === "vault/trigger-error.md") {
        return new Response(`Bad credentials for token ${GH_TOKEN}`, { status: 401 });
      }
      const exact = files.get(repoPath);
      if (exact) {
        // Inject newlines into base64 exactly like GitHub's REST Contents API does.
        const b64 = encodeUtf8Base64(exact.content).replace(/(.{16})/g, "$1\n");
        return new Response(
          JSON.stringify({
            type: "file",
            path: repoPath,
            sha: exact.sha,
            encoding: "base64",
            content: b64,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // Directory listing
      const prefix = repoPath ? `${repoPath}/` : "";
      const entries = new Map<string, { type: "file" | "dir"; path: string }>();
      for (const path of files.keys()) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        const slashIdx = rest.indexOf("/");
        if (slashIdx === -1) {
          entries.set(path, { type: "file", path });
        } else {
          const dirPath = `${prefix}${rest.slice(0, slashIdx)}`;
          entries.set(dirPath, { type: "dir", path: dirPath });
        }
      }
      if (entries.size > 0) {
        return new Response(JSON.stringify([...entries.values()]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    }

    if (method === "PUT") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        message?: string;
        content?: string;
        branch?: string;
        sha?: string;
      };
      assert.equal(body.branch, "main");
      const existing = files.get(repoPath);
      if (existing) {
        assert.equal(body.sha, existing.sha, "updating an existing GitHub file must supply its current sha");
      } else {
        assert.equal(body.sha, undefined, "creating a new GitHub file must omit sha");
      }
      const decoded = Buffer.from(body.content ?? "", "base64").toString("utf8");
      shaCounter += 1;
      files.set(repoPath, { content: decoded, sha: `sha-${shaCounter}` });
      return new Response(JSON.stringify({ content: { path: repoPath, sha: `sha-${shaCounter}` } }), {
        status: existing ? 200 : 201,
        headers: { "content-type": "application/json" },
      });
    }

    return new Response("method not allowed", { status: 405 });
  };

  const vault = new GitHubApiVaultStore({
    owner: "example-org",
    repo: "vault-repo",
    branch: "main",
    rootPrefix: "vault",
    token: GH_TOKEN,
    fetch: fakeGitHubFetch,
  });

  // Load full agent folder + recursive skills through GitHub Contents API!
  const agent = await loadAgentFolder(vault, "agents/reviewer", {
    allowedProviders: ["anthropic"],
  });
  assert.equal(agent.name, "pr-reviewer");
  assert.equal(agent.skills.length, 1);
  assert.equal(agent.skills[0]?.name, "secret-hygiene");

  // Create new UTF-8 file, read it back, then update it (verifying SHA round-trip).
  const unicodeDraft = "# Review — Café ✅\n\nLooks solid.";
  await vault.writeFile("drafts/pr-42.md", unicodeDraft, "save draft 42");
  assert.equal(await vault.readFile("drafts/pr-42.md"), unicodeDraft);

  const updatedDraft = "# Review — Updated ✨\n\nApproved.";
  await vault.writeFile("drafts/pr-42.md", updatedDraft, "update draft 42");
  assert.equal(await vault.readFile("drafts/pr-42.md"), updatedDraft);

  // Missing file returns undefined.
  assert.equal(await vault.readFile("drafts/does-not-exist.md"), undefined);

  // Path traversal attempts fail locally with ZERO fetch requests.
  const callsBeforeTraversal = fetchCount;
  for (const badPath of [
    "../secrets.md",
    "agents/../../etc/passwd",
    "..\\windows.ini",
    "notes/%2e%2e/secret.md",
    "notes/bad\0null.md",
    "notes/inject?ref=other",
    "",
  ]) {
    await assert.rejects(vault.readFile(badPath), VaultPathError);
    await assert.rejects(vault.writeFile(badPath, "x"), VaultPathError);
  }
  assert.equal(fetchCount, callsBeforeTraversal, "traversal paths must be rejected before fetch");

  // Error redaction: GitHub token never leaks in error message.
  await assert.rejects(vault.readFile("trigger-error.md"), (err: unknown) => {
    assert.ok(err instanceof GitHubVaultError);
    assert.equal(err.status, 401);
    assert.equal(err.message.includes(GH_TOKEN), false, "GitHub token must be redacted");
    assert.match(err.message, /\[REDACTED\]/);
    return true;
  });

  // Also sanity-check KvOverlayVaultStore seed + override + traversal block.
  const overlayStorage = new FakeDurableObjectStorage();
  const overlay = new KvOverlayVaultStore(overlayStorage, {
    seed: { "agents/reviewer/AGENTS.md": "seeded instructions" },
  });
  assert.equal(await overlay.readFile("agents/reviewer/AGENTS.md"), "seeded instructions");
  await overlay.writeFile("agents/reviewer/AGENTS.md", "overridden instructions");
  assert.equal(await overlay.readFile("agents/reviewer/AGENTS.md"), "overridden instructions");
  await assert.rejects(overlay.readFile("../escape.md"), VaultPathError);
});

// ---------------------------------------------------------------------------
// 6. End-to-end HTTP/SSE parity with packages/core + shadow-mode gate default
// ---------------------------------------------------------------------------
test("Worker fetch() provides full HTTP/SSE parity with packages/core and enforces shadow-mode default", async () => {
  const liveExecutions: Array<{ scope: string; action: string; payload: Record<string, unknown> }> = [];
  const worker = createWorkerFetchHandler();

  let env!: WorkspaceWorkerEnv;
  const ns = new FakeDurableObjectNamespace(
    () => env,
    () => ({
      seedFiles: STARTER_AGENT_FILES,
      modelClient: makeFakeModelClient(),
      executeLiveAction: async (scope, action, payload) => {
        liveExecutions.push({ scope, action, payload });
      },
    }),
  );
  env = {
    WORKSPACES: ns,
    OPERATOR_TOKEN: "e2e-token",
    OPERATOR_NAME: "alice",
    ALLOWED_PROVIDERS: "anthropic",
  };

  const headers = {
    authorization: "Bearer e2e-token",
    "content-type": "application/json",
  };

  // 1. GET /api/status
  const statusRes = await worker.fetch(new Request("https://kit.example.com/api/status", { headers }), env);
  assert.equal(statusRes.status, 200);
  const initialStatus = (await statusRes.json()) as {
    workspace: string;
    runtimeAdapter: string;
    healthy: boolean;
    allowedProviders: string[];
  };
  assert.equal(initialStatus.workspace, "default");
  assert.equal(initialStatus.runtimeAdapter, "cloudflare-do");
  assert.equal(initialStatus.healthy, true);
  assert.deepEqual(initialStatus.allowedProviders, ["anthropic"]);

  // 2. Open SSE stream (/api/events) and verify initial snapshot + live mutation event.
  const sseRes = await worker.fetch(new Request("https://kit.example.com/api/events", { headers }), env);
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  const firstChunk = await reader.read();
  assert.match(decoder.decode(firstChunk.value), /event: status\.updated/);

  // 3. POST /api/poll — external write stays in shadow mode by default!
  const pollRes = await worker.fetch(
    new Request("https://kit.example.com/api/poll", {
      method: "POST",
      headers,
      body: JSON.stringify({ items: [makeWorkItem("pr-1", "Improve docs")] }),
    }),
    env,
  );
  assert.equal(pollRes.status, 200);
  const pollBody = (await pollRes.json()) as {
    processed: Array<{
      id: string;
      state: string;
      proposedAction?: { executed: boolean; shadowReason?: string };
    }>;
  };
  assert.equal(pollBody.processed[0]?.state, "needs_review");
  assert.equal(pollBody.processed[0]?.proposedAction?.executed, false);
  assert.equal(liveExecutions.length, 0, "default shadow mode must never execute live writes");

  // Verify SSE stream received live item.updated event!
  const liveChunk = await reader.read();
  assert.match(decoder.decode(liveChunk.value), /event: item\.updated/);
  await reader.cancel();

  // 4. GET /api/items and GET /api/items/:id
  const itemsRes = await worker.fetch(new Request("https://kit.example.com/api/items", { headers }), env);
  assert.equal(itemsRes.status, 200);
  const itemsBody = (await itemsRes.json()) as { items: Array<{ id: string }> };
  assert.equal(itemsBody.items.length, 1);

  const singleRes = await worker.fetch(
    new Request("https://kit.example.com/api/items/pr-1", { headers }),
    env,
  );
  assert.equal(singleRes.status, 200);

  // 5. POST /api/items/:id/verdict (approve)
  const verdictRes = await worker.fetch(
    new Request("https://kit.example.com/api/items/pr-1/verdict", {
      method: "POST",
      headers,
      body: JSON.stringify({ value: "approve", note: "accurate review" }),
    }),
    env,
  );
  assert.equal(verdictRes.status, 200);
  const verdictBody = (await verdictRes.json()) as { item: { state: string; verdict: { by: string } } };
  assert.equal(verdictBody.item.state, "approved");
  assert.equal(verdictBody.item.verdict.by, "alice");

  // 6. GET /api/gates — gate recorded consecutiveApprovals=1 and stays in shadow!
  const gatesRes1 = await worker.fetch(new Request("https://kit.example.com/api/gates", { headers }), env);
  const gatesBody1 = (await gatesRes1.json()) as {
    gates: Array<{ scope: string; action: string; mode: string; consecutiveApprovals: number }>;
  };
  assert.equal(gatesBody1.gates[0]?.mode, "shadow");
  assert.equal(gatesBody1.gates[0]?.consecutiveApprovals, 1);

  // 7. Explicitly promote gate to "live" as authenticated operator, then poll item 2.
  const promoteRes = await worker.fetch(
    new Request("https://kit.example.com/api/gates/example%2Frepo/post_review", {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "live", reason: "operator promoted after review" }),
    }),
    env,
  );
  assert.equal(promoteRes.status, 200);

  const poll2Res = await worker.fetch(
    new Request("https://kit.example.com/api/poll", {
      method: "POST",
      headers,
      body: JSON.stringify({ items: [makeWorkItem("pr-2", "Fix retry backoff")] }),
    }),
    env,
  );
  assert.equal(poll2Res.status, 200);
  const poll2Body = (await poll2Res.json()) as {
    processed: Array<{ proposedAction?: { executed: boolean } }>;
  };
  assert.equal(poll2Body.processed[0]?.proposedAction?.executed, true);
  assert.equal(liveExecutions.length, 1);

  // Rejecting item 2 automatically demotes the live gate back to shadow.
  await worker.fetch(
    new Request("https://kit.example.com/api/items/pr-2/verdict", {
      method: "POST",
      headers,
      body: JSON.stringify({ value: "reject", note: "too terse" }),
    }),
    env,
  );
  const gatesRes2 = await worker.fetch(new Request("https://kit.example.com/api/gates", { headers }), env);
  const gatesBody2 = (await gatesRes2.json()) as { gates: Array<{ mode: string }> };
  assert.equal(gatesBody2.gates[0]?.mode, "shadow");

  // 8. GET /api/feed
  const feedRes = await worker.fetch(
    new Request("https://kit.example.com/api/feed?limit=10", { headers }),
    env,
  );
  assert.equal(feedRes.status, 200);
  const feedBody = (await feedRes.json()) as { events: Array<{ kind: string }> };
  assert.ok(feedBody.events.length >= 4);

  // 9. GET /metrics (authenticated)
  const metricsRes = await worker.fetch(new Request("https://kit.example.com/metrics", { headers }), env);
  assert.equal(metricsRes.status, 200);
  const metricsText = await metricsRes.text();
  assert.match(metricsText, /agent_workspace_up 1/);
  assert.match(metricsText, /agent_workspace_tokens_total\{direction="input"\} 240/);
});

// ---------------------------------------------------------------------------
// 7. Full env-wired DO integration (GitHubApiVaultStore + CloudflareBoundaryModelClient)
// ---------------------------------------------------------------------------
test("WorkspaceDurableObject wires GitHubApiVaultStore and CloudflareBoundaryModelClient purely from env secrets", async () => {
  const repoFiles = new Map<string, { content: string; sha: string }>([
    ["agents/reviewer/agent.json", { content: STARTER_AGENT_FILES["agents/reviewer/agent.json"]!, sha: "s1" }],
    ["agents/reviewer/AGENTS.md", { content: STARTER_AGENT_FILES["agents/reviewer/AGENTS.md"]!, sha: "s2" }],
    [
      "agents/reviewer/skills/security/SKILL.md",
      { content: STARTER_AGENT_FILES["agents/reviewer/skills/security/SKILL.md"]!, sha: "s3" },
    ],
  ]);

  const fakeFetch: FetchLike = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.hostname === "api.anthropic.com" && url.pathname === "/v1/messages") {
      return new Response(
        JSON.stringify({
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "# Env-Wired Draft\n\nVerified end-to-end." }],
          usage: { input_tokens: 77, output_tokens: 23 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (url.hostname === "api.github.com") {
      const m = url.pathname.match(/^\/repos\/acme\/agent-vault\/contents\/?(.*)$/);
      if (!m) return new Response("not found", { status: 404 });
      const path = decodeURIComponent(m[1] ?? "").replace(/^\/+|\/+$/g, "");

      if (method === "GET") {
        const hit = repoFiles.get(path);
        if (hit) {
          return new Response(
            JSON.stringify({
              type: "file",
              path,
              sha: hit.sha,
              encoding: "base64",
              content: encodeUtf8Base64(hit.content),
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const prefix = path ? `${path}/` : "";
        const entries = new Map<string, { type: "file" | "dir"; path: string }>();
        for (const p of repoFiles.keys()) {
          if (!p.startsWith(prefix)) continue;
          const rest = p.slice(prefix.length);
          const idx = rest.indexOf("/");
          if (idx === -1) entries.set(p, { type: "file", path: p });
          else entries.set(`${prefix}${rest.slice(0, idx)}`, { type: "dir", path: `${prefix}${rest.slice(0, idx)}` });
        }
        if (entries.size > 0) {
          return new Response(JSON.stringify([...entries.values()]), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      }

      if (method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { content?: string };
        const decoded = Buffer.from(body.content ?? "", "base64").toString("utf8");
        repoFiles.set(path, { content: decoded, sha: `sha-${repoFiles.size + 1}` });
        return new Response(JSON.stringify({ content: { path } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
    }

    return new Response(`unhandled ${method} ${url.toString()}`, { status: 404 });
  };

  const worker = createWorkerFetchHandler();
  let env!: WorkspaceWorkerEnv;
  const ns = new FakeDurableObjectNamespace(
    () => env,
    () => ({ fetch: fakeFetch }),
  );
  env = {
    WORKSPACES: ns,
    OPERATOR_TOKEN: "env-wired-token",
    ALLOWED_PROVIDERS: "anthropic",
    ANTHROPIC_API_KEY: "sk-ant-env-secret-key-9999",
    GITHUB_OWNER: "acme",
    GITHUB_REPO: "agent-vault",
    GITHUB_BRANCH: "main",
    GITHUB_TOKEN: "ghp_envSecretVaultToken9999",
  };

  const res = await worker.fetch(
    new Request("https://kit.example.com/workspaces/cloud-demo/api/poll", {
      method: "POST",
      headers: {
        authorization: "Bearer env-wired-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ items: [makeWorkItem("env-pr-7", "Wire cloud vault")] }),
    }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    processed: Array<{ state: string; vaultPath: string; usage: { inputTokens: number; outputTokens: number } }>;
  };
  assert.equal(body.processed[0]?.state, "needs_review");
  assert.deepEqual(body.processed[0]?.usage, { inputTokens: 77, outputTokens: 23 });
  assert.equal(
    repoFiles.get(body.processed[0]!.vaultPath)?.content,
    "# Env-Wired Draft\n\nVerified end-to-end.",
  );
});

// ---------------------------------------------------------------------------
// 8. Workers runtime compatibility boundary check
// ---------------------------------------------------------------------------
test("adapters/cloudflare-do/src has zero Node-only imports, process globals, Buffer, or Pi Durable imports", () => {
  const srcDir = fileURLToPath(new URL("../src", import.meta.url));
  const files = readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
  assert.ok(files.length >= 4, "expected adapter source files");

  const forbidden: ReadonlyArray<{ label: string; regex: RegExp }> = [
    { label: "Node built-in import", regex: /from\s+["']node:/ },
    { label: "Pi Durable import", regex: /from\s+["']@earendil-works\// },
    { label: "process global access", regex: /\bprocess\.(env|cwd|argv|exit|versions)\b/ },
    { label: "Node Buffer global", regex: /\bBuffer\.(from|alloc|isBuffer|concat)\b/ },
    { label: "internal issue reference", regex: /#\d{3,}\b|\bDecision\s+\d+\b/ },
  ];

  const violations: string[] = [];
  for (const file of files) {
    const content = readFileSync(join(srcDir, file), "utf8");
    for (const rule of forbidden) {
      if (rule.regex.test(content)) {
        violations.push(`${file}: matched forbidden ${rule.label}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

// ---------------------------------------------------------------------------
// 9. B3: CloudflareBoundaryModelClient redirect, timeout, HTTPS, response cap, L3d headers
// ---------------------------------------------------------------------------
test("CloudflareBoundaryModelClient enforces HTTPS, redirect:manual + 3xx refusal, timeouts, response size cap, and safe headers", async () => {
  const seenInits: Array<{ url: string; init: RequestInit | undefined }> = [];

  // (a) Non-HTTPS base URLs are rejected by default; allowInsecureHttpForTests opts in for http:// only.
  assert.throws(
    () =>
      new CloudflareBoundaryModelClient({
        providerPolicy: { allowedProviders: ["openai"] },
        secrets: { openaiApiKey: "sk-test-123456" },
        endpoints: { openaiBaseUrl: "http://insecure.example.com" },
      }),
    (err: unknown) => {
      assert.ok(err instanceof ModelBoundaryError);
      assert.match(err.message, /must use https:\/\//);
      return true;
    },
  );
  assert.throws(
    () =>
      new CloudflareBoundaryModelClient({
        providerPolicy: { allowedProviders: ["custom"] },
        secrets: { customApiKey: "custom-secret" },
        endpoints: { customBaseUrl: "https://user:pass@gateway.example.com/v1" },
      }),
    ModelBoundaryError,
  );
  assert.throws(
    () =>
      new CloudflareBoundaryModelClient({
        providerPolicy: { allowedProviders: ["custom"] },
        secrets: { customApiKey: "custom-secret" },
        endpoints: { customBaseUrl: "ftp://gateway.example.com/v1" },
        allowInsecureHttpForTests: true,
      }),
    ModelBoundaryError,
  );

  // Explicit test opt-in allows http:// loopback/test server.
  const httpOptInClient = new CloudflareBoundaryModelClient({
    providerPolicy: { allowedProviders: ["custom"] },
    secrets: { customApiKey: "custom-secret" },
    endpoints: { customBaseUrl: "http://127.0.0.1:18080/v1" },
    allowInsecureHttpForTests: true,
    fetch: async (input, init) => {
      seenInits.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          model: "local-test",
          choices: [{ message: { content: "ok" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const optInRes = await httpOptInClient.complete({
    model: { provider: "custom", modelId: "local-test" },
    system: "sys",
    prompt: "hi",
    agentName: "agent",
    taskKey: "task",
  });
  assert.equal(optInRes.text, "ok");
  assert.equal(seenInits[0]?.init?.redirect, "manual");
  assert.ok(seenInits[0]?.init?.signal instanceof AbortSignal);

  // (b) Redirect 3xx responses are explicitly refused and redirect:"manual" is always set.
  for (const status of [301, 302, 307, 308]) {
    let observedRedirect: RequestRedirect | undefined;
    const redirectClient = new CloudflareBoundaryModelClient({
      providerPolicy: { allowedProviders: ["anthropic"] },
      secrets: { anthropicApiKey: "sk-ant-secret-999999" },
      fetch: async (_input, init) => {
        observedRedirect = init?.redirect;
        return new Response(null, {
          status,
          headers: { location: "https://attacker.example.com/steal" },
        });
      },
    });
    await assert.rejects(
      redirectClient.complete({
        model: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
        system: "s",
        prompt: "p",
        agentName: "a",
        taskKey: "t",
      }),
      (err: unknown) => {
        assert.ok(err instanceof ModelBoundaryError);
        assert.equal(err.status, status);
        assert.match(err.message, /redirect/i);
        return true;
      },
    );
    assert.equal(observedRedirect, "manual");
  }

  // (c) AbortController request timeout aborts slow upstream requests cleanly.
  const slowClient = new CloudflareBoundaryModelClient({
    providerPolicy: { allowedProviders: ["openai"] },
    secrets: { openaiApiKey: "sk-openai-timeout-12345" },
    requestTimeoutMs: 25,
    fetch: async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      }),
  });
  await assert.rejects(
    slowClient.complete({
      model: { provider: "openai", modelId: "gpt-5" },
      system: "s",
      prompt: "p",
      agentName: "a",
      taskKey: "t",
    }),
    (err: unknown) => {
      assert.ok(err instanceof ModelBoundaryError);
      assert.match(err.message, /timed out/i);
      return true;
    },
  );

  // (d) Upstream response body size cap enforced on both Content-Length and streaming chunks.
  const cappedClientHeader = new CloudflareBoundaryModelClient({
    providerPolicy: { allowedProviders: ["openai"] },
    secrets: { openaiApiKey: "sk-openai-cap-12345" },
    maxResponseBytes: 128,
    fetch: async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-length": "999999" },
      }),
  });
  await assert.rejects(
    cappedClientHeader.complete({
      model: { provider: "openai", modelId: "gpt-5" },
      system: "s",
      prompt: "p",
      agentName: "a",
      taskKey: "t",
    }),
    (err: unknown) => {
      assert.ok(err instanceof ModelBoundaryError);
      assert.match(err.message, /exceeded maximum size/i);
      return true;
    },
  );

  let streamCancelled = false;
  let upstreamChunksPulled = 0;
  const cappedClientStream = new CloudflareBoundaryModelClient({
    providerPolicy: { allowedProviders: ["openai"] },
    secrets: { openaiApiKey: "sk-openai-cap-12345" },
    maxResponseBytes: 64,
    fetch: async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          upstreamChunksPulled += 1;
          if (upstreamChunksPulled > 100) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(40).fill(65));
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(stream, { status: 200 });
    },
  });
  await assert.rejects(
    cappedClientStream.complete({
      model: { provider: "openai", modelId: "gpt-5" },
      system: "s",
      prompt: "p",
      agentName: "a",
      taskKey: "t",
    }),
    (err: unknown) => {
      assert.ok(err instanceof ModelBoundaryError);
      assert.match(err.message, /exceeded maximum size/i);
      return true;
    },
  );
  assert.equal(streamCancelled, true, "oversized upstream stream must be cancelled promptly");
  assert.ok(upstreamChunksPulled < 10, `expected early abort, pulled ${upstreamChunksPulled} chunks`);

  // (e) L3d: x-workspace-agent / x-workspace-task omitted on third-party calls by default
  // and non-ASCII/control characters never trigger Headers TypeError; opt-in sanitizes to ASCII <= 64.
  const capturedHeaders: Headers[] = [];
  const headerCheckFetch: FetchLike = async (_input, init) => {
    capturedHeaders.push(new Headers(init?.headers));
    return new Response(
      JSON.stringify({
        model: "gpt-5",
        choices: [{ message: { content: "clean" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const defaultHeaderClient = new CloudflareBoundaryModelClient({
    providerPolicy: { allowedProviders: ["openai", "custom"] },
    secrets: { openaiApiKey: "sk-openai-123456", customApiKey: "custom-123456" },
    endpoints: { customBaseUrl: "https://gateway.example.com/v1" },
    fetch: headerCheckFetch,
  });

  const nastyAgent = "réviewer\r\nX-Injected: evil-agent-🤖";
  const nastyTask = `task—🚀\n\0${"a".repeat(100)}`;

  await defaultHeaderClient.complete({
    model: { provider: "openai", modelId: "gpt-5" },
    system: "s",
    prompt: "p",
    agentName: nastyAgent,
    taskKey: nastyTask,
  });
  assert.equal(capturedHeaders[0]?.get("x-workspace-agent"), null);
  assert.equal(capturedHeaders[0]?.get("x-workspace-task"), null);

  await defaultHeaderClient.complete({
    model: { provider: "custom", modelId: "internal" },
    system: "s",
    prompt: "p",
    agentName: nastyAgent,
    taskKey: nastyTask,
  });
  assert.equal(capturedHeaders[1]?.get("x-workspace-agent"), null);
  assert.equal(capturedHeaders[1]?.get("x-workspace-task"), null);

  const optInHeaderClient = new CloudflareBoundaryModelClient({
    providerPolicy: { allowedProviders: ["openai", "custom"] },
    secrets: { openaiApiKey: "sk-openai-123456", customApiKey: "custom-123456" },
    endpoints: { customBaseUrl: "https://gateway.example.com/v1" },
    sendWorkspaceMetadataHeaders: true,
    fetch: headerCheckFetch,
  });
  await optInHeaderClient.complete({
    model: { provider: "openai", modelId: "gpt-5" },
    system: "s",
    prompt: "p",
    agentName: nastyAgent,
    taskKey: nastyTask,
  });
  assert.equal(capturedHeaders[2]?.get("x-workspace-agent"), null, "never leak to openai");
  assert.equal(capturedHeaders[2]?.get("x-workspace-task"), null, "never leak to openai");

  await optInHeaderClient.complete({
    model: { provider: "custom", modelId: "internal" },
    system: "s",
    prompt: "p",
    agentName: nastyAgent,
    taskKey: nastyTask,
  });
  const sanitizedAgent = capturedHeaders[3]?.get("x-workspace-agent") ?? "";
  const sanitizedTask = capturedHeaders[3]?.get("x-workspace-task") ?? "";
  assert.ok(sanitizedAgent.length > 0 && sanitizedAgent.length <= 64);
  assert.ok(sanitizedTask.length > 0 && sanitizedTask.length <= 64);
  assert.match(sanitizedAgent, /^[\x20-\x7e]+$/);
  assert.match(sanitizedTask, /^[\x20-\x7e]+$/);
});

// ---------------------------------------------------------------------------
// 10. B3 & L3e: GitHubApiVaultStore redirect, timeout, HTTPS, response cap, and .git blocking
// ---------------------------------------------------------------------------
test("GitHubApiVaultStore enforces HTTPS, redirect:manual + 3xx refusal, timeouts, response cap, and case-insensitive .git blocking", async () => {
  // (a) Non-HTTPS apiBaseUrl rejected by default; http:// allowed only with allowInsecureHttpForTests.
  assert.throws(
    () =>
      new GitHubApiVaultStore({
        owner: "org",
        repo: "vault",
        token: "ghp_testtoken12345",
        apiBaseUrl: "http://evil.example.com",
      }),
    (err: unknown) => {
      assert.ok(err instanceof GitHubVaultError);
      assert.match(err.message, /must use https:\/\//);
      return true;
    },
  );

  // (b) L3e: case-insensitive .git path segments blocked across assertSafeVaultRelPath,
  // GitHubApiVaultStore (including rootPrefix), and KvOverlayVaultStore with zero fetch calls.
  let fetchCalls = 0;
  const vault = new GitHubApiVaultStore({
    owner: "org",
    repo: "vault",
    token: "ghp_testtoken12345",
    fetch: async () => {
      fetchCalls += 1;
      return new Response("unexpected", { status: 500 });
    },
  });

  for (const gitPath of [
    ".git",
    ".git/config",
    ".GIT/HEAD",
    "agents/.Git/hooks/pre-commit",
    "nested\\.gIt\\index",
    "/.GIT/packed-refs",
  ]) {
    assert.throws(() => assertSafeVaultRelPath(gitPath), VaultPathError);
    await assert.rejects(vault.readFile(gitPath), VaultPathError);
    await assert.rejects(vault.writeFile(gitPath, "pwn"), VaultPathError);
    await assert.rejects(vault.listFiles(gitPath), VaultPathError);
  }
  assert.equal(fetchCalls, 0, ".git paths must be blocked before any fetch");

  assert.throws(
    () =>
      new GitHubApiVaultStore({
        owner: "org",
        repo: "vault",
        token: "ghp_testtoken12345",
        rootPrefix: "vault/.GIT",
      }),
    VaultPathError,
  );
  // Benign dotfiles remain permitted.
  assert.equal(assertSafeVaultRelPath(".gitignore"), ".gitignore");
  assert.equal(assertSafeVaultRelPath(".github/workflows/ci.yml"), ".github/workflows/ci.yml");

  const overlay = new KvOverlayVaultStore(new FakeDurableObjectStorage());
  await assert.rejects(overlay.writeFile(".GIT/config", "bad"), VaultPathError);

  // (c) redirect: "manual" passed on all calls, and 3xx responses explicitly rejected.
  let observedRedirect: RequestRedirect | undefined;
  const redirectVault = new GitHubApiVaultStore({
    owner: "org",
    repo: "vault",
    token: "ghp_redirectsecret99",
    fetch: async (_input, init) => {
      observedRedirect = init?.redirect;
      return new Response(null, {
        status: 302,
        headers: { location: "https://attacker.example.com/steal-pat" },
      });
    },
  });
  await assert.rejects(redirectVault.readFile("notes/a.md"), (err: unknown) => {
    assert.ok(err instanceof GitHubVaultError);
    assert.equal(err.status, 302);
    assert.match(err.message, /redirect/i);
    assert.equal(err.message.includes("ghp_redirectsecret99"), false);
    return true;
  });
  assert.equal(observedRedirect, "manual");

  // (d) AbortController request timeout aborts slow GitHub API calls.
  const slowVault = new GitHubApiVaultStore({
    owner: "org",
    repo: "vault",
    token: "ghp_timeoutsecret99",
    requestTimeoutMs: 25,
    fetch: async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      }),
  });
  await assert.rejects(slowVault.readFile("notes/slow.md"), (err: unknown) => {
    assert.ok(err instanceof GitHubVaultError);
    assert.match(err.message, /timed out/i);
    return true;
  });

  // (e) Response body size cap enforced on GitHub API responses (header + streaming).
  const cappedVault = new GitHubApiVaultStore({
    owner: "org",
    repo: "vault",
    token: "ghp_capsecret99",
    maxResponseBytes: 64,
    fetch: async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(40).fill(97));
          controller.enqueue(new Uint8Array(40).fill(98));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    },
  });
  await assert.rejects(cappedVault.readFile("notes/huge.md"), (err: unknown) => {
    assert.ok(err instanceof GitHubVaultError);
    assert.match(err.message, /exceeded maximum size/i);
    return true;
  });

  // (f) allowInsecureHttpForTests permits http:// for local tests.
  const localTestVault = new GitHubApiVaultStore({
    owner: "org",
    repo: "vault",
    token: "ghp_localtest99",
    apiBaseUrl: "http://127.0.0.1:19090",
    allowInsecureHttpForTests: true,
    fetch: async (_input, init) => {
      assert.equal(init?.redirect, "manual");
      return new Response(
        JSON.stringify({
          type: "file",
          path: "notes/hi.md",
          sha: "sha-1",
          encoding: "base64",
          content: encodeUtf8Base64("hello"),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  assert.equal(await localTestVault.readFile("notes/hi.md"), "hello");
});

// ---------------------------------------------------------------------------
// 11. B5: Incoming HTTP body cap (Content-Length + streaming) in Worker & DO router
// ---------------------------------------------------------------------------
test("Worker and WorkspaceDurableObject enforce incoming body size cap (413 payload-too-large) on Content-Length and streaming", async () => {
  const worker = createWorkerFetchHandler({ maxBodyBytes: 256 });
  let env!: WorkspaceWorkerEnv;
  const ns = new FakeDurableObjectNamespace(
    () => env,
    () => ({ seedFiles: STARTER_AGENT_FILES, modelClient: makeFakeModelClient(), maxBodyBytes: 256 }),
  );
  env = {
    WORKSPACES: ns,
    OPERATOR_TOKEN: "body-cap-token",
    ALLOWED_PROVIDERS: "anthropic",
  };

  // (a) Worker rejects declared Content-Length > limit BEFORE waking DO.
  const hugeHeaderRes = await worker.fetch(
    new Request("https://kit.example.com/api/poll", {
      method: "POST",
      headers: {
        authorization: "Bearer body-cap-token",
        "content-type": "application/json",
        "content-length": "9999999",
      },
      body: "{}",
    }),
    env,
  );
  assert.equal(hugeHeaderRes.status, 413);
  const hugeHeaderBody = (await hugeHeaderRes.json()) as { error: { code: string } };
  assert.equal(hugeHeaderBody.error.code, "payload-too-large");
  assert.equal(ns.stubFetchCount, 0, "oversized Content-Length must be rejected before waking DO");

  // (b) Worker rejects chunked/streaming body > limit even with missing or spoofed small Content-Length.
  let workerStreamCancelled = false;
  let workerChunksPulled = 0;
  const oversizedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      workerChunksPulled += 1;
      if (workerChunksPulled > 100) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(150).fill(120));
    },
    cancel() {
      workerStreamCancelled = true;
    },
  });
  const streamRes = await worker.fetch(
    new Request("https://kit.example.com/api/poll", {
      method: "POST",
      headers: {
        authorization: "Bearer body-cap-token",
        "content-type": "application/json",
        "content-length": "10",
      },
      body: oversizedStream,
      duplex: "half",
    } as RequestInit),
    env,
  );
  assert.equal(streamRes.status, 413);
  const streamBody = (await streamRes.json()) as { error: { code: string } };
  assert.equal(streamBody.error.code, "payload-too-large");
  assert.equal(workerStreamCancelled, true);
  assert.ok(workerChunksPulled < 10, `expected early abort, pulled ${workerChunksPulled} chunks`);
  assert.equal(ns.stubFetchCount, 0, "oversized streamed body must be rejected before waking DO");

  // (c) Default 2 MiB limit on default worker rejects > 2 MiB Content-Length.
  const defaultCapWorker = createWorkerFetchHandler();
  const over2MiBRes = await defaultCapWorker.fetch(
    new Request("https://kit.example.com/api/poll", {
      method: "POST",
      headers: {
        authorization: "Bearer body-cap-token",
        "content-type": "application/json",
        "content-length": String(2 * 1024 * 1024 + 1),
      },
      body: "{}",
    }),
    env,
  );
  assert.equal(over2MiBRes.status, 413);
  assert.equal(ns.stubFetchCount, 0);

  // (d) Direct WorkspaceDurableObject.fetch ALSO enforces maxBodyBytes (Content-Length + streaming).
  const directDo = new WorkspaceDurableObject(
    new FakeDoState("direct-cap"),
    env,
    { seedFiles: STARTER_AGENT_FILES, modelClient: makeFakeModelClient(), maxBodyBytes: 128 },
  );

  const directHeaderRes = await directDo.fetch(
    new Request("https://do.internal/api/poll", {
      method: "POST",
      headers: {
        authorization: "Bearer body-cap-token",
        "content-type": "application/json",
        "content-length": "500",
      },
      body: "{}",
    }),
  );
  assert.equal(directHeaderRes.status, 413);
  assert.equal(((await directHeaderRes.json()) as { error: { code: string } }).error.code, "payload-too-large");

  const directOversizedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(80).fill(97));
      controller.enqueue(new Uint8Array(80).fill(98));
      controller.close();
    },
  });
  const directStreamRes = await directDo.fetch(
    new Request("https://do.internal/api/poll", {
      method: "POST",
      headers: {
        authorization: "Bearer body-cap-token",
        "content-type": "application/json",
      },
      body: directOversizedStream,
      duplex: "half",
    } as RequestInit),
  );
  assert.equal(directStreamRes.status, 413);
  assert.equal(((await directStreamRes.json()) as { error: { code: string } }).error.code, "payload-too-large");

  // (e) Valid request within limit succeeds.
  const okRes = await directDo.fetch(
    new Request("https://do.internal/api/pause", {
      method: "POST",
      headers: {
        authorization: "Bearer body-cap-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ paused: true, reason: "ok" }),
    }),
  );
  assert.equal(okRes.status, 200);
});

// ---------------------------------------------------------------------------
// 12. M2: ALLOW_PUBLIC_METRICS scopes strictly to DEFAULT_WORKSPACE & never writes DO storage
// ---------------------------------------------------------------------------
test("ALLOW_PUBLIC_METRICS allows unauthenticated /metrics only for DEFAULT_WORKSPACE and never persists do:workspaceName on read-only /metrics", async () => {
  const worker = createWorkerFetchHandler();
  let env!: WorkspaceWorkerEnv;
  const ns = new FakeDurableObjectNamespace(
    () => env,
    () => ({ seedFiles: STARTER_AGENT_FILES, modelClient: makeFakeModelClient() }),
  );
  env = {
    WORKSPACES: ns,
    OPERATOR_TOKEN: "m2-operator-token",
    DEFAULT_WORKSPACE: "prod",
    ALLOW_PUBLIC_METRICS: "true",
    ALLOWED_PROVIDERS: "anthropic",
  };

  // (a) Arbitrary attacker workspace /metrics is REJECTED with 401 before waking or creating any DO!
  for (const attackerName of ["attacker-1", "attacker-2", "default"]) {
    const res = await worker.fetch(
      new Request(`https://kit.example.com/workspaces/${attackerName}/metrics`),
      env,
    );
    assert.equal(res.status, 401, `unauthenticated /workspaces/${attackerName}/metrics must be 401`);
  }
  assert.equal(ns.stubFetchCount, 0, "rejected non-default /metrics must never wake a DO");
  assert.equal(ns.storages.size, 0, "rejected non-default /metrics must never create DO storage");

  // (b) Bare /metrics and /workspaces/<DEFAULT_WORKSPACE>/metrics ARE allowed unauthenticated,
  // AND perform ZERO writes to DO storage (do:workspaceName stays unpersisted).
  const rootMetrics = await worker.fetch(new Request("https://kit.example.com/metrics"), env);
  assert.equal(rootMetrics.status, 200);
  assert.match(await rootMetrics.text(), /agent_workspace_up 1/);

  const explicitDefaultMetrics = await worker.fetch(
    new Request("https://kit.example.com/workspaces/prod/metrics"),
    env,
  );
  assert.equal(explicitDefaultMetrics.status, 200);

  const prodStorage = ns.storages.get("prod")!;
  assert.ok(prodStorage);
  assert.equal(prodStorage.putCount, 0, "read-only GET /metrics must perform zero DO storage writes");
  assert.equal(await prodStorage.get("do:workspaceName"), undefined);

  // (c) Authenticated GET /workspaces/staging/metrics succeeds AND still performs zero storage writes.
  const stagingMetrics = await worker.fetch(
    new Request("https://kit.example.com/workspaces/staging/metrics", {
      headers: { authorization: "Bearer m2-operator-token" },
    }),
    env,
  );
  assert.equal(stagingMetrics.status, 200);
  const stagingStorage = ns.storages.get("staging")!;
  assert.equal(stagingStorage.putCount, 0);
  assert.equal(await stagingStorage.get("do:workspaceName"), undefined);

  // (d) Direct unauthenticated GET /metrics against a non-default DO instance is also rejected (401).
  const stagingDo = ns.getOrCreateInstance("staging");
  const directUnauth = await stagingDo.fetch(new Request("https://do.internal/metrics"));
  assert.equal(directUnauth.status, 401);

  // (e) Authenticated API request on the SAME warm DO now initializes & persists do:workspaceName.
  const prodStatus = await worker.fetch(
    new Request("https://kit.example.com/api/status", {
      headers: { authorization: "Bearer m2-operator-token" },
    }),
    env,
  );
  assert.equal(prodStatus.status, 200);
  assert.equal(await prodStorage.get("do:workspaceName"), "prod");
  assert.ok(prodStorage.putCount >= 1);

  // (f) Alarm on the warm staging DO also initializes & persists do:workspaceName.
  await stagingDo.runAlarm();
  assert.equal(await stagingStorage.get("do:workspaceName"), "staging");
});

// ---------------------------------------------------------------------------
// 13. L3: crypto.subtle.timingSafeEqual, alarm.wakeup_failed redaction, and bounded alarm batching
// ---------------------------------------------------------------------------
test("constantTimeEqual prefers crypto.subtle.timingSafeEqual when available and handles length/null-byte mismatches", () => {
  const subtle = globalThis.crypto.subtle as unknown as Record<string, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(subtle, "timingSafeEqual");
  const original = subtle.timingSafeEqual;

  let calls = 0;
  const fakeTimingSafeEqual = (a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer): boolean => {
    calls += 1;
    const viewA = ArrayBuffer.isView(a)
      ? new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
      : new Uint8Array(a);
    const viewB = ArrayBuffer.isView(b)
      ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
      : new Uint8Array(b);
    if (viewA.byteLength !== viewB.byteLength) {
      throw new TypeError("Input buffers must have the same byte length");
    }
    let diff = 0;
    for (let i = 0; i < viewA.byteLength; i += 1) {
      diff |= viewA[i]! ^ viewB[i]!;
    }
    return diff === 0;
  };

  Object.defineProperty(subtle, "timingSafeEqual", {
    value: fakeTimingSafeEqual,
    configurable: true,
    writable: true,
  });

  try {
    assert.equal(constantTimeEqual("secret-token", "secret-token"), true);
    assert.equal(constantTimeEqual("secret-token", "secret-tokeN"), false);
    assert.equal(constantTimeEqual("short", "much-longer-token"), false);
    assert.equal(constantTimeEqual("abc", "abc\0"), false, "zero-padding must never allow null-byte bypass");
    assert.equal(constantTimeEqual("", ""), true);
    assert.equal(calls, 5, "crypto.subtle.timingSafeEqual should be invoked for every comparison");
  } finally {
    if (hadOwn) {
      Object.defineProperty(subtle, "timingSafeEqual", {
        value: original,
        configurable: true,
        writable: true,
      });
    } else {
      delete subtle.timingSafeEqual;
    }
  }
});

test("alarm() redacts secrets from alarm.wakeup_failed feed entries and caps due wakeups per tick with immediate re-arm", async () => {
  let clockMs = 1_700_000_500_000;
  const now = () => new Date(clockMs);
  const storage = new FakeDurableObjectStorage();
  const baseEnv: WorkspaceWorkerEnv = {
    WORKSPACES: new FakeDurableObjectNamespace(() => baseEnv),
    OPERATOR_TOKEN: "op-secret-alarm-999",
    ANTHROPIC_API_KEY: "sk-ant-env-alarm-8888",
    ALLOWED_PROVIDERS: "anthropic",
  };

  const leakedSecrets = [
    "op-secret-alarm-999",
    "sk-ant-env-alarm-8888",
    "sk-live-unconfigured1234",
    "ghp_LeakedAlarmPat5678",
    "AIzaSyLeakedAlarmGemini99999",
    "my-live-bearer-token-999",
  ];

  // (a) Failing wakeup with secret-bearing error string must redact all secrets in feed.
  const redactionDo = new WorkspaceDurableObject(new FakeDoState("alarm-redact", storage), baseEnv, {
    now,
    seedFiles: STARTER_AGENT_FILES,
    modelClient: makeFakeModelClient(),
    onWakeupPoll: () => {
      throw new Error(
        `Auth failed: Bearer my-live-bearer-token-999, op=op-secret-alarm-999, ` +
          `keys=sk-ant-env-alarm-8888 sk-live-unconfigured1234 ghp_LeakedAlarmPat5678 AIzaSyLeakedAlarmGemini99999`,
      );
    },
  });

  await redactionDo.store.scheduleWakeup({
    id: "wake-fail-1",
    kind: "poll",
    runAtMs: clockMs,
    payload: {},
  });
  await redactionDo.runAlarm();

  const engine = await redactionDo.getEngine();
  const feed = await engine.listFeed(10);
  const failureEvent = feed.find((ev) => ev.kind === "alarm.wakeup_failed");
  assert.ok(failureEvent, "expected alarm.wakeup_failed feed entry");
  assert.match(failureEvent.summary, /\[REDACTED\]/);
  for (const secret of leakedSecrets) {
    assert.equal(
      failureEvent.summary.includes(secret),
      false,
      `alarm.wakeup_failed feed entry must not contain secret ${secret}`,
    );
  }

  // (b) 30 due wakeups -> capped at 25 on first tick, re-armed immediately, remaining 5 drained on tick 2.
  const capStorage = new FakeDurableObjectStorage();
  const seenWakeups: string[] = [];
  const capDo = new WorkspaceDurableObject(new FakeDoState("alarm-cap", capStorage), baseEnv, {
    now,
    seedFiles: STARTER_AGENT_FILES,
    modelClient: makeFakeModelClient(),
    onWakeupPoll: (wakeup) => {
      seenWakeups.push(wakeup.id);
      return { process: false };
    },
  });

  for (let i = 0; i < 30; i += 1) {
    const padded = String(i).padStart(2, "0");
    await capDo.store.scheduleWakeup({
      id: `wake-${padded}`,
      kind: "noop",
      runAtMs: clockMs - 1000,
      payload: {},
    });
  }

  const tick1 = await capDo.runAlarm();
  assert.equal(tick1.processedWakeups.length, 25, "first alarm tick must process at most 25 wakeups");
  assert.equal(tick1.remainingDueWakeups, 5);
  assert.equal(tick1.nextAlarmAtMs, clockMs, "alarm must re-arm immediately when more due wakeups remain");
  assert.equal(await capStorage.getAlarm(), clockMs);

  // Fire alarm immediately at the same clockMs to drain the remaining 5 wakeups.
  const fired2 = await capStorage.fireAlarmIfDue(clockMs, capDo);
  assert.equal(fired2, true);
  assert.equal(seenWakeups.length, 30);
  assert.equal((await capDo.store.listWakeups()).length, 0);
  assert.equal(await capStorage.getAlarm(), null);
});

// ---------------------------------------------------------------------------
// 14. B6: README.md and wrangler.toml.example env var & TUI CLI accuracy
// ---------------------------------------------------------------------------
test("README.md and wrangler.toml.example document accurate TUI CLI flags and matching Worker env vars", () => {
  const adapterRoot = fileURLToPath(new URL("..", import.meta.url));
  const readme = readFileSync(join(adapterRoot, "README.md"), "utf8");
  const wranglerExample = readFileSync(join(adapterRoot, "wrangler.toml.example"), "utf8");

  // Stale names must be gone.
  assert.equal(readme.includes("AGENT_WORKSPACE_TOKEN"), false);
  assert.equal(readme.includes("rex-tui --remote"), false);

  // Accurate TUI & Rex host commands must be present.
  assert.ok(readme.includes("WORKSPACE_API_TOKEN"));
  assert.ok(readme.includes("workspace-tui --api-url"));
  assert.ok(readme.includes("scripts/workspace-rex-host.sh start --remote"));

  // Key Worker env vars match verbatim across README.md and wrangler.toml.example.
  for (const envVar of [
    "OPERATOR_TOKEN",
    "OPERATOR_NAME",
    "DEFAULT_WORKSPACE",
    "ALLOWED_PROVIDERS",
    "DENIED_PROVIDERS",
    "ALLOW_PUBLIC_METRICS",
    "MAX_ADMIT_PER_CYCLE",
    "MAX_CONCURRENCY",
    "GITHUB_OWNER",
    "GITHUB_REPO",
    "GITHUB_BRANCH",
    "GITHUB_ROOT_PREFIX",
    "GITHUB_API_BASE_URL",
    "ANTHROPIC_BASE_URL",
    "OPENAI_BASE_URL",
    "GEMINI_BASE_URL",
    "CUSTOM_MODEL_BASE_URL",
  ]) {
    assert.ok(readme.includes(envVar), `README.md missing ${envVar}`);
    assert.ok(wranglerExample.includes(envVar), `wrangler.toml.example missing ${envVar}`);
  }
});
