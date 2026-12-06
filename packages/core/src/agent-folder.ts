import { normalizeVaultPath, type VaultStore } from "./runtime.ts";
import type { AgentDefinition, ModelRef, ProviderPolicy, SkillDefinition, ThinkingLevel } from "./types.ts";

export class ProviderPolicyError extends Error {
  readonly provider: string;
  constructor(provider: string, message: string) {
    super(message);
    this.name = "ProviderPolicyError";
    this.provider = provider;
  }
}

export class AgentFolderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentFolderError";
  }
}

/**
 * Deterministic contract-level provider allowlist check.
 * Enforced both when loading an agent folder and before every model request.
 */
export function assertProviderAllowed(model: ModelRef, policy: ProviderPolicy): void {
  const provider = model.provider.trim();
  if (!provider) {
    throw new ProviderPolicyError(provider, "model.provider must be non-empty");
  }
  if (policy.deniedProviders?.includes(provider)) {
    throw new ProviderPolicyError(
      provider,
      `provider "${provider}" is explicitly denied by workspace policy`,
    );
  }
  if (!policy.allowedProviders.includes(provider)) {
    const allowed = policy.allowedProviders.length > 0 ? policy.allowedProviders.join(", ") : "(none)";
    throw new ProviderPolicyError(
      provider,
      `provider "${provider}" is not in workspace allowedProviders [${allowed}]`,
    );
  }
}

interface RawAgentManifest {
  name?: unknown;
  description?: unknown;
  model?: { provider?: unknown; modelId?: unknown };
  thinkingLevel?: unknown;
  tools?: unknown;
  maxTurns?: unknown;
}

const VALID_THINKING: ReadonlySet<string> = new Set<ThinkingLevel>(["off", "low", "medium", "high"]);

/**
 * Parse a SKILL.md document with optional YAML-style `---` frontmatter.
 */
export function parseSkillMarkdown(path: string, raw: string, fallbackName: string): SkillDefinition {
  let name = fallbackName;
  let description = "";
  let body = raw;
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (match) {
    const fm = match[1] ?? "";
    body = (match[2] ?? "").trim();
    for (const line of fm.split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
      if (key === "name" && val) name = val;
      if (key === "description" && val) description = val;
    }
  }
  return { name, description, content: body.trim(), path };
}

/**
 * Load a plain-file agent folder from any `VaultStore`:
 *   <agentDir>/agent.json
 *   <agentDir>/AGENTS.md
 *   <agentDir>/skills/<skill>/SKILL.md
 */
export async function loadAgentFolder(
  vault: VaultStore,
  agentDir: string,
  policy: ProviderPolicy,
): Promise<AgentDefinition> {
  let dir: string;
  try {
    dir = normalizeVaultPath(agentDir);
  } catch (err) {
    throw new AgentFolderError(
      `invalid agentDir "${agentDir}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!dir || dir.split("/").some((p) => p.toLowerCase() === ".git")) {
    throw new AgentFolderError(`invalid agentDir "${agentDir}"`);
  }
  const manifestRaw = await vault.readFile(`${dir}/agent.json`);
  if (manifestRaw === undefined) {
    throw new AgentFolderError(`missing ${dir}/agent.json`);
  }
  let manifest: RawAgentManifest;
  try {
    manifest = JSON.parse(manifestRaw) as RawAgentManifest;
  } catch (err) {
    throw new AgentFolderError(
      `invalid JSON in ${dir}/agent.json: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const name = typeof manifest.name === "string" && manifest.name.trim() ? manifest.name.trim() : "";
  if (!name) throw new AgentFolderError(`${dir}/agent.json requires a non-empty "name"`);

  const provider =
    typeof manifest.model?.provider === "string" ? manifest.model.provider.trim() : "";
  const modelId =
    typeof manifest.model?.modelId === "string" ? manifest.model.modelId.trim() : "";
  if (!provider || !modelId) {
    throw new AgentFolderError(`${dir}/agent.json requires model.provider and model.modelId`);
  }
  const model: ModelRef = { provider, modelId };
  assertProviderAllowed(model, policy);

  const thinkingRaw = manifest.thinkingLevel ?? "medium";
  if (typeof thinkingRaw !== "string" || !VALID_THINKING.has(thinkingRaw)) {
    throw new AgentFolderError(
      `${dir}/agent.json has invalid thinkingLevel "${String(thinkingRaw)}"`,
    );
  }

  const tools = Array.isArray(manifest.tools)
    ? manifest.tools.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    : [];

  const maxTurns =
    typeof manifest.maxTurns === "number" && Number.isInteger(manifest.maxTurns) && manifest.maxTurns > 0
      ? manifest.maxTurns
      : 12;

  const instructions = (await vault.readFile(`${dir}/AGENTS.md`))?.trim() ?? "";
  if (!instructions) {
    throw new AgentFolderError(`missing or empty ${dir}/AGENTS.md`);
  }

  const skillFiles = (await vault.listFiles(`${dir}/skills`)).filter((p) =>
    p.endsWith("/SKILL.md"),
  );
  const skills: SkillDefinition[] = [];
  for (const skillPath of skillFiles) {
    const raw = await vault.readFile(skillPath);
    if (raw === undefined) continue;
    const segments = skillPath.split("/");
    const fallbackName = segments[segments.length - 2] ?? "skill";
    skills.push(parseSkillMarkdown(skillPath, raw, fallbackName));
  }

  return {
    name,
    description: typeof manifest.description === "string" ? manifest.description.trim() : "",
    model,
    thinkingLevel: thinkingRaw as ThinkingLevel,
    instructions,
    skills,
    tools,
    maxTurns,
  };
}
