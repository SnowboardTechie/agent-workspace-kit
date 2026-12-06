//! Ratatui rendering for `workspace-tui` (Items, Gates, Feed, Status + modals).

use crate::app::{App, FlashKind, Modal, StreamStatus, Tab};
use crate::types::{GateMode, WorkspaceItem};
use kit_ui::markdown;
use kit_ui::theme::{
    self, app_shell, centered_modal, connection_badge, feed_level_badge, gate_mode_badge,
    item_state_badge, master_detail, sanitize_display_text, truncate_width, Theme,
};
use kit_ui::time;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{
    Block, Borders, Clear, List, ListItem, ListState, Paragraph, Row, Table, Wrap,
};
use ratatui::Frame;

pub fn draw(frame: &mut Frame, app: &App, now_ms: i64) {
    let theme = Theme::default();
    let shell = app_shell(frame.area());

    draw_header(frame, app, shell.header, now_ms, theme);

    match app.tab {
        Tab::Items => draw_items(frame, app, shell.body, theme),
        Tab::Gates => draw_gates(frame, app, shell.body, theme),
        Tab::Feed => draw_feed(frame, app, shell.body, theme),
        Tab::Status => draw_status(frame, app, shell.body, now_ms, theme),
    }

    draw_footer(frame, app, shell.footer, theme);

    if let Some(modal) = &app.modal {
        draw_modal(frame, modal, frame.area(), theme);
    }
}

fn draw_header(frame: &mut Frame, app: &App, area: Rect, now_ms: i64, theme: Theme) {
    let workspace_name = sanitize_display_text(
        app.status
            .as_ref()
            .map(|s| s.workspace.as_str())
            .unwrap_or("workspace"),
    );
    let adapter = sanitize_display_text(
        app.status
            .as_ref()
            .map(|s| s.runtime_adapter.as_str())
            .unwrap_or("connecting"),
    );

    let mut spans: Vec<Span<'static>> = vec![
        Span::styled(format!(" {workspace_name} "), theme.title()),
        Span::styled(format!("({adapter}) "), theme.muted()),
    ];

    for (idx, tab) in Tab::ALL.iter().enumerate() {
        let style = if *tab == app.tab {
            theme.tab_active()
        } else {
            theme.tab_inactive()
        };
        let suffix = match tab {
            Tab::Items => {
                let pending = app
                    .status
                    .as_ref()
                    .map(|s| s.counts.needs_review)
                    .unwrap_or(0);
                if pending > 0 {
                    format!(" ({pending})")
                } else {
                    String::new()
                }
            }
            Tab::Gates => format!(" ({})", app.gates.len()),
            Tab::Feed => format!(" ({})", app.feed.len()),
            Tab::Status => String::new(),
        };
        spans.push(Span::styled(
            format!(" {}: {}{} ", idx + 1, tab.title(), suffix),
            style,
        ));
        spans.push(Span::raw(" "));
    }

    if app.status.as_ref().is_some_and(|s| s.paused) {
        spans.push(theme::badge("PAUSED", Color::White, Some(Color::Red)));
        spans.push(Span::raw(" "));
    }

    spans.push(connection_badge(
        app.is_stream_connected(),
        app.is_stream_stale(now_ms),
    ));

    let header = Paragraph::new(Line::from(spans)).block(
        Block::default()
            .borders(Borders::ALL)
            .border_style(theme.border(false)),
    );
    frame.render_widget(header, area);
}

fn draw_items(frame: &mut Frame, app: &App, area: Rect, theme: Theme) {
    let (list_area, detail_area) = master_detail(area, 38);

    // Left pane: filterable list of workspace items.
    let visible = app.filtered_items();
    let safe_search = sanitize_display_text(&app.item_search);
    let list_title = if app.searching {
        format!(
            " Items [filter: {}] search: {}_ ",
            app.item_filter.label(),
            safe_search
        )
    } else if !app.item_search.is_empty() {
        format!(
            " Items ({}) [filter: {}, /{}] ",
            visible.len(),
            app.item_filter.label(),
            safe_search
        )
    } else {
        format!(
            " Items ({}) [filter: {}] ",
            visible.len(),
            app.item_filter.label()
        )
    };

    let row_width = list_area.width.saturating_sub(4) as usize;
    let rows: Vec<ListItem<'static>> = if visible.is_empty() {
        vec![ListItem::new(Line::from(Span::styled(
            "No items match the current filter.",
            theme.muted(),
        )))]
    } else {
        visible
            .iter()
            .map(|item| {
                let mode_tag = match &item.proposed_action {
                    Some(act) if act.executed => {
                        Span::styled(" [LIVE]", Style::default().fg(theme.success))
                    }
                    Some(_) => Span::styled(" [SHADOW]", Style::default().fg(theme.warning)),
                    None => Span::raw(""),
                };
                let title_budget = row_width.saturating_sub(14);
                let safe_title = sanitize_display_text(&item.title);
                let line1 = Line::from(vec![
                    item_state_badge(item.state.as_str()),
                    Span::raw(" "),
                    Span::styled(
                        truncate_width(&safe_title, title_budget),
                        Style::default().add_modifier(Modifier::BOLD),
                    ),
                    mode_tag,
                ]);
                let safe_kind = sanitize_display_text(&item.kind);
                let safe_agent =
                    sanitize_display_text(item.agent_name.as_deref().unwrap_or("unassigned"));
                let safe_updated = sanitize_display_text(&time::short_iso(&item.updated_at));
                let sub = format!("  {safe_kind} · {safe_agent} · {safe_updated}");
                let line2 =
                    Line::from(Span::styled(truncate_width(&sub, row_width), theme.muted()));
                ListItem::new(vec![line1, line2])
            })
            .collect()
    };

    let mut list_state = ListState::default();
    if !visible.is_empty() {
        list_state.select(app.selected_item_index());
    }

    let list = List::new(rows)
        .block(
            Block::default()
                .title(list_title)
                .borders(Borders::ALL)
                .border_style(theme.border(true)),
        )
        .highlight_style(theme.selected());
    frame.render_stateful_widget(list, list_area, &mut list_state);

    // Right pane: item metadata, proposed action, and rendered Markdown draft.
    if let Some(item) = app.selected_item() {
        draw_item_detail(frame, item, app.draft_scroll, detail_area, theme);
    } else {
        let empty =
            Paragraph::new("Select an item to inspect its Markdown draft and proposed action.")
                .style(theme.muted())
                .block(
                    Block::default()
                        .title(" Detail ")
                        .borders(Borders::ALL)
                        .border_style(theme.border(false)),
                );
        frame.render_widget(empty, detail_area);
    }
}

fn draw_item_detail(
    frame: &mut Frame,
    item: &WorkspaceItem,
    scroll: u16,
    area: Rect,
    theme: Theme,
) {
    let mut lines: Vec<Line<'static>> = Vec::new();
    lines.push(Line::from(vec![
        item_state_badge(item.state.as_str()),
        Span::raw(" "),
        Span::styled(
            sanitize_display_text(&item.title),
            Style::default().add_modifier(Modifier::BOLD),
        ),
    ]));
    if let Some(subtitle) = &item.subtitle {
        let safe_subtitle = sanitize_display_text(subtitle);
        if !safe_subtitle.trim().is_empty() {
            lines.push(Line::from(Span::styled(safe_subtitle, theme.muted())));
        }
    }
    lines.push(Line::from(vec![
        Span::styled("ID: ", theme.muted()),
        Span::raw(sanitize_display_text(&item.id)),
        Span::styled("  Kind: ", theme.muted()),
        Span::raw(sanitize_display_text(&item.kind)),
    ]));

    if let Some(agent) = &item.agent_name {
        let model = item
            .model
            .as_ref()
            .map(|m| {
                format!(
                    "{}/{}",
                    sanitize_display_text(&m.provider),
                    sanitize_display_text(&m.model_id)
                )
            })
            .unwrap_or_else(|| "n/a".into());
        let usage = item
            .usage
            .as_ref()
            .map(|u| {
                let cost = u
                    .estimated_cost_usd
                    .map(|c| format!(" · ${c:.4}"))
                    .unwrap_or_default();
                format!(" ({} in / {} out{})", u.input_tokens, u.output_tokens, cost)
            })
            .unwrap_or_default();
        lines.push(Line::from(vec![
            Span::styled("Agent: ", theme.muted()),
            Span::raw(sanitize_display_text(agent)),
            Span::styled("  Model: ", theme.muted()),
            Span::raw(format!("{model}{usage}")),
        ]));
    }

    if let Some(url) = &item.source_url {
        lines.push(Line::from(vec![
            Span::styled("Source [o]: ", theme.muted()),
            Span::styled(
                sanitize_display_text(url),
                markdown::link_style(Style::default()),
            ),
        ]));
    }

    if let Some(vault_path) = &item.vault_path {
        lines.push(Line::from(vec![
            Span::styled("Vault draft: ", theme.muted()),
            Span::raw(sanitize_display_text(vault_path)),
        ]));
    }

    if let Some(verdict) = &item.verdict {
        let note = verdict
            .note
            .as_deref()
            .map(|n| format!(" — {}", sanitize_display_text(n)))
            .unwrap_or_default();
        lines.push(Line::from(vec![
            Span::styled("Verdict: ", theme.muted()),
            Span::styled(
                format!(
                    "{} by {} at {}{}",
                    verdict.value.as_str(),
                    sanitize_display_text(&verdict.by),
                    sanitize_display_text(&time::short_iso(&verdict.at)),
                    note
                ),
                Style::default().fg(theme.accent),
            ),
        ]));
    }

    if let Some(err) = &item.error {
        lines.push(Line::from(vec![
            theme::badge("ERROR", Color::White, Some(Color::Red)),
            Span::raw(" "),
            Span::styled(
                sanitize_display_text(err),
                Style::default().fg(theme.danger),
            ),
        ]));
    }

    if let Some(action) = &item.proposed_action {
        lines.push(Line::default());
        let status_span = if action.executed {
            theme::badge("EXECUTED LIVE", Color::Black, Some(Color::Green))
        } else {
            theme::badge("SHADOW (NOT EXECUTED)", Color::Black, Some(Color::Yellow))
        };
        lines.push(Line::from(vec![
            Span::styled(
                "Proposed action: ",
                Style::default().add_modifier(Modifier::BOLD),
            ),
            Span::raw(format!(
                "{}/{} ",
                sanitize_display_text(&action.scope),
                sanitize_display_text(&action.action)
            )),
            status_span,
        ]));
        lines.push(Line::from(vec![
            Span::styled("  Summary: ", theme.muted()),
            Span::raw(sanitize_display_text(&action.summary)),
        ]));
        if let Some(reason) = &action.shadow_reason {
            lines.push(Line::from(vec![
                Span::styled("  Shadow reason: ", theme.muted()),
                Span::styled(
                    sanitize_display_text(reason),
                    Style::default().fg(theme.warning),
                ),
            ]));
        }
    }

    lines.push(Line::from(Span::styled(
        "─".repeat(48),
        Style::default().fg(theme.border),
    )));

    let content_width = area.width.saturating_sub(2).max(1);
    if let Some(draft) = &item.draft_markdown {
        let rich = markdown::render(draft);
        let (wrapped, _) = markdown::wrap(&rich, content_width);
        lines.extend(wrapped);
    } else {
        lines.push(Line::from(Span::styled(
            "No Markdown draft recorded yet.",
            theme.muted(),
        )));
    }

    let detail = Paragraph::new(lines).scroll((scroll, 0)).block(
        Block::default()
            .title(format!(" Draft Preview (scroll {scroll}) "))
            .borders(Borders::ALL)
            .border_style(theme.border(false)),
    );
    frame.render_widget(detail, area);
}

fn draw_gates(frame: &mut Frame, app: &App, area: Rect, theme: Theme) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(8), Constraint::Length(8)])
        .split(area);

    let header = Row::new(["Scope", "Action", "Mode", "Approvals", "Holder", "Updated"])
        .style(theme.title())
        .bottom_margin(1);

    let rows: Vec<Row<'static>> = app
        .gates
        .iter()
        .enumerate()
        .map(|(idx, gate)| {
            let row = Row::new(vec![
                Line::from(sanitize_display_text(&gate.scope)),
                Line::from(sanitize_display_text(&gate.action)),
                Line::from(gate_mode_badge(gate.mode.as_str())),
                Line::from(gate.consecutive_approvals.to_string()),
                Line::from(sanitize_display_text(&gate.holder.display())),
                Line::from(format!(
                    "{} ({})",
                    sanitize_display_text(&time::short_iso(&gate.updated_at)),
                    sanitize_display_text(&gate.updated_by)
                )),
            ]);
            if idx == app.selected_gate_idx {
                row.style(theme.selected())
            } else {
                row
            }
        })
        .collect();

    let table = Table::new(
        rows,
        [
            Constraint::Percentage(24),
            Constraint::Percentage(18),
            Constraint::Length(10),
            Constraint::Length(11),
            Constraint::Percentage(17),
            Constraint::Percentage(20),
        ],
    )
    .header(header)
    .block(
        Block::default()
            .title(format!(" Write-Permission Gates ({}) ", app.gates.len()))
            .borders(Borders::ALL)
            .border_style(theme.border(true)),
    );
    frame.render_widget(table, chunks[0]);

    let detail_lines = if let Some(gate) = app.selected_gate() {
        let mode_note = match gate.mode {
            GateMode::Shadow => {
                "Proposals are recorded as drafts only; no external writes execute."
            }
            GateMode::Live => {
                "External writes execute automatically. Any rejected item demotes back to shadow."
            }
            GateMode::Paused => {
                "External writes are suspended until switched back to shadow or live."
            }
        };
        vec![
            Line::from(vec![
                Span::styled("Selected gate: ", theme.muted()),
                Span::styled(
                    format!(
                        "{}/{}",
                        sanitize_display_text(&gate.scope),
                        sanitize_display_text(&gate.action)
                    ),
                    Style::default().add_modifier(Modifier::BOLD),
                ),
                Span::raw("  "),
                gate_mode_badge(gate.mode.as_str()),
                Span::styled(
                    format!("  consecutive approvals: {}", gate.consecutive_approvals),
                    theme.muted(),
                ),
            ]),
            Line::from(vec![
                Span::styled("Holder: ", theme.muted()),
                Span::raw(sanitize_display_text(&gate.holder.display())),
                Span::styled("  Updated by: ", theme.muted()),
                Span::raw(sanitize_display_text(&gate.updated_by)),
            ]),
            Line::from(vec![
                Span::styled("Reason: ", theme.muted()),
                Span::raw(
                    gate.reason
                        .as_deref()
                        .map(sanitize_display_text)
                        .unwrap_or_else(|| "none".into()),
                ),
            ]),
            Line::from(Span::styled(mode_note, theme.muted())),
        ]
    } else {
        vec![Line::from(Span::styled(
            "No gates recorded yet. External write actions default to shadow mode until first seen.",
            theme.muted(),
        ))]
    };

    let info = Paragraph::new(detail_lines)
        .wrap(Wrap { trim: false })
        .block(
            Block::default()
                .title(" Gate Controls [s: shadow  p: pause  L: promote to live] ")
                .borders(Borders::ALL)
                .border_style(theme.border(false)),
        );
    frame.render_widget(info, chunks[1]);
}

fn draw_feed(frame: &mut Frame, app: &App, area: Rect, theme: Theme) {
    let visible = app.filtered_feed();
    let safe_search = sanitize_display_text(&app.feed_search);
    let title = if app.searching {
        format!(
            " Activity Feed [filter: {}] search: {}_ ",
            app.feed_filter.label(),
            safe_search
        )
    } else if !app.feed_search.is_empty() {
        format!(
            " Activity Feed ({}) [filter: {}, /{}] ",
            visible.len(),
            app.feed_filter.label(),
            safe_search
        )
    } else {
        format!(
            " Activity Feed ({}) [filter: {}] ",
            visible.len(),
            app.feed_filter.label()
        )
    };

    let row_width = area.width.saturating_sub(4) as usize;
    let items: Vec<ListItem<'static>> = if visible.is_empty() {
        vec![ListItem::new(Line::from(Span::styled(
            "No feed events match the current filter.",
            theme.muted(),
        )))]
    } else {
        visible
            .iter()
            .map(|ev| {
                let safe_at = sanitize_display_text(&time::short_iso(&ev.at));
                let safe_kind = sanitize_display_text(&ev.kind);
                let safe_summary = sanitize_display_text(&ev.summary);
                let mut line1 = vec![
                    Span::styled(format!("#{:<4} ", ev.seq), theme.muted()),
                    Span::styled(format!("{safe_at} "), theme.muted()),
                    feed_level_badge(ev.level.as_str()),
                    Span::raw(" "),
                    Span::styled(format!("[{safe_kind}] "), Style::default().fg(theme.accent)),
                    Span::raw(truncate_width(&safe_summary, row_width.saturating_sub(36))),
                ];
                if let Some(item_id) = &ev.item_id {
                    line1.push(Span::styled(
                        format!("  ({})", sanitize_display_text(item_id)),
                        theme.muted(),
                    ));
                }
                let mut lines = vec![Line::from(line1)];
                if let Some(detail) = &ev.detail {
                    let safe_detail = sanitize_display_text(detail);
                    lines.push(Line::from(Span::styled(
                        format!(
                            "       {}",
                            truncate_width(&safe_detail, row_width.saturating_sub(8))
                        ),
                        theme.muted(),
                    )));
                }
                ListItem::new(lines)
            })
            .collect()
    };

    let mut state = ListState::default();
    if !visible.is_empty() {
        state.select(Some(app.selected_feed_idx.min(visible.len() - 1)));
    }

    let list = List::new(items)
        .block(
            Block::default()
                .title(title)
                .borders(Borders::ALL)
                .border_style(theme.border(true)),
        )
        .highlight_style(theme.selected());
    frame.render_stateful_widget(list, area, &mut state);
}

fn draw_status(frame: &mut Frame, app: &App, area: Rect, now_ms: i64, theme: Theme) {
    let sections = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(11), Constraint::Min(6)])
        .split(area);

    let overview_lines = if let Some(status) = &app.status {
        let health_badge = if status.healthy {
            theme::badge("HEALTHY", Color::Black, Some(Color::Green))
        } else {
            theme::badge("UNHEALTHY", Color::White, Some(Color::Red))
        };
        let pause_badge = if status.paused {
            theme::badge("PAUSED", Color::White, Some(Color::Red))
        } else {
            theme::badge("ACTIVE", Color::Black, Some(Color::Green))
        };
        let providers = if status.allowed_providers.is_empty() {
            "(none — model calls refused)".into()
        } else {
            status
                .allowed_providers
                .iter()
                .map(|p| sanitize_display_text(p))
                .collect::<Vec<_>>()
                .join(", ")
        };
        let stream_desc = match &app.stream {
            StreamStatus::Live { last_event_ms } => {
                format!("live ({})", time::format_ago(*last_event_ms, now_ms))
            }
            StreamStatus::Connecting => "connecting…".into(),
            StreamStatus::Disconnected { error, attempts } => {
                format!(
                    "reconnecting (attempt {attempts}: {})",
                    sanitize_display_text(error)
                )
            }
        };
        vec![
            Line::from(vec![
                Span::styled("Workspace: ", theme.muted()),
                Span::styled(
                    sanitize_display_text(&status.workspace),
                    Style::default().add_modifier(Modifier::BOLD),
                ),
                Span::raw("  "),
                health_badge,
                Span::raw("  "),
                pause_badge,
            ]),
            Line::from(vec![
                Span::styled("Runtime adapter: ", theme.muted()),
                Span::raw(sanitize_display_text(&status.runtime_adapter)),
                Span::styled("  API: ", theme.muted()),
                Span::raw(sanitize_display_text(&app.api_url)),
            ]),
            Line::from(vec![
                Span::styled("Allowed providers: ", theme.muted()),
                Span::styled(providers, Style::default().fg(theme.accent)),
            ]),
            Line::from(vec![
                Span::styled("Items: ", theme.muted()),
                Span::raw(format!(
                    "total={}  needs_review={}  running={}  queued={}  failed={}",
                    status.counts.total,
                    status.counts.needs_review,
                    status.counts.running,
                    status.counts.queued,
                    status.counts.failed
                )),
            ]),
            Line::from(vec![
                Span::styled("Pause reason: ", theme.muted()),
                Span::raw(
                    status
                        .pause_reason
                        .as_deref()
                        .map(sanitize_display_text)
                        .unwrap_or_else(|| "none".into()),
                ),
            ]),
            Line::from(vec![
                Span::styled("SSE stream: ", theme.muted()),
                Span::raw(stream_desc),
                Span::styled("  Latest seq: ", theme.muted()),
                Span::raw(status.latest_seq.to_string()),
            ]),
            Line::from(vec![
                Span::styled("Last poll: ", theme.muted()),
                Span::raw(
                    status
                        .last_poll_at
                        .as_deref()
                        .map(|ts| sanitize_display_text(&time::short_iso(ts)))
                        .unwrap_or_else(|| "never".into()),
                ),
                Span::styled("  Updated: ", theme.muted()),
                Span::raw(sanitize_display_text(&time::short_iso(&status.updated_at))),
            ]),
            Line::from(vec![
                Span::styled("Total usage: ", theme.muted()),
                Span::styled(
                    format!(
                        "{} in / {} out  (${:.4} est.)",
                        status.usage.input_tokens,
                        status.usage.output_tokens,
                        status.usage.estimated_cost_usd
                    ),
                    Style::default().add_modifier(Modifier::BOLD),
                ),
            ]),
        ]
    } else {
        vec![Line::from(Span::styled(
            format!(
                "Loading workspace status from {}…",
                sanitize_display_text(&app.api_url)
            ),
            theme.muted(),
        ))]
    };

    let overview = Paragraph::new(overview_lines)
        .wrap(Wrap { trim: false })
        .block(
            Block::default()
                .title(" Workspace Health & Policy [p: toggle pause] ")
                .borders(Borders::ALL)
                .border_style(theme.border(true)),
        );
    frame.render_widget(overview, sections[0]);

    let (agent_area, provider_area) = master_detail(sections[1], 50);

    let agent_rows: Vec<Row<'static>> = app
        .status
        .as_ref()
        .map(|s| {
            s.usage
                .by_agent
                .iter()
                .map(|(name, u)| {
                    Row::new(vec![
                        sanitize_display_text(name),
                        u.input_tokens.to_string(),
                        u.output_tokens.to_string(),
                        format!("${:.4}", u.estimated_cost_usd.unwrap_or(0.0)),
                    ])
                })
                .collect()
        })
        .unwrap_or_default();

    let agent_table = Table::new(
        agent_rows,
        [
            Constraint::Percentage(40),
            Constraint::Percentage(20),
            Constraint::Percentage(20),
            Constraint::Percentage(20),
        ],
    )
    .header(Row::new(["Agent", "Input", "Output", "Est. USD"]).style(theme.title()))
    .block(
        Block::default()
            .title(" Usage by Agent ")
            .borders(Borders::ALL)
            .border_style(theme.border(false)),
    );
    frame.render_widget(agent_table, agent_area);

    let provider_rows: Vec<Row<'static>> = app
        .status
        .as_ref()
        .map(|s| {
            s.usage
                .by_provider
                .iter()
                .map(|(name, u)| {
                    Row::new(vec![
                        sanitize_display_text(name),
                        u.input_tokens.to_string(),
                        u.output_tokens.to_string(),
                        format!("${:.4}", u.estimated_cost_usd.unwrap_or(0.0)),
                    ])
                })
                .collect()
        })
        .unwrap_or_default();

    let provider_table = Table::new(
        provider_rows,
        [
            Constraint::Percentage(40),
            Constraint::Percentage(20),
            Constraint::Percentage(20),
            Constraint::Percentage(20),
        ],
    )
    .header(Row::new(["Provider", "Input", "Output", "Est. USD"]).style(theme.title()))
    .block(
        Block::default()
            .title(" Usage by Provider ")
            .borders(Borders::ALL)
            .border_style(theme.border(false)),
    );
    frame.render_widget(provider_table, provider_area);
}

fn draw_footer(frame: &mut Frame, app: &App, area: Rect, theme: Theme) {
    let hints = if app.searching {
        "Search mode: type to filter · Enter apply · Esc clear"
    } else {
        match app.tab {
            Tab::Items => {
                "j/k select · J/K scroll · a approve · x reject · 0 clear · o open · / search · f filter · 1-4 tabs · r refresh · ? help · q quit"
            }
            Tab::Gates => {
                "j/k select · s shadow · p pause · L promote live · 1-4 tabs · r refresh · ? help · q quit"
            }
            Tab::Feed => {
                "j/k select · Enter open item · / search · f level · 1-4 tabs · r refresh · ? help · q quit"
            }
            Tab::Status => "p toggle pause · 1-4 tabs · r refresh · ? help · q quit",
        }
    };

    let status_line = if let Some(flash) = &app.flash {
        let color = match flash.kind {
            FlashKind::Info => theme.accent,
            FlashKind::Success => theme.success,
            FlashKind::Error => theme.danger,
        };
        Line::from(Span::styled(
            sanitize_display_text(&flash.message),
            Style::default().fg(color),
        ))
    } else {
        Line::from(Span::styled(
            format!("Connected API: {}", sanitize_display_text(&app.api_url)),
            theme.muted(),
        ))
    };

    let footer = Paragraph::new(vec![
        Line::from(Span::styled(hints, theme.muted())),
        status_line,
    ]);
    frame.render_widget(footer, area);
}

fn draw_modal(frame: &mut Frame, modal: &Modal, area: Rect, theme: Theme) {
    match modal {
        Modal::ConfirmPromoteLive {
            scope,
            action,
            consecutive_approvals,
        } => {
            let rect = centered_modal(area, 64, 9);
            frame.render_widget(Clear, rect);
            let lines = vec![
                Line::from(Span::styled(
                    format!(
                        "Promote {}/{} to LIVE?",
                        sanitize_display_text(scope),
                        sanitize_display_text(action)
                    ),
                    Style::default()
                        .fg(theme.warning)
                        .add_modifier(Modifier::BOLD),
                )),
                Line::default(),
                Line::from(format!(
                    "Consecutive approvals on this gate: {consecutive_approvals}"
                )),
                Line::from(
                    "External writes will execute automatically. Any rejected item demotes back to shadow.",
                ),
                Line::default(),
                Line::from(vec![
                    Span::styled(
                        "[y / Enter] Confirm LIVE",
                        Style::default()
                            .fg(theme.success)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::raw("    "),
                    Span::styled("[n / Esc] Cancel", theme.muted()),
                ]),
            ];
            let dialog = Paragraph::new(lines).wrap(Wrap { trim: false }).block(
                Block::default()
                    .title(" Confirm Live Gate Promotion ")
                    .borders(Borders::ALL)
                    .border_style(Style::default().fg(theme.warning)),
            );
            frame.render_widget(dialog, rect);
        }
        Modal::Help => {
            let rect = centered_modal(area, 68, 15);
            frame.render_widget(Clear, rect);
            let lines = vec![
                Line::from(Span::styled("Navigation", theme.title())),
                Line::from("  1..4 / Tab / Shift+Tab  Switch tabs (Items, Gates, Feed, Status)"),
                Line::from("  j / k / Up / Down       Move selection"),
                Line::from("  r                       Refresh all workspace endpoints"),
                Line::from("  q / Ctrl+C              Quit"),
                Line::default(),
                Line::from(Span::styled("Items Tab", theme.title())),
                Line::from("  a / x / 0               Approve / Reject / Clear verdict"),
                Line::from("  o                       Open sourceUrl (Rex split -> $BROWSER -> open -> OSC 8)"),
                Line::from("  / / f / J / K           Search / cycle state filter / scroll draft"),
                Line::default(),
                Line::from(Span::styled("Gates & Status", theme.title())),
                Line::from("  s / p / L               Shadow / Pause / Promote gate to LIVE (confirms)"),
                Line::from("  p (on Status tab)       Pause or resume workspace admission"),
            ];
            let help = Paragraph::new(lines).wrap(Wrap { trim: false }).block(
                Block::default()
                    .title(" Keybindings [Esc or ? to close] ")
                    .borders(Borders::ALL)
                    .border_style(theme.border(true)),
            );
            frame.render_widget(help, rect);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{Loaded, StreamEvent};
    use crate::types::{
        FeedEvent, FeedLevel, GateHolder, GateRecord, ProposedExternalAction, StatusCounts,
        TokenUsage, UsageTotals, WorkspaceItemState, WorkspaceStatus,
    };
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;
    use std::collections::BTreeMap;

    fn render_to_string(app: &App, width: u16, height: u16) -> String {
        let backend = TestBackend::new(width, height);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal.draw(|f| draw(f, app, 105_000)).unwrap();
        let buf = terminal.backend().buffer();
        let mut out = String::new();
        for y in 0..height {
            for x in 0..width {
                out.push_str(buf[(x, y)].symbol());
            }
            out.push('\n');
        }
        out
    }

    fn populated_app(tab: Tab) -> App {
        let mut app = App::new(tab, "http://127.0.0.1:8787");
        app.on_stream(StreamEvent::Connected, 100_000);

        let mut by_agent = BTreeMap::new();
        by_agent.insert(
            "reviewer".into(),
            TokenUsage {
                input_tokens: 1500,
                output_tokens: 600,
                estimated_cost_usd: Some(0.021),
            },
        );
        let mut by_provider = BTreeMap::new();
        by_provider.insert(
            "anthropic".into(),
            TokenUsage {
                input_tokens: 1500,
                output_tokens: 600,
                estimated_cost_usd: Some(0.021),
            },
        );
        let gate = GateRecord {
            scope: "acme/app".into(),
            action: "post_review".into(),
            mode: GateMode::Shadow,
            holder: GateHolder::Human {
                id: "operator".into(),
            },
            consecutive_approvals: 4,
            updated_at: "2026-12-05T16:00:00Z".into(),
            updated_by: "operator".into(),
            reason: Some("default shadow mode".into()),
        };
        app.on_loaded(Ok(Loaded::Status(Box::new(WorkspaceStatus {
            workspace: "acme-kit".into(),
            runtime_adapter: "cloudflare-do".into(),
            healthy: true,
            paused: false,
            pause_reason: None,
            allowed_providers: vec!["anthropic".into(), "openai".into()],
            counts: StatusCounts {
                total: 1,
                needs_review: 1,
                running: 0,
                queued: 0,
                failed: 0,
            },
            gates: vec![gate.clone()],
            usage: UsageTotals {
                input_tokens: 1500,
                output_tokens: 600,
                estimated_cost_usd: 0.021,
                by_agent,
                by_provider,
            },
            latest_seq: 9,
            last_poll_at: Some("2026-12-05T16:04:00Z".into()),
            updated_at: "2026-12-05T16:05:00Z".into(),
        }))));
        app.on_loaded(Ok(Loaded::Items(vec![WorkspaceItem {
            id: "acme/app#42@deadbeef".into(),
            kind: "pr-review".into(),
            title: "PR #42: Add streaming router".into(),
            subtitle: Some("acme/app".into()),
            state: WorkspaceItemState::NeedsReview,
            source_url: Some("https://github.com/acme/app/pull/42".into()),
            vault_path: Some("drafts/pr-42.md".into()),
            draft_markdown: Some(
                "---\nagent: reviewer\n---\n# Review Summary\n\nAll checks look clean.\n".into(),
            ),
            proposed_action: Some(ProposedExternalAction {
                scope: "acme/app".into(),
                action: "post_review".into(),
                summary: "Post review comment on PR #42".into(),
                payload: serde_json::json!({ "pr": 42 }),
                executed: false,
                shadow_reason: Some("gate is in shadow mode".into()),
            }),
            verdict: None,
            agent_name: Some("reviewer".into()),
            model: None,
            usage: Some(TokenUsage {
                input_tokens: 1500,
                output_tokens: 600,
                estimated_cost_usd: Some(0.021),
            }),
            error: None,
            created_at: "2026-12-05T16:00:00Z".into(),
            updated_at: "2026-12-05T16:05:00Z".into(),
        }])));
        app.on_loaded(Ok(Loaded::Gates(vec![gate])));
        app.on_loaded(Ok(Loaded::Feed(vec![
            FeedEvent {
                seq: 9,
                at: "2026-12-05T16:05:00Z".into(),
                level: FeedLevel::Attention,
                kind: "draft.ready".into(),
                summary: "Draft ready for PR #42".into(),
                item_id: Some("acme/app#42@deadbeef".into()),
                detail: Some("gate is in shadow mode".into()),
            },
            FeedEvent {
                seq: 8,
                at: "2026-12-05T16:04:00Z".into(),
                level: FeedLevel::Error,
                kind: "item.failed".into(),
                summary: "Model timeout on PR #41".into(),
                item_id: None,
                detail: None,
            },
        ])));
        app
    }

    #[test]
    fn test_backend_renders_items_tab_with_markdown_and_shadow_action() {
        let app = populated_app(Tab::Items);
        let screen = render_to_string(&app, 120, 34);
        assert!(screen.contains("acme-kit"));
        assert!(screen.contains("LIVE"));
        assert!(screen.contains("PR #42: Add streaming router"));
        assert!(screen.contains("SHADOW (NOT EXECUTED)"));
        assert!(screen.contains("Review Summary"));
        assert!(screen.contains("All checks look clean."));
        assert!(
            !screen.contains("agent: reviewer"),
            "YAML frontmatter must be stripped"
        );
    }

    #[test]
    fn test_backend_renders_gates_tab_and_confirm_modal() {
        let mut app = populated_app(Tab::Gates);
        let screen = render_to_string(&app, 110, 28);
        assert!(screen.contains("Write-Permission Gates"));
        assert!(screen.contains("acme/app"));
        assert!(screen.contains("post_review"));
        assert!(screen.contains("SHADOW"));
        assert!(screen.contains("human:operator"));

        app.modal = Some(Modal::ConfirmPromoteLive {
            scope: "acme/app".into(),
            action: "post_review".into(),
            consecutive_approvals: 4,
        });
        let modal_screen = render_to_string(&app, 110, 28);
        assert!(modal_screen.contains("Confirm Live Gate Promotion"));
        assert!(modal_screen.contains("Promote acme/app/post_review to LIVE?"));
    }

    #[test]
    fn test_backend_renders_feed_and_status_tabs() {
        let feed_app = populated_app(Tab::Feed);
        let feed_screen = render_to_string(&feed_app, 110, 26);
        assert!(feed_screen.contains("Activity Feed"));
        assert!(feed_screen.contains("ATTN"));
        assert!(feed_screen.contains("ERROR"));
        assert!(feed_screen.contains("Draft ready for PR #42"));

        let status_app = populated_app(Tab::Status);
        let status_screen = render_to_string(&status_app, 110, 30);
        assert!(status_screen.contains("cloudflare-do"));
        assert!(status_screen.contains("HEALTHY"));
        assert!(status_screen.contains("anthropic, openai"));
        assert!(status_screen.contains("Usage by Agent"));
        assert!(status_screen.contains("Usage by Provider"));
        assert!(status_screen.contains("reviewer"));
        assert!(status_screen.contains("1500"));
    }

    #[test]
    fn untrusted_remote_fields_strip_bidi_and_control_characters() {
        let mut app = populated_app(Tab::Items);
        let item = &mut app.items[0];
        item.title = "PR #42 \u{202E}evil\x1b[31m".into();
        item.subtitle = Some("sub\u{2066}spoof\x07".into());
        item.source_url = Some("https://github.com/\u{202E}txt.exe".into());
        item.error = Some("err\u{200F}\u{061C}\x1b]0;pwn\x07".into());
        item.draft_markdown = Some("Draft \u{202E}spoof \x1b[2J body".into());
        if let Some(ref mut act) = item.proposed_action {
            act.summary = "Act\u{202E}summary\x1b[31m".into();
            act.shadow_reason = Some("reason\u{2067}hidden".into());
        }
        app.gates[0].reason = Some("gate\u{202E}reason\x1b[31m".into());
        app.feed[0].summary = "Feed\u{202E}summary\x07".into();
        app.feed[0].detail = Some("Detail\u{2068}spoof\x1b[31m".into());

        for tab in [Tab::Items, Tab::Gates, Tab::Feed, Tab::Status] {
            app.tab = tab;
            let screen = render_to_string(&app, 120, 34);
            for c in screen.chars() {
                if c == '\n' {
                    continue;
                }
                assert!(
                    !kit_ui::theme::is_unsafe_display_char(c),
                    "unsafe char U+{:04X} leaked into {tab:?} tab render",
                    c as u32
                );
            }
        }

        // Verify BiDi spoofing in ConfirmPromoteLive modal is also stripped.
        app.tab = Tab::Gates;
        app.modal = Some(Modal::ConfirmPromoteLive {
            scope: "acme/\u{202E}evil".into(),
            action: "post\x1b[31m_review".into(),
            consecutive_approvals: 4,
        });
        let modal_screen = render_to_string(&app, 110, 28);
        assert!(modal_screen.contains("Promote acme/evil/post[31m_review to LIVE?"));
        for c in modal_screen.chars().filter(|c| *c != '\n') {
            assert!(!kit_ui::theme::is_unsafe_display_char(c));
        }
    }
}
