//! HTTP + SSE client for the `packages/core` Workspace API.
//!
//! Speaks:
//! - `GET /api/status`
//! - `GET /api/items`
//! - `GET /api/items/:id`
//! - `POST /api/items/:id/verdict`
//! - `GET /api/gates`
//! - `POST /api/gates/:scope/:action`
//! - `GET /api/feed`
//! - `POST /api/pause`
//! - `GET /api/events` (SSE stream with automatic reconnect)

use crate::types::{
    ApiErrorBody, FeedEvent, FeedResponse, GateMode, GateRecord, GateResponse, GatesResponse,
    ItemResponse, ItemsResponse, VerdictValue, WorkspaceEventEnvelope, WorkspaceItem,
    WorkspaceMeta, WorkspaceStatus,
};
use anyhow::{anyhow, Context as _};
use futures_util::StreamExt;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Client, StatusCode};
use serde::de::DeserializeOwned;
use serde_json::json;
use std::time::Duration;
use tokio::sync::mpsc;
use url::Url;

pub const DEFAULT_API_URL: &str = "http://127.0.0.1:8787";
pub const DEFAULT_FEED_LIMIT: usize = 100;
pub const DEFAULT_STALE_AFTER_MS: i64 = 45_000;
/// Maximum HTTP JSON response body size accepted from the workspace API (8 MiB).
pub const MAX_HTTP_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
/// Maximum buffered bytes for a single in-flight SSE frame (1 MiB).
pub const MAX_SSE_BUFFER_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiError {
    pub status: Option<u16>,
    pub code: String,
    pub message: String,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.status {
            Some(status) => write!(f, "HTTP {status} ({}): {}", self.code, self.message),
            None => write!(f, "{}: {}", self.code, self.message),
        }
    }
}

impl std::error::Error for ApiError {}

impl ApiError {
    fn transport(err: impl std::fmt::Display) -> Self {
        Self {
            status: None,
            code: "unreachable".into(),
            message: err.to_string(),
        }
    }

    fn decode(err: impl std::fmt::Display) -> Self {
        Self {
            status: None,
            code: "invalid-response".into(),
            message: err.to_string(),
        }
    }
}

/// Percent-encode a single URI path segment (matching JS `encodeURIComponent`) so item IDs like
/// `org/repo#42@sha` or gate scopes like `org/repo` remain a single path segment.
pub fn encode_path_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        let unreserved = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if unreserved {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Read requests triggered by the state machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Request {
    Status,
    Items,
    Item(String),
    Gates,
    Feed(usize),
}

/// Loaded results corresponding to [`Request`].
#[derive(Debug, Clone)]
pub enum Loaded {
    Status(Box<WorkspaceStatus>),
    Items(Vec<WorkspaceItem>),
    Item(Box<WorkspaceItem>),
    Gates(Vec<GateRecord>),
    Feed(Vec<FeedEvent>),
}

/// Operator mutation requests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mutation {
    Verdict {
        item_id: String,
        value: VerdictValue,
        note: Option<String>,
    },
    SetGateMode {
        scope: String,
        action: String,
        mode: GateMode,
        reason: Option<String>,
    },
    SetPaused {
        paused: bool,
        reason: Option<String>,
    },
}

/// Mutation responses.
#[derive(Debug, Clone)]
pub enum Mutated {
    Verdict(Box<WorkspaceItem>),
    Gate(Box<GateRecord>),
    Paused(WorkspaceMeta),
}

/// Live events emitted by the background SSE consumer.
#[derive(Debug, Clone)]
pub enum StreamEvent {
    Connected,
    StatusUpdated(Box<WorkspaceStatus>),
    ItemUpdated(Box<WorkspaceItem>),
    GateUpdated(Box<GateRecord>),
    FeedAppended(Box<FeedEvent>),
    Heartbeat,
    Warning(String),
    Disconnected(String),
}

/// Stateless HTTP + SSE API client.
#[derive(Debug, Clone)]
pub struct ApiClient {
    base: Url,
    http: Client,
    sse_http: Client,
    max_response_bytes: usize,
}

impl ApiClient {
    pub fn new(base_url: &str, token: Option<String>) -> anyhow::Result<Self> {
        let normalized = if base_url.ends_with('/') {
            base_url.to_string()
        } else {
            format!("{base_url}/")
        };
        let base =
            Url::parse(&normalized).with_context(|| format!("invalid --api-url {base_url:?}"))?;
        if !matches!(base.scheme(), "http" | "https") || base.host_str().is_none() {
            return Err(anyhow!(
                "invalid --api-url {base_url:?}: must be an http:// or https:// URL"
            ));
        }

        let token = token.and_then(|t| {
            let trimmed = t.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        });

        let mut default_headers = HeaderMap::new();
        if let Some(ref tok) = token {
            let value = HeaderValue::from_str(&format!("Bearer {tok}"))
                .map_err(|_| anyhow!("API token contains invalid header characters"))?;
            default_headers.insert(AUTHORIZATION, value);
        }

        let http = Client::builder()
            .default_headers(default_headers.clone())
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
            .context("failed to build HTTP client")?;

        let sse_http = Client::builder()
            .default_headers(default_headers)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .build()
            .context("failed to build SSE HTTP client")?;

        Ok(Self {
            base,
            http,
            sse_http,
            max_response_bytes: MAX_HTTP_RESPONSE_BYTES,
        })
    }

    #[cfg(test)]
    pub fn with_max_response_bytes(mut self, max_bytes: usize) -> Self {
        self.max_response_bytes = max_bytes;
        self
    }

    pub fn base_url(&self) -> &str {
        self.base.as_str().trim_end_matches('/')
    }

    fn endpoint(&self, rel_path: &str) -> String {
        format!("{}/{}", self.base_url(), rel_path.trim_start_matches('/'))
    }

    async fn read_body_capped(&self, response: reqwest::Response) -> Result<Vec<u8>, ApiError> {
        let status = response.status();
        let max_bytes = self.max_response_bytes;
        if let Some(len) = response.content_length() {
            if len > max_bytes as u64 {
                return Err(ApiError {
                    status: Some(status.as_u16()),
                    code: "response-too-large".into(),
                    message: format!(
                        "response body ({len} bytes) exceeds limit of {max_bytes} bytes"
                    ),
                });
            }
        }
        let mut buf = Vec::new();
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(ApiError::transport)?;
            if buf.len().saturating_add(chunk.len()) > max_bytes {
                return Err(ApiError {
                    status: Some(status.as_u16()),
                    code: "response-too-large".into(),
                    message: format!("response body exceeds limit of {max_bytes} bytes"),
                });
            }
            buf.extend_from_slice(&chunk);
        }
        Ok(buf)
    }

    async fn parse_response<T: DeserializeOwned>(
        &self,
        response: reqwest::Response,
    ) -> Result<T, ApiError> {
        let status = response.status();
        let bytes = self.read_body_capped(response).await?;
        if !status.is_success() {
            if let Ok(parsed) = serde_json::from_slice::<ApiErrorBody>(&bytes) {
                return Err(ApiError {
                    status: Some(status.as_u16()),
                    code: parsed.error.code,
                    message: parsed.error.message,
                });
            }
            let text = String::from_utf8_lossy(&bytes).trim().to_string();
            return Err(ApiError {
                status: Some(status.as_u16()),
                code: status
                    .canonical_reason()
                    .unwrap_or("http-error")
                    .to_lowercase()
                    .replace(' ', "-"),
                message: if text.is_empty() {
                    format!("request failed with HTTP {}", status.as_u16())
                } else {
                    text
                },
            });
        }
        serde_json::from_slice(&bytes).map_err(ApiError::decode)
    }

    pub async fn get_status(&self) -> Result<WorkspaceStatus, ApiError> {
        let res = self
            .http
            .get(self.endpoint("/api/status"))
            .send()
            .await
            .map_err(ApiError::transport)?;
        self.parse_response(res).await
    }

    pub async fn list_items(&self) -> Result<Vec<WorkspaceItem>, ApiError> {
        let res = self
            .http
            .get(self.endpoint("/api/items"))
            .send()
            .await
            .map_err(ApiError::transport)?;
        let body: ItemsResponse = self.parse_response(res).await?;
        Ok(body.items)
    }

    pub async fn get_item(&self, id: &str) -> Result<WorkspaceItem, ApiError> {
        let path = format!("/api/items/{}", encode_path_segment(id));
        let res = self
            .http
            .get(self.endpoint(&path))
            .send()
            .await
            .map_err(ApiError::transport)?;
        let body: ItemResponse = self.parse_response(res).await?;
        Ok(body.item)
    }

    pub async fn submit_verdict(
        &self,
        item_id: &str,
        value: VerdictValue,
        note: Option<&str>,
    ) -> Result<WorkspaceItem, ApiError> {
        let path = format!("/api/items/{}/verdict", encode_path_segment(item_id));
        let payload = match note {
            Some(note) => json!({ "value": value.as_str(), "note": note }),
            None => json!({ "value": value.as_str() }),
        };
        let res = self
            .http
            .post(self.endpoint(&path))
            .header(CONTENT_TYPE, "application/json")
            .json(&payload)
            .send()
            .await
            .map_err(ApiError::transport)?;
        let body: ItemResponse = self.parse_response(res).await?;
        Ok(body.item)
    }

    pub async fn list_gates(&self) -> Result<Vec<GateRecord>, ApiError> {
        let res = self
            .http
            .get(self.endpoint("/api/gates"))
            .send()
            .await
            .map_err(ApiError::transport)?;
        let body: GatesResponse = self.parse_response(res).await?;
        Ok(body.gates)
    }

    pub async fn set_gate_mode(
        &self,
        scope: &str,
        action: &str,
        mode: GateMode,
        reason: Option<&str>,
    ) -> Result<GateRecord, ApiError> {
        let path = format!(
            "/api/gates/{}/{}",
            encode_path_segment(scope),
            encode_path_segment(action)
        );
        let payload = match reason {
            Some(reason) => json!({ "mode": mode.as_str(), "reason": reason }),
            None => json!({ "mode": mode.as_str() }),
        };
        let res = self
            .http
            .post(self.endpoint(&path))
            .header(CONTENT_TYPE, "application/json")
            .json(&payload)
            .send()
            .await
            .map_err(ApiError::transport)?;
        let body: GateResponse = self.parse_response(res).await?;
        Ok(body.gate)
    }

    pub async fn list_feed(&self, limit: usize) -> Result<Vec<FeedEvent>, ApiError> {
        let path = format!("/api/feed?limit={}", limit.max(1));
        let res = self
            .http
            .get(self.endpoint(&path))
            .send()
            .await
            .map_err(ApiError::transport)?;
        let body: FeedResponse = self.parse_response(res).await?;
        Ok(body.events)
    }

    pub async fn set_paused(
        &self,
        paused: bool,
        reason: Option<&str>,
    ) -> Result<WorkspaceMeta, ApiError> {
        let payload = match reason {
            Some(reason) => json!({ "paused": paused, "reason": reason }),
            None => json!({ "paused": paused }),
        };
        let res = self
            .http
            .post(self.endpoint("/api/pause"))
            .header(CONTENT_TYPE, "application/json")
            .json(&payload)
            .send()
            .await
            .map_err(ApiError::transport)?;
        self.parse_response(res).await
    }

    pub async fn execute_request(&self, request: &Request) -> Result<Loaded, ApiError> {
        match request {
            Request::Status => self.get_status().await.map(|s| Loaded::Status(Box::new(s))),
            Request::Items => self.list_items().await.map(Loaded::Items),
            Request::Item(id) => self.get_item(id).await.map(|i| Loaded::Item(Box::new(i))),
            Request::Gates => self.list_gates().await.map(Loaded::Gates),
            Request::Feed(limit) => self.list_feed(*limit).await.map(Loaded::Feed),
        }
    }

    pub async fn execute_mutation(&self, mutation: &Mutation) -> Result<Mutated, ApiError> {
        match mutation {
            Mutation::Verdict {
                item_id,
                value,
                note,
            } => self
                .submit_verdict(item_id, *value, note.as_deref())
                .await
                .map(|i| Mutated::Verdict(Box::new(i))),
            Mutation::SetGateMode {
                scope,
                action,
                mode,
                reason,
            } => self
                .set_gate_mode(scope, action, *mode, reason.as_deref())
                .await
                .map(|g| Mutated::Gate(Box::new(g))),
            Mutation::SetPaused { paused, reason } => self
                .set_paused(*paused, reason.as_deref())
                .await
                .map(Mutated::Paused),
        }
    }

    /// Persistent background SSE follower with exponential backoff reconnect.
    pub async fn follow_events(self, tx: mpsc::UnboundedSender<StreamEvent>) {
        self.follow_events_with_backoff(tx, Duration::from_millis(250), Duration::from_secs(5))
            .await;
    }

    pub async fn follow_events_with_backoff(
        self,
        tx: mpsc::UnboundedSender<StreamEvent>,
        initial_backoff: Duration,
        max_backoff: Duration,
    ) {
        let mut backoff = initial_backoff;
        loop {
            if tx.is_closed() {
                return;
            }
            match self.stream_once(&tx).await {
                Ok(()) => {
                    backoff = initial_backoff;
                    if tx
                        .send(StreamEvent::Disconnected("event stream closed".into()))
                        .is_err()
                    {
                        return;
                    }
                }
                Err(reason) => {
                    if tx.send(StreamEvent::Disconnected(reason)).is_err() {
                        return;
                    }
                }
            }
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(max_backoff);
        }
    }

    async fn stream_once(&self, tx: &mpsc::UnboundedSender<StreamEvent>) -> Result<(), String> {
        let response = self
            .sse_http
            .get(self.endpoint("/api/events"))
            .header(ACCEPT, "text/event-stream")
            .send()
            .await
            .map_err(|e| format!("SSE connect failed: {e}"))?;

        let status = response.status();
        if status != StatusCode::OK {
            return Err(format!("SSE returned HTTP {}", status.as_u16()));
        }

        if tx.send(StreamEvent::Connected).is_err() {
            return Ok(());
        }

        let mut parser = SseParser::default();
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| format!("SSE read error: {e}"))?;
            let text = String::from_utf8_lossy(&bytes);
            for item in parser.push_checked(&text) {
                match item {
                    Ok(frame) => {
                        if let Some(ev) = parse_sse_frame(&frame) {
                            if tx.send(ev).is_err() {
                                return Ok(());
                            }
                        }
                    }
                    Err(warning) => {
                        if tx.send(StreamEvent::Warning(warning)).is_err() {
                            return Ok(());
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

/// Incremental SSE frame accumulator with a hard per-frame buffer cap to prevent OOM.
#[derive(Debug)]
pub struct SseParser {
    buffer: String,
    max_buffer_bytes: usize,
    discarding_oversized: bool,
    trailing_cr: bool,
    last_char_lf: bool,
}

impl Default for SseParser {
    fn default() -> Self {
        Self::with_max_buffer_bytes(MAX_SSE_BUFFER_BYTES)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseFrame {
    pub event: Option<String>,
    pub id: Option<String>,
    pub data: String,
    pub comment_only: bool,
}

impl SseParser {
    pub fn with_max_buffer_bytes(max_buffer_bytes: usize) -> Self {
        Self {
            buffer: String::new(),
            max_buffer_bytes: max_buffer_bytes.max(1),
            discarding_oversized: false,
            trailing_cr: false,
            last_char_lf: false,
        }
    }

    #[cfg(test)]
    pub fn buffer_len(&self) -> usize {
        self.buffer.len()
    }

    #[cfg(test)]
    pub fn push(&mut self, chunk: &str) -> Vec<SseFrame> {
        self.push_checked(chunk)
            .into_iter()
            .filter_map(Result::ok)
            .collect()
    }

    pub fn push_checked(&mut self, chunk: &str) -> Vec<Result<SseFrame, String>> {
        let mut out = Vec::new();
        if chunk.is_empty() {
            return out;
        }

        let owned: String;
        let mut rest: &str = if chunk.contains("\r\n") {
            owned = chunk.replace("\r\n", "\n");
            &owned
        } else {
            chunk
        };

        if self.trailing_cr {
            self.trailing_cr = false;
            if rest.starts_with('\n') {
                if !self.discarding_oversized && self.buffer.ends_with('\r') {
                    self.buffer.pop();
                }
            } else if self.discarding_oversized {
                self.last_char_lf = false;
            }
        }

        while !rest.is_empty() {
            if self.discarding_oversized {
                if self.last_char_lf && rest.starts_with('\n') {
                    self.discarding_oversized = false;
                    self.last_char_lf = false;
                    rest = &rest[1..];
                    continue;
                }
                if let Some(idx) = rest.find("\n\n") {
                    self.discarding_oversized = false;
                    self.last_char_lf = false;
                    rest = &rest[idx + 2..];
                    continue;
                }
                if let Some(before_cr) = rest.strip_suffix('\r') {
                    self.trailing_cr = true;
                    self.last_char_lf =
                        before_cr.ends_with('\n') || (before_cr.is_empty() && self.last_char_lf);
                } else {
                    self.last_char_lf = rest.ends_with('\n');
                }
                break;
            }

            if self.buffer.ends_with('\n') && rest.starts_with('\n') {
                self.buffer.pop();
                if let Some(frame) = Self::parse_block(&self.buffer) {
                    out.push(Ok(frame));
                }
                self.buffer.clear();
                rest = &rest[1..];
                continue;
            }

            if let Some(idx) = rest.find("\n\n") {
                let piece = &rest[..idx];
                if self.buffer.len().saturating_add(piece.len()) > self.max_buffer_bytes {
                    self.buffer.clear();
                    out.push(Err(format!(
                        "dropped oversized SSE frame exceeding {} bytes",
                        self.max_buffer_bytes
                    )));
                } else if self.buffer.is_empty() {
                    if let Some(frame) = Self::parse_block(piece) {
                        out.push(Ok(frame));
                    }
                } else {
                    self.buffer.push_str(piece);
                    if let Some(frame) = Self::parse_block(&self.buffer) {
                        out.push(Ok(frame));
                    }
                    self.buffer.clear();
                }
                rest = &rest[idx + 2..];
                continue;
            }

            if self.buffer.len().saturating_add(rest.len()) > self.max_buffer_bytes {
                self.buffer.clear();
                self.discarding_oversized = true;
                if let Some(before_cr) = rest.strip_suffix('\r') {
                    self.trailing_cr = true;
                    self.last_char_lf = before_cr.ends_with('\n');
                } else {
                    self.last_char_lf = rest.ends_with('\n');
                }
                out.push(Err(format!(
                    "dropped oversized SSE frame exceeding {} bytes",
                    self.max_buffer_bytes
                )));
                break;
            }

            self.buffer.push_str(rest);
            self.trailing_cr = self.buffer.ends_with('\r');
            break;
        }

        out
    }

    fn parse_block(raw: &str) -> Option<SseFrame> {
        let mut event: Option<String> = None;
        let mut id: Option<String> = None;
        let mut data_lines: Vec<String> = Vec::new();
        let mut saw_comment = false;

        for line in raw.lines() {
            if line.starts_with(':') {
                saw_comment = true;
                continue;
            }
            if line.is_empty() {
                continue;
            }
            let (field, val) = match line.split_once(':') {
                Some((k, v)) => (k, v.strip_prefix(' ').unwrap_or(v)),
                None => (line, ""),
            };
            match field {
                "event" => event = Some(val.to_string()),
                "id" => id = Some(val.to_string()),
                "data" => data_lines.push(val.to_string()),
                _ => {}
            }
        }

        if data_lines.is_empty() {
            if saw_comment {
                return Some(SseFrame {
                    event: None,
                    id: None,
                    data: String::new(),
                    comment_only: true,
                });
            }
            return None;
        }

        Some(SseFrame {
            event,
            id,
            data: data_lines.join("\n"),
            comment_only: false,
        })
    }
}

/// Decode a raw SSE frame emitted by `packages/core/src/http-api.ts`.
///
/// Note that the initial `status.updated` frame sends `WorkspaceStatus` directly in `data`,
/// whereas subsequent bus events wrap the payload in `WorkspaceEventEnvelope`. Both shapes are
/// decoded seamlessly.
pub fn parse_sse_frame(frame: &SseFrame) -> Option<StreamEvent> {
    if frame.comment_only {
        return Some(StreamEvent::Heartbeat);
    }

    let event_name = frame.event.as_deref().unwrap_or("");
    let envelope = serde_json::from_str::<WorkspaceEventEnvelope>(&frame.data).ok();
    let effective_type = if !event_name.is_empty() {
        event_name
    } else if let Some(ref env) = envelope {
        env.event_type.as_str()
    } else {
        ""
    };

    match effective_type {
        "status.updated" => {
            if let Ok(status) = serde_json::from_str::<WorkspaceStatus>(&frame.data) {
                return Some(StreamEvent::StatusUpdated(Box::new(status)));
            }
            if let Some(env) = envelope {
                if let Ok(status) = serde_json::from_value::<WorkspaceStatus>(env.payload) {
                    return Some(StreamEvent::StatusUpdated(Box::new(status)));
                }
            }
            None
        }
        "item.updated" => {
            if let Some(env) = envelope {
                if let Ok(item) = serde_json::from_value::<WorkspaceItem>(env.payload) {
                    return Some(StreamEvent::ItemUpdated(Box::new(item)));
                }
            }
            serde_json::from_str::<WorkspaceItem>(&frame.data)
                .ok()
                .map(|i| StreamEvent::ItemUpdated(Box::new(i)))
        }
        "gate.updated" => {
            if let Some(env) = envelope {
                if let Ok(gate) = serde_json::from_value::<GateRecord>(env.payload) {
                    return Some(StreamEvent::GateUpdated(Box::new(gate)));
                }
            }
            serde_json::from_str::<GateRecord>(&frame.data)
                .ok()
                .map(|g| StreamEvent::GateUpdated(Box::new(g)))
        }
        "feed.appended" => {
            if let Some(env) = envelope {
                if let Ok(feed) = serde_json::from_value::<FeedEvent>(env.payload) {
                    return Some(StreamEvent::FeedAppended(Box::new(feed)));
                }
            }
            serde_json::from_str::<FeedEvent>(&frame.data)
                .ok()
                .map(|f| StreamEvent::FeedAppended(Box::new(f)))
        }
        _ => Some(StreamEvent::Heartbeat),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn percent_encoding_preserves_single_path_segment() {
        assert_eq!(
            encode_path_segment("acme/repo#42@abc"),
            "acme%2Frepo%2342%40abc"
        );
        assert_eq!(encode_path_segment("example/repo"), "example%2Frepo");
        assert_eq!(encode_path_segment("post_review"), "post_review");
    }

    #[test]
    fn sse_parser_handles_direct_snapshot_envelopes_and_comments() {
        let mut parser = SseParser::default();
        let chunk = concat!(
            ": keepalive\n\n",
            "event: status.updated\n",
            "data: {\"workspace\":\"demo\",\"runtimeAdapter\":\"local\",\"healthy\":true,\"paused\":false,\"allowedProviders\":[\"anthropic\"],\"counts\":{\"total\":1,\"needsReview\":1,\"running\":0,\"queued\":0,\"failed\":0},\"gates\":[],\"usage\":{\"inputTokens\":0,\"outputTokens\":0,\"estimatedCostUsd\":0.0,\"byAgent\":{},\"byProvider\":{}},\"latestSeq\":1,\"updatedAt\":\"2026-12-05T16:00:00Z\"}\n\n",
            "id: 2\n",
            "event: feed.appended\n",
            "data: {\"seq\":2,\"at\":\"2026-12-05T16:01:00Z\",\"type\":\"feed.appended\",\"payload\":{\"seq\":2,\"at\":\"2026-12-05T16:01:00Z\",\"level\":\"attention\",\"kind\":\"draft.ready\",\"summary\":\"Draft ready\"}}\n\n"
        );
        let frames = parser.push(chunk);
        assert_eq!(frames.len(), 3);
        assert!(matches!(
            parse_sse_frame(&frames[0]),
            Some(StreamEvent::Heartbeat)
        ));
        assert!(matches!(
            parse_sse_frame(&frames[1]),
            Some(StreamEvent::StatusUpdated(_))
        ));
        match parse_sse_frame(&frames[2]) {
            Some(StreamEvent::FeedAppended(ev)) => {
                assert_eq!(ev.seq, 2);
                assert_eq!(ev.summary, "Draft ready");
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }

    async fn read_http_request(
        socket: &mut tokio::net::TcpStream,
    ) -> (String, String, String, String) {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let mut header_end = None;
        let mut content_length = 0usize;

        loop {
            let n = socket.read(&mut tmp).await.unwrap();
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
            if header_end.is_none() {
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = Some(pos + 4);
                    let header_text = String::from_utf8_lossy(&buf[..pos]);
                    for line in header_text.lines() {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.eq_ignore_ascii_case("content-length") {
                                content_length = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                }
            }
            if let Some(end) = header_end {
                if buf.len() >= end + content_length {
                    break;
                }
            }
        }

        let end = header_end.unwrap_or(buf.len());
        let head = String::from_utf8_lossy(&buf[..end]).to_string();
        let body = String::from_utf8_lossy(&buf[end..]).to_string();
        let first_line = head.lines().next().unwrap_or("");
        let mut parts = first_line.split_whitespace();
        let method = parts.next().unwrap_or("").to_string();
        let path = parts.next().unwrap_or("").to_string();
        let auth = head
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                k.eq_ignore_ascii_case("authorization")
                    .then(|| v.trim().to_string())
            })
            .unwrap_or_default();
        (method, path, auth, body)
    }

    #[tokio::test]
    async fn live_mock_http_and_sse_roundtrip_and_reconnect() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let sse_hits = Arc::new(AtomicUsize::new(0));
        let sse_hits_server = Arc::clone(&sse_hits);

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let sse_hits = Arc::clone(&sse_hits_server);
                tokio::spawn(async move {
                    let (method, path, auth, body) = read_http_request(&mut socket).await;
                    if auth != "Bearer secret-token" {
                        let body = r#"{"error":{"code":"unauthorized","message":"token needed"}}"#;
                        let resp = format!(
                            "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = socket.write_all(resp.as_bytes()).await;
                        return;
                    }

                    if method == "GET" && path == "/api/events" {
                        let hit = sse_hits.fetch_add(1, Ordering::SeqCst) + 1;
                        let head = concat!(
                            "HTTP/1.1 200 OK\r\n",
                            "Content-Type: text/event-stream; charset=utf-8\r\n",
                            "Cache-Control: no-cache\r\n",
                            "Connection: close\r\n\r\n"
                        );
                        let _ = socket.write_all(head.as_bytes()).await;
                        let status_ev = concat!(
                            "event: status.updated\n",
                            "data: {\"workspace\":\"kit-demo\",\"runtimeAdapter\":\"local\",\"healthy\":true,\"paused\":false,\"allowedProviders\":[\"anthropic\"],\"counts\":{\"total\":1,\"needsReview\":1,\"running\":0,\"queued\":0,\"failed\":0},\"gates\":[],\"usage\":{\"inputTokens\":10,\"outputTokens\":5,\"estimatedCostUsd\":0.001,\"byAgent\":{},\"byProvider\":{}},\"latestSeq\":1,\"updatedAt\":\"2026-12-05T16:00:00Z\"}\n\n"
                        );
                        let _ = socket.write_all(status_ev.as_bytes()).await;
                        if hit >= 2 {
                            let feed_ev = concat!(
                                "id: 2\n",
                                "event: feed.appended\n",
                                "data: {\"seq\":2,\"at\":\"2026-12-05T16:00:02Z\",\"type\":\"feed.appended\",\"payload\":{\"seq\":2,\"at\":\"2026-12-05T16:00:02Z\",\"level\":\"info\",\"kind\":\"poll.batch\",\"summary\":\"Reconnected ok\"}}\n\n"
                            );
                            let _ = socket.write_all(feed_ev.as_bytes()).await;
                        }
                        let _ = socket.shutdown().await;
                        return;
                    }

                    let json_body = match (method.as_str(), path.as_str()) {
                        ("GET", "/api/status") => json!({
                            "workspace": "kit-demo",
                            "runtimeAdapter": "local",
                            "healthy": true,
                            "paused": false,
                            "allowedProviders": ["anthropic"],
                            "counts": { "total": 1, "needsReview": 1, "running": 0, "queued": 0, "failed": 0 },
                            "gates": [],
                            "usage": { "inputTokens": 10, "outputTokens": 5, "estimatedCostUsd": 0.001, "byAgent": {}, "byProvider": {} },
                            "latestSeq": 1,
                            "updatedAt": "2026-12-05T16:00:00Z"
                        }),
                        ("GET", "/api/items") => json!({
                            "items": [{
                                "id": "acme/repo#1@abc",
                                "kind": "pr-review",
                                "title": "PR #1",
                                "state": "needs_review",
                                "draftMarkdown": "# Review\nClean.",
                                "createdAt": "2026-12-05T16:00:00Z",
                                "updatedAt": "2026-12-05T16:00:00Z"
                            }]
                        }),
                        ("GET", "/api/items/acme%2Frepo%231%40abc") => json!({
                            "item": {
                                "id": "acme/repo#1@abc",
                                "kind": "pr-review",
                                "title": "PR #1",
                                "state": "needs_review",
                                "draftMarkdown": "# Review\nClean.",
                                "createdAt": "2026-12-05T16:00:00Z",
                                "updatedAt": "2026-12-05T16:00:00Z"
                            }
                        }),
                        ("POST", "/api/items/acme%2Frepo%231%40abc/verdict") => {
                            let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
                            let val = parsed["value"].as_str().unwrap();
                            let state = if val == "approve" {
                                "approved"
                            } else {
                                "rejected"
                            };
                            json!({
                                "item": {
                                    "id": "acme/repo#1@abc",
                                    "kind": "pr-review",
                                    "title": "PR #1",
                                    "state": state,
                                    "verdict": { "value": val, "by": "operator", "at": "2026-12-05T16:01:00Z" },
                                    "createdAt": "2026-12-05T16:00:00Z",
                                    "updatedAt": "2026-12-05T16:01:00Z"
                                }
                            })
                        }
                        ("GET", "/api/gates") => json!({
                            "gates": [{
                                "scope": "acme/repo",
                                "action": "post_review",
                                "mode": "shadow",
                                "holder": { "kind": "human", "id": "operator" },
                                "consecutiveApprovals": 2,
                                "updatedAt": "2026-12-05T16:00:00Z",
                                "updatedBy": "operator"
                            }]
                        }),
                        ("POST", "/api/gates/acme%2Frepo/post_review") => {
                            let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
                            json!({
                                "gate": {
                                    "scope": "acme/repo",
                                    "action": "post_review",
                                    "mode": parsed["mode"],
                                    "holder": { "kind": "human", "id": "operator" },
                                    "consecutiveApprovals": 2,
                                    "updatedAt": "2026-12-05T16:02:00Z",
                                    "updatedBy": "operator"
                                }
                            })
                        }
                        ("GET", p) if p.starts_with("/api/feed") => json!({
                            "events": [{
                                "seq": 1,
                                "at": "2026-12-05T16:00:00Z",
                                "level": "attention",
                                "kind": "draft.ready",
                                "summary": "Draft ready for PR #1",
                                "itemId": "acme/repo#1@abc"
                            }]
                        }),
                        ("POST", "/api/pause") => {
                            let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
                            json!({
                                "paused": parsed["paused"],
                                "pauseReason": parsed.get("reason").cloned().unwrap_or(serde_json::Value::Null)
                            })
                        }
                        _ => {
                            let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                            let _ = socket.write_all(resp.as_bytes()).await;
                            return;
                        }
                    };

                    let payload = serde_json::to_vec(&json_body).unwrap();
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        payload.len()
                    );
                    let _ = socket.write_all(header.as_bytes()).await;
                    let _ = socket.write_all(&payload).await;
                });
            }
        });

        let base = format!("http://{addr}");

        // Unauthorized request without token returns structured 401 ApiError.
        let unauth = ApiClient::new(&base, None).unwrap();
        let err = unauth.get_status().await.unwrap_err();
        assert_eq!(err.status, Some(401));
        assert_eq!(err.code, "unauthorized");

        // Authenticated client exercises every REST endpoint.
        let client = ApiClient::new(&base, Some("secret-token".into())).unwrap();
        let status = client.get_status().await.unwrap();
        assert_eq!(status.workspace, "kit-demo");

        let items = client.list_items().await.unwrap();
        assert_eq!(items.len(), 1);
        let item = client.get_item("acme/repo#1@abc").await.unwrap();
        assert_eq!(item.title, "PR #1");

        let approved = client
            .submit_verdict("acme/repo#1@abc", VerdictValue::Approve, None)
            .await
            .unwrap();
        assert_eq!(approved.state, crate::types::WorkspaceItemState::Approved);

        let gates = client.list_gates().await.unwrap();
        assert_eq!(gates.len(), 1);
        let promoted = client
            .set_gate_mode("acme/repo", "post_review", GateMode::Live, Some("trusted"))
            .await
            .unwrap();
        assert_eq!(promoted.mode, GateMode::Live);

        let feed = client.list_feed(25).await.unwrap();
        assert_eq!(feed.len(), 1);

        let paused = client.set_paused(true, Some("maintenance")).await.unwrap();
        assert!(paused.paused);

        // Live SSE stream connects, receives initial snapshot, handles disconnect, reconnects, and receives feed event.
        let (tx, mut rx) = mpsc::unbounded_channel();
        let sse_task = tokio::spawn(client.clone().follow_events_with_backoff(
            tx,
            Duration::from_millis(20),
            Duration::from_millis(50),
        ));

        let mut saw_status = false;
        let mut saw_disconnect = false;
        let mut saw_reconnected_feed = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline && !saw_reconnected_feed {
            if let Ok(Some(ev)) = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await
            {
                match ev {
                    StreamEvent::StatusUpdated(s) if s.workspace == "kit-demo" => saw_status = true,
                    StreamEvent::Disconnected(_) => saw_disconnect = true,
                    StreamEvent::FeedAppended(f) if f.summary == "Reconnected ok" => {
                        saw_reconnected_feed = true
                    }
                    _ => {}
                }
            }
        }
        sse_task.abort();
        server.abort();

        assert!(saw_status, "expected initial status.updated SSE event");
        assert!(
            saw_disconnect,
            "expected disconnect event when server closed stream"
        );
        assert!(
            saw_reconnected_feed,
            "expected automatic reconnect and feed.appended event"
        );
        assert!(sse_hits.load(Ordering::SeqCst) >= 2);
    }

    #[test]
    fn sse_parser_caps_buffer_drops_oversized_frame_and_recovers() {
        let mut parser = SseParser::with_max_buffer_bytes(64);

        // 1. Oversized partial frame streamed across multiple chunks with split \n\n delimiter.
        let r1 = parser.push_checked(&format!("data: {}", "a".repeat(80)));
        assert_eq!(r1.len(), 1);
        assert!(r1[0].is_err());
        assert_eq!(parser.buffer_len(), 0);

        let r2 = parser.push_checked(&"b".repeat(80));
        assert!(
            r2.is_empty(),
            "continued oversized bytes should be discarded silently"
        );
        assert_eq!(parser.buffer_len(), 0);

        let r3 = parser.push_checked("tail\n");
        assert!(r3.is_empty());
        assert_eq!(parser.buffer_len(), 0);

        let r4 = parser.push_checked("\nevent: feed.appended\ndata: ok\n\n");
        assert_eq!(r4.len(), 1);
        let ok = r4[0].as_ref().unwrap();
        assert_eq!(ok.event.as_deref(), Some("feed.appended"));
        assert_eq!(ok.data, "ok");
        assert_eq!(parser.buffer_len(), 0);

        // 2. Single chunk containing an oversized complete frame followed by a valid frame.
        let combined = format!("data: {}\n\ndata: after\n\n", "x".repeat(120));
        let r5 = parser.push_checked(&combined);
        assert_eq!(r5.len(), 2);
        assert!(r5[0].is_err());
        assert_eq!(r5[1].as_ref().unwrap().data, "after");
        assert_eq!(parser.buffer_len(), 0);
    }

    #[tokio::test]
    async fn http_and_sse_clients_do_not_follow_redirects_with_bearer_token() {
        let sink_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sink_addr = sink_listener.local_addr().unwrap();
        let sink_hits = Arc::new(AtomicUsize::new(0));
        let sink_hits_srv = Arc::clone(&sink_hits);

        let sink_server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = sink_listener.accept().await {
                sink_hits_srv.fetch_add(1, Ordering::SeqCst);
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                    )
                    .await;
            }
        });

        let redirect_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redirect_addr = redirect_listener.local_addr().unwrap();
        let redirect_server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = redirect_listener.accept().await {
                let _ = read_http_request(&mut socket).await;
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://{sink_addr}/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            }
        });

        let client = ApiClient::new(
            &format!("http://{redirect_addr}"),
            Some("secret-tok".into()),
        )
        .unwrap();

        let err = client.get_status().await.unwrap_err();
        assert_eq!(err.status, Some(302));

        let (tx, _rx) = mpsc::unbounded_channel();
        let sse_err = client.stream_once(&tx).await.unwrap_err();
        assert!(sse_err.contains("302"), "unexpected sse error: {sse_err}");

        // Give the sink server a moment in case a stray redirect request was dispatched.
        tokio::time::sleep(Duration::from_millis(25)).await;
        assert_eq!(
            sink_hits.load(Ordering::SeqCst),
            0,
            "redirect target must never receive requests or Bearer tokens"
        );

        redirect_server.abort();
        sink_server.abort();
    }

    #[tokio::test]
    async fn http_response_body_cap_rejects_oversized_content_length_and_streamed_bodies() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let (_method, path, _auth, _body) = read_http_request(&mut socket).await;
                if path == "/api/status" {
                    // Explicit Content-Length larger than default 8 MiB cap.
                    let huge_len = MAX_HTTP_RESPONSE_BYTES + 1;
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {huge_len}\r\nConnection: close\r\n\r\n"
                    );
                    let _ = socket.write_all(head.as_bytes()).await;
                } else {
                    // Chunked response without Content-Length exceeding a small test cap.
                    let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
                    let _ = socket.write_all(head.as_bytes()).await;
                    let payload = "x".repeat(512);
                    let chunk = format!("{:x}\r\n{}\r\n0\r\n\r\n", payload.len(), payload);
                    let _ = socket.write_all(chunk.as_bytes()).await;
                }
            }
        });

        let default_client = ApiClient::new(&format!("http://{addr}"), None).unwrap();
        let err = default_client.get_status().await.unwrap_err();
        assert_eq!(err.code, "response-too-large");

        let capped_client = default_client.with_max_response_bytes(128);
        let err = capped_client.list_items().await.unwrap_err();
        assert_eq!(err.code, "response-too-large");

        server.abort();
    }

    #[tokio::test]
    async fn live_sse_stream_drops_oversized_frame_emits_warning_and_keeps_streaming() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let _ = read_http_request(&mut socket).await;
            let head =
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
            let _ = socket.write_all(head.as_bytes()).await;
            // Send an oversized >1 MiB frame followed by a normal feed event.
            let _ = socket.write_all(b"data: ").await;
            let block = vec![b'A'; 64 * 1024];
            for _ in 0..17 {
                let _ = socket.write_all(&block).await;
            }
            let _ = socket.write_all(b"\n\n").await;
            let ok_ev = concat!(
                "id: 99\n",
                "event: feed.appended\n",
                "data: {\"seq\":99,\"at\":\"2026-12-05T16:00:00Z\",\"type\":\"feed.appended\",\"payload\":{\"seq\":99,\"at\":\"2026-12-05T16:00:00Z\",\"level\":\"info\",\"kind\":\"poll.batch\",\"summary\":\"Recovered\"}}\n\n"
            );
            let _ = socket.write_all(ok_ev.as_bytes()).await;
            let _ = socket.shutdown().await;
        });

        let client = ApiClient::new(&format!("http://{addr}"), None).unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        client.stream_once(&tx).await.unwrap();
        drop(tx);

        let mut saw_warning = false;
        let mut saw_recovered = false;
        while let Some(ev) = rx.recv().await {
            match ev {
                StreamEvent::Warning(msg) if msg.contains("oversized SSE frame") => {
                    saw_warning = true;
                }
                StreamEvent::FeedAppended(f) if f.summary == "Recovered" => {
                    saw_recovered = true;
                }
                _ => {}
            }
        }
        assert!(
            saw_warning,
            "expected Warning event for oversized SSE frame"
        );
        assert!(
            saw_recovered,
            "expected parser to recover and emit subsequent event"
        );
        server.abort();
    }
}
