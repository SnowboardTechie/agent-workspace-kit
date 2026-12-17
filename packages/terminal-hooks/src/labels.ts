const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Validate a session label or window title against flag injection (leading `-`) and
 * control/newline characters before passing it to any terminal multiplexer CLI.
 */
export function validateLabel(kind: "session" | "window", raw: string): string {
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new Error(`Invalid ${kind} label: must not contain control characters or newlines`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`Invalid ${kind} label: must not be empty`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid ${kind} label "${trimmed}": must not start with "-"`);
  }
  return trimmed;
}
