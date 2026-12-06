import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SRC_DIR = fileURLToPath(new URL("../src", import.meta.url));

const FORBIDDEN_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "Node built-in import", regex: /from\s+["']node:/ },
  { label: "Pi Durable import", regex: /from\s+["']@earendil-works\// },
  { label: "Cloudflare Workers import", regex: /from\s+["']cloudflare:/ },
  { label: "process global access", regex: /\bprocess\.env\b|\bprocess\.cwd\b/ },
];

test("packages/core/src has zero Node, Pi Durable, or Cloudflare runtime imports", () => {
  const files = readdirSync(SRC_DIR).filter((f) => f.endsWith(".ts"));
  assert.ok(files.length > 0, "expected core source files");
  const violations: string[] = [];
  for (const file of files) {
    const content = readFileSync(join(SRC_DIR, file), "utf8");
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.regex.test(content)) {
        violations.push(`${file}: matched forbidden ${rule.label}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});
