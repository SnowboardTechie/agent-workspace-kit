import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentTabCandidate, AgentTabState } from "@agent-workspace-kit/core";
import {
  createPiBriefingSessionJsonl,
  createPiHarnessAdapter,
  createRexTabsClient,
  inspectPiSessionInteraction,
  loadAgentTabState,
  openWorkspaceAgentTab,
  parseRexSessionList,
  parseRexSessionWindows,
  reclaimStaleStateLock,
  reconcileWorkspaceAgentTabs,
  resolveInside,
  safeFileStem,
  saveAgentTabState,
  validateLabel,
  writeBriefingFile,
  writePiBriefingSessionFile,
  type ExecFileFn,
  type HarnessAdapter,
} from "../src/index.ts";

// ---------------------------------------------------------------------------------------------
// Fake Rex: an in-memory server driven through the injected execFile, never a real binary.
// ---------------------------------------------------------------------------------------------

interface FakeWindow {
  windowId: string;
  label: string;
  blocks: { blockId: string; label: string }[];
  command: string[];
}

interface FakeSession {
  sessionId: string;
  label: string;
  windows: FakeWindow[];
}

class FakeRex {
  instanceId = "instance-1";
  sessions: FakeSession[] = [];
  calls: string[][] = [];
  focused: string[] = [];
  failOn?: (args: readonly string[]) => boolean;
  private seq = 0;

  readonly exec: ExecFileFn = async (file, args) => {
    assert.equal(file, "/opt/rex");
    this.calls.push([...args]);
    if (this.failOn?.(args)) throw new Error(`fake rex failure: ${args.join(" ")}`);
    return { stdout: this.handle(args), stderr: "" };
  };

  private id(kind: string): string {
    this.seq += 1;
    return `${kind}:${String(this.seq).padStart(4, "0")}`;
  }

  private session(label: string): FakeSession {
    const s = this.sessions.find((x) => x.label === label || x.sessionId === label);
    if (!s) throw new Error(`no session ${label}`);
    return s;
  }

  /** Simulate a server restart with `--restore=false`: new instance, no sessions. */
  restart(): void {
    this.instanceId = `instance-${this.seq + 100}`;
    this.sessions = [];
  }

  /** Simulate the user closing a window. */
  userClose(windowId: string): void {
    for (const s of this.sessions) s.windows = s.windows.filter((w) => w.windowId !== windowId);
  }

  windows(label = "Agent Tabs"): FakeWindow[] {
    return this.sessions.find((s) => s.label === label)?.windows ?? [];
  }

  private handle(argv: readonly string[]): string {
    const args = [...argv];
    assert.equal(args.shift(), "--autostart=false");
    if (args[0] === "-S") {
      assert.equal(args[1], "unix:///tmp/agent-tabs-test/server.sock");
      args.splice(0, 2);
    }
    const [group, verb] = args;
    const flag = (name: string) => {
      const i = args.indexOf(name);
      return i >= 0 ? args[i + 1] : undefined;
    };
    if (group === "whoami") {
      return JSON.stringify({ instance_id: this.instanceId, session_count: this.sessions.length, endpoint: "unix:///tmp/x" });
    }
    if (group === "session" && verb === "ls") {
      return JSON.stringify({ sessions: this.sessions.map((s) => ({ session_id: s.sessionId, label: s.label })) });
    }
    if (group === "session" && verb === "new") {
      const label = args[2]!;
      const win: FakeWindow = {
        windowId: this.id("window"),
        label: flag("--window") ?? "",
        blocks: [{ blockId: this.id("block"), label: "shell" }],
        command: [],
      };
      const s: FakeSession = { sessionId: this.id("session"), label, windows: [win] };
      this.sessions.push(s);
      return JSON.stringify({
        session_id: s.sessionId,
        initial_windows: [{ window_id: win.windowId, block_ids: [win.blocks[0]!.blockId], revision: 1 }],
      });
    }
    if (group === "session" && verb === "inspect") {
      const s = this.session(args[2]!);
      return JSON.stringify({
        session_id: s.sessionId,
        label: s.label,
        windows: s.windows.map((w) => ({
          window_id: w.windowId,
          label: w.label,
          layers: [{ kind: "tiled", blocks: w.blocks.map((b) => ({ block_id: b.blockId, label: b.label })) }],
        })),
      });
    }
    if (group === "window" && verb === "new") {
      const s = this.session(flag("-s")!);
      const sep = args.indexOf("--");
      const win: FakeWindow = {
        windowId: this.id("window"),
        label: args[4]!,
        blocks: [{ blockId: this.id("block"), label: "shell" }],
        command: args.slice(sep + 1),
      };
      s.windows.push(win);
      if (args.includes("--focus=true")) this.focused.push(win.windowId);
      return JSON.stringify({ window_id: win.windowId, block_ids: [win.blocks[0]!.blockId], revision: 2 });
    }
    if (group === "block" && verb === "rename") {
      const s = this.session(flag("-s")!);
      const blockId = args[4]!;
      for (const w of s.windows) for (const b of w.blocks) if (b.blockId === blockId) b.label = args[5]!;
      return "";
    }
    if (group === "window" && verb === "focus") {
      const s = this.session(flag("-s")!);
      const target = args[4]!;
      const w = s.windows.find((x) => x.windowId === target || x.label === target);
      if (!w) throw new Error(`no window ${target}`);
      this.focused.push(w.windowId);
      return "";
    }
    if (group === "window" && verb === "close") {
      const s = this.session(flag("-s")!);
      s.windows = s.windows.filter((w) => w.windowId !== args[4]);
      return "";
    }
    if (group === "block" && verb === "call") {
      return JSON.stringify({ child: { pid: 4242, name: "pi" } });
    }
    throw new Error(`unhandled fake rex call: ${argv.join(" ")}`);
  }
}

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agent-tabs-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function candidate(itemId: string, overrides: Partial<AgentTabCandidate> = {}): AgentTabCandidate {
  return {
    itemId,
    kind: "pr",
    revision: "r1",
    title: `Review ${itemId}`,
    tabLabel: `Review ${itemId}`,
    briefingMarkdown: `# Briefing for ${itemId}\n\nRead the diff first.\n`,
    cwd: "/tmp",
    ...overrides,
  };
}

const T0 = Date.parse("2026-01-05T09:00:00.000Z");

function appendUserMessage(sessionFile: string): void {
  const entry = {
    type: "message",
    id: "deadbeef",
    parentId: null,
    timestamp: "2026-01-05T09:05:00.000Z",
    message: { role: "user", content: "hello", timestamp: T0 + 300_000 },
  };
  writeFileSync(sessionFile, `${readFileSync(sessionFile, "utf8")}${JSON.stringify(entry)}\n`);
}

function setup() {
  const tmp = tempDir();
  const fake = new FakeRex();
  let now = T0;
  const rex = createRexTabsClient({
    rexBin: "/opt/rex",
    server: "unix:///tmp/agent-tabs-test/server.sock",
    execFile: fake.exec,
  });
  const harness = createPiHarnessAdapter({ piBin: "/opt/pi" });
  const opts = {
    stateDir: path.join(tmp.dir, "agent-tabs"),
    sessionLabel: "Agent Tabs",
    rex,
    harness,
    now: () => now,
  };
  return {
    ...tmp,
    fake,
    rex,
    opts,
    advance: (ms: number) => {
      now += ms;
    },
    state: (): AgentTabState => JSON.parse(readFileSync(path.join(opts.stateDir, "state.json"), "utf8")),
  };
}

// ---------------------------------------------------------------------------------------------
// Pi session files
// ---------------------------------------------------------------------------------------------

test("createPiBriefingSessionJsonl writes a v3 header, session_info, and displayed custom_message", () => {
  const jsonl = createPiBriefingSessionJsonl({
    sessionId: "sess-1",
    cwd: "/work/repo",
    title: "Review PR 42",
    briefingMarkdown: "# PR 42\n",
    timestamp: "2026-01-05T09:00:00.000Z",
  });
  assert.ok(jsonl.endsWith("\n"));
  const lines = jsonl.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 3);
  assert.deepEqual(lines[0], {
    type: "session",
    version: 3,
    id: "sess-1",
    timestamp: "2026-01-05T09:00:00.000Z",
    cwd: "/work/repo",
  });
  assert.equal(lines[1].type, "session_info");
  assert.equal(lines[1].name, "Review PR 42");
  assert.equal(lines[1].parentId, null);
  assert.match(lines[1].id, /^[0-9a-f]{8}$/);
  assert.deepEqual(
    { ...lines[2], id: "x" },
    {
      type: "custom_message",
      id: "x",
      parentId: lines[1].id,
      timestamp: "2026-01-05T09:00:00.000Z",
      customType: "agent-tab-briefing",
      content: "# PR 42\n",
      display: true,
    },
  );
  assert.notEqual(lines[2].id, lines[1].id);

  const noTitle = createPiBriefingSessionJsonl({
    sessionId: "sess-2",
    cwd: "/w",
    briefingMarkdown: "b",
    customType: "my-briefing",
  });
  const noTitleLines = noTitle.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(noTitleLines.length, 2);
  assert.equal(noTitleLines[1].parentId, null);
  assert.equal(noTitleLines[1].customType, "my-briefing");
  assert.throws(() => createPiBriefingSessionJsonl({ sessionId: "../x", cwd: "/", briefingMarkdown: "" }));
});

test("writePiBriefingSessionFile writes atomically with mode 0600 and inspection classifies it", () => {
  const { dir, cleanup } = tempDir();
  try {
    const file = path.join(dir, "nested", "s.jsonl");
    writePiBriefingSessionFile(file, { sessionId: "s", cwd: dir, title: "T", briefingMarkdown: "B" });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.equal(inspectPiSessionInteraction(file), "untouched");

    // Pi lifecycle entries written on load do not count as interaction.
    const lifecycle = { type: "thinking_level_change", id: "t1", parentId: null, timestamp: "t", thinkingLevel: "high" };
    const model = { type: "model_change", id: "m1", parentId: "t1", timestamp: "t", provider: "p", modelId: "m" };
    writeFileSync(file, `${readFileSync(file, "utf8")}${JSON.stringify(lifecycle)}\n${JSON.stringify(model)}\n`);
    assert.equal(inspectPiSessionInteraction(file), "untouched");
    const seeded = readFileSync(file, "utf8");

    appendUserMessage(file);
    assert.equal(inspectPiSessionInteraction(file), "interacted");

    // A `!bash` execution (role bashExecution) is interaction too.
    const bash = {
      type: "message",
      id: "b1",
      parentId: "m1",
      timestamp: "t",
      message: { role: "bashExecution", command: "ls", output: "", exitCode: 0, timestamp: 1 },
    };
    writeFileSync(file, `${seeded}${JSON.stringify(bash)}\n`);
    assert.equal(inspectPiSessionInteraction(file), "interacted");

    // Any message entry counts, whatever its role.
    const assistant = { type: "message", id: "a1", parentId: "m1", timestamp: "t", message: { role: "assistant", content: [] } };
    writeFileSync(file, `${seeded}${JSON.stringify(assistant)}\n`);
    assert.equal(inspectPiSessionInteraction(file), "interacted");
  } finally {
    cleanup();
  }
});

test("inspectPiSessionInteraction fails closed to unknown on missing, empty, malformed, or headerless files", () => {
  const { dir, cleanup } = tempDir();
  try {
    assert.equal(inspectPiSessionInteraction(path.join(dir, "missing.jsonl")), "unknown");
    const f = path.join(dir, "f.jsonl");
    writeFileSync(f, "");
    assert.equal(inspectPiSessionInteraction(f), "unknown");
    writeFileSync(f, '{"type":"session","version":3}\n{not json\n');
    assert.equal(inspectPiSessionInteraction(f), "unknown");
    writeFileSync(f, '{"type":"message","message":{"role":"assistant"}}\n');
    assert.equal(inspectPiSessionInteraction(f), "unknown");
    writeFileSync(f, '{"type":"session","version":3}\n[1,2]\n');
    assert.equal(inspectPiSessionInteraction(f), "unknown");
    assert.equal(inspectPiSessionInteraction(dir), "unknown");
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------------------------
// Rex client
// ---------------------------------------------------------------------------------------------

test("rex client passes --autostart=false and -S, and parses whoami, session ls, and inspect JSON", async () => {
  const fake = new FakeRex();
  const rex = createRexTabsClient({ rexBin: "/opt/rex", server: "unix:///tmp/agent-tabs-test/server.sock", execFile: fake.exec });
  assert.deepEqual(await rex.whoami(), { instanceId: "instance-1" });
  assert.deepEqual(fake.calls[0], ["--autostart=false", "-S", "unix:///tmp/agent-tabs-test/server.sock", "whoami", "--json"]);
  assert.deepEqual(await rex.listSessions(), []);

  const ensured = await rex.ensureSession("Agent Tabs");
  assert.deepEqual(ensured, { sessionId: fake.sessions[0]!.sessionId, label: "Agent Tabs", created: true });
  const again = await rex.ensureSession("Agent Tabs");
  assert.deepEqual(again, { sessionId: ensured.sessionId, label: "Agent Tabs", created: false });
  assert.equal(fake.sessions.length, 1);
  assert.equal(fake.windows()[0]!.label, "Home");
  assert.equal(fake.windows()[0]!.blocks[0]!.label, "Home", "placeholder pane label must be replaced");

  const opened = await rex.openWindow({
    session: "Agent Tabs",
    windowLabel: "Review 42",
    cwd: "/work",
    command: ["/opt/pi", "--session", "/s/x.jsonl"],
    focus: false,
    env: { PI_REX_NO_RENAME: "1" },
  });
  const newCall = fake.calls.find((c) => c.includes("window") && c.includes("new"))!;
  assert.deepEqual(newCall, [
    "--autostart=false",
    "-S",
    "unix:///tmp/agent-tabs-test/server.sock",
    "window",
    "new",
    "-s",
    "Agent Tabs",
    "Review 42",
    "--cwd=/work",
    "--focus=false",
    "--keep-open",
    "--json",
    "--",
    "env",
    "PI_REX_NO_RENAME=1",
    "/opt/pi",
    "--session",
    "/s/x.jsonl",
  ]);
  const win = fake.windows().find((w) => w.windowId === opened.windowId)!;
  assert.equal(win.blocks[0]!.label, "Review 42");

  const focusedWin = await rex.openWindow({
    session: "Agent Tabs",
    windowLabel: "Focused",
    paneLabel: "Pane",
    cwd: "/",
    command: ["sh"],
    focus: true,
  });
  assert.ok(fake.calls.at(-2)!.includes("--focus=true"));
  assert.deepEqual(fake.calls.at(-1)!.slice(3), ["block", "rename", "-s", "Agent Tabs", focusedWin.blockId, "Pane"]);

  const windows = await rex.listWindows("Agent Tabs");
  assert.deepEqual(
    windows.map((w) => w.label),
    ["Home", "Review 42", "Focused"],
  );
  assert.deepEqual(windows[1]!.blockIds, [opened.blockId]);

  await rex.focusWindow("Agent Tabs", opened.windowId);
  assert.deepEqual(fake.calls.at(-1)!.slice(3), ["window", "focus", "-s", "Agent Tabs", opened.windowId]);
  assert.deepEqual(await rex.inspectBlockProcess("Agent Tabs", opened.blockId), { child: { pid: 4242, name: "pi" } });
  assert.deepEqual(fake.calls.at(-1)!.slice(3), ["block", "call", "-s", "Agent Tabs", "-b", opened.blockId, "process"]);
  await rex.closeWindow("Agent Tabs", opened.windowId);
  assert.deepEqual(fake.calls.at(-1)!.slice(3), ["window", "close", "-s", "Agent Tabs", opened.windowId]);
  assert.equal((await rex.listWindows("Agent Tabs")).length, 2);
});

test("rex client omits -S when no server is configured and rejects unsafe labels, IDs, and env names", async () => {
  const calls: string[][] = [];
  const exec: ExecFileFn = async (_file, args) => {
    calls.push([...args]);
    return { stdout: '{"instance_id":"i"}', stderr: "" };
  };
  const rex = createRexTabsClient({ execFile: exec });
  assert.equal(rex.rexBin, "rex");
  await rex.whoami();
  assert.deepEqual(calls[0], ["--autostart=false", "whoami", "--json"]);
  await assert.rejects(rex.listWindows("--help"));
  await assert.rejects(rex.focusWindow("S", "-x"));
  await assert.rejects(rex.closeWindow("S", "--all"));
  await assert.rejects(rex.closeWindow("S", "window:a b"));
  await assert.rejects(rex.inspectBlockProcess("S", "-b"));
  await assert.rejects(rex.ensureSession("bad\nlabel"));
  await assert.rejects(rex.openWindow({ session: "S", windowLabel: "W", cwd: "/", command: [], focus: false }));
  await assert.rejects(
    rex.openWindow({ session: "S", windowLabel: "W", cwd: "/", command: ["x"], focus: false, env: { "A=B": "1" } }),
  );
  assert.equal(calls.length, 1);
  assert.throws(() => validateLabel("window", "-x"));
});

test("rex JSON parsers accept envelopes and bare arrays and reject non-JSON", async () => {
  assert.deepEqual(parseRexSessionList('[{"session_id":"session:1","label":"A"},{"label":"no id"}]'), [
    { sessionId: "session:1", label: "A" },
  ]);
  assert.deepEqual(parseRexSessionList('{"sessions":[]}'), []);
  assert.deepEqual(parseRexSessionList("{}"), []);
  assert.throws(() => parseRexSessionList("not json"), /expected JSON/);
  assert.deepEqual(
    parseRexSessionWindows(
      JSON.stringify({
        windows: [
          { window_id: "window:1", label: "A", layers: [{ blocks: [{ block_id: "block:1" }, { block_id: "block:2" }] }] },
          { window_id: "window:2", block_ids: ["block:3"] },
          { label: "no id" },
        ],
      }),
    ),
    [
      { windowId: "window:1", label: "A", blockIds: ["block:1", "block:2"] },
      { windowId: "window:2", label: "", blockIds: ["block:3"] },
    ],
  );
  const bad = createRexTabsClient({ execFile: async () => ({ stdout: "{}", stderr: "" }) });
  await assert.rejects(bad.whoami(), /instance_id/);
  await assert.rejects(
    bad.openWindow({ session: "S", windowLabel: "W", cwd: "/", command: ["x"], focus: false }),
    /window_id/,
  );
});

// ---------------------------------------------------------------------------------------------
// State store
// ---------------------------------------------------------------------------------------------

test("state store writes 0700/0600, round-trips, refuses traversal, and rejects malformed state", () => {
  const { dir, cleanup } = tempDir();
  try {
    const stateDir = path.join(dir, "tabs");
    const fresh = loadAgentTabState(stateDir, "Agent Tabs", T0);
    assert.deepEqual(fresh, { schemaVersion: 1, sessionLabel: "Agent Tabs", seededAtMs: T0, records: {} });
    saveAgentTabState(stateDir, fresh);
    assert.equal(statSync(stateDir).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(stateDir, "state.json")).mode & 0o777, 0o600);
    assert.deepEqual(loadAgentTabState(stateDir, "Agent Tabs", T0 + 1), fresh);

    const briefing = writeBriefingFile(stateDir, "../../etc/passwd", "r/1", "# hi");
    assert.ok(briefing.startsWith(path.join(stateDir, "briefings") + path.sep));
    assert.equal(readFileSync(briefing, "utf8"), "# hi");
    assert.equal(statSync(briefing).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(briefing)).mode & 0o777, 0o700);
    assert.notEqual(safeFileStem("a/b"), safeFileStem("a_b"));
    assert.match(safeFileStem("..."), /^[0-9a-f]{10}$/);

    assert.throws(() => resolveInside(stateDir, "../x"));
    assert.throws(() => resolveInside(stateDir, "/etc/passwd"));
    assert.throws(() => resolveInside(stateDir, ""));
    assert.equal(resolveInside(stateDir, "a/b"), path.join(stateDir, "a", "b"));

    writeFileSync(path.join(stateDir, "state.json"), "{nope");
    assert.throws(() => loadAgentTabState(stateDir, "Agent Tabs", T0), /not valid JSON/);
    writeFileSync(path.join(stateDir, "state.json"), '{"schemaVersion":2}');
    assert.throws(() => loadAgentTabState(stateDir, "Agent Tabs", T0), /unsupported/);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------------------------
// End-to-end host runner against the fake Rex and the real Pi adapter (no real pi is launched)
// ---------------------------------------------------------------------------------------------

test("reconcile spawns seeded Pi tabs unfocused in a created sibling session and persists state", async () => {
  const h = setup();
  try {
    const report = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:42"), candidate("pr:7")] });
    assert.equal(report.sessionCreated, true);
    assert.equal(report.restarted, false);
    assert.deepEqual(report.errors, []);
    assert.deepEqual(
      report.actions.map((a) => [a.type, a.itemId]),
      [
        ["spawn", "pr:42"],
        ["spawn", "pr:7"],
      ],
    );
    const windows = h.fake.windows();
    assert.deepEqual(
      windows.map((w) => w.label),
      ["Home", "Review pr:42", "Review pr:7"],
    );
    assert.deepEqual(h.fake.focused, [], "background spawns must not steal focus");

    const state = h.state();
    assert.equal(state.serverInstanceId, "instance-1");
    assert.equal(state.sessionId, h.fake.sessions[0]!.sessionId);
    const rec = state.records["pr:42"]!;
    assert.equal(rec.status, "active");
    assert.equal(rec.harness, "pi");
    assert.equal(rec.windowId, windows[1]!.windowId);
    assert.equal(rec.blockId, windows[1]!.blocks[0]!.blockId);
    assert.ok(rec.sessionRef?.startsWith(path.join(h.opts.stateDir, "sessions") + path.sep));
    assert.equal(statSync(rec.sessionRef!).mode & 0o777, 0o600);
    assert.equal(statSync(path.join(h.opts.stateDir, "sessions")).mode & 0o777, 0o700);
    assert.equal(readFileSync(rec.briefingPath!, "utf8"), candidate("pr:42").briefingMarkdown);
    assert.deepEqual(windows[1]!.command, ["env", "PI_REX_NO_RENAME=1", "/opt/pi", "--session", rec.sessionRef]);
    const seeded = readFileSync(rec.sessionRef!, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(seeded[0].type, "session");
    assert.equal(seeded[0].cwd, "/tmp");
    assert.equal(seeded.at(-1).type, "custom_message");
    assert.equal(seeded.at(-1).content, candidate("pr:42").briefingMarkdown);

    // A second pass with nothing changed is a no-op.
    const calls = h.fake.calls.length;
    const second = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:42"), candidate("pr:7")] });
    assert.deepEqual(second.actions, []);
    assert.equal(h.fake.windows().length, 3);
    assert.ok(h.fake.calls.slice(calls).every((c) => !c.includes("new")));
  } finally {
    h.cleanup();
  }
});

test("server restart resumes the same Pi session files in a recreated session", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:42")] });
    const before = h.state().records["pr:42"]!;
    h.fake.restart();
    h.advance(60_000);
    const report = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:42")] });
    assert.equal(report.restarted, true);
    assert.equal(report.sessionCreated, true);
    assert.deepEqual(
      report.actions.map((a) => a.type),
      ["resume"],
    );
    const after = h.state().records["pr:42"]!;
    assert.equal(after.status, "active");
    assert.equal(after.sessionRef, before.sessionRef);
    assert.notEqual(after.windowId, before.windowId);
    assert.equal(h.state().serverInstanceId, h.fake.instanceId);
    const win = h.fake.windows().find((w) => w.windowId === after.windowId)!;
    assert.deepEqual(win.command, ["env", "PI_REX_NO_RENAME=1", "/opt/pi", "--session", before.sessionRef]);
    assert.equal(win.label, "Review pr:42");
  } finally {
    h.cleanup();
  }
});

test("a manually closed tab is dismissed and only re-opens for a new revision", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:42")] });
    h.fake.userClose(h.state().records["pr:42"]!.windowId!);

    const dismissed = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:42")] });
    assert.deepEqual(
      dismissed.actions.map((a) => a.type),
      ["mark_dismissed"],
    );
    assert.equal(h.state().records["pr:42"]!.status, "dismissed");
    assert.equal(h.fake.windows().length, 1);

    const stillDismissed = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:42")] });
    assert.deepEqual(stillDismissed.actions, []);

    const reopened = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:42", { revision: "r2" })] });
    assert.deepEqual(
      reopened.actions.map((a) => a.type),
      ["spawn"],
    );
    assert.equal(h.state().records["pr:42"]!.revision, "r2");
    assert.equal(h.fake.windows().length, 2);
  } finally {
    h.cleanup();
  }
});

test("retirement closes untouched expired tabs and fails closed on interacted ones", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({
      ...h.opts,
      candidates: [
        candidate("meeting:a", { expiresAtMs: T0 + 1_000 }),
        candidate("meeting:b", { expiresAtMs: T0 + 1_000 }),
      ],
    });
    appendUserMessage(h.state().records["meeting:b"]!.sessionRef!);
    h.advance(5_000);

    const report = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [] });
    assert.deepEqual(
      report.actions.map((a) => [a.type, a.itemId]),
      [
        ["retire", "meeting:a"],
        ["noop", "meeting:b"],
      ],
    );
    const state = h.state();
    assert.equal(state.records["meeting:a"]!.status, "retired");
    assert.equal(state.records["meeting:b"]!.status, "active");
    assert.deepEqual(
      h.fake.windows().map((w) => w.label),
      ["Home", "Review meeting:b"],
    );
  } finally {
    h.cleanup();
  }
});

test("an unreadable session file counts as unknown and is never retired", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("doc:1", { expiresAtMs: T0 + 1 })] });
    writeFileSync(h.state().records["doc:1"]!.sessionRef!, "{garbage");
    h.advance(10);
    const report = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [], retireItemIds: ["doc:1"] });
    assert.deepEqual(report.actions, [{ type: "noop", itemId: "doc:1", reason: "retirement_held", interaction: "unknown" }]);
    assert.equal(h.fake.windows().length, 2);
  } finally {
    h.cleanup();
  }
});

test("a new revision replaces an untouched tab but leaves an interacted one alone", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1"), candidate("pr:2")] });
    const first = h.state();
    appendUserMessage(first.records["pr:2"]!.sessionRef!);

    const report = await reconcileWorkspaceAgentTabs({
      ...h.opts,
      candidates: [candidate("pr:1", { revision: "r2" }), candidate("pr:2", { revision: "r2" })],
    });
    assert.deepEqual(
      report.actions.map((a) => [a.type, a.itemId]),
      [
        ["refresh_briefing", "pr:1"],
        ["noop", "pr:2"],
      ],
    );
    const next = h.state();
    assert.equal(next.records["pr:1"]!.revision, "r2");
    assert.notEqual(next.records["pr:1"]!.sessionRef, first.records["pr:1"]!.sessionRef);
    assert.notEqual(next.records["pr:1"]!.windowId, first.records["pr:1"]!.windowId);
    assert.equal(next.records["pr:2"]!.revision, "r1");
    assert.equal(next.records["pr:2"]!.windowId, first.records["pr:2"]!.windowId);
    assert.ok(!h.fake.windows().some((w) => w.windowId === first.records["pr:1"]!.windowId));
  } finally {
    h.cleanup();
  }
});

test("openWorkspaceAgentTab focuses a live tab or opens one with focus, even before its open time", async () => {
  const h = setup();
  try {
    const opened = await openWorkspaceAgentTab({ ...h.opts, candidate: candidate("prep:1", { opensAtMs: T0 + 3_600_000 }) });
    assert.equal(opened.outcome, "opened");
    assert.deepEqual(h.fake.focused, [opened.windowId]);
    assert.equal(h.state().records["prep:1"]!.windowId, opened.windowId);

    const focused = await openWorkspaceAgentTab({ ...h.opts, candidate: candidate("prep:1", { opensAtMs: T0 + 3_600_000 }) });
    assert.equal(focused.outcome, "focused");
    assert.equal(focused.windowId, opened.windowId);
    assert.equal(h.fake.windows().length, 2, "focusing must not open a duplicate");

    // After a manual close, an explicit open brings the dismissed item back.
    h.fake.userClose(opened.windowId);
    const reopened = await openWorkspaceAgentTab({ ...h.opts, candidate: candidate("prep:1") });
    assert.equal(reopened.outcome, "opened");
    assert.notEqual(reopened.windowId, opened.windowId);
    assert.equal(h.state().records["prep:1"]!.status, "active");
    assert.equal(h.fake.focused.at(-1), reopened.windowId);
  } finally {
    h.cleanup();
  }
});

test("openWorkspaceAgentTab resumes an active record's conversation after a restart", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:42")] });
    const ref = h.state().records["pr:42"]!.sessionRef;
    h.fake.restart();
    const focusCalls = () => h.fake.calls.filter((c) => c.includes("window") && c.includes("focus")).length;
    const result = await openWorkspaceAgentTab({ ...h.opts, candidate: candidate("pr:42") });
    // The reconcile pass resumes the target directly with focus; no separate focus call.
    assert.equal(result.outcome, "opened");
    assert.equal(h.state().records["pr:42"]!.sessionRef, ref);
    assert.equal(h.state().records["pr:42"]!.windowId, result.windowId);
    assert.deepEqual(h.fake.focused, [result.windowId]);
    assert.equal(focusCalls(), 0);
  } finally {
    h.cleanup();
  }
});

test("dry run plans without touching Rex sessions or the state directory", async () => {
  const h = setup();
  try {
    const report = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1")], dryRun: true });
    assert.equal(report.dryRun, true);
    assert.deepEqual(
      report.actions.map((a) => a.type),
      ["spawn"],
    );
    assert.equal(h.fake.sessions.length, 0);
    assert.ok(!existsSync(h.opts.stateDir));
  } finally {
    h.cleanup();
  }
});

test("per-item Rex failures are reported, state is saved, and the next pass recovers", async () => {
  const h = setup();
  try {
    h.fake.failOn = (args) => args.includes("window") && args.includes("new") && args.includes("Review pr:bad");
    const report = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:bad"), candidate("pr:ok")] });
    assert.equal(report.errors.length, 1);
    assert.equal(report.errors[0]!.itemId, "pr:bad");
    const state = h.state();
    assert.equal(state.records["pr:ok"]!.windowId !== undefined, true);
    assert.equal(state.records["pr:bad"]!.windowId, undefined);
    assert.ok(state.records["pr:bad"]!.sessionRef);

    h.fake.failOn = undefined;
    const retry = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:bad"), candidate("pr:ok")] });
    assert.deepEqual(
      retry.actions.map((a) => [a.type, a.itemId]),
      [["resume", "pr:bad"]],
    );
    assert.ok(h.state().records["pr:bad"]!.windowId);
  } finally {
    h.cleanup();
  }
});

test("custom harness adapters plug in, and inspection errors fail closed", async () => {
  const h = setup();
  try {
    const launches: string[] = [];
    const custom: HarnessAdapter = {
      name: "custom",
      async prepareLaunch(ctx) {
        launches.push(ctx.briefingPath);
        assert.ok(ctx.sessionsDir.endsWith(`${path.sep}sessions`));
        return { command: ["custom-agent", "--briefing", ctx.briefingPath] };
      },
      resumeCommand: ({ record }) => (record.sessionRef ? ["custom-agent", "--resume", record.sessionRef] : null),
      async discoverSessionRef({ processInfo }) {
        return `conv-${(processInfo as { child: { pid: number } }).child.pid}`;
      },
      async inspectInteraction() {
        throw new Error("transcript unreadable");
      },
    };
    const opts = { ...h.opts, harness: custom };
    await reconcileWorkspaceAgentTabs({ ...opts, candidates: [candidate("x", { expiresAtMs: T0 + 1 })] });
    const rec = h.state().records.x!;
    assert.equal(rec.harness, "custom");
    assert.equal(rec.sessionRef, "conv-4242");
    assert.equal(launches.length, 1);
    assert.deepEqual(h.fake.windows()[1]!.command, ["custom-agent", "--briefing", launches[0]]);

    h.advance(10);
    const report = await reconcileWorkspaceAgentTabs({ ...opts, candidates: [] });
    assert.deepEqual(report.actions, [{ type: "noop", itemId: "x", reason: "retirement_held", interaction: "unknown" }]);
    assert.deepEqual(
      report.errors.map((e) => e.action),
      ["inspect"],
    );
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------
// Locking, recovery, and edge-case regressions
// ---------------------------------------------------------------------------------------------

test("renaming the sibling session label resumes active tabs instead of dismissing them", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:42")] });
    const before = h.state();
    const report = await reconcileWorkspaceAgentTabs({
      ...h.opts,
      sessionLabel: "Renamed Tabs",
      candidates: [candidate("pr:42")],
    });
    assert.equal(report.restarted, true);
    assert.deepEqual(
      report.actions.map((a) => a.type),
      ["resume"],
    );
    const after = h.state();
    assert.equal(after.sessionLabel, "Renamed Tabs");
    assert.equal(after.records["pr:42"]!.status, "active");
    assert.equal(after.records["pr:42"]!.sessionRef, before.records["pr:42"]!.sessionRef);
    assert.ok(h.fake.windows("Renamed Tabs").some((w) => w.windowId === after.records["pr:42"]!.windowId));
  } finally {
    h.cleanup();
  }
});

test("openWorkspaceAgentTab does not prune other items' dismissed records", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("a")] });
    h.fake.userClose(h.state().records.a!.windowId!);
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("a")] });
    assert.equal(h.state().records.a!.status, "dismissed");

    h.advance(10_000);
    await openWorkspaceAgentTab({ ...h.opts, pruneAfterMs: 1, candidate: candidate("b") });
    assert.equal(h.state().records.a?.status, "dismissed", "single-candidate open must not prune item a");

    const full = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("a"), candidate("b")] });
    assert.deepEqual(full.actions, []);
    assert.equal(h.state().records.a?.status, "dismissed");
  } finally {
    h.cleanup();
  }
});

test("concurrent reconcile passes on one state dir open only one window per item", async () => {
  const h = setup();
  try {
    const [one, two] = await Promise.all([
      reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1")] }),
      reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1")] }),
    ]);
    const spawns = [...one.actions, ...two.actions].filter((a) => a.type === "spawn");
    assert.equal(spawns.length, 1);
    assert.deepEqual(
      h.fake.windows().map((w) => w.label),
      ["Home", "Review pr:1"],
    );
    assert.ok(!existsSync(path.join(h.opts.stateDir, "state.lock")), "lock must be released");
  } finally {
    h.cleanup();
  }
});

test("a stale state.lock from a dead process is reclaimed, and a live one times out", async () => {
  const h = setup();
  try {
    const lockPath = path.join(h.opts.stateDir, "state.lock");
    mkdirSync(h.opts.stateDir, { recursive: true, mode: 0o700 });
    // A PID far above any real pid_max is guaranteed not to exist.
    writeFileSync(lockPath, JSON.stringify({ pid: 2 ** 30, acquiredAtMs: Date.now(), token: "dead" }), { mode: 0o600 });
    const report = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1")] });
    assert.deepEqual(
      report.actions.map((a) => a.type),
      ["spawn"],
    );
    assert.ok(!existsSync(lockPath));

    // Old lock held by a live PID: reclaimed by age.
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, acquiredAtMs: Date.now() - 600_000, token: "old" }));
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1")] });
    assert.ok(!existsSync(lockPath));

    // Fresh lock held by a live PID: waits, then rejects without touching it.
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, acquiredAtMs: Date.now(), token: "live" }));
    await assert.rejects(
      reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1")], lockTimeoutMs: 60 }),
      /locked by pid/,
    );
    assert.match(readFileSync(lockPath, "utf8"), /"live"/);

    // Dry runs never take the lock.
    const dry = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1")], dryRun: true });
    assert.equal(dry.dryRun, true);
  } finally {
    h.cleanup();
  }
});

test("a failed close during retire keeps the record active with its window", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("m:1", { expiresAtMs: T0 + 1 })] });
    const windowId = h.state().records["m:1"]!.windowId!;
    h.advance(10);
    h.fake.failOn = (args) => args.includes("window") && args.includes("close");
    const report = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [] });
    assert.deepEqual(
      report.actions.map((a) => a.type),
      ["retire"],
    );
    assert.deepEqual(
      report.errors.map((e) => [e.itemId, e.action]),
      [["m:1", "retire"]],
    );
    const rec = h.state().records["m:1"]!;
    assert.equal(rec.status, "active");
    assert.equal(rec.windowId, windowId);

    h.fake.failOn = undefined;
    const retry = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [] });
    assert.deepEqual(
      retry.actions.map((a) => a.type),
      ["retire"],
    );
    assert.equal(h.state().records["m:1"]!.status, "retired");
  } finally {
    h.cleanup();
  }
});

test("openWindow keeps the created window when the pane rename fails", async () => {
  const fake = new FakeRex();
  fake.failOn = (args) => args.includes("block") && args.includes("rename");
  const rex = createRexTabsClient({ rexBin: "/opt/rex", execFile: fake.exec });
  const ensured = await rex.ensureSession("Agent Tabs");
  assert.equal(ensured.created, true);
  const opened = await rex.openWindow({ session: "Agent Tabs", windowLabel: "W", cwd: "/", command: ["sh"], focus: false });
  assert.match(opened.windowId, /^window:/);
  assert.match(opened.blockId, /^block:/);
  assert.equal(fake.windows().length, 2);
});

test("openWorkspaceAgentTab opens a new item with focus in one step, then focuses it", async () => {
  const h = setup();
  try {
    const focusCalls = () => h.fake.calls.filter((c) => c.includes("window") && c.includes("focus")).length;
    const opened = await openWorkspaceAgentTab({ ...h.opts, candidate: candidate("pr:9") });
    assert.equal(opened.outcome, "opened");
    const newCalls = h.fake.calls.filter((c) => c.includes("window") && c.includes("new"));
    assert.equal(newCalls.length, 1);
    assert.ok(newCalls[0]!.includes("--focus=true"));
    assert.equal(focusCalls(), 0);
    assert.deepEqual(
      opened.report.actions.map((a) => a.type),
      ["spawn"],
    );

    const again = await openWorkspaceAgentTab({ ...h.opts, candidate: candidate("pr:9") });
    assert.equal(again.outcome, "focused");
    assert.equal(again.windowId, opened.windowId);
    assert.equal(focusCalls(), 1);
  } finally {
    h.cleanup();
  }
});

test("prototype-named item IDs survive the host runner and persisted state", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("toString"), candidate("__proto__")] });
    const state = h.state();
    assert.ok(Object.hasOwn(state.records, "toString"));
    assert.ok(Object.hasOwn(state.records, "__proto__"));
    const again = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("toString"), candidate("__proto__")] });
    assert.deepEqual(again.actions, []);
    assert.equal(h.fake.windows().length, 3);
  } finally {
    h.cleanup();
  }
});

test("openWindow and ensureSession run commands through the login environment with literal argv", async () => {
  const fake = new FakeRex();
  const rex = createRexTabsClient({ rexBin: "/opt/rex", execFile: fake.exec });
  await rex.ensureSession("Agent Tabs", { windowLabel: "Home", command: ["sh", "-c", "echo $HOME"] });
  await rex.openWindow({ session: "Agent Tabs", windowLabel: "W", cwd: "/", command: ["pi", "a b"], focus: false });
  for (const call of fake.calls.filter((c) => c.includes("new"))) {
    assert.ok(!call.includes("--shell=none"), `unexpected --shell=none in ${call.join(" ")}`);
    assert.ok(call.includes("--keep-open"));
    assert.ok(call.includes("--"));
  }
  assert.deepEqual(fake.calls.find((c) => c.includes("window") && c.includes("new"))!.slice(-3), ["--", "pi", "a b"]);
});

test("ensureSession rejects an invalid pane label before creating anything", async () => {
  const fake = new FakeRex();
  const rex = createRexTabsClient({ rexBin: "/opt/rex", execFile: fake.exec });
  await assert.rejects(rex.ensureSession("Tabs", { windowLabel: "Home", paneLabel: "-bad" }), /must not start with "-"/);
  assert.equal(fake.calls.filter((c) => c.includes("session") && c.includes("new")).length, 0);
  assert.equal(fake.sessions.length, 0);
});

test("stale-lock reclaim never removes a live holder's lock or leaves the reclaim gate behind", async () => {
  const h = setup();
  try {
    mkdirSync(h.opts.stateDir, { recursive: true, mode: 0o700 });
    const lockPath = path.join(h.opts.stateDir, "state.lock");
    const gatePath = `${lockPath}.reclaim`;
    const deadRaw = JSON.stringify({ pid: 2 ** 30, acquiredAtMs: Date.now(), token: "dead" });
    const liveRaw = JSON.stringify({ pid: process.pid, acquiredAtMs: Date.now(), token: "live" });

    // The stale lock was already replaced by a live holder: the reclaimer must leave it alone.
    writeFileSync(lockPath, liveRaw);
    assert.equal(reclaimStaleStateLock(h.opts.stateDir, deadRaw), false);
    assert.equal(readFileSync(lockPath, "utf8"), liveRaw);
    assert.ok(!existsSync(gatePath));

    // Same content but no longer stale (live PID, fresh): left alone.
    assert.equal(reclaimStaleStateLock(h.opts.stateDir, liveRaw), false);
    assert.equal(readFileSync(lockPath, "utf8"), liveRaw);

    // Another live reclaimer holds the gate: back off without touching either file.
    writeFileSync(lockPath, deadRaw);
    writeFileSync(gatePath, JSON.stringify({ pid: process.pid, acquiredAtMs: Date.now() }));
    assert.equal(reclaimStaleStateLock(h.opts.stateDir, deadRaw), false);
    assert.equal(readFileSync(lockPath, "utf8"), deadRaw);
    assert.ok(existsSync(gatePath));

    // A gate left by a dead reclaimer is cleared, and the next attempt reclaims the stale lock.
    writeFileSync(gatePath, JSON.stringify({ pid: 2 ** 30, acquiredAtMs: Date.now() }));
    assert.equal(reclaimStaleStateLock(h.opts.stateDir, deadRaw), false);
    assert.ok(!existsSync(gatePath));
    assert.equal(reclaimStaleStateLock(h.opts.stateDir, deadRaw), true);
    assert.ok(!existsSync(lockPath));
    assert.ok(!existsSync(gatePath));

    // Several concurrent passes racing to reclaim one stale lock still open exactly one window.
    writeFileSync(lockPath, deadRaw);
    const reports = await Promise.all(
      [1, 2, 3].map(() => reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1")] })),
    );
    assert.equal(reports.flatMap((r) => r.actions).filter((a) => a.type === "spawn").length, 1);
    assert.deepEqual(
      h.fake.windows().map((w) => w.label),
      ["Home", "Review pr:1"],
    );
    assert.ok(!existsSync(lockPath));
    assert.ok(!existsSync(gatePath));
  } finally {
    h.cleanup();
  }
});

test("a failed close during refresh_briefing keeps the previous tab and opens no second window", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1")] });
    const before = h.state().records["pr:1"]!;
    h.fake.failOn = (args) => args.includes("window") && args.includes("close");
    const report = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1", { revision: "r2" })] });
    assert.deepEqual(
      report.actions.map((a) => a.type),
      ["refresh_briefing"],
    );
    assert.deepEqual(
      report.errors.map((e) => [e.itemId, e.action]),
      [["pr:1", "refresh_briefing"]],
    );
    assert.equal(h.fake.calls.filter((c) => c.includes("window") && c.includes("new")).length, 1);
    const after = h.state().records["pr:1"]!;
    assert.equal(after.status, "active");
    assert.equal(after.revision, "r1");
    assert.equal(after.windowId, before.windowId);
    assert.equal(after.sessionRef, before.sessionRef);

    h.fake.failOn = undefined;
    const retry = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1", { revision: "r2" })] });
    assert.deepEqual(
      retry.actions.map((a) => a.type),
      ["refresh_briefing"],
    );
    assert.equal(h.state().records["pr:1"]!.revision, "r2");
  } finally {
    h.cleanup();
  }
});

test("a dry run predicts restart and resume when the sibling session is gone on the same server", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1")] });
    h.fake.sessions = []; // the sibling session was closed; the server (instance ID) is unchanged
    const dry = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1")], dryRun: true });
    assert.equal(dry.restarted, true);
    assert.deepEqual(
      dry.actions.map((a) => a.type),
      ["resume"],
    );
    assert.equal(dry.state.sessionId, undefined);
    assert.equal(h.fake.sessions.length, 0, "dry run must not recreate the session");

    const real = await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1")] });
    assert.equal(real.restarted, true);
    assert.deepEqual(
      real.actions.map((a) => a.type),
      dry.actions.map((a) => a.type),
    );
    assert.equal(h.state().records["pr:1"]!.status, "active");
    assert.equal(h.state().sessionId, h.fake.sessions[0]!.sessionId);
  } finally {
    h.cleanup();
  }
});

test("a resume fallback launch carries the new revision instead of the stale record", async () => {
  const h = setup();
  try {
    let interaction: "untouched" | "interacted" = "untouched";
    const noResume: HarnessAdapter = {
      name: "no-resume",
      async prepareLaunch(ctx) {
        return { command: ["agent", "--briefing", ctx.briefingPath], sessionRef: `conv-${ctx.title}` };
      },
      resumeCommand: () => null,
      async inspectInteraction() {
        return interaction;
      },
    };
    const opts = { ...h.opts, harness: noResume };
    await reconcileWorkspaceAgentTabs({ ...opts, candidates: [candidate("pr:1")] });
    interaction = "interacted";
    h.fake.restart();
    const next = candidate("pr:1", { revision: "r2", title: "Review pr:1 again", tabLabel: "Again pr:1", cwd: "/var" });
    const report = await reconcileWorkspaceAgentTabs({ ...opts, candidates: [next] });
    assert.deepEqual(
      report.actions.map((a) => a.type),
      ["noop", "resume"],
    );
    const rec = h.state().records["pr:1"]!;
    assert.equal(rec.revision, "r2");
    assert.equal(rec.title, "Review pr:1 again");
    assert.equal(rec.tabLabel, "Again pr:1");
    assert.equal(rec.cwd, "/var");
    assert.equal(rec.sessionRef, "conv-Review pr:1 again");
    assert.equal(h.fake.windows().find((w) => w.windowId === rec.windowId)?.label, "Again pr:1");

    interaction = "untouched";
    const settled = await reconcileWorkspaceAgentTabs({ ...opts, candidates: [next] });
    assert.deepEqual(settled.actions, []);
  } finally {
    h.cleanup();
  }
});

test("re-opening a dismissed tab of the same revision resumes the operator's conversation", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:5")] });
    const original = h.state().records["pr:5"]!;
    appendUserMessage(original.sessionRef!);
    h.fake.userClose(original.windowId!);
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:5")] });
    assert.equal(h.state().records["pr:5"]!.status, "dismissed");

    const result = await openWorkspaceAgentTab({ ...h.opts, candidate: candidate("pr:5") });
    assert.equal(result.outcome, "opened");
    const rec = h.state().records["pr:5"]!;
    assert.equal(rec.status, "active");
    assert.equal(rec.sessionRef, original.sessionRef);
    assert.equal(rec.windowId, result.windowId);
    const win = h.fake.windows().find((w) => w.windowId === result.windowId)!;
    assert.deepEqual(win.command, ["env", "PI_REX_NO_RENAME=1", "/opt/pi", "--session", original.sessionRef]);
    assert.ok(readFileSync(original.sessionRef!, "utf8").includes('"role":"user"'), "conversation kept");
    assert.equal(h.fake.focused.at(-1), result.windowId);
  } finally {
    h.cleanup();
  }
});

test("re-opening a held interacted tab when focus fails resumes its older-revision conversation", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:6")] });
    const original = h.state().records["pr:6"]!;
    appendUserMessage(original.sessionRef!);

    let focusFailures = 0;
    h.fake.failOn = (args) => {
      if (args.includes("window") && args.includes("focus") && focusFailures === 0) {
        focusFailures += 1;
        return true;
      }
      return false;
    };
    const result = await openWorkspaceAgentTab({ ...h.opts, candidate: candidate("pr:6", { revision: "r2" }) });
    assert.equal(focusFailures, 1);
    assert.equal(result.outcome, "opened");
    assert.deepEqual(
      result.report.actions.map((a) => a.type),
      ["noop"],
    );
    const rec = h.state().records["pr:6"]!;
    assert.equal(rec.status, "active");
    assert.equal(rec.revision, "r1");
    assert.equal(rec.sessionRef, original.sessionRef);
    assert.equal(rec.windowId, result.windowId);
    const win = h.fake.windows().find((w) => w.windowId === result.windowId)!;
    assert.deepEqual(win.command, ["env", "PI_REX_NO_RENAME=1", "/opt/pi", "--session", original.sessionRef]);
  } finally {
    h.cleanup();
  }
});

test("re-opening a retired tab or a dismissed older revision starts a fresh conversation", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("m:1", { expiresAtMs: T0 + 1 })] });
    const retiredRef = h.state().records["m:1"]!.sessionRef;
    h.advance(10);
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [] });
    assert.equal(h.state().records["m:1"]!.status, "retired");
    await openWorkspaceAgentTab({ ...h.opts, candidate: candidate("m:1") });
    assert.notEqual(h.state().records["m:1"]!.sessionRef, retiredRef);

    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:7")] });
    const oldRef = h.state().records["pr:7"]!.sessionRef;
    h.fake.userClose(h.state().records["pr:7"]!.windowId!);
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [] });
    assert.equal(h.state().records["pr:7"]!.status, "dismissed");
    // A newer revision re-opens in the reconcile pass itself, as a fresh seeded conversation.
    const result = await openWorkspaceAgentTab({ ...h.opts, candidate: candidate("pr:7", { revision: "r2" }) });
    assert.equal(result.outcome, "opened");
    const rec = h.state().records["pr:7"]!;
    assert.equal(rec.revision, "r2");
    assert.notEqual(rec.sessionRef, oldRef);
  } finally {
    h.cleanup();
  }
});

test("an unreadable state.lock (a directory) times out promptly instead of spinning", async () => {
  const h = setup();
  try {
    mkdirSync(path.join(h.opts.stateDir, "state.lock"), { recursive: true });
    const started = Date.now();
    await assert.rejects(
      reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1")], lockTimeoutMs: 120 }),
      /locked by pid unknown/,
    );
    assert.ok(Date.now() - started < 3_000, "must reject soon after the lock timeout");
    assert.equal(h.fake.sessions.length, 0, "nothing may run without the lock");
  } finally {
    h.cleanup();
  }
});

test("an unreadable state.lock (mode 000) times out promptly instead of spinning", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root can read mode-000 files");
    return;
  }
  const h = setup();
  const lockPath = path.join(h.opts.stateDir, "state.lock");
  try {
    mkdirSync(h.opts.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, acquiredAtMs: Date.now() }), { mode: 0o000 });
    chmodSync(lockPath, 0o000);
    const started = Date.now();
    await assert.rejects(
      reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:1")], lockTimeoutMs: 120 }),
      /locked by pid unknown/,
    );
    assert.ok(Date.now() - started < 3_000, "must reject soon after the lock timeout");
    assert.equal(h.fake.sessions.length, 0);
  } finally {
    try {
      chmodSync(lockPath, 0o600);
    } catch {
      // already gone
    }
    h.cleanup();
  }
});

test("openWorkspaceAgentTab does not retry an open that already failed in its pass", async () => {
  const h = setup();
  try {
    h.fake.failOn = (args) => args.includes("window") && args.includes("new");
    await assert.rejects(
      openWorkspaceAgentTab({ ...h.opts, candidate: candidate("pr:3") }),
      /could not open pr:3: fake rex failure/,
    );
    assert.equal(h.fake.calls.filter((c) => c.includes("window") && c.includes("new")).length, 1);
    assert.ok(!existsSync(path.join(h.opts.stateDir, "state.lock")), "lock must be released");

    // The seeded conversation is kept, so the next open resumes it.
    const kept = h.state().records["pr:3"]!;
    assert.equal(kept.windowId, undefined);
    assert.ok(kept.sessionRef);
    h.fake.failOn = undefined;
    const result = await openWorkspaceAgentTab({ ...h.opts, candidate: candidate("pr:3") });
    assert.equal(result.outcome, "opened");
    assert.equal(h.state().records["pr:3"]!.sessionRef, kept.sessionRef);
  } finally {
    h.cleanup();
  }
});

test("a failed briefing refresh during open still focuses the previous live tab", async () => {
  const h = setup();
  try {
    await reconcileWorkspaceAgentTabs({ ...h.opts, candidates: [candidate("pr:4")] });
    const before = h.state().records["pr:4"]!;
    h.fake.failOn = (args) => args.includes("window") && args.includes("close");
    const result = await openWorkspaceAgentTab({ ...h.opts, candidate: candidate("pr:4", { revision: "r2" }) });
    assert.equal(result.outcome, "focused");
    assert.equal(result.windowId, before.windowId);
    assert.equal(h.fake.calls.filter((c) => c.includes("window") && c.includes("new")).length, 1);
  } finally {
    h.cleanup();
  }
});
