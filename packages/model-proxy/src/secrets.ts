import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ModelProxyConfigFile, ProviderConfig } from "./types.ts";

const GENERIC_SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{16,}\b/g,
  /\bawk_grant_[0-9a-f]{16,}\b/gi,
  /(Authorization\s*:\s*Bearer\s+)[^\s"',}]+/gi,
  /(x-api-key\s*:\s*)[^\s"',}]+/gi,
  /(x-goog-api-key\s*:\s*)[^\s"',}]+/gi,
];

/**
 * Resolve a provider's secret from inline config, environment variable, or
 * local secret file. Returns `undefined` when no key is configured (e.g. local
 * Ollama). Never throws with the secret value included.
 */
export function resolveProviderSecret(
  config: ProviderConfig,
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly baseDir?: string;
  } = {},
): string | undefined {
  if (typeof config.apiKey === "string" && config.apiKey.trim().length > 0) {
    return config.apiKey.trim();
  }
  if (config.apiKeyEnv) {
    const env = options.env ?? process.env;
    const raw = env[config.apiKeyEnv];
    if (typeof raw === "string" && raw.trim().length > 0) {
      return raw.trim();
    }
  }
  if (config.apiKeyFile) {
    const baseDir = options.baseDir ?? process.cwd();
    const targetPath = isAbsolute(config.apiKeyFile)
      ? config.apiKeyFile
      : resolve(baseDir, config.apiKeyFile);
    const raw = readFileSync(targetPath, "utf8").trim();
    if (raw.length > 0) {
      return raw;
    }
  }
  return undefined;
}

/**
 * Scrub every known secret value and common credential pattern from an error
 * message or log string before exposing it outside the proxy boundary.
 */
export function redactSecrets(text: string, knownSecrets: Iterable<string>): string {
  let scrubbed = text;
  for (const secret of knownSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length < 4) continue;
    scrubbed = scrubbed.split(trimmed).join("[REDACTED]");
  }
  for (const pattern of GENERIC_SECRET_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, (match, prefix?: string) => {
      if (typeof prefix === "string" && prefix.length > 0) {
        return `${prefix}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return scrubbed;
}

/**
 * Load a JSON model-proxy configuration file from disk.
 */
export function loadModelProxyConfig(filePath: string): ModelProxyConfigFile {
  const raw = readFileSync(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in model proxy config (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Model proxy config (${filePath}) must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (!obj.providers || typeof obj.providers !== "object" || Array.isArray(obj.providers)) {
    throw new Error(`Model proxy config (${filePath}) requires a "providers" object`);
  }
  return parsed as ModelProxyConfigFile;
}
