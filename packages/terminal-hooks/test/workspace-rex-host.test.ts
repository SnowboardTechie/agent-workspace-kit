import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOST_SCRIPT = path.resolve(HERE, "../../../scripts/workspace-rex-host.sh");

interface FakeRexHarness {
  readonly dir: string;
  readonly stateDir: string;
  readonly fakeRex: string;
  readonly fakeTui: string;
  readonly logFile: string;
  readonly sessionsFile: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cleanup: () => void;
}

function makeFakeRexHarness(): FakeRexHarness {
  const dir = mkdtempSync(path.join(os.tmpdir(), "workspace-rex-host-test-"));
  const stateDir = path.join(dir, "state");
  const fakeRex = path.join(dir, "fake-rex");
  const fakeTui = path.join(dir, "fake-workspace-tui");
  const logFile = path.join(dir, "rex.log");
  const sessionsFile = path.join(dir, "sessions.json");
  const nodeBin = process.execPath;

  writeFileSync(fakeTui, "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(fakeTui, 0o755);

  // Fake `rex` executable that listens on a real Unix socket for `server run`
  // so `workspace-rex-host.sh`'s `[[ -S "$SOCKET" ]]` readiness probe is exercised end to end.
  const fakeRexScript = `#!${nodeBin}
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";

const logFile = ${JSON.stringify(logFile)};
const sessionsFile = ${JSON.stringify(sessionsFile)};
const argv = process.argv.slice(2);
appendFileSync(logFile, JSON.stringify(argv) + "\\n");

function getFlagValue(flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

function socketPathFromServer(val) {
  return val?.startsWith("unix://") ? val.slice("unix://".length) : undefined;
}

const serverFlag = getFlagValue("-S");
const listenFlag = getFlagValue("--listen");

if (argv.includes("server") && argv.includes("run")) {
  const sockPath = socketPathFromServer(listenFlag);
  if (!sockPath) process.exit(2);
  if (existsSync(sockPath)) rmSync(sockPath, { force: true });
  const srv = net.createServer();
  srv.listen(sockPath);
  const stop = () => {
    srv.close(() => {
      rmSync(sockPath, { force: true });
      process.exit(0);
    });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  setInterval(() => {
    if (!existsSync(sockPath)) process.exit(0);
  }, 50);
} else if (argv.includes("server") && argv.includes("status")) {
  const sockPath = socketPathFromServer(serverFlag);
  if (sockPath && existsSync(sockPath)) {
    console.log("server running at " + serverFlag);
    process.exit(0);
  }
  process.exit(1);
} else if (argv.includes("server") && argv.includes("stop")) {
  const sockPath = socketPathFromServer(serverFlag);
  if (sockPath && existsSync(sockPath)) {
    rmSync(sockPath, { force: true });
  }
  console.log("server stopped");
  process.exit(0);
} else if (argv.includes("session") && argv.includes("ls")) {
  const current = existsSync(sessionsFile) ? readFileSync(sessionsFile, "utf8") : "[]";
  console.log(current);
  process.exit(0);
} else if (argv.includes("session") && argv.includes("new")) {
  const idx = argv.indexOf("new");
  const label = argv[idx + 1] ?? "Workspace";
  writeFileSync(sessionsFile, JSON.stringify([{ label }]));
  console.log("created session " + label);
  process.exit(0);
} else if (argv.includes("window") && argv.includes("new")) {
  console.log("created window");
  process.exit(0);
} else if (argv.includes("hosts") && argv.includes("add")) {
  console.log("host added");
  process.exit(0);
} else {
  process.exit(0);
}
`;
  writeFileSync(fakeRex, fakeRexScript, "utf8");
  chmodSync(fakeRex, 0o755);

  const env: NodeJS.ProcessEnv = {
    PATH: `/usr/bin:/bin`,
    HOME: path.join(dir, "home"),
    STATE_DIR: stateDir,
    REX_BIN: fakeRex,
    WORKSPACE_TUI: fakeTui,
  };

  return {
    dir,
    stateDir,
    fakeRex,
    fakeTui,
    logFile,
    sessionsFile,
    env,
    cleanup: () => {
      // Stop any lingering fake server socket before cleanup.
      spawnSync(HOST_SCRIPT, ["stop"], { env });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function readCalls(logFile: string): string[][] {
  return readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}

test("workspace-rex-host.sh defaults to local unix:// with 3 tabs (Items, Gates, Feed) and clean lifecycle", () => {
  const h = makeFakeRexHarness();
  try {
    // Status before start returns exit code 3.
    const before = spawnSync(HOST_SCRIPT, ["status"], { env: h.env, encoding: "utf8" });
    assert.equal(before.status, 3);

    // Start in default local-only mode (no Tailscale flags!).
    const start = spawnSync(HOST_SCRIPT, ["start"], { env: h.env, encoding: "utf8" });
    assert.equal(start.status, 0, start.stderr);
    assert.match(start.stdout, /local only/);
    assert.match(start.stdout, /tabs Items, Gates, Feed/);

    const calls = readCalls(h.logFile);
    const serverRun = calls.find((c) => c.includes("server") && c.includes("run"));
    assert.ok(serverRun, "expected rex server run call");
    assert.ok(!serverRun.includes("--tailscale"), "default mode must NOT pass --tailscale");
    assert.ok(serverRun.some((a) => a.startsWith("unix://")), "default mode must listen on unix://");

    const sessionNew = calls.find((c) => c.includes("session") && c.includes("new"));
    assert.ok(sessionNew, "expected session new for Items tab");
    assert.ok(sessionNew.includes("Items"));
    assert.ok(sessionNew.includes("--tab"));
    assert.ok(sessionNew.includes("items"));
    assert.ok(sessionNew.includes("http://127.0.0.1:8787"));

    const windowNews = calls.filter((c) => c.includes("window") && c.includes("new"));
    assert.equal(windowNews.length, 2, "expected Gates and Feed tabs");
    assert.ok(windowNews.some((c) => c.includes("Gates") && c.includes("gates")));
    assert.ok(windowNews.some((c) => c.includes("Feed") && c.includes("feed")));

    // Status while running returns 0.
    const running = spawnSync(HOST_SCRIPT, ["status"], { env: h.env, encoding: "utf8" });
    assert.equal(running.status, 0, running.stderr);

    // Register defaults to unix:// socket (zero Tailscale).
    const reg = spawnSync(HOST_SCRIPT, ["register"], { env: h.env, encoding: "utf8" });
    assert.equal(reg.status, 0, reg.stderr);
    assert.match(reg.stdout, /rex hosts add Workspace unix:\/\//);

    // Stop shuts down server cleanly.
    const stop = spawnSync(HOST_SCRIPT, ["stop"], { env: h.env, encoding: "utf8" });
    assert.equal(stop.status, 0, stop.stderr);
    const after = spawnSync(HOST_SCRIPT, ["status"], { env: h.env, encoding: "utf8" });
    assert.equal(after.status, 3);
  } finally {
    h.cleanup();
  }
});

test("workspace-rex-host.sh supports --remote HTTPS, rejects raw --token, writes 0600 token file, and supports --tailscale", () => {
  const h = makeFakeRexHarness();
  try {
    // Reject non-HTTPS URL for --remote.
    const badRemote = spawnSync(
      HOST_SCRIPT,
      ["start", "--remote", "http://insecure.example"],
      { env: h.env, encoding: "utf8" },
    );
    assert.notEqual(badRemote.status, 0);
    assert.match(badRemote.stderr, /https:\/\//);

    // Reject raw --token and --token=... without leaking the secret value.
    for (const badArgs of [
      ["start", "--token", "tok-secret-123"],
      ["start", "--token=tok-secret-123"],
    ]) {
      const badTok = spawnSync(HOST_SCRIPT, badArgs, { env: h.env, encoding: "utf8" });
      assert.notEqual(badTok.status, 0);
      assert.match(badTok.stderr, /--token-file/);
      assert.match(badTok.stderr, /WORKSPACE_API_TOKEN/);
      assert.ok(!badTok.stdout.includes("tok-secret-123"));
      assert.ok(!badTok.stderr.includes("tok-secret-123"));
    }

    // Start with --remote + WORKSPACE_API_TOKEN env + --tailscale --tailscale-hostname.
    const start = spawnSync(
      HOST_SCRIPT,
      [
        "start",
        "--workspace",
        "TeamOps",
        "--remote",
        "https://team.example.workers.dev",
        "--tailscale",
        "--tailscale-hostname",
        "team-ops-rex",
      ],
      { env: { ...h.env, WORKSPACE_API_TOKEN: "tok-secret-123" }, encoding: "utf8" },
    );
    assert.equal(start.status, 0, start.stderr);
    // Token must never be printed to stdout/stderr or appear in any rex argv.
    assert.ok(!start.stdout.includes("tok-secret-123"));
    assert.ok(!start.stderr.includes("tok-secret-123"));

    const managedTokenFile = path.join(h.stateDir, "api.token");
    assert.ok(existsSync(managedTokenFile), "expected managed api.token file");
    assert.equal(statSync(managedTokenFile).mode & 0o777, 0o600, "api.token must be mode 0600");
    assert.equal(readFileSync(managedTokenFile, "utf8").trim(), "tok-secret-123");

    const calls = readCalls(h.logFile);
    const serializedCalls = JSON.stringify(calls);
    assert.ok(!serializedCalls.includes("tok-secret-123"), "token must never appear in rex argv");
    assert.ok(
      !serializedCalls.includes("WORKSPACE_API_TOKEN="),
      "WORKSPACE_API_TOKEN must never be passed via env argv",
    );

    const serverRun = calls.find((c) => c.includes("server") && c.includes("run"));
    assert.ok(serverRun);
    assert.ok(serverRun.includes("--tailscale"));
    assert.ok(serverRun.includes("--tailscale-hostname"));
    assert.ok(serverRun.includes("team-ops-rex"));

    const sessionNew = calls.find((c) => c.includes("session") && c.includes("new"));
    assert.ok(sessionNew);
    assert.ok(sessionNew.includes("TeamOps"));
    assert.ok(sessionNew.includes("https://team.example.workers.dev"));
    const tokFlagIdx = sessionNew.indexOf("--token-file");
    assert.ok(tokFlagIdx >= 0, "expected --token-file in session new args");
    assert.equal(sessionNew[tokFlagIdx + 1], managedTokenFile);

    const windowNews = calls.filter((c) => c.includes("window") && c.includes("new"));
    assert.equal(windowNews.length, 2);
    for (const winCall of windowNews) {
      const idx = winCall.indexOf("--token-file");
      assert.ok(idx >= 0, "expected --token-file in window new args");
      assert.equal(winCall[idx + 1], managedTokenFile);
    }

    // Register with --tailscale emits https:// URL using TAILNET.
    const reg = spawnSync(
      HOST_SCRIPT,
      [
        "register",
        "--workspace",
        "TeamOps",
        "--tailscale",
        "--tailscale-hostname",
        "team-ops-rex",
        "--apply",
      ],
      { env: { ...h.env, TAILNET: "example-net.ts.net" }, encoding: "utf8" },
    );
    assert.equal(reg.status, 0, reg.stderr);
    const updatedCalls = readCalls(h.logFile);
    const hostsAdd = updatedCalls.find((c) => c.includes("hosts") && c.includes("add"));
    assert.deepEqual(hostsAdd, [
      "hosts",
      "add",
      "TeamOps",
      "https://team-ops-rex.example-net.ts.net",
    ]);

    // Stop removes the managed api.token file.
    const stop = spawnSync(HOST_SCRIPT, ["stop", "--workspace", "TeamOps"], {
      env: h.env,
      encoding: "utf8",
    });
    assert.equal(stop.status, 0, stop.stderr);
    assert.ok(!existsSync(managedTokenFile), "stop must remove managed api.token");
  } finally {
    h.cleanup();
  }
});

test("workspace-rex-host.sh passes explicit --token-file directly and refuses missing token files", () => {
  const h = makeFakeRexHarness();
  try {
    // Missing --token-file fails before starting server.
    const missing = spawnSync(
      HOST_SCRIPT,
      ["start", "--token-file", path.join(h.dir, "missing.token")],
      { env: h.env, encoding: "utf8" },
    );
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /not readable|does not exist/);
    assert.ok(!existsSync(h.logFile), "must not start rex server when --token-file is missing");

    const extTokenFile = path.join(h.dir, "operator.token");
    writeFileSync(extTokenFile, "direct-secret-456\n", { mode: 0o600 });

    const start = spawnSync(
      HOST_SCRIPT,
      ["start", "--token-file", extTokenFile],
      { env: { ...h.env, WORKSPACE_TUI_OSC7501: "1\nINJECTED=evil" }, encoding: "utf8" },
    );
    assert.equal(start.status, 0, start.stderr);

    const calls = readCalls(h.logFile);
    const serialized = JSON.stringify(calls);
    assert.ok(!serialized.includes("direct-secret-456"), "secret must never appear in rex argv");
    assert.ok(
      !existsSync(path.join(h.stateDir, "api.token")),
      "explicit --token-file must not create managed api.token",
    );

    const sessionNew = calls.find((c) => c.includes("session") && c.includes("new"));
    assert.ok(sessionNew);
    const idx = sessionNew.indexOf("--token-file");
    assert.ok(idx >= 0);
    assert.equal(sessionNew[idx + 1], extTokenFile);
    // Newline in env value must NOT split into an extra argv entry.
    assert.ok(sessionNew.includes("WORKSPACE_TUI_OSC7501=1\nINJECTED=evil"));
    assert.ok(!sessionNew.includes("INJECTED=evil"));

    // Stop preserves the operator's external token file.
    const stop = spawnSync(HOST_SCRIPT, ["stop"], { env: h.env, encoding: "utf8" });
    assert.equal(stop.status, 0, stop.stderr);
    assert.ok(existsSync(extTokenFile), "stop must not delete caller-supplied --token-file");
  } finally {
    h.cleanup();
  }
});

test("workspace-rex-host.sh validates workspace labels and matches existing sessions exactly", () => {
  const h = makeFakeRexHarness();
  try {
    // Reject empty, flag-like, and control/newline workspace names.
    for (const bad of ["", "   ", "--evil", "-x", "bad\nname", "bad\x1b[31mname"]) {
      const res = spawnSync(HOST_SCRIPT, ["status", "--workspace", bad], {
        env: h.env,
        encoding: "utf8",
      });
      assert.notEqual(res.status, 0, `expected failure for workspace ${JSON.stringify(bad)}`);
    }

    const jqCheck = spawnSync("which", ["jq"], { encoding: "utf8" });
    const jqDir = jqCheck.status === 0 ? path.dirname(jqCheck.stdout.trim()) : undefined;
    const pathVariants: { name: string; pathVal: string }[] = [
      { name: "grep-F fallback (no jq)", pathVal: h.env.PATH! },
    ];
    if (jqDir && !h.env.PATH!.split(":").includes(jqDir)) {
      pathVariants.push({ name: "jq path", pathVal: `${h.env.PATH}:${jqDir}` });
    }

    for (const variant of pathVariants) {
      const env = { ...h.env, PATH: variant.pathVal };

      // Regex metacharacter session name ("foo.*bar") must NOT match an existing "fooXbar" session.
      writeFileSync(h.sessionsFile, JSON.stringify({ sessions: [{ label: "fooXbar" }] }));
      const start = spawnSync(HOST_SCRIPT, ["start", "--workspace", "foo.*bar"], {
        env,
        encoding: "utf8",
      });
      assert.equal(start.status, 0, `${variant.name}: ${start.stderr}`);
      assert.match(
        start.stdout,
        /created with tabs Items, Gates, Feed/,
        `${variant.name}: foo.*bar must not match fooXbar`,
      );

      const calls = readCalls(h.logFile);
      const created = calls.find((c) => c.includes("session") && c.includes("new"));
      assert.ok(created, `${variant.name}: expected session new`);
      assert.ok(created.includes("foo.*bar"));

      // Now that "foo.*bar" actually exists, a second start detects it as already existing.
      const second = spawnSync(HOST_SCRIPT, ["start", "--workspace", "foo.*bar"], {
        env,
        encoding: "utf8",
      });
      assert.equal(second.status, 0, `${variant.name}: ${second.stderr}`);
      assert.match(second.stdout, /already exists/, `${variant.name}: exact match expected`);

      // Also verify envelope JSON {"sessions":[{"label": "foo.*bar"}]} matches cleanly.
      writeFileSync(h.sessionsFile, '{"sessions":[{"label": "foo.*bar"}]}');
      const third = spawnSync(HOST_SCRIPT, ["start", "--workspace", "foo.*bar"], {
        env,
        encoding: "utf8",
      });
      assert.equal(third.status, 0, `${variant.name}: ${third.stderr}`);
      assert.match(third.stdout, /already exists/, `${variant.name}: envelope match expected`);

      spawnSync(HOST_SCRIPT, ["stop", "--workspace", "foo.*bar"], { env, encoding: "utf8" });
    }
  } finally {
    h.cleanup();
  }
});

test("workspace-rex-host.sh foreground run writes 0600 token file and cleans it up on SIGTERM", async () => {
  const h = makeFakeRexHarness();
  try {
    const child = spawn(
      HOST_SCRIPT,
      ["run", "--api-url", "http://127.0.0.1:9999"],
      {
        env: { ...h.env, WORKSPACE_API_TOKEN: "fg-secret-789" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out waiting for bootstrap; stdout=${stdout} stderr=${stderr}`)),
        5000,
      );
      const check = () => {
        if (stdout.includes("tabs Items, Gates, Feed")) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout.on("data", check);
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`run exited early (${code}): ${stderr}`));
      });
    });

    const managedTokenFile = path.join(h.stateDir, "api.token");
    assert.ok(existsSync(managedTokenFile));
    assert.equal(statSync(managedTokenFile).mode & 0o777, 0o600);
    assert.ok(!JSON.stringify(readCalls(h.logFile)).includes("fg-secret-789"));

    child.kill("SIGTERM");
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on("exit", (code) => resolve(code));
    });
    assert.equal(exitCode, 0, `expected clean exit on SIGTERM; stderr=${stderr}`);
    assert.ok(!existsSync(managedTokenFile), "SIGTERM cleanup must remove managed api.token");
  } finally {
    h.cleanup();
  }
});

function makeHookScript(dir: string, name: string): { hook: string; marker: string } {
  const hook = path.join(dir, name);
  const marker = path.join(dir, `${name}.calls`);
  writeFileSync(
    hook,
    `#!/bin/sh\nprintf '%s|%s|%s\\n' "$REX_SERVER" "$AGENT_TABS_WORKSPACE" "$#" >> ${JSON.stringify(marker)}\n`,
    "utf8",
  );
  chmodSync(hook, 0o755);
  return { hook, marker };
}

async function waitForLines(file: string, count: number, timeoutMs = 5000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const lines = readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
      if (lines.length >= count) return lines;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${count} line(s) in ${file}`);
}

test("workspace-rex-host.sh runs the Agent Tabs hook after bootstrap for new and existing sessions", async () => {
  const h = makeFakeRexHarness();
  try {
    const { hook, marker } = makeHookScript(h.dir, "reconcile-agent-tabs");
    const env = { ...h.env, AGENT_TABS_RECONCILE_CMD: hook };

    // Fresh host: session is created, then the hook runs with the host's server address.
    const start = spawnSync(HOST_SCRIPT, ["start"], { env, encoding: "utf8" });
    assert.equal(start.status, 0, start.stderr);
    assert.match(start.stdout, /tabs Items, Gates, Feed/);
    assert.match(start.stdout, /agent tabs hook started/);
    const first = await waitForLines(marker, 1);
    assert.equal(first[0], `unix://${path.join(h.stateDir, "server.sock")}|Workspace|0`);

    // Existing session: bootstrap skips tab creation but still runs the hook.
    const again = spawnSync(HOST_SCRIPT, ["start"], { env, encoding: "utf8" });
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /already exists/);
    assert.match(again.stdout, /agent tabs hook started/);
    await waitForLines(marker, 2);
    assert.ok(existsSync(path.join(h.stateDir, "agent-tabs-hook.log")));

    // The hook path never appears in rex argv.
    assert.ok(!JSON.stringify(readCalls(h.logFile)).includes(hook));
  } finally {
    h.cleanup();
  }
});

test("workspace-rex-host.sh --agent-tabs-hook flag overrides env and bad hooks are non-fatal", async () => {
  const h = makeFakeRexHarness();
  try {
    const fromEnv = makeHookScript(h.dir, "env-hook");
    const fromFlag = makeHookScript(h.dir, "flag-hook");
    const start = spawnSync(HOST_SCRIPT, ["start", `--agent-tabs-hook=${fromFlag.hook}`], {
      env: { ...h.env, AGENT_TABS_RECONCILE_CMD: fromEnv.hook },
      encoding: "utf8",
    });
    assert.equal(start.status, 0, start.stderr);
    await waitForLines(fromFlag.marker, 1);
    assert.ok(!existsSync(fromEnv.marker), "flag must override AGENT_TABS_RECONCILE_CMD");

    // Missing hook: warning on stderr, exit 0.
    const missing = spawnSync(HOST_SCRIPT, ["start", "--agent-tabs-hook", path.join(h.dir, "nope")], {
      env: h.env,
      encoding: "utf8",
    });
    assert.equal(missing.status, 0, missing.stderr);
    assert.match(missing.stderr, /not an executable file, skipping/);

    // Non-executable hook: warning, exit 0, never run.
    const plain = path.join(h.dir, "not-exec.sh");
    writeFileSync(plain, "#!/bin/sh\ntouch should-not-exist\n", { mode: 0o644 });
    const notExec = spawnSync(HOST_SCRIPT, ["start"], {
      env: { ...h.env, AGENT_TABS_RECONCILE_CMD: plain },
      encoding: "utf8",
    });
    assert.equal(notExec.status, 0, notExec.stderr);
    assert.match(notExec.stderr, /not an executable file, skipping/);

    // A failing hook does not fail bootstrap.
    const failing = path.join(h.dir, "failing-hook");
    writeFileSync(failing, "#!/bin/sh\nexit 7\n", "utf8");
    chmodSync(failing, 0o755);
    const withFailing = spawnSync(HOST_SCRIPT, ["start", "--agent-tabs-hook", failing], {
      env: h.env,
      encoding: "utf8",
    });
    assert.equal(withFailing.status, 0, withFailing.stderr);

    // No hook configured: no hook output at all.
    const none = spawnSync(HOST_SCRIPT, ["start"], { env: h.env, encoding: "utf8" });
    assert.equal(none.status, 0, none.stderr);
    assert.ok(!none.stdout.includes("agent tabs hook"));
    assert.ok(!none.stderr.includes("agent tabs hook"));

    assert.throws(() => {
      const r = spawnSync(HOST_SCRIPT, ["start", "--agent-tabs-hook"], { env: h.env, encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
    }, /requires a value/);
  } finally {
    h.cleanup();
  }
});
