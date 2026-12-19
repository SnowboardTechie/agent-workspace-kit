#!/usr/bin/env node
/**
 * `agent-workspace`: a compact, JSON-only CLI for coding agents.
 *
 * Safety model:
 * - read-only commands (`schema`, `status`, `items`, `item`) only issue `GET`s
 *   against the workspace HTTP API;
 * - `eval` is isolated: it reads a frozen suite and an agent folder through a
 *   read-only vault view, calls the model through an ephemeral loopback model
 *   proxy, and prints the scorecard. It never opens SQLite state, never writes
 *   into the vault, and never touches gates.
 * - There is deliberately no command that promotes or changes a gate or
 *   executes a live external write. Gate promotion stays human-only.
 */
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentFolderError,
  checkEvalBaselineCompatibility,
  EvalSuiteError,
  loadAgentFolder,
  normalizeVaultPath,
  parseEvalRunSummary,
  parseEvalSuite,
  ProviderPolicyError,
  runEvalSuite,
  selectEvalCases,
  type EvalRunSummary,
  type EvalSplit,
  type VaultStore,
  type WorkspaceItemState,
} from "@agent-workspace-kit/core";
import {
  ModelProxyClient,
  ModelProxyError,
  startModelProxyServer,
  type ModelProxyServer,
  type ModelUpstreamTransport,
} from "@agent-workspace-kit/model-proxy";
import { loadWorkspaceConfig } from "./config.ts";
import { FsGitVaultStore, VaultSecurityError } from "./vault-store.ts";

export const AGENT_CLI_EXIT = {
  ok: 0,
  error: 1,
  evalFailed: 2,
} as const;

export interface AgentCliIo {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  /** Environment for `WORKSPACE_API_TOKEN`, `ALLOWED_PROVIDERS`, and provider key env vars. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Base directory for relative CLI paths. Defaults to `process.cwd()`. */
  readonly cwd?: string;
  /** `fetch` used for workspace API calls and the model proxy client. */
  readonly fetch?: typeof fetch;
  /** Programmatic-only: upstream transport for the ephemeral model proxy (tests and custom hosts). */
  readonly upstream?: ModelUpstreamTransport;
  /** Programmatic-only: observe the ephemeral model proxy (it is closed before `runAgentCli` resolves). */
  readonly onProxyStarted?: (proxy: ModelProxyServer) => void;
  /** Programmatic-only: workspace API request timeout in ms. Defaults to 15 000. */
  readonly apiTimeoutMs?: number;
  /** Programmatic-only: maximum workspace API response body in bytes. Defaults to 8 MiB. */
  readonly maxApiResponseBytes?: number;
}

export class AgentCliError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "AgentCliError";
    this.code = code;
  }
}

const FORBIDDEN_ACTIONS = ["gate.promote", "gate.set_mode", "live_write"] as const;

/** Every `WorkspaceItemState`, in lifecycle order; `items --state` accepts only these. */
const ITEM_STATES: readonly WorkspaceItemState[] = [
  "queued",
  "running",
  "needs_review",
  "approved",
  "rejected",
  "failed",
  "skipped",
];
const VALID_ITEM_STATES: ReadonlySet<string> = new Set<string>(ITEM_STATES);

/** Same limits as `workspace-tui` (`tui/crates/workspace-tui/src/api.rs`). */
const API_TIMEOUT_MS = 15_000;
const MAX_API_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_TOKEN_FILE_BYTES = 64 * 1024;

const API_FLAGS = [
  { name: "--api-url", value: "<url>", required: true, description: "Workspace HTTP API base URL (http: or https:)." },
  {
    name: "--token-file",
    value: "<path>",
    required: false,
    description: "File holding the workspace API bearer token. Falls back to WORKSPACE_API_TOKEN. --token on argv is refused.",
  },
];

/** Machine-readable command manifest printed by `agent-workspace schema`. */
export function agentCliSchema(): Record<string, unknown> {
  return {
    name: "agent-workspace",
    output: "JSON on stdout; errors as {\"error\":{\"code\",\"message\"}} on stderr",
    exitCodes: {
      "0": "success (eval: all cases pass, or comparison decision is keep)",
      "1": "operational or validation error",
      "2": "eval ran but cases failed, or comparison decision is discard",
    },
    auth: {
      tokenSources: ["--token-file <path>", "WORKSPACE_API_TOKEN"],
      refused: ["--token", "--token=<value>"],
      redirects: "refused (3xx responses are errors so bearer tokens never leave the origin)",
    },
    commands: [
      { name: "schema", usage: "agent-workspace schema", safety: "read-only", args: [] },
      {
        name: "status",
        usage: "agent-workspace status --api-url <url> [--token-file <path>]",
        safety: "read-only",
        http: "GET /api/status",
        args: API_FLAGS,
      },
      {
        name: "items",
        usage: "agent-workspace items --api-url <url> [--state <state>] [--token-file <path>]",
        safety: "read-only",
        http: "GET /api/items",
        args: [
          ...API_FLAGS,
          {
            name: "--state",
            value: "<state>",
            required: false,
            description: `Only items in this state: one of ${ITEM_STATES.join(", ")}.`,
          },
        ],
      },
      {
        name: "item",
        usage: "agent-workspace item <id> --api-url <url> [--token-file <path>]",
        safety: "read-only",
        http: "GET /api/items/:id",
        args: [{ name: "<id>", required: true, description: "Item id (URL-encoded automatically)." }, ...API_FLAGS],
      },
      {
        name: "eval",
        usage:
          "agent-workspace eval --workspace <dir> --suite <rel-path> [--agent-dir <agents/...>] [--split all|dev|holdout] [--baseline <path>] [--out <path>]",
        safety: "isolated-eval",
        args: [
          { name: "--workspace", value: "<dir>", required: true, description: "Workspace directory containing workspace.json." },
          { name: "--suite", value: "<rel-path>", required: true, description: "Eval suite JSON inside the workspace directory." },
          {
            name: "--agent-dir",
            value: "<agents/...>",
            required: false,
            description: "Vault-relative agent folder under the read-only agents mount (default: the suite's agentDir).",
          },
          { name: "--split", value: "all|dev|holdout", required: false, description: "Case filter (default all)." },
          { name: "--baseline", value: "<path>", required: false, description: "Earlier eval JSON to compare against (adds comparison.decision)." },
          {
            name: "--out",
            value: "<path>",
            required: false,
            description: "Also write the scorecard JSON here (outside the workspace, vault, agents, and state folders; symlinks and hard links refused).",
          },
        ],
      },
    ],
    forbiddenActions: [...FORBIDDEN_ACTIONS],
  };
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

interface ParsedArgs {
  readonly command: string | undefined;
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string | true>;
}

const VALUE_FLAGS = new Set([
  "--api-url",
  "--token-file",
  "--state",
  "--workspace",
  "--suite",
  "--agent-dir",
  "--split",
  "--baseline",
  "--out",
]);
const BOOLEAN_FLAGS = new Set(["--help", "-h"]);

type CommandName = "schema" | "status" | "items" | "item" | "eval";

const COMMAND_FLAGS: Readonly<Record<CommandName, ReadonlySet<string>>> = {
  schema: new Set(),
  status: new Set(["--api-url", "--token-file"]),
  items: new Set(["--api-url", "--token-file", "--state"]),
  item: new Set(["--api-url", "--token-file"]),
  eval: new Set(["--workspace", "--suite", "--agent-dir", "--split", "--baseline", "--out"]),
};

function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  // Scan before parsing so a value flag (e.g. `--api-url --token=x`) can never swallow the token unrefused.
  if (argv.some((a) => a === "--token" || a.startsWith("--token="))) {
    throw new AgentCliError(
      "token_on_argv_refused",
      "--token is refused because argv leaks into process listings and shell history; use --token-file <path> or WORKSPACE_API_TOKEN",
    );
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg.startsWith("-")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg : arg.slice(0, eq);
      if (BOOLEAN_FLAGS.has(name)) {
        if (eq !== -1) throw new AgentCliError("usage_error", `${name} takes no value`);
        flags.set(name, true);
      } else if (VALUE_FLAGS.has(name)) {
        const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
        if (value === undefined || value === "") {
          throw new AgentCliError("usage_error", `${name} requires a value`);
        }
        if (flags.has(name)) throw new AgentCliError("usage_error", `${name} given twice`);
        flags.set(name, value);
      } else {
        throw new AgentCliError("usage_error", `unknown flag ${name}`);
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0], positionals: positionals.slice(1), flags };
}

function flagString(args: ParsedArgs, name: string): string | undefined {
  const v = args.flags.get(name);
  return typeof v === "string" ? v : undefined;
}

function requireFlag(args: ParsedArgs, name: string): string {
  const v = flagString(args, name);
  if (v === undefined) throw new AgentCliError("usage_error", `${args.command} requires ${name}`);
  return v;
}

// ---------------------------------------------------------------------------
// Read-only workspace API commands
// ---------------------------------------------------------------------------

function parseApiUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AgentCliError("invalid_api_url", `--api-url is not a valid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AgentCliError("invalid_api_url", `--api-url must use http: or https: (got ${url.protocol})`);
  }
  if (url.username || url.password) {
    throw new AgentCliError("invalid_api_url", "--api-url must not embed credentials");
  }
  if (/[?#]/.test(url.href)) {
    throw new AgentCliError("invalid_api_url", "--api-url must not include a query string or fragment");
  }
  return url;
}

/**
 * Read a `--token-file` without following it into a FIFO, device, directory,
 * or oversized file: open non-blocking, require a regular file on the open
 * descriptor, and read at most `MAX_TOKEN_FILE_BYTES + 1` bytes.
 */
function readTokenFile(path: string): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (err) {
    throw new AgentCliError(
      "token_file_unreadable",
      `cannot read --token-file: ${(err as NodeJS.ErrnoException).code ?? "error"}`,
    );
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new AgentCliError("token_file_invalid", "--token-file must be a regular file");
    }
    if (st.size > MAX_TOKEN_FILE_BYTES) {
      throw new AgentCliError("token_file_invalid", `--token-file exceeds ${MAX_TOKEN_FILE_BYTES} bytes`);
    }
    const buf = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      let n: number;
      try {
        n = readSync(fd, buf, total, buf.length - total, null);
      } catch (err) {
        throw new AgentCliError(
          "token_file_unreadable",
          `cannot read --token-file: ${(err as NodeJS.ErrnoException).code ?? "error"}`,
        );
      }
      if (n === 0) break;
      total += n;
    }
    if (total > MAX_TOKEN_FILE_BYTES) {
      throw new AgentCliError("token_file_invalid", `--token-file exceeds ${MAX_TOKEN_FILE_BYTES} bytes`);
    }
    return buf.subarray(0, total).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

const TOKEN_CONTROL_RE = /[\r\n\0]/;

function resolveApiToken(args: ParsedArgs, env: AgentCliIo["env"], cwd: string): string | undefined {
  const tokenFile = flagString(args, "--token-file");
  if (tokenFile !== undefined) {
    const token = readTokenFile(resolve(cwd, tokenFile)).trim();
    if (!token) throw new AgentCliError("token_file_empty", "--token-file is empty");
    if (TOKEN_CONTROL_RE.test(token)) {
      throw new AgentCliError(
        "token_file_invalid",
        "--token-file must contain a single-line token with no control characters",
      );
    }
    return token;
  }
  const fromEnv = env?.WORKSPACE_API_TOKEN?.trim();
  if (!fromEnv) return undefined;
  if (TOKEN_CONTROL_RE.test(fromEnv)) {
    throw new AgentCliError("token_invalid", "WORKSPACE_API_TOKEN must be a single-line token with no control characters");
  }
  return fromEnv;
}

interface ApiLimits {
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
}

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function tooLarge(maxBytes: number): AgentCliError {
  return new AgentCliError("api_response_too_large", `workspace API response exceeds maximum size of ${maxBytes} bytes`);
}

/** Read a response body, refusing more than `maxBytes` (declared or streamed). */
async function readApiTextBounded(res: Response, maxBytes: number): Promise<string> {
  const contentLengthRaw = res.headers.get("content-length");
  if (contentLengthRaw !== null) {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw tooLarge(maxBytes);
    }
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw tooLarge(maxBytes);
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function apiGet(
  baseUrl: URL,
  path: string,
  token: string | undefined,
  fetchImpl: typeof fetch,
  limits: ApiLimits,
): Promise<unknown> {
  const base = `${baseUrl.origin}${baseUrl.pathname.replace(/\/+$/, "")}`;
  const target = `${base}${path}`;
  const headers: Record<string, string> = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limits.timeoutMs);
  const failure = (err: unknown): AgentCliError => {
    if (err instanceof AgentCliError) return err;
    if (controller.signal.aborted) {
      return new AgentCliError("api_unreachable", `request to ${baseUrl.origin}${path} timed out after ${limits.timeoutMs} ms`);
    }
    const msg = err instanceof Error ? err.message : String(err);
    return new AgentCliError("api_unreachable", `request to ${baseUrl.origin}${path} failed: ${redact(msg, token)}`);
  };
  try {
    let res: Response;
    try {
      res = await fetchImpl(target, { method: "GET", headers, redirect: "manual", signal: controller.signal });
    } catch (err) {
      throw failure(err);
    }
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => {});
      throw new AgentCliError(
        "redirect_refused",
        `workspace API returned a redirect (HTTP ${res.status}); refusing to follow so the bearer token stays on ${baseUrl.origin}`,
      );
    }
    let text: string;
    try {
      text = await readApiTextBounded(res, limits.maxResponseBytes);
    } catch (err) {
      throw failure(err);
    }
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      throw new AgentCliError("api_invalid_json", `workspace API returned non-JSON (HTTP ${res.status})`);
    }
    if (!res.ok) {
      const apiErr = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
      const code = typeof apiErr?.code === "string" ? apiErr.code : `http_${res.status}`;
      const message = typeof apiErr?.message === "string" ? apiErr.message : `workspace API returned HTTP ${res.status}`;
      throw new AgentCliError(code, redact(`HTTP ${res.status}: ${message}`, token));
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

function redact(text: string, token: string | undefined): string {
  return token ? text.split(token).join("[redacted]") : text;
}

// ---------------------------------------------------------------------------
// Eval
// ---------------------------------------------------------------------------

const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

/**
 * Path containment, case-sensitive by default. Deny checks pass
 * `foldCase = CASE_INSENSITIVE_FS` so that on macOS and Windows a
 * not-yet-created `vault` also blocks `VAULT`; allow checks (`--suite`) stay
 * strict.
 */
function isInside(parent: string, child: string, foldCase = false): boolean {
  const p = foldCase ? parent.toLowerCase() : parent;
  const c = foldCase ? child.toLowerCase() : child;
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/** Resolve a file the CLI reads from the workspace, refusing `..`, absolute escapes, symlink escapes, and `.git`. */
function resolveWorkspaceFile(workspaceDir: string, raw: string, flag: string): string {
  const realWorkspace = realpathSync.native(workspaceDir);
  const candidate = resolve(realWorkspace, raw);
  if (!isInside(realWorkspace, candidate)) {
    throw new AgentCliError("path_escape", `${flag} must resolve inside the workspace directory: ${raw}`);
  }
  if (!existsSync(candidate)) {
    throw new AgentCliError("not_found", `${flag} not found: ${raw}`);
  }
  const real = realpathSync.native(candidate);
  if (!isInside(realWorkspace, real)) {
    throw new AgentCliError("path_escape", `${flag} resolves (via symlink) outside the workspace directory: ${raw}`);
  }
  const rel = relative(realWorkspace, real);
  if (rel.split(sep).some((p) => p.toLowerCase() === ".git")) {
    throw new AgentCliError("path_escape", `${flag} must not point into .git: ${raw}`);
  }
  return real;
}

/** Validate a vault-relative agent folder under the read-only `agents` mount. */
function validateAgentDir(raw: string, where: string): string {
  let norm: string;
  try {
    norm = normalizeVaultPath(raw);
  } catch {
    throw new AgentCliError("path_escape", `${where} escapes the agents mount: ${raw}`);
  }
  const parts = norm.split("/");
  if (parts.length < 2 || parts[0] !== "agents" || parts.some((p) => p.toLowerCase() === ".git")) {
    throw new AgentCliError(
      "invalid_agent_dir",
      `${where} must be a vault-relative folder under agents/ (e.g. agents/reviewer): ${raw}`,
    );
  }
  return norm;
}

/**
 * Canonicalize a path that may not exist yet: resolve the nearest existing
 * ancestor with `realpathSync.native` (canonical on-disk casing) and rejoin
 * the missing suffix.
 */
function realpathNearestExisting(targetPath: string): string {
  const missing: string[] = [];
  let probe = resolve(targetPath);
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    missing.unshift(basename(probe));
    probe = parent;
  }
  const real = realpathSync.native(probe);
  return missing.length > 0 ? join(real, ...missing) : real;
}

/**
 * Write `content` to `path` without following a symlink at the leaf, and only
 * into a regular file with a single link (a hard link to a protected file is
 * refused before anything is truncated).
 */
function writeFileNoFollow(path: string, content: string, label: string): void {
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ELOOP") {
      throw new AgentCliError("path_escape", `${label} must not be a symlink: ${path}`);
    }
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) {
      throw new AgentCliError("path_escape", `${label} must be a regular file with no hard links: ${path}`);
    }
    fchmodSync(fd, 0o600);
    ftruncateSync(fd, 0);
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
}

function readJsonFile(path: string, code: string, label: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new AgentCliError(code, `cannot read ${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Read-only `VaultStore` for eval runs: reads go through `FsGitVaultStore`
 * (with `agents` mounted read-only), and every write fails closed, including
 * writes into `vaultDir` itself.
 */
export function createReadOnlyEvalVault(vaultDir: string, agentsDir: string): VaultStore {
  const innerVault = new FsGitVaultStore(vaultDir, { readOnlyMounts: { agents: agentsDir } });
  return {
    readFile: (p) => innerVault.readFile(p),
    listFiles: (p) => innerVault.listFiles(p),
    writeFile: async () => {
      throw new VaultSecurityError("eval vault is read-only");
    },
  };
}

function suiteError(code: string, err: unknown): never {
  if (err instanceof EvalSuiteError) throw new AgentCliError(code, err.message);
  throw err;
}

async function runEvalCommand(args: ParsedArgs, io: AgentCliIo, cwd: string): Promise<{ exit: number; body: unknown }> {
  const env = io.env ?? process.env;

  // 1. Workspace config.
  const workspaceDir = resolve(cwd, requireFlag(args, "--workspace"));
  let config: ReturnType<typeof loadWorkspaceConfig>;
  try {
    config = loadWorkspaceConfig(workspaceDir, { env });
  } catch (err) {
    throw new AgentCliError("invalid_workspace", err instanceof Error ? err.message : String(err));
  }

  // 2. Suite.
  const suitePath = resolveWorkspaceFile(config.workspaceDir, requireFlag(args, "--suite"), "--suite");
  const suite = parseEvalSuite(readJsonFile(suitePath, "invalid_suite", "--suite"), relative(cwd, suitePath) || suitePath);

  // 3. Agent folder path.
  const agentDirFlag = flagString(args, "--agent-dir");
  const agentDir = validateAgentDir(agentDirFlag ?? suite.agentDir, agentDirFlag ? "--agent-dir" : "suite agentDir");

  // 4. Split: an empty selection fails before any proxy starts.
  const splitRaw = flagString(args, "--split") ?? "all";
  if (splitRaw !== "all" && splitRaw !== "dev" && splitRaw !== "holdout") {
    throw new AgentCliError("usage_error", `--split must be all, dev, or holdout (got ${splitRaw})`);
  }
  const split = splitRaw as "all" | EvalSplit;
  try {
    selectEvalCases(suite, split);
  } catch (err) {
    suiteError("invalid_suite", err);
  }

  // 5. Baseline file.
  const baselinePath = flagString(args, "--baseline");
  let baseline: EvalRunSummary | undefined;
  if (baselinePath !== undefined) {
    const baselineRaw = readJsonFile(resolve(cwd, baselinePath), "invalid_baseline", "--baseline");
    try {
      baseline = parseEvalRunSummary(baselineRaw, "--baseline");
    } catch (err) {
      suiteError("invalid_baseline", err);
    }
  }

  // 6. --out pre-flight.
  const outRaw = flagString(args, "--out");
  let realOut: string | undefined;
  if (outRaw !== undefined) {
    const outPath = resolve(cwd, outRaw);
    const outParent = dirname(outPath);
    if (!existsSync(outParent)) {
      throw new AgentCliError("not_found", `--out directory does not exist: ${outParent}`);
    }
    realOut = join(realpathSync.native(outParent), basename(outPath));
    for (const protectedDir of [config.vaultDir, config.agentsDir, config.workspaceDir, config.stateDir]) {
      if (isInside(realpathNearestExisting(protectedDir), realOut, CASE_INSENSITIVE_FS)) {
        throw new AgentCliError(
          "path_escape",
          `--out must not write inside the workspace, vault, agents, or state folder: ${outRaw}`,
        );
      }
    }
    // Fail fast, before any proxy or model call; writeFileNoFollow re-checks on the open descriptor.
    try {
      const st = lstatSync(realOut);
      if (st.isSymbolicLink()) {
        throw new AgentCliError("path_escape", `--out must not be a symlink: ${outRaw}`);
      }
      if (!st.isFile() || st.nlink !== 1) {
        throw new AgentCliError("path_escape", `--out must be a regular file with no hard links: ${outRaw}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
  }

  // 7. Load the agent through a read-only vault view (enforces ProviderPolicy and folder validity).
  const vault = createReadOnlyEvalVault(config.vaultDir, config.agentsDir);
  const agent = await loadAgentFolder(vault, agentDir, config.providerPolicy);

  // 8. Baseline compatibility, still before any proxy or model call.
  if (baseline !== undefined) {
    const reason = checkEvalBaselineCompatibility(suite, split, agent.model, baseline);
    if (reason !== undefined) throw new AgentCliError("invalid_baseline", reason);
  }

  // 9. Only now start the ephemeral loopback model proxy.
  let proxy: ModelProxyServer | undefined;
  let summary: EvalRunSummary;
  try {
    proxy = await startModelProxyServer({
      host: "127.0.0.1",
      port: 0,
      providers: config.providers,
      env,
      baseDir: config.workspaceDir,
      upstream: io.upstream,
      fetch: io.fetch,
    });
    io.onProxyStarted?.(proxy);
    const grantToken = proxy.issueGrant({ workspace: config.workspace, policy: config.providerPolicy });
    const modelClient = new ModelProxyClient({ baseUrl: proxy.url, grantToken, fetch: io.fetch });
    summary = await runEvalSuite({
      suite,
      vault,
      modelClient,
      providerPolicy: config.providerPolicy,
      agentDir,
      split,
      baseline,
    });
  } finally {
    await proxy?.close();
  }

  if (realOut) writeFileNoFollow(realOut, `${JSON.stringify(summary, null, 2)}\n`, "--out");
  const pass = summary.comparison
    ? summary.comparison.decision === "keep"
    : summary.passedCount === summary.totalCount;
  return { exit: pass ? AGENT_CLI_EXIT.ok : AGENT_CLI_EXIT.evalFailed, body: summary };
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

function errorCode(err: unknown): string {
  if (err instanceof AgentCliError) return err.code;
  if (err instanceof ProviderPolicyError) return "provider_not_allowed";
  if (err instanceof EvalSuiteError) return "invalid_suite";
  if (err instanceof AgentFolderError) return "invalid_agent_folder";
  if (err instanceof VaultSecurityError) return "path_escape";
  if (err instanceof ModelProxyError) return err.code;
  return "internal_error";
}

/**
 * Run the `agent-workspace` CLI programmatically. Returns the exit code; never
 * calls `process.exit`.
 */
export async function runAgentCli(argv: readonly string[], io: AgentCliIo = {}): Promise<number> {
  const stdout = io.stdout ?? ((t: string) => void process.stdout.write(t));
  const stderr = io.stderr ?? ((t: string) => void process.stderr.write(t));
  const cwd = io.cwd ?? process.cwd();
  const fetchImpl = io.fetch ?? globalThis.fetch;
  const print = (v: unknown) => stdout(`${JSON.stringify(v, null, 2)}\n`);
  try {
    const args = parseArgs(argv);
    if (args.flags.has("--help") || args.flags.has("-h")) {
      print(agentCliSchema());
      return AGENT_CLI_EXIT.ok;
    }
    if (args.command === undefined) {
      throw new AgentCliError("usage_error", 'missing command; run "agent-workspace schema"');
    }
    if (!Object.hasOwn(COMMAND_FLAGS, args.command)) {
      throw new AgentCliError("unknown_command", `unknown command "${args.command}"; run "agent-workspace schema"`);
    }
    const command = args.command as CommandName;
    const allowed = COMMAND_FLAGS[command];
    for (const name of args.flags.keys()) {
      if (!allowed.has(name)) throw new AgentCliError("usage_error", `${command} does not accept ${name}`);
    }
    const expectedPositionals = command === "item" ? 1 : 0;
    if (args.positionals.length !== expectedPositionals) {
      throw new AgentCliError(
        "usage_error",
        command === "item" ? "item requires exactly one <id>" : `${command} takes no positional arguments`,
      );
    }

    switch (command) {
      case "schema":
        print(agentCliSchema());
        return AGENT_CLI_EXIT.ok;
      case "status":
      case "items":
      case "item": {
        const apiUrl = parseApiUrl(requireFlag(args, "--api-url"));
        const state = command === "items" ? flagString(args, "--state") : undefined;
        if (state !== undefined && !VALID_ITEM_STATES.has(state)) {
          throw new AgentCliError("usage_error", `invalid --state "${state}" (expected one of: ${ITEM_STATES.join(", ")})`);
        }
        const token = resolveApiToken(args, io.env ?? process.env, cwd);
        const limits: ApiLimits = {
          timeoutMs: positiveOr(io.apiTimeoutMs, API_TIMEOUT_MS),
          maxResponseBytes: positiveOr(io.maxApiResponseBytes, MAX_API_RESPONSE_BYTES),
        };
        if (command === "status") {
          print(await apiGet(apiUrl, "/api/status", token, fetchImpl, limits));
        } else if (command === "item") {
          print(await apiGet(apiUrl, `/api/items/${encodeURIComponent(args.positionals[0]!)}`, token, fetchImpl, limits));
        } else {
          const body = (await apiGet(apiUrl, "/api/items", token, fetchImpl, limits)) as { items?: unknown };
          if (!Array.isArray(body?.items)) {
            throw new AgentCliError("api_invalid_json", "workspace API /api/items did not return an items array");
          }
          const items = state === undefined
            ? body.items
            : body.items.filter((it) => (it as { state?: unknown })?.state === state);
          print({ items });
        }
        return AGENT_CLI_EXIT.ok;
      }
      case "eval": {
        const { exit, body } = await runEvalCommand(args, io, cwd);
        print(body);
        return exit;
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr(`${JSON.stringify({ error: { code: errorCode(err), message } })}\n`);
    return AGENT_CLI_EXIT.error;
  }
}

function isEntrypoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  runAgentCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(
        `${JSON.stringify({ error: { code: "internal_error", message: err instanceof Error ? err.message : String(err) } })}\n`,
      );
      process.exitCode = 1;
    },
  );
}
