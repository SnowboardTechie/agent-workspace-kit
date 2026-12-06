import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { GateMode, ProviderPolicy, WakeCatchupOptions } from "@agent-workspace-kit/core";
import type { ProviderConfig } from "@agent-workspace-kit/model-proxy";

export interface InitialGateConfig {
  readonly scope: string;
  readonly action: string;
  readonly mode: GateMode;
  readonly reason?: string;
}

export interface WorkspaceConfigFile {
  readonly workspace: string;
  readonly vaultDir?: string;
  readonly agentsDir?: string;
  readonly stateDir?: string;
  readonly providerPolicy: ProviderPolicy;
  readonly providers: Readonly<Record<string, ProviderConfig>>;
  readonly catchup?: Partial<WakeCatchupOptions>;
  readonly gates?: readonly InitialGateConfig[];
}

export interface ResolvedWorkspaceConfig {
  readonly workspaceDir: string;
  readonly workspace: string;
  readonly vaultDir: string;
  readonly agentsDir: string;
  readonly stateDir: string;
  readonly providerPolicy: ProviderPolicy;
  readonly providers: Readonly<Record<string, ProviderConfig>>;
  readonly catchup: Partial<WakeCatchupOptions>;
  readonly gates: readonly InitialGateConfig[];
}

function resolveFrom(baseDir: string, maybeRel: string): string {
  return isAbsolute(maybeRel) ? maybeRel : resolve(baseDir, maybeRel);
}

function parseProviderCsv(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const segment of raw.split(",")) {
    const trimmed = segment.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Load and validate `<workspaceDir>/workspace.json`.
 */
export function loadWorkspaceConfig(
  workspaceDir: string,
  options: {
    readonly stateDirOverride?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
): ResolvedWorkspaceConfig {
  const absWorkspaceDir = resolve(workspaceDir);
  const configPath = join(absWorkspaceDir, "workspace.json");
  if (!existsSync(configPath)) {
    throw new Error(`missing workspace configuration file: ${configPath}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (err) {
    throw new Error(
      `invalid JSON in ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${configPath} must be a JSON object`);
  }
  const raw = parsed as Partial<WorkspaceConfigFile>;
  if (typeof raw.workspace !== "string" || !raw.workspace.trim()) {
    throw new Error(`${configPath} requires a non-empty "workspace" name`);
  }
  if (
    !raw.providerPolicy ||
    !Array.isArray(raw.providerPolicy.allowedProviders)
  ) {
    throw new Error(`${configPath} requires "providerPolicy.allowedProviders" array`);
  }
  if (!raw.providers || typeof raw.providers !== "object" || Array.isArray(raw.providers)) {
    throw new Error(`${configPath} requires a "providers" object`);
  }

  const defaultVaultRel = existsSync(join(absWorkspaceDir, "vault")) ? "vault" : ".";
  const vaultDir = resolveFrom(absWorkspaceDir, raw.vaultDir ?? defaultVaultRel);
  const agentsDir = resolveFrom(absWorkspaceDir, raw.agentsDir ?? "agents");
  const stateDir = options.stateDirOverride
    ? resolve(options.stateDirOverride)
    : resolveFrom(absWorkspaceDir, raw.stateDir ?? ".state");

  const env = options.env ?? process.env;
  const allowedProviders =
    typeof env.ALLOWED_PROVIDERS === "string"
      ? parseProviderCsv(env.ALLOWED_PROVIDERS)
      : [...raw.providerPolicy.allowedProviders];

  return {
    workspaceDir: absWorkspaceDir,
    workspace: raw.workspace.trim(),
    vaultDir,
    agentsDir,
    stateDir,
    providerPolicy: {
      allowedProviders,
      deniedProviders: raw.providerPolicy.deniedProviders
        ? [...raw.providerPolicy.deniedProviders]
        : undefined,
    },
    providers: { ...raw.providers },
    catchup: raw.catchup ?? {},
    gates: Array.isArray(raw.gates) ? raw.gates : [],
  };
}
