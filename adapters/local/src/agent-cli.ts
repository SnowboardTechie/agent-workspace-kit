#!/usr/bin/env node
/**
 * `agent-workspace`: a compact, JSON-only CLI for coding agents.
 *
 * Safety model:
 * - read-only commands (`schema`, `status`, `items`, `item`) only issue `GET`s
 *   against the workspace HTTP API;
 * - `eval` is isolated: it reads a frozen suite and an agent folder, calls a
 *   model (fixture simulator or the loopback model proxy), and prints a
 *   scorecard. It never opens SQLite state, never writes into the vault, and
 *   never touches gates.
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
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentFolderError,
  EvalSuiteError,
  normalizeVaultPath,
  parseEvalSuite,
  ProviderPolicyError,
  runEvalSuite,
  type EvalRunSummary,
  type EvalSplit,
  type ModelClient,
} from "@agent-workspace-kit/core";
import {
  ModelProxyClient,
  ModelProxyError,
  startModelProxyServer,
  type ModelProxyServer,
  type ModelUpstreamTransport,
} from "@agent-workspace-kit/model-proxy";
import { loadWorkspaceConfig } from "./config.ts";
import { createFixtureEvalModelClient } from "./fixture-eval-model.ts";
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
          { name: "--state", value: "<state>", required: false, description: "Only items in this state (e.g. needs_review)." },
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
          "agent-workspace eval --workspace <dir> --suite <rel-path> [--agent-dir <agents/...>] [--split all|dev|holdout] [--baseline <path>] [--out <path>] [--fixture-model]",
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
          {
            name: "--fixture-model",
            required: false,
            description: "Use the deterministic offline simulator instead of the loopback model proxy.",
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
const BOOLEAN_FLAGS = new Set(["--fixture-model", "--help", "-h"]);

type CommandName = "schema" | "status" | "items" | "item" | "eval";

const COMMAND_FLAGS: Readonly<Record<CommandName, ReadonlySet<string>>> = {
  schema: new Set(),
  status: new Set(["--api-url", "--token-file"]),
  items: new Set(["--api-url", "--token-file", "--state"]),
  item: new Set(["--api-url", "--token-file"]),
  eval: new Set(["--workspace", "--suite", "--agent-dir", "--split", "--baseline", "--out", "--fixture-model"]),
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

function resolveApiToken(args: ParsedArgs, env: AgentCliIo["env"], cwd: string): string | undefined {
  const tokenFile = flagString(args, "--token-file");
  if (tokenFile !== undefined) {
    let raw: string;
    try {
      raw = readFileSync(resolve(cwd, tokenFile), "utf8");
    } catch (err) {
      throw new AgentCliError(
        "token_file_unreadable",
        `cannot read --token-file: ${(err as NodeJS.ErrnoException).code ?? "error"}`,
      );
    }
    const token = raw.trim();
    if (!token) throw new AgentCliError("token_file_empty", "--token-file is empty");
    return token;
  }
  const fromEnv = env?.WORKSPACE_API_TOKEN?.trim();
  return fromEnv ? fromEnv : undefined;
}

async function apiGet(
  baseUrl: URL,
  path: string,
  token: string | undefined,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const base = `${baseUrl.origin}${baseUrl.pathname.replace(/\/+$/, "")}`;
  const target = `${base}${path}`;
  const headers: Record<string, string> = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetchImpl(target, { method: "GET", headers, redirect: "manual" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AgentCliError("api_unreachable", `request to ${baseUrl.origin}${path} failed: ${redact(msg, token)}`);
  }
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => {});
    throw new AgentCliError(
      "redirect_refused",
      `workspace API returned a redirect (HTTP ${res.status}); refusing to follow so the bearer token stays on ${baseUrl.origin}`,
    );
  }
  const text = await res.text();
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

/** Fail loudly on a baseline that is not an `EvalRunSummary` this suite produced. */
function parseEvalRunSummary(raw: unknown, expectedSuiteId?: string): EvalRunSummary {
  const fail = (msg: string): never => {
    throw new AgentCliError("invalid_baseline", `baseline is not an eval scorecard: ${msg}`);
  };
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
  if (!isObj(raw)) return fail("expected a JSON object");
  if (!nonEmpty(raw.suiteId)) fail("missing suiteId");
  if (expectedSuiteId !== undefined && raw.suiteId !== expectedSuiteId) {
    fail(`suiteId "${String(raw.suiteId)}" does not match suite "${expectedSuiteId}"`);
  }
  if (!isObj(raw.model) || !nonEmpty(raw.model.provider) || !nonEmpty(raw.model.modelId)) {
    fail("missing model.provider/model.modelId");
  }
  for (const k of ["passedCount", "totalCount", "passRate"]) if (!num(raw[k])) fail(`missing numeric ${k}`);
  if (!isObj(raw.usage) || !num(raw.usage.inputTokens) || !num(raw.usage.outputTokens)) {
    fail("missing usage.inputTokens/outputTokens");
  }
  if (!Array.isArray(raw.cases)) return fail("missing cases array");
  if (raw.splitFilter !== "all" && raw.splitFilter !== "dev" && raw.splitFilter !== "holdout") {
    fail('splitFilter must be "all", "dev", or "holdout"');
  }
  const seenCaseIds = new Set<string>();
  for (const [i, cr] of (raw.cases as unknown[]).entries()) {
    if (
      !isObj(cr) ||
      typeof cr.caseId !== "string" ||
      typeof cr.passed !== "boolean" ||
      (cr.split !== "dev" && cr.split !== "holdout")
    ) {
      return fail(`cases[${i}] needs caseId, passed, and split`);
    }
    if (!cr.caseId.trim()) fail(`cases[${i}] has an empty caseId`);
    if (seenCaseIds.has(cr.caseId)) fail(`cases[${i}] repeats caseId "${cr.caseId}"`);
    seenCaseIds.add(cr.caseId);
    if (!nonEmpty(cr.promptInput)) fail(`cases[${i}] needs a non-empty promptInput`);
    if (
      !Array.isArray(cr.checks) ||
      cr.checks.length === 0 ||
      !cr.checks.every((r) => isObj(r) && isObj(r.check) && nonEmpty(r.check.kind))
    ) {
      fail(`cases[${i}] needs a non-empty checks array of { check: { kind } } entries`);
    }
    if (!isObj(cr.usage) || !num(cr.usage.inputTokens) || !num(cr.usage.outputTokens)) {
      fail(`cases[${i}] needs usage.inputTokens and usage.outputTokens`);
    }
  }
  return raw as unknown as EvalRunSummary;
}

async function runEvalCommand(args: ParsedArgs, io: AgentCliIo, cwd: string): Promise<{ exit: number; body: unknown }> {
  const env = io.env ?? process.env;
  const workspaceDir = resolve(cwd, requireFlag(args, "--workspace"));
  let config: ReturnType<typeof loadWorkspaceConfig>;
  try {
    config = loadWorkspaceConfig(workspaceDir, { env });
  } catch (err) {
    throw new AgentCliError("invalid_workspace", err instanceof Error ? err.message : String(err));
  }

  const suitePath = resolveWorkspaceFile(config.workspaceDir, requireFlag(args, "--suite"), "--suite");
  const suite = parseEvalSuite(readJsonFile(suitePath, "invalid_suite", "--suite"), relative(cwd, suitePath) || suitePath);

  const agentDirFlag = flagString(args, "--agent-dir");
  const agentDir = validateAgentDir(agentDirFlag ?? suite.agentDir, agentDirFlag ? "--agent-dir" : "suite agentDir");

  const splitRaw = flagString(args, "--split") ?? "all";
  if (splitRaw !== "all" && splitRaw !== "dev" && splitRaw !== "holdout") {
    throw new AgentCliError("usage_error", `--split must be all, dev, or holdout (got ${splitRaw})`);
  }
  const split = splitRaw as "all" | EvalSplit;

  const fixture = args.flags.get("--fixture-model") === true;
  const executionMode = fixture ? "fixture-simulator" : "proxied-live";

  const baselinePath = flagString(args, "--baseline");
  let baseline: EvalRunSummary | undefined;
  if (baselinePath !== undefined) {
    const baselineRaw = readJsonFile(resolve(cwd, baselinePath), "invalid_baseline", "--baseline");
    // Fail fast, before any proxy starts: a fixture scorecard is not comparable with a live one.
    if (
      typeof baselineRaw === "object" &&
      baselineRaw !== null &&
      (baselineRaw as { executionMode?: unknown }).executionMode !== undefined &&
      (baselineRaw as { executionMode?: unknown }).executionMode !== executionMode
    ) {
      throw new AgentCliError(
        "invalid_baseline",
        `baseline executionMode "${String((baselineRaw as { executionMode?: unknown }).executionMode)}" does not match this run ("${executionMode}")`,
      );
    }
    baseline = parseEvalRunSummary(baselineRaw, suite.id);
  }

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

  // Read-only vault view: only the agents folder is mounted, and FsGitVaultStore refuses writes into mounts.
  const vault = new FsGitVaultStore(config.vaultDir, { readOnlyMounts: { agents: config.agentsDir } });

  let proxy: ModelProxyServer | undefined;
  let summary: EvalRunSummary;
  try {
    let modelClient: ModelClient;
    if (fixture) {
      modelClient = createFixtureEvalModelClient();
    } else {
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
      modelClient = new ModelProxyClient({ baseUrl: proxy.url, grantToken, fetch: io.fetch });
    }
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

  const body = { ...summary, executionMode };
  if (realOut) writeFileNoFollow(realOut, `${JSON.stringify(body, null, 2)}\n`, "--out");
  const pass = summary.comparison
    ? summary.comparison.decision === "keep"
    : summary.passedCount === summary.totalCount;
  return { exit: pass ? AGENT_CLI_EXIT.ok : AGENT_CLI_EXIT.evalFailed, body };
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
        const token = resolveApiToken(args, io.env ?? process.env, cwd);
        if (command === "status") {
          print(await apiGet(apiUrl, "/api/status", token, fetchImpl));
        } else if (command === "item") {
          print(await apiGet(apiUrl, `/api/items/${encodeURIComponent(args.positionals[0]!)}`, token, fetchImpl));
        } else {
          const body = (await apiGet(apiUrl, "/api/items", token, fetchImpl)) as { items?: unknown };
          if (!Array.isArray(body?.items)) {
            throw new AgentCliError("api_invalid_json", "workspace API /api/items did not return an items array");
          }
          const state = flagString(args, "--state");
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
