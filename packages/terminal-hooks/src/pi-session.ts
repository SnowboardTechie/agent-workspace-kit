import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { InteractionState } from "@agent-workspace-kit/core";

export const PI_SESSION_VERSION = 3;
export const DEFAULT_BRIEFING_CUSTOM_TYPE = "agent-tab-briefing";

export interface PiBriefingSessionOptions {
  /** Session ID written to the header (Pi accepts letters, digits, `.`, `_`, `-`). */
  readonly sessionId: string;
  readonly cwd: string;
  /** Session name shown in Pi's session selector. Omit to skip the `session_info` entry. */
  readonly title?: string;
  readonly briefingMarkdown: string;
  readonly customType?: string;
  /** ISO 8601 timestamp for every entry (default: now). */
  readonly timestamp?: string;
}

const SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;

function entryId(seed: string, index: number): string {
  // Deterministic 8-hex-character IDs keep generated files reproducible for a given session ID.
  let h = 0x811c9dc5 ^ index;
  for (const ch of `${seed}#${index}`) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * Build a Pi v3 session `.jsonl` whose only conversation entry is a displayed `custom_message`
 * carrying the briefing. Opening it with `pi --session <file>` shows the briefing without spending
 * any model tokens until the user sends a message.
 */
export function createPiBriefingSessionJsonl(opts: PiBriefingSessionOptions): string {
  if (!SESSION_ID_RE.test(opts.sessionId)) {
    throw new Error(`Invalid Pi session ID ${JSON.stringify(opts.sessionId)}`);
  }
  const timestamp = opts.timestamp ?? new Date().toISOString();
  const lines: object[] = [
    { type: "session", version: PI_SESSION_VERSION, id: opts.sessionId, timestamp, cwd: opts.cwd },
  ];
  let parentId: string | null = null;
  let index = 0;
  if (opts.title !== undefined && opts.title.trim() !== "") {
    const id = entryId(opts.sessionId, index++);
    lines.push({ type: "session_info", id, parentId, timestamp, name: opts.title });
    parentId = id;
  }
  lines.push({
    type: "custom_message",
    id: entryId(opts.sessionId, index++),
    parentId,
    timestamp,
    customType: opts.customType ?? DEFAULT_BRIEFING_CUSTOM_TYPE,
    content: opts.briefingMarkdown,
    display: true,
  });
  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

/** Write `content` atomically: a `0600` temporary file in the same directory, then rename. */
export function writeFileAtomic(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, content, { mode, flag: "wx" });
    renameSync(tmp, filePath);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function writePiBriefingSessionFile(filePath: string, opts: PiBriefingSessionOptions): string {
  writeFileAtomic(filePath, createPiBriefingSessionJsonl(opts));
  return filePath;
}

/**
 * Classify a Pi session file: `"untouched"` when it parses cleanly and holds no `message` entries
 * (a seeded briefing has only the header, `session_info`, `custom_message`, and Pi lifecycle
 * entries such as `thinking_level_change`), `"interacted"` once any `message` entry exists (user
 * prompts, `!bash` executions, assistant replies), and `"unknown"` when the file is missing,
 * unreadable, or malformed (so callers fail closed and never retire it).
 */
export function inspectPiSessionInteraction(sessionFilePath: string): InteractionState {
  let raw: string;
  try {
    raw = readFileSync(sessionFilePath, "utf8");
  } catch {
    return "unknown";
  }
  const lines = raw.split("\n").filter((line) => line.trim() !== "");
  if (lines.length === 0) return "unknown";
  let interacted = false;
  for (const [i, line] of lines.entries()) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      return "unknown";
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return "unknown";
    const rec = entry as Record<string, unknown>;
    if (i === 0) {
      if (rec.type !== "session") return "unknown";
      continue;
    }
    if (rec.type === "message") interacted = true;
  }
  return interacted ? "interacted" : "untouched";
}
