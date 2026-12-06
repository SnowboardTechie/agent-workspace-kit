//! Wire data types matching `packages/core/src/types.ts` and `packages/core/src/http-api.ts`.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRef {
    pub provider: String,
    pub model_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GateMode {
    Shadow,
    Live,
    Paused,
}

impl GateMode {
    pub fn as_str(self) -> &'static str {
        match self {
            GateMode::Shadow => "shadow",
            GateMode::Live => "live",
            GateMode::Paused => "paused",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum GateHolder {
    Human { id: String },
    Agent { id: String },
}

impl GateHolder {
    pub fn display(&self) -> String {
        match self {
            GateHolder::Human { id } => format!("human:{id}"),
            GateHolder::Agent { id } => format!("agent:{id}"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GateRecord {
    pub scope: String,
    pub action: String,
    pub mode: GateMode,
    pub holder: GateHolder,
    pub consecutive_approvals: u64,
    pub updated_at: String,
    pub updated_by: String,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VerdictValue {
    Approve,
    Reject,
    Clear,
}

impl VerdictValue {
    pub fn as_str(self) -> &'static str {
        match self {
            VerdictValue::Approve => "approve",
            VerdictValue::Reject => "reject",
            VerdictValue::Clear => "clear",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemVerdict {
    pub value: VerdictValue,
    pub by: String,
    pub at: String,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceItemState {
    Queued,
    Running,
    NeedsReview,
    Approved,
    Rejected,
    Failed,
    Skipped,
}

impl WorkspaceItemState {
    pub fn as_str(self) -> &'static str {
        match self {
            WorkspaceItemState::Queued => "queued",
            WorkspaceItemState::Running => "running",
            WorkspaceItemState::NeedsReview => "needs_review",
            WorkspaceItemState::Approved => "approved",
            WorkspaceItemState::Rejected => "rejected",
            WorkspaceItemState::Failed => "failed",
            WorkspaceItemState::Skipped => "skipped",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposedExternalAction {
    pub scope: String,
    pub action: String,
    pub summary: String,
    #[serde(default)]
    pub payload: Value,
    pub executed: bool,
    #[serde(default)]
    pub shadow_reason: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default)]
    pub estimated_cost_usd: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceItem {
    pub id: String,
    pub kind: String,
    pub title: String,
    #[serde(default)]
    pub subtitle: Option<String>,
    pub state: WorkspaceItemState,
    #[serde(default)]
    pub source_url: Option<String>,
    #[serde(default)]
    pub vault_path: Option<String>,
    #[serde(default)]
    pub draft_markdown: Option<String>,
    #[serde(default)]
    pub proposed_action: Option<ProposedExternalAction>,
    #[serde(default)]
    pub verdict: Option<ItemVerdict>,
    #[serde(default)]
    pub agent_name: Option<String>,
    #[serde(default)]
    pub model: Option<ModelRef>,
    #[serde(default)]
    pub usage: Option<TokenUsage>,
    #[serde(default)]
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FeedLevel {
    Info,
    Attention,
    Error,
}

impl FeedLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            FeedLevel::Info => "info",
            FeedLevel::Attention => "attention",
            FeedLevel::Error => "error",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedEvent {
    pub seq: u64,
    pub at: String,
    pub level: FeedLevel,
    pub kind: String,
    pub summary: String,
    #[serde(default)]
    pub item_id: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageTotals {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub estimated_cost_usd: f64,
    #[serde(default)]
    pub by_agent: BTreeMap<String, TokenUsage>,
    #[serde(default)]
    pub by_provider: BTreeMap<String, TokenUsage>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusCounts {
    pub total: u64,
    pub needs_review: u64,
    pub running: u64,
    pub queued: u64,
    pub failed: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStatus {
    pub workspace: String,
    pub runtime_adapter: String,
    pub healthy: bool,
    pub paused: bool,
    #[serde(default)]
    pub pause_reason: Option<String>,
    #[serde(default)]
    pub allowed_providers: Vec<String>,
    pub counts: StatusCounts,
    #[serde(default)]
    pub gates: Vec<GateRecord>,
    pub usage: UsageTotals,
    pub latest_seq: u64,
    #[serde(default)]
    pub last_poll_at: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMeta {
    pub paused: bool,
    #[serde(default)]
    pub pause_reason: Option<String>,
    #[serde(default)]
    pub last_poll_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEventEnvelope {
    pub seq: u64,
    pub at: String,
    #[serde(rename = "type")]
    pub event_type: String,
    pub payload: Value,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ItemsResponse {
    pub items: Vec<WorkspaceItem>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ItemResponse {
    pub item: WorkspaceItem,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GatesResponse {
    pub gates: Vec<GateRecord>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GateResponse {
    pub gate: GateRecord,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FeedResponse {
    pub events: Vec<FeedEvent>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ApiErrorBody {
    pub error: ApiErrorDetail,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ApiErrorDetail {
    pub code: String,
    pub message: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deserializes_core_workspace_status_and_item_shapes() {
        let status_json = r#"{
            "workspace": "demo",
            "runtimeAdapter": "cloudflare-do",
            "healthy": true,
            "paused": false,
            "allowedProviders": ["anthropic", "openai"],
            "counts": { "total": 2, "needsReview": 1, "running": 0, "queued": 0, "failed": 1 },
            "gates": [{
                "scope": "acme/app",
                "action": "post_review",
                "mode": "shadow",
                "holder": { "kind": "human", "id": "operator" },
                "consecutiveApprovals": 3,
                "updatedAt": "2026-12-05T16:00:00Z",
                "updatedBy": "operator",
                "reason": "default shadow mode"
            }],
            "usage": {
                "inputTokens": 1200,
                "outputTokens": 450,
                "estimatedCostUsd": 0.012,
                "byAgent": {
                    "reviewer": { "inputTokens": 1200, "outputTokens": 450, "estimatedCostUsd": 0.012 }
                },
                "byProvider": {
                    "anthropic": { "inputTokens": 1200, "outputTokens": 450, "estimatedCostUsd": 0.012 }
                }
            },
            "latestSeq": 7,
            "lastPollAt": "2026-12-05T16:05:00Z",
            "updatedAt": "2026-12-05T16:05:01Z"
        }"#;
        let status: WorkspaceStatus = serde_json::from_str(status_json).unwrap();
        assert_eq!(status.workspace, "demo");
        assert_eq!(status.runtime_adapter, "cloudflare-do");
        assert_eq!(status.counts.needs_review, 1);
        assert_eq!(status.gates.len(), 1);
        assert_eq!(status.gates[0].holder.display(), "human:operator");
        assert_eq!(status.usage.by_agent["reviewer"].input_tokens, 1200);

        let item_json = r#"{
            "id": "acme/app#42@deadbeef",
            "kind": "pr-review",
            "title": "PR #42: Refactor router",
            "state": "needs_review",
            "sourceUrl": "https://github.com/acme/app/pull/42",
            "vaultPath": "drafts/acme-app-42.md",
            "draftMarkdown": "---\ntags: [review]\n---\n# Looks good\n",
            "proposedAction": {
                "scope": "acme/app",
                "action": "post_review",
                "summary": "Post review comment",
                "payload": { "pr": 42 },
                "executed": false,
                "shadowReason": "gate is in shadow mode (default)"
            },
            "agentName": "reviewer",
            "model": { "provider": "anthropic", "modelId": "claude-sonnet-4-5" },
            "usage": { "inputTokens": 100, "outputTokens": 50, "estimatedCostUsd": 0.002 },
            "createdAt": "2026-12-05T16:00:00Z",
            "updatedAt": "2026-12-05T16:01:00Z"
        }"#;
        let item: WorkspaceItem = serde_json::from_str(item_json).unwrap();
        assert_eq!(item.state, WorkspaceItemState::NeedsReview);
        assert!(!item.proposed_action.unwrap().executed);
    }
}
