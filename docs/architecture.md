# Architecture

`agent-workspace-kit` is structured around one central rule: **workspace logic should not care where it runs, which model vendor answers, or which terminal renders it.**

Durable state, Git-backed Markdown memory, model credentials, tool execution, and operator UIs are separated by small, explicit TypeScript interfaces and a Web-Standard HTTP/SSE seam.

---

## System overview

```mermaid
flowchart TB
    subgraph UI["Operator Surfaces (Stateless Clients)"]
        REX["Rex Host + Rust TUI (OSC 7501 badges, browser splits)"]
        HERDR["Herdr / Plain Terminal (packages/terminal-hooks + Rust TUI)"]
        OPT["Optional 24/7 Chat & Voice (docs/always-on-bots-and-voice.md)"]
    end

    API["HTTP/SSE API Seam — createWorkspaceHandler (/api/*, /api/events, /metrics)"]

    subgraph CORE["packages/core (Zero Node · Zero Pi Durable · Zero Cloudflare)"]
        ENGINE["WorkspaceEngine (Wake Catch-up · Idempotency · Concurrency)"]
        GATES["GateController (Shadow-by-default · Auto-demotion)"]
        AGENTS["Agent Folder Loader (agent.json · AGENTS.md · SKILL.md · ProviderPolicy)"]
        SEAMS["Runtime Seams (DurableStore · VaultStore · ToolEnv · ModelClient)"]
    end

    subgraph LOCAL["adapters/local (Laptop / Workstation)"]
        PIDUR["Pi Durable + SQLite (DurableStore + sleepUntil)"]
        FS["Git / Filesystem Vault (VaultStore) + Local/Sandboxed ToolEnv"]
        POLL["Wake-safe Poller (scripts/poll-prs.sh + lockfile)"]
        PROXY["TCP Loopback Model Proxy (packages/model-proxy: 127.0.0.1 · API Keys · allowedProviders)"]
    end

    subgraph CF["adapters/cloudflare-do (Team Cloud)"]
        DO["Cloudflare Durable Object (Transactional Storage + DO Alarms)"]
        GITAPI["Git API Vault (VaultStore) + HTTP/MCP/Remote ToolEnv"]
        WSEC["Worker Secrets Boundary (API Keys + allowedProviders)"]
    end

    EXT_MODELS["Upstream Model Providers (Anthropic · OpenAI · Bedrock · Ollama)"]
    EXT_APIS["External Systems & Git Forges (Polled Reads · Gated Writes)"]

    REX -->|HTTP + SSE| API
    HERDR -->|HTTP + SSE| API
    OPT -->|HTTP + SSE| API

    API --> ENGINE
    ENGINE --> GATES
    ENGINE --> AGENTS
    ENGINE --> SEAMS

    SEAMS -. local adapter .-> PIDUR
    SEAMS -. local adapter .-> FS
    POLL -->|POST /api/poll| API
    SEAMS -. local adapter .-> PROXY

    SEAMS -. cloudflare adapter .-> DO
    SEAMS -. cloudflare adapter .-> GITAPI
    SEAMS -. cloudflare adapter .-> WSEC

    PROXY -->|HTTPS| EXT_MODELS
    WSEC -->|HTTPS| EXT_MODELS
    LOCAL -. gated live writes .-> EXT_APIS
    CF -. gated live writes .-> EXT_APIS
```

---

## Why durable execution is an abstraction

Agent workflows span seconds to days: a PR arrives, a review runs, a laptop goes to sleep mid-cycle, or a team waits until morning to approve a proposed action. Durable execution solves crash recovery, idempotency, and scheduled wakeups — **but no team should have to rewrite its workspace workflows when moving from a laptop to Cloudflare (or another orchestrator).**

`packages/core` defines four minimal host seams in `packages/core/src/runtime.ts`:

| Seam | Methods | What it abstracts |
| --- | --- | --- |
| **`DurableStore`** | `get`, `put`, `delete`, `list`, `claimIdempotencyKey`, `scheduleWakeup`, `listWakeups`, `clearWakeup` | Atomic workspace state, deduplicated admission keys, and persistent timers (`sleepUntil` in Pi Durable; `ctx.storage.setAlarm()` in Cloudflare DO; in-memory `InMemoryDurableStore` in unit tests). |
| **`VaultStore`** | `readFile`, `writeFile`, `listFiles` | Git-backed Markdown memory (agent definitions, skills, and generated review drafts) with `normalizeVaultPath()` preventing `..` root escapes. Backed by a local Git checkout on laptops or Git HTTP APIs on Cloudflare. |
| **`ToolEnv`** | `listTools`, `invokeTool` | Capability boundary for tool calls (`ToolInvocationResult` with optional `usage`). Core workflows never assume local `bash` or a local filesystem — local hosts can plug in shell/sandboxed execution, while cloud hosts plug in HTTP, MCP, or remote container tools. |
| **`ModelClient`** | `complete(ModelCompletionRequest)` | Proxied model completion seam returning text, resolved `ModelRef`, and `TokenUsage`. Always routes through a credential boundary (`packages/model-proxy` on TCP loopback `127.0.0.1` locally or Worker secrets on Cloudflare) with `redirect: "manual"` and `3xx` refusal. |

### Pi (`pi-ai` / Pi Durable) as the default reference harness — without lock-in

For `adapters/local`, **Pi (`pi-ai` / Pi Durable)** is the default reference harness because:

- Pi Durable models work as explicit crash-resilient task phases backed by SQLite (`openNodeSqliteStorage`), with atomic commits and built-in `sleepUntil` timers.
- `pi-ai` resolves `{ provider, modelId }` cleanly across major commercial and self-hosted model providers.

At the same time, `packages/core/test/boundary.test.ts` fails CI/tests if **any** file in `packages/core/src` imports `node:*`, `@earendil-works/*`, `cloudflare:*`, or reads `process.env` / `process.cwd`. Because the core stays strictly runtime-neutral:

- `adapters/cloudflare-do` runs natively on Cloudflare Workers + Durable Objects without bundling Pi Durable or Node polyfills.
- Teams running another orchestrator (Temporal, Postgres-backed workers, or an internal enterprise runner) only need to implement those four interfaces and mount `createWorkspaceHandler`.

---

## Agent folders as plain Git-tracked data

Every agent in a workspace lives in the vault as plain, reviewable files rather than hidden database rows or hardcoded TypeScript constants:

```text
agents/<agent-name>/
├── agent.json
├── AGENTS.md
└── skills/
    ├── <skill-a>/
    │   └── SKILL.md
    └── <skill-b>/
        └── SKILL.md
```

### Manifest schema (`agent.json`)

Loaded by `loadAgentFolder(vault, agentDir, policy)` in `packages/core/src/agent-folder.ts`:

```json
{
  "name": "pr-reviewer",
  "description": "Reviews incoming pull requests in shadow mode",
  "model": {
    "provider": "anthropic",
    "modelId": "claude-sonnet-4-5"
  },
  "thinkingLevel": "medium",
  "tools": ["read_pr"],
  "maxTurns": 8
}
```

- `AGENTS.md` supplies the agent's base instructions (required and non-empty).
- Each `skills/<skill>/SKILL.md` file supports optional YAML frontmatter (`name`, `description`) plus Markdown guidance injected into the agent's system prompt.
- `thinkingLevel` is validated against `"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"` (default `"medium"`), `parseAgentSettings` validates optional `agent.json` overrides, `renderAgentInstructions` formats skills as `<skill name="...">` sections, and `maxTurns` defaults to `12`.

### Code-enforced `allowedProviders`

Different teams and contracts permit different model vendors (for example, Bedrock-only, Anthropic-only, Azure OpenAI-only, or local Ollama-only). `ProviderPolicy` enforces this deterministically in code:

```ts
export interface ProviderPolicy {
  readonly allowedProviders: readonly string[];
  readonly deniedProviders?: readonly string[];
}
```

- An empty `allowedProviders` array **fails closed** and refuses every model call.
- `deniedProviders` always takes precedence over `allowedProviders`.
- `assertProviderAllowed(model, policy)` throws `ProviderPolicyError` **both** when loading `agent.json` and before dispatching any model request — and the same allowlist is enforced independently at the credential boundary (`packages/model-proxy` locally or the Worker secret boundary on Cloudflare).

Editing an agent's prompt, adding a skill, or swapping its model is a standard Git pull request, while contract provider boundaries remain enforced in code.

---

## Shadow-mode write gates & automatic demotion

Autonomy is earned incrementally, per `(scope, action)` pair (for example, `scope: "acme/widgets"`, `action: "post_review"`).

`GateController` (`packages/core/src/gates.ts`) persists a `GateRecord` in `DurableStore` under `gate:<scope>:<action>` with three modes:

| Mode | External write executed? | Behavior |
| --- | --- | --- |
| **`shadow` (default)** | **No** | Agent completes analysis, saves its Markdown draft to `drafts/<slug>.md` in the vault, and records `ProposedExternalAction` with `executed: false` and `shadowReason`. |
| **`live`** | **Yes** | `WorkspaceEngine` invokes the host adapter's `executeLiveAction(scope, action, payload)` and marks `executed: true`. |
| **`paused`** | **No** | External write is blocked with the operator's pause reason (useful during incidents or contract freezes). |

### Lifecycle & safety invariant

1. **Every new `(scope, action)` starts in `shadow` mode.** No operator action is required to stay safe by default.
2. **Humans inspect drafts and submit verdicts** via `POST /api/items/:id/verdict` (`"approve"`, `"reject"`, or `"clear"`).
   - `"approve"` transitions the item to `"approved"` and increments the gate's `consecutiveApprovals` counter.
   - `"clear"` resets the item back to `"needs_review"` without altering gate mode.
3. **Explicit promotion only:** Once the team trusts an agent's output quality, an operator explicitly sets the gate to `"live"` via `POST /api/gates/:scope/:action` with an audit `reason` and optional `GateHolder` (`human` or `agent`).
4. **Automatic demotion on rejection:** Whenever an operator submits a `"reject"` verdict on an item carrying a `proposedAction`, `GateController.recordVerdict()` **automatically demotes a `"live"` gate back to `"shadow"`** and resets `consecutiveApprovals` to `0`. Trust is gained deliberately and revoked immediately on a bad proposal.
5. **Eval evidence is advisory:** `GateController.recordEvalSummary()` attaches a compact eval summary (`toGateEvalSummary`) to a gate as `lastEval` but always keeps its current mode, so a passing eval never promotes `shadow` to `live`.

### Paired eval harness

`packages/core/src/eval.ts` (`runEvalSuite`, `parseEvalSuite`, `evaluateOutput`, `compareEvalRuns`) runs a frozen suite of cases against an agent folder with the same `buildAgentSystemPrompt` that `WorkspaceEngine` uses, grades outputs with deterministic checks, and decides `keep` or `discard` against a baseline with a preregistered rule (any dev or holdout regression discards). It only reads the vault and never touches `DurableStore` or `GateController`. The `agent-workspace` CLI in `adapters/local` wraps it for agents' inner loop with read-only and isolated-eval commands only; see [`docs/evals-and-agent-cli.md`](evals-and-agent-cli.md).

---

## Sleep/wake catch-up design

Laptops close for the night or weekend; cloud pollers occasionally recover from upstream API outages. Without explicit catch-up controls, waking up triggers duplicate runs, rate-limit cascades, and runaway token spend.

`agent-workspace-kit` layers four safeguards across polling scripts and `WorkspaceEngine`:

1. **Deterministic idempotency keys:** Each incoming work item carries a stable `id` tied to the exact immutable revision being evaluated — for example `acme/widgets#42@9f3a1c2d`. Before admitting an item, `admitPolledBatch()` checks both existing `item:<id>` records and atomically claims `admit:<id>` via `DurableStore.claimIdempotencyKey()`. Re-polling the same open PR or commit SHA is a zero-cost duplicate skip (`duplicateCount`).
2. **Poller lockfile & validated ingestion (`scripts/poll-prs.sh` + `POST /api/poll`):** Local cron/launchd schedules acquire an exclusive atomic lock directory before querying Git hosting APIs or calling `POST /api/poll`, so overlapping wake triggers exit cleanly instead of racing. Untrusted PR metadata is wrapped in `<untrusted_pr_metadata>` prompt framing, and `POST /api/poll` enforces strict item schema & `http(s)` `sourceUrl` validation alongside a 2 MiB request body cap.
3. **Bounded per-cycle admission (`maxAdmitPerCycle`, default `5`):** If 30 new PRs landed while your laptop was asleep, `admitPolledBatch()` admits at most `maxAdmitPerCycle` items in that poll cycle and reports the remainder in `deferredCount` (plus an `"attention"` feed entry). Subsequent poll cycles naturally pick up the rest once duplicates are skipped.
4. **Bounded execution (`maxConcurrency`, default `2`) + global pause (`POST /api/pause`):** `processQueued()` drains at most `maxConcurrency` queued items in parallel. Setting `paused: true` halts both new admissions and queue draining cleanly until an operator resumes.

---

## Stateless operator TUI & HTTP/SSE contract

`createWorkspaceHandler` (`packages/core/src/http-api.ts`) implements a Web-Standard `Request -> Response` router that mounts directly inside Node's HTTP server (`adapters/local`) or Cloudflare's `fetch()` handler (`adapters/cloudflare-do`).

- **Zero UI coupling:** Background polling, durable storage, and gate enforcement never depend on any TUI or terminal session staying open.
- **Live updates over SSE:** `GET /api/events` streams an immediate `status.updated` snapshot followed by ordered `WorkspaceEventEnvelope` messages (`item.updated`, `gate.updated`, `feed.appended`, `status.updated`) with monotonic `seq` IDs.
- **Metrics & usage attribution:** `WorkspaceEngine.status()` aggregates `inputTokens`, `outputTokens`, and `estimatedCostUsd` globally, `byAgent`, and `byProvider`, and `GET /metrics` exposes Prometheus gauges and counters (`agent_workspace_up`, `agent_workspace_paused`, `agent_workspace_items_total`, `agent_workspace_tokens_total`).
- **Transport & credential hygiene:** `adapters/local` binds its HTTP/SSE server to `127.0.0.1` by default or a `0600` Unix domain socket (`--socket`), and starts `packages/model-proxy` in-process on TCP loopback (`127.0.0.1`) by default (for OS-process or host-VM memory isolation, run `packages/model-proxy` as a standalone host process outside a VM). `adapters/cloudflare-do` ships fail-closed constant-time Bearer `OPERATOR_TOKEN` authentication (HTTP `503` when unset), with Cloudflare Access JWT validation available as an optional external Zero Trust layer in front of the Worker.
- **Rex-first ergonomics, portable everywhere:** Running `workspace-tui` inside a dedicated Rex host (`scripts/workspace-rex-host.sh`) adds sidebar host separation, native macOS notifications and Dock badges via **OSC 7501 Program Activity**, and side-by-side web views via `terminal-browser` splits — while `packages/terminal-hooks` lets the exact same TUI binary run seamlessly in Herdr, Ghostty, tmux, or any plain terminal. Both `workspace-tui` and `scripts/workspace-rex-host.sh` accept bearer tokens via `WORKSPACE_API_TOKEN` or `--token-file <path>` (staging a `0600` token file rather than placing secrets in process `argv` or Rex metadata), and `workspace-tui` strips terminal control characters and Unicode BiDi overrides from all untrusted rendered strings.

---

## Agent Tabs: one seeded conversation per work item

Agent Tabs give an operator one ready-to-use coding-agent conversation per work item (a pull request to review, a meeting to prepare for, a returned document), each in its own terminal tab, already holding a Markdown briefing.

- **Sibling Rex session.** Tabs open in a dedicated session (for example `Agent Tabs`) on the same Rex server as the workspace TUI session, so the TUI's own tabs are never touched. `kit-ui`'s `Launcher::focus_tab_in_session` / `new_command_tab_in_session` let a TUI hotkey focus or open a tab there.
- **Zero-token briefing seeding.** The built-in Pi adapter writes a Pi v3 session `.jsonl` whose only conversation entry is a displayed `custom_message` holding the briefing, then opens it with `pi --session <file>` (setting `PI_REX_NO_RENAME=1` so pane-renaming extensions leave the tab label intact). The briefing is on screen immediately; no model call happens until the operator types.
- **Pure planner, thin host runner.** `reconcileAgentTabs` (`@agent-workspace-kit/core`) is a deterministic function of the previous state, the current candidates, the live windows, the live server instance ID, and per-tab interaction observations. It returns ordered actions (`spawn`, `resume`, `refresh_briefing`, `retire`, `mark_dismissed`, `noop`) plus the next state. `reconcileWorkspaceAgentTabs` / `openWorkspaceAgentTab` (`@agent-workspace-kit/terminal-hooks`) perform those actions through a structured Rex JSON client (`--autostart=false`, optional `-S <server>`) and persist `state.json`, briefings, and seeded sessions atomically in a private `0700` directory.
- **Pluggable harness.** A `HarnessAdapter` (`prepareLaunch`, `resumeCommand`, optional `discoverSessionRef`, `inspectInteraction`) is the only harness-specific code. `createPiHarnessAdapter()` ships in the box; another harness needs one small adapter.
- **Restart recovery.** `scripts/workspace-rex-host.sh` runs its server with `--restore=false`. When the recorded server instance ID (or sibling session ID) changes, the planner treats missing windows as a restart, not as the operator closing them, and resumes every active conversation from its recorded session file. `--agent-tabs-hook <CMD>` / `AGENT_TABS_RECONCILE_CMD` runs the workspace's reconcile command detached and non-fatally at the end of bootstrap so this happens as soon as the host comes back.
- **Manual close is remembered.** Within one server instance, a tab whose window disappeared is marked `dismissed` for its revision and is not reopened until the item arrives with a different `revision` (or the operator opens it explicitly).
- **Fail-closed retirement.** Expired (or explicitly retired) tabs are closed only when the harness reports them `untouched`. `interacted`, `unknown` (missing or malformed transcript), or unobserved tabs stay open. A new revision likewise replaces only an untouched tab; an interacted conversation is never disturbed.

---

## Host architecture tradeoff comparison

Use this matrix to pick the right deployment topology for your team or contract:

| Dimension | Local Laptop (`adapters/local`, user-space Nix) | Always-On Sandboxed VM Host + Host Proxies (24/7) | Cloudflare Workers + Durable Objects (`adapters/cloudflare-do`) |
| --- | --- | --- | --- |
| **Durable state & timers** | Pi Durable + local SQLite + `scripts/poll-prs.sh` | Pi Durable + SQLite inside VM + continuous service loop | Native DO transactional storage + DO Alarms |
| **Availability** | Runs while laptop is awake; wake-safe catch-up on lid open | 24/7 continuous background execution | 24/7 serverless edge availability; scales to zero when idle |
| **Tool execution & filesystem** | Local repo/CLI tools under your user account (keep untrusted PR workflows read-only/API-only) | Full isolated Linux VM (`bash`, `git`, builds, tests) with egress proxy + scoped host proxies | No local shell/disk in DO isolate; uses HTTP/MCP APIs or remote Sandbox/Container `ToolEnv` |
| **Model credentials** | In-process TCP loopback `packages/model-proxy` (`127.0.0.1`) by default — keeps keys out of prompts, vault drafts, TUI state, and child processes (run standalone outside a VM for OS-process isolation); `redirect: "manual"` + `3xx` refusal | Standalone host-side `packages/model-proxy` outside VM; guest VM receives zero raw keys | Worker secrets (`wrangler secret put`) inside trusted DO boundary; `redirect: "manual"` + `3xx` refusal on outbound model & vault clients |
| **Model transports supported** | HTTP API providers, local Ollama, or local CLI-backed harnesses | HTTP API providers, local GPU/Ollama, or host-proxied providers | HTTP model providers only (API keys or external enterprise proxy) |
| **Multi-user team access** | Single developer (`127.0.0.1` or `0600` Unix socket `--socket` + local `unix://` Rex host) | Small team over private mesh VPN (e.g., Tailscale identity + remote Rex host / chat / voice) | Team-wide over HTTPS (`--api-url https://<worker>`) with fail-closed Bearer `OPERATOR_TOKEN` (plus optional Cloudflare Access Zero Trust layer in front of the Worker) |
| **Shared kit consumption** | Uses `@agent-workspace-kit/core`, `packages/model-proxy`, `adapters/local`, and `kit-ui` directly | Uses `@agent-workspace-kit/core` (agent-folder parser, `ProviderPolicy`, gate model) + `kit-ui` (Rex launcher, Markdown, OSC 7501, sanitization) on top of native Pi Durable + VMs + domain TUIs | Uses `@agent-workspace-kit/core` + `adapters/cloudflare-do` alongside the local `kit-ui` / `workspace-tui` client |
| **Security isolation** | In-process credential separation & code-enforced write gates; **no OS/process memory sandbox** for local tools | Strong VM + OS-process credential isolation + network egress + host-proxy boundary (safe for autonomous untrusted code builds/tests) | V8 isolate boundary; fail-closed `OPERATOR_TOKEN` auth; no host filesystem or local shell to leak |
| **Operational overhead** | Lowest (`nix develop`, zero root/admin setup) | Highest (VM lifecycle, host proxies, monitoring, backups) | Low (single `wrangler deploy`, zero servers to patch) |
| **Best fit** | Individual engineers trying the pattern on a work MacBook Pro | Power users & teams running 24/7 code-executing agents, chat bots, and voice | Distributed teams wanting shared PR/API workspaces without managing a box |

For teams choosing an always-on 24/7 host and wanting conversational chat or phone/browser voice alongside Rex, see [`docs/always-on-bots-and-voice.md`](docs/always-on-bots-and-voice.md). For the full security analysis of each column above, see [`docs/security.md`](docs/security.md).
