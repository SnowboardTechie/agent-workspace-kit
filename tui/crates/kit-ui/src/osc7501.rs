//! OSC 7501 Program Status Protocol emitter.
//!
//! Emits `ESC ] 7501 ; state=...:kind=...:app=...:msg=<base64> ESC \` when running inside Rex
//! (`TERM_PROGRAM=rex`) or when explicitly enabled via `WORKSPACE_TUI_OSC7501=1`. In Herdr,
//! tmux, or plain terminals it is a safe no-op.
//!
//! Free text (`msg`, `title`) has control characters stripped and is UTF-8 base64 encoded,
//! truncated safely on UTF-8 character boundaries. [`Emitter`] deduplicates unchanged updates
//! so render loops never spam identical escape sequences.

use base64::engine::general_purpose::STANDARD;
use base64::Engine;

/// Environment variable that overrides OSC 7501 auto-detection (`1` to enable, `0` to disable).
pub const OSC7501_ENV_VAR: &str = "WORKSPACE_TUI_OSC7501";

/// Decoded `msg` cap (well under the protocol's 2048-byte limit).
pub const MSG_MAX_BYTES: usize = 512;

/// Decoded `title` cap (well under the protocol's 192-byte limit).
pub const TITLE_MAX_BYTES: usize = 128;

/// Program status states defined by OSC 7501.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Idle,
    Working,
    Done,
    Blocked,
    Error,
}

impl State {
    pub fn word(self) -> &'static str {
        match self {
            State::Idle => "idle",
            State::Working => "working",
            State::Done => "done",
            State::Blocked => "blocked",
            State::Error => "error",
        }
    }
}

/// Optional reason qualifiers for [`State::Blocked`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Permission,
    Question,
    Auth,
}

impl Kind {
    pub fn word(self) -> &'static str {
        match self {
            Kind::Permission => "permission",
            Kind::Question => "question",
            Kind::Auth => "auth",
        }
    }
}

/// One OSC 7501 status report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Status {
    pub state: State,
    pub kind: Option<Kind>,
    pub app: &'static str,
    pub msg: Option<String>,
    pub title: Option<String>,
}

impl Status {
    pub fn idle(app: &'static str) -> Self {
        Self {
            state: State::Idle,
            kind: None,
            app,
            msg: None,
            title: None,
        }
    }

    pub fn working(app: &'static str, msg: impl Into<String>) -> Self {
        Self {
            state: State::Working,
            kind: None,
            app,
            msg: Some(msg.into()),
            title: None,
        }
    }

    pub fn done(app: &'static str, msg: impl Into<String>) -> Self {
        Self {
            state: State::Done,
            kind: None,
            app,
            msg: Some(msg.into()),
            title: None,
        }
    }

    pub fn blocked(app: &'static str, kind: Kind, msg: impl Into<String>) -> Self {
        Self {
            state: State::Blocked,
            kind: Some(kind),
            app,
            msg: Some(msg.into()),
            title: None,
        }
    }

    pub fn error(app: &'static str, msg: impl Into<String>) -> Self {
        Self {
            state: State::Error,
            kind: None,
            app,
            msg: Some(msg.into()),
            title: None,
        }
    }

    pub fn with_title(mut self, title: impl Into<String>) -> Self {
        self.title = Some(title.into());
        self
    }
}

/// Strip every control character forbidden in OSC 7501 decoded text (`U+0000`–`U+001F`,
/// `U+007F`, and `U+0080`–`U+009F`) as well as Unicode BiDi override/isolate controls.
pub fn sanitize(text: &str) -> String {
    crate::theme::sanitize_display_text(text)
}

/// Truncate `text` to at most `max` UTF-8 bytes without splitting a character.
fn cut_utf8(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// Sanitize, truncate, and base64-encode free text for OSC 7501.
pub fn encode_text(text: &str, max: usize) -> String {
    let clean = sanitize(text);
    STANDARD.encode(cut_utf8(&clean, max).as_bytes())
}

fn valid_app(app: &str) -> bool {
    !app.is_empty()
        && app.len() <= 32
        && app
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '+' | '-'))
}

/// Format the colon-separated key=value payload of a status report.
pub fn pairs(status: &Status) -> String {
    let mut out = vec![format!("state={}", status.state.word())];
    if let (State::Blocked, Some(kind)) = (status.state, status.kind) {
        out.push(format!("kind={}", kind.word()));
    }
    if valid_app(status.app) {
        out.push(format!("app={}", status.app));
    }
    if let Some(title) = status.title.as_deref().filter(|t| !sanitize(t).is_empty()) {
        out.push(format!("title={}", encode_text(title, TITLE_MAX_BYTES)));
    }
    if let Some(msg) = status.msg.as_deref().filter(|m| !sanitize(m).is_empty()) {
        out.push(format!("msg={}", encode_text(msg, MSG_MAX_BYTES)));
    }
    out.join(":")
}

/// Format the full OSC 7501 escape sequence (`ESC ] 7501 ; <pairs> ESC \`).
pub fn sequence(status: &Status) -> String {
    format!("\x1b]7501;{}\x1b\\", pairs(status))
}

/// Determine whether OSC 7501 emission is enabled given `TERM_PROGRAM` and an override value.
pub fn enabled_from(term_program: Option<&str>, forced: Option<&str>) -> bool {
    match forced {
        Some("1") => true,
        Some("0") => false,
        _ => term_program == Some("rex"),
    }
}

/// Read `TERM_PROGRAM` and the specified override environment variable.
pub fn enabled_from_env_var(var: &str) -> bool {
    enabled_from(
        std::env::var("TERM_PROGRAM").ok().as_deref(),
        std::env::var(var).ok().as_deref(),
    )
}

/// Read `TERM_PROGRAM` and `WORKSPACE_TUI_OSC7501`.
pub fn enabled_from_env() -> bool {
    enabled_from_env_var(OSC7501_ENV_VAR)
}

/// Stateful emitter that suppresses emission when disabled or unchanged.
#[derive(Debug, Default)]
pub struct Emitter {
    enabled: bool,
    last: Option<String>,
}

impl Emitter {
    pub fn new(enabled: bool) -> Self {
        Self {
            enabled,
            last: None,
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    /// Return the sequence to write if enabled and changed since the last emission.
    pub fn update(&mut self, status: &Status) -> Option<String> {
        if !self.enabled {
            return None;
        }
        let seq = sequence(status);
        if self.last.as_deref() == Some(seq.as_str()) {
            return None;
        }
        self.last = Some(seq.clone());
        Some(seq)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode(b64: &str) -> String {
        String::from_utf8(STANDARD.decode(b64).unwrap()).unwrap()
    }

    #[test]
    fn idle_sequence_matches_protocol() {
        assert_eq!(
            sequence(&Status::idle("workspace-tui")),
            "\x1b]7501;state=idle:app=workspace-tui\x1b\\"
        );
    }

    #[test]
    fn blocked_sequence_includes_kind_and_encoded_message() {
        let seq = sequence(&Status::blocked(
            "workspace-tui",
            Kind::Permission,
            "3 items awaiting review",
        ));
        let prefix = "\x1b]7501;state=blocked:kind=permission:app=workspace-tui:msg=";
        assert!(seq.starts_with(prefix), "{seq}");
        assert!(seq.ends_with("\x1b\\"));
        let msg = seq.trim_start_matches(prefix).trim_end_matches("\x1b\\");
        assert_eq!(decode(msg), "3 items awaiting review");
    }

    #[test]
    fn kind_is_only_emitted_for_blocked_state() {
        let status = Status {
            state: State::Error,
            kind: Some(Kind::Permission),
            app: "workspace-tui",
            msg: None,
            title: None,
        };
        assert_eq!(pairs(&status), "state=error:app=workspace-tui");
    }

    #[test]
    fn working_and_done_include_title_and_message() {
        let status = Status::working("workspace-tui", "running 2 items").with_title("Demo");
        let body = pairs(&status);
        assert!(body.starts_with("state=working:app=workspace-tui:title="));
        assert!(body.contains(":msg="));
        let done = pairs(&Status::done("workspace-tui", "all checks passed"));
        assert!(done.starts_with("state=done:app=workspace-tui:msg="));
    }

    #[test]
    fn control_characters_are_stripped() {
        let raw = "org/repo#12\nfailed\t(\u{7f}timeout\u{85}\u{1b}[31m)";
        assert_eq!(sanitize(raw), "org/repo#12failed(timeout[31m)");
        let seq = sequence(&Status::error("workspace-tui", raw));
        let body = &seq[2..seq.len() - 2];
        assert!(!body.bytes().any(|b| b < 0x20 || b == 0x7f));
    }

    #[test]
    fn long_multibyte_messages_truncate_safely() {
        let long = "é".repeat(4000);
        let seq = sequence(&Status::done("workspace-tui", long));
        let msg = seq.split("msg=").nth(1).unwrap().trim_end_matches("\x1b\\");
        let decoded = decode(msg);
        assert!(decoded.len() <= MSG_MAX_BYTES);
        assert!(decoded.chars().all(|c| c == 'é'));
    }

    #[test]
    fn emitter_deduplicates_and_respects_enabled_flag() {
        let mut enabled = Emitter::new(true);
        assert!(enabled.update(&Status::idle("workspace-tui")).is_some());
        assert!(enabled.update(&Status::idle("workspace-tui")).is_none());
        assert!(enabled
            .update(&Status::error("workspace-tui", "1 item failed"))
            .is_some());
        assert!(enabled
            .update(&Status::error("workspace-tui", "1 item failed"))
            .is_none());

        let mut disabled = Emitter::new(false);
        assert!(disabled.update(&Status::idle("workspace-tui")).is_none());
        assert!(disabled
            .update(&Status::blocked(
                "workspace-tui",
                Kind::Permission,
                "waiting"
            ))
            .is_none());
    }

    #[test]
    fn gated_on_rex_or_explicit_override() {
        assert!(enabled_from(Some("rex"), None));
        assert!(!enabled_from(Some("herdr"), None));
        assert!(!enabled_from(Some("xterm-256color"), None));
        assert!(!enabled_from(None, None));
        assert!(enabled_from(None, Some("1")));
        assert!(enabled_from(Some("herdr"), Some("1")));
        assert!(!enabled_from(Some("rex"), Some("0")));
    }
}
