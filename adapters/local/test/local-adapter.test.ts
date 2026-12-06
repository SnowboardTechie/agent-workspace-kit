import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadAgentFolder } from "@agent-workspace-kit/core";
import {
  FsGitVaultStore,
  loadWorkspaceConfig,
  PiDurableRuntimeAdapter,
  SqliteDurableStore,
  startLocalWorkspaceServer,
  toPiDurableAgentConfig,
  VaultSecurityError,
  type PiDurableDocStoreTx,
  type PiDurableHarnessBridge,
} from "../src/index.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

function findRepoRoot(startDir: string): string {
  let dir = startDir;
  while (true) {
    if (existsSync(join(dir, "examples", "pr-review-workspace", "workspace.json"))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`unable to locate repository root from ${startDir}`);
    }
    dir = parent;
  }
}

const REPO_ROOT = findRepoRoot(THIS_DIR);
const EXAMPLE_WORKSPACE_DIR = join(REPO_ROOT, "examples", "pr-review-workspace");

function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return fn(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

test("SqliteDurableStore uses WAL mode and persists KV, idempotency claims, and wakeups across restart", async () => {
  await withTempDir("awk-sqlite-", async (dir) => {
    const dbPath = join(dir, "state", "workspace.sqlite");

    const store1 = new SqliteDurableStore(dbPath);
    assert.equal(store1.journalMode(), "wal");

    await store1.put("item:pr-1", { id: "pr-1", state: "queued" });
    await store1.put("item:pr-2", { id: "pr-2", state: "needs_review" });
    await store1.put("meta:workspace", { paused: false });

    assert.equal(await store1.claimIdempotencyKey("admit:pr-1", { source: "poll" }), true);
    assert.equal(await store1.claimIdempotencyKey("admit:pr-1"), false);

    await store1.scheduleWakeup({
      id: "wake-2",
      kind: "poll",
      runAtMs: 2000,
      payload: { repo: "example-org/example-repo" },
    });
    await store1.scheduleWakeup({
      id: "wake-1",
      kind: "retry",
      runAtMs: 1000,
      payload: { itemId: "pr-1" },
    });
    store1.close();
    assert.equal(store1.isClosed, true);

    // Reopen fresh instance against the same SQLite file to verify crash/restart persistence.
    const store2 = new SqliteDurableStore(dbPath);
    try {
      const items = await store2.list<{ id: string }>("item:");
      assert.deepEqual(
        items.map((r) => r.key),
        ["item:pr-1", "item:pr-2"],
      );
      // Idempotency key remains claimed after restart.
      assert.equal(await store2.claimIdempotencyKey("admit:pr-1"), false);
      assert.equal(await store2.claimIdempotencyKey("admit:pr-3"), true);

      const wakeups = await store2.listWakeups();
      assert.deepEqual(
        wakeups.map((w) => w.id),
        ["wake-1", "wake-2"],
      );
      await store2.clearWakeup("wake-1");
      assert.deepEqual(
        (await store2.listWakeups()).map((w) => w.id),
        ["wake-2"],
      );

      assert.equal(await store2.delete("item:pr-1"), true);
      assert.equal(await store2.get("item:pr-1"), undefined);
    } finally {
      store2.close();
    }
  });
});

test("PiDurableRuntimeAdapter bridges Pi Durable harness lifecycle, atomic commits, and agent config", async () => {
  const docs = new Map<string, unknown>();
  let resumed = 0;
  let closed = 0;
  const scheduled: string[] = [];
  const cleared: string[] = [];

  const mockBridge: PiDurableHarnessBridge = {
    async resume() {
      resumed += 1;
    },
    async commit<R>(fn: (tx: PiDurableDocStoreTx) => Promise<R> | R): Promise<R> {
      const tx: PiDurableDocStoreTx = {
        getDoc: <T>(name: string) => docs.get(name) as T | undefined,
        setDoc: <T>(name: string, val: T) => {
          docs.set(name, val);
        },
      };
      return fn(tx);
    },
    async onWakeupScheduled(w) {
      scheduled.push(w.id);
    },
    async onWakeupCleared(id) {
      cleared.push(id);
    },
    async close() {
      closed += 1;
    },
  };

  const adapter = new PiDurableRuntimeAdapter({ harnessBridge: mockBridge });
  assert.equal(adapter.mode, "pi-durable");
  assert.equal(adapter.runtimeAdapterName, "local-pi-durable");

  await adapter.start();
  assert.equal(resumed, 1);

  await adapter.store.put("item:1", { title: "Hello" });
  assert.deepEqual(await adapter.store.get("item:1"), { title: "Hello" });
  assert.equal(await adapter.store.claimIdempotencyKey("k1"), true);
  assert.equal(await adapter.store.claimIdempotencyKey("k1"), false);

  await adapter.store.scheduleWakeup({
    id: "w1",
    kind: "poll",
    runAtMs: 5000,
    payload: {},
  });
  assert.deepEqual(scheduled, ["w1"]);
  await adapter.store.clearWakeup("w1");
  assert.deepEqual(cleared, ["w1"]);

  await adapter.close();
  assert.equal(closed, 1);

  // Verify AgentDefinition -> Pi Durable pi.agent conversion against the example workspace.
  const vault = new FsGitVaultStore(join(EXAMPLE_WORKSPACE_DIR, "vault"), {
    readOnlyMounts: { agents: join(EXAMPLE_WORKSPACE_DIR, "agents") },
  });
  const agent = await loadAgentFolder(vault, "agents/reviewer", {
    allowedProviders: ["anthropic", "openai", "ollama"],
  });
  const piCfg = toPiDurableAgentConfig(agent);
  assert.equal(piCfg.model.provider, "anthropic");
  assert.equal(piCfg.model.modelId, "claude-sonnet-4-5");
  assert.match(piCfg.instructions, /security-basics/);
  assert.ok(piCfg.tools.includes("read_pr_diff"));
});

test("FsGitVaultStore enforces traversal protection, refuses symlink escapes, and supports Git auto-commit", async () => {
  await withTempDir("awk-vault-", async (dir) => {
    const vaultDir = join(dir, "vault");
    const outsideFile = join(dir, "outside-secret.txt");
    writeFileSync(outsideFile, "top-secret", "utf8");

    execFileSync("git", ["init", "-q", vaultDir]);
    const vault = new FsGitVaultStore(vaultDir, { autoCommit: true });

    await vault.writeFile("drafts/pr-1.md", "# Draft 1\n", "vault: add draft 1");
    assert.equal(await vault.readFile("drafts/pr-1.md"), "# Draft 1\n");
    assert.deepEqual(await vault.listFiles("drafts"), ["drafts/pr-1.md"]);

    const logMsg = execFileSync("git", ["-C", vaultDir, "log", "-1", "--pretty=%s"], {
      encoding: "utf8",
    }).trim();
    assert.equal(logMsg, "vault: add draft 1");

    // Path traversal attempts must throw.
    await assert.rejects(vault.readFile("../outside-secret.txt"), /escapes root/);
    await assert.rejects(vault.writeFile("drafts/../../evil.md", "bad"), /escapes root/);
    await assert.rejects(vault.readFile(".git/HEAD"), VaultSecurityError);
    await assert.rejects(vault.writeFile("drafts/bad\0.md", "bad"), VaultSecurityError);

    // Symlink escaping the vault root must also be refused.
    symlinkSync(outsideFile, join(vaultDir, "escape-link.md"));
    await assert.rejects(vault.readFile("escape-link.md"), VaultSecurityError);
  });
});

test("local HTTP/SSE server + auto-started model proxy round-trip, restart persistence, catch-up cap, and Unix socket", async () => {
  await withTempDir("awk-local-e2e-", async (dir) => {
    const wsCopy = join(dir, "workspace");
    const stateDir = join(dir, "state");
    cpSync(EXAMPLE_WORKSPACE_DIR, wsCopy, { recursive: true });

    const realAnthropicKey = "sk-ant-local-e2e-real-secret-5555";
    const upstreamAuthHeaders: string[] = [];

    // Start a fake Anthropic upstream HTTP server on loopback.
    const fakeUpstream = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        upstreamAuthHeaders.push(String(req.headers["x-api-key"] ?? ""));
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages?: Array<{ content?: string }>;
        };
        const prompt = parsed.messages?.[0]?.content ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: "claude-sonnet-4-5",
            content: [
              {
                type: "text",
                text: `## Summary\nReviewed prompt: ${prompt}\n\n## Findings\nNo blocking findings.\n`,
              },
            ],
            usage: { input_tokens: 90, output_tokens: 35 },
          }),
        );
      });
    });
    await new Promise<void>((resolveListen) => fakeUpstream.listen(0, "127.0.0.1", resolveListen));
    const upstreamAddr = fakeUpstream.address() as AddressInfo;
    const upstreamUrl = `http://127.0.0.1:${upstreamAddr.port}`;

    // Point the workspace copy's anthropic provider at the fake local upstream.
    const wsJsonPath = join(wsCopy, "workspace.json");
    const wsJson = JSON.parse(
      execFileSync("cat", [wsJsonPath], { encoding: "utf8" }),
    ) as Record<string, unknown>;
    (wsJson.providers as Record<string, Record<string, unknown>>).anthropic!.baseUrl = upstreamUrl;
    writeFileSync(wsJsonPath, JSON.stringify(wsJson, null, 2), "utf8");

    const liveActions: string[] = [];
    const server1 = await startLocalWorkspaceServer({
      workspaceDir: wsCopy,
      stateDir,
      host: "127.0.0.1",
      port: 0,
      env: { ANTHROPIC_API_KEY: realAnthropicKey },
      async executeLiveAction(scope, action) {
        liveActions.push(`${scope}:${action}`);
      },
    });

    try {
      assert.ok(server1.url?.startsWith("http://127.0.0.1:"));
      assert.ok(server1.proxy?.url.startsWith("http://127.0.0.1:"));

      // Connect an SSE listener before polling so we observe both initial snapshot and live updates.
      const sseRes = await fetch(`${server1.url}/api/events`);
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
      const sseReader = sseRes.body!.getReader();
      const firstChunk = await sseReader.read();
      const firstText = new TextDecoder().decode(firstChunk.value);
      assert.match(firstText, /event: status\.updated/);

      // Submit 7 PRs after wake: workspace.json caps maxAdmitPerCycle = 5.
      const incoming = Array.from({ length: 7 }, (_, i) => ({
        id: `example-org/example-repo#${i + 1}@sha${i + 1}`,
        kind: "pr-review",
        title: `PR #${i + 1}: Improve handler`,
        sourceUrl: `https://github.com/example-org/example-repo/pull/${i + 1}`,
        promptInput: `Review PR #${i + 1}`,
        agentDir: "agents/reviewer",
        proposedAction: {
          scope: "example-org/example-repo",
          action: "post_review",
          summary: `Post review on #${i + 1}`,
          payload: { pr: i + 1 },
        },
      }));

      const pollRes = await fetch(`${server1.url}/api/poll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ items: incoming }),
      });
      assert.equal(pollRes.status, 200);
      const pollJson = (await pollRes.json()) as {
        admitted: Array<{ id: string }>;
        deferredCount: number;
        processed: Array<{ id: string; state: string; vaultPath?: string; proposedAction?: { executed: boolean } }>;
      };

      assert.equal(pollJson.admitted.length, 5, "maxAdmitPerCycle=5 bounds wake catch-up");
      assert.equal(pollJson.deferredCount, 2);
      assert.equal(pollJson.processed.length, 2, "maxConcurrency=2 processed in first batch");
      assert.equal(pollJson.processed[0]?.state, "needs_review");
      assert.equal(pollJson.processed[0]?.proposedAction?.executed, false);
      assert.equal(liveActions.length, 0, "shadow mode must never execute live writes");

      // Upstream received the real API key from the model proxy (not any placeholder).
      assert.equal(upstreamAuthHeaders.length, 2);
      assert.equal(upstreamAuthHeaders[0], realAnthropicKey);

      // Draft was persisted into vault/drafts/.
      const draftPath = pollJson.processed[0]!.vaultPath!;
      assert.ok(existsSync(join(wsCopy, "vault", draftPath)));

      // Live SSE stream should have received item.updated events.
      const liveChunk = await sseReader.read();
      const liveText = new TextDecoder().decode(liveChunk.value);
      assert.match(liveText, /event: (item\.updated|feed\.appended)/);
      await sseReader.cancel();

      // Approve the first processed item so we can verify persistence across restart.
      const reviewedId = pollJson.processed[0]!.id;
      const verdictRes = await fetch(
        `${server1.url}/api/items/${encodeURIComponent(reviewedId)}/verdict`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ value: "approve", note: "accurate draft" }),
        },
      );
      assert.equal(verdictRes.status, 200);

      // Close server1 cleanly before restarting on the same SQLite state directory.
      await server1.close();

      // Restart on a Unix domain socket to verify BOTH persistence across restart AND Unix socket mode!
      const sockPath = join(dir, "workspace.sock");
      const server2 = await startLocalWorkspaceServer({
        workspaceDir: wsCopy,
        stateDir,
        socketPath: sockPath,
        env: { ANTHROPIC_API_KEY: realAnthropicKey },
      });

      try {
        assert.equal(server2.socketPath, sockPath);
        assert.equal(existsSync(sockPath), true);

        // Query /api/status over Unix domain socket.
        const statusBody = await unixSocketJson(sockPath, "GET", "/api/status");
        const status = JSON.parse(statusBody.body) as {
          workspace: string;
          counts: { total: number; queued: number };
        };
        assert.equal(statusBody.status, 200);
        assert.equal(status.workspace, "pr-review-workspace");
        assert.equal(status.counts.total, 5);
        assert.equal(status.counts.queued, 3);

        // Re-posting the first 5 PRs after restart must be 100% idempotent (0 new admissions).
        const replayRes = await unixSocketJson(sockPath, "POST", "/api/poll", {
          items: incoming.slice(0, 5),
          process: false,
        });
        assert.equal(replayRes.status, 200);
        const replayJson = JSON.parse(replayRes.body) as {
          admitted: unknown[];
          duplicateCount: number;
        };
        assert.equal(replayJson.admitted.length, 0);
        assert.equal(replayJson.duplicateCount, 5);

        // Verify the approved verdict survived restart.
        const itemRes = await unixSocketJson(
          sockPath,
          "GET",
          `/api/items/${encodeURIComponent(reviewedId)}`,
        );
        const itemJson = JSON.parse(itemRes.body) as { item: { state: string } };
        assert.equal(itemJson.item.state, "approved");
      } finally {
        await server2.close();
        assert.equal(existsSync(sockPath), false, "Unix socket file removed on close");
      }
    } finally {
      await server1.close();
      await new Promise<void>((resolveClose) => fakeUpstream.close(() => resolveClose()));
    }
  });
});

function unixSocketJson(
  socketPath: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: payload
          ? {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(payload),
            }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolveReq({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", rejectReq);
    if (payload) req.write(payload);
    req.end();
  });
}

test("single-command CLI launches workspace + model proxy and exits cleanly on SIGTERM", async () => {
  await withTempDir("awk-cli-", async (dir) => {
    const cliPath = join(REPO_ROOT, "adapters", "local", "src", "cli.ts");
    const stateDir = join(dir, "state");
    const child = spawn(
      process.execPath,
      [
        cliPath,
        "--workspace",
        EXAMPLE_WORKSPACE_DIR,
        "--state-dir",
        stateDir,
        "--host",
        "127.0.0.1",
        "--port",
        "0",
      ],
      {
        env: (() => {
          const cleanEnv: NodeJS.ProcessEnv = {
            ...process.env,
            ANTHROPIC_API_KEY: "sk-ant-cli-never-printed-123456",
          };
          delete cleanEnv.ALLOWED_PROVIDERS;
          return cleanEnv;
        })(),
      },
    );

    let stdout = "";
    let stderr = "";
    const boundUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectUrl(new Error(`CLI did not print listening URL in time.\nstdout: ${stdout}\nstderr: ${stderr}`));
      }, 8000);

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        const match = stdout.match(/listening=(http:\/\/127\.0\.0\.1:\d+)/);
        if (match?.[1]) {
          clearTimeout(timer);
          resolveUrl(match[1]);
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        rejectUrl(new Error(`CLI exited prematurely with code ${code}.\nstderr: ${stderr}`));
      });
    });

    try {
      assert.ok(!stdout.includes("sk-ant-cli-never-printed"), "CLI banner must never print secrets");
      const statusRes = await fetch(`${boundUrl}/api/status`);
      assert.equal(statusRes.status, 200);
      const status = (await statusRes.json()) as {
        workspace: string;
        healthy: boolean;
        allowedProviders: string[];
      };
      assert.equal(status.workspace, "pr-review-workspace");
      assert.equal(status.healthy, true);
      assert.deepEqual(status.allowedProviders, ["anthropic", "openai", "ollama"]);

      const metricsRes = await fetch(`${boundUrl}/metrics`);
      assert.equal(metricsRes.status, 200);
      assert.match(await metricsRes.text(), /agent_workspace_up 1/);
    } finally {
      const exitCode = await new Promise<number | null>((resolveExit) => {
        child.once("exit", (code) => resolveExit(code));
        child.kill("SIGTERM");
      });
      assert.equal(exitCode, 0, `expected clean SIGTERM exit 0, got ${exitCode} (stderr: ${stderr})`);
    }
  });
});

test("B4: FsGitVaultStore blocks nested/mixed-case .git paths, skips repo git hooks, and strips API keys from git env", async () => {
  await withTempDir("awk-vault-b4-", async (dir) => {
    const vaultDir = join(dir, "vault");
    execFileSync("git", ["init", "-q", vaultDir]);

    // Plant a nested .git directory and verify listFiles skips it and read/write reject it.
    mkdirSync(join(vaultDir, "subdir", ".git"), { recursive: true });
    writeFileSync(join(vaultDir, "subdir", ".git", "config"), "[core]\n", "utf8");

    // Plant a pre-commit hook that would write a marker file if git ever ran hooks.
    const hookMarker = join(dir, "hook-ran.marker");
    const hookPath = join(vaultDir, ".git", "hooks", "pre-commit");
    mkdirSync(dirname(hookPath), { recursive: true });
    writeFileSync(hookPath, `#!/bin/sh\ntouch '${hookMarker}'\nexit 1\n`, "utf8");
    chmodSync(hookPath, 0o755);

    // Wrap git in a shim that records argv and checks env isolation, then execs real git.
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const shimBinDir = join(dir, "shim-bin");
    const gitEnvLog = join(dir, "git-env.log");
    mkdirSync(shimBinDir, { recursive: true });
    const shimGit = join(shimBinDir, "git");
    writeFileSync(
      shimGit,
      [
        "#!/bin/sh",
        `printf 'ARGS:%s\\n' "$*" >> '${gitEnvLog}'`,
        `printf 'ANTHROPIC=%s\\n' "\${ANTHROPIC_API_KEY:-UNSET}" >> '${gitEnvLog}'`,
        `printf 'PROMPT=%s\\n' "\${GIT_TERMINAL_PROMPT:-UNSET}" >> '${gitEnvLog}'`,
        `printf 'NOSYSTEM=%s\\n' "\${GIT_CONFIG_NOSYSTEM:-UNSET}" >> '${gitEnvLog}'`,
        `exec '${realGit}' "$@"`,
      ].join("\n"),
      "utf8",
    );
    chmodSync(shimGit, 0o755);

    const prevPath = process.env.PATH;
    const prevKey = process.env.ANTHROPIC_API_KEY;
    process.env.PATH = `${shimBinDir}:${prevPath ?? ""}`;
    process.env.ANTHROPIC_API_KEY = "sk-ant-must-never-reach-git-123456";

    try {
      const vault = new FsGitVaultStore(vaultDir, { autoCommit: true });

      for (const badPath of [
        ".git/HEAD",
        ".GIT/HEAD",
        "subdir/.git/config",
        "subdir/.Git/hooks/pre-commit",
      ]) {
        await assert.rejects(vault.readFile(badPath), VaultSecurityError);
        await assert.rejects(vault.writeFile(badPath, "x"), VaultSecurityError);
      }

      await vault.writeFile("drafts/safe.md", "# Safe\n", "vault: commit safe draft");
      assert.equal(existsSync(hookMarker), false, "git pre-commit hook must never execute");

      const files = await vault.listFiles();
      assert.deepEqual(files, ["drafts/safe.md"]);

      const envLog = readFileSync(gitEnvLog, "utf8");
      assert.match(envLog, /core\.hooksPath=\/dev\/null/);
      assert.ok(!envLog.includes("sk-ant-must-never-reach-git"), "API key must never leak into git env");
      assert.match(envLog, /ANTHROPIC=UNSET/);
      assert.match(envLog, /PROMPT=0/);
      assert.match(envLog, /NOSYSTEM=1/);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
    }
  });
});

test("B5, B6, L1: local server enforces maxBodyBytes (413), ALLOWED_PROVIDERS override, 0700/0600 modes, busyTimeoutMs guard, and refuses unlinking non-socket files", async () => {
  await withTempDir("awk-local-hardening-", async (dir) => {
    const wsCopy = join(dir, "workspace");
    cpSync(EXAMPLE_WORKSPACE_DIR, wsCopy, { recursive: true });

    // B6: ALLOWED_PROVIDERS env override restricts providerPolicy.allowedProviders.
    const cfgSingle = loadWorkspaceConfig(wsCopy, {
      env: { ALLOWED_PROVIDERS: "anthropic" },
    });
    assert.deepEqual(cfgSingle.providerPolicy.allowedProviders, ["anthropic"]);

    const cfgMulti = loadWorkspaceConfig(wsCopy, {
      env: { ALLOWED_PROVIDERS: " anthropic , ollama , anthropic " },
    });
    assert.deepEqual(cfgMulti.providerPolicy.allowedProviders, ["anthropic", "ollama"]);

    const cfgEmpty = loadWorkspaceConfig(wsCopy, {
      env: { ALLOWED_PROVIDERS: "  " },
    });
    assert.deepEqual(cfgEmpty.providerPolicy.allowedProviders, []);

    // L1: SQLite store creates parent dir 0700, DB file 0600, and guards non-finite busyTimeoutMs.
    const sqliteStateDir = join(dir, "sqlite-perm-state");
    const dbPath = join(sqliteStateDir, "workspace.sqlite");
    const guardedStore = new SqliteDurableStore(dbPath, {
      busyTimeoutMs: Number.NaN,
    });
    try {
      assert.equal(statSync(sqliteStateDir).mode & 0o777, 0o700);
      assert.equal(statSync(dbPath).mode & 0o777, 0o600);
    } finally {
      guardedStore.close();
    }
    const infStore = new SqliteDurableStore(":memory:", {
      busyTimeoutMs: Number.POSITIVE_INFINITY,
    });
    infStore.close();

    // L1: Refuses to unlink regular file or symlink at socketPath.
    const regularFile = join(dir, "do-not-delete.txt");
    writeFileSync(regularFile, "precious", "utf8");
    await assert.rejects(
      startLocalWorkspaceServer({
        workspaceDir: wsCopy,
        stateDir: join(dir, "refuse-state-1"),
        socketPath: regularFile,
        env: { ALLOWED_PROVIDERS: "anthropic" },
      }),
      /refusing to unlink non-socket path/,
    );
    assert.equal(readFileSync(regularFile, "utf8"), "precious");

    const symlinkPath = join(dir, "sock-symlink");
    symlinkSync(regularFile, symlinkPath);
    await assert.rejects(
      startLocalWorkspaceServer({
        workspaceDir: wsCopy,
        stateDir: join(dir, "refuse-state-2"),
        socketPath: symlinkPath,
        env: { ALLOWED_PROVIDERS: "anthropic" },
      }),
      /refusing to unlink non-socket path/,
    );
    assert.equal(lstatSync(symlinkPath).isSymbolicLink(), true);

    // L1: Socket parent dir created with 0700 and socket with 0600.
    const sockParent = join(dir, "priv-sock-dir");
    const sockPath = join(sockParent, "workspace.sock");
    const sockStateDir = join(dir, "sock-state");
    const sockServer = await startLocalWorkspaceServer({
      workspaceDir: wsCopy,
      stateDir: sockStateDir,
      socketPath: sockPath,
      env: { ALLOWED_PROVIDERS: "anthropic" },
    });
    try {
      assert.equal(statSync(sockParent).mode & 0o777, 0o700);
      assert.equal(statSync(sockStateDir).mode & 0o777, 0o700);
      assert.equal(statSync(sockPath).mode & 0o777, 0o600);
      assert.deepEqual(sockServer.config.providerPolicy.allowedProviders, ["anthropic"]);
    } finally {
      await sockServer.close();
    }

    // B5: Local HTTP server enforces maxBodyBytes (both Content-Length and chunked transfer).
    const tcpServer = await startLocalWorkspaceServer({
      workspaceDir: wsCopy,
      stateDir: join(dir, "tcp-state"),
      host: "127.0.0.1",
      port: 0,
      maxBodyBytes: 512,
      env: { ALLOWED_PROVIDERS: "anthropic" },
    });
    try {
      const statusRes = await fetch(`${tcpServer.url}/api/status`);
      const status = (await statusRes.json()) as { allowedProviders: string[] };
      assert.deepEqual(status.allowedProviders, ["anthropic"]);

      // With Content-Length exceeding maxBodyBytes
      const clRes = await fetch(`${tcpServer.url}/api/pause`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ paused: true, reason: "x".repeat(1024) }),
      });
      assert.equal(clRes.status, 413);
      const clJson = (await clRes.json()) as { error: { code: string } };
      assert.equal(clJson.error.code, "payload-too-large");

      // Chunked transfer (no Content-Length) exceeding maxBodyBytes
      const parsedUrl = new URL(`${tcpServer.url}/api/pause`);
      const chunkedStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const req = httpRequest(
          {
            hostname: parsedUrl.hostname,
            port: parsedUrl.port,
            path: parsedUrl.pathname,
            method: "POST",
            headers: {
              "content-type": "application/json",
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolveStatus(res.statusCode ?? 0));
          },
        );
        req.on("error", rejectStatus);
        req.write('{"paused":true,"reason":"');
        req.write("z".repeat(700));
        req.end('"}');
      });
      assert.equal(chunkedStatus, 413);
    } finally {
      await tcpServer.close();
    }
  });
});

test("L5: PiDurableBridgeStore uses Object.hasOwn so prototype keys never collide or throw", async () => {
  const docs = new Map<string, unknown>();
  const mockBridge: PiDurableHarnessBridge = {
    async resume() {},
    async commit<R>(fn: (tx: PiDurableDocStoreTx) => Promise<R> | R): Promise<R> {
      return fn({
        getDoc: <T>(name: string) => docs.get(name) as T | undefined,
        setDoc: <T>(name: string, val: T) => {
          docs.set(name, val);
        },
      });
    },
    async close() {},
  };

  const adapter = new PiDurableRuntimeAdapter({ harnessBridge: mockBridge });
  await adapter.start();
  try {
    for (const protoKey of ["constructor", "toString", "hasOwnProperty", "valueOf"]) {
      assert.equal(await adapter.store.get(protoKey), undefined);
      assert.equal(await adapter.store.delete(protoKey), false);
      assert.equal(await adapter.store.claimIdempotencyKey(protoKey), true);
      assert.equal(await adapter.store.claimIdempotencyKey(protoKey), false);
      await adapter.store.clearWakeup(protoKey);

      await adapter.store.put(protoKey, { safe: protoKey });
      assert.deepEqual(await adapter.store.get(protoKey), { safe: protoKey });
      assert.equal(await adapter.store.delete(protoKey), true);
      assert.equal(await adapter.store.get(protoKey), undefined);
    }
  } finally {
    await adapter.close();
  }
});

