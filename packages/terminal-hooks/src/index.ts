import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type SessionBackend = "rex" | "herdr" | "plain";
export type BackendSelection = SessionBackend | "auto";
export type SessionAction = "launch" | "attach" | "status" | "resume";

export interface SessionOptions {
  readonly backend?: BackendSelection;
  readonly session?: string;
  readonly window?: string;
  readonly cwd?: string;
  readonly server?: string;
  readonly command?: readonly string[];
  readonly printOnly?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

export interface SessionCommandPlan {
  readonly backend: SessionBackend;
  readonly action: SessionAction;
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly displayCommand: string;
}

export interface SessionExecutionResult {
  readonly backend: SessionBackend;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly displayCommand: string;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HOOK_SCRIPT_PATH = path.resolve(HERE, "../bin/agent-session.sh");

function isExecutable(candidate: string): boolean {
  try {
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(binary: string, env: NodeJS.ProcessEnv): string | undefined {
  const pathVar = env.PATH;
  if (!pathVar) return undefined;
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binary);
    if (isExecutable(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function discoverRexBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.REX_BIN && isExecutable(env.REX_BIN)) {
    return env.REX_BIN;
  }
  const onPath = findOnPath("rex", env);
  if (onPath) return onPath;
  if (env.REX_BIN_DIR) {
    const inDir = path.join(env.REX_BIN_DIR, "rex");
    if (isExecutable(inDir)) return inDir;
  }
  if (env.HOME) {
    const appPath = path.join(
      env.HOME,
      "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex",
    );
    if (isExecutable(appPath)) return appPath;
  }
  return undefined;
}

export function discoverHerdrBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.HERDR_BIN && isExecutable(env.HERDR_BIN)) {
    return env.HERDR_BIN;
  }
  return findOnPath("herdr", env);
}

/**
 * Resolve the effective terminal session backend (`rex`, `herdr`, or `plain`).
 *
 * Precedence:
 * 1. Explicit `options.backend` (if not `"auto"`),
 * 2. `AGENT_SESSION_BACKEND` env var (if not `"auto"`),
 * 3. Active terminal environment (`TERM_PROGRAM=rex` / `REX_SERVER`, then `TERM_PROGRAM=herdr` / `HERDR_SESSION`),
 * 4. Installed CLI auto-detection (`rex` -> `herdr`),
 * 5. Graceful fallback to `plain`.
 */
export function resolveBackend(
  options: Pick<SessionOptions, "backend" | "env"> = {},
): SessionBackend {
  const env = options.env ?? process.env;
  const raw = (options.backend ?? env.AGENT_SESSION_BACKEND ?? "auto").trim().toLowerCase();

  if (raw === "rex" || raw === "herdr" || raw === "plain") {
    return raw;
  }
  if (raw !== "" && raw !== "auto") {
    throw new Error(`Unsupported session backend "${raw}" (expected rex, herdr, plain, or auto)`);
  }

  const rexBin = discoverRexBinary(env);
  const herdrBin = discoverHerdrBinary(env);

  if ((env.TERM_PROGRAM === "rex" || Boolean(env.REX_SERVER)) && rexBin) {
    return "rex";
  }
  if ((env.TERM_PROGRAM === "herdr" || Boolean(env.HERDR_SESSION)) && herdrBin) {
    return "herdr";
  }
  if (rexBin) return "rex";
  if (herdrBin) return "herdr";
  return "plain";
}

export function shellQuote(token: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(token)) {
    return token;
  }
  return `'${token.replace(/'/g, `'\\''`)}'`;
}

export function formatShellCommand(parts: readonly string[], cwd?: string): string {
  const cmd = parts.map(shellQuote).join(" ");
  return cwd ? `cd ${shellQuote(cwd)} && ${cmd}` : cmd;
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Validate a session label or window title against flag injection (leading `-`) and
 * control/newline characters before passing it to any terminal multiplexer CLI.
 */
export function validateLabel(kind: "session" | "window", raw: string): string {
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error(`Invalid ${kind} label: must not contain control characters or newlines`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`Invalid ${kind} label: must not be empty`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid ${kind} label "${trimmed}": must not start with "-"`);
  }
  return trimmed;
}

/**
 * Plan the concrete invocation for a session action without leaking multiplexer flags
 * into workspace core or polling callers.
 */
export function planSessionCommand(
  action: SessionAction,
  options: SessionOptions = {},
): SessionCommandPlan {
  const env = options.env ?? process.env;
  const backend = resolveBackend({ backend: options.backend, env });
  const session =
    options.session !== undefined ? validateLabel("session", options.session) : "workspace";
  const windowName =
    options.window !== undefined ? validateLabel("window", options.window) : undefined;
  const cwd = options.cwd?.trim() || undefined;
  const server = options.server?.trim() || env.REX_SERVER?.trim() || undefined;
  const command = options.command ? [...options.command] : [];

  if (backend === "rex") {
    const rex = discoverRexBinary(env) ?? "rex";
    const prefix = server ? ["-S", server] : [];
    let args: string[];
    switch (action) {
      case "launch": {
        args = [...prefix, "session", "new", session];
        if (windowName) args.push("--window", windowName);
        if (cwd) args.push("-c", cwd);
        if (command.length > 0) args.push("--", ...command);
        break;
      }
      case "attach": {
        args = windowName
          ? [...prefix, "window", "focus", "-s", session, windowName]
          : [...prefix, "focus", "-s", session, "1"];
        break;
      }
      case "status": {
        args = [...prefix, "session", "ls"];
        break;
      }
      case "resume": {
        if (command.length > 0) {
          args = [...prefix, "session", "new", session];
          if (windowName) args.push("--window", windowName);
          if (cwd) args.push("-c", cwd);
          args.push("--", ...command);
        } else if (windowName) {
          args = [...prefix, "window", "focus", "-s", session, windowName];
        } else {
          args = [...prefix, "focus", "-s", session, "1"];
        }
        break;
      }
    }
    return {
      backend,
      action,
      program: rex,
      args,
      displayCommand: formatShellCommand([rex, ...args]),
    };
  }

  if (backend === "herdr") {
    const herdr = discoverHerdrBinary(env) ?? "herdr";
    let args: string[];
    switch (action) {
      case "launch": {
        args = ["tab", "create", "--workspace", session];
        if (windowName) args.push("--title", windowName);
        if (cwd) args.push("--cwd", cwd);
        if (command.length > 0) args.push("--", ...command);
        break;
      }
      case "attach": {
        args = windowName
          ? ["tab", "focus", windowName, "--workspace", session]
          : ["workspace", "focus", session];
        break;
      }
      case "status": {
        args = ["status"];
        break;
      }
      case "resume": {
        if (command.length > 0) {
          args = ["tab", "create", "--workspace", session];
          if (windowName) args.push("--title", windowName);
          if (cwd) args.push("--cwd", cwd);
          args.push("--", ...command);
        } else if (windowName) {
          args = ["tab", "focus", windowName, "--workspace", session];
        } else {
          args = ["workspace", "focus", session];
        }
        break;
      }
    }
    return {
      backend,
      action,
      program: herdr,
      args,
      displayCommand: formatShellCommand([herdr, ...args]),
    };
  }

  // Plain terminal fallback: never assumes Rex or Herdr is installed.
  const effectiveCmd = command.length > 0 ? command : [env.SHELL || "/bin/sh"];
  return {
    backend: "plain",
    action,
    program: effectiveCmd[0]!,
    args: effectiveCmd.slice(1),
    cwd,
    displayCommand: formatShellCommand(effectiveCmd, cwd),
  };
}

/**
 * Produce a clean human-runnable resume command for notifications, logs, or UI copy.
 */
export function formatResumeCommand(options: SessionOptions): string {
  return planSessionCommand("resume", options).displayCommand;
}

/**
 * Execute a session action via the portable `bin/agent-session.sh` wrapper.
 */
export function runSessionHook(
  action: SessionAction,
  options: SessionOptions = {},
): SessionExecutionResult {
  const env = options.env ?? process.env;
  const backend = resolveBackend({ backend: options.backend, env });
  const session =
    options.session !== undefined ? validateLabel("session", options.session) : undefined;
  const windowName =
    options.window !== undefined ? validateLabel("window", options.window) : undefined;
  const scriptArgs: string[] = [];

  if (options.backend) {
    scriptArgs.push("--backend", options.backend);
  }
  scriptArgs.push(action);
  if (session !== undefined) {
    scriptArgs.push("--session", session);
  }
  if (windowName !== undefined) {
    scriptArgs.push("--window", windowName);
  }
  if (options.cwd) {
    scriptArgs.push("--cwd", options.cwd);
  }
  if (options.server) {
    scriptArgs.push("--server", options.server);
  }
  if (options.printOnly) {
    scriptArgs.push("--print-only");
  }
  if (options.command && options.command.length > 0) {
    scriptArgs.push("--", ...options.command);
  }

  const result = spawnSync(HOOK_SCRIPT_PATH, scriptArgs, {
    env,
    encoding: "utf8",
  });

  if (result.error) {
    throw result.error;
  }

  return {
    backend,
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    displayCommand: formatShellCommand([HOOK_SCRIPT_PATH, ...scriptArgs]),
  };
}
