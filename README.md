# agent-workspace-kit

Composable, durable agent workspaces that run on a developer laptop (MacBook Pro or Linux via a user-space Nix flake) **or** persistently for a team on Cloudflare Durable Objects — without locking your workflows into a single durable runtime, model vendor, or terminal.

## Why this kit exists

Teams adopt AI workflows under different constraints: one engineer wants lightweight background PR reviews on a work MacBook Pro with zero admin privileges; another team wants a shared, always-available workspace hosted in their own Cloudflare account; different contracts approve different model providers and terminal setups.

`agent-workspace-kit` separates those concerns into clean, swappable pieces:

- **Runtime-agnostic core (`packages/core`):** Zero imports of Node built-ins, Pi Durable, or Cloudflare Workers globals. Workflows, shadow-mode write gates, plain-file agent loaders, provider allowlists, and the Web-Standard HTTP/SSE API run identically across every host adapter.
- **Pluggable durable execution:** Uses **Pi (`pi-ai` / Pi Durable) + SQLite** as the default local reference harness (`adapters/local`), and ships a native **Cloudflare Workers + Durable Objects** adapter (`adapters/cloudflare-do`) implementing the exact same contracts — no single-runtime lock-in.
- **Agents as plain Git-tracked files:** Every agent is an `agent.json`, an `AGENTS.md`, and `skills/*/SKILL.md` stored in your workspace vault.
- **Credential separation by default:** Real upstream model API keys never enter agent prompts, vault drafts, TUI state, or child processes (such as `git` commits). On laptops, a TCP loopback `packages/model-proxy` (`127.0.0.1`) holds credentials and enforces `allowedProviders` (in-process by default, or standalone outside a VM for OS-process memory isolation); on Cloudflare, keys stay inside Worker secrets at the trusted boundary. Outbound model/vault HTTP clients set `redirect: "manual"` and refuse `3xx` redirects so credentials are never forwarded across origins.
- **Shadow-mode write gates:** Every external write action defaults to `shadow` mode — agents write Markdown drafts to the vault and record proposed actions for human review without mutating external systems. Any `reject` verdict automatically demotes a `live` gate back to `shadow`.
- **Stateless Rust operator TUI (`tui/`):** One lightweight `workspace-tui` binary speaks the workspace HTTP/SSE API (`--api-url`), whether running locally or on Cloudflare, and sanitizes control characters and Unicode BiDi overrides on all rendered untrusted text. Use it in **Rex** (dedicated workspace host + OSC 7501 attention notifications + side-by-side browser splits), **Herdr**, or any plain terminal (`packages/terminal-hooks`).

---

## Repository layers

| Layer | Path | Purpose |
| --- | --- | --- |
| **Portable core** | [`packages/core`](packages/core) | Zero-Node, zero-Pi-Durable, zero-Cloudflare TypeScript contracts (`DurableStore`, `VaultStore`, `ToolEnv`, `ModelClient`, `GateController`, `WorkspaceEngine`, `createWorkspaceHandler`, and the `eval.ts` paired eval harness `runEvalSuite`). |
| **Model proxy** | [`packages/model-proxy`](packages/model-proxy) | TCP loopback (`127.0.0.1`) credential-isolating proxy enforcing `allowedProviders` / `deniedProviders`, `redirect: "manual"` + 3xx refusal, and secret redaction. |
| **Local host adapter** | [`adapters/local`](adapters/local) | MacBook Pro / Linux host backed by Pi Durable + SQLite, Git/filesystem vault, loopback TCP or `0600` Unix socket (`--socket`) API server, wake-safe polling (`scripts/poll-prs.sh`), and the `agent-workspace` JSON CLI for agents (read-only API queries and isolated evals). Requires no root, `nix-darwin`, firewall edits, or VPN. |
| **Cloudflare DO adapter** | [`adapters/cloudflare-do`](adapters/cloudflare-do) | Native Cloudflare Workers + Durable Objects host using DO transactional storage, DO alarms for scheduled wakeups, fail-closed `OPERATOR_TOKEN` auth, and Worker secrets. |
| **Stateless Rust TUI** | [`tui/`](tui) | Lightweight `ratatui` operator TUI (`workspace-tui`) consuming the workspace HTTP/SSE API (`--api-url`), reading tokens via `WORKSPACE_API_TOKEN` or `--token-file`, emitting OSC 7501 Program Activity updates, and sanitizing BiDi/control characters. |
| **Terminal hooks** | [`packages/terminal-hooks`](packages/terminal-hooks) | Thin launch, attach, and notification hooks making the same TUI work cleanly in **Rex**, **Herdr**, Ghostty, tmux, or any plain terminal, plus the Agent Tabs host runner (Rex JSON client, Pi briefing sessions, pluggable `HarnessAdapter`). |
| **Reference workspace** | [`examples/pr-review-workspace`](examples/pr-review-workspace) | Complete sample workspace with a Markdown vault, plain-file agent folder (`agent.json`, `AGENTS.md`, `skills/*/SKILL.md`), and shadow-mode PR review gates. |

Supporting files:

- `flake.nix` — User-space Nix development shell and packages for macOS (Apple Silicon / Intel) and Linux.
- `scripts/poll-prs.sh` — Lockfile-guarded, idempotent, wake-safe pull-request poller for laptop/workstation schedules.
- `scripts/workspace-rex-host.sh` — Dedicated local `unix://` Rex host launcher (with optional remote transport for always-on hosts).
- `docs/` — Architecture, threat model, and optional always-on bot/voice integration guides.

---

## Quickstart: choose your host

Both deployment paths run the exact same `packages/core` engine, agent folders, shadow-mode gates, HTTP/SSE API, and Rust TUI.

| Dimension | Path 1: Laptop (MacBook Pro / Linux) | Path 2: Team Cloud (Cloudflare Durable Objects) |
| --- | --- | --- |
| **Durable runtime** | Pi Durable + SQLite (`adapters/local`) | Native Cloudflare Durable Objects + Alarms (`adapters/cloudflare-do`) |
| **Secrets boundary** | TCP loopback `packages/model-proxy` (in-process default; standalone outside a VM for OS-process isolation) | Cloudflare Worker secrets (`wrangler secret put OPERATOR_TOKEN` + provider keys) |
| **Polling / wakeups** | `scripts/poll-prs.sh` with lid-close/wake catch-up caps | Durable Object alarms & authenticated `POST /api/poll` |
| **Operator TUI** | Local Rex host (`unix://`), Herdr, or plain terminal (`workspace-tui`) | Exact same local `workspace-tui` pointed at `https://<your-worker>` via `--api-url` + `WORKSPACE_API_TOKEN` or `--token-file` |
| **Privileges needed** | User-space only (no `sudo`, no `nix-darwin`, no VPN) | Your own Cloudflare account (`wrangler`) |

### Path 1: Laptop (MacBook Pro / Linux)

1. **Enter the user-space Nix environment and build** (provides Node 22+, Rust toolchain, and helper tools without modifying system services):

   ```bash
   nix develop
   pnpm install
   pnpm run build
   ```

2. **Configure your BYO model provider policy and credentials:**

   Each workspace declares its default `providerPolicy.allowedProviders` in `workspace.json` (for example, [`examples/pr-review-workspace/workspace.json`](examples/pr-review-workspace/workspace.json) lists `["anthropic", "openai", "ollama"]`). You can override that allowlist at runtime with a comma-separated `ALLOWED_PROVIDERS` environment variable, and provide upstream API keys only for `packages/model-proxy` — never inside agent folders or shell tool environments:

   ```bash
   export ALLOWED_PROVIDERS="anthropic" # optional comma-separated override of workspace.json providerPolicy.allowedProviders
   export ANTHROPIC_API_KEY="sk-ant-..." # resolved by packages/model-proxy only
   ```

   Start the local workspace service from the repository root (starts the TCP loopback `packages/model-proxy` in-process on `127.0.0.1` and binds the workspace HTTP/SSE API on `127.0.0.1:8787`, or pass `--socket <path>` to bind a `0600` Unix domain socket instead):

   ```bash
   node adapters/local/dist/src/cli.js \
     --workspace examples/pr-review-workspace
   ```

3. **Run wake-safe PR polling:**

   Trigger a manual poll or schedule `scripts/poll-prs.sh` via `cron` / `launchd`:

   ```bash
   ./scripts/poll-prs.sh \
     --url http://127.0.0.1:8787 \
     --repo example-org/example-repo
   ```

   `scripts/poll-prs.sh` acquires an atomic lock directory to prevent overlapping runs, wraps untrusted PR metadata in `<untrusted_pr_metadata>` prompt framing, and posts deterministic idempotency keys (`owner/repo#pr@head-sha`) to `POST /api/poll` (which validates item schemas, `http(s)` `sourceUrl` schemes, and a 2 MiB body cap). Even after a weekend lid-close, `WorkspaceEngine` enforces `maxAdmitPerCycle` and `maxConcurrency` so waking your laptop never causes a catch-up storm.

4. **Build and open the stateless Rust TUI (`workspace-tui`) in Rex, Herdr, or any plain terminal:**

   First build the release binary:

   ```bash
   (cd tui && cargo build --release)
   ```

   - **Rex (recommended for dedicated workspace tabs, OSC 7501 notifications, and browser splits):**

     ```bash
     ./scripts/workspace-rex-host.sh start \
       --workspace pr-review \
       --api-url http://127.0.0.1:8787
     ```

     This starts an isolated local `unix://` Rex host for your workspace (zero Tailscale or TLS certs required) and opens `workspace-tui` tabs (`Items`, `Gates`, `Feed`). When connecting to a token-protected API, provide the bearer token via `WORKSPACE_API_TOKEN` in the environment or `--token-file <path>` (never `--token` in `argv`, so secrets stay out of process lists, shell history, and Rex session metadata).

   - **Herdr or any plain terminal (Ghostty, tmux, iTerm2, Alacritty):**

     Launch through [`packages/terminal-hooks`](packages/terminal-hooks) (for portable session/title/attention hooks across Rex, Herdr, and plain shells) or run the built `workspace-tui` binary directly:

     ```bash
     ./tui/target/release/workspace-tui --api-url http://127.0.0.1:8787
     ```

     (For authenticated endpoints, export `WORKSPACE_API_TOKEN` or pass `--token-file <path>`.)

### Path 2: Team Cloud (Cloudflare Durable Objects)

Deploy a persistent, team-accessible workspace to your own Cloudflare account with zero local daemon required.

1. **Create your Wrangler config from the example:**

   ```bash
   cp adapters/cloudflare-do/wrangler.toml.example adapters/cloudflare-do/wrangler.toml
   ```

   Edit `adapters/cloudflare-do/wrangler.toml` (gitignored so local deployment config is never committed) to set your Worker name, Durable Object bindings, and comma-separated `ALLOWED_PROVIDERS` under `[vars]` (for example `ALLOWED_PROVIDERS = "anthropic"` or `ALLOWED_PROVIDERS = "anthropic,openai"` — **not** a JSON array). Never put API keys or operator tokens in `wrangler.toml`.

2. **Configure Worker secrets** (kept inside the trusted Worker/DO boundary):

   ```bash
   cd adapters/cloudflare-do
   npx wrangler secret put OPERATOR_TOKEN      # Required: Worker fails closed with HTTP 503 when unset
   npx wrangler secret put ANTHROPIC_API_KEY   # Or your approved HTTP model provider key
   ```

   `adapters/cloudflare-do/src/worker.ts` verifies `Authorization: Bearer <token>` in constant time against `OPERATOR_TOKEN` and **fails closed with HTTP `503`** whenever `OPERATOR_TOKEN` is unset (unless `ALLOW_UNAUTHENTICATED_DEV="true"` is set for local-only development). `GET /metrics` also requires `OPERATOR_TOKEN` unless `ALLOW_PUBLIC_METRICS="true"` is set in `[vars]`. For multi-person team SSO and per-user identity, place Cloudflare Access in front of the Worker as an optional external Zero Trust layer.

3. **Test locally with `wrangler dev` (Miniflare DO storage + alarms):**

   Create a gitignored `adapters/cloudflare-do/.dev.vars` containing `OPERATOR_TOKEN` and your provider API key, then run:

   ```bash
   npx wrangler dev
   ```

   Verify authenticated `GET /metrics`, `GET /api/status`, `POST /api/poll`, and `GET /api/events` (SSE) locally before deploying.

4. **Deploy to your Cloudflare account:**

   ```bash
   npx wrangler deploy
   ```

5. **Connect the exact same local `workspace-tui` to your remote Worker:**

   Supply your `OPERATOR_TOKEN` via `WORKSPACE_API_TOKEN` in the environment or `--token-file <path>` (mode `0600`; `*.token` is gitignored). **Never pass a secret token via `--token` on the command line.**

   ```bash
   # Option A: pass token via environment variable
   export WORKSPACE_API_TOKEN="<your-operator-token>"

   # In Rex (stages a 0600 token file for tabs; never exposes the token in argv or Rex metadata):
   ./scripts/workspace-rex-host.sh start \
     --workspace pr-review \
     --remote https://<your-worker>.workers.dev

   # Or directly in Herdr / any plain terminal:
   ./tui/target/release/workspace-tui \
     --api-url https://<your-worker>.workers.dev

   # Option B: read token from a 0600 file (recommended for launchd / scripts)
   ./scripts/workspace-rex-host.sh start \
     --workspace pr-review \
     --remote https://<your-worker>.workers.dev \
     --token-file ~/.config/agent-workspace-kit/operator.token

   ./tui/target/release/workspace-tui \
     --api-url https://<your-worker>.workers.dev \
     --token-file ~/.config/agent-workspace-kit/operator.token
   ```

   To address a named workspace Durable Object instead of `DEFAULT_WORKSPACE`, append `/workspaces/<name>` to the Worker URL (for example `https://<your-worker>.workers.dev/workspaces/team-alpha`).

> **Note on Cloudflare providers & tools:** Cloudflare Durable Object isolates do not run local CLI binaries or shell subprocesses. Use HTTP model providers (API keys or an external enterprise model proxy) and HTTP/MCP/remote tools via the `ToolEnv` seam. See [`docs/architecture.md`](docs/architecture.md) for the full host tradeoff table.

---

## Agent Tabs

Agent Tabs open one coding-agent conversation per work item in a sibling Rex session beside the workspace TUI session, each seeded with a Markdown briefing at zero model-token cost:

```ts
import {
  createPiHarnessAdapter,
  createRexTabsClient,
  openWorkspaceAgentTab,
  reconcileWorkspaceAgentTabs,
} from "@agent-workspace-kit/terminal-hooks";

const runner = {
  stateDir: `${process.env.HOME}/.local/state/my-workspace/agent-tabs`, // 0700, host-only
  sessionLabel: "Agent Tabs",
  rex: createRexTabsClient({ server: process.env.REX_SERVER }),
  harness: createPiHarnessAdapter(), // or your own HarnessAdapter
};

// Run on a timer and from the Rex host's --agent-tabs-hook:
await reconcileWorkspaceAgentTabs({
  ...runner,
  candidates: [
    {
      itemId: "pr:42",
      kind: "pr",
      revision: headSha,
      title: "Review PR 42",
      tabLabel: "PR 42",
      briefingMarkdown,
      cwd: repoDir,
      expiresAtMs: mergedAtMs,
    },
  ],
});

// From a TUI hotkey: focus the live tab, or open it now.
await openWorkspaceAgentTab({ ...runner, candidate });
```

The planner (`reconcileAgentTabs` in `@agent-workspace-kit/core`) is pure: it resumes every open conversation after a Rex server restart, remembers tabs the operator closed until the item's `revision` changes, refreshes untouched tabs when a new revision arrives, and retires expired tabs only when they are known to be untouched (interacted or unreadable conversations always stay open). Start the Rex host with `--agent-tabs-hook /path/to/reconcile` (or `AGENT_TABS_RECONCILE_CMD`) to reconcile right after bootstrap. See [Agent Tabs in `docs/architecture.md`](docs/architecture.md#agent-tabs-one-seeded-conversation-per-work-item).

---

## Evals and the `agent-workspace` CLI

`agent-workspace` is a JSON-only CLI for coding agents: read-only workspace queries (`schema`, `status`, `items`, `item`) plus an isolated eval runner. It has no command that promotes a gate or performs a live write; `agent-workspace schema` lists those under `forbiddenActions`.

```bash
cd examples/pr-review-workspace
alias agent-workspace='node ../../adapters/local/dist/src/agent-cli.js'  # built by pnpm install / pnpm run build
agent-workspace eval --workspace . --suite evals/pr-review-suite.json --fixture-model --out /tmp/reviewer-baseline.json
cp -R agents/reviewer agents/reviewer-candidate  # edit to test a change
agent-workspace eval --workspace . --suite evals/pr-review-suite.json --agent-dir agents/reviewer-candidate --baseline /tmp/reviewer-baseline.json --fixture-model
```

Exit `0` means every case passed (or the comparison decided `keep`), `2` means failing cases or `discard`, and `1` is an error. Drop `--fixture-model` to run through the loopback model proxy with real provider keys. See [`docs/evals-and-agent-cli.md`](docs/evals-and-agent-cli.md).

---

## Workspace HTTP/SSE API

Every host adapter mounts `createWorkspaceHandler` from `packages/core` and exposes the same contract:

| Method & Path | Auth | Purpose |
| --- | --- | --- |
| `GET /metrics` | Open on local loopback; requires `OPERATOR_TOKEN` on Cloudflare unless `ALLOW_PUBLIC_METRICS="true"` | Prometheus text metrics (`agent_workspace_up`, `agent_workspace_paused`, item state gauges, token counters). |
| `GET /api/status` | Required | Workspace health, `runtimeAdapter`, `paused` state, `allowedProviders`, item counts, gate list, token/cost totals (`byAgent`, `byProvider`), and `lastPollAt`. |
| `GET /api/items` | Required | List workspace items sorted by `updatedAt` descending. |
| `GET /api/items/:id` | Required | Fetch a single item, including `vaultPath`, `draftMarkdown`, `proposedAction`, `verdict`, and token usage. |
| `POST /api/items/:id/verdict` | Required | Record an operator verdict (`"approve"`, `"reject"`, or `"clear"` + optional `note`). A `"reject"` automatically demotes a `"live"` gate back to `"shadow"`. |
| `GET /api/gates` | Required | List all recorded write-permission gates (`shadow` / `live` / `paused`). |
| `POST /api/gates/:scope/:action` | Required | Set gate mode (`"shadow"`, `"live"`, or `"paused"`) with operator attribution and `reason`. |
| `GET /api/feed[?limit=50]` | Required | Chronological activity feed (bounded up to 250 recent events). |
| `GET /api/events` | Required | Server-Sent Events (`text/event-stream`) emitting initial `status.updated` plus live `item.updated`, `gate.updated`, `feed.appended`, and `status.updated` envelopes. |
| `POST /api/poll` | Required | Admit a polled batch (`{ items, process? }`) with schema & `http(s)` URL validation, 2 MiB body cap, idempotency keys, and wake catch-up caps, optionally draining up to `maxConcurrency`. |
| `POST /api/pause` | Required | Pause or resume admission and processing (`{ paused, reason? }`). |

---

## Running tests & boundary checks

```bash
pnpm run typecheck
pnpm test
cargo test --manifest-path tui/Cargo.toml
```

`packages/core/test/boundary.test.ts` enforces that `packages/core/src` contains **zero** `node:*` imports, **zero** `@earendil-works/*` imports, **zero** `cloudflare:*` imports, and **zero** `process.env` / `process.cwd` accesses.

---

## Documentation

- [**Architecture (`docs/architecture.md`)**](docs/architecture.md) — Layered system diagram, why durable execution is an abstraction, plain-file agent folders, shadow-mode write gates, sleep/wake catch-up mechanics, Agent Tabs, and a local vs. sandboxed VM vs. Cloudflare DO comparison.
- [**Evals & Agent CLI (`docs/evals-and-agent-cli.md`)**](docs/evals-and-agent-cli.md) — Paired eval harness (`eval.ts`), the frozen PR-review suite, the keep/discard rule, and the gate-safe `agent-workspace` JSON CLI.
- [**Security & Threat Model (`docs/security.md`)**](docs/security.md) — Explicit trust-boundary matrix across laptop, sandboxed VM + host proxies, and Cloudflare DO; honest scope of user-space laptop isolation; untrusted PR / prompt-injection defenses; enterprise adoption checklist.
- [**Always-On Bots & Voice (`docs/always-on-bots-and-voice.md`)**](docs/always-on-bots-and-voice.md) — For teams running a 24/7 host: how to layer conversational chat bridges and real-time voice (WebRTC + local STT/TTS) on top of the exact same HTTP/SSE API and vault seam while keeping operational noise in Rex.

---

## License

Dual-licensed under **MIT OR Apache-2.0** at your option:

- [MIT License](LICENSE-MIT)
- [Apache License, Version 2.0](LICENSE-APACHE)

Choosing either license lets enterprise and public-sector teams benefit from Apache-2.0's explicit patent grant while keeping MIT simplicity available for lightweight forks and Rust/TypeScript ecosystems.
