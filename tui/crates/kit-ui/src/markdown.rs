//! Markdown rendering via `pulldown-cmark` into `ratatui::text::Text` / styled lines.
//!
//! Strips optional leading YAML frontmatter (`---` … `---` or `...`), preserves link destinations
//! alongside styled spans for clickable or keyboard-openable links, and provides Unicode-width-aware
//! wrapping.

use pulldown_cmark::{CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span, Text};
use unicode_width::UnicodeWidthChar;

/// Link destination and display label extracted from Markdown.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Link {
    pub url: String,
    pub label: String,
}

/// Location of a link span inside [`Rich::lines`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkSpan {
    pub line: usize,
    pub span: usize,
    pub link: Link,
}

/// Styled lines paired with link span metadata.
#[derive(Debug, Clone, Default)]
pub struct Rich {
    pub lines: Vec<Line<'static>>,
    pub links: Vec<LinkSpan>,
}

impl Rich {
    pub fn push(&mut self, line: impl Into<Line<'static>>) {
        self.lines.push(line.into());
    }

    pub fn extend(&mut self, lines: impl IntoIterator<Item = Line<'static>>) {
        self.lines.extend(lines);
    }

    pub fn append(&mut self, other: Rich) {
        let offset = self.lines.len();
        self.lines.extend(other.lines);
        self.links.extend(other.links.into_iter().map(|l| LinkSpan {
            line: l.line + offset,
            ..l
        }));
    }

    pub fn push_link(
        &mut self,
        prefix: Vec<Span<'static>>,
        text: impl Into<String>,
        link: Link,
        suffix: &str,
    ) {
        let span = prefix.len();
        let mut spans = prefix;
        spans.push(Span::styled(text.into(), link_style(Style::default())));
        if !suffix.is_empty() {
            spans.push(Span::styled(
                suffix.to_string(),
                Style::default().add_modifier(Modifier::DIM),
            ));
        }
        self.links.push(LinkSpan {
            line: self.lines.len(),
            span,
            link,
        });
        self.lines.push(Line::from(spans));
    }

    /// Convert into a `ratatui::text::Text<'static>`.
    pub fn into_text(self) -> Text<'static> {
        Text::from(self.lines)
    }
}

/// Visual placement of a wrapped link segment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrappedLink {
    pub line: usize,
    pub col: u16,
    pub width: u16,
    pub link: Link,
}

#[derive(Debug, Clone, Copy)]
struct Cell {
    c: char,
    w: usize,
    style: Style,
    span: usize,
}

/// Wrap `rich` to `width` terminal columns (word boundaries first, character boundaries for long
/// tokens) and return wrapped lines alongside link hitboxes.
pub fn wrap(rich: &Rich, width: u16) -> (Vec<Line<'static>>, Vec<WrappedLink>) {
    let width = (width as usize).max(1);
    let mut out = Vec::new();
    let mut placed = Vec::new();
    for (li, line) in rich.lines.iter().enumerate() {
        let cells: Vec<Cell> = line
            .spans
            .iter()
            .enumerate()
            .flat_map(|(si, span)| {
                let style = line.style.patch(span.style);
                span.content.chars().filter_map(move |c| {
                    let w = c.width().unwrap_or(0);
                    (w > 0 || c == ' ').then_some(Cell {
                        c,
                        w: w.max(if c == ' ' { 1 } else { 0 }),
                        style,
                        span: si,
                    })
                })
            })
            .collect();
        let mut rows: Vec<Vec<&Cell>> = vec![Vec::new()];
        let mut used = 0usize;
        let mut i = 0;
        while i < cells.len() {
            let space = cells[i].c == ' ';
            let mut j = i;
            while j < cells.len() && (cells[j].c == ' ') == space {
                j += 1;
            }
            let token = &cells[i..j];
            let tw: usize = token.iter().map(|c| c.w).sum();
            if used + tw <= width {
                rows.last_mut().unwrap().extend(token.iter());
                used += tw;
            } else if space {
                rows.push(Vec::new());
                used = 0;
            } else {
                if used > 0 && tw <= width {
                    let last = rows.last_mut().unwrap();
                    while last.last().is_some_and(|c| c.c == ' ') {
                        last.pop();
                    }
                    rows.push(Vec::new());
                    used = 0;
                }
                for cell in token {
                    if used + cell.w > width && used > 0 {
                        rows.push(Vec::new());
                        used = 0;
                    }
                    rows.last_mut().unwrap().push(cell);
                    used += cell.w;
                }
            }
            i = j;
        }
        for row in rows {
            let visual = out.len();
            let mut spans: Vec<Span<'static>> = Vec::new();
            let mut current: Option<(usize, Style, String)> = None;
            let mut col = 0usize;
            let mut runs: Vec<(usize, usize, usize)> = Vec::new();
            for cell in row {
                match &mut current {
                    Some((s, st, text)) if *s == cell.span && *st == cell.style => {
                        text.push(cell.c);
                    }
                    _ => {
                        if let Some((_, st, text)) = current.take() {
                            spans.push(Span::styled(text, st));
                        }
                        current = Some((cell.span, cell.style, cell.c.to_string()));
                    }
                }
                match runs.last_mut() {
                    Some((s, c, w)) if *s == cell.span && *c + *w == col => *w += cell.w,
                    _ => runs.push((cell.span, col, cell.w)),
                }
                col += cell.w;
            }
            if let Some((_, st, text)) = current {
                spans.push(Span::styled(text, st));
            }
            for (span, col, w) in runs {
                if let Some(link) = rich.links.iter().find(|l| l.line == li && l.span == span) {
                    placed.push(WrappedLink {
                        line: visual,
                        col: col as u16,
                        width: w as u16,
                        link: link.link.clone(),
                    });
                }
            }
            out.push(Line::from(spans).style(line.style));
        }
    }
    (out, placed)
}

/// Standard link styling: cyan and underlined.
pub fn link_style(base: Style) -> Style {
    base.fg(Color::Cyan).add_modifier(Modifier::UNDERLINED)
}

/// Remove a leading YAML frontmatter block (`---` … `---` or `...`), supporting LF/CRLF and an
/// optional UTF-8 BOM. Later horizontal rules (`---`) and unclosed blocks are left untouched.
pub fn strip_frontmatter(md: &str) -> &str {
    let body = md.strip_prefix('\u{feff}').unwrap_or(md);
    let Some(mut rest) = body
        .strip_prefix("---\n")
        .or_else(|| body.strip_prefix("---\r\n"))
    else {
        return md;
    };
    while !rest.is_empty() {
        let (line, after) = match rest.find('\n') {
            Some(i) => (&rest[..i], &rest[i + 1..]),
            None => (rest, ""),
        };
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line == "---" || line == "..." {
            return after.trim_start_matches(['\r', '\n']);
        }
        rest = after;
    }
    md
}

/// Compact display form for bare URLs without link text (host + path, max 48 chars).
pub fn short_url(url: &str) -> String {
    let shown = match url::Url::parse(url) {
        Ok(parsed) if parsed.host_str().is_some() => {
            let path = parsed.path().trim_end_matches('/');
            format!("{}{}", parsed.host_str().unwrap_or_default(), path)
        }
        _ => url.to_string(),
    };
    let shown = crate::theme::sanitize_display_text(&shown);
    if shown.chars().count() > 48 {
        let cut: String = shown.chars().take(47).collect();
        format!("{cut}…")
    } else {
        shown
    }
}

struct LinkState {
    url: String,
    text: String,
    spans: Vec<(usize, usize)>,
}

struct Renderer {
    out: Rich,
    line: Vec<Span<'static>>,
    styles: Vec<Style>,
    lists: Vec<Option<u64>>,
    marker: Option<String>,
    quotes: usize,
    code: Option<String>,
    link: Option<LinkState>,
    started: bool,
}

impl Renderer {
    fn new() -> Self {
        Self {
            out: Rich::default(),
            line: Vec::new(),
            styles: vec![Style::default()],
            lists: Vec::new(),
            marker: None,
            quotes: 0,
            code: None,
            link: None,
            started: false,
        }
    }

    fn style(&self) -> Style {
        *self.styles.last().unwrap_or(&Style::default())
    }

    fn push_style(&mut self, f: impl FnOnce(Style) -> Style) {
        let next = f(self.style());
        self.styles.push(next);
    }

    fn pop_style(&mut self) {
        if self.styles.len() > 1 {
            self.styles.pop();
        }
    }

    fn start_line(&mut self) {
        if self.started {
            return;
        }
        self.started = true;
        for _ in 0..self.quotes {
            self.line.push(Span::styled(
                "│ ".to_string(),
                Style::default().fg(Color::Green),
            ));
        }
        if !self.lists.is_empty() {
            let indent = "  ".repeat(self.lists.len() - 1);
            if !indent.is_empty() {
                self.line.push(Span::raw(indent));
            }
            match self.marker.take() {
                Some(marker) => self
                    .line
                    .push(Span::styled(marker, Style::default().fg(Color::Yellow))),
                None => self.line.push(Span::raw("  ".to_string())),
            }
        }
    }

    fn text(&mut self, text: &str, style: Style) {
        for (i, piece) in text.split('\n').enumerate() {
            if i > 0 {
                self.end_line();
            }
            let piece = crate::theme::sanitize_display_text(piece);
            if piece.is_empty() {
                continue;
            }
            self.start_line();
            let style = match &self.link {
                Some(_) => link_style(style),
                None => style,
            };
            if let Some(link) = &mut self.link {
                link.text.push_str(&piece);
                link.spans.push((self.out.lines.len(), self.line.len()));
            }
            self.line.push(Span::styled(piece, style));
        }
    }

    fn end_line(&mut self) {
        if !self.started && self.line.is_empty() {
            self.start_line();
        }
        let spans = std::mem::take(&mut self.line);
        self.out.lines.push(Line::from(spans));
        self.started = false;
    }

    fn flush(&mut self) {
        if self.started || !self.line.is_empty() {
            self.end_line();
        }
    }

    fn block_end(&mut self) {
        self.flush();
        if self.lists.is_empty() && self.quotes == 0 {
            self.blank();
        }
    }

    fn blank(&mut self) {
        if self
            .out
            .lines
            .last()
            .is_some_and(|l| l.spans.iter().all(|s| s.content.trim().is_empty()))
        {
            return;
        }
        if !self.out.lines.is_empty() {
            self.out.lines.push(Line::default());
        }
    }

    fn event(&mut self, event: Event) {
        match event {
            Event::Start(tag) => self.start(tag),
            Event::End(tag) => self.end(tag),
            Event::Text(text) => match &self.code {
                Some(lang) => {
                    let lang = lang.clone();
                    let body = text.strip_suffix('\n').unwrap_or(&text);
                    for raw in body.split('\n') {
                        let clean = crate::theme::sanitize_display_text(raw);
                        self.start_line();
                        let color = match (lang.as_str(), clean.chars().next()) {
                            ("diff", Some('+')) => Color::Green,
                            ("diff", Some('-')) => Color::Red,
                            ("diff", Some('@')) => Color::Cyan,
                            _ => Color::Yellow,
                        };
                        self.line.push(Span::styled(
                            format!("  {clean}"),
                            Style::default().fg(color),
                        ));
                        self.end_line();
                    }
                }
                None => {
                    let style = self.style();
                    self.text(&text, style);
                }
            },
            Event::Code(code) => {
                let style = self.style().fg(Color::Yellow);
                self.text(&code, style);
            }
            Event::InlineMath(m) | Event::DisplayMath(m) => {
                let style = self.style().fg(Color::Yellow);
                self.text(&m, style);
            }
            Event::Html(html) | Event::InlineHtml(html) => {
                let trimmed = html.trim();
                if trimmed.is_empty() || trimmed.starts_with("<!--") {
                    return;
                }
                let style = self.style().add_modifier(Modifier::DIM);
                self.text(html.trim_end_matches('\n'), style);
            }
            Event::FootnoteReference(name) => {
                let style = self.style().add_modifier(Modifier::DIM);
                self.text(&format!("[^{name}]"), style);
            }
            Event::SoftBreak | Event::HardBreak => self.end_line(),
            Event::Rule => {
                self.flush();
                self.out.lines.push(Line::from(Span::styled(
                    "─".repeat(32),
                    Style::default().fg(Color::DarkGray),
                )));
                self.blank();
            }
            Event::TaskListMarker(checked) => {
                let style = self.style().fg(Color::Yellow);
                self.text(if checked { "[x] " } else { "[ ] " }, style);
            }
        }
    }

    fn start(&mut self, tag: Tag) {
        match tag {
            Tag::Heading { level, .. } => {
                self.flush();
                self.push_style(|s| match level {
                    HeadingLevel::H1 => s
                        .fg(Color::Magenta)
                        .add_modifier(Modifier::BOLD | Modifier::UNDERLINED),
                    HeadingLevel::H2 => s.fg(Color::Magenta).add_modifier(Modifier::BOLD),
                    _ => s.add_modifier(Modifier::BOLD),
                });
            }
            Tag::Paragraph => {}
            Tag::BlockQuote(_) => {
                self.flush();
                self.quotes += 1;
                self.push_style(|s| s.add_modifier(Modifier::ITALIC));
            }
            Tag::CodeBlock(kind) => {
                self.flush();
                self.code = Some(match kind {
                    CodeBlockKind::Fenced(lang) => {
                        lang.split_whitespace().next().unwrap_or("").to_string()
                    }
                    CodeBlockKind::Indented => String::new(),
                });
            }
            Tag::List(start) => {
                self.flush();
                self.lists.push(start);
            }
            Tag::Item => {
                self.flush();
                let marker = match self.lists.last_mut() {
                    Some(Some(n)) => {
                        let marker = format!("{n}. ");
                        *n += 1;
                        marker
                    }
                    _ => "• ".to_string(),
                };
                self.marker = Some(marker);
            }
            Tag::Emphasis => self.push_style(|s| s.add_modifier(Modifier::ITALIC)),
            Tag::Strong => self.push_style(|s| s.add_modifier(Modifier::BOLD)),
            Tag::Strikethrough => self.push_style(|s| s.add_modifier(Modifier::CROSSED_OUT)),
            Tag::Link { dest_url, .. } | Tag::Image { dest_url, .. } => {
                self.link = Some(LinkState {
                    url: dest_url.to_string(),
                    text: String::new(),
                    spans: Vec::new(),
                });
            }
            _ => self.push_style(|s| s),
        }
    }

    fn end(&mut self, tag: TagEnd) {
        match tag {
            TagEnd::Heading(_) => {
                self.pop_style();
                self.block_end();
            }
            TagEnd::Paragraph => self.block_end(),
            TagEnd::BlockQuote(_) => {
                self.pop_style();
                self.flush();
                self.quotes = self.quotes.saturating_sub(1);
                if self.quotes == 0 && self.lists.is_empty() {
                    self.blank();
                }
            }
            TagEnd::CodeBlock => {
                self.code = None;
                self.block_end();
            }
            TagEnd::List(_) => {
                self.flush();
                self.lists.pop();
                if self.lists.is_empty() && self.quotes == 0 {
                    self.blank();
                }
            }
            TagEnd::Item => {
                self.flush();
                self.marker = None;
            }
            TagEnd::Emphasis | TagEnd::Strong | TagEnd::Strikethrough => self.pop_style(),
            TagEnd::Link | TagEnd::Image => {
                let Some(mut link) = self.link.take() else {
                    return;
                };
                if link.text.trim().is_empty() {
                    self.start_line();
                    link.text = short_url(&link.url);
                    link.spans.push((self.out.lines.len(), self.line.len()));
                    self.line
                        .push(Span::styled(link.text.clone(), link_style(self.style())));
                }
                for (line, span) in link.spans {
                    self.out.links.push(LinkSpan {
                        line,
                        span,
                        link: Link {
                            url: link.url.clone(),
                            label: link.text.clone(),
                        },
                    });
                }
            }
            _ => self.pop_style(),
        }
    }

    fn finish(mut self) -> Rich {
        self.flush();
        while self
            .out
            .lines
            .last()
            .is_some_and(|l| l.spans.iter().all(|s| s.content.trim().is_empty()))
        {
            self.out.lines.pop();
        }
        self.out
    }
}

/// Render Markdown (with leading YAML frontmatter stripped) into [`Rich`] lines and link metadata.
pub fn render(md: &str) -> Rich {
    let options = Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    let mut renderer = Renderer::new();
    for event in Parser::new_ext(strip_frontmatter(md), options) {
        renderer.event(event);
    }
    renderer.finish()
}

/// Render Markdown (with leading YAML frontmatter stripped) directly into `ratatui::text::Text`.
pub fn render_text(md: &str) -> Text<'static> {
    render(md).into_text()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain(rich: &Rich) -> Vec<String> {
        rich.lines
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect()
    }

    #[test]
    fn frontmatter_is_stripped_while_later_rules_stay() {
        let md =
            "---\nagent: reviewer\nrepo: acme/widget\n---\n# Review\n\nSummary\n\n---\n\nFooter\n";
        let body = strip_frontmatter(md);
        assert!(body.starts_with("# Review"), "{body:?}");
        assert!(body.contains("\n---\n"));

        let crlf = "---\r\nkind: draft\r\n...\r\n## Heading\r\n";
        assert_eq!(strip_frontmatter(crlf), "## Heading\r\n");

        assert_eq!(strip_frontmatter("# A\n---\nB"), "# A\n---\nB");
        assert_eq!(strip_frontmatter("---\nunclosed"), "---\nunclosed");

        let lines = plain(&render(md));
        assert_eq!(lines[0], "Review");
        assert!(!lines.iter().any(|l| l.contains("agent:")));
        assert!(lines.iter().any(|l| l.starts_with('─')));
        assert!(lines.iter().any(|l| l == "Footer"));
    }

    #[test]
    fn links_retain_destination_and_style() {
        let md = "Inspect [acme/app#42](https://github.com/acme/app/pull/42) now.";
        let rich = render(md);
        assert_eq!(plain(&rich), ["Inspect acme/app#42 now."]);
        assert_eq!(rich.links.len(), 1);
        let link = &rich.links[0];
        assert_eq!(link.link.url, "https://github.com/acme/app/pull/42");
        assert_eq!(link.link.label, "acme/app#42");
        let span = &rich.lines[link.line].spans[link.span];
        assert_eq!(span.style.fg, Some(Color::Cyan));
        assert!(span.style.add_modifier.contains(Modifier::UNDERLINED));
    }

    #[test]
    fn bare_links_use_short_url() {
        let rich = render("[](https://github.com/acme/app/pull/42/)");
        assert_eq!(plain(&rich), ["github.com/acme/app/pull/42"]);
        let long =
            short_url("https://github.com/acme/very-long-repository-name/pull/42/files/abcd");
        assert_eq!(long.chars().count(), 48);
        assert!(long.ends_with('…'));
    }

    #[test]
    fn blocks_lists_diffs_and_wrap_render_cleanly() {
        let md = "# One\n## Two\n\n**bold** *it* `code`\n\n> quoted\n\n- [x] done\n- [ ] todo\n  1. first\n\n```diff\n- old\n+ new\n```\n";
        let rich = render(md);
        let lines = plain(&rich);
        assert_eq!(lines[0], "One");
        assert_eq!(lines[2], "Two");
        assert!(lines.contains(&"bold it code".to_string()));
        assert!(lines.contains(&"│ quoted".to_string()));
        assert!(lines.contains(&"• [x] done".to_string()));
        assert!(lines.contains(&"• [ ] todo".to_string()));
        assert!(lines.contains(&"  1. first".to_string()));
        assert!(lines.contains(&"  - old".to_string()));
        assert!(lines.contains(&"  + new".to_string()));

        let text = render_text(md);
        assert_eq!(text.lines.len(), rich.lines.len());

        let (wrapped, _) = wrap(&render("alpha beta gamma delta"), 10);
        assert!(wrapped.len() >= 2);
    }
}
