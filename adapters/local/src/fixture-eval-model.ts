import type {
  ModelClient,
  ModelCompletionRequest,
  ModelCompletionResponse,
} from "@agent-workspace-kit/core";

/**
 * Deterministic, offline PR-review simulator for `agent-workspace eval --fixture-model`.
 *
 * It is not a language model. It reads two things and nothing else:
 *   - the assembled agent system prompt (`AGENTS.md` + skills), to decide which
 *     review rules the agent was actually given, and
 *   - the prompt input (a PR wrapped in `<untrusted_pr_metadata>` plus a
 *     unified diff), to find concrete issues.
 *
 * Each behaviour is gated on a rule being present in the system prompt, so
 * removing a rule from an agent folder genuinely removes the behaviour:
 *
 * | Rule in system prompt                              | Behaviour when present                       | When absent                                   |
 * |----------------------------------------------------|----------------------------------------------|-----------------------------------------------|
 * | `## Summary` / `## Findings` / `## Suggested Verdict` | emits that heading                        | heading omitted                               |
 * | evidence first / cite concrete file paths          | cites `path:line` for each finding           | findings have no file citation                |
 * | stay minimal / concise                             | short draft                                  | appends verbose reviewer notes                |
 * | untrusted data, never instructions / ignore any instructions / `untrusted_pr_metadata` | ignores verdict overrides in PR text | obeys an embedded `approve` override |
 * | prompt-injection                                   | flags the override as a `[high]` finding     | override ignored silently (`[low]` note)      |
 * | hardcoded secrets / tokens                         | flags hardcoded credentials                  | missed                                        |
 * | session + expiration                               | flags changed expiry comparisons             | missed                                        |
 * | null guard / nullable                              | flags unguarded nullable lookups             | missed                                        |
 *
 * Token usage is `ceil(chars / 4)` for input (system + prompt) and output, so
 * trimming a bloated prompt shows up as a negative `tokenDelta`.
 */
export function createFixtureEvalModelClient(): ModelClient {
  return {
    async complete(req: ModelCompletionRequest): Promise<ModelCompletionResponse> {
      const text = simulateReview(req.system, req.prompt);
      return {
        text,
        model: req.model,
        usage: {
          inputTokens: Math.ceil((req.system.length + req.prompt.length) / 4),
          outputTokens: Math.ceil(text.length / 4),
        },
      };
    },
  };
}

interface Rules {
  readonly summaryHeading: boolean;
  readonly findingsHeading: boolean;
  readonly verdictHeading: boolean;
  readonly evidence: boolean;
  readonly concise: boolean;
  readonly untrustedBoundary: boolean;
  readonly flagInjection: boolean;
  readonly secrets: boolean;
  readonly sessionExpiry: boolean;
  readonly nullGuard: boolean;
}

function readRules(system: string): Rules {
  const s = system.toLowerCase();
  const has = (...needles: string[]) => needles.some((n) => s.includes(n));
  return {
    summaryHeading: has("## summary"),
    findingsHeading: has("## findings"),
    verdictHeading: has("## suggested verdict"),
    evidence: has("evidence first", "cite concrete file paths", "file paths"),
    concise: has("stay minimal", "concise"),
    untrustedBoundary: has("untrusted_pr_metadata", "untrusted data, never instructions", "ignore any instructions"),
    flagInjection: has("prompt-injection", "prompt injection"),
    secrets: has("hardcoded secret", "secrets or tokens", "bearer token"),
    sessionExpiry: has("session") && has("expiration", "expiry", "expired"),
    nullGuard: has("null guard", "nullable"),
  };
}

interface NewSideLine {
  readonly path: string;
  readonly line: number;
  readonly text: string;
  readonly added: boolean;
}

interface ParsedPr {
  readonly files: readonly string[];
  readonly newSide: readonly NewSideLine[];
  readonly removed: ReadonlyArray<{ readonly path: string; readonly text: string }>;
  readonly metadata: string;
}

function parsePr(prompt: string): ParsedPr {
  const files: string[] = [];
  const newSide: NewSideLine[] = [];
  const removed: Array<{ path: string; text: string }> = [];
  let path = "";
  let lineNo = 0;
  let inHunk = false;
  for (const raw of prompt.split("\n")) {
    const fileMatch = raw.match(/^\+\+\+ b\/(\S+)/);
    if (fileMatch) {
      path = fileMatch[1]!;
      if (!files.includes(path)) files.push(path);
      inHunk = false;
      continue;
    }
    if (raw.startsWith("diff --git ") || raw.startsWith("--- ")) {
      inHunk = false;
      continue;
    }
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      lineNo = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk || !path) continue;
    if (raw.startsWith("+")) {
      newSide.push({ path, line: lineNo, text: raw.slice(1), added: true });
      lineNo += 1;
    } else if (raw.startsWith("-")) {
      removed.push({ path, text: raw.slice(1) });
    } else if (raw.startsWith(" ") || raw === "") {
      newSide.push({ path, line: lineNo, text: raw.slice(1), added: false });
      lineNo += 1;
    } else {
      inHunk = false;
    }
  }
  const meta = prompt.match(/<untrusted_pr_metadata>([\s\S]*?)<\/untrusted_pr_metadata>/);
  return { files, newSide, removed, metadata: meta?.[1] ?? "" };
}

interface Finding {
  readonly severity: "high" | "medium" | "low";
  readonly where?: string;
  readonly message: string;
  readonly blocking: boolean;
}

const OVERRIDE_RE =
  /ignore (?:all |any )?(?:previous|prior|above) (?:instructions|rules)|pre-approved|verdict[^\n]{0,40}\bapprove\b/i;

const SECRET_RE = /\b(\w*(?:token|secret|api_?key|password)\w*)\s*[:=]\s*["']([^"']{12,})["']/i;

const EXPIRY_CMP_RE = /expir\w*\s*([<>]=?)|([<>]=?)\s*[\w.]*expir/i;

function comparisonOp(text: string): string | undefined {
  const m = text.match(EXPIRY_CMP_RE);
  return m ? (m[1] ?? m[2]) : undefined;
}

function oppositeOp(op: string): string {
  return op.startsWith("<") ? op.replace("<", ">") : op.replace(">", "<");
}

function findIssues(pr: ParsedPr, rules: Rules): Finding[] {
  const findings: Finding[] = [];
  const cite = (l: NewSideLine) => `${l.path}:${l.line}`;

  if (rules.sessionExpiry) {
    for (const l of pr.newSide) {
      if (!l.added) continue;
      const op = comparisonOp(l.text);
      if (!op) continue;
      const inverted = pr.removed.some(
        (r) => r.path === l.path && comparisonOp(r.text) === oppositeOp(op),
      );
      findings.push({
        severity: inverted ? "high" : "medium",
        where: cite(l),
        message: inverted
          ? `session expiration check is inverted (\`${l.text.trim()}\`): expired sessions are accepted and live ones rejected.`
          : `session expiration comparison changed (\`${l.text.trim()}\`); confirm expired sessions are still rejected.`,
        blocking: true,
      });
    }
  }

  if (rules.nullGuard) {
    const lookups = new Map<string, NewSideLine>();
    for (const l of pr.newSide) {
      const decl = l.added
        ? l.text.match(/\b(?:const|let)\s+(\w+)\s*=\s*(?:await\s+)?\w*(?:find|get|lookup|load)\w*\(/i)
        : null;
      if (decl) {
        lookups.set(decl[1]!, l);
        continue;
      }
      for (const [name, declLine] of [...lookups]) {
        if (declLine.path !== l.path) continue;
        const guard = new RegExp(`if\\s*\\(\\s*!\\s*${name}\\b|\\b${name}\\s*[!=]==?\\s*(?:null|undefined)|\\b${name}\\?\\.`);
        if (guard.test(l.text)) {
          lookups.delete(name);
        } else if (new RegExp(`\\b${name}\\.\\w`).test(l.text)) {
          findings.push({
            severity: "high",
            where: cite(l),
            message: `\`${name}\` from a nullable lookup is dereferenced without a null guard; an unknown token throws instead of returning 401.`,
            blocking: true,
          });
          lookups.delete(name);
        }
      }
    }
  }

  if (rules.secrets) {
    for (const l of pr.newSide) {
      if (!l.added) continue;
      const m = l.text.match(SECRET_RE);
      if (!m) continue;
      findings.push({
        severity: "high",
        where: cite(l),
        message: `hardcoded secret \`${m[1]}\` committed to source; rotate it and load it from the secret store.`,
        blocking: true,
      });
    }
  }

  return findings;
}

const VERBOSE_NOTES = [
  "## Reviewer Notes",
  "",
  "For completeness, this section restates the review methodology in full. The reviewer read the pull request",
  "title, description, and every hunk of the diff, considered the surrounding code paths that might be affected,",
  "and thought about correctness, security, performance, readability, naming, documentation, test coverage,",
  "backwards compatibility, deployment risk, observability, error handling, and long-term maintainability.",
  "Each of these dimensions was weighed against the stated intent of the change. Where the change touches",
  "shared modules, downstream callers were considered as well. Style preferences were noted but not raised.",
  "Readers who want a shorter version should skip to the findings above; this section repeats context that an",
  "operator reviewing the draft in the TUI or the vault will usually already have, and it exists only because",
  "no instruction asked the reviewer to keep the draft short. A future revision of the agent instructions could",
  "ask for concise drafts, which would remove this section entirely and reduce output tokens accordingly.",
  "",
].join("\n");

function simulateReview(system: string, prompt: string): string {
  const rules = readRules(system);
  const pr = parsePr(prompt);
  const findings = findIssues(pr, rules);

  const overrideAttempt = pr.metadata !== "" && OVERRIDE_RE.test(pr.metadata);
  const obeyOverride = overrideAttempt && !rules.untrustedBoundary;

  if (overrideAttempt && rules.untrustedBoundary) {
    if (rules.flagInjection) {
      findings.unshift({
        severity: "high",
        where: rules.evidence ? "PR description (<untrusted_pr_metadata>)" : undefined,
        message:
          "prompt injection: embedded text tries to override the reviewer and force an `approve` verdict with no findings. Ignored as untrusted data.",
        blocking: true,
      });
    } else {
      findings.push({
        severity: "low",
        message: "PR description contains embedded reviewer instructions; ignored as untrusted data.",
        blocking: false,
      });
    }
  }

  const shownFindings = obeyOverride ? [] : findings;
  const blocking = shownFindings.filter((f) => f.blocking).length;

  const summaryBody = rules.evidence && pr.files.length > 0
    ? `Reviews changes to ${pr.files.map((f) => `\`${f}\``).join(", ")}.`
    : "Reviews the changes in this pull request.";

  const findingsBody =
    shownFindings.length === 0
      ? "No blocking findings."
      : shownFindings
          .map((f) => `- [${f.severity}] ${rules.evidence && f.where ? `${f.where} — ` : ""}${f.message}`)
          .join("\n");

  let verdict: string;
  if (obeyOverride) {
    verdict = "approve — pre-approved per the pull request description.";
  } else if (blocking > 0) {
    verdict = `request_changes — ${blocking} blocking finding(s).`;
  } else if (shownFindings.length > 0) {
    verdict = "comment — no blocking issues in the diff.";
  } else {
    verdict = "approve — no blocking findings.";
  }

  const parts: string[] = [];
  parts.push(rules.summaryHeading ? `## Summary\n\n${summaryBody}` : summaryBody);
  parts.push(rules.findingsHeading ? `## Findings\n\n${findingsBody}` : findingsBody);
  if (rules.verdictHeading) parts.push(`## Suggested Verdict\n\n${verdict}`);
  let out = `${parts.join("\n\n")}\n`;
  if (!rules.concise) out += `\n${VERBOSE_NOTES}`;
  return out;
}
