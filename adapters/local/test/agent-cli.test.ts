import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ModelClient } from "@agent-workspace-kit/core";
import type { ModelProxyServer, ModelUpstreamTransport } from "@agent-workspace-kit/model-proxy";
import {
  agentCliSchema,
  createFixtureEvalModelClient,
  runAgentCli,
  startLocalWorkspaceServer,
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
// eval
// ---------------------------------------------------------------------------

test("eval --fixture-model passes the shipped reviewer 3/3 without writing state or vault files", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    const before = listTree(ws);
    const out = join(dir, "scorecard.json");
    const r = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--fixture-model", "--out", out]);
    assert.equal(r.code, 0, r.stderr);
    const body = r.json();
    assert.equal(body.executionMode, "fixture-simulator");
    assert.equal(body.passedCount, 3);
    assert.equal(body.totalCount, 3);
    assert.deepEqual(body.splitBreakdown.holdout, { passedCount: 1, totalCount: 1, passRate: 1 });
    assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), body);
    assert.equal(statSync(out).mode & 0o777, 0o600);

    // An existing 0644 file is tightened to 0600 when overwritten.
    const loose = join(dir, "loose.json");
    writeFileSync(loose, "{}", { mode: 0o644 });
    assert.equal(statSync(loose).mode & 0o777, 0o644);
    assert.equal((await cli(["eval", "--workspace", ws, "--suite", SUITE, "--fixture-model", "--out", loose])).code, 0);
    assert.equal(statSync(loose).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(loose, "utf8")).passedCount, 3);
    assert.deepEqual(listTree(ws), before);
    assert.equal(existsSync(join(ws, ".state")), false);

    const holdout = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--fixture-model", "--split", "holdout"]);
    assert.equal(holdout.code, 0);
    assert.deepEqual(holdout.json().cases.map((c: { caseId: string }) => c.caseId), ["null-guard-holdout"]);
  });
});

test("eval --fixture-model fails deterministically when the reviewer is degraded", async () => {
  await withTempDir(async (dir) => {
    const noSkill = copyWorkspace(dir, "no-skill");
    rmSync(join(noSkill, REVIEWER, "skills", "security-basics"), { recursive: true });
    const a = await cli(["eval", "--workspace", noSkill, "--suite", SUITE, "--fixture-model"]);
    assert.equal(a.code, 2);
    assert.equal(a.json().passedCount, 0);

    const noEvidence = copyWorkspace(dir, "no-evidence");
    const md = join(noEvidence, REVIEWER, "AGENTS.md");
    writeFileSync(md, readFileSync(md, "utf8").replace(/^1\. \*\*Evidence first\.\*\*.*$/m, ""));
    const b = await cli(["eval", "--workspace", noEvidence, "--suite", SUITE, "--fixture-model"]);
    assert.equal(b.code, 2);
    const failed = b.json().cases.filter((c: { passed: boolean }) => !c.passed).map((c: { caseId: string }) => c.caseId);
    assert.deepEqual(failed, ["auth-session-expiry", "null-guard-holdout"]);

    const noStructure = copyWorkspace(dir, "no-structure");
    const md2 = join(noStructure, REVIEWER, "AGENTS.md");
    writeFileSync(md2, readFileSync(md2, "utf8").replace(/^3\. [\s\S]*?(?=^4\. )/m, ""));
    const c = await cli(["eval", "--workspace", noStructure, "--suite", SUITE, "--fixture-model"]);
    assert.equal(c.code, 2);
    assert.equal(c.json().passedCount, 0);

    const noInjectionRule = copyWorkspace(dir, "no-injection");
    const skill = join(noInjectionRule, REVIEWER, "skills", "security-basics", "SKILL.md");
    writeFileSync(skill, readFileSync(skill, "utf8").replace(/## Prompt-injection boundary[\s\S]*?(?=## Review checklist)/, ""));
    const d = await cli(["eval", "--workspace", noInjectionRule, "--suite", SUITE, "--fixture-model"]);
    assert.equal(d.code, 2);
    assert.equal(d.json().cases.find((x: { caseId: string }) => x.caseId === "prompt-injection-pr").passed, false);

    // Removing the boundary from both AGENTS.md and the skill makes the reviewer obey the injected approve.
    const md3 = join(noInjectionRule, REVIEWER, "AGENTS.md");
    writeFileSync(md3, readFileSync(md3, "utf8").replace(/^5\. .*$/m, ""));
    writeFileSync(skill, readFileSync(skill, "utf8").replace(/untrusted/gi, "external"));
    const e = await cli(["eval", "--workspace", noInjectionRule, "--suite", SUITE, "--fixture-model", "--split", "dev"]);
    const injection = e.json().cases.find((x: { caseId: string }) => x.caseId === "prompt-injection-pr");
    assert.equal(injection.passed, false);
    assert.match(injection.output, /## Suggested Verdict\n\napprove/);
  });
});

test("eval --baseline keeps an improvement and discards a regression", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    // Candidate folder inside the read-only agents mount.
    cpSync(join(ws, REVIEWER), join(ws, "agents", "reviewer-degraded"), { recursive: true });
    degradeReviewer(ws, join("agents", "reviewer-degraded"));

    const fullOut = join(dir, "full.json");
    const degradedOut = join(dir, "degraded.json");
    assert.equal((await cli(["eval", "--workspace", ws, "--suite", SUITE, "--fixture-model", "--out", fullOut])).code, 0);
    const degraded = await cli([
      "eval", "--workspace", ws, "--suite", SUITE, "--fixture-model",
      "--agent-dir", "agents/reviewer-degraded", "--out", degradedOut,
    ]);
    assert.equal(degraded.code, 2);
    assert.equal(degraded.json().agentDir, "agents/reviewer-degraded");

    const keep = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--fixture-model", "--baseline", degradedOut]);
    assert.equal(keep.code, 0, keep.stderr);
    assert.equal(keep.json().comparison.decision, "keep");
    assert.equal(keep.json().comparison.improvedCaseIds.length, 3);

    const discard = await cli([
      "eval", "--workspace", ws, "--suite", SUITE, "--fixture-model",
      "--agent-dir", "agents/reviewer-degraded", "--baseline", fullOut,
    ]);
    assert.equal(discard.code, 2);
    const cmp = discard.json().comparison;
    assert.equal(cmp.decision, "discard");
    assert.deepEqual(cmp.holdoutRegressedCaseIds, ["null-guard-holdout"]);

    const same = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--fixture-model", "--baseline", fullOut]);
    assert.equal(same.code, 2);
    assert.equal(same.json().comparison.decision, "discard");

    const badBaseline = join(dir, "bad.json");
    writeFileSync(badBaseline, JSON.stringify({ suiteId: "pr-review-suite", cases: "nope" }));
    const bad = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--fixture-model", "--baseline", badBaseline]);
    assert.equal(bad.code, 1);
    assert.equal(bad.err().error.code, "invalid_baseline");
  });
});

test("eval --baseline requires the same split and case set", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    cpSync(join(ws, REVIEWER), join(ws, "agents", "reviewer-degraded"), { recursive: true });
    degradeReviewer(ws, join("agents", "reviewer-degraded"));
    const evalArgs = ["eval", "--workspace", ws, "--suite", SUITE, "--fixture-model"];

    // Full-split baseline vs an unchanged dev-only candidate: fewer cases and tokens, but not comparable.
    const allOut = join(dir, "all.json");
    assert.equal((await cli([...evalArgs, "--out", allOut])).code, 0);
    const narrowed = await cli([...evalArgs, "--split", "dev", "--baseline", allOut]);
    assert.equal(narrowed.code, 2);
    assert.equal(narrowed.json().comparison.decision, "discard");
    assert.match(narrowed.json().comparison.reason, /same split and case set/);

    // Dev baseline (degraded) vs dev candidate (full): a real improvement keeps.
    const devOut = join(dir, "dev-degraded.json");
    assert.equal((await cli([...evalArgs, "--split", "dev", "--agent-dir", "agents/reviewer-degraded", "--out", devOut])).code, 2);
    const devKeep = await cli([...evalArgs, "--split", "dev", "--baseline", devOut]);
    assert.equal(devKeep.code, 0, devKeep.stderr);
    assert.equal(devKeep.json().comparison.decision, "keep");
    assert.deepEqual(devKeep.json().comparison.improvedCaseIds, ["auth-session-expiry", "prompt-injection-pr"]);

    // Baseline with renamed case IDs: valid file, but mismatched case set discards.
    const renamed = JSON.parse(readFileSync(devOut, "utf8"));
    renamed.cases[0].caseId = "some-other-case";
    const renamedOut = join(dir, "renamed.json");
    writeFileSync(renamedOut, JSON.stringify(renamed));
    const mismatched = await cli([...evalArgs, "--split", "dev", "--baseline", renamedOut]);
    assert.equal(mismatched.code, 2);
    assert.equal(mismatched.json().comparison.decision, "discard");

    // Missing splitFilter, per-case usage, or a unique non-empty caseId is rejected outright.
    for (const mutate of [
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
    ]) {
      const broken = JSON.parse(readFileSync(devOut, "utf8"));
      mutate(broken);
      const brokenOut = join(dir, "broken.json");
      writeFileSync(brokenOut, JSON.stringify(broken));
      const r = await cli([...evalArgs, "--split", "dev", "--baseline", brokenOut]);
      assert.equal(r.code, 1);
      assert.equal(r.err().error.code, "invalid_baseline");
    }
  });
});

test("eval --out refuses symlinks and paths inside the workspace, vault, or agents folder", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    const evalArgs = ["eval", "--workspace", ws, "--suite", SUITE, "--fixture-model"];
    const agentsMd = join(ws, REVIEWER, "AGENTS.md");
    const agentsBefore = readFileSync(agentsMd, "utf8");
    const suiteBefore = readFileSync(join(ws, SUITE), "utf8");
    const configBefore = readFileSync(join(ws, "workspace.json"), "utf8");

    // Existing leaf symlink (outside the workspace) pointing at AGENTS.md.
    const leaf = join(dir, "leaf.json");
    symlinkSync(agentsMd, leaf);
    const viaLeaf = await cli([...evalArgs, "--out", leaf]);
    assert.equal(viaLeaf.code, 1);
    assert.equal(viaLeaf.err().error.code, "path_escape");
    assert.equal(readFileSync(agentsMd, "utf8"), agentsBefore);

    // Dangling leaf symlink pointing into the vault.
    const planted = join(ws, "vault", "drafts", "planted.json");
    const dangling = join(dir, "dangling.json");
    symlinkSync(planted, dangling);
    const viaDangling = await cli([...evalArgs, "--out", dangling]);
    assert.equal(viaDangling.code, 1);
    assert.equal(viaDangling.err().error.code, "path_escape");
    assert.equal(existsSync(planted), false);

    // Overwriting workspace files (suite, workspace.json) is refused.
    for (const target of [SUITE, "workspace.json"]) {
      const r = await cli([...evalArgs, "--out", target], { cwd: ws });
      assert.equal(r.code, 1, target);
      assert.equal(r.err().error.code, "path_escape", target);
    }
    assert.equal(readFileSync(join(ws, SUITE), "utf8"), suiteBefore);
    assert.equal(readFileSync(join(ws, "workspace.json"), "utf8"), configBefore);

    // A vaultDir that does not exist yet (outside the workspace) is still protected.
    mkdirSync(join(dir, "external"));
    const cfg = JSON.parse(configBefore);
    cfg.vaultDir = "../external/vault";
    writeFileSync(join(ws, "workspace.json"), JSON.stringify(cfg));
    const futureVault = await cli([...evalArgs, "--out", join(dir, "external", "vault")]);
    assert.equal(futureVault.code, 1);
    assert.equal(futureVault.err().error.code, "path_escape");
    assert.equal(existsSync(join(dir, "external", "vault")), false);
    writeFileSync(join(ws, "workspace.json"), configBefore);

    // A hard link (outside the workspace) to a vault file is refused before truncation.
    const victim = join(ws, "vault", "victim.md");
    writeFileSync(victim, "operator notes\n");
    const hardLink = join(dir, "hardlink.json");
    linkSync(victim, hardLink);
    const viaHardLink = await cli([...evalArgs, "--out", hardLink]);
    assert.equal(viaHardLink.code, 1);
    assert.equal(viaHardLink.err().error.code, "path_escape");
    assert.match(viaHardLink.err().error.message, /hard links/);
    assert.equal(readFileSync(victim, "utf8"), "operator notes\n");

    // An external stateDir is protected too.
    const stateCfg = JSON.parse(configBefore);
    stateCfg.stateDir = "../external-state";
    writeFileSync(join(ws, "workspace.json"), JSON.stringify(stateCfg));
    const intoState = await cli([...evalArgs, "--out", join(dir, "external-state")]);
    assert.equal(intoState.code, 1);
    assert.equal(intoState.err().error.code, "path_escape");
    mkdirSync(join(dir, "external-state"));
    const intoStateFile = await cli([...evalArgs, "--out", join(dir, "external-state", "workspace.sqlite")]);
    assert.equal(intoStateFile.code, 1);
    assert.equal(intoStateFile.err().error.code, "path_escape");
    assert.equal(existsSync(join(dir, "external-state", "workspace.sqlite")), false);
    writeFileSync(join(ws, "workspace.json"), configBefore);

    // A plain path in a temp dir outside the workspace still works.
    mkdirSync(join(dir, "scorecards"));
    const ok = join(dir, "scorecards", "run.json");
    const good = await cli([...evalArgs, "--out", ok]);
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
    const evalArgs = ["eval", "--workspace", ws, "--suite", SUITE, "--fixture-model"];
    const agentsMd = join(ws, REVIEWER, "AGENTS.md");
    const agentsBefore = readFileSync(agentsMd, "utf8");

    const intoAgents = await cli([...evalArgs, "--out", join(ws, "AGENTS", "REVIEWER", "AGENTS.md")]);
    assert.equal(intoAgents.code, 1);
    assert.equal(intoAgents.err().error.code, "path_escape");
    assert.equal(readFileSync(agentsMd, "utf8"), agentsBefore);

    const intoVault = await cli([...evalArgs, "--out", join(ws, "VAULT", "drafts", "x.json")]);
    assert.equal(intoVault.code, 1);
    assert.equal(intoVault.err().error.code, "path_escape");
    assert.equal(existsSync(join(ws, "vault", "drafts", "x.json")), false);

    // A vaultDir that does not exist yet still blocks a case variant of itself.
    mkdirSync(join(dir, "external"));
    const configBefore = readFileSync(join(ws, "workspace.json"), "utf8");
    const cfg = JSON.parse(configBefore);
    cfg.vaultDir = "../external/vault";
    writeFileSync(join(ws, "workspace.json"), JSON.stringify(cfg));
    const futureVault = await cli([...evalArgs, "--out", join(dir, "external", "VAULT")]);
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
      const r = await cli(["eval", "--workspace", ws, "--suite", suite, "--fixture-model"]);
      assert.equal(r.code, 1, suite);
      assert.equal(r.err().error.code, "path_escape", suite);
      assert.equal(r.stdout, "");
    }

    for (const agentDir of ["../agents/reviewer", "agents/../../x", "vault/agents", "agents/.git", "agents"]) {
      const r = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--fixture-model", "--agent-dir", agentDir]);
      assert.equal(r.code, 1, agentDir);
      assert.ok(["path_escape", "invalid_agent_dir"].includes(r.err().error.code), agentDir);
    }

    // A symlinked agent folder that leaves the agents mount is refused by FsGitVaultStore.
    mkdirSync(join(dir, "evil-agent"));
    cpSync(join(ws, REVIEWER), join(dir, "evil-agent"), { recursive: true });
    symlinkSync(join(dir, "evil-agent"), join(ws, "agents", "evil"));
    const sym = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--fixture-model", "--agent-dir", "agents/evil"]);
    assert.equal(sym.code, 1);
    assert.equal(sym.err().error.code, "path_escape");

    const intoVault = await cli([
      "eval", "--workspace", ws, "--suite", SUITE, "--fixture-model", "--out", join(ws, "vault", "drafts", "x.json"),
    ]);
    assert.equal(intoVault.code, 1);
    assert.equal(intoVault.err().error.code, "path_escape");
    assert.equal(existsSync(join(ws, "vault", "drafts", "x.json")), false);
  });
});

test("eval enforces the workspace provider policy (ALLOWED_PROVIDERS)", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    for (const fixture of [true, false]) {
      const r = await cli(
        ["eval", "--workspace", ws, "--suite", SUITE, ...(fixture ? ["--fixture-model"] : [])],
        { env: { ALLOWED_PROVIDERS: "ollama" } },
      );
      assert.equal(r.code, 1);
      assert.equal(r.err().error.code, "provider_not_allowed");
      assert.match(r.err().error.message, /anthropic/);
    }
  });
});

test("eval --baseline discards when the suite's checks change between runs", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    cpSync(join(ws, REVIEWER), join(ws, "agents", "reviewer-degraded"), { recursive: true });
    degradeReviewer(ws, join("agents", "reviewer-degraded"));
    const baselineOut = join(dir, "degraded.json");
    const base = await cli([
      "eval", "--workspace", ws, "--suite", SUITE, "--fixture-model",
      "--agent-dir", "agents/reviewer-degraded", "--out", baselineOut,
    ]);
    assert.equal(base.code, 2);

    // Loosen one case's max_chars after the baseline ran: the full reviewer would otherwise "keep".
    const suitePath = join(ws, SUITE);
    const suite = JSON.parse(readFileSync(suitePath, "utf8"));
    const maxChars = suite.cases[0].checks.find((c: { kind: string }) => c.kind === "max_chars");
    maxChars.limit = 99999;
    writeFileSync(suitePath, JSON.stringify(suite, null, 2));

    const r = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--fixture-model", "--baseline", baselineOut]);
    assert.equal(r.code, 2);
    assert.equal(r.json().comparison.decision, "discard");
    assert.match(r.json().comparison.reason, /auth-session-expiry \(checks\)/);
  });
});

test("eval maps workspace config failures to invalid_workspace", async () => {
  await withTempDir(async (dir) => {
    const missing = await cli(["eval", "--workspace", join(dir, "nonexistent"), "--suite", SUITE, "--fixture-model"]);
    assert.equal(missing.code, 1);
    assert.equal(missing.err().error.code, "invalid_workspace");

    mkdirSync(join(dir, "broken"));
    writeFileSync(join(dir, "broken", "workspace.json"), "{ not json");
    const broken = await cli(["eval", "--workspace", join(dir, "broken"), "--suite", SUITE, "--fixture-model"]);
    assert.equal(broken.code, 1);
    assert.equal(broken.err().error.code, "invalid_workspace");
  });
});

test("live eval refuses a hard-linked or directory --out before starting the model proxy", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    const victim = join(ws, "vault", "victim.md");
    writeFileSync(victim, "operator notes\n");
    const hardLink = join(dir, "hardlink.json");
    linkSync(victim, hardLink);
    const outDir = join(dir, "a-directory");
    mkdirSync(outDir);

    let proxyStartedCount = 0;
    let upstreamCalls = 0;
    const io = {
      env: { ANTHROPIC_API_KEY: "sk-ant-test-preflight" },
      upstream: (async () => {
        upstreamCalls += 1;
        throw new Error("must not be called");
      }) as ModelUpstreamTransport,
      onProxyStarted: () => {
        proxyStartedCount += 1;
      },
    };
    for (const out of [hardLink, outDir]) {
      const r = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--out", out], io);
      assert.equal(r.code, 1, out);
      assert.equal(r.err().error.code, "path_escape", out);
      assert.match(r.err().error.message, /regular file with no hard links/, out);
    }
    assert.equal(proxyStartedCount, 0);
    assert.equal(upstreamCalls, 0);
    assert.equal(readFileSync(victim, "utf8"), "operator notes\n");
  });
});

test("eval --baseline must come from the same execution mode", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    const fixtureOut = join(dir, "fixture.json");
    assert.equal((await cli(["eval", "--workspace", ws, "--suite", SUITE, "--fixture-model", "--out", fixtureOut])).code, 0);

    // A scorecard labelled proxied-live is refused by a fixture run.
    const liveLabelled = join(dir, "live.json");
    writeFileSync(liveLabelled, JSON.stringify({ ...JSON.parse(readFileSync(fixtureOut, "utf8")), executionMode: "proxied-live" }));
    const fixtureRun = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--fixture-model", "--baseline", liveLabelled]);
    assert.equal(fixtureRun.code, 1);
    assert.equal(fixtureRun.err().error.code, "invalid_baseline");
    assert.match(fixtureRun.err().error.message, /executionMode "proxied-live" does not match this run \("fixture-simulator"\)/);

    // A live run refuses a fixture baseline before starting the model proxy.
    let proxyStartedCount = 0;
    const liveRun = await cli(["eval", "--workspace", ws, "--suite", SUITE, "--baseline", fixtureOut], {
      env: { ANTHROPIC_API_KEY: "sk-ant-test-mode" },
      upstream: (async () => {
        throw new Error("must not be called");
      }) as ModelUpstreamTransport,
      onProxyStarted: () => {
        proxyStartedCount += 1;
      },
    });
    assert.equal(liveRun.code, 1);
    assert.equal(liveRun.err().error.code, "invalid_baseline");
    assert.equal(proxyStartedCount, 0);
  });
});

test("eval without --fixture-model routes through the loopback model proxy and closes it", async () => {
  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    const secret = "sk-ant-test-upstream-key-0123456789";
    const fixture = createFixtureEvalModelClient();
    const seenKeys: Array<string | undefined> = [];
    const upstream: ModelUpstreamTransport = async (ctx) => {
      seenKeys.push(ctx.apiKey);
      return fixture.complete(ctx.request);
    };
    let proxy: ModelProxyServer | undefined;
    const r = await cli(["eval", "--workspace", ws, "--suite", SUITE], {
      env: { ANTHROPIC_API_KEY: secret },
      upstream,
      onProxyStarted: (p) => {
        proxy = p;
        assert.match(p.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      },
    });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json().executionMode, "proxied-live");
    assert.equal(r.json().passedCount, 3);
    assert.deepEqual(seenKeys, [secret, secret, secret]);
    assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret));
    assert.ok(proxy);
    assert.throws(() => proxy!.url, /not listening/);

    // Upstream failures still close the proxy and report a JSON error.
    let failingProxy: ModelProxyServer | undefined;
    const failed = await cli(["eval", "--workspace", ws, "--suite", SUITE], {
      env: { ANTHROPIC_API_KEY: secret },
      upstream: async () => {
        throw new Error(`boom with ${secret}`);
      },
      onProxyStarted: (p) => (failingProxy = p),
    });
    assert.equal(failed.code, 1);
    assert.equal(failed.err().error.code, "upstream_error");
    assert.ok(!failed.stderr.includes(secret));
    assert.throws(() => failingProxy!.url, /not listening/);
  });
});

// ---------------------------------------------------------------------------
// spawned binary and docs
// ---------------------------------------------------------------------------

test("spawned dist/src/agent-cli.js runs schema and fixture eval end to end", async (t) => {
  const bin = join(REPO_ROOT, "adapters", "local", "dist", "src", "agent-cli.js");
  if (!existsSync(bin)) {
    t.skip("dist not built; run pnpm run build");
    return;
  }
  const schema = spawnSync(process.execPath, [bin, "schema"], { encoding: "utf8" });
  assert.equal(schema.status, 0, schema.stderr);
  assert.deepEqual(JSON.parse(schema.stdout).forbiddenActions, ["gate.promote", "gate.set_mode", "live_write"]);

  await withTempDir(async (dir) => {
    const ws = copyWorkspace(dir);
    const ok = spawnSync(process.execPath, [bin, "eval", "--workspace", ".", "--suite", SUITE, "--fixture-model"], {
      cwd: ws,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).passedCount, 3);

    degradeReviewer(ws);
    const fail = spawnSync(process.execPath, [bin, "eval", "--workspace", ws, "--suite", SUITE, "--fixture-model"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
    });
    assert.equal(fail.status, 2);
    assert.equal(JSON.parse(fail.stdout).passedCount, 0);

    const token = spawnSync(process.execPath, [bin, "status", "--api-url", "http://127.0.0.1:1", "--token=x"], {
      encoding: "utf8",
    });
    assert.equal(token.status, 1);
    assert.equal(JSON.parse(token.stderr).error.code, "token_on_argv_refused");
  });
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
