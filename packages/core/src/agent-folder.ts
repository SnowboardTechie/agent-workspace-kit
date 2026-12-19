import { normalizeVaultPath, type VaultStore } from "./runtime.ts";
import type {
  AgentDefinition,
  AgentSettings,
  ModelRef,
  ProviderPolicy,
  SkillDefinition,
  ThinkingLevel,
} from "./types.ts";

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

const SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "model",
  "thinkingLevel",
  "tools",
  "maxTurns",
]);

export const VALID_THINKING_LEVELS: ReadonlySet<string> = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export interface ParseAgentSettingsOptions {
  readonly where?: string;
  readonly requireName?: boolean;
  readonly requireModel?: boolean;
  readonly allowUnknownKeys?: boolean;
}

/**
 * Parse and validate an `agent.json` settings object cleanly across both
 * cross-runtime workspaces (`WorkspaceEngine`) and direct Pi Durable hosts.
 */
export function parseAgentSettings(
  raw: unknown,
  options: ParseAgentSettingsOptions = {},
): AgentSettings {
  const where = options.where ?? "agent.json";
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new AgentFolderError(`${where} must be a JSON object`);
  }
  const rec = raw as Record<string, unknown>;
  if (!options.allowUnknownKeys) {
    for (const key of Object.keys(rec)) {
      if (!SETTINGS_KEYS.has(key)) {
        throw new AgentFolderError(`${where} has an unknown setting ${key}`);
      }
    }
  }

  let name: string | undefined;
  if (rec.name !== undefined) {
    if (typeof rec.name !== "string" || rec.name.trim() === "") {
      throw new AgentFolderError(`${where} requires a non-empty "name"`);
    }
    name = rec.name.trim();
  } else if (options.requireName) {
    throw new AgentFolderError(`${where} requires a non-empty "name"`);
  }

  let description: string | undefined;
  if (rec.description !== undefined) {
    if (typeof rec.description !== "string") {
      throw new AgentFolderError(`${where}: description must be a string`);
    }
    description = rec.description.trim();
  }

  let model: ModelRef | undefined;
  if (rec.model !== undefined) {
    if (typeof rec.model !== "object" || rec.model === null || Array.isArray(rec.model)) {
      throw new AgentFolderError(`${where} requires model.provider and model.modelId`);
    }
    const modelRec = rec.model as Record<string, unknown>;
    const provider =
      typeof modelRec.provider === "string" ? modelRec.provider.trim() : "";
    const modelId =
      typeof modelRec.modelId === "string" ? modelRec.modelId.trim() : "";
    if (!provider || !modelId || Object.keys(modelRec).length !== 2) {
      throw new AgentFolderError(`${where} requires model.provider and model.modelId`);
    }
    model = { provider, modelId };
  } else if (options.requireModel) {
    throw new AgentFolderError(`${where} requires model.provider and model.modelId`);
  }

  let thinkingLevel: ThinkingLevel | undefined;
  if (rec.thinkingLevel !== undefined) {
    if (
      typeof rec.thinkingLevel !== "string" ||
      !VALID_THINKING_LEVELS.has(rec.thinkingLevel)
    ) {
      throw new AgentFolderError(
        `${where} has invalid thinkingLevel "${String(rec.thinkingLevel)}"`,
      );
    }
    thinkingLevel = rec.thinkingLevel as ThinkingLevel;
  }

  let tools: readonly string[] | undefined;
  if (rec.tools !== undefined) {
    if (
      !Array.isArray(rec.tools) ||
      !rec.tools.every((t) => typeof t === "string" && t.trim().length > 0)
    ) {
      throw new AgentFolderError(`${where}: tools must be a list of tool names`);
    }
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const tool of rec.tools as string[]) {
      const trimmed = tool.trim();
      if (seen.has(trimmed)) {
        throw new AgentFolderError(`${where}: tools names ${trimmed} twice`);
      }
      seen.add(trimmed);
      normalized.push(trimmed);
    }
    tools = normalized;
  }

  let maxTurns: number | undefined;
  if (rec.maxTurns !== undefined) {
    if (
      typeof rec.maxTurns !== "number" ||
      !Number.isInteger(rec.maxTurns) ||
      rec.maxTurns < 1
    ) {
      throw new AgentFolderError(`${where}: maxTurns must be an integer 1 or more`);
    }
    maxTurns = rec.maxTurns;
  }

  return {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
  };
}

/**
 * Render base `AGENTS.md` instructions together with XML-tagged `<skill name="...">` sections.
 */
export function renderAgentInstructions(
  instructions: string,
  skills: readonly Pick<SkillDefinition, "name" | "content">[],
): string {
  if (skills.length === 0) return instructions;
  const blocks = skills.map(
    (skill) => `<skill name="${skill.name}">\n${skill.content.trimEnd()}\n</skill>`,
  );
  return `${instructions.trimEnd()}\n\n${blocks.join("\n\n")}\n`;
}

/**
 * Assemble the exact system prompt sent to the model for an agent folder:
 * `AGENTS.md` instructions followed by a `## Skills` block with one
 * `### <skill name>` section per skill. Shared by `WorkspaceEngine` and the
 * eval harness so production runs and eval runs cannot drift.
 */
export function buildAgentSystemPrompt(agent: AgentDefinition): string {
  const skillBlock =
    agent.skills.length > 0
      ? "\n\n## Skills\n\n" +
        agent.skills
          .map((s) => `### ${s.name}\n${s.description ? `${s.description}\n\n` : ""}${s.content}`)
          .join("\n\n")
      : "";
  return `${agent.instructions}${skillBlock}`;
}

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
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestRaw);
  } catch (err) {
    throw new AgentFolderError(
      `invalid JSON in ${dir}/agent.json: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const settings = parseAgentSettings(manifest, {
    where: `${dir}/agent.json`,
    requireName: false,
    requireModel: true,
  });

  const folderName = dir.split("/").pop() ?? "";
  const name = settings.name ?? folderName;
  if (!name) throw new AgentFolderError(`${dir}/agent.json requires a non-empty "name"`);

  const model = settings.model!;
  assertProviderAllowed(model, policy);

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
    description: settings.description ?? "",
    model,
    thinkingLevel: settings.thinkingLevel ?? "medium",
    instructions,
    skills,
    tools: settings.tools ?? [],
    maxTurns: settings.maxTurns ?? 12,
  };
}
