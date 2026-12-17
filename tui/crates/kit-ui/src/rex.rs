//! Rex pane, split, and tab launcher helpers built on top of [`crate::browser`].
//!
//! Exposes [`Launcher`] for TUIs that run inside a dedicated Rex host (`REX_SERVER` +
//! `REX_BLOCK`) and open `terminal-browser` splits, command splits, or companion CLI tabs while
//! delegating URL validation, pane-label sanitization, and split sizing to [`crate::browser`].

use std::path::{Path, PathBuf};

pub use crate::browser::{
    checked_url, discover_platform_opener, discover_rex, discover_terminal_browser,
    sanitize_pane_label, Invocation, RexContext, SplitSize, APP_REX,
};
use crate::browser::{current_right_split_size, LinkOpener, BROWSER_SPLIT_PCT};
use crate::theme::sanitize_display_text;

/// Opens pages, command splits, and companion tabs inside the active Rex host.
#[derive(Debug, Clone)]
pub struct Launcher {
    pub rex: Option<PathBuf>,
    pub terminal_browser: PathBuf,
    pub context: RexContext,
    pub work_dir: PathBuf,
}

impl Launcher {
    fn link_opener(&self) -> LinkOpener {
        LinkOpener {
            rex: self.rex.clone(),
            terminal_browser: self.terminal_browser.clone(),
            rex_context: self.context.clone(),
            browser_env: None,
            platform_opener: discover_platform_opener(std::env::var("PATH").ok().as_deref()),
        }
    }

    fn in_rex(&self) -> Result<(&Path, &str, &str), String> {
        let rex = self
            .rex
            .as_deref()
            .ok_or("rex not found: set --rex-bin or REX_BIN")?;
        match (&self.context.server, &self.context.block) {
            (Some(server), Some(block)) => Ok((rex, server, block)),
            _ => Err("not in a Rex pane (REX_SERVER/REX_BLOCK unset): use the system browser instead".into()),
        }
    }

    /// Build a right split beside this pane running `terminal-browser open <url>`.
    pub fn browser_split(&self, url: &str, label: &str) -> Result<Invocation, String> {
        self.link_opener().rex_browser_split(url, label)
    }

    /// Build a right split via `session.new_split` carrying the pane's cell dimensions.
    pub fn browser_split_with_size(
        &self,
        url: &str,
        label: &str,
        size: SplitSize,
    ) -> Result<Invocation, String> {
        self.link_opener()
            .rex_browser_split_with_size(url, label, size)
    }

    /// Build a command opening `url` in the platform browser (`open` on macOS, `xdg-open` on Linux).
    pub fn system_browser(&self, url: &str) -> Result<Invocation, String> {
        let opener = self.link_opener();
        if let Some(inv) = opener.system_browser_invocation(url)? {
            return Ok(inv);
        }
        Err("platform browser opener (open / xdg-open) not found on PATH".into())
    }

    /// Build a right split beside this pane running an arbitrary command.
    pub fn command_split(
        &self,
        label: &str,
        command: &[String],
        keep_open: bool,
    ) -> Result<Invocation, String> {
        if command.is_empty() {
            return Err("command_split requires a non-empty command".into());
        }
        let safe_label = sanitize_pane_label(label);
        let (rex, server, block) = self.in_rex()?;
        let ratio = BROWSER_SPLIT_PCT.to_string();
        let mut args: Vec<String> = vec![
            "-S".into(),
            server.into(),
            "split".into(),
            "-b".into(),
            block.into(),
            "--split=right".into(),
            "--ratio".into(),
            ratio,
            format!("--label={safe_label}"),
        ];
        if keep_open {
            args.push("--keep-open".into());
        }
        args.push("--".into());
        args.extend(command.iter().cloned());
        Ok(Invocation {
            program: rex.to_path_buf(),
            args,
        })
    }

    /// Build a command focusing a named tab in this Rex session.
    pub fn focus_tab(&self, title: &str) -> Result<Invocation, String> {
        let safe_title = checked_tab_title(title)?;
        let (rex, server, block) = self.in_rex()?;
        Ok(Invocation::new(
            rex,
            &["-S", server, "window", "focus", "-s", block, &safe_title],
        ))
    }

    /// Build a command opening a named tab in this Rex session running `command` in `dir`.
    pub fn new_command_tab(
        &self,
        title: &str,
        dir: &Path,
        command: &[&str],
    ) -> Result<Invocation, String> {
        if command.is_empty() {
            return Err("new_command_tab requires a non-empty command".into());
        }
        let safe_title = checked_tab_title(title)?;
        let (rex, server, block) = self.in_rex()?;
        let dir = dir.to_string_lossy().to_string();
        let mut args: Vec<String> = vec![
            "-S".into(),
            server.into(),
            "window".into(),
            "new".into(),
            "-s".into(),
            block.into(),
            safe_title,
            "-c".into(),
            dir,
            "--".into(),
        ];
        args.extend(command.iter().map(|s| (*s).to_string()));
        Ok(Invocation {
            program: rex.to_path_buf(),
            args,
        })
    }

    fn rex_and_server(&self) -> Result<(&Path, &str), String> {
        let rex = self
            .rex
            .as_deref()
            .ok_or("rex not found: set --rex-bin or REX_BIN")?;
        let server = self
            .context
            .server
            .as_deref()
            .ok_or("REX_SERVER unset: cannot target a sibling Rex session")?;
        Ok((rex, server))
    }

    /// Build a command focusing a named tab in another session on this Rex server (for example a
    /// sibling Agent Tabs session beside the TUI session).
    pub fn focus_tab_in_session(&self, session: &str, title: &str) -> Result<Invocation, String> {
        let safe_session = checked_tab_title(session)?;
        let safe_title = checked_tab_title(title)?;
        let (rex, server) = self.rex_and_server()?;
        Ok(Invocation::new(
            rex,
            &[
                "--autostart=false",
                "-S",
                server,
                "window",
                "focus",
                "-s",
                &safe_session,
                &safe_title,
            ],
        ))
    }

    /// Build a command opening a named tab running `command` in `dir` in another session on this
    /// Rex server. `focus: false` leaves the session's active window unchanged.
    pub fn new_command_tab_in_session(
        &self,
        session: &str,
        title: &str,
        dir: &Path,
        command: &[&str],
        focus: bool,
    ) -> Result<Invocation, String> {
        if command.is_empty() {
            return Err("new_command_tab_in_session requires a non-empty command".into());
        }
        let safe_session = checked_tab_title(session)?;
        let safe_title = checked_tab_title(title)?;
        let (rex, server) = self.rex_and_server()?;
        let mut args: Vec<String> = vec![
            "--autostart=false".into(),
            "-S".into(),
            server.into(),
            "window".into(),
            "new".into(),
            "-s".into(),
            safe_session,
            safe_title,
            format!("--cwd={}", dir.to_string_lossy()),
            format!("--focus={focus}"),
            "--keep-open".into(),
            "--".into(),
        ];
        args.extend(command.iter().map(|s| (*s).to_string()));
        Ok(Invocation {
            program: rex.to_path_buf(),
            args,
        })
    }

    /// Build a command opening a named `pi` tab in this Rex session.
    pub fn new_pi_tab_named(&self, title: &str, dir: &Path) -> Result<Invocation, String> {
        self.new_command_tab(title, dir, &["pi"])
    }

    /// Build a command focusing the `PR #<pr>` tab in this Rex session.
    pub fn focus_pi_tab(&self, pr: u64) -> Result<Invocation, String> {
        self.focus_tab(&format!("PR #{pr}"))
    }

    /// Build a command opening a `PR #<pr>` tab running `pi` in `self.work_dir`.
    pub fn new_pi_tab(&self, pr: u64) -> Result<Invocation, String> {
        self.new_pi_tab_named(&format!("PR #{pr}"), &self.work_dir)
    }

    fn open_in_split_with_size(
        &self,
        url: &str,
        label: &str,
        size: Option<SplitSize>,
    ) -> Result<String, String> {
        let url = checked_url(url)?;
        let safe_label = sanitize_pane_label(label);
        if let Err(why) = self.in_rex() {
            return self
                .system_browser(&url)?
                .run()
                .map(|_| format!("{why}; opened in the system browser instead"));
        }
        if let Some(size) = size {
            if let Ok(invocation) = self.browser_split_with_size(&url, &safe_label, size) {
                if invocation.run().is_ok() {
                    return Ok(format!("opened {safe_label} beside this pane"));
                }
            }
        }
        self.browser_split(&url, &safe_label)?
            .run()
            .map(|_| format!("opened {safe_label} beside this pane"))
    }

    /// Open `url` in a Rex right split, falling back to the platform browser outside Rex.
    pub fn open_in_split(&self, url: &str, label: &str) -> Result<String, String> {
        self.open_in_split_with_size(url, label, current_right_split_size(BROWSER_SPLIT_PCT))
    }
}

fn checked_tab_title(title: &str) -> Result<String, String> {
    let clean = sanitize_display_text(title);
    let trimmed = clean.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err(format!(
            "refusing tab title {trimmed:?}: must be non-empty and must not start with '-'"
        ));
    }
    Ok(sanitize_pane_label(trimmed))
}

impl Launcher {

    /// Open a command in a right split beside this pane. Refuses outside Rex.
    pub fn open_command_split(
        &self,
        label: &str,
        command: &[String],
        keep_open: bool,
    ) -> Result<String, String> {
        let safe_label = sanitize_pane_label(label);
        self.command_split(&safe_label, command, keep_open)?
            .run()
            .map(|_| format!("opened {safe_label} beside this pane"))
    }

    /// Focus a named command tab, or open one in `dir` (defaulting to `self.work_dir`).
    pub fn open_command_tab(
        &self,
        title: &str,
        dir: Option<&Path>,
        command: &[&str],
    ) -> Result<String, String> {
        let safe_title = sanitize_pane_label(title);
        if self.focus_tab(&safe_title)?.run().is_ok() {
            return Ok(format!("focused tab {safe_title}"));
        }
        let dir = dir.unwrap_or(&self.work_dir);
        self.new_command_tab(&safe_title, dir, command)?
            .run()
            .map(|_| format!("opened tab {safe_title}"))
    }

    /// Focus a named `pi` tab, or open one in `dir` (defaulting to `self.work_dir`).
    pub fn open_pi_tab(&self, title: &str, dir: Option<&Path>) -> Result<String, String> {
        let safe_title = sanitize_pane_label(title);
        if self.focus_tab(&safe_title)?.run().is_ok() {
            return Ok(format!("focused tab {safe_title}"));
        }
        let dir = dir.unwrap_or(&self.work_dir);
        self.new_pi_tab_named(&safe_title, dir)?
            .run()
            .map(|_| format!("opened pi in tab {safe_title}"))
    }

    /// Focus the PR's `pi` tab, or open one.
    pub fn open_pi(&self, pr: u64) -> Result<String, String> {
        self.open_pi_tab(&format!("PR #{pr}"), None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn launcher() -> Launcher {
        Launcher {
            rex: Some(PathBuf::from("/opt/rex")),
            terminal_browser: PathBuf::from("terminal-browser"),
            context: RexContext {
                server: Some("unix:///tmp/workspace-rex/server.sock".into()),
                block: Some("block:abc".into()),
            },
            work_dir: PathBuf::from("/tmp/work"),
        }
    }

    #[test]
    fn browser_split_and_sized_split_delegate_and_sanitize() {
        let inv = launcher()
            .browser_split("https://example.com/pr/1", "PR\u{202E} #1\x1b[31m")
            .unwrap();
        assert_eq!(inv.program, PathBuf::from("/opt/rex"));
        assert!(inv.args.contains(&"--label=PR #1[31m".to_string()));

        let size = SplitSize::for_right_split(180, 50, 3600, 2000, 55).unwrap();
        let sized = launcher()
            .browser_split_with_size("https://example.com/pr/1", "PR #1", size)
            .unwrap();
        assert_eq!(sized.args[6], "session.new_split");
    }

    #[test]
    fn command_split_passes_keep_open_sanitizes_and_refuses_empty() {
        let inv = launcher()
            .command_split(
                "Run\u{202E} check\x1b[31m",
                &["/bin/sh".into(), "-c".into(), "echo ok".into()],
                true,
            )
            .unwrap();
        assert_eq!(
            inv.args,
            [
                "-S",
                "unix:///tmp/workspace-rex/server.sock",
                "split",
                "-b",
                "block:abc",
                "--split=right",
                "--ratio",
                "55",
                "--label=Run check[31m",
                "--keep-open",
                "--",
                "/bin/sh",
                "-c",
                "echo ok",
            ]
        );

        let without_keep_open = launcher()
            .command_split("Check", &["echo".into()], false)
            .unwrap();
        assert!(!without_keep_open.args.contains(&"--keep-open".to_string()));
        assert!(launcher().command_split("Empty", &[], false).is_err());
    }

    #[test]
    fn focus_and_new_command_or_pi_tab_sanitize_titles_and_validate() {
        let focus = launcher().focus_tab("PR\u{202E} #9\x1b[0m").unwrap();
        assert_eq!(
            focus.args,
            [
                "-S",
                "unix:///tmp/workspace-rex/server.sock",
                "window",
                "focus",
                "-s",
                "block:abc",
                "PR #9[0m",
            ]
        );

        let pi_tab = launcher()
            .new_pi_tab_named("Review\x1b[31m #9", Path::new("/tmp/repo"))
            .unwrap();
        assert_eq!(
            pi_tab.args,
            [
                "-S",
                "unix:///tmp/workspace-rex/server.sock",
                "window",
                "new",
                "-s",
                "block:abc",
                "Review[31m #9",
                "-c",
                "/tmp/repo",
                "--",
                "pi",
            ]
        );

        assert!(launcher()
            .new_command_tab("Empty", Path::new("/tmp/repo"), &[])
            .is_err());
        assert!(launcher().focus_tab("-s").is_err());
        assert!(launcher().focus_tab("--help").is_err());
        assert!(launcher()
            .new_command_tab("-c", Path::new("/tmp/repo"), &["pi"])
            .is_err());
        assert!(launcher()
            .new_command_tab("\x1b   ", Path::new("/tmp/repo"), &["pi"])
            .is_err());
    }

    #[test]
    fn sibling_session_focus_and_new_tab_target_the_named_session() {
        let focus = launcher()
            .focus_tab_in_session("Agent Tabs", "Review\u{202E} #9")
            .unwrap();
        assert_eq!(focus.program, PathBuf::from("/opt/rex"));
        assert_eq!(
            focus.args,
            [
                "--autostart=false",
                "-S",
                "unix:///tmp/workspace-rex/server.sock",
                "window",
                "focus",
                "-s",
                "Agent Tabs",
                "Review #9",
            ]
        );

        let background = launcher()
            .new_command_tab_in_session(
                "Agent Tabs",
                "Prep standup",
                Path::new("/tmp/repo"),
                &["pi", "--session", "/tmp/s.jsonl"],
                false,
            )
            .unwrap();
        assert_eq!(
            background.args,
            [
                "--autostart=false",
                "-S",
                "unix:///tmp/workspace-rex/server.sock",
                "window",
                "new",
                "-s",
                "Agent Tabs",
                "Prep standup",
                "--cwd=/tmp/repo",
                "--focus=false",
                "--keep-open",
                "--",
                "pi",
                "--session",
                "/tmp/s.jsonl",
            ]
        );

        let focused = launcher()
            .new_command_tab_in_session("Agent Tabs", "Prep", Path::new("/tmp"), &["pi"], true)
            .unwrap();
        assert!(focused.args.contains(&"--focus=true".to_string()));
        assert!(!focused.args.contains(&"--focus=false".to_string()));

        // Works without REX_BLOCK: sibling sessions only need the server.
        let mut no_block = launcher();
        no_block.context.block = None;
        assert!(no_block.focus_tab_in_session("Agent Tabs", "Prep").is_ok());
        let mut no_server = launcher();
        no_server.context.server = None;
        assert!(no_server
            .focus_tab_in_session("Agent Tabs", "Prep")
            .is_err());
    }

    #[test]
    fn sibling_session_helpers_reject_flag_like_or_empty_names() {
        let l = launcher();
        assert!(l.focus_tab_in_session("-s", "Prep").is_err());
        assert!(l.focus_tab_in_session("--help", "Prep").is_err());
        assert!(l.focus_tab_in_session("Agent Tabs", "-x").is_err());
        assert!(l.focus_tab_in_session("\x1b  ", "Prep").is_err());
        assert!(l
            .new_command_tab_in_session("--server", "Prep", Path::new("/tmp"), &["pi"], false)
            .is_err());
        assert!(l
            .new_command_tab_in_session("Agent Tabs", "-c", Path::new("/tmp"), &["pi"], false)
            .is_err());
        assert!(l
            .new_command_tab_in_session("Agent Tabs", "Prep", Path::new("/tmp"), &[], true)
            .is_err());
    }

    #[test]
    fn checked_url_refuses_unsafe_schemes() {
        assert!(launcher().browser_split("file:///etc/passwd", "Bad").is_err());
        assert!(launcher().system_browser("javascript:alert(1)").is_err());
        assert!(launcher().system_browser("https://example.com").is_ok());
    }
}
