//! `workspace-tui`: generic stateless operator TUI for `agent-workspace-kit`.
//!
//! Speaks the runtime-agnostic `packages/core` HTTP/SSE API regardless of whether the workspace
//! runs on a local laptop (`local`) or Cloudflare Durable Objects (`cloudflare-do`), and runs
//! cleanly inside Rex, Herdr, tmux, or any plain terminal.

mod api;
mod app;
mod types;
mod ui;

use anyhow::{bail, Context as _};
use api::{ApiClient, ApiError, Loaded, Mutated, StreamEvent, DEFAULT_API_URL};
use app::{App, Effect, Tab};
use futures_util::StreamExt;
use kit_ui::browser::{LinkOpener, OpenOutcome};
use kit_ui::{osc7501, time};
use ratatui::crossterm::event::{Event, EventStream, KeyEventKind};
use std::fmt;
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::mpsc;

const MAX_TOKEN_FILE_BYTES: u64 = 64 * 1024;

const USAGE: &str = "\
workspace-tui: generic stateless operator TUI for agent-workspace-kit

Usage: workspace-tui [options]

Options:
  --api-url <URL>     Workspace HTTP API URL (env WORKSPACE_API_URL; default http://127.0.0.1:8787)
  --token-file <PATH> Path to file containing Bearer token (env WORKSPACE_API_TOKEN_FILE)
  --tab <TAB>         Initial tab: items | gates | feed | status (default items)
  --rex-bin <PATH>    Path to rex binary (env REX_BIN; optional)
  -h, --help          Show this help
  -V, --version       Show version

Environment:
  WORKSPACE_API_TOKEN       Optional Bearer token (fallback when --token-file / WORKSPACE_API_TOKEN_FILE is unset)
  WORKSPACE_API_TOKEN_FILE  Path to file containing Bearer token
  WORKSPACE_TUI_OSC7501=1   Emit OSC 7501 program status outside Rex (0 to disable inside Rex)
";

#[derive(Clone, PartialEq, Eq)]
pub struct Options {
    pub api_url: String,
    pub token: Option<String>,
    pub tab: Tab,
    pub rex_bin: Option<PathBuf>,
}

impl fmt::Debug for Options {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Options")
            .field("api_url", &self.api_url)
            .field("token", &self.token.as_ref().map(|_| "[REDACTED]"))
            .field("tab", &self.tab)
            .field("rex_bin", &self.rex_bin)
            .finish()
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Parsed {
    Run(Options),
    Help,
    Version,
}

fn read_token_file(path: &Path) -> anyhow::Result<String> {
    let file = std::fs::File::open(path)
        .with_context(|| format!("failed to open token file {}", path.display()))?;
    let mut buf = Vec::new();
    file.take(MAX_TOKEN_FILE_BYTES + 1)
        .read_to_end(&mut buf)
        .with_context(|| format!("failed to read token file {}", path.display()))?;
    if buf.len() as u64 > MAX_TOKEN_FILE_BYTES {
        bail!(
            "token file {} exceeds maximum size of {} bytes",
            path.display(),
            MAX_TOKEN_FILE_BYTES
        );
    }
    let raw = std::str::from_utf8(&buf)
        .map_err(|_| anyhow::anyhow!("token file {} is not valid UTF-8", path.display()))?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("token file {} is empty", path.display());
    }
    Ok(trimmed.to_string())
}

fn parse_args(args: &[String], env: &dyn Fn(&str) -> Option<String>) -> anyhow::Result<Parsed> {
    let non_empty = |k: &str| {
        env(k)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };

    let mut token_file: Option<PathBuf> = non_empty("WORKSPACE_API_TOKEN_FILE").map(PathBuf::from);
    let mut options = Options {
        api_url: non_empty("WORKSPACE_API_URL").unwrap_or_else(|| DEFAULT_API_URL.into()),
        token: non_empty("WORKSPACE_API_TOKEN"),
        tab: Tab::Items,
        rex_bin: non_empty("REX_BIN").map(PathBuf::from),
    };

    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        let (flag, inline) = match arg.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f, Some(v.to_string())),
            _ => (arg.as_str(), None),
        };
        let mut value = || -> anyhow::Result<String> {
            match inline.clone() {
                Some(v) => Ok(v),
                None => iter
                    .next()
                    .cloned()
                    .with_context(|| format!("{flag} requires a value")),
            }
        };
        match flag {
            "-h" | "--help" => return Ok(Parsed::Help),
            "-V" | "--version" => return Ok(Parsed::Version),
            "--api-url" => options.api_url = value()?,
            "--token-file" => {
                let raw = value()?;
                if raw.trim().is_empty() {
                    bail!("--token-file requires a non-empty path");
                }
                token_file = Some(PathBuf::from(raw));
            }
            "--token" => bail!(
                "--token is not supported because CLI arguments are visible in process listings; pass --token-file <PATH> or set WORKSPACE_API_TOKEN / WORKSPACE_API_TOKEN_FILE"
            ),
            "--tab" => {
                let raw = value()?;
                options.tab = Tab::parse(&raw)
                    .with_context(|| format!("--tab {raw}: use items, gates, feed, or status"))?;
            }
            "--rex-bin" => options.rex_bin = Some(PathBuf::from(value()?)),
            other => bail!("unknown option {other}\n\n{USAGE}"),
        }
    }

    if let Some(path) = token_file.as_deref() {
        options.token = Some(read_token_file(path)?);
    }

    Ok(Parsed::Run(options))
}

enum Message {
    Loaded(Result<Loaded, ApiError>),
    Mutated(Result<Mutated, ApiError>),
    Stream(StreamEvent),
    Opened(Result<OpenOutcome, String>),
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let options = match parse_args(&args, &|k| std::env::var(k).ok())? {
        Parsed::Help => {
            print!("{USAGE}");
            return Ok(());
        }
        Parsed::Version => {
            println!("workspace-tui {}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        Parsed::Run(options) => options,
    };

    let api = ApiClient::new(&options.api_url, options.token.clone())?;
    let opener = LinkOpener::from_env(options.rex_bin.as_deref());

    let mut terminal = ratatui::init();
    let result = run(&mut terminal, api, opener, options).await;
    ratatui::restore();
    result
}

async fn run(
    terminal: &mut ratatui::DefaultTerminal,
    api: ApiClient,
    opener: LinkOpener,
    options: Options,
) -> anyhow::Result<()> {
    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
    let mut app = App::new(options.tab, api.base_url());
    let mut emitter = osc7501::Emitter::new(osc7501::enabled_from_env());

    // Start background SSE stream follower.
    {
        let (stream_tx, mut stream_rx) = mpsc::unbounded_channel();
        tokio::spawn(api.clone().follow_events(stream_tx));
        let tx = tx.clone();
        tokio::spawn(async move {
            while let Some(ev) = stream_rx.recv().await {
                if tx.send(Message::Stream(ev)).is_err() {
                    break;
                }
            }
        });
    }

    dispatch_effects(app.initial_effects(), &api, &opener, &tx);

    let mut term_events = EventStream::new();
    let mut tick = tokio::time::interval(Duration::from_secs(1));

    loop {
        let now_ms = time::now_millis();
        terminal.draw(|frame| ui::draw(frame, &app, now_ms))?;

        if let Some(seq) = emitter.update(&app.program_status()) {
            let _ = write!(std::io::stdout(), "{seq}");
            let _ = std::io::stdout().flush();
        }

        if app.should_quit {
            break;
        }

        tokio::select! {
            maybe_msg = rx.recv() => {
                let Some(msg) = maybe_msg else { break; };
                let effects = match msg {
                    Message::Loaded(res) => {
                        app.on_loaded(res);
                        Vec::new()
                    }
                    Message::Mutated(res) => app.on_mutated(res),
                    Message::Stream(ev) => app.on_stream(ev, time::now_millis()),
                    Message::Opened(res) => {
                        // Never write raw OSC 8 escape sequences straight to stdout while ratatui
                        // owns the alternate screen; surface the sanitized outcome message in the
                        // footer status bar instead.
                        app.on_open_result(res.map(|outcome| outcome.message().to_string()));
                        Vec::new()
                    }
                };
                dispatch_effects(effects, &api, &opener, &tx);
            }
            maybe_ev = term_events.next() => {
                match maybe_ev {
                    Some(Ok(Event::Key(key))) if key.kind == KeyEventKind::Press => {
                        let effects = app.handle_key(key);
                        dispatch_effects(effects, &api, &opener, &tx);
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) | None => break,
                }
            }
            _ = tick.tick() => {}
        }
    }

    Ok(())
}

fn dispatch_effects(
    effects: Vec<Effect>,
    api: &ApiClient,
    opener: &LinkOpener,
    tx: &mpsc::UnboundedSender<Message>,
) {
    for effect in effects {
        match effect {
            Effect::Fetch(req) => {
                let api = api.clone();
                let tx = tx.clone();
                tokio::spawn(async move {
                    let res = api.execute_request(&req).await;
                    let _ = tx.send(Message::Loaded(res));
                });
            }
            Effect::Mutate(mutation) => {
                let api = api.clone();
                let tx = tx.clone();
                tokio::spawn(async move {
                    let res = api.execute_mutation(&mutation).await;
                    let _ = tx.send(Message::Mutated(res));
                });
            }
            Effect::OpenUrl { url, label } => {
                let opener = opener.clone();
                let tx = tx.clone();
                tokio::task::spawn_blocking(move || {
                    let res = opener.open_link(&url, &label);
                    let _ = tx.send(Message::Opened(res));
                });
            }
            Effect::Quit => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_token_file(name: &str, content: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("workspace-tui-tok-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        std::fs::write(&path, content).unwrap();
        path
    }

    #[test]
    fn parses_cli_flags_and_env_fallbacks() {
        let env = |k: &str| match k {
            "WORKSPACE_API_URL" => Some("https://team.example.workers.dev".into()),
            "WORKSPACE_API_TOKEN" => Some("  env-token\n".into()),
            _ => None,
        };
        let parsed = parse_args(&["--tab".into(), "gates".into()], &env).unwrap();
        assert_eq!(
            parsed,
            Parsed::Run(Options {
                api_url: "https://team.example.workers.dev".into(),
                token: Some("env-token".into()),
                tab: Tab::Gates,
                rex_bin: None,
            })
        );

        let token_path = temp_token_file("cli-override.token", "  file-secret-123 \n");
        let override_args = vec![
            "--api-url=http://127.0.0.1:9000".into(),
            "--token-file".into(),
            token_path.display().to_string(),
            "--tab=status".into(),
        ];
        let parsed = parse_args(&override_args, &env).unwrap();
        let _ = std::fs::remove_file(&token_path);
        assert_eq!(
            parsed,
            Parsed::Run(Options {
                api_url: "http://127.0.0.1:9000".into(),
                token: Some("file-secret-123".into()),
                tab: Tab::Status,
                rex_bin: None,
            })
        );
        // Debug formatting must never leak the Bearer token.
        let dbg = format!("{parsed:?}");
        assert!(!dbg.contains("file-secret-123"));
        assert!(dbg.contains("[REDACTED]"));
    }

    #[test]
    fn reads_token_from_env_token_file_and_rejects_unreadable_or_empty() {
        let token_path = temp_token_file("env-file.token", "env-file-token\r\n");
        let token_str = token_path.display().to_string();
        let env = |k: &str| match k {
            "WORKSPACE_API_TOKEN_FILE" => Some(token_str.clone()),
            "WORKSPACE_API_TOKEN" => Some("ignored-env-token".into()),
            _ => None,
        };
        let parsed = parse_args(&[], &env).unwrap();
        let _ = std::fs::remove_file(&token_path);
        assert_eq!(
            parsed,
            Parsed::Run(Options {
                api_url: DEFAULT_API_URL.into(),
                token: Some("env-file-token".into()),
                tab: Tab::Items,
                rex_bin: None,
            })
        );

        // Missing file fails cleanly without panic.
        let empty = |_: &str| None;
        let missing = parse_args(
            &[
                "--token-file".into(),
                "/nonexistent/workspace-tui-missing.token".into(),
            ],
            &empty,
        )
        .unwrap_err();
        assert!(missing.to_string().contains("failed to open token file"));

        // Empty token file fails cleanly.
        let empty_file = temp_token_file("empty.token", "  \n\t ");
        let empty_err = parse_args(
            &["--token-file".into(), empty_file.display().to_string()],
            &empty,
        )
        .unwrap_err();
        let _ = std::fs::remove_file(&empty_file);
        assert!(empty_err.to_string().contains("is empty"));

        // --help still works even when WORKSPACE_API_TOKEN_FILE points to a missing file.
        let bad_env = |k: &str| match k {
            "WORKSPACE_API_TOKEN_FILE" => Some("/nonexistent/does-not-exist.token".into()),
            _ => None,
        };
        assert_eq!(
            parse_args(&["--help".into()], &bad_env).unwrap(),
            Parsed::Help
        );
    }

    #[test]
    fn rejects_raw_token_flag_without_leaking_secret() {
        let empty = |_: &str| None;
        let err1 = parse_args(&["--token".into(), "super-secret-xyz".into()], &empty).unwrap_err();
        assert!(err1.to_string().contains("--token-file"));
        assert!(!err1.to_string().contains("super-secret-xyz"));

        let err2 = parse_args(&["--token=super-secret-xyz".into()], &empty).unwrap_err();
        assert!(err2.to_string().contains("--token-file"));
        assert!(!err2.to_string().contains("super-secret-xyz"));
    }

    #[test]
    fn rejects_invalid_tab_or_unknown_option() {
        let empty = |_: &str| None;
        assert!(parse_args(&["--tab".into(), "nope".into()], &empty).is_err());
        assert!(parse_args(&["--bogus".into()], &empty).is_err());
    }
}
