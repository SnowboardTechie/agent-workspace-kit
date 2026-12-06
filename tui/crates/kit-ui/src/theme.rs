//! Shared visual theme, status badges, responsive layout helpers, and Unicode-width truncation.

use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::Span;
use unicode_width::UnicodeWidthChar;

/// Color palette and common styles for `agent-workspace-kit` TUIs.
#[derive(Debug, Clone, Copy)]
pub struct Theme {
    pub accent: Color,
    pub muted: Color,
    pub border: Color,
    pub border_focused: Color,
    pub success: Color,
    pub warning: Color,
    pub danger: Color,
    pub info: Color,
    pub selected_bg: Color,
    pub selected_fg: Color,
}

impl Default for Theme {
    fn default() -> Self {
        Self {
            accent: Color::Cyan,
            muted: Color::DarkGray,
            border: Color::DarkGray,
            border_focused: Color::Cyan,
            success: Color::Green,
            warning: Color::Yellow,
            danger: Color::Red,
            info: Color::Blue,
            selected_bg: Color::DarkGray,
            selected_fg: Color::White,
        }
    }
}

impl Theme {
    pub fn title(self) -> Style {
        Style::default()
            .fg(self.accent)
            .add_modifier(Modifier::BOLD)
    }

    pub fn muted(self) -> Style {
        Style::default().fg(self.muted)
    }

    pub fn selected(self) -> Style {
        Style::default()
            .bg(self.selected_bg)
            .fg(self.selected_fg)
            .add_modifier(Modifier::BOLD)
    }

    pub fn tab_active(self) -> Style {
        Style::default()
            .fg(Color::Black)
            .bg(self.accent)
            .add_modifier(Modifier::BOLD)
    }

    pub fn tab_inactive(self) -> Style {
        Style::default().fg(Color::Gray)
    }

    pub fn border(self, focused: bool) -> Style {
        Style::default().fg(if focused {
            self.border_focused
        } else {
            self.border
        })
    }
}

/// Returns `true` for C0/C1 control characters and Unicode BiDi override/isolate/mark characters
/// that can corrupt terminal rendering or spoof displayed text/URLs.
pub fn is_unsafe_display_char(c: char) -> bool {
    matches!(
        c as u32,
        0x00..=0x1F
            | 0x7F..=0x9F
            | 0x061C
            | 0x200E
            | 0x200F
            | 0x202A..=0x202E
            | 0x2066..=0x2069
    )
}

/// Strip C0/C1 control characters (`U+0000`–`U+001F`, `U+007F`–`U+009F`) and Unicode BiDi
/// override/isolate/mark characters (`U+061C`, `U+200E`, `U+200F`, `U+202A`–`U+202E`,
/// `U+2066`–`U+2069`) from untrusted display text.
pub fn sanitize_display_text(s: &str) -> String {
    s.chars().filter(|c| !is_unsafe_display_char(*c)).collect()
}

/// Build a compact bracketed status badge span.
pub fn badge(label: &str, fg: Color, bg: Option<Color>) -> Span<'static> {
    let mut style = Style::default().fg(fg).add_modifier(Modifier::BOLD);
    if let Some(bg) = bg {
        style = style.bg(bg);
    }
    let clean = sanitize_display_text(label);
    Span::styled(format!(" {clean} "), style)
}

/// Styled badge for a `WorkspaceItemState` string.
pub fn item_state_badge(state: &str) -> Span<'static> {
    match state {
        "needs_review" => badge("REVIEW", Color::Black, Some(Color::Yellow)),
        "running" => badge("RUNNING", Color::Black, Some(Color::Cyan)),
        "queued" => badge("QUEUED", Color::White, Some(Color::DarkGray)),
        "approved" => badge("APPROVED", Color::Black, Some(Color::Green)),
        "rejected" => badge("REJECTED", Color::White, Some(Color::Magenta)),
        "failed" => badge("FAILED", Color::White, Some(Color::Red)),
        "skipped" => badge("SKIPPED", Color::Gray, None),
        other => badge(&other.to_uppercase(), Color::White, Some(Color::DarkGray)),
    }
}

/// Styled badge for a write-permission `GateMode` string.
pub fn gate_mode_badge(mode: &str) -> Span<'static> {
    match mode {
        "shadow" => badge("SHADOW", Color::Black, Some(Color::Yellow)),
        "live" => badge("LIVE", Color::Black, Some(Color::Green)),
        "paused" => badge("PAUSED", Color::White, Some(Color::Red)),
        other => badge(&other.to_uppercase(), Color::White, Some(Color::DarkGray)),
    }
}

/// Styled badge for a `FeedLevel` string.
pub fn feed_level_badge(level: &str) -> Span<'static> {
    match level {
        "error" => badge("ERROR", Color::White, Some(Color::Red)),
        "attention" => badge("ATTN", Color::Black, Some(Color::Yellow)),
        "info" => badge("INFO", Color::Black, Some(Color::Cyan)),
        other => badge(&other.to_uppercase(), Color::White, Some(Color::DarkGray)),
    }
}

/// Styled badge indicating live SSE stream health.
pub fn connection_badge(connected: bool, stale: bool) -> Span<'static> {
    if !connected {
        badge("RECONNECTING", Color::White, Some(Color::Red))
    } else if stale {
        badge("STALE", Color::Black, Some(Color::Yellow))
    } else {
        badge("LIVE", Color::Black, Some(Color::Green))
    }
}

/// Outer chrome layout: header bar, body area, and footer bar.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AppShellLayout {
    pub header: Rect,
    pub body: Rect,
    pub footer: Rect,
}

pub fn app_shell(area: Rect) -> AppShellLayout {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(3),
            Constraint::Min(4),
            Constraint::Length(2),
        ])
        .split(area);
    AppShellLayout {
        header: chunks[0],
        body: chunks[1],
        footer: chunks[2],
    }
}

/// Responsive master-detail split: side-by-side at >= 90 columns, stacked vertically below that.
pub fn master_detail(area: Rect, master_pct: u16) -> (Rect, Rect) {
    let master_pct = master_pct.clamp(20, 80);
    let direction = if area.width >= 90 {
        Direction::Horizontal
    } else {
        Direction::Vertical
    };
    let chunks = Layout::default()
        .direction(direction)
        .constraints([
            Constraint::Percentage(master_pct),
            Constraint::Percentage(100 - master_pct),
        ])
        .split(area);
    (chunks[0], chunks[1])
}

/// Compute a centered modal rectangle bounded cleanly inside `area`.
pub fn centered_modal(area: Rect, width_pct: u16, height: u16) -> Rect {
    let w_pct = width_pct.clamp(30, 95);
    let target_w = ((u32::from(area.width) * u32::from(w_pct)) / 100)
        .max(24)
        .min(u32::from(area.width)) as u16;
    let target_h = height.min(area.height).max(3).min(area.height);
    let x = area.x + area.width.saturating_sub(target_w) / 2;
    let y = area.y + area.height.saturating_sub(target_h) / 2;
    Rect::new(x, y, target_w, target_h)
}

/// Truncate `text` to at most `max_cols` terminal display columns, adding `…` when clipped.
pub fn truncate_width(text: &str, max_cols: usize) -> String {
    if max_cols == 0 {
        return String::new();
    }
    let total: usize = text.chars().map(|c| c.width().unwrap_or(0)).sum();
    if total <= max_cols {
        return text.to_string();
    }
    if max_cols == 1 {
        return "…".to_string();
    }
    let mut out = String::new();
    let mut used = 0usize;
    let limit = max_cols - 1;
    for c in text.chars() {
        let w = c.width().unwrap_or(0);
        if used + w > limit {
            break;
        }
        out.push(c);
        used += w;
    }
    out.push('…');
    out
}

/// Pad or truncate `text` to an exact display width.
pub fn pad_width(text: &str, width: usize) -> String {
    let truncated = truncate_width(text, width);
    let used: usize = truncated.chars().map(|c| c.width().unwrap_or(0)).sum();
    if used >= width {
        truncated
    } else {
        format!("{truncated}{}", " ".repeat(width - used))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_and_pad_respect_display_width() {
        assert_eq!(truncate_width("hello", 10), "hello");
        assert_eq!(truncate_width("hello world", 6), "hello…");
        assert_eq!(truncate_width("hello", 1), "…");
        assert_eq!(truncate_width("hello", 0), "");
        // CJK wide chars take 2 columns each.
        assert_eq!(truncate_width("你好世界", 5), "你好…");
        assert_eq!(pad_width("hi", 5), "hi   ");
        assert_eq!(pad_width("abcdef", 4), "abc…");
    }

    #[test]
    fn badges_cover_core_states_modes_and_levels() {
        assert_eq!(item_state_badge("needs_review").content, " REVIEW ");
        assert_eq!(item_state_badge("failed").content, " FAILED ");
        assert_eq!(gate_mode_badge("shadow").content, " SHADOW ");
        assert_eq!(gate_mode_badge("live").content, " LIVE ");
        assert_eq!(gate_mode_badge("paused").content, " PAUSED ");
        assert_eq!(feed_level_badge("attention").content, " ATTN ");
        assert_eq!(connection_badge(true, false).content, " LIVE ");
        assert_eq!(connection_badge(true, true).content, " STALE ");
        assert_eq!(connection_badge(false, false).content, " RECONNECTING ");
    }

    #[test]
    fn layout_helpers_adapt_to_width() {
        let wide = Rect::new(0, 0, 120, 40);
        let (left, right) = master_detail(wide, 40);
        assert_eq!(left.y, right.y);
        assert!(left.width < right.width);

        let narrow = Rect::new(0, 0, 72, 30);
        let (top, bottom) = master_detail(narrow, 40);
        assert_eq!(top.x, bottom.x);
        assert!(top.y < bottom.y);

        let modal = centered_modal(wide, 60, 9);
        assert!(modal.x > 0 && modal.y > 0);
        assert_eq!(modal.height, 9);
    }

    #[test]
    fn sanitize_display_text_strips_controls_and_bidi_overrides() {
        let raw = concat!(
            "PR\x00 #42\x1b[31m\n",
            "\x7f\u{0085}\u{009B}2J ",
            "\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}",
            "https://evil.test/\u{2066}\u{2067}\u{2068}\u{2069}",
            "\u{200E}\u{200F}\u{061C}ok"
        );
        assert_eq!(
            sanitize_display_text(raw),
            "PR #42[31m2J https://evil.test/ok"
        );
        // Normal Unicode text is preserved untouched.
        assert_eq!(
            sanitize_display_text("café — 你好 · PR #42"),
            "café — 你好 · PR #42"
        );
    }
}
