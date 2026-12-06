import { normalizeVaultPath, type VaultStore } from "@agent-workspace-kit/core";
import type { DoStorageLike, FetchLike } from "./do-store.ts";
import {
  cancelStreamQuietly,
  DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES,
  isRedirectResponse,
  PayloadTooLargeError,
  readBoundedText,
  readTruncatedText,
  validateUpstreamBaseUrl,
} from "./http-utils.ts";
import { summarizeSafeError } from "./redact.ts";

export class VaultPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultPathError";
  }
}

export class GitHubVaultError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "GitHubVaultError";
    this.status = status;
  }
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ENCODED_TRAVERSAL_RE = /%2e|%2f|%5c|%00/i;
const REPO_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

/**
 * Strict path validator shared by serverless vault implementations.
 * Blocks null bytes, query/fragment injection, URL-encoded traversal, `..`,
 * and any `.git` path segment (case-insensitive).
 */
export function assertSafeVaultRelPath(
  raw: string,
  options: { readonly allowEmpty?: boolean } = {},
): string {
  if (CONTROL_CHAR_RE.test(raw) || raw.includes("?") || raw.includes("#")) {
    throw new VaultPathError(`vault path contains forbidden characters: ${raw}`);
  }
  if (ENCODED_TRAVERSAL_RE.test(raw)) {
    throw new VaultPathError(`vault path contains forbidden encoded characters: ${raw}`);
  }
  let normalized: string;
  try {
    normalized = normalizeVaultPath(raw);
  } catch (err) {
    throw new VaultPathError(err instanceof Error ? err.message : String(err));
  }
  if (!options.allowEmpty && normalized.length === 0) {
    throw new VaultPathError("vault path must be non-empty");
  }
  if (normalized.length > 0) {
    for (const segment of normalized.split("/")) {
      if (segment.toLowerCase() === ".git") {
        throw new VaultPathError(`vault path forbids ".git" segment: ${raw}`);
      }
    }
  }
  return normalized;
}

/**
 * Web-standard UTF-8 -> Base64 encoder (no Node `Buffer` dependency).
 */
export function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/**
 * Web-standard Base64 -> UTF-8 decoder (strips whitespace/newlines emitted by
 * GitHub's Contents API, no Node `Buffer` dependency).
 */
export function decodeUtf8Base64(base64: string): string {
  const cleaned = base64.replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

interface StoredVaultEntry {
  readonly content: string;
  readonly updatedAt: string;
  readonly commitMessage?: string;
}

export interface KvOverlayVaultStoreOptions {
  /** Storage key prefix inside DO storage (default `"vault:"`). */
  readonly keyPrefix?: string;
  /** Optional seeded template files (overridden by any persisted DO write). */
  readonly seed?: Readonly<Record<string, string>>;
  /** Optional read-through base vault (e.g. GitHubApiVaultStore). */
  readonly base?: VaultStore;
  /** Clock provider for deterministic tests. */
  readonly now?: () => Date;
}

/**
 * Durable Object storage-backed `VaultStore` with optional seeded templates or
 * read-through base vault.
 *
 * Ideal for zero-config cloud tryouts, starter templates, and fast draft
 * persistence without local disk or git binaries.
 */
export class KvOverlayVaultStore implements VaultStore {
  readonly #storage: DoStorageLike;
  readonly #prefix: string;
  readonly #seed = new Map<string, string>();
  readonly #base?: VaultStore;
  readonly #now: () => Date;

  constructor(storage: DoStorageLike, options: KvOverlayVaultStoreOptions = {}) {
    this.#storage = storage;
    this.#prefix = options.keyPrefix ?? "vault:";
    this.#base = options.base;
    this.#now = options.now ?? (() => new Date());

    if (options.seed) {
      for (const [path, content] of Object.entries(options.seed)) {
        const norm = assertSafeVaultRelPath(path);
        this.#seed.set(norm, content);
      }
    }
  }

  async readFile(relPath: string): Promise<string | undefined> {
    const norm = assertSafeVaultRelPath(relPath);
    const stored = await this.#storage.get<StoredVaultEntry | string>(`${this.#prefix}${norm}`);
    if (stored !== undefined) {
      return typeof stored === "string" ? stored : stored.content;
    }
    if (this.#base) {
      const fromBase = await this.#base.readFile(norm);
      if (fromBase !== undefined) return fromBase;
    }
    return this.#seed.get(norm);
  }

  async writeFile(relPath: string, content: string, commitMessage?: string): Promise<void> {
    const norm = assertSafeVaultRelPath(relPath);
    const entry: StoredVaultEntry = {
      content,
      updatedAt: this.#now().toISOString(),
      commitMessage,
    };
    await this.#storage.put(`${this.#prefix}${norm}`, entry);
  }

  async listFiles(prefix = ""): Promise<readonly string[]> {
    const normPrefix = assertSafeVaultRelPath(prefix, { allowEmpty: true });
    const matchesPrefix = (path: string): boolean =>
      normPrefix === "" || path === normPrefix || path.startsWith(`${normPrefix}/`);

    const paths = new Set<string>();

    const storedEntries = await this.#storage.list<StoredVaultEntry | string>({
      prefix: `${this.#prefix}${normPrefix}`,
    });
    for (const fullKey of storedEntries.keys()) {
      const rel = fullKey.slice(this.#prefix.length);
      if (matchesPrefix(rel)) {
        paths.add(rel);
      }
    }

    if (this.#base) {
      for (const rel of await this.#base.listFiles(normPrefix)) {
        if (matchesPrefix(rel)) {
          paths.add(rel);
        }
      }
    }

    for (const rel of this.#seed.keys()) {
      if (matchesPrefix(rel)) {
        paths.add(rel);
      }
    }

    return [...paths].sort();
  }
}

const DEFAULT_GITHUB_API_BASE = "https://api.github.com";
const DEFAULT_GITHUB_TIMEOUT_MS = 30_000;

export interface GitHubApiVaultStoreConfig {
  readonly owner: string;
  readonly repo: string;
  readonly token: string;
  readonly branch?: string;
  /** Optional subdirectory inside the repository (e.g. `"vault"`). */
  readonly rootPrefix?: string;
  /** GitHub REST API base URL (default `"https://api.github.com"`; must use `https://`). */
  readonly apiBaseUrl?: string;
  readonly userAgent?: string;
  /** Maximum recursive directory depth for `listFiles` (default `16`). */
  readonly maxListDepth?: number;
  /** Outbound request timeout in ms (default `30_000`, i.e. 30 seconds). */
  readonly requestTimeoutMs?: number;
  /** Maximum upstream response body size in bytes (default 8 MiB). */
  readonly maxResponseBytes?: number;
  /**
   * Opt-in escape hatch allowing `http://` API base URLs strictly for
   * local/offline tests. Never enabled by default and never wired from env.
   */
  readonly allowInsecureHttpForTests?: boolean;
  /** Injectable Web-standard `fetch` for offline deterministic tests. */
  readonly fetch?: FetchLike;
}

interface GitHubContentItem {
  readonly type?: string;
  readonly path?: string;
  readonly sha?: string;
  readonly content?: string;
  readonly encoding?: string;
}

/**
 * Serverless Git-backed `VaultStore` speaking the GitHub Contents REST API
 * (`GET/PUT /repos/{owner}/{repo}/contents/{path}`) over standard Web `fetch`.
 *
 * Designed for Cloudflare Workers/DO isolates with zero local disk or git CLI:
 * - enforces strict path-traversal and `.git` segment validation before every request,
 * - enforces `https://` API base URLs, `redirect: "manual"` with explicit 3xx
 *   rejection, `AbortController` timeouts, and bounded response reads,
 * - keeps the GitHub token private and redacts it from every thrown error, and
 * - supports recursive `listFiles` so `loadAgentFolder` works identically to local disk.
 */
export class GitHubApiVaultStore implements VaultStore {
  readonly #owner: string;
  readonly #repo: string;
  readonly #branch: string;
  readonly #rootPrefix: string;
  readonly #token: string;
  readonly #apiBaseUrl: string;
  readonly #userAgent: string;
  readonly #maxListDepth: number;
  readonly #requestTimeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #allowInsecureHttpForTests: boolean;
  readonly #fetch: FetchLike;

  constructor(config: GitHubApiVaultStoreConfig) {
    const owner = config.owner.trim();
    const repo = config.repo.trim();
    const token = config.token.trim();
    const branch = (config.branch ?? "main").trim();

    if (!owner || !REPO_SEGMENT_RE.test(owner) || owner === "." || owner === "..") {
      throw new GitHubVaultError(`invalid GitHub owner "${config.owner}"`);
    }
    if (!repo || !REPO_SEGMENT_RE.test(repo) || repo === "." || repo === "..") {
      throw new GitHubVaultError(`invalid GitHub repo "${config.repo}"`);
    }
    if (!branch || CONTROL_CHAR_RE.test(branch)) {
      throw new GitHubVaultError("invalid GitHub branch");
    }
    if (!token) {
      throw new GitHubVaultError("GitHub token secret is required");
    }

    const allowInsecureHttpForTests = config.allowInsecureHttpForTests === true;
    const rawApiBase = config.apiBaseUrl?.trim() || DEFAULT_GITHUB_API_BASE;
    let validatedBaseUrl: string;
    try {
      validatedBaseUrl = validateUpstreamBaseUrl(rawApiBase, {
        allowInsecureHttpForTests,
        label: "GitHub apiBaseUrl",
      });
    } catch (err) {
      throw new GitHubVaultError(err instanceof Error ? err.message : String(err));
    }

    this.#owner = owner;
    this.#repo = repo;
    this.#branch = branch;
    this.#rootPrefix = config.rootPrefix
      ? assertSafeVaultRelPath(config.rootPrefix, { allowEmpty: true })
      : "";
    this.#token = token;
    this.#apiBaseUrl = validatedBaseUrl;
    this.#userAgent = config.userAgent ?? "agent-workspace-kit-cloudflare-do/0.1.0";
    this.#maxListDepth = Math.max(1, Math.floor(config.maxListDepth ?? 16));
    this.#requestTimeoutMs = Math.max(
      1,
      Math.floor(config.requestTimeoutMs ?? DEFAULT_GITHUB_TIMEOUT_MS),
    );
    this.#maxResponseBytes = Math.max(
      1,
      Math.floor(config.maxResponseBytes ?? DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES),
    );
    this.#allowInsecureHttpForTests = allowInsecureHttpForTests;
    this.#fetch = config.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async readFile(relPath: string): Promise<string | undefined> {
    const normRel = assertSafeVaultRelPath(relPath);
    const repoPath = this.#toRepoPath(normRel);
    const url = this.#contentsUrl(repoPath, this.#branch);
    const res = await this.#request(
      url,
      { method: "GET" },
      `readFile(${normRel})`,
      { allowNotFound: true },
    );

    if (res.status === 404) {
      return undefined;
    }

    const payload = this.#parseJson<GitHubContentItem | GitHubContentItem[]>(
      res.text,
      `readFile(${normRel})`,
      res.status,
    );
    if (Array.isArray(payload) || payload.type !== "file" || typeof payload.content !== "string") {
      return undefined;
    }

    if (payload.encoding === undefined || payload.encoding === "base64") {
      return decodeUtf8Base64(payload.content);
    }
    return payload.content;
  }

  async writeFile(relPath: string, content: string, commitMessage?: string): Promise<void> {
    const normRel = assertSafeVaultRelPath(relPath);
    const repoPath = this.#toRepoPath(normRel);

    // Fetch existing blob SHA so updates commit cleanly onto the branch head.
    let existingSha: string | undefined;
    const probeRes = await this.#request(
      this.#contentsUrl(repoPath, this.#branch),
      { method: "GET" },
      `writeFile-probe(${normRel})`,
      { allowNotFound: true },
    );

    if (probeRes.status === 200) {
      const existing = this.#parseJson<GitHubContentItem | GitHubContentItem[]>(
        probeRes.text,
        `writeFile-probe(${normRel})`,
        probeRes.status,
      );
      if (Array.isArray(existing)) {
        throw new GitHubVaultError(`cannot writeFile over directory path: ${normRel}`, 409);
      }
      if (existing.type === "file" && typeof existing.sha === "string") {
        existingSha = existing.sha;
      }
    }

    const body: Record<string, unknown> = {
      message: commitMessage?.trim() || `workspace vault: update ${normRel}`,
      content: encodeUtf8Base64(content),
      branch: this.#branch,
    };
    if (existingSha) {
      body.sha = existingSha;
    }

    await this.#request(
      this.#contentsUrl(repoPath),
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      `writeFile(${normRel})`,
      { readBody: false },
    );
  }

  async listFiles(prefix = ""): Promise<readonly string[]> {
    const normPrefix = assertSafeVaultRelPath(prefix, { allowEmpty: true });
    const repoPath = this.#toRepoPath(normPrefix);
    const results: string[] = [];
    await this.#walkContents(repoPath, 0, results);
    results.sort();
    return results;
  }

  async #walkContents(repoPath: string, depth: number, out: string[]): Promise<void> {
    const url = this.#contentsUrl(repoPath, this.#branch);
    const res = await this.#request(
      url,
      { method: "GET" },
      `listFiles(${repoPath || "/"})`,
      { allowNotFound: true },
    );

    if (res.status === 404) {
      return;
    }

    const payload = this.#parseJson<GitHubContentItem | GitHubContentItem[]>(
      res.text,
      `listFiles(${repoPath || "/"})`,
      res.status,
    );
    if (Array.isArray(payload)) {
      for (const entry of payload) {
        if (!entry || typeof entry.path !== "string") continue;
        if (entry.type === "file") {
          const rel = this.#fromRepoPath(entry.path);
          if (rel !== undefined) out.push(rel);
        } else if (entry.type === "dir" && depth < this.#maxListDepth) {
          const safeDir = assertSafeVaultRelPath(entry.path);
          await this.#walkContents(safeDir, depth + 1, out);
        }
      }
      return;
    }

    if (payload && payload.type === "file" && typeof payload.path === "string") {
      const rel = this.#fromRepoPath(payload.path);
      if (rel !== undefined) out.push(rel);
    }
  }

  #toRepoPath(normRel: string): string {
    if (!this.#rootPrefix) return normRel;
    if (!normRel) return this.#rootPrefix;
    return `${this.#rootPrefix}/${normRel}`;
  }

  #fromRepoPath(repoPath: string): string | undefined {
    const clean = repoPath.replace(/^\/+/, "");
    if (!this.#rootPrefix) return clean;
    if (clean === this.#rootPrefix) return "";
    if (clean.startsWith(`${this.#rootPrefix}/`)) {
      return clean.slice(this.#rootPrefix.length + 1);
    }
    return undefined;
  }

  #contentsUrl(repoPath: string, ref?: string): string {
    const encodedOwner = encodeURIComponent(this.#owner);
    const encodedRepo = encodeURIComponent(this.#repo);
    const encodedPath = repoPath
      ? repoPath
          .split("/")
          .map((seg) => encodeURIComponent(seg))
          .join("/")
      : "";
    const base = `${this.#apiBaseUrl}/repos/${encodedOwner}/${encodedRepo}/contents${encodedPath ? `/${encodedPath}` : ""}`;
    return ref ? `${base}?ref=${encodeURIComponent(ref)}` : base;
  }

  async #request(
    url: string,
    init: RequestInit,
    op: string,
    options: { readonly allowNotFound?: boolean; readonly readBody?: boolean } = {},
  ): Promise<{ readonly status: number; readonly ok: boolean; readonly text: string }> {
    const parsedUrl = new URL(url);
    if (
      parsedUrl.protocol !== "https:" &&
      !(this.#allowInsecureHttpForTests && parsedUrl.protocol === "http:")
    ) {
      throw new GitHubVaultError(
        `GitHub API URL must use https:// during ${op} (got "${parsedUrl.protocol}")`,
      );
    }

    const headers = new Headers(init.headers);
    headers.set("accept", "application/vnd.github+json");
    headers.set("authorization", `Bearer ${this.#token}`);
    headers.set("x-github-api-version", "2022-11-28");
    headers.set("user-agent", this.#userAgent);

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#requestTimeoutMs);

    try {
      let res: Response;
      try {
        res = await this.#fetch(url, {
          ...init,
          headers,
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (err) {
        if (timedOut) {
          throw new GitHubVaultError(
            `GitHub API request timed out after ${this.#requestTimeoutMs}ms during ${op}`,
          );
        }
        const raw = err instanceof Error ? err.message : String(err);
        const safe = summarizeSafeError(raw, [this.#token]);
        throw new GitHubVaultError(`GitHub API network error during ${op}: ${safe}`);
      }

      if (isRedirectResponse(res)) {
        await cancelStreamQuietly(res.body);
        throw new GitHubVaultError(
          `GitHub API returned redirect HTTP ${res.status} during ${op} (refused to prevent credential forwarding)`,
          res.status,
        );
      }

      if (options.allowNotFound && res.status === 404) {
        await cancelStreamQuietly(res.body);
        return { status: 404, ok: false, text: "" };
      }

      if (!res.ok) {
        let detail = "";
        try {
          detail = summarizeSafeError(await readTruncatedText(res), [this.#token]);
        } catch {
          detail = "";
        }
        const suffix = detail ? `: ${detail}` : "";
        throw new GitHubVaultError(
          `GitHub API ${op} failed (HTTP ${res.status})${suffix}`,
          res.status,
        );
      }

      if (options.readBody === false) {
        await cancelStreamQuietly(res.body);
        return { status: res.status, ok: true, text: "" };
      }

      try {
        const text = await readBoundedText(res, this.#maxResponseBytes);
        return { status: res.status, ok: true, text };
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          throw new GitHubVaultError(
            `GitHub API response exceeded maximum size of ${this.#maxResponseBytes} bytes during ${op}`,
            res.status,
          );
        }
        if (timedOut) {
          throw new GitHubVaultError(
            `GitHub API response timed out after ${this.#requestTimeoutMs}ms during ${op}`,
            res.status,
          );
        }
        const raw = err instanceof Error ? err.message : String(err);
        const safe = summarizeSafeError(raw, [this.#token]);
        throw new GitHubVaultError(`GitHub API response error during ${op}: ${safe}`, res.status);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  #parseJson<T>(text: string, op: string, status: number): T {
    try {
      return JSON.parse(text) as T;
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const safe = summarizeSafeError(raw, [this.#token]);
      throw new GitHubVaultError(`GitHub API returned invalid JSON during ${op}: ${safe}`, status);
    }
  }
}
