//! Pure state machine for `workspace-tui` across all four operator tabs:
//! `Items`, `Gates`, `Feed`, and `Status`.

use crate::api::{
    ApiError, Loaded, Mutated, Mutation, Request, StreamEvent, DEFAULT_FEED_LIMIT,
    DEFAULT_STALE_AFTER_MS,
};
use crate::types::{
    FeedEvent, FeedLevel, GateMode, GateRecord, VerdictValue, WorkspaceItem, WorkspaceItemState,
    WorkspaceStatus,
};
use kit_ui::osc7501;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

pub const APP_NAME: &str = "workspace-tui";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tab {
    Items,
    Gates,
    Feed,
    Status,
}

impl Tab {
    pub const ALL: [Tab; 4] = [Tab::Items, Tab::Gates, Tab::Feed, Tab::Status];

    pub fn parse(input: &str) -> Option<Self> {
        match input.trim().to_ascii_lowercase().as_str() {
            "items" | "item" => Some(Tab::Items),
            "gates" | "gate" => Some(Tab::Gates),
            "feed" | "activity" => Some(Tab::Feed),
            "status" | "health" => Some(Tab::Status),
            _ => None,
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            Tab::Items => "Items",
            Tab::Gates => "Gates",
            Tab::Feed => "Feed",
            Tab::Status => "Status",
        }
    }

    pub fn next(self) -> Self {
        match self {
            Tab::Items => Tab::Gates,
            Tab::Gates => Tab::Feed,
            Tab::Feed => Tab::Status,
            Tab::Status => Tab::Items,
        }
    }

    pub fn prev(self) -> Self {
        match self {
            Tab::Items => Tab::Status,
            Tab::Gates => Tab::Items,
            Tab::Feed => Tab::Gates,
            Tab::Status => Tab::Feed,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ItemFilter {
    All,
    NeedsReview,
    Failed,
    Active,
}

impl ItemFilter {
    pub fn next(self) -> Self {
        match self {
            ItemFilter::All => ItemFilter::NeedsReview,
            ItemFilter::NeedsReview => ItemFilter::Failed,
            ItemFilter::Failed => ItemFilter::Active,
            ItemFilter::Active => ItemFilter::All,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            ItemFilter::All => "all",
            ItemFilter::NeedsReview => "needs_review",
            ItemFilter::Failed => "failed",
            ItemFilter::Active => "running/queued",
        }
    }

    pub fn matches(self, state: WorkspaceItemState) -> bool {
        match self {
            ItemFilter::All => true,
            ItemFilter::NeedsReview => state == WorkspaceItemState::NeedsReview,
            ItemFilter::Failed => state == WorkspaceItemState::Failed,
            ItemFilter::Active => {
                matches!(
                    state,
                    WorkspaceItemState::Running | WorkspaceItemState::Queued
                )
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FeedFilter {
    All,
    AttentionAndError,
    ErrorOnly,
}

impl FeedFilter {
    pub fn next(self) -> Self {
        match self {
            FeedFilter::All => FeedFilter::AttentionAndError,
            FeedFilter::AttentionAndError => FeedFilter::ErrorOnly,
            FeedFilter::ErrorOnly => FeedFilter::All,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            FeedFilter::All => "all",
            FeedFilter::AttentionAndError => "attention+error",
            FeedFilter::ErrorOnly => "error",
        }
    }

    pub fn matches(self, level: FeedLevel) -> bool {
        match self {
            FeedFilter::All => true,
            FeedFilter::AttentionAndError => {
                matches!(level, FeedLevel::Attention | FeedLevel::Error)
            }
            FeedFilter::ErrorOnly => level == FeedLevel::Error,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamStatus {
    Connecting,
    Live { last_event_ms: i64 },
    Disconnected { error: String, attempts: u32 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Modal {
    ConfirmPromoteLive {
        scope: String,
        action: String,
        consecutive_approvals: u64,
    },
    Help,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FlashKind {
    Info,
    Success,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Flash {
    pub kind: FlashKind,
    pub message: String,
}

/// Side effects requested by the state machine and executed by `main`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Effect {
    Fetch(Request),
    Mutate(Mutation),
    OpenUrl { url: String, label: String },
    Quit,
}

#[derive(Debug, Clone)]
pub struct App {
    pub tab: Tab,
    pub api_url: String,
    pub status: Option<WorkspaceStatus>,
    pub items: Vec<WorkspaceItem>,
    pub gates: Vec<GateRecord>,
    pub feed: Vec<FeedEvent>,

    pub selected_item_id: Option<String>,
    pub item_filter: ItemFilter,
    pub item_search: String,
    pub draft_scroll: u16,

    pub selected_gate_idx: usize,

    pub selected_feed_idx: usize,
    pub feed_filter: FeedFilter,
    pub feed_search: String,

    pub searching: bool,
    pub modal: Option<Modal>,
    pub stream: StreamStatus,
    pub stale_after_ms: i64,
    pub flash: Option<Flash>,
    pub last_error: Option<String>,
    pub should_quit: bool,
}

impl App {
    pub fn new(tab: Tab, api_url: impl Into<String>) -> Self {
        Self {
            tab,
            api_url: api_url.into(),
            status: None,
            items: Vec::new(),
            gates: Vec::new(),
            feed: Vec::new(),
            selected_item_id: None,
            item_filter: ItemFilter::All,
            item_search: String::new(),
            draft_scroll: 0,
            selected_gate_idx: 0,
            selected_feed_idx: 0,
            feed_filter: FeedFilter::All,
            feed_search: String::new(),
            searching: false,
            modal: None,
            stream: StreamStatus::Connecting,
            stale_after_ms: DEFAULT_STALE_AFTER_MS,
            flash: None,
            last_error: None,
            should_quit: false,
        }
    }

    pub fn initial_effects(&self) -> Vec<Effect> {
        vec![
            Effect::Fetch(Request::Status),
            Effect::Fetch(Request::Items),
            Effect::Fetch(Request::Gates),
            Effect::Fetch(Request::Feed(DEFAULT_FEED_LIMIT)),
        ]
    }

    pub fn is_stream_connected(&self) -> bool {
        matches!(self.stream, StreamStatus::Live { .. })
    }

    pub fn is_stream_stale(&self, now_ms: i64) -> bool {
        match self.stream {
            StreamStatus::Live { last_event_ms } => now_ms - last_event_ms > self.stale_after_ms,
            StreamStatus::Connecting | StreamStatus::Disconnected { .. } => true,
        }
    }

    /// Compute the current OSC 7501 program status from loaded workspace state.
    ///
    /// Priority:
    /// 1. `error` when any item has failed (or the API is unreachable with no snapshot),
    /// 2. `blocked` (`permission`) while items await human review,
    /// 3. `working` while items are actively running,
    /// 4. `idle` once everything is triaged.
    pub fn program_status(&self) -> osc7501::Status {
        let failed_items: Vec<&WorkspaceItem> = self
            .items
            .iter()
            .filter(|i| i.state == WorkspaceItemState::Failed)
            .collect();
        let failed_count = failed_items.len().max(
            self.status
                .as_ref()
                .map(|s| s.counts.failed as usize)
                .unwrap_or(0),
        );
        if failed_count > 0 {
            let msg = if failed_count == 1 {
                match failed_items.first() {
                    Some(item) => format!("1 item failed: {}", item.title),
                    None => "1 item failed".into(),
                }
            } else {
                format!("{failed_count} items failed")
            };
            return osc7501::Status::error(APP_NAME, msg);
        }

        let review_count = self
            .items
            .iter()
            .filter(|i| i.state == WorkspaceItemState::NeedsReview)
            .count()
            .max(
                self.status
                    .as_ref()
                    .map(|s| s.counts.needs_review as usize)
                    .unwrap_or(0),
            );
        if review_count > 0 {
            let noun = if review_count == 1 { "item" } else { "items" };
            return osc7501::Status::blocked(
                APP_NAME,
                osc7501::Kind::Permission,
                format!("{review_count} {noun} awaiting review"),
            );
        }

        let running_count = self
            .items
            .iter()
            .filter(|i| i.state == WorkspaceItemState::Running)
            .count()
            .max(
                self.status
                    .as_ref()
                    .map(|s| s.counts.running as usize)
                    .unwrap_or(0),
            );
        if running_count > 0 {
            let noun = if running_count == 1 { "item" } else { "items" };
            return osc7501::Status::working(APP_NAME, format!("{running_count} {noun} running"));
        }

        if self.status.is_none() && self.items.is_empty() {
            if let Some(err) = self.last_error.as_deref() {
                return osc7501::Status::error(APP_NAME, err);
            }
        }

        osc7501::Status::idle(APP_NAME)
    }

    pub fn filtered_items(&self) -> Vec<&WorkspaceItem> {
        let query = self.item_search.trim().to_ascii_lowercase();
        self.items
            .iter()
            .filter(|item| self.item_filter.matches(item.state))
            .filter(|item| {
                if query.is_empty() {
                    return true;
                }
                item.title.to_ascii_lowercase().contains(&query)
                    || item.id.to_ascii_lowercase().contains(&query)
                    || item.kind.to_ascii_lowercase().contains(&query)
                    || item.state.as_str().contains(&query)
                    || item
                        .subtitle
                        .as_deref()
                        .is_some_and(|s| s.to_ascii_lowercase().contains(&query))
                    || item
                        .agent_name
                        .as_deref()
                        .is_some_and(|a| a.to_ascii_lowercase().contains(&query))
            })
            .collect()
    }

    pub fn selected_item_index(&self) -> Option<usize> {
        let visible = self.filtered_items();
        if visible.is_empty() {
            return None;
        }
        if let Some(id) = self.selected_item_id.as_deref() {
            if let Some(pos) = visible.iter().position(|i| i.id == id) {
                return Some(pos);
            }
        }
        Some(0)
    }

    pub fn selected_item(&self) -> Option<&WorkspaceItem> {
        let visible = self.filtered_items();
        let idx = self.selected_item_index()?;
        visible.get(idx).copied()
    }

    fn sync_item_selection(&mut self) {
        let visible = self.filtered_items();
        if visible.is_empty() {
            self.selected_item_id = None;
            return;
        }
        let still_visible = self
            .selected_item_id
            .as_deref()
            .is_some_and(|id| visible.iter().any(|i| i.id == id));
        if !still_visible {
            self.selected_item_id = visible.first().map(|i| i.id.clone());
            self.draft_scroll = 0;
        }
    }

    pub fn selected_gate(&self) -> Option<&GateRecord> {
        if self.gates.is_empty() {
            return None;
        }
        let idx = self.selected_gate_idx.min(self.gates.len() - 1);
        self.gates.get(idx)
    }

    pub fn filtered_feed(&self) -> Vec<&FeedEvent> {
        let query = self.feed_search.trim().to_ascii_lowercase();
        self.feed
            .iter()
            .filter(|ev| self.feed_filter.matches(ev.level))
            .filter(|ev| {
                if query.is_empty() {
                    return true;
                }
                ev.summary.to_ascii_lowercase().contains(&query)
                    || ev.kind.to_ascii_lowercase().contains(&query)
                    || ev
                        .item_id
                        .as_deref()
                        .is_some_and(|id| id.to_ascii_lowercase().contains(&query))
                    || ev
                        .detail
                        .as_deref()
                        .is_some_and(|d| d.to_ascii_lowercase().contains(&query))
            })
            .collect()
    }

    pub fn selected_feed_event(&self) -> Option<&FeedEvent> {
        let visible = self.filtered_feed();
        if visible.is_empty() {
            return None;
        }
        let idx = self.selected_feed_idx.min(visible.len() - 1);
        visible.get(idx).copied()
    }

    fn upsert_item(&mut self, item: WorkspaceItem) {
        if let Some(existing) = self.items.iter_mut().find(|i| i.id == item.id) {
            *existing = item;
        } else {
            self.items.push(item);
        }
        self.items.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        self.sync_item_selection();
    }

    fn upsert_gate(&mut self, gate: GateRecord) {
        if let Some(existing) = self
            .gates
            .iter_mut()
            .find(|g| g.scope == gate.scope && g.action == gate.action)
        {
            *existing = gate;
        } else {
            self.gates.push(gate);
            self.gates
                .sort_by(|a, b| a.scope.cmp(&b.scope).then_with(|| a.action.cmp(&b.action)));
        }
        if !self.gates.is_empty() {
            self.selected_gate_idx = self.selected_gate_idx.min(self.gates.len() - 1);
        }
    }

    fn upsert_feed_event(&mut self, ev: FeedEvent) {
        if let Some(existing) = self.feed.iter_mut().find(|e| e.seq == ev.seq) {
            *existing = ev;
        } else {
            self.feed.push(ev);
        }
        self.feed.sort_by_key(|a| std::cmp::Reverse(a.seq));
        self.feed.truncate(250);
    }

    pub fn on_loaded(&mut self, res: Result<Loaded, ApiError>) {
        match res {
            Ok(Loaded::Status(status)) => {
                if self.gates.is_empty() && !status.gates.is_empty() {
                    self.gates = status.gates.clone();
                    self.gates.sort_by(|a, b| {
                        a.scope.cmp(&b.scope).then_with(|| a.action.cmp(&b.action))
                    });
                }
                self.status = Some(*status);
                self.last_error = None;
            }
            Ok(Loaded::Items(mut items)) => {
                items.sort_by(|a, b| {
                    b.updated_at
                        .cmp(&a.updated_at)
                        .then_with(|| a.id.cmp(&b.id))
                });
                self.items = items;
                self.sync_item_selection();
                self.last_error = None;
            }
            Ok(Loaded::Item(item)) => {
                self.upsert_item(*item);
                self.last_error = None;
            }
            Ok(Loaded::Gates(mut gates)) => {
                gates.sort_by(|a, b| a.scope.cmp(&b.scope).then_with(|| a.action.cmp(&b.action)));
                self.gates = gates;
                if !self.gates.is_empty() {
                    self.selected_gate_idx = self.selected_gate_idx.min(self.gates.len() - 1);
                } else {
                    self.selected_gate_idx = 0;
                }
                self.last_error = None;
            }
            Ok(Loaded::Feed(mut events)) => {
                events.sort_by_key(|a| std::cmp::Reverse(a.seq));
                self.feed = events;
                let visible_len = self.filtered_feed().len();
                if visible_len > 0 {
                    self.selected_feed_idx = self.selected_feed_idx.min(visible_len - 1);
                } else {
                    self.selected_feed_idx = 0;
                }
                self.last_error = None;
            }
            Err(err) => {
                let msg = err.to_string();
                self.last_error = Some(msg.clone());
                self.flash = Some(Flash {
                    kind: FlashKind::Error,
                    message: msg,
                });
            }
        }
    }

    pub fn on_mutated(&mut self, res: Result<Mutated, ApiError>) -> Vec<Effect> {
        match res {
            Ok(Mutated::Verdict(item)) => {
                let title = item.title.clone();
                let state = item.state.as_str().to_string();
                self.upsert_item(*item);
                self.flash = Some(Flash {
                    kind: FlashKind::Success,
                    message: format!("Updated {title} -> {state}"),
                });
                vec![
                    Effect::Fetch(Request::Status),
                    Effect::Fetch(Request::Gates),
                ]
            }
            Ok(Mutated::Gate(gate)) => {
                let label = format!("{}/{}", gate.scope, gate.action);
                let mode = gate.mode.as_str();
                self.upsert_gate(*gate);
                self.flash = Some(Flash {
                    kind: FlashKind::Success,
                    message: format!("Gate {label} -> {mode}"),
                });
                vec![Effect::Fetch(Request::Status)]
            }
            Ok(Mutated::Paused(meta)) => {
                let msg = if meta.paused {
                    format!(
                        "Workspace paused{}",
                        meta.pause_reason
                            .as_deref()
                            .map(|r| format!(": {r}"))
                            .unwrap_or_default()
                    )
                } else {
                    "Workspace resumed".into()
                };
                if let Some(status) = self.status.as_mut() {
                    status.paused = meta.paused;
                    status.pause_reason = meta.pause_reason;
                }
                self.flash = Some(Flash {
                    kind: FlashKind::Info,
                    message: msg,
                });
                vec![Effect::Fetch(Request::Status)]
            }
            Err(err) => {
                let msg = err.to_string();
                self.last_error = Some(msg.clone());
                self.flash = Some(Flash {
                    kind: FlashKind::Error,
                    message: msg,
                });
                Vec::new()
            }
        }
    }

    pub fn on_stream(&mut self, event: StreamEvent, now_ms: i64) -> Vec<Effect> {
        match event {
            StreamEvent::Connected => {
                let was_disconnected = matches!(self.stream, StreamStatus::Disconnected { .. });
                self.stream = StreamStatus::Live {
                    last_event_ms: now_ms,
                };
                if was_disconnected {
                    self.flash = Some(Flash {
                        kind: FlashKind::Success,
                        message: "Reconnected to live event stream".into(),
                    });
                    return self.initial_effects();
                }
                Vec::new()
            }
            StreamEvent::StatusUpdated(status) => {
                self.stream = StreamStatus::Live {
                    last_event_ms: now_ms,
                };
                self.on_loaded(Ok(Loaded::Status(status)));
                Vec::new()
            }
            StreamEvent::ItemUpdated(item) => {
                self.stream = StreamStatus::Live {
                    last_event_ms: now_ms,
                };
                self.upsert_item(*item);
                vec![Effect::Fetch(Request::Status)]
            }
            StreamEvent::GateUpdated(gate) => {
                self.stream = StreamStatus::Live {
                    last_event_ms: now_ms,
                };
                self.upsert_gate(*gate);
                Vec::new()
            }
            StreamEvent::FeedAppended(ev) => {
                self.stream = StreamStatus::Live {
                    last_event_ms: now_ms,
                };
                self.upsert_feed_event(*ev);
                Vec::new()
            }
            StreamEvent::Heartbeat => {
                self.stream = StreamStatus::Live {
                    last_event_ms: now_ms,
                };
                Vec::new()
            }
            StreamEvent::Warning(warning) => {
                self.stream = StreamStatus::Live {
                    last_event_ms: now_ms,
                };
                self.flash = Some(Flash {
                    kind: FlashKind::Error,
                    message: warning,
                });
                Vec::new()
            }
            StreamEvent::Disconnected(error) => {
                let attempts = match &self.stream {
                    StreamStatus::Disconnected { attempts, .. } => attempts.saturating_add(1),
                    _ => 1,
                };
                self.stream = StreamStatus::Disconnected { error, attempts };
                Vec::new()
            }
        }
    }

    pub fn on_open_result(&mut self, result: Result<String, String>) {
        match result {
            Ok(msg) => {
                self.flash = Some(Flash {
                    kind: FlashKind::Info,
                    message: msg,
                });
            }
            Err(err) => {
                self.flash = Some(Flash {
                    kind: FlashKind::Error,
                    message: err,
                });
            }
        }
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> Vec<Effect> {
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
            self.should_quit = true;
            return vec![Effect::Quit];
        }

        // Handle active modal first.
        if let Some(modal) = self.modal.clone() {
            return self.handle_modal_key(modal, key);
        }

        // Handle active search input mode.
        if self.searching {
            return self.handle_search_key(key);
        }

        // Global navigation & actions.
        match key.code {
            KeyCode::Char('q') => {
                self.should_quit = true;
                return vec![Effect::Quit];
            }
            KeyCode::Char('?') => {
                self.modal = Some(Modal::Help);
                return Vec::new();
            }
            KeyCode::Char('1') => {
                self.tab = Tab::Items;
                return Vec::new();
            }
            KeyCode::Char('2') => {
                self.tab = Tab::Gates;
                return Vec::new();
            }
            KeyCode::Char('3') => {
                self.tab = Tab::Feed;
                return Vec::new();
            }
            KeyCode::Char('4') => {
                self.tab = Tab::Status;
                return Vec::new();
            }
            KeyCode::Tab => {
                self.tab = self.tab.next();
                return Vec::new();
            }
            KeyCode::BackTab => {
                self.tab = self.tab.prev();
                return Vec::new();
            }
            KeyCode::Char('r') => {
                self.flash = Some(Flash {
                    kind: FlashKind::Info,
                    message: "Refreshing workspace state…".into(),
                });
                return self.initial_effects();
            }
            _ => {}
        }

        match self.tab {
            Tab::Items => self.handle_items_key(key),
            Tab::Gates => self.handle_gates_key(key),
            Tab::Feed => self.handle_feed_key(key),
            Tab::Status => self.handle_status_key(key),
        }
    }

    fn handle_modal_key(&mut self, modal: Modal, key: KeyEvent) -> Vec<Effect> {
        match modal {
            Modal::Help => {
                if matches!(
                    key.code,
                    KeyCode::Esc | KeyCode::Char('?') | KeyCode::Char('q') | KeyCode::Enter
                ) {
                    self.modal = None;
                }
                Vec::new()
            }
            Modal::ConfirmPromoteLive { scope, action, .. } => match key.code {
                KeyCode::Char('y') | KeyCode::Char('Y') | KeyCode::Enter => {
                    self.modal = None;
                    vec![Effect::Mutate(Mutation::SetGateMode {
                        scope,
                        action,
                        mode: GateMode::Live,
                        reason: Some("promoted to live from workspace-tui".into()),
                    })]
                }
                KeyCode::Char('n') | KeyCode::Char('N') | KeyCode::Esc => {
                    self.modal = None;
                    self.flash = Some(Flash {
                        kind: FlashKind::Info,
                        message: "Live promotion cancelled".into(),
                    });
                    Vec::new()
                }
                _ => Vec::new(),
            },
        }
    }

    fn handle_search_key(&mut self, key: KeyEvent) -> Vec<Effect> {
        let target = match self.tab {
            Tab::Items => &mut self.item_search,
            Tab::Feed => &mut self.feed_search,
            _ => {
                self.searching = false;
                return Vec::new();
            }
        };
        match key.code {
            KeyCode::Enter => {
                self.searching = false;
            }
            KeyCode::Esc => {
                target.clear();
                self.searching = false;
            }
            KeyCode::Backspace => {
                target.pop();
            }
            KeyCode::Char(c) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                target.push(c);
            }
            _ => {}
        }
        if self.tab == Tab::Items {
            self.sync_item_selection();
        } else if self.tab == Tab::Feed {
            self.selected_feed_idx = 0;
        }
        Vec::new()
    }

    fn handle_items_key(&mut self, key: KeyEvent) -> Vec<Effect> {
        match key.code {
            KeyCode::Char('j') | KeyCode::Down => self.move_item_selection(1),
            KeyCode::Char('k') | KeyCode::Up => self.move_item_selection(-1),
            KeyCode::Char('J') | KeyCode::PageDown => {
                self.draft_scroll = self.draft_scroll.saturating_add(5);
                Vec::new()
            }
            KeyCode::Char('K') | KeyCode::PageUp => {
                self.draft_scroll = self.draft_scroll.saturating_sub(5);
                Vec::new()
            }
            KeyCode::Char('g') => {
                self.draft_scroll = 0;
                Vec::new()
            }
            KeyCode::Char('/') => {
                self.searching = true;
                Vec::new()
            }
            KeyCode::Esc if !self.item_search.is_empty() => {
                self.item_search.clear();
                self.sync_item_selection();
                Vec::new()
            }
            KeyCode::Char('f') => {
                self.item_filter = self.item_filter.next();
                self.sync_item_selection();
                self.flash = Some(Flash {
                    kind: FlashKind::Info,
                    message: format!("Filter: {}", self.item_filter.label()),
                });
                Vec::new()
            }
            KeyCode::Char('a') => self.submit_selected_verdict(VerdictValue::Approve),
            KeyCode::Char('x') => self.submit_selected_verdict(VerdictValue::Reject),
            KeyCode::Char('0') => self.submit_selected_verdict(VerdictValue::Clear),
            KeyCode::Char('o') => {
                if let Some(item) = self.selected_item() {
                    if let Some(url) = item.source_url.clone() {
                        return vec![Effect::OpenUrl {
                            url,
                            label: item.title.clone(),
                        }];
                    }
                    self.flash = Some(Flash {
                        kind: FlashKind::Info,
                        message: "Selected item has no sourceUrl".into(),
                    });
                }
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn move_item_selection(&mut self, delta: isize) -> Vec<Effect> {
        let ids: Vec<String> = self
            .filtered_items()
            .into_iter()
            .map(|i| i.id.clone())
            .collect();
        if ids.is_empty() {
            return Vec::new();
        }
        let cur = self.selected_item_index().unwrap_or(0) as isize;
        let next = (cur + delta).clamp(0, (ids.len() - 1) as isize) as usize;
        let next_id = ids[next].clone();
        let changed = self.selected_item_id.as_deref() != Some(next_id.as_str());
        self.selected_item_id = Some(next_id.clone());
        if changed {
            self.draft_scroll = 0;
            return vec![Effect::Fetch(Request::Item(next_id))];
        }
        Vec::new()
    }

    fn submit_selected_verdict(&mut self, value: VerdictValue) -> Vec<Effect> {
        let Some(item) = self.selected_item() else {
            return Vec::new();
        };
        vec![Effect::Mutate(Mutation::Verdict {
            item_id: item.id.clone(),
            value,
            note: None,
        })]
    }

    fn handle_gates_key(&mut self, key: KeyEvent) -> Vec<Effect> {
        match key.code {
            KeyCode::Char('j') | KeyCode::Down => {
                if !self.gates.is_empty() {
                    self.selected_gate_idx = (self.selected_gate_idx + 1).min(self.gates.len() - 1);
                }
                Vec::new()
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.selected_gate_idx = self.selected_gate_idx.saturating_sub(1);
                Vec::new()
            }
            KeyCode::Char('s') => self.request_gate_mode(GateMode::Shadow),
            KeyCode::Char('p') => self.request_gate_mode(GateMode::Paused),
            KeyCode::Char('L') => {
                if let Some(gate) = self.selected_gate().cloned() {
                    if gate.mode == GateMode::Live {
                        self.flash = Some(Flash {
                            kind: FlashKind::Info,
                            message: format!("{}/{} is already live", gate.scope, gate.action),
                        });
                    } else {
                        self.modal = Some(Modal::ConfirmPromoteLive {
                            scope: gate.scope,
                            action: gate.action,
                            consecutive_approvals: gate.consecutive_approvals,
                        });
                    }
                }
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn request_gate_mode(&mut self, mode: GateMode) -> Vec<Effect> {
        let Some(gate) = self.selected_gate().cloned() else {
            return Vec::new();
        };
        vec![Effect::Mutate(Mutation::SetGateMode {
            scope: gate.scope,
            action: gate.action,
            mode,
            reason: Some(format!("set to {} from workspace-tui", mode.as_str())),
        })]
    }

    fn handle_feed_key(&mut self, key: KeyEvent) -> Vec<Effect> {
        let visible_len = self.filtered_feed().len();
        match key.code {
            KeyCode::Char('j') | KeyCode::Down => {
                if visible_len > 0 {
                    self.selected_feed_idx = (self.selected_feed_idx + 1).min(visible_len - 1);
                }
                Vec::new()
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.selected_feed_idx = self.selected_feed_idx.saturating_sub(1);
                Vec::new()
            }
            KeyCode::Char('/') => {
                self.searching = true;
                Vec::new()
            }
            KeyCode::Esc if !self.feed_search.is_empty() => {
                self.feed_search.clear();
                self.selected_feed_idx = 0;
                Vec::new()
            }
            KeyCode::Char('f') => {
                self.feed_filter = self.feed_filter.next();
                self.selected_feed_idx = 0;
                self.flash = Some(Flash {
                    kind: FlashKind::Info,
                    message: format!("Feed filter: {}", self.feed_filter.label()),
                });
                Vec::new()
            }
            KeyCode::Enter => {
                if let Some(ev) = self.selected_feed_event().cloned() {
                    if let Some(item_id) = ev.item_id {
                        self.tab = Tab::Items;
                        self.item_filter = ItemFilter::All;
                        self.item_search.clear();
                        self.selected_item_id = Some(item_id.clone());
                        self.draft_scroll = 0;
                        return vec![Effect::Fetch(Request::Item(item_id))];
                    }
                }
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn handle_status_key(&mut self, key: KeyEvent) -> Vec<Effect> {
        match key.code {
            KeyCode::Char('p') => {
                let next_paused = !self.status.as_ref().is_some_and(|s| s.paused);
                vec![Effect::Mutate(Mutation::SetPaused {
                    paused: next_paused,
                    reason: next_paused.then(|| "paused from workspace-tui".into()),
                })]
            }
            _ => Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{GateHolder, ProposedExternalAction, StatusCounts, TokenUsage, UsageTotals};
    use std::collections::BTreeMap;

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    pub fn sample_item(id: &str, title: &str, state: WorkspaceItemState) -> WorkspaceItem {
        WorkspaceItem {
            id: id.into(),
            kind: "pr-review".into(),
            title: title.into(),
            subtitle: Some("acme/app".into()),
            state,
            source_url: Some("https://github.com/acme/app/pull/42".into()),
            vault_path: Some("drafts/pr-42.md".into()),
            draft_markdown: Some("---\nkind: review\n---\n# Summary\n\nLooks **solid**.\n".into()),
            proposed_action: Some(ProposedExternalAction {
                scope: "acme/app".into(),
                action: "post_review".into(),
                summary: "Post review on PR #42".into(),
                payload: serde_json::json!({ "pr": 42 }),
                executed: false,
                shadow_reason: Some("gate is in shadow mode (default)".into()),
            }),
            verdict: None,
            agent_name: Some("reviewer".into()),
            model: None,
            usage: Some(TokenUsage {
                input_tokens: 120,
                output_tokens: 45,
                estimated_cost_usd: Some(0.002),
            }),
            error: if state == WorkspaceItemState::Failed {
                Some("provider timeout".into())
            } else {
                None
            },
            created_at: "2026-12-05T16:00:00Z".into(),
            updated_at: "2026-12-05T16:05:00Z".into(),
        }
    }

    pub fn sample_gate(mode: GateMode) -> GateRecord {
        GateRecord {
            scope: "acme/app".into(),
            action: "post_review".into(),
            mode,
            holder: GateHolder::Human {
                id: "operator".into(),
            },
            consecutive_approvals: 4,
            updated_at: "2026-12-05T16:00:00Z".into(),
            updated_by: "operator".into(),
            reason: Some("default shadow mode".into()),
        }
    }

    pub fn sample_status(paused: bool) -> WorkspaceStatus {
        let mut by_agent = BTreeMap::new();
        by_agent.insert(
            "reviewer".into(),
            TokenUsage {
                input_tokens: 1200,
                output_tokens: 450,
                estimated_cost_usd: Some(0.015),
            },
        );
        let mut by_provider = BTreeMap::new();
        by_provider.insert(
            "anthropic".into(),
            TokenUsage {
                input_tokens: 1200,
                output_tokens: 450,
                estimated_cost_usd: Some(0.015),
            },
        );
        WorkspaceStatus {
            workspace: "acme-workspace".into(),
            runtime_adapter: "local".into(),
            healthy: true,
            paused,
            pause_reason: paused.then(|| "maintenance".into()),
            allowed_providers: vec!["anthropic".into(), "openai".into()],
            counts: StatusCounts {
                total: 2,
                needs_review: 1,
                running: 0,
                queued: 0,
                failed: 0,
            },
            gates: vec![sample_gate(GateMode::Shadow)],
            usage: UsageTotals {
                input_tokens: 1200,
                output_tokens: 450,
                estimated_cost_usd: 0.015,
                by_agent,
                by_provider,
            },
            latest_seq: 5,
            last_poll_at: Some("2026-12-05T16:04:00Z".into()),
            updated_at: "2026-12-05T16:05:00Z".into(),
        }
    }

    #[test]
    fn items_tab_verdicts_filter_search_and_open_url() {
        let mut app = App::new(Tab::Items, "http://127.0.0.1:8787");
        app.on_loaded(Ok(Loaded::Items(vec![
            sample_item(
                "item-1",
                "PR #42: Auth fix",
                WorkspaceItemState::NeedsReview,
            ),
            sample_item("item-2", "PR #43: Docs", WorkspaceItemState::Approved),
        ])));

        // Approve selected item (`a`).
        let eff = app.handle_key(key(KeyCode::Char('a')));
        assert_eq!(
            eff,
            vec![Effect::Mutate(Mutation::Verdict {
                item_id: "item-1".into(),
                value: VerdictValue::Approve,
                note: None,
            })]
        );

        // Reject (`x`) and clear (`0`).
        assert!(matches!(
            app.handle_key(key(KeyCode::Char('x'))).first(),
            Some(Effect::Mutate(Mutation::Verdict {
                value: VerdictValue::Reject,
                ..
            }))
        ));
        assert!(matches!(
            app.handle_key(key(KeyCode::Char('0'))).first(),
            Some(Effect::Mutate(Mutation::Verdict {
                value: VerdictValue::Clear,
                ..
            }))
        ));

        // Open sourceUrl (`o`).
        assert_eq!(
            app.handle_key(key(KeyCode::Char('o'))),
            vec![Effect::OpenUrl {
                url: "https://github.com/acme/app/pull/42".into(),
                label: "PR #42: Auth fix".into(),
            }]
        );

        // Search mode (`/`).
        app.handle_key(key(KeyCode::Char('/')));
        assert!(app.searching);
        for c in "docs".chars() {
            app.handle_key(key(KeyCode::Char(c)));
        }
        app.handle_key(key(KeyCode::Enter));
        assert!(!app.searching);
        assert_eq!(app.filtered_items().len(), 1);
        assert_eq!(app.selected_item().unwrap().id, "item-2");
    }

    #[test]
    fn gates_tab_requires_confirmation_to_promote_live() {
        let mut app = App::new(Tab::Gates, "http://127.0.0.1:8787");
        app.on_loaded(Ok(Loaded::Gates(vec![sample_gate(GateMode::Shadow)])));

        // Direct shadow (`s`) and pause (`p`) act immediately.
        assert!(matches!(
            app.handle_key(key(KeyCode::Char('p'))).first(),
            Some(Effect::Mutate(Mutation::SetGateMode {
                mode: GateMode::Paused,
                ..
            }))
        ));
        assert!(matches!(
            app.handle_key(key(KeyCode::Char('s'))).first(),
            Some(Effect::Mutate(Mutation::SetGateMode {
                mode: GateMode::Shadow,
                ..
            }))
        ));

        // `L` opens confirmation modal without mutating yet.
        assert!(app.handle_key(key(KeyCode::Char('L'))).is_empty());
        assert!(matches!(app.modal, Some(Modal::ConfirmPromoteLive { .. })));

        // Cancel with `n`.
        assert!(app.handle_key(key(KeyCode::Char('n'))).is_empty());
        assert!(app.modal.is_none());

        // Reopen with `L` and confirm with `y`.
        app.handle_key(key(KeyCode::Char('L')));
        let eff = app.handle_key(key(KeyCode::Char('y')));
        assert!(app.modal.is_none());
        assert!(matches!(
            eff.first(),
            Some(Effect::Mutate(Mutation::SetGateMode {
                mode: GateMode::Live,
                ..
            }))
        ));
    }

    #[test]
    fn status_pause_toggle_and_feed_jump_work() {
        let mut app = App::new(Tab::Status, "http://127.0.0.1:8787");
        app.on_loaded(Ok(Loaded::Status(Box::new(sample_status(false)))));
        let eff = app.handle_key(key(KeyCode::Char('p')));
        assert_eq!(
            eff,
            vec![Effect::Mutate(Mutation::SetPaused {
                paused: true,
                reason: Some("paused from workspace-tui".into()),
            })]
        );

        app.tab = Tab::Feed;
        app.on_loaded(Ok(Loaded::Feed(vec![FeedEvent {
            seq: 3,
            at: "2026-12-05T16:05:00Z".into(),
            level: FeedLevel::Attention,
            kind: "draft.ready".into(),
            summary: "Draft ready".into(),
            item_id: Some("item-1".into()),
            detail: None,
        }])));
        let jump = app.handle_key(key(KeyCode::Enter));
        assert_eq!(app.tab, Tab::Items);
        assert_eq!(app.selected_item_id.as_deref(), Some("item-1"));
        assert_eq!(jump, vec![Effect::Fetch(Request::Item("item-1".into()))]);
    }

    #[test]
    fn osc7501_status_tracks_error_blocked_working_and_idle() {
        let mut app = App::new(Tab::Items, "http://127.0.0.1:8787");
        assert_eq!(app.program_status().state, osc7501::State::Idle);

        app.items = vec![sample_item("i1", "PR #1", WorkspaceItemState::Running)];
        assert_eq!(app.program_status().state, osc7501::State::Working);

        app.items
            .push(sample_item("i2", "PR #2", WorkspaceItemState::NeedsReview));
        assert_eq!(app.program_status().state, osc7501::State::Blocked);

        app.items
            .push(sample_item("i3", "PR #3", WorkspaceItemState::Failed));
        assert_eq!(app.program_status().state, osc7501::State::Error);

        // Once all items are triaged, status returns to idle.
        app.items = vec![sample_item("i1", "PR #1", WorkspaceItemState::Approved)];
        assert_eq!(app.program_status().state, osc7501::State::Idle);
    }

    #[test]
    fn stream_reconnect_tracks_stale_and_triggers_reload() {
        let mut app = App::new(Tab::Items, "http://127.0.0.1:8787");
        assert!(app.is_stream_stale(100_000));

        assert!(app.on_stream(StreamEvent::Connected, 100_000).is_empty());
        assert!(!app.is_stream_stale(120_000));
        assert!(app.is_stream_stale(160_000));

        app.on_stream(StreamEvent::Disconnected("eof".into()), 161_000);
        assert!(!app.is_stream_connected());

        let effects = app.on_stream(StreamEvent::Connected, 162_000);
        assert!(
            !effects.is_empty(),
            "reconnect must refresh workspace snapshot"
        );
    }
}
