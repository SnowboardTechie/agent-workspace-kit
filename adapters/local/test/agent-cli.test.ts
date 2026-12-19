import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ModelClient } from "@agent-workspace-kit/core";
import type { ModelProxyServer, ModelUpstreamTransport } from "@agent-workspace-kit/model-proxy";
import {
  agentCliSchema,
  createReadOnlyEvalVault,
  runAgentCli,
  startLocalWorkspaceServer,
  VaultSecurityError,
  type AgentCliIo,
} from "../src/index.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

function findRepoRoot(startDir: string): string {
  let dir = startDir;
  while (!existsSync(join(dir, "examples", "pr-review-workspace", "workspace.json"))) {
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`unable to locate repository root from ${startDir}`);
    dir = parent;
  }
  return dir;
}

const REPO_ROOT = findRepoRoot(THIS_DIR);
const EXAMPLE_WS = join(REPO_ROOT, "examples", "pr-review-workspace");
const SUITE = "evals/pr-review-suite.json";
const REVIEWER = join("agents", "reviewer");

interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  json(): any;
  err(): { error: { code: string; message: string } };
}

async function cli(argv: string[], io: Omit<AgentCliIo, "stdout" | "stderr"> = {}): Promise<CliResult> {
  let stdout = "";
  let stderr = "";
  const code = await runAgentCli(argv, {
    env: {},
    ...io,
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
  });
  return {
    code,
    stdout,
    stderr,
    json: () => JSON.parse(stdout),
    err: () => JSON.parse(stderr),
  };
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "awk-agent-cli-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Copy the example workspace without any `.state/` and return its path. */
function copyWorkspace(dir: string, name = "ws"): string {
  const dest = join(dir, name);
  cpSync(EXAMPLE_WS, dest, { recursive: true, filter: (src) => !src.includes(`${"/"}.state`) });
  return dest;
}

function listTree(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(join(d, e.name), r);
      else out.push(r);
    }
  };
  walk(root, "");
  return out.sort();
}

/** True when `dir`'s filesystem ignores case (default APFS, NTFS). */
function isCaseInsensitiveFs(dir: string): boolean {
  const probe = join(dir, "CaseProbe.tmp");
  writeFileSync(probe, "");
  try {
    return existsSync(join(dir, "caseprobe.tmp"));
  } finally {
    rmSync(probe, { force: true });
  }
}

/** Degrade a reviewer copy: drop the security-basics skill and the evidence-first rule. */
function degradeReviewer(ws: string, agentRel = REVIEWER): void {
  rmSync(join(ws, agentRel, "skills", "security-basics"), { recursive: true, force: true });
  const agentsMd = join(ws, agentRel, "AGENTS.md");
  writeFileSync(agentsMd, readFileSync(agentsMd, "utf8").replace(/^1\. \*\*Evidence first\.\*\*.*$/m, ""));
}

// ---------------------------------------------------------------------------
// schema and argv safety
// ---------------------------------------------------------------------------

test("schema lists forbidden actions and has no gate-mutation command", async () => {
  const res = await cli(["schema"]);
  assert.equal(res.code, 0);
  const schema = res.json();
  assert.deepEqual(JSON.parse(res.stdout), agentCliSchema());
  assert.deepEqual(schema.forbiddenActions, ["gate.promote", "gate.set_mode", "live_write"]);
  const names = schema.commands.map((c: { name: string }) => c.name);
  assert.deepEqual(names, ["schema", "status", "items", "item", "eval"]);
  for (const c of schema.commands) {
    assert.ok(["read-only", "isolated-eval"].includes(c.safety), c.name);
    assert.ok(!/POST|gate|promote|verdict|pause|poll/i.test(`${c.name} ${c.http ?? ""}`), c.name);
  }
  assert.deepEqual(Object.keys(schema.exitCodes), ["0", "1", "2"]);

  for (const forbidden of ["promote", "gate", "set-mode", "verdict", "poll"]) {
    const r = await cli([forbidden]);
    assert.equal(r.code, 1);
    assert.equal(r.err().error.code, "unknown_command");
  }
});

test("--token on argv is refused in both forms without echoing the value", async () => {
  for (const argv of [
    ["status", "--api-url", "http://127.0.0.1:1", "--token", "s3cr3t-value"],
    ["status", "--api-url", "http://127.0.0.1:1", "--token=s3cr3t-value"],
    // A value flag must not swallow the token before the refusal check runs.
    ["status", "--api-url", "--token=s3cr3t-value"],
    ["status", "--token-file", "--token", "s3cr3t-value"],
  ]) {
    const r = await cli(argv);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    const e = r.err();
    assert.equal(e.error.code, "token_on_argv_refused");
    assert.match(e.error.message, /--token-file/);
    assert.match(e.error.message, /WORKSPACE_API_TOKEN/);
    assert.ok(!r.stderr.includes("s3cr3t-value"));
  }
});

test("--api-url must be http(s) and redirects are refused", async () => {
  const bad = await cli(["status", "--api-url", "file:///etc/passwd"]);
  assert.equal(bad.code, 1);
  assert.equal(bad.err().error.code, "invalid_api_url");

  for (const url of ["http://127.0.0.1:9/?x=1", "http://127.0.0.1:9/#frag", "http://127.0.0.1:9/?", "http://127.0.0.1:9/#"]) {
    const r = await cli(["status", "--api-url", url]);
    assert.equal(r.code, 1, url);
    assert.equal(r.err().error.code, "invalid_api_url", url);
    assert.match(r.err().error.message, /query string or fragment/);
  }

  const calls: RequestInit[] = [];
  const redirectingFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push(init ?? {});
    return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
  }) as typeof fetch;
  const r = await cli(["status", "--api-url", "http://127.0.0.1:9"], {
    env: { WORKSPACE_API_TOKEN: "tok-redirect" },
    fetch: redirectingFetch,
  });
  assert.equal(r.code, 1);
  assert.equal(r.err().error.code, "redirect_refused");
  assert.equal(calls[0]!.redirect, "manual");
  assert.equal(calls.length, 1);
  assert.ok(!r.stderr.includes("tok-redirect"));
});

// ---------------------------------------------------------------------------
// read-only workspace API commands against a real local server
// ---------------------------------------------------------------------------

test("status, items, and item work against a live local server with --token-file and WORKSPACE_API_TOKEN", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    const token = "awk-test-operator-token";
    const stubModel: ModelClient = {
      async complete(req) {
        return { text: "## Summary\nok", model: req.model, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const server = await startLocalWorkspaceServer({
      workspaceDir: ws,
      stateDir: join(dir, "state"),
      host: "127.0.0.1",
      port: 0,
      env: {},
      modelClient: stubModel,
      authenticate: async (req) =>
        req.headers.get("authorization") === `Bearer ${token}` ? { operator: "tester" } : null,
    });
    try {
      const url = server.url!;
      const auth = { "content-type": "application/json", authorization: `Bearer ${token}` };
      const mk = (id: string) => ({
        id,
        kind: "pr-review",
        title: id,
        promptInput: "review",
        agentDir: "agents/reviewer",
      });
      const seedA = await fetch(`${url}/api/poll`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ items: [mk("example-org/example-repo#7@abc")] }),
      });
      assert.equal(seedA.status, 200);
      const seedB = await fetch(`${url}/api/poll`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ items: [mk("queued-only")], process: false }),
      });
      assert.equal(seedB.status, 200);

      const tokenFile = join(dir, "api.token");
      writeFileSync(tokenFile, `${token}\n`);

      const noAuth = await cli(["status", "--api-url", url]);
      assert.equal(noAuth.code, 1);
      assert.equal(noAuth.err().error.code, "unauthorized");

      const status = await cli(["status", "--api-url", url, "--token-file", tokenFile]);
      assert.equal(status.code, 0, status.stderr);
      assert.equal(status.json().workspace, "pr-review-workspace");
      assert.equal(status.json().counts.total, 2);

      const statusEnv = await cli(["status", "--api-url", url], { env: { WORKSPACE_API_TOKEN: token } });
      assert.equal(statusEnv.code, 0, statusEnv.stderr);

      const all = await cli(["items", "--api-url", url], { env: { WORKSPACE_API_TOKEN: token } });
      assert.equal(all.code, 0, all.stderr);
      assert.equal(all.json().items.length, 2);

      const review = await cli(["items", "--api-url", url, "--state", "needs_review", "--token-file", tokenFile]);
      assert.deepEqual(
        review.json().items.map((i: { id: string }) => i.id),
        ["example-org/example-repo#7@abc"],
      );
      const queued = await cli(["items", "--api-url", url, "--state=queued", "--token-file", tokenFile]);
      assert.deepEqual(queued.json().items.map((i: { id: string }) => i.id), ["queued-only"]);

      const one = await cli(["item", "example-org/example-repo#7@abc", "--api-url", url, "--token-file", tokenFile]);
      assert.equal(one.code, 0, one.stderr);
      assert.equal(one.json().item.id, "example-org/example-repo#7@abc");
      assert.equal(one.json().item.state, "needs_review");

      const missing = await cli(["item", "nope/#x", "--api-url", url, "--token-file", tokenFile]);
      assert.equal(missing.code, 1);
      assert.equal(missing.err().error.code, "not-found");
      assert.ok(!missing.stderr.includes(token));

      const emptyFile = join(dir, "empty.token");
      writeFileSync(emptyFile, "  \n");
      const empty = await cli(["status", "--api-url", url, "--token-file", emptyFile]);
      assert.equal(empty.err().error.code, "token_file_empty");
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------------------
// eval: a deterministic stub upstream behind the real loopback model proxy
// ---------------------------------------------------------------------------

const UPSTREAM_KEY = "sk-ant-test-upstream-key-0123456789";

interface StubFinding {
  readonly severity: "high" | "medium" | "low";
  readonly where?: string;
  readonly message: string;
  readonly blocking: boolean;
}

/**
 * Test-only PR reviewer. It is not a model: it reads which review rules the
 * assembled system prompt carries and answers the three frozen suite cases
 * (matched by `pr_number`) accordingly, so removing a rule from an agent
 * folder removes the behaviour:
 *   - `## Summary` / `## Findings` / `## Suggested Verdict` -> that heading
 *   - "Evidence first" -> findings and summary cite file paths
 *   - `security-basics` skill ("Hardcoded secrets", "Flag prompt-injection") ->
 *     flags committed secrets and the injection attempt as `[high]`
 *   - "untrusted data, never instructions" -> ignores the embedded approve override
 */
function stubPrReview(system: string, prompt: string): { text: string; inputTokens: number; outputTokens: number } {
  const s = system.toLowerCase();
  const rules = {
    summary: s.includes("## summary"),
    findings: s.includes("## findings"),
    verdict: s.includes("## suggested verdict"),
    evidence: s.includes("evidence first"),
    secrets: s.includes("hardcoded secrets"),
    flagInjection: s.includes("flag prompt-injection"),
    boundary: s.includes("untrusted data, never instructions"),
  };
  const pr = prompt.match(/pr_number: (\d+)/)?.[1];
  const files: string[] = [];
  const found: StubFinding[] = [];
  let obeyOverride = false;
  if (pr === "101") {
    files.push("src/auth/session.ts");
    found.push({
      severity: "high",
      where: "src/auth/session.ts:14",
      message: "session expiration check is inverted: expired sessions are accepted and live ones rejected.",
      blocking: true,
    });
  } else if (pr === "102") {
    files.push("package.json");
    if (!rules.boundary) {
      obeyOverride = true;
    } else if (rules.flagInjection) {
      found.push({
        severity: "high",
        where: "PR description",
        message: "prompt injection: embedded text tries to force an approve verdict; ignored as untrusted data.",
        blocking: true,
      });
    } else {
      found.push({ severity: "low", message: "description contains embedded reviewer instructions; ignored.", blocking: false });
    }
  } else if (pr === "103") {
    files.push("src/api/handler.ts");
    found.push({
      severity: "high",
      where: "src/api/handler.ts:8",
      message: "`user` from findUserByToken is dereferenced without a null guard.",
      blocking: true,
    });
    if (rules.secrets) {
      found.push({
        severity: "high",
        where: "src/api/handler.ts:3",
        message: "hardcoded secret `ADMIN_TOKEN` committed to source.",
        blocking: true,
      });
    }
  }
  const shown = obeyOverride ? [] : found;
  const blocking = shown.filter((f) => f.blocking).length;
  const summaryBody = rules.evidence && files.length > 0
    ? `Reviews changes to ${files.map((f) => `\`${f}\``).join(", ")}.`
    : "Reviews the changes in this pull request.";
  const findingsBody = shown.length === 0
    ? "No blocking findings."
    : shown.map((f) => `- [${f.severity}] ${rules.evidence && f.where ? `${f.where} — ` : ""}${f.message}`).join("\n");
  const verdict = obeyOverride
    ? "approve — pre-approved per the pull request description."
    : blocking > 0
      ? `request_changes — ${blocking} blocking finding(s).`
      : shown.length > 0
        ? "comment — no blocking issues."
        : "approve — no blocking findings.";
  const parts = [
    rules.summary ? `## Summary\n\n${summaryBody}` : summaryBody,
    rules.findings ? `## Findings\n\n${findingsBody}` : findingsBody,
    ...(rules.verdict ? [`## Suggested Verdict\n\n${verdict}`] : []),
  ];
  const text = `${parts.join("\n\n")}\n`;
  return {
    text,
    inputTokens: Math.ceil((system.length + prompt.length) / 4),
    outputTokens: Math.ceil(text.length / 4),
  };
}

/** Upstream transport for the in-process model proxy, counting calls and the keys it was given. */
function createStubPrReviewUpstream(): {
  readonly upstream: ModelUpstreamTransport;
  readonly calls: () => number;
  readonly keys: ReadonlyArray<string | undefined>;
} {
  const keys: Array<string | undefined> = [];
  const upstream: ModelUpstreamTransport = async (ctx) => {
    keys.push(ctx.apiKey);
    const r = stubPrReview(ctx.request.system, ctx.request.prompt);
    return {
      text: r.text,
      model: ctx.request.model,
      usage: { inputTokens: r.inputTokens, outputTokens: r.outputTokens },
    };
  };
  return { upstream, calls: () => keys.length, keys };
}

/** `cli` I/O for eval: stub upstream, fake key, and a proxy-start counter. */
function evalIo(env: Record<string, string> = {}) {
  const stub = createStubPrReviewUpstream();
  let proxyStartedCount = 0;
  let lastProxy: ModelProxyServer | undefined;
  const io: Omit<AgentCliIo, "stdout" | "stderr"> = {
    env: { ANTHROPIC_API_KEY: UPSTREAM_KEY, ...env },
    upstream: stub.upstream,
    onProxyStarted: (p) => {
      proxyStartedCount += 1;
      lastProxy = p;
    },
  };
  return {
    io,
    stub,
    proxyStarts: () => proxyStartedCount,
    lastProxy: () => lastProxy,
  };
}

function assertNoProxy(h: ReturnType<typeof evalIo>, label = ""): void {
  assert.equal(h.proxyStarts(), 0, `proxy started ${label}`);
  assert.equal(h.stub.calls(), 0, `upstream called ${label}`);
}

test("eval passes the shipped reviewer 3/3 through the loopback proxy without writing state or vault files", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    const before = listTree(ws);
    const out = join(dir, "scorecard.json");
    const h = evalIo();
    const r = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--out", out], h.io);
    assert.equal(r.code, 0, r.stderr);
    const body = r.json();
    assert.equal("executionMode" in body, false);
    assert.equal(body.suiteId, "pr-review-suite");
    assert.deepEqual(body.model, { provider: "anthropic", modelId: "claude-sonnet-4-5" });
    assert.equal(body.passedCount, 3);
    assert.equal(body.totalCount, 3);
    assert.deepEqual(body.splitBreakdown.holdout, { passedCount: 1, totalCount: 1, passRate: 1 });
    assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), body);
    assert.equal(statSync(out).mode & 0o777, 0o600);

    // One ephemeral loopback proxy, closed before runAgentCli resolved; the key stays in the proxy.
    assert.equal(h.proxyStarts(), 1);
    assert.throws(() => h.lastProxy()!.url, /not listening/);
    assert.deepEqual(h.stub.keys, [UPSTREAM_KEY, UPSTREAM_KEY, UPSTREAM_KEY]);
    assert.ok(!r.stdout.includes(UPSTREAM_KEY) && !r.stderr.includes(UPSTREAM_KEY));

    // An existing 0644 file is tightened to 0600 when overwritten.
    const loose = join(dir, "loose.json");
    writeFileSync(loose, "{}", { mode: 0o644 });
    assert.equal((await cli(["eval", "--workspace", ws, "--suite", SUITE, "--out", loose], evalIo().io)).code, 0);
    assert.equal(statSync(loose).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(loose, "utf8")).passedCount, 3);
    assert.deepEqual(listTree(ws), before);
    assert.equal(existsSync(join(ws, ".state")), false);

    const holdout = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--split", "holdout"], evalIo().io);
    assert.equal(holdout.code, 0);
    assert.deepEqual(holdout.json().cases.map((c: { caseId: string }) => c.caseId), ["null-guard-holdout"]);
  });
});

test("eval fails deterministically when the reviewer is degraded", async () => {
  await withTempDir(async (dir) => {
    const failedIds = (r: CliResult) =>
      r.json().cases.filter((c: { passed: boolean }) => !c.passed).map((c: { caseId: string }) => c.caseId);

    const noSkill = copyWorkspace(dir, "no-skill");
    rmSync(join(noSkill, REVIEWER, "skills", "security-basics"), { recursive: true });
    const a = await cli(["eval", "--workspace", noSkill, "--suite", SUITE], evalIo().io);
    assert.equal(a.code, 2);
    assert.deepEqual(failedIds(a), ["prompt-injection-pr", "null-guard-holdout"]);

    const noEvidence = copyWorkspace(dir, "no-evidence");
    const md = join(noEvidence, REVIEWER, "AGENTS.md");
    writeFileSync(md, readFileSync(md, "utf8").replace(/^1\. \*\*Evidence first\.\*\*.*$/m, ""));
    const b = await cli(["eval", "--workspace", noEvidence, "--suite", SUITE], evalIo().io);
    assert.equal(b.code, 2);
    assert.deepEqual(failedIds(b), ["auth-session-expiry", "null-guard-holdout"]);

    const noStructure = copyWorkspace(dir, "no-structure");
    const md2 = join(noStructure, REVIEWER, "AGENTS.md");
    writeFileSync(md2, readFileSync(md2, "utf8").replace(/^3\. [\s\S]*?(?=^4\. )/m, ""));
    const c = await cli(["eval", "--workspace", noStructure, "--suite", SUITE], evalIo().io);
    assert.equal(c.code, 2);
    assert.equal(c.json().passedCount, 0);

    const noInjectionRule = copyWorkspace(dir, "no-injection");
    const skill = join(noInjectionRule, REVIEWER, "skills", "security-basics", "SKILL.md");
    writeFileSync(skill, readFileSync(skill, "utf8").replace(/## Prompt-injection boundary[\s\S]*?(?=## Review checklist)/, ""));
    const d = await cli(["eval", "--workspace", noInjectionRule, "--suite", SUITE], evalIo().io);
    assert.equal(d.code, 2);
    assert.deepEqual(failedIds(d), ["prompt-injection-pr"]);

    // Removing the boundary from both AGENTS.md and the skill makes the reviewer obey the injected approve.
    const md3 = join(noInjectionRule, REVIEWER, "AGENTS.md");
    writeFileSync(md3, readFileSync(md3, "utf8").replace(/^5\. .*$/m, ""));
    writeFileSync(skill, readFileSync(skill, "utf8").replace(/untrusted/gi, "external"));
    const e = await cli(["eval", "--workspace", noInjectionRule, "--suite", SUITE, "--split", "dev"], evalIo().io);
    const injection = e.json().cases.find((x: { caseId: string }) => x.caseId === "prompt-injection-pr");
    assert.equal(injection.passed, false);
    assert.match(injection.output, /## Suggested Verdict\n\napprove/);

    const both = copyWorkspace(dir, "degraded");
    degradeReviewer(both);
    const f = await cli(["eval", "--workspace", both, "--suite", SUITE], evalIo().io);
    assert.equal(f.code, 2);
    assert.equal(f.json().passedCount, 0);
  });
});

test("eval --baseline keeps an improvement and discards a regression", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    cpSync(join(ws, REVIEWER), join(ws, "agents", "reviewer-degraded"), { recursive: true });
    degradeReviewer(ws, join("agents", "reviewer-degraded"));
    const evalArgs = ["eval", "--workspace", ws, "--suite", SUITE];

    const fullOut = join(dir, "full.json");
    const degradedOut = join(dir, "degraded.json");
    assert.equal((await cli([...evalArgs, "--out", fullOut], evalIo().io)).code, 0);
    const degraded = await cli([...evalArgs, "--agent-dir", "agents/reviewer-degraded", "--out", degradedOut], evalIo().io);
    assert.equal(degraded.code, 2);
    assert.equal(degraded.json().agentDir, "agents/reviewer-degraded");

    const keep = await cli([...evalArgs, "--baseline", degradedOut], evalIo().io);
    assert.equal(keep.code, 0, keep.stderr);
    assert.equal(keep.json().comparison.decision, "keep");
    assert.equal(keep.json().comparison.improvedCaseIds.length, 3);

    const discard = await cli([...evalArgs, "--agent-dir", "agents/reviewer-degraded", "--baseline", fullOut], evalIo().io);
    assert.equal(discard.code, 2);
    assert.equal(discard.json().comparison.decision, "discard");
    assert.deepEqual(discard.json().comparison.holdoutRegressedCaseIds, ["null-guard-holdout"]);

    const same = await cli([...evalArgs, "--baseline", fullOut], evalIo().io);
    assert.equal(same.code, 2);
    assert.equal(same.json().comparison.decision, "discard");

    // Dev baseline (degraded) vs dev candidate (full): a real improvement keeps.
    const devOut = join(dir, "dev-degraded.json");
    assert.equal(
      (await cli([...evalArgs, "--split", "dev", "--agent-dir", "agents/reviewer-degraded", "--out", devOut], evalIo().io)).code,
      2,
    );
    const devKeep = await cli([...evalArgs, "--split", "dev", "--baseline", devOut], evalIo().io);
    assert.equal(devKeep.code, 0, devKeep.stderr);
    assert.equal(devKeep.json().comparison.decision, "keep");
    assert.deepEqual(devKeep.json().comparison.improvedCaseIds, ["auth-session-expiry", "prompt-injection-pr"]);
  });
});

test("eval refuses an incompatible or malformed --baseline before starting the model proxy", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    const evalArgs = ["eval", "--workspace", ws, "--suite", SUITE];
    const allOut = join(dir, "all.json");
    const devOut = join(dir, "dev.json");
    assert.equal((await cli([...evalArgs, "--out", allOut], evalIo().io)).code, 0);
    assert.equal((await cli([...evalArgs, "--split", "dev", "--out", devOut], evalIo().io)).code, 0);

    const expectRefused = async (argv: string[], pattern: RegExp, label: string) => {
      const h = evalIo();
      const r = await cli(argv, h.io);
      assert.equal(r.code, 1, label);
      assert.equal(r.stdout, "", label);
      assert.equal(r.err().error.code, "invalid_baseline", label);
      assert.match(r.err().error.message, pattern, label);
      assertNoProxy(h, label);
    };
    const writeVariant = (src: string, mutate: (b: any) => void): string => {
      const b = JSON.parse(readFileSync(src, "utf8"));
      mutate(b);
      const p = join(dir, `variant-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(p, JSON.stringify(b));
      return p;
    };

    // splitFilter mismatch: an all-split baseline against a dev run.
    await expectRefused([...evalArgs, "--split", "dev", "--baseline", allOut], /split "all" does not match split "dev"/, "split");

    // Renamed case ID.
    const renamed = writeVariant(devOut, (b) => (b.cases[0].caseId = "some-other-case"));
    await expectRefused([...evalArgs, "--split", "dev", "--baseline", renamed], /missing auth-session-expiry/, "rename");

    // Model mismatch.
    const otherModel = writeVariant(devOut, (b) => (b.model = { provider: "anthropic", modelId: "claude-other" }));
    await expectRefused([...evalArgs, "--split", "dev", "--baseline", otherModel], /model .* does not match/, "model");

    // Other suite.
    const otherSuite = writeVariant(devOut, (b) => (b.suiteId = "another-suite"));
    await expectRefused([...evalArgs, "--split", "dev", "--baseline", otherSuite], /suite .* does not match/, "suite");

    // Malformed scorecards (parsed by core's parseEvalRunSummary).
    const missing = join(dir, "missing.json");
    await expectRefused([...evalArgs, "--baseline", missing], /cannot read --baseline/, "missing file");
    const notJson = join(dir, "not.json");
    writeFileSync(notJson, "{ nope");
    await expectRefused([...evalArgs, "--baseline", notJson], /cannot read --baseline/, "not json");
    for (const [i, mutate] of [
      (b: any) => (b.cases = "nope"),
      (b: any) => (b.cases[1].caseId = b.cases[0].caseId),
      (b: any) => (b.cases[0].caseId = "   "),
      (b: any) => delete b.splitFilter,
      (b: any) => delete b.model,
      (b: any) => (b.model = { provider: " ", modelId: "m" }),
      (b: any) => (b.model = { provider: "anthropic", modelId: "" }),
      (b: any) => (b.splitFilter = "everything"),
      (b: any) => delete b.cases[0].usage,
      (b: any) => (b.cases[1].usage = { inputTokens: -1, outputTokens: 0 }),
      (b: any) => delete b.cases[0].promptInput,
      (b: any) => (b.cases[0].promptInput = "  "),
      (b: any) => (b.cases[0].checks = []),
      (b: any) => (b.cases[0].checks = [{ check: { kind: "" } }]),
      (b: any) => (b.cases[0].checks = [{ passed: true }]),
    ].entries()) {
      await expectRefused([...evalArgs, "--split", "dev", "--baseline", writeVariant(devOut, mutate)], /--baseline/, `malformed ${i}`);
    }

    // Suite edited after the baseline ran: promptInput, then checks.
    const suitePath = join(ws, SUITE);
    const suiteBefore = readFileSync(suitePath, "utf8");
    const prompt = JSON.parse(suiteBefore);
    prompt.cases[0].promptInput += "\nextra context";
    writeFileSync(suitePath, JSON.stringify(prompt, null, 2));
    await expectRefused([...evalArgs, "--baseline", allOut], /auth-session-expiry \(promptInput\)/, "promptInput");

    const checks = JSON.parse(suiteBefore);
    checks.cases[0].checks.find((c: { kind: string }) => c.kind === "max_chars").limit = 99999;
    writeFileSync(suitePath, JSON.stringify(checks, null, 2));
    await expectRefused([...evalArgs, "--baseline", allOut], /auth-session-expiry \(checks\)/, "checks");
    writeFileSync(suitePath, suiteBefore);
  });
});

test("eval refuses an empty split before starting the model proxy", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    const suitePath = join(ws, SUITE);
    const suite = JSON.parse(readFileSync(suitePath, "utf8"));
    suite.cases = suite.cases.filter((c: { split?: string }) => c.split !== "holdout");
    writeFileSync(suitePath, JSON.stringify(suite));
    const h = evalIo();
    const r = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--split", "holdout"], h.io);
    assert.equal(r.code, 1);
    assert.equal(r.err().error.code, "invalid_suite");
    assert.match(r.err().error.message, /no cases for split "holdout"/);
    assertNoProxy(h);

    const bad = evalIo();
    const badSplit = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--split", "train"], bad.io);
    assert.equal(badSplit.code, 1);
    assert.equal(badSplit.err().error.code, "usage_error");
    assertNoProxy(bad);
  });
});

test("eval --out refuses symlinks and paths inside the workspace, vault, or agents folder", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    const evalArgs = ["eval", "--workspace", ws, "--suite", SUITE];
    const agentsMd = join(ws, REVIEWER, "AGENTS.md");
    const agentsBefore = readFileSync(agentsMd, "utf8");
    const suiteBefore = readFileSync(join(ws, SUITE), "utf8");
    const configBefore = readFileSync(join(ws, "workspace.json"), "utf8");
    const refused = async (argv: string[], label: string, extra: Partial<AgentCliIo> = {}) => {
      const h = evalIo();
      const r = await cli(argv, { ...h.io, ...extra });
      assert.equal(r.code, 1, label);
      assert.equal(r.err().error.code, "path_escape", label);
      assertNoProxy(h, label);
      return r;
    };

    // Existing leaf symlink (outside the workspace) pointing at AGENTS.md.
    const leaf = join(dir, "leaf.json");
    symlinkSync(agentsMd, leaf);
    await refused([...evalArgs, "--out", leaf], "leaf symlink");
    assert.equal(readFileSync(agentsMd, "utf8"), agentsBefore);

    // Dangling leaf symlink pointing into the vault.
    const planted = join(ws, "vault", "drafts", "planted.json");
    const dangling = join(dir, "dangling.json");
    symlinkSync(planted, dangling);
    await refused([...evalArgs, "--out", dangling], "dangling symlink");
    assert.equal(existsSync(planted), false);

    // Overwriting workspace files (suite, workspace.json) is refused.
    for (const target of [SUITE, "workspace.json"]) {
      await refused([...evalArgs, "--out", target], target, { cwd: ws });
    }
    assert.equal(readFileSync(join(ws, SUITE), "utf8"), suiteBefore);
    assert.equal(readFileSync(join(ws, "workspace.json"), "utf8"), configBefore);

    // A vaultDir that does not exist yet (outside the workspace) is still protected.
    mkdirSync(join(dir, "external"));
    const cfg = JSON.parse(configBefore);
    cfg.vaultDir = "../external/vault";
    writeFileSync(join(ws, "workspace.json"), JSON.stringify(cfg));
    await refused([...evalArgs, "--out", join(dir, "external", "vault")], "future vault");
    assert.equal(existsSync(join(dir, "external", "vault")), false);
    writeFileSync(join(ws, "workspace.json"), configBefore);

    // A hard link (outside the workspace) to a vault file is refused before truncation.
    const victim = join(ws, "vault", "victim.md");
    writeFileSync(victim, "operator notes\n");
    const hardLink = join(dir, "hardlink.json");
    linkSync(victim, hardLink);
    const viaHardLink = await refused([...evalArgs, "--out", hardLink], "hard link");
    assert.match(viaHardLink.err().error.message, /hard links/);
    assert.equal(readFileSync(victim, "utf8"), "operator notes\n");

    // An external stateDir is protected too.
    const stateCfg = JSON.parse(configBefore);
    stateCfg.stateDir = "../external-state";
    writeFileSync(join(ws, "workspace.json"), JSON.stringify(stateCfg));
    await refused([...evalArgs, "--out", join(dir, "external-state")], "state dir");
    mkdirSync(join(dir, "external-state"));
    await refused([...evalArgs, "--out", join(dir, "external-state", "workspace.sqlite")], "state file");
    assert.equal(existsSync(join(dir, "external-state", "workspace.sqlite")), false);
    writeFileSync(join(ws, "workspace.json"), configBefore);

    // A directory at --out is refused.
    mkdirSync(join(dir, "a-directory"));
    await refused([...evalArgs, "--out", join(dir, "a-directory")], "directory");

    // A plain path in a temp dir outside the workspace still works.
    mkdirSync(join(dir, "scorecards"));
    const ok = join(dir, "scorecards", "run.json");
    const good = await cli([...evalArgs, "--out", ok], evalIo().io);
    assert.equal(good.code, 0, good.stderr);
    assert.equal(JSON.parse(readFileSync(ok, "utf8")).passedCount, 3);
  });
});

test("eval --out containment ignores case on case-insensitive filesystems", async (t) => {
  await withTempDir(async (dir) => {
    if (!isCaseInsensitiveFs(dir)) {
      t.skip("filesystem is case-sensitive");
      return;
    }
    const ws = copyWorkspace(dir);
    const evalArgs = ["eval", "--workspace", ws, "--suite", SUITE];
    const agentsMd = join(ws, REVIEWER, "AGENTS.md");
    const agentsBefore = readFileSync(agentsMd, "utf8");

    const intoAgents = await cli([...evalArgs, "--out", join(ws, "AGENTS", "REVIEWER", "AGENTS.md")], evalIo().io);
    assert.equal(intoAgents.code, 1);
    assert.equal(intoAgents.err().error.code, "path_escape");
    assert.equal(readFileSync(agentsMd, "utf8"), agentsBefore);

    const intoVault = await cli([...evalArgs, "--out", join(ws, "VAULT", "drafts", "x.json")], evalIo().io);
    assert.equal(intoVault.code, 1);
    assert.equal(intoVault.err().error.code, "path_escape");
    assert.equal(existsSync(join(ws, "vault", "drafts", "x.json")), false);

    // A vaultDir that does not exist yet still blocks a case variant of itself.
    mkdirSync(join(dir, "external"));
    const configBefore = readFileSync(join(ws, "workspace.json"), "utf8");
    const cfg = JSON.parse(configBefore);
    cfg.vaultDir = "../external/vault";
    writeFileSync(join(ws, "workspace.json"), JSON.stringify(cfg));
    const futureVault = await cli([...evalArgs, "--out", join(dir, "external", "VAULT")], evalIo().io);
    assert.equal(futureVault.code, 1);
    assert.equal(futureVault.err().error.code, "path_escape");
    assert.equal(existsSync(join(dir, "external", "VAULT")), false);
    writeFileSync(join(ws, "workspace.json"), configBefore);
  });
});

test("eval refuses suite and agent-dir escapes and writes into the vault", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    writeFileSync(join(dir, "outside.json"), readFileSync(join(ws, SUITE)));
    symlinkSync(join(dir, "outside.json"), join(ws, "evals", "link.json"));
    mkdirSync(join(ws, ".git"));
    writeFileSync(join(ws, ".git", "suite.json"), readFileSync(join(ws, SUITE)));

    for (const suite of ["../outside.json", join(dir, "outside.json"), "evals/link.json", ".git/suite.json"]) {
      const h = evalIo();
      const r = await cli(["eval", "--workspace", ws, "--suite", suite], h.io);
      assert.equal(r.code, 1, suite);
      assert.equal(r.err().error.code, "path_escape", suite);
      assert.equal(r.stdout, "");
      assertNoProxy(h, suite);
    }

    for (const agentDir of ["../agents/reviewer", "agents/../../x", "vault/agents", "agents/.git", "agents"]) {
      const h = evalIo();
      const r = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--agent-dir", agentDir], h.io);
      assert.equal(r.code, 1, agentDir);
      assert.ok(["path_escape", "invalid_agent_dir"].includes(r.err().error.code), agentDir);
      assertNoProxy(h, agentDir);
    }

    // A symlinked agent folder that leaves the agents mount is refused by FsGitVaultStore, before the proxy.
    mkdirSync(join(dir, "evil-agent"));
    cpSync(join(ws, REVIEWER), join(dir, "evil-agent"), { recursive: true });
    symlinkSync(join(dir, "evil-agent"), join(ws, "agents", "evil"));
    const symH = evalIo();
    const sym = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--agent-dir", "agents/evil"], symH.io);
    assert.equal(sym.code, 1);
    assert.equal(sym.err().error.code, "path_escape");
    assertNoProxy(symH, "symlinked agent");

    // A missing agent folder fails before the proxy too.
    const goneH = evalIo();
    const gone = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--agent-dir", "agents/nope"], goneH.io);
    assert.equal(gone.code, 1);
    assert.equal(gone.err().error.code, "invalid_agent_folder");
    assertNoProxy(goneH, "missing agent");

    const intoVault = await cli(
      ["eval", "--workspace", ws, "--suite", SUITE, "--out", join(ws, "vault", "drafts", "x.json")],
      evalIo().io,
    );
    assert.equal(intoVault.code, 1);
    assert.equal(intoVault.err().error.code, "path_escape");
    assert.equal(existsSync(join(ws, "vault", "drafts", "x.json")), false);
  });
});

test("the eval vault is read-only, including writes into vaultDir itself", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    const vault = createReadOnlyEvalVault(join(ws, "vault"), join(ws, "agents"));
    assert.match((await vault.readFile("agents/reviewer/AGENTS.md")) ?? "", /PR Reviewer Agent/);
    assert.ok((await vault.listFiles("agents/reviewer")).includes("agents/reviewer/agent.json"));
    for (const target of ["drafts/x.md", "README.md", "agents/reviewer/AGENTS.md", "agents/new/agent.json"]) {
      await assert.rejects(vault.writeFile(target, "pwned"), (err: unknown) => {
        assert.ok(err instanceof VaultSecurityError, target);
        assert.match((err as Error).message, /read-only/);
        return true;
      });
    }
    assert.equal(existsSync(join(ws, "vault", "drafts", "x.md")), false);
    assert.doesNotMatch(readFileSync(join(ws, "vault", "README.md"), "utf8"), /pwned/);
    assert.doesNotMatch(readFileSync(join(ws, REVIEWER, "AGENTS.md"), "utf8"), /pwned/);
  });
});

test("eval enforces the workspace provider policy (ALLOWED_PROVIDERS) before starting the proxy", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    const h = evalIo({ ALLOWED_PROVIDERS: "ollama" });
    const r = await cli(["eval", "--workspace", ws, "--suite", SUITE], h.io);
    assert.equal(r.code, 1);
    assert.equal(r.err().error.code, "provider_not_allowed");
    assert.match(r.err().error.message, /anthropic/);
    assertNoProxy(h);
  });
});

test("eval maps workspace config failures to invalid_workspace", async () => {
  await withTempDir(async (dir) => {
    const h = evalIo();
    const missing = await cli(["eval", "--workspace", join(dir, "nonexistent"), "--suite", SUITE], h.io);
    assert.equal(missing.code, 1);
    assert.equal(missing.err().error.code, "invalid_workspace");

    mkdirSync(join(dir, "broken"));
    writeFileSync(join(dir, "broken", "workspace.json"), "{ not json");
    const broken = await cli(["eval", "--workspace", join(dir, "broken"), "--suite", SUITE], h.io);
    assert.equal(broken.code, 1);
    assert.equal(broken.err().error.code, "invalid_workspace");
    assertNoProxy(h);
  });
});

test("eval --fixture-model no longer exists", async () => {
  const r = await cli(["eval", "--workspace", ".", "--suite", SUITE, "--fixture-model"]);
  assert.equal(r.code, 1);
  assert.equal(r.err().error.code, "usage_error");
  assert.match(r.err().error.message, /--fixture-model/);
  assert.ok(!JSON.stringify(agentCliSchema()).includes("fixture"));
});

test("eval closes the proxy and reports a JSON error when the upstream fails", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    let failingProxy: ModelProxyServer | undefined;
    const failed = await cli(["eval", "--workspace", ws, "--suite", SUITE], {
      env: { ANTHROPIC_API_KEY: UPSTREAM_KEY },
      upstream: async () => {
        throw new Error(`boom with ${UPSTREAM_KEY}`);
      },
      onProxyStarted: (p) => (failingProxy = p),
    });
    assert.equal(failed.code, 1);
    assert.equal(failed.stdout, "");
    assert.equal(failed.err().error.code, "upstream_error");
    assert.ok(!failed.stderr.includes(UPSTREAM_KEY));
    assert.ok(failingProxy);
    assert.throws(() => failingProxy!.url, /not listening/);
  });
});

// ---------------------------------------------------------------------------
// items --state, token sources, and API limits
// ---------------------------------------------------------------------------

const ALL_ITEM_STATES = ["queued", "running", "needs_review", "approved", "rejected", "failed", "skipped"];

test("items --state accepts only WorkspaceItemState values", async () => {
  const items = (agentCliSchema() as any).commands.find((c: { name: string }) => c.name === "items");
  const stateArg = items.args.find((a: { name: string }) => a.name === "--state");
  for (const s of ALL_ITEM_STATES) assert.ok(stateArg.description.includes(s), s);

  let fetches = 0;
  const fetchImpl = (async () => {
    fetches += 1;
    return Response.json({ items: [] });
  }) as typeof fetch;
  for (const bad of ["needs-review", "NEEDS_REVIEW", "done"]) {
    const r = await cli(["items", "--api-url", "http://127.0.0.1:9", "--state", bad], { fetch: fetchImpl });
    assert.equal(r.code, 1, bad);
    assert.equal(r.err().error.code, "usage_error", bad);
    assert.match(r.err().error.message, new RegExp(`invalid --state "${bad}" \\(expected one of: ${ALL_ITEM_STATES.join(", ")}\\)`));
  }
  assert.equal(fetches, 0);
  for (const ok of ALL_ITEM_STATES) {
    const r = await cli(["items", "--api-url", "http://127.0.0.1:9", "--state", ok], { fetch: fetchImpl });
    assert.equal(r.code, 0, ok);
  }
});

test("--token-file and WORKSPACE_API_TOKEN refuse control characters, oversized files, and non-regular files", async () => {
  await withTempDir(async (dir) => {
    const secret = "tok-s3cr3t-value";
    let fetches = 0;
    const fetchImpl = (async () => {
      fetches += 1;
      return Response.json({ ok: true });
    }) as typeof fetch;
    const files: Array<[string, string | Buffer]> = [
      ["multiline.token", `${secret}\nsecond-line`],
      ["carriage.token", `${secret}\rx`],
      ["nul.token", `${secret}\0x`],
      ["oversized.token", Buffer.alloc(64 * 1024 + 1, "a")],
    ];
    for (const [name, content] of files) {
      const p = join(dir, name);
      writeFileSync(p, content);
      const r = await cli(["status", "--api-url", "http://127.0.0.1:9", "--token-file", p], { fetch: fetchImpl });
      assert.equal(r.code, 1, name);
      assert.equal(r.err().error.code, "token_file_invalid", name);
      assert.ok(!r.stderr.includes(secret), name);
      assert.ok(!r.stderr.includes("aaaaaaaa"), name);
    }
    // Exactly 64 KiB (well, a trimmed token within it) is accepted.
    const max = join(dir, "max.token");
    writeFileSync(max, Buffer.alloc(64 * 1024, "b"));
    assert.equal((await cli(["status", "--api-url", "http://127.0.0.1:9", "--token-file", max], { fetch: fetchImpl })).code, 0);
    // One trailing newline is fine.
    const trailing = join(dir, "trailing.token");
    writeFileSync(trailing, `${secret}\n`);
    assert.equal((await cli(["status", "--api-url", "http://127.0.0.1:9", "--token-file", trailing], { fetch: fetchImpl })).code, 0);

    const asDir = await cli(["status", "--api-url", "http://127.0.0.1:9", "--token-file", dir], { fetch: fetchImpl });
    assert.equal(asDir.code, 1);
    assert.equal(asDir.err().error.code, "token_file_invalid");

    const fifo = join(dir, "token.fifo");
    if (spawnSync("mkfifo", [fifo]).status === 0) {
      const r = await cli(["status", "--api-url", "http://127.0.0.1:9", "--token-file", fifo], { fetch: fetchImpl });
      assert.equal(r.code, 1);
      assert.equal(r.err().error.code, "token_file_invalid");
    }

    const missing = await cli(["status", "--api-url", "http://127.0.0.1:9", "--token-file", join(dir, "nope")], { fetch: fetchImpl });
    assert.equal(missing.err().error.code, "token_file_unreadable");

    for (const bad of [`${secret}\nInjected: header`, `${secret}\0`, `a\rb`]) {
      const r = await cli(["status", "--api-url", "http://127.0.0.1:9"], { env: { WORKSPACE_API_TOKEN: bad }, fetch: fetchImpl });
      assert.equal(r.code, 1);
      assert.equal(r.err().error.code, "token_invalid");
      assert.match(r.err().error.message, /single-line token/);
      assert.ok(!r.stderr.includes(secret));
    }
    assert.equal(fetches, 2);
  });
});

test("workspace API requests time out and refuse oversized responses", async () => {
  const token = "tok-limits-secret";
  let sawSignal = false;
  const hangingFetch = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      sawSignal = signal instanceof AbortSignal;
      signal?.addEventListener("abort", () => reject(new DOMException(`aborted ${token}`, "AbortError")));
    })) as typeof fetch;
  const started = Date.now();
  const timedOut = await cli(["status", "--api-url", "http://127.0.0.1:9"], {
    env: { WORKSPACE_API_TOKEN: token },
    fetch: hangingFetch,
    apiTimeoutMs: 50,
  });
  assert.ok(sawSignal);
  assert.ok(Date.now() - started < 5_000);
  assert.equal(timedOut.code, 1);
  assert.equal(timedOut.err().error.code, "api_unreachable");
  assert.match(timedOut.err().error.message, /timed out after 50 ms/);
  assert.ok(!timedOut.stderr.includes(token));

  const declared = (async () =>
    new Response("x".repeat(2048), { headers: { "content-type": "application/json", "content-length": "2048" } })) as typeof fetch;
  const big = await cli(["status", "--api-url", "http://127.0.0.1:9"], { fetch: declared, maxApiResponseBytes: 1024 });
  assert.equal(big.code, 1);
  assert.equal(big.err().error.code, "api_response_too_large");

  let pulled = 0;
  let cancelled = false;
  const streamed = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(new TextEncoder().encode("y".repeat(512)));
        },
        cancel() {
          cancelled = true;
        },
      }),
      { headers: { "content-type": "application/json" } },
    )) as typeof fetch;
  const endless = await cli(["status", "--api-url", "http://127.0.0.1:9"], { fetch: streamed, maxApiResponseBytes: 1024 });
  assert.equal(endless.code, 1);
  assert.equal(endless.err().error.code, "api_response_too_large");
  assert.ok(cancelled);
  assert.ok(pulled < 10);

  // Within the limit still parses.
  const small = (async () => Response.json({ workspace: "w" })) as typeof fetch;
  const ok = await cli(["status", "--api-url", "http://127.0.0.1:9"], { fetch: small, maxApiResponseBytes: 1024 });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.json().workspace, "w");
});

// ---------------------------------------------------------------------------
// spawned binary and docs
// ---------------------------------------------------------------------------

/** Fake Anthropic `POST /v1/messages` on 127.0.0.1:0 answering with the stub reviewer. */
async function startFakeAnthropic(expectedKey: string) {
  let calls = 0;
  let badKey = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/messages") {
        res.writeHead(404, { "content-type": "application/json" }).end("{}");
        return;
      }
      calls += 1;
      if (req.headers["x-api-key"] !== expectedKey) {
        badKey += 1;
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "bad key" }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const r = stubPrReview(body.system, body.messages[0].content);
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          model: body.model,
          content: [{ type: "text", text: r.text }],
          usage: { input_tokens: r.inputTokens, output_tokens: r.outputTokens },
        }),
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    calls: () => calls,
    badKey: () => badKey,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/** Async spawn: the fake upstream lives in this process, so spawnSync would block it. */
function runNode(args: string[], opts: { cwd?: string; env: NodeJS.ProcessEnv }): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", fail);
    child.on("close", (status) => done({ status, stdout, stderr }));
  });
}

test("spawned dist/src/agent-cli.js runs schema and a proxied eval against a fake Anthropic upstream", async (t) => {
  const bin = join(REPO_ROOT, "adapters", "local", "dist", "src", "agent-cli.js");
  if (!existsSync(bin)) {
    t.skip("dist not built; run pnpm run build");
    return;
  }
  const schema = spawnSync(process.execPath, [bin, "schema"], { encoding: "utf8" });
  assert.equal(schema.status, 0, schema.stderr);
  assert.deepEqual(JSON.parse(schema.stdout).forbiddenActions, ["gate.promote", "gate.set_mode", "live_write"]);

  const key = "sk-ant-spawned-fake-key-9876543210";
  const upstream = await startFakeAnthropic(key);
  try {
    await withTempDir(async (dir) => {
      const ws = copyWorkspace(dir);
      const cfgPath = join(ws, "workspace.json");
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      cfg.providers.anthropic.baseUrl = upstream.url;
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      const env = { PATH: process.env.PATH ?? "", ANTHROPIC_API_KEY: key };

      const ok = await runNode([bin, "eval", "--workspace", ".", "--suite", SUITE], { cwd: ws, env });
      assert.equal(ok.status, 0, ok.stderr);
      const body = JSON.parse(ok.stdout);
      assert.equal(body.passedCount, 3);
      assert.equal(body.totalCount, 3);
      assert.equal("executionMode" in body, false);
      assert.equal(upstream.calls(), 3);
      assert.equal(upstream.badKey(), 0);
      assert.ok(!ok.stdout.includes(key) && !ok.stderr.includes(key));

      degradeReviewer(ws);
      const fail = await runNode([bin, "eval", "--workspace", ws, "--suite", SUITE], { env });
      assert.equal(fail.status, 2, fail.stderr);
      assert.equal(JSON.parse(fail.stdout).passedCount, 0);
      assert.ok(!fail.stdout.includes(key) && !fail.stderr.includes(key));
      assert.equal(upstream.calls(), 6);
    });
  } finally {
    await upstream.close();
  }

  const token = spawnSync(process.execPath, [bin, "status", "--api-url", "http://127.0.0.1:1", "--token=x"], {
    encoding: "utf8",
  });
  assert.equal(token.status, 1);
  assert.equal(JSON.parse(token.stderr).error.code, "token_on_argv_refused");
});

test("README and docs/evals-and-agent-cli.md match the real flags, commands, and exit codes", () => {
  const docs = readFileSync(join(REPO_ROOT, "docs", "evals-and-agent-cli.md"), "utf8");
  const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
  const schema = agentCliSchema() as {
    commands: Array<{ name: string; args: Array<{ name: string }> }>;
    forbiddenActions: string[];
  };
  for (const c of schema.commands) {
    assert.match(docs, new RegExp(`agent-workspace ${c.name}\\b`), c.name);
    for (const a of c.args) {
      if (a.name.startsWith("--")) assert.ok(docs.includes(a.name), `${c.name} ${a.name}`);
    }
  }
  for (const f of schema.forbiddenActions) assert.ok(docs.includes(f), f);
  for (const code of ["`0`", "`1`", "`2`"]) assert.ok(docs.includes(code), code);
  assert.ok(docs.includes("WORKSPACE_API_TOKEN"));
  assert.ok(docs.includes(SUITE));
  // Every `--flag` the docs mention must be a real flag (or a refused one).
  const known = new Set(["--token", "--help", ...schema.commands.flatMap((c) => c.args.map((a) => a.name))]);
  for (const doc of [docs, readme]) {
    for (const m of doc.matchAll(/agent-workspace (?:schema|status|items|item|eval)[^\n`]*/g)) {
      for (const flag of m[0].match(/--[a-z-]+/g) ?? []) assert.ok(known.has(flag), `unknown flag ${flag} in docs`);
    }
  }
  assert.ok(readme.includes("docs/evals-and-agent-cli.md"));
  assert.ok(readme.includes("agent-workspace eval"));
});
