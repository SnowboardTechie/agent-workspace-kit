/**
 * Secret-redaction utilities for Worker/DO error messages and upstream logs.
 *
 * Ensures API keys, GitHub tokens, and Bearer credentials are never echoed in
 * thrown error strings or surfaced to workspace items/feeds.
 */

const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\b(sk-ant-[A-Za-z0-9_-]{6,}|sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{6,}|github_pat_[A-Za-z0-9_]{8,}|AIza[0-9A-Za-z_-]{12,})\b/g,
];

export function redactSecrets(
  text: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  let out = text;

  const uniqueSecrets = [...new Set(secrets.filter((s): s is string => typeof s === "string" && s.length >= 4))];
  uniqueSecrets.sort((a, b) => b.length - a.length);

  for (const secret of uniqueSecrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }

  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, scheme?: string) => {
      if (typeof scheme === "string" && /^(bearer|basic|token)$/i.test(scheme)) {
        return `${scheme} [REDACTED]`;
      }
      return "[REDACTED]";
    });
  }

  return out;
}

export function summarizeSafeError(
  raw: string,
  secrets: readonly (string | undefined)[] = [],
  maxLength = 240,
): string {
  const compact = redactSecrets(raw, secrets).replace(/\s+/g, " ").trim();
  if (compact.length <= maxLength) return compact;
  return `${compact.slice(0, maxLength - 3)}...`;
}
