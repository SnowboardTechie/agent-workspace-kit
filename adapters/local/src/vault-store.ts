import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { normalizeVaultPath, type VaultStore } from "@agent-workspace-kit/core";

const execFileAsync = promisify(execFile);

export interface FsGitVaultStoreOptions {
  /** Automatically stage and commit written vault files when `rootDir` is a Git repository. */
  readonly autoCommit?: boolean;
  /** Git author name fallback used only when committing in a repo without local git user config. */
  readonly commitAuthorName?: string;
  /** Git author email fallback used only when committing in a repo without local git user config. */
  readonly commitAuthorEmail?: string;
  /**
   * Optional read-only directory mounts mapped by top-level virtual prefix
   * (e.g. `{ agents: "/path/to/workspace/agents" }`). Writes into read-only
   * mounts are refused.
   */
  readonly readOnlyMounts?: Readonly<Record<string, string>>;
}

export class VaultSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultSecurityError";
  }
}

function assertSafeRelativeInput(raw: string): string {
  if (raw.includes("\0")) {
    throw new VaultSecurityError("vault path contains null byte");
  }
  const normalized = normalizeVaultPath(raw);
  const parts = normalized.split("/").filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === ".git")) {
    throw new VaultSecurityError(`refusing access to .git metadata: ${raw}`);
  }
  return normalized;
}

const GIT_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "LC_ALL",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
] as const;

function buildSafeGitEnv(): Record<string, string> {
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const key of GIT_ENV_ALLOWLIST) {
    const val = process.env[key];
    if (typeof val === "string") {
      env[key] = val;
    }
  }
  return env;
}

function resolveContainedPath(baseDir: string, relPath: string): string {
  const baseExists = existsSync(baseDir);
  const realBase = baseExists ? realpathSync(baseDir) : resolve(baseDir);
  const candidate = relPath ? resolve(realBase, ...relPath.split("/")) : realBase;
  if (candidate !== realBase && !candidate.startsWith(realBase + sep)) {
    throw new VaultSecurityError(`resolved path escapes vault root: ${relPath}`);
  }

  if (!baseExists) {
    return candidate;
  }

  // Verify the nearest existing ancestor inside `realBase` does not symlink outside `realBase`.
  let probe = candidate;
  while (probe !== realBase && !existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (existsSync(probe)) {
    const realProbe = realpathSync(probe);
    if (realProbe !== realBase && !realProbe.startsWith(realBase + sep)) {
      throw new VaultSecurityError(`symlink target escapes vault root: ${relPath}`);
    }
  }
  return candidate;
}

/**
 * Local filesystem + optional Git-backed Markdown `VaultStore`.
 *
 * Enforces strict path-traversal protection (refusing `..`, null bytes, `.git`
 * paths, and symlink escapes), performs atomic temp-file writes, and optionally
 * commits drafts into a local Git repository.
 */
export class FsGitVaultStore implements VaultStore {
  readonly rootDir: string;
  readonly #autoCommit: boolean;
  readonly #authorName: string;
  readonly #authorEmail: string;
  readonly #readOnlyMounts: ReadonlyMap<string, string>;

  constructor(rootDir: string, options: FsGitVaultStoreOptions = {}) {
    this.rootDir = resolve(rootDir);
    this.#autoCommit = options.autoCommit ?? false;
    this.#authorName = options.commitAuthorName ?? "agent-workspace-kit";
    this.#authorEmail = options.commitAuthorEmail ?? "workspace@example.invalid";

    const mounts = new Map<string, string>();
    if (options.readOnlyMounts) {
      for (const [prefix, dir] of Object.entries(options.readOnlyMounts)) {
        const cleanPrefix = assertSafeRelativeInput(prefix);
        if (cleanPrefix) {
          mounts.set(cleanPrefix, resolve(dir));
        }
      }
    }
    this.#readOnlyMounts = mounts;
  }

  #resolveTarget(
    rawRelPath: string,
    mode: "read" | "write",
  ): { readonly fullPath: string; readonly normalized: string; readonly mounted: boolean } {
    const normalized = assertSafeRelativeInput(rawRelPath);
    if (!normalized) {
      throw new VaultSecurityError("vault path must not be empty");
    }

    for (const [prefix, mountDir] of this.#readOnlyMounts.entries()) {
      if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
        if (mode === "write") {
          throw new VaultSecurityError(`refusing write into read-only mount "${prefix}": ${rawRelPath}`);
        }
        const sub = normalized === prefix ? "" : normalized.slice(prefix.length + 1);
        return {
          fullPath: resolveContainedPath(mountDir, sub),
          normalized,
          mounted: true,
        };
      }
    }

    return {
      fullPath: resolveContainedPath(this.rootDir, normalized),
      normalized,
      mounted: false,
    };
  }

  async readFile(relPath: string): Promise<string | undefined> {
    const target = this.#resolveTarget(relPath, "read");
    try {
      return await readFile(target.fullPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return undefined;
      }
      throw err;
    }
  }

  async writeFile(relPath: string, content: string, commitMessage?: string): Promise<void> {
    const target = this.#resolveTarget(relPath, "write");
    const dir = dirname(target.fullPath);
    await mkdir(dir, { recursive: true });
    // Re-check containment after mkdir to guard against symlink races.
    resolveContainedPath(this.rootDir, target.normalized);

    const tmpName = `.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
    const tmpPath = join(dir, tmpName);
    try {
      await writeFile(tmpPath, content, "utf8");
      await rename(tmpPath, target.fullPath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }

    if (this.#autoCommit) {
      await this.#gitCommitFile(
        target.normalized,
        commitMessage ?? `vault: update ${target.normalized}`,
      );
    }
  }

  async listFiles(prefix = ""): Promise<readonly string[]> {
    const normPrefix = prefix === "" ? "" : assertSafeRelativeInput(prefix);
    const results = new Set<string>();

    // Walk main vault root
    if (existsSync(this.rootDir)) {
      await this.#walkDir(this.rootDir, "", normPrefix, results);
    }

    // Walk read-only mounts
    for (const [mountPrefix, mountDir] of this.#readOnlyMounts.entries()) {
      const mountMatchesPrefix =
        normPrefix === "" ||
        mountPrefix === normPrefix ||
        mountPrefix.startsWith(`${normPrefix}/`) ||
        normPrefix.startsWith(`${mountPrefix}/`);
      if (!mountMatchesPrefix || !existsSync(mountDir)) continue;
      await this.#walkDir(mountDir, mountPrefix, normPrefix, results);
    }

    return [...results].sort();
  }

  async #walkDir(
    baseDir: string,
    virtualPrefix: string,
    filterPrefix: string,
    out: Set<string>,
  ): Promise<void> {
    const realBase = realpathSync(baseDir);
    const stack: string[] = [realBase];
    while (stack.length > 0) {
      const current = stack.pop()!;
      const entries = await readdir(current, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.toLowerCase() === ".git" || entry.name.startsWith(".tmp.")) continue;
        const full = join(current, entry.name);
        if (entry.isSymbolicLink()) {
          // Skip symlinks pointing outside the base directory.
          try {
            const real = realpathSync(full);
            if (real !== realBase && !real.startsWith(realBase + sep)) {
              continue;
            }
          } catch {
            continue;
          }
        }
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile()) {
          const relFromBase = relative(realBase, full).split(sep).join("/");
          const virtualPath = virtualPrefix ? `${virtualPrefix}/${relFromBase}` : relFromBase;
          if (
            filterPrefix === "" ||
            virtualPath === filterPrefix ||
            virtualPath.startsWith(`${filterPrefix}/`)
          ) {
            out.add(virtualPath);
          }
        }
      }
    }
  }

  async #gitCommitFile(relPath: string, message: string): Promise<void> {
    const gitEnv = buildSafeGitEnv();
    const baseArgs = ["-c", "core.hooksPath=/dev/null", "-C", this.rootDir];

    // Only commit when rootDir is inside a git work tree.
    try {
      await execFileAsync("git", [...baseArgs, "rev-parse", "--is-inside-work-tree"], {
        env: gitEnv,
      });
    } catch {
      return;
    }

    await execFileAsync("git", [...baseArgs, "add", "--", relPath], { env: gitEnv });

    // Check whether anything is actually staged before running git commit.
    try {
      await execFileAsync(
        "git",
        [...baseArgs, "diff", "--cached", "--quiet", "--", relPath],
        { env: gitEnv },
      );
      return; // exit 0 means no staged changes
    } catch {
      // exit 1 means there are staged changes to commit
    }

    await execFileAsync(
      "git",
      [
        ...baseArgs,
        "-c",
        `user.name=${this.#authorName}`,
        "-c",
        `user.email=${this.#authorEmail}`,
        "commit",
        "--no-gpg-sign",
        "-m",
        message,
        "--",
        relPath,
      ],
      { env: gitEnv },
    );
  }
}
