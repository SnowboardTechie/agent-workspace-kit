//! Portable URL opener for Rex, Herdr, and plain terminals.
//!
//! Inside Rex (`REX_SERVER` + `REX_BLOCK` + `rex` binary), opens URLs in a right-hand
//! `terminal-browser` split (preferring sized `session.new_split` to preserve terminal cell
//! dimensions, falling back to `rex split`).
//!
//! Outside Rex (Herdr, tmux, Ghostty, SSH, or headless terminals), falls back gracefully to
//! `$BROWSER`, then the platform opener (`open` on macOS, `xdg-open` elsewhere), and finally an
//! informative fallback carrying an optional OSC 8 sequence (which callers must only emit outside
//! a TUI alternate screen).

use crate::theme::{is_unsafe_display_char, sanitize_display_text, truncate_width};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Percentage of width allocated to a new right-hand `terminal-browser` split.
pub(crate) const BROWSER_SPLIT_PCT: u8 = 55;

/// Maximum length (in Unicode characters and display columns) for a Rex browser pane label.
pub const MAX_PANE_LABEL_CHARS: usize = 80;

/// Default macOS location of the Rex Server app's bundled `rex` binary under `$HOME`.
pub const APP_REX: &str =
    "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex";

/// Rex pane coordinates read from environment variables.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RexContext {
    pub server: Option<String>,
    pub block: Option<String>,
}

impl RexContext {
    pub fn from_env() -> Self {
        let get = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
        Self {
            server: get("REX_SERVER"),
            block: get("REX_BLOCK"),
        }
    }

    pub fn is_in_rex(&self) -> bool {
        self.server.is_some() && self.block.is_some()
    }
}

/// Terminal geometry passed to `session.new_split` to avoid cell-zoom jumps on HiDPI screens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SplitSize {
    pub columns: u16,
    pub rows: u16,
    pub cell_width_px: u16,
    pub cell_height_px: u16,
}

impl SplitSize {
    pub fn for_right_split(
        columns: u16,
        rows: u16,
        width_px: u16,
        height_px: u16,
        ratio_pct: u8,
    ) -> Option<Self> {
        if columns == 0 || rows == 0 || width_px == 0 || height_px == 0 {
            return None;
        }
        if ratio_pct == 0 || ratio_pct >= 100 {
            return None;
        }
        let cell_width_px = (f64::from(width_px) / f64::from(columns)).round() as u32;
        let cell_height_px = (f64::from(height_px) / f64::from(rows)).round() as u32;
        if cell_width_px == 0 || cell_height_px == 0 {
            return None;
        }
        let split_columns = ((u32::from(columns) * u32::from(ratio_pct) + 50) / 100)
            .clamp(1, u32::from(u16::MAX)) as u16;
        Some(Self {
            columns: split_columns,
            rows,
            cell_width_px: cell_width_px as u16,
            cell_height_px: cell_height_px as u16,
        })
    }
}

pub(crate) fn current_right_split_size(ratio_pct: u8) -> Option<SplitSize> {
    let ws = ratatui::crossterm::terminal::window_size().ok()?;
    SplitSize::for_right_split(ws.columns, ws.rows, ws.width, ws.height, ratio_pct)
}

/// Find an executable file on `PATH`.
fn find_on_path(name: &str, path_var: Option<&str>) -> Option<PathBuf> {
    let path_var = path_var?;
    for dir in std::env::split_paths(path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Discover `rex`: explicit flag/env -> `PATH` -> `$REX_BIN_DIR/rex` -> macOS Rex Server app bundle.
pub fn discover_rex(
    explicit: Option<&Path>,
    path_var: Option<&str>,
    rex_bin_dir: Option<&str>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(explicit) = explicit {
        return Some(explicit.to_path_buf());
    }
    if let Some(found) = find_on_path("rex", path_var) {
        return Some(found);
    }
    if let Some(dir) = rex_bin_dir.filter(|d| !d.is_empty()) {
        let candidate = Path::new(dir).join("rex");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let candidate = home?.join(APP_REX);
    candidate.is_file().then_some(candidate)
}

/// Discover `terminal-browser`: `PATH`, then `$HOME/.local/bin/terminal-browser`, else bare name.
pub fn discover_terminal_browser(path_var: Option<&str>, home: Option<&Path>) -> PathBuf {
    if let Some(found) = find_on_path("terminal-browser", path_var) {
        return found;
    }
    if let Some(home) = home {
        let candidate = home.join(".local/bin/terminal-browser");
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from("terminal-browser")
}

/// Discover the default platform URL opener (`open` on macOS, `xdg-open` elsewhere).
pub fn discover_platform_opener(path_var: Option<&str>) -> Option<PathBuf> {
    let binary = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    find_on_path(binary, path_var)
}

/// Sanitize and length-cap an untrusted pane label before passing it to `rex` or status messages.
pub fn sanitize_pane_label(label: &str) -> String {
    let clean = sanitize_display_text(label);
    let trimmed = clean.trim();
    if trimmed.is_empty() {
        return "Link".to_string();
    }
    let char_capped = if trimmed.chars().count() > MAX_PANE_LABEL_CHARS {
        let prefix: String = trimmed.chars().take(MAX_PANE_LABEL_CHARS - 1).collect();
        format!("{prefix}…")
    } else {
        trimmed.to_string()
    };
    truncate_width(&char_capped, MAX_PANE_LABEL_CHARS)
}

/// Validate a URL before passing it to any external command or escape sequence.
/// Only `http` and `https` URLs with a non-empty host and no C0/C1 or BiDi control characters
/// are accepted.
pub fn checked_url(url: &str) -> Result<String, String> {
    let display = sanitize_display_text(url);
    if url.chars().any(is_unsafe_display_char) {
        return Err(format!(
            "refusing to open {display:?}: URL contains disallowed control or BiDi characters"
        ));
    }
    let parsed = url::Url::parse(url)
        .map_err(|e| format!("refusing to open {display:?}: invalid URL ({e})"))?;
    match parsed.scheme() {
        "http" | "https" if parsed.host_str().is_some_and(|h| !h.is_empty()) => {
            Ok(sanitize_display_text(parsed.as_str()))
        }
        "http" | "https" => Err(format!("refusing to open {display:?}: missing host")),
        scheme => Err(format!(
            "refusing to open {display:?}: only http and https URLs are allowed (got {scheme}:)"
        )),
    }
}

/// Build an OSC 8 clickable terminal hyperlink for plain/headless terminals outside alt-screen.
pub fn osc8_link(url: &str, label: &str) -> Result<String, String> {
    let url = checked_url(url)?;
    let clean_label = sanitize_display_text(label);
    let shown = if clean_label.trim().is_empty() {
        url.as_str()
    } else {
        clean_label.as_str()
    };
    Ok(format!("\x1b]8;;{url}\x1b\\{shown}\x1b]8;;\x1b\\"))
}

/// One external command invocation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invocation {
    pub program: PathBuf,
    pub args: Vec<String>,
}

impl Invocation {
    pub fn new(program: impl Into<PathBuf>, args: &[&str]) -> Self {
        Self {
            program: program.into(),
            args: args.iter().map(|s| (*s).to_string()).collect(),
        }
    }

    pub fn run(&self) -> Result<(), String> {
        let output = Command::new(&self.program)
            .args(&self.args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("{}: {e}", self.program.display()))?;
        if output.status.success() {
            Ok(())
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr);
            Err(stderr.lines().next().unwrap_or("failed").trim().to_string())
        }
    }
}

/// Mechanism used when opening a URL.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenMethod {
    RexSplit,
    BrowserEnv,
    SystemOpener,
}

/// Result of attempting to open a link across Rex / Herdr / plain terminal environments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenOutcome {
    Opened {
        via: OpenMethod,
        message: String,
    },
    Osc8Fallback {
        sequence: String,
        url: String,
        message: String,
    },
}

impl OpenOutcome {
    pub fn message(&self) -> &str {
        match self {
            OpenOutcome::Opened { message, .. } | OpenOutcome::Osc8Fallback { message, .. } => {
                message
            }
        }
    }

    /// Explicitly emit the OSC 8 hyperlink sequence to `writer` when running outside a TUI
    /// alternate screen (never call while ratatui owns stdout). Returns `Ok(true)` if emitted.
    pub fn write_osc8_outside_alt_screen<W: Write>(&self, mut writer: W) -> std::io::Result<bool> {
        match self {
            OpenOutcome::Osc8Fallback { sequence, .. } => {
                writer.write_all(sequence.as_bytes())?;
                writer.flush()?;
                Ok(true)
            }
            OpenOutcome::Opened { .. } => Ok(false),
        }
    }
}

/// Portable link opener supporting Rex splits, `$BROWSER`, system opener, and OSC 8 fallback.
#[derive(Debug, Clone)]
pub struct LinkOpener {
    pub rex: Option<PathBuf>,
    pub terminal_browser: PathBuf,
    pub rex_context: RexContext,
    pub browser_env: Option<String>,
    pub platform_opener: Option<PathBuf>,
}

impl LinkOpener {
    pub fn from_env(explicit_rex: Option<&Path>) -> Self {
        let path_var = std::env::var("PATH").ok();
        let rex_bin_dir = std::env::var("REX_BIN_DIR").ok();
        let home = std::env::var_os("HOME").map(PathBuf::from);
        let browser_env = std::env::var("BROWSER")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        Self {
            rex: discover_rex(
                explicit_rex,
                path_var.as_deref(),
                rex_bin_dir.as_deref(),
                home.as_deref(),
            ),
            terminal_browser: discover_terminal_browser(path_var.as_deref(), home.as_deref()),
            rex_context: RexContext::from_env(),
            browser_env,
            platform_opener: discover_platform_opener(path_var.as_deref()),
        }
    }

    fn in_rex(&self) -> Result<(&Path, &str, &str), String> {
        let rex = self
            .rex
            .as_deref()
            .ok_or_else(|| "rex binary not found".to_string())?;
        match (&self.rex_context.server, &self.rex_context.block) {
            (Some(server), Some(block)) => Ok((rex, server, block)),
            _ => Err("not inside a Rex pane (REX_SERVER/REX_BLOCK unset)".into()),
        }
    }

    /// Build a plain `rex split` command opening `terminal-browser open <url>`.
    pub fn rex_browser_split(&self, url: &str, label: &str) -> Result<Invocation, String> {
        let url = checked_url(url)?;
        let safe_label = sanitize_pane_label(label);
        let (rex, server, block) = self.in_rex()?;
        let browser = self.terminal_browser.to_string_lossy();
        let ratio = BROWSER_SPLIT_PCT.to_string();
        let label_flag = format!("--label={safe_label}");
        Ok(Invocation::new(
            rex,
            &[
                "-S",
                server,
                "split",
                "-b",
                block,
                "--split=right",
                "--ratio",
                &ratio,
                &label_flag,
                "--",
                &browser,
                "open",
                &url,
            ],
        ))
    }

    /// Build a sized `session.new_split` API call preserving terminal cell pixel dimensions.
    pub fn rex_browser_split_with_size(
        &self,
        url: &str,
        label: &str,
        size: SplitSize,
    ) -> Result<Invocation, String> {
        let url = checked_url(url)?;
        let safe_label = sanitize_pane_label(label);
        if size.columns == 0
            || size.rows == 0
            || size.cell_width_px == 0
            || size.cell_height_px == 0
        {
            return Err("invalid split cell dimensions".into());
        }
        let (rex, server, block) = self.in_rex()?;
        let browser = self.terminal_browser.to_string_lossy();
        let before_ratio = f64::from(100 - BROWSER_SPLIT_PCT) / 100.0;
        let payload = serde_json::json!({
            "anchor_id": block,
            "direction": "horizontal",
            "side": "after",
            "ratio": before_ratio,
            "focus": true,
            "layout": {
                "block": {
                    "flavor": "com.superlogical.terminal.shell",
                    "label": safe_label,
                    "options": {
                        "command": [browser.as_ref(), "open", url],
                        "size": {
                            "columns": size.columns,
                            "rows": size.rows,
                            "cell_width_px": size.cell_width_px,
                            "cell_height_px": size.cell_height_px,
                        },
                    },
                },
            },
        })
        .to_string();
        Ok(Invocation::new(
            rex,
            &[
                "-S",
                server,
                "api",
                "call",
                "-s",
                block,
                "session.new_split",
                &payload,
            ],
        ))
    }

    /// Build an invocation using `$BROWSER` (supporting whitespace-separated extra flags).
    pub fn browser_env_invocation(&self, url: &str) -> Result<Option<Invocation>, String> {
        let url = checked_url(url)?;
        let Some(raw) = self.browser_env.as_deref() else {
            return Ok(None);
        };
        let mut parts = raw.split_whitespace();
        let Some(program) = parts.next() else {
            return Ok(None);
        };
        let mut args: Vec<String> = parts.map(ToString::to_string).collect();
        args.push(url);
        Ok(Some(Invocation {
            program: PathBuf::from(program),
            args,
        }))
    }

    /// Build an invocation using the platform opener (`open` or `xdg-open`).
    pub fn system_browser_invocation(&self, url: &str) -> Result<Option<Invocation>, String> {
        let url = checked_url(url)?;
        let Some(opener) = self.platform_opener.as_ref() else {
            return Ok(None);
        };
        Ok(Some(Invocation {
            program: opener.clone(),
            args: vec![url],
        }))
    }

    /// Open `url` using the best mechanism available for the active terminal environment.
    pub fn open_link(&self, url: &str, label: &str) -> Result<OpenOutcome, String> {
        self.open_link_with_size(url, label, current_right_split_size(BROWSER_SPLIT_PCT))
    }

    pub fn open_link_with_size(
        &self,
        url: &str,
        label: &str,
        size: Option<SplitSize>,
    ) -> Result<OpenOutcome, String> {
        let url = checked_url(url)?;
        let safe_label = sanitize_pane_label(label);

        // 1. Inside Rex: open a right-hand `terminal-browser` split.
        if self.in_rex().is_ok() {
            if let Some(size) = size {
                if let Ok(inv) = self.rex_browser_split_with_size(&url, &safe_label, size) {
                    if inv.run().is_ok() {
                        return Ok(OpenOutcome::Opened {
                            via: OpenMethod::RexSplit,
                            message: format!("opened {safe_label} in Rex browser split"),
                        });
                    }
                }
            }
            if let Ok(inv) = self.rex_browser_split(&url, &safe_label) {
                if inv.run().is_ok() {
                    return Ok(OpenOutcome::Opened {
                        via: OpenMethod::RexSplit,
                        message: format!("opened {safe_label} in Rex browser split"),
                    });
                }
            }
        }

        // 2. Outside Rex (or if Rex split failed): prefer `$BROWSER`.
        if let Some(inv) = self.browser_env_invocation(&url)? {
            if inv.run().is_ok() {
                return Ok(OpenOutcome::Opened {
                    via: OpenMethod::BrowserEnv,
                    message: format!("opened {safe_label} via $BROWSER"),
                });
            }
        }

        // 3. Fallback to OS opener (`open` / `xdg-open`).
        if let Some(inv) = self.system_browser_invocation(&url)? {
            if inv.run().is_ok() {
                return Ok(OpenOutcome::Opened {
                    via: OpenMethod::SystemOpener,
                    message: format!("opened {safe_label} in system browser"),
                });
            }
        }

        // 4. Headless / plain terminal fallback: return an informative status message containing
        // the sanitized URL plus an optional OSC 8 sequence (never written to stdout directly so
        // callers inside a ratatui alternate screen never corrupt terminal state).
        let sequence = osc8_link(&url, &safe_label)?;
        Ok(OpenOutcome::Osc8Fallback {
            sequence,
            message: format!("no browser opener available; open manually: {url}"),
            url,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rex_opener() -> LinkOpener {
        LinkOpener {
            rex: Some(PathBuf::from("/opt/rex")),
            terminal_browser: PathBuf::from("terminal-browser"),
            rex_context: RexContext {
                server: Some("unix:///tmp/workspace-rex/server.sock".into()),
                block: Some("block:123".into()),
            },
            browser_env: None,
            platform_opener: None,
        }
    }

    #[test]
    fn url_validation_allows_only_http_and_https_with_host() {
        for bad in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "-a Calculator",
            "",
            "ftp://example.com/a",
            "https://",
            "/etc/hosts",
        ] {
            assert!(checked_url(bad).is_err(), "{bad:?}");
        }
        assert_eq!(
            checked_url("https://github.com/acme/app/pull/12").unwrap(),
            "https://github.com/acme/app/pull/12"
        );
        assert_eq!(
            checked_url("http://127.0.0.1:8787/api/status").unwrap(),
            "http://127.0.0.1:8787/api/status"
        );
    }

    #[test]
    fn rex_browser_split_targets_active_server_and_block() {
        let inv = rex_opener()
            .rex_browser_split("https://github.com/acme/app/pull/42", "PR #42")
            .unwrap();
        assert_eq!(inv.program, PathBuf::from("/opt/rex"));
        assert_eq!(
            inv.args,
            [
                "-S",
                "unix:///tmp/workspace-rex/server.sock",
                "split",
                "-b",
                "block:123",
                "--split=right",
                "--ratio",
                "55",
                "--label=PR #42",
                "--",
                "terminal-browser",
                "open",
                "https://github.com/acme/app/pull/42"
            ]
        );
    }

    #[test]
    fn sized_split_builds_valid_session_new_split_payload() {
        let size = SplitSize::for_right_split(200, 60, 3800, 2400, 55).unwrap();
        assert_eq!(
            size,
            SplitSize {
                columns: 110,
                rows: 60,
                cell_width_px: 19,
                cell_height_px: 40,
            }
        );
        let inv = rex_opener()
            .rex_browser_split_with_size("https://example.com/item/1", "Item", size)
            .unwrap();
        assert_eq!(inv.args[6], "session.new_split");
        let payload: serde_json::Value = serde_json::from_str(&inv.args[7]).unwrap();
        assert_eq!(payload["anchor_id"], "block:123");
        assert_eq!(
            payload["layout"]["block"]["options"]["size"]["columns"],
            110
        );
    }

    #[test]
    fn osc8_link_strips_controls_and_wraps_cleanly() {
        let seq = osc8_link("https://example.com/pr/1", "PR\x1b[31m #1").unwrap();
        assert_eq!(
            seq,
            "\x1b]8;;https://example.com/pr/1\x1b\\PR[31m #1\x1b]8;;\x1b\\"
        );
    }

    #[cfg(unix)]
    #[test]
    fn fallback_chain_covers_rex_browser_env_system_and_osc8() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = std::env::temp_dir().join(format!("kit-ui-browser-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        let log = tmp.join("calls.log");
        let shim = tmp.join("shim.sh");
        let script = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> {:?}\nexit 0\n",
            log.to_str().unwrap()
        );
        std::fs::write(&shim, script).unwrap();
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).unwrap();

        // 1. Rex split
        let mut opener = rex_opener();
        opener.rex = Some(shim.clone());
        let outcome = opener
            .open_link_with_size("https://example.com/1", "One", None)
            .unwrap();
        assert!(matches!(
            outcome,
            OpenOutcome::Opened {
                via: OpenMethod::RexSplit,
                ..
            }
        ));

        // 2. Plain terminal with $BROWSER
        let opener = LinkOpener {
            rex: None,
            terminal_browser: PathBuf::from("terminal-browser"),
            rex_context: RexContext::default(),
            browser_env: Some(format!("{} --new-tab", shim.display())),
            platform_opener: None,
        };
        let outcome = opener
            .open_link_with_size("https://example.com/2", "Two", None)
            .unwrap();
        assert!(matches!(
            outcome,
            OpenOutcome::Opened {
                via: OpenMethod::BrowserEnv,
                ..
            }
        ));

        // 3. Plain terminal with platform opener
        let opener = LinkOpener {
            rex: None,
            terminal_browser: PathBuf::from("terminal-browser"),
            rex_context: RexContext::default(),
            browser_env: None,
            platform_opener: Some(shim.clone()),
        };
        let outcome = opener
            .open_link_with_size("https://example.com/3", "Three", None)
            .unwrap();
        assert!(matches!(
            outcome,
            OpenOutcome::Opened {
                via: OpenMethod::SystemOpener,
                ..
            }
        ));

        // 4. Headless / no opener at all -> OSC 8 fallback
        let opener = LinkOpener {
            rex: None,
            terminal_browser: PathBuf::from("terminal-browser"),
            rex_context: RexContext::default(),
            browser_env: None,
            platform_opener: None,
        };
        let outcome = opener
            .open_link_with_size("https://example.com/4", "Four", None)
            .unwrap();
        match outcome {
            OpenOutcome::Osc8Fallback { sequence, url, .. } => {
                assert_eq!(url, "https://example.com/4");
                assert!(sequence.starts_with("\x1b]8;;https://example.com/4\x1b\\"));
            }
            other => panic!("expected OSC 8 fallback, got {other:?}"),
        }

        let logged = std::fs::read_to_string(&log).unwrap();
        assert!(logged.contains("https://example.com/1"));
        assert!(logged.contains("--new-tab https://example.com/2"));
        assert!(logged.contains("https://example.com/3"));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn checked_url_rejects_control_and_bidi_chars_and_sanitizes_errors() {
        for bad in [
            "https://example.com/\u{202E}txt.exe",
            "https://example.com/\x1b[31mred",
            "https://example.com/a\nb",
            "https://example.com/\u{2066}spoof",
        ] {
            let err = checked_url(bad).unwrap_err();
            assert!(
                !err.chars().any(is_unsafe_display_char),
                "error message leaked unsafe char: {err:?}"
            );
        }
    }

    #[test]
    fn rex_splits_sanitize_and_cap_pane_labels() {
        let dirty = format!(
            "\x1b]0;pwn\x07\u{202E}{}\nignored",
            "A".repeat(MAX_PANE_LABEL_CHARS + 40)
        );
        let inv = rex_opener()
            .rex_browser_split("https://example.com/pr/9", &dirty)
            .unwrap();
        let label_arg = inv.args.iter().find(|a| a.starts_with("--label=")).unwrap();
        let label_val = label_arg.trim_start_matches("--label=");
        assert!(!label_val.chars().any(is_unsafe_display_char));
        assert!(label_val.chars().count() <= MAX_PANE_LABEL_CHARS);

        let size = SplitSize::for_right_split(200, 60, 3800, 2400, 55).unwrap();
        let sized = rex_opener()
            .rex_browser_split_with_size("https://example.com/pr/9", &dirty, size)
            .unwrap();
        let payload: serde_json::Value = serde_json::from_str(&sized.args[7]).unwrap();
        let json_label = payload["layout"]["block"]["label"].as_str().unwrap();
        assert!(!json_label.chars().any(is_unsafe_display_char));
        assert!(json_label.chars().count() <= MAX_PANE_LABEL_CHARS);

        // Empty or control-only labels fall back cleanly.
        assert_eq!(sanitize_pane_label("\x1b\u{202E}  "), "Link");
    }

    #[test]
    fn osc8_fallback_sanitizes_bidi_and_emits_only_when_explicitly_requested() {
        let seq = osc8_link("https://example.com/pr/1", "PR\u{202E}\x1b[31m #1").unwrap();
        assert!(!seq.contains('\u{202E}'));
        assert_eq!(
            seq,
            "\x1b]8;;https://example.com/pr/1\x1b\\PR[31m #1\x1b]8;;\x1b\\"
        );

        let opener = LinkOpener {
            rex: None,
            terminal_browser: PathBuf::from("terminal-browser"),
            rex_context: RexContext::default(),
            browser_env: None,
            platform_opener: None,
        };
        let outcome = opener
            .open_link_with_size("https://example.com/4", "PR\u{202E} #4", None)
            .unwrap();
        assert!(outcome.message().contains("https://example.com/4"));
        assert!(!outcome.message().contains('\x1b'));
        assert!(!outcome.message().contains('\u{202E}'));

        let mut buf = Vec::new();
        assert!(outcome.write_osc8_outside_alt_screen(&mut buf).unwrap());
        let written = String::from_utf8(buf).unwrap();
        assert!(written.starts_with("\x1b]8;;https://example.com/4\x1b\\"));
    }
}
