import { execFile as nodeExecFile } from "node:child_process";
import type { LiveWindowInfo } from "@agent-workspace-kit/core";
import { validateLabel } from "./labels.ts";

/** Result of running one CLI command. */
export interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Injectable process runner. Must reject when the command exits non-zero. Tests pass a fake so no
 * real `rex` binary is ever touched.
 */
export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number },
) => Promise<ExecResult>;

export interface RexTabsClientOptions {
  /** Path to the `rex` binary (default `rex` on PATH). */
  readonly rexBin?: string;
  /** Rex server address or host label passed as `-S <server>`; omit to use Rex's default. */
  readonly server?: string;
  readonly execFile?: ExecFileFn;
  readonly env?: NodeJS.ProcessEnv;
  /** Per-command timeout (default 15 s). */
  readonly timeoutMs?: number;
}

export interface RexWhoami {
  readonly instanceId: string;
}

export interface RexSessionSummary {
  readonly sessionId: string;
  readonly label: string;
}

export interface OpenWindowOptions {
  readonly session: string;
  readonly windowLabel: string;
  /** Label for the window's terminal pane (defaults to `windowLabel`, replacing Rex's `shell`). */
  readonly paneLabel?: string;
  readonly cwd: string;
  readonly command: readonly string[];
  readonly focus: boolean;
  /** Extra environment for the command, applied through `env NAME=VALUE ... command`. */
  readonly env?: Record<string, string>;
}

export interface OpenedWindow {
  readonly windowId: string;
  readonly blockId: string;
}

export interface EnsuredSession {
  readonly sessionId: string;
  readonly label: string;
  readonly created: boolean;
}

export interface InitialWindowOptions {
  readonly windowLabel: string;
  readonly paneLabel?: string;
  readonly cwd?: string;
  readonly command?: readonly string[];
}

export interface RexTabsClient {
  readonly rexBin: string;
  readonly server?: string;
  whoami(): Promise<RexWhoami>;
  listSessions(): Promise<RexSessionSummary[]>;
  ensureSession(sessionLabel: string, initialWindow?: InitialWindowOptions): Promise<EnsuredSession>;
  listWindows(session: string): Promise<LiveWindowInfo[]>;
  openWindow(options: OpenWindowOptions): Promise<OpenedWindow>;
  focusWindow(session: string, windowIdOrLabel: string): Promise<void>;
  closeWindow(session: string, windowId: string): Promise<void>;
  inspectBlockProcess(session: string, blockId: string): Promise<unknown>;
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REX_ID_RE = /^[A-Za-z0-9_.:-]+$/;

export const defaultExecFile: ExecFileFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    nodeExecFile(
      file,
      [...args],
      {
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr ?? "").trim();
          reject(new Error(detail ? `${error.message}: ${detail}` : error.message));
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

function parseJson(stdout: string, what: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`rex ${what}: expected JSON output`);
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Validate a Rex object ID (`window:...`, `block:...`) so it can never be read as a flag. */
export function validateRexId(kind: string, raw: string): string {
  if (!REX_ID_RE.test(raw) || raw.startsWith("-")) {
    throw new Error(`Invalid Rex ${kind} ID ${JSON.stringify(raw)}`);
  }
  return raw;
}

/** Parse `rex session ls --json` (envelope `{ sessions: [...] }` or a bare array). */
export function parseRexSessionList(stdout: string): RexSessionSummary[] {
  const parsed = parseJson(stdout, "session ls");
  const list = Array.isArray(parsed) ? parsed : asRecord(parsed)?.sessions;
  if (!Array.isArray(list)) return [];
  const sessions: RexSessionSummary[] = [];
  for (const item of list) {
    const rec = asRecord(item);
    const sessionId = str(rec?.session_id) ?? str(rec?.id);
    const label = str(rec?.label);
    if (sessionId !== undefined && label !== undefined) sessions.push({ sessionId, label });
  }
  return sessions;
}

function collectBlockIds(node: unknown, out: string[]): void {
  const rec = asRecord(node);
  if (!rec) return;
  const blocks = rec.blocks;
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      const id = str(asRecord(block)?.block_id);
      if (id !== undefined && !out.includes(id)) out.push(id);
    }
  }
}

/** Parse `rex session inspect <session> --json` into live window summaries. */
export function parseRexSessionWindows(stdout: string): LiveWindowInfo[] {
  const parsed = asRecord(parseJson(stdout, "session inspect"));
  const windows = parsed?.windows;
  if (!Array.isArray(windows)) return [];
  const result: LiveWindowInfo[] = [];
  for (const item of windows) {
    const win = asRecord(item);
    const windowId = str(win?.window_id);
    if (windowId === undefined) continue;
    const blockIds: string[] = [];
    if (Array.isArray(win?.layers)) {
      for (const layer of win.layers) collectBlockIds(layer, blockIds);
    }
    if (Array.isArray(win?.block_ids)) {
      for (const id of win.block_ids) {
        if (typeof id === "string" && !blockIds.includes(id)) blockIds.push(id);
      }
    }
    result.push({ windowId, label: str(win?.label) ?? "", blockIds });
  }
  return result;
}

function parseOpenedWindow(value: unknown, what: string): OpenedWindow {
  const rec = asRecord(value);
  const windowId = str(rec?.window_id);
  const blockIds = rec?.block_ids;
  const blockId = Array.isArray(blockIds) ? str(blockIds[0]) : undefined;
  if (windowId === undefined || blockId === undefined) {
    throw new Error(`rex ${what}: response is missing window_id or block_ids`);
  }
  return { windowId, blockId };
}

function envPrefix(env: Record<string, string> | undefined): string[] {
  if (!env) return [];
  const names = Object.keys(env).sort();
  if (names.length === 0) return [];
  const pairs = names.map((name) => {
    if (!ENV_NAME_RE.test(name)) throw new Error(`Invalid environment variable name ${JSON.stringify(name)}`);
    return `${name}=${env[name]}`;
  });
  return ["env", ...pairs];
}

/**
 * Create a structured Rex client. Every command passes `--autostart=false` so a missing server is
 * reported instead of silently started, and `-S <server>` when a server is configured.
 */
export function createRexTabsClient(options: RexTabsClientOptions = {}): RexTabsClient {
  const rexBin = options.rexBin ?? "rex";
  const server = options.server?.trim() || undefined;
  const exec = options.execFile ?? defaultExecFile;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const prefix = ["--autostart=false", ...(server ? ["-S", server] : [])];

  const rex = async (args: readonly string[]): Promise<string> => {
    const { stdout } = await exec(rexBin, [...prefix, ...args], {
      ...(options.env ? { env: options.env } : {}),
      timeoutMs,
    });
    return stdout;
  };

  // The window or session already exists when this runs; a cosmetic rename failure must never
  // discard its IDs (that would open a duplicate on the next pass).
  const renameBestEffort = async (session: string, blockId: string, paneLabel: string): Promise<void> => {
    try {
      await rex(["block", "rename", "-s", session, blockId, paneLabel]);
    } catch {
      // window/session already created
    }
  };

  const client: RexTabsClient = {
    rexBin,
    ...(server ? { server } : {}),

    async whoami() {
      const rec = asRecord(parseJson(await rex(["whoami", "--json"]), "whoami"));
      const instanceId = str(rec?.instance_id);
      if (instanceId === undefined) throw new Error("rex whoami: response is missing instance_id");
      return { instanceId };
    },

    async listSessions() {
      return parseRexSessionList(await rex(["session", "ls", "--json"]));
    },

    async ensureSession(sessionLabel, initialWindow) {
      const label = validateLabel("session", sessionLabel);
      const existing = (await client.listSessions()).find((s) => s.label === label);
      if (existing) return { ...existing, created: false };

      const windowLabel = validateLabel("window", initialWindow?.windowLabel ?? "Home");
      const args = ["session", "new", label, "--window", windowLabel, "--json"];
      if (initialWindow?.cwd) args.push(`--cwd=${initialWindow.cwd}`);
      if (initialWindow?.command && initialWindow.command.length > 0) {
        args.push("--keep-open", "--shell=none", "--", ...initialWindow.command);
      }
      const rec = asRecord(parseJson(await rex(args), "session new"));
      const sessionId = str(rec?.session_id);
      if (sessionId === undefined) throw new Error("rex session new: response is missing session_id");
      const first = Array.isArray(rec?.initial_windows) ? asRecord(rec.initial_windows[0]) : undefined;
      const firstBlock = Array.isArray(first?.block_ids) ? str(first.block_ids[0]) : undefined;
      if (firstBlock !== undefined) {
        const paneLabel = validateLabel("window", initialWindow?.paneLabel ?? windowLabel);
        await renameBestEffort(label, firstBlock, paneLabel);
      }
      return { sessionId, label, created: true };
    },

    async listWindows(session) {
      const label = validateLabel("session", session);
      return parseRexSessionWindows(await rex(["session", "inspect", label, "--json"]));
    },

    async openWindow(opts) {
      if (opts.command.length === 0) throw new Error("openWindow requires a non-empty command");
      const session = validateLabel("session", opts.session);
      const windowLabel = validateLabel("window", opts.windowLabel);
      const paneLabel = validateLabel("window", opts.paneLabel ?? windowLabel);
      const args = [
        "window",
        "new",
        "-s",
        session,
        windowLabel,
        `--cwd=${opts.cwd}`,
        `--focus=${opts.focus ? "true" : "false"}`,
        "--keep-open",
        "--shell=none",
        "--json",
        "--",
        ...envPrefix(opts.env),
        ...opts.command,
      ];
      const opened = parseOpenedWindow(parseJson(await rex(args), "window new"), "window new");
      // Rex labels a new terminal pane `shell`; give it a meaningful label.
      await renameBestEffort(session, opened.blockId, paneLabel);
      return opened;
    },

    async focusWindow(session, windowIdOrLabel) {
      const label = validateLabel("session", session);
      const target = validateLabel("window", windowIdOrLabel);
      await rex(["window", "focus", "-s", label, target]);
    },

    async closeWindow(session, windowId) {
      const label = validateLabel("session", session);
      await rex(["window", "close", "-s", label, validateRexId("window", windowId)]);
    },

    async inspectBlockProcess(session, blockId) {
      const label = validateLabel("session", session);
      const out = await rex(["block", "call", "-s", label, "-b", validateRexId("block", blockId), "process"]);
      return parseJson(out, "block call process");
    },
  };
  return client;
}
