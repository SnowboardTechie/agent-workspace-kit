import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  formatResumeCommand,
  HOOK_SCRIPT_PATH,
  planSessionCommand,
  resolveBackend,
  runSessionHook,
  validateLabel,
} from "../src/index.ts";

function makeTempEnv(bins: readonly ("rex" | "herdr")[] = []): {
  dir: string;
  binDir: string;
  logFile: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
} {
  const dir = mkdtempSync(path.join(os.tmpdir(), "terminal-hooks-test-"));
  const binDir = path.join(dir, "bin");
  const homeDir = path.join(dir, "home");
  const logFile = path.join(dir, "calls.log");
  spawnSync("mkdir", ["-p", binDir, homeDir]);

  for (const name of bins) {
    const binPath = path.join(binDir, name);
    const script =
      name === "rex"
        ? `#!/usr/bin/env bash
printf 'rex %s\\n' "$*" >> ${JSON.stringify(logFile)}
if [[ "$*" == *"session ls --json"* ]]; then
  if [[ -n "\${FAKE_REX_EXISTING_SESSION:-}" ]]; then
    printf '[{"label":"%s"}]\\n' "$FAKE_REX_EXISTING_SESSION"
  else
    printf '[]\\n'
  fi
  exit 0
fi
printf 'FAKE_REX_OK %s\\n' "$*"
`
        : `#!/usr/bin/env bash
printf 'herdr %s\\n' "$*" >> ${JSON.stringify(logFile)}
printf 'FAKE_HERDR_OK %s\\n' "$*"
`;
    writeFileSync(binPath, script, "utf8");
    chmodSync(binPath, 0o755);
  }

  // Keep /bin and /usr/bin on PATH for standard POSIX utilities (grep, printf, bash) while ensuring
  // no host rex/herdr binaries leak into the test PATH.
  const safePath = `${binDir}:/usr/bin:/bin`;
  const env: NodeJS.ProcessEnv = {
    PATH: safePath,
    HOME: homeDir,
    SHELL: "/bin/sh",
  };

  return {
    dir,
    binDir,
    logFile,
    env,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("auto-detection picks rex, herdr, active terminal preference, and falls back to plain", () => {
  // Neither installed -> graceful fallback to plain.
  const empty = makeTempEnv([]);
  try {
    assert.equal(resolveBackend({ env: empty.env }), "plain");
  } finally {
    empty.cleanup();
  }

  // Only herdr installed -> herdr.
  const onlyHerdr = makeTempEnv(["herdr"]);
  try {
    assert.equal(resolveBackend({ env: onlyHerdr.env }), "herdr");
  } finally {
    onlyHerdr.cleanup();
  }

  // Both installed -> respects active TERM_PROGRAM / HERDR_SESSION, otherwise rex, and obeys overrides.
  const both = makeTempEnv(["rex", "herdr"]);
  try {
    assert.equal(resolveBackend({ env: both.env }), "rex");
    assert.equal(
      resolveBackend({ env: { ...both.env, TERM_PROGRAM: "herdr" } }),
      "herdr",
    );
    assert.equal(
      resolveBackend({ env: { ...both.env, HERDR_SESSION: "w1" } }),
      "herdr",
    );
    assert.equal(
      resolveBackend({ env: { ...both.env, AGENT_SESSION_BACKEND: "plain" } }),
      "plain",
    );
    assert.equal(
      resolveBackend({
        backend: "herdr",
        env: { ...both.env, AGENT_SESSION_BACKEND: "rex" },
      }),
      "herdr",
    );
  } finally {
    both.cleanup();
  }
});

test("rex backend exercises launch, attach, status, and resume via fake shim", () => {
  const ctx = makeTempEnv(["rex"]);
  try {
    const rexEnv = {
      ...ctx.env,
      AGENT_SESSION_BACKEND: "rex",
      REX_SERVER: "unix:///tmp/demo/server.sock",
    };

    const launch = runSessionHook("launch", {
      session: "Demo",
      window: "Review",
      cwd: ctx.dir,
      command: ["echo", "hello-agent"],
      env: rexEnv,
    });
    assert.equal(launch.exitCode, 0, launch.stderr);
    assert.equal(launch.backend, "rex");
    assert.match(launch.stdout, /FAKE_REX_OK -S unix:\/\/\/tmp\/demo\/server\.sock session new Demo --window Review/);

    // Launch into an existing session opens a new window instead of recreating the session.
    const launchExisting = runSessionHook("launch", {
      session: "Demo",
      window: "PR #42",
      command: ["pi"],
      env: { ...rexEnv, FAKE_REX_EXISTING_SESSION: "Demo" },
    });
    assert.equal(launchExisting.exitCode, 0, launchExisting.stderr);
    assert.match(launchExisting.stdout, /window new -s Demo PR #42 -- pi/);

    const attach = runSessionHook("attach", {
      session: "Demo",
      window: "Review",
      env: rexEnv,
    });
    assert.equal(attach.exitCode, 0, attach.stderr);
    assert.match(attach.stdout, /window focus -s Demo Review/);

    const status = runSessionHook("status", { env: rexEnv });
    assert.equal(status.exitCode, 0, status.stderr);
    assert.match(status.stdout, /session ls/);

    const resumeExisting = runSessionHook("resume", {
      session: "Demo",
      window: "Review",
      env: { ...rexEnv, FAKE_REX_EXISTING_SESSION: "Demo" },
    });
    assert.equal(resumeExisting.exitCode, 0, resumeExisting.stderr);
    assert.match(resumeExisting.stdout, /window focus -s Demo Review/);

    const resumeMissing = runSessionHook("resume", {
      session: "Demo",
      command: ["pi", "--resume", "sess-123"],
      env: rexEnv,
    });
    assert.equal(resumeMissing.exitCode, 0, resumeMissing.stderr);
    assert.match(resumeMissing.stdout, /session new Demo -- pi --resume sess-123/);

    const log = readFileSync(ctx.logFile, "utf8");
    assert.match(log, /rex -S unix:\/\/\/tmp\/demo\/server\.sock session new Demo/);
    assert.match(log, /rex -S unix:\/\/\/tmp\/demo\/server\.sock window focus -s Demo Review/);
  } finally {
    ctx.cleanup();
  }
});

test("herdr backend exercises launch, attach, status, resume, and flag override", () => {
  const ctx = makeTempEnv(["rex", "herdr"]);
  try {
    // Explicit --backend herdr overrides AGENT_SESSION_BACKEND=rex.
    const env = { ...ctx.env, AGENT_SESSION_BACKEND: "rex" };

    const launch = runSessionHook("launch", {
      backend: "herdr",
      session: "team-ws",
      window: "Triage",
      cwd: ctx.dir,
      command: ["workspace-tui", "--tab", "items"],
      env,
    });
    assert.equal(launch.exitCode, 0, launch.stderr);
    assert.equal(launch.backend, "herdr");
    assert.match(
      launch.stdout,
      /FAKE_HERDR_OK tab create --workspace team-ws --title Triage .* -- workspace-tui --tab items/,
    );

    const attach = runSessionHook("attach", {
      backend: "herdr",
      session: "team-ws",
      window: "Triage",
      env,
    });
    assert.equal(attach.exitCode, 0, attach.stderr);
    assert.match(attach.stdout, /FAKE_HERDR_OK tab focus Triage --workspace team-ws/);

    const status = runSessionHook("status", { backend: "herdr", env });
    assert.equal(status.exitCode, 0, status.stderr);
    assert.match(status.stdout, /FAKE_HERDR_OK status/);

    const resumePrint = runSessionHook("resume", {
      backend: "herdr",
      session: "team-ws",
      command: ["pi", "--resume", "abc"],
      printOnly: true,
      env,
    });
    assert.equal(resumePrint.exitCode, 0, resumePrint.stderr);
    assert.match(resumePrint.stdout, /herdr tab create --workspace team-ws -- pi --resume abc/);
  } finally {
    ctx.cleanup();
  }
});

test("plain fallback works cleanly when neither rex nor herdr is installed", () => {
  const ctx = makeTempEnv([]);
  try {
    const launch = runSessionHook("launch", {
      session: "local",
      cwd: ctx.dir,
      command: ["/bin/sh", "-c", "printf 'RAN_IN=%s' \"$(pwd -P)\""],
      env: ctx.env,
    });
    assert.equal(launch.exitCode, 0, launch.stderr);
    assert.equal(launch.backend, "plain");
    assert.match(launch.stdout, /RAN_IN=/);

    const attach = runSessionHook("attach", {
      session: "local",
      command: ["workspace-tui"],
      env: ctx.env,
    });
    assert.equal(attach.exitCode, 0, attach.stderr);
    assert.match(attach.stdout, /no multiplexer session to attach/);
    assert.match(attach.stdout, /Run directly: workspace-tui/);

    const status = runSessionHook("status", { session: "local", env: ctx.env });
    assert.equal(status.exitCode, 0, status.stderr);
    assert.match(status.stdout, /backend=plain session=local/);

    const resumeDry = runSessionHook("resume", {
      cwd: ctx.dir,
      command: ["pi", "--resume", "session 42"],
      printOnly: true,
      env: ctx.env,
    });
    assert.equal(resumeDry.exitCode, 0, resumeDry.stderr);
    assert.match(resumeDry.stdout, /cd .* && pi --resume (session\\ 42|'session 42')/);

    // Verify shell quoting preserves arguments with spaces intact when executed.
    const roundtrip = runSessionHook("resume", {
      cwd: ctx.dir,
      command: ["printf", "%s|%s", "arg1", "session 42"],
      printOnly: true,
      env: ctx.env,
    });
    const evalRes = spawnSync("/bin/sh", ["-c", roundtrip.stdout.trim()], {
      env: ctx.env,
      encoding: "utf8",
    });
    assert.equal(evalRes.status, 0, evalRes.stderr);
    assert.equal(evalRes.stdout, "arg1|session 42");

    // Explicitly demanding missing rex fails with a clear diagnostic.
    const missingRex = runSessionHook("status", { backend: "rex", env: ctx.env });
    assert.notEqual(missingRex.exitCode, 0);
    assert.match(missingRex.stderr, /rex binary was not found/);

    // Shell CLI direct invocation with --backend=plain --print-only.
    const direct = spawnSync(
      HOOK_SCRIPT_PATH,
      ["--backend=plain", "resume", "--print-only", "--", "workspace-tui", "--tab", "items"],
      { env: ctx.env, encoding: "utf8" },
    );
    assert.equal(direct.status, 0, direct.stderr);
    assert.equal(direct.stdout.trim(), "workspace-tui --tab items");
  } finally {
    ctx.cleanup();
  }
});

test("TypeScript planners format portable commands cleanly across backends", () => {
  const ctx = makeTempEnv(["rex", "herdr"]);
  try {
    const rexPlan = planSessionCommand("launch", {
      backend: "rex",
      session: "Ops",
      window: "Items",
      server: "unix:///tmp/s.sock",
      command: ["workspace-tui", "--tab", "items"],
      env: ctx.env,
    });
    assert.equal(rexPlan.backend, "rex");
    assert.deepEqual(rexPlan.args, [
      "-S",
      "unix:///tmp/s.sock",
      "session",
      "new",
      "Ops",
      "--window",
      "Items",
      "--",
      "workspace-tui",
      "--tab",
      "items",
    ]);

    const herdrPlan = planSessionCommand("attach", {
      backend: "herdr",
      session: "Ops",
      env: ctx.env,
    });
    assert.equal(herdrPlan.backend, "herdr");
    assert.deepEqual(herdrPlan.args, ["workspace", "focus", "Ops"]);

    const plainResume = formatResumeCommand({
      backend: "plain",
      cwd: "/tmp/my workspace",
      command: ["pi", "--resume", "id-9"],
      env: ctx.env,
    });
    assert.equal(plainResume, "cd '/tmp/my workspace' && pi --resume id-9");
  } finally {
    ctx.cleanup();
  }
});

test("session/window validation rejects flag-like, empty, and control-char labels in TS and shell", () => {
  const ctx = makeTempEnv(["rex", "herdr"]);
  try {
    // Valid regex-metacharacter and hyphenated names are accepted.
    assert.equal(validateLabel("session", "foo.*bar"), "foo.*bar");
    assert.equal(validateLabel("window", "PR #42"), "PR #42");

    const badValues = ["", "   ", "--evil", "-x", "  --evil", "bad\nname", "bad\rname", "bad\x1b[31m"];
    for (const bad of badValues) {
      assert.throws(() => validateLabel("session", bad), /Invalid session label/);
      assert.throws(() => validateLabel("window", bad), /Invalid window label/);
      assert.throws(
        () => planSessionCommand("launch", { backend: "rex", session: bad, env: ctx.env }),
        /Invalid session label/,
      );
      assert.throws(
        () =>
          planSessionCommand("launch", {
            backend: "rex",
            session: "ok",
            window: bad,
            env: ctx.env,
          }),
        /Invalid window label/,
      );
      assert.throws(
        () => runSessionHook("launch", { backend: "rex", session: bad, env: ctx.env }),
        /Invalid session label/,
      );

      // Direct shell script invocation must reject the same bad values too.
      const badSess = spawnSync(
        HOOK_SCRIPT_PATH,
        ["--backend", "rex", "launch", "--session", bad, "--print-only"],
        { env: ctx.env, encoding: "utf8" },
      );
      assert.notEqual(
        badSess.status,
        0,
        `agent-session.sh must reject session ${JSON.stringify(bad)}`,
      );

      const badWin = spawnSync(
        HOOK_SCRIPT_PATH,
        ["--backend", "rex", "launch", "--session", "ok", "--window", bad, "--print-only"],
        { env: ctx.env, encoding: "utf8" },
      );
      assert.notEqual(
        badWin.status,
        0,
        `agent-session.sh must reject window ${JSON.stringify(bad)}`,
      );
    }
  } finally {
    ctx.cleanup();
  }
});

test("agent-session.sh performs exact JSON session matching without regex interpretation", () => {
  const ctx = makeTempEnv(["rex"]);
  try {
    // Replace fake rex so we can also exercise both JSON array and {"sessions":[...]} shapes.
    const rexPath = path.join(ctx.binDir, "rex");
    writeFileSync(
      rexPath,
      `#!/usr/bin/env bash
printf 'rex %s\\n' "$*" >> ${JSON.stringify(ctx.logFile)}
if [[ "$*" == *"session ls --json"* ]]; then
  printf '%s\\n' "\${FAKE_REX_LS_JSON:-[]}"
  exit 0
fi
printf 'FAKE_REX_OK %s\\n' "$*"
`,
      "utf8",
    );
    chmodSync(rexPath, 0o755);

    const jqCheck = spawnSync("which", ["jq"], { encoding: "utf8" });
    const jqDir = jqCheck.status === 0 ? path.dirname(jqCheck.stdout.trim()) : undefined;
    const pathVariants: { name: string; pathVal: string }[] = [
      { name: "grep-F fallback (no jq)", pathVal: ctx.env.PATH! },
    ];
    if (jqDir && !ctx.env.PATH!.split(":").includes(jqDir)) {
      pathVariants.push({ name: "jq path", pathVal: `${ctx.env.PATH}:${jqDir}` });
    }

    for (const variant of pathVariants) {
      const baseEnv: NodeJS.ProcessEnv = {
        ...ctx.env,
        PATH: variant.pathVal,
        AGENT_SESSION_BACKEND: "rex",
      };

      // Regex metacharacter name "foo.*bar" must NOT match existing "fooXbar".
      const nonMatch = runSessionHook("launch", {
        session: "foo.*bar",
        window: "Tab",
        command: ["pi"],
        env: { ...baseEnv, FAKE_REX_LS_JSON: '[{"label":"fooXbar"}]' },
      });
      assert.equal(nonMatch.exitCode, 0, `${variant.name}: ${nonMatch.stderr}`);
      assert.match(
        nonMatch.stdout,
        /session new foo\.\*bar --window Tab -- pi/,
        `${variant.name}: foo.*bar must not match fooXbar`,
      );

      // Exact match on array JSON opens a new window in the existing session.
      const exactArray = runSessionHook("launch", {
        session: "foo.*bar",
        window: "Tab",
        command: ["pi"],
        env: { ...baseEnv, FAKE_REX_LS_JSON: '[{"label":"foo.*bar"}]' },
      });
      assert.equal(exactArray.exitCode, 0, `${variant.name}: ${exactArray.stderr}`);
      assert.match(
        exactArray.stdout,
        /window new -s foo\.\*bar Tab -- pi/,
        `${variant.name}: exact foo.*bar must match array JSON`,
      );

      // Exact match on {"sessions": [...]} envelope JSON also works.
      const exactEnvelope = runSessionHook("launch", {
        session: "foo.*bar",
        window: "Tab",
        command: ["pi"],
        env: { ...baseEnv, FAKE_REX_LS_JSON: '{"sessions":[{"label": "foo.*bar"}]}' },
      });
      assert.equal(exactEnvelope.exitCode, 0, `${variant.name}: ${exactEnvelope.stderr}`);
      assert.match(
        exactEnvelope.stdout,
        /window new -s foo\.\*bar Tab -- pi/,
        `${variant.name}: exact foo.*bar must match sessions envelope JSON`,
      );
    }
  } finally {
    ctx.cleanup();
  }
});
