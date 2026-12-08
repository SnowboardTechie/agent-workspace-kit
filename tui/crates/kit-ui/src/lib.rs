//! Shared terminal UI primitives for `agent-workspace-kit` TUIs.
//!
//! Designed to work natively inside Rex (OSC 7501 Program Status and `terminal-browser` splits)
//! while degrading cleanly in Herdr, tmux, Ghostty, or plain terminals.

pub mod browser;
pub mod markdown;
pub mod osc7501;
pub mod rex;
pub mod theme;
pub mod time;
