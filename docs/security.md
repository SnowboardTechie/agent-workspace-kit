# Security & Threat Model

`agent-workspace-kit` follows one rule for security architecture: **real safety comes from process, network, credential, and code-enforced boundaries — never from prompt instructions.**

A short tool list improves agent focus, quality, and token cost, but it is **not** a security boundary. Where untrusted content or external writes are involved, containment must live in the runtime boundary (a model proxy, a write gate, a V8 isolate, or an isolated VM + egress proxy).

---

## Trust-boundary comparison across deployment modes

Choose a deployment mode whose actual isolation boundary matches the risk of the tools you enable:

| Security property | User-space Laptop (`adapters/local`) | Sandboxed VM + Host Proxies (24/7 host) | Cloudflare Durable Objects (`adapters/cloudflare-do`) |
| --- | --- | --- | --- |
| **Model API credential boundary** | **In-process proxy by default.** `agent-workspace-local` auto-starts `packages/model-proxy` in-process on TCP loopback (`127.0.0.1`), sharing the Node process memory space while excluding API keys from child processes (such as `git`), agent prompts, vault drafts, and TUI state. | **OS / VM isolated.** Real keys stay in a standalone host-side `packages/model-proxy` process outside the guest VM; the VM receives only an opaque scoped grant (`awk_grant_...`) and zero raw keys. | **Worker secret boundary.** Upstream provider keys stay in Cloudflare Worker secrets (`wrangler secret put`) inside the trusted Worker/DO V8 isolate, redacted from errors and excluded from vault/tool outputs. |
| **Provider allowlist (`allowedProviders`)** | **Enforced in code** in `packages/core` (`assertProviderAllowed`) and independently in `packages/model-proxy`. | **Enforced in code** in `packages/core` and on the standalone host model proxy (cannot be bypassed from inside the guest VM). | **Enforced in code** in `packages/core` and inside `CloudflareBoundaryModelClient` before any secret lookup or outbound `fetch`. |
| **Outbound redirect protection** | **Enforced in code.** `packages/model-proxy` sets `redirect: "manual"` and refuses all `3xx` upstream responses so API keys are never forwarded across redirects. | **Enforced in code** in host `packages/model-proxy` (`redirect: "manual"` + `3xx` refusal) plus host egress allowlist. | **Enforced in code.** Outbound model and GitHub vault clients set `redirect: "manual"` and refuse `3xx` redirects so API keys and VCS tokens cannot be redirected. |
| **External write protection** | **Enforced in code.** `GateController` defaults every `(scope, action)` to `shadow` mode and auto-demotes `live` → `shadow` on any `reject` verdict. | **Enforced in code** in `GateController` plus write-permission host proxies outside the VM. | **Enforced in code** in `GateController` inside the Durable Object before any outbound write API call. |
| **Local filesystem & OS account isolation** | **NOT isolated.** Any local tool command enabled for an agent runs under your laptop user account. | **Isolated.** Guest VM has an ephemeral/scoped workspace disk with zero access to host home directories, SSH keys, or host credentials. | **Isolated.** V8 isolate has no host filesystem and no local shell; only configured HTTP/MCP/remote tools exist. |
| **Outbound network egress filtering** | **Not enforced by kit** (shares the laptop's normal network access). | **Enforced** via host egress proxy / firewall allowlist (blocks arbitrary exfiltration and unauthorized package downloads). | **Scoped to Worker `fetch()`**; outbound requests are explicit code paths in your adapter/tool implementations. |
| **Operator API authentication** | Workspace HTTP/SSE server binds `127.0.0.1` or a `0600` Unix domain socket (`--socket`); `authenticate` defaults to local `"operator"`. (`packages/model-proxy` binds TCP loopback `127.0.0.1` with a constant-time verified Bearer grant.) | Private mesh VPN / mutual identity headers (e.g., WireGuard/Tailscale identity) + CSRF/Origin checks. | **Built-in fail-closed Bearer auth.** Constant-time verification against `OPERATOR_TOKEN` (HTTP `503` when unset, HTTP `401` on bad/missing token; `/metrics` also protected unless `ALLOW_PUBLIC_METRICS="true"`). Cloudflare Access JWT validation is an **optional external Zero Trust layer** you can place in front of the Worker. |
| **Safe for autonomous execution of untrusted code (e.g., fork PR builds/tests)?** | **No.** Keep laptop PR workflows read-only / API-only unless you run tool execution inside a separate container/VM. | **Yes** (inside the VM + egress proxy boundary). | **Only if** code execution is delegated to an isolated remote sandbox/container `ToolEnv`. |

---

## Honest scope of user-space laptop mode

Many engineers start with `adapters/local` on a work MacBook Pro or Linux laptop because it requires zero root privileges, zero hypervisor setup, and zero system firewall edits. Be clear-eyed about what that mode **does** and **does not** protect:

### What IS enforced in user-space laptop mode

1. **Structured credential separation via `packages/model-proxy`:** By default, `agent-workspace-local` starts `packages/model-proxy` **in-process** on TCP loopback (`127.0.0.1`, ephemeral or `--proxy-port`) and issues an opaque per-workspace Bearer grant (`awk_grant_...`). Provider API keys are resolved inside the proxy, redacted from error responses, never forwarded across `3xx` redirects (`redirect: "manual"`), excluded from child processes (such as `git` commits), and kept out of agent prompts, vault drafts, API responses, and TUI state.
2. **Loopback or `0600` Unix socket binding for the workspace API:** `adapters/local`'s workspace HTTP/SSE server binds strictly to `127.0.0.1` by default (refusing non-loopback hosts without explicit `allowNonLoopback: true`) or to a `0600` Unix domain socket via `--socket <path>`. Note that `packages/model-proxy` itself binds TCP loopback (`127.0.0.1`) rather than a Unix socket.
3. **Contract provider policy is enforced deterministically:** `ProviderPolicy` (`allowedProviders` and optional `deniedProviders`) fails closed when empty and throws `ProviderPolicyError` both when loading `<agentDir>/agent.json` and before any model completion — and again inside `packages/model-proxy`.
4. **External mutations are blocked by default:** Every `(scope, action)` starts in `shadow` mode. `WorkspaceEngine` writes drafts into the vault (`drafts/<slug>.md`) and records `ProposedExternalAction` with `executed: false` until a human reviews and explicitly promotes the gate. Any `"reject"` verdict automatically demotes a `"live"` gate back to `"shadow"`.
5. **Vault path confinement:** `normalizeVaultPath()` and `FsGitVaultStore` reject `..` traversal, null bytes, `.git` metadata access, symlink escapes outside the vault root, and writes into read-only mounts (such as `agents/`).

### What is NOT isolated without VM sandboxing

1. **In-process Node memory boundary:** Because `agent-workspace-local` runs `packages/model-proxy` in-process by default, both share the same Node.js process memory space. For full OS-process or host-VM memory isolation, run `packages/model-proxy` as a standalone host process outside a sandboxed VM and point the workspace adapter at it via `ModelProxyClient`.
2. **Local tool commands share your OS user account:** If you give a laptop agent a local shell or filesystem tool, that process inherits your user's permissions — including `~/.ssh`, `~/.aws`, `~/.kube`, browser profiles, and other repositories on disk.
3. **No kernel-level egress filtering:** A local tool process can reach any network endpoint your laptop can reach.

**Operational rule for laptop mode:** When polling untrusted repositories or external pull requests on a laptop, keep agents **API-read-only** (fetch diffs/metadata over read-only API calls, synthesize a Markdown review draft in the vault, keep external writes in `shadow` mode). Do **not** run `npm/pnpm install`, `pytest`, `cargo test`, or arbitrary build scripts from untrusted branches under your laptop user account — move code-executing agents to a **Sandboxed VM + Host Proxies** or an isolated remote sandbox `ToolEnv`.

---

## Untrusted-content, prompt-injection & TUI defenses

Pull request titles, branch names, commit messages, diffs, issue descriptions, and external webhook payloads are **untrusted attacker-controlled data**. Assume malicious inputs can attempt prompt injection, terminal escape injection, shell injection, URL scheme abuse, or secret exfiltration.

`agent-workspace-kit` layers the following controls across pollers, the HTTP/SSE API, outbound clients, and the Rust TUI:

1. **Strict instruction vs. data separation with `<untrusted_pr_metadata>` framing:**
   - Trusted agent instructions live exclusively in Git-reviewed `AGENTS.md` and `skills/*/SKILL.md`.
   - External PR/API metadata enters strictly through `IncomingWorkItem.promptInput` wrapped in `<untrusted_pr_metadata>` delimiters — never concatenated into `AGENTS.md`, `agent.json`, or `SKILL.md`.
2. **Zero shell interpolation of untrusted metadata:**
   - In polling scripts (`scripts/poll-prs.sh`) and local tools, JSON payloads are constructed with `jq` and passed as quoted arguments — never interpolated into `sh -c`, `eval`, or unquoted shell variables.
3. **`POST /api/poll` schema & URL validation + 2 MiB request body cap:**
   - `createWorkspaceHandler` validates incoming `POST /api/poll` batches (`items` array structure, required field types/lengths, and `sourceUrl` scheme validation allowing only `http://` / `https://` and rejecting dangerous schemes such as `javascript:`, `file:`, or `data:`) and enforces a **2 MiB** request body cap (matching `packages/model-proxy`'s 2 MiB body cap) to guard against malformed input and memory exhaustion.
4. **Outbound `redirect: "manual"` + `3xx` refusal:**
   - Both `packages/model-proxy` and `adapters/cloudflare-do` (`CloudflareBoundaryModelClient` and `GitHubApiVaultStore`) issue outbound HTTP requests with `redirect: "manual"` and explicitly refuse any `3xx` response so upstream redirects can never carry provider API keys or VCS tokens to another origin.
5. **BiDi and control-character sanitization in the Rust TUI (`tui/`):**
   - Before rendering remote strings (PR titles, subtitles, draft Markdown, feed entries, error messages) in `ratatui`, `workspace-tui` strips/sanitizes ANSI/CSI/OSC escape sequences, C0/C1 control characters, and Unicode bidirectional override characters (such as RLO/LRO/LRI/RLI/FSI/PDF/PDI) to prevent terminal escape injection and Trojan Source spoofing.
6. **Never let untrusted model output alter policy or gates — keep `shadow` mode as your blast-radius ceiling:**
   - `ProviderPolicy` (`allowedProviders`, `deniedProviders`), `GateController` modes (`shadow` / `live` / `paused`), and `POST /api/pause` are operator-only controls. Never expose a tool that lets an agent promote its own write gate or modify `agent.json` without human review.
   - Even if prompt injection coerces an agent into drafting an abusive comment or bogus approval, `shadow` mode prevents any external API mutation. The tainted draft stops in the vault (`state: "needs_review"`) where an operator clicks `reject` and automatically demotes any `live` gate back to `shadow`.
7. **Pin repositories, bound catch-up rates, and scope `/metrics`:**
   - Configure pollers with an explicit repository allowlist and bound fetched diff sizes alongside `maxAdmitPerCycle`, `maxConcurrency`, and `maxTurns`.
   - `GET /metrics` exposes only aggregate numeric gauges/counters (`agent_workspace_up`, `agent_workspace_paused`, item counts by state, input/output token totals) — never PR titles, file paths, drafts, or credentials. On `adapters/local`, `/metrics` is open on loopback/Unix socket for local probes; on `adapters/cloudflare-do`, `/metrics` requires `OPERATOR_TOKEN` by default unless `ALLOW_PUBLIC_METRICS="true"` is explicitly configured.

---

## Authentication & transport hardening

- **Laptop (`adapters/local`):**
  - `packages/model-proxy` binds strictly to TCP loopback (`127.0.0.1`, ephemeral or `--proxy-port`) and refuses non-loopback hosts unless `allowNonLoopback: true` is explicitly passed in code; every completion request requires a constant-time verified Bearer grant (`awk_grant_...`).
  - The workspace HTTP/SSE server binds `127.0.0.1` by default — or a `0600` Unix domain socket via `--socket <path>` — and refuses non-loopback binds without explicit opt-in.
  - Run Rex on a local `unix://` socket (`scripts/workspace-rex-host.sh`) inside a `0700` state directory; no TLS certificate or open TCP port is required.
- **Operator CLI & Rex token handoff (`workspace-tui` & `scripts/workspace-rex-host.sh`):**
  - Supply API bearer tokens via `WORKSPACE_API_TOKEN` in the environment or `--token-file <path>` (mode `0600`; `*.token` is gitignored). **Never** pass secret tokens via `--token` in process `argv`, where they leak to `ps` and shell history.
  - `scripts/workspace-rex-host.sh` passes tokens to spawned `workspace-tui` tabs via a `0600` token file inside its `0700` state directory so raw tokens never appear in process `argv` or Rex session metadata.
- **Cloudflare Durable Objects (`adapters/cloudflare-do`):**
  - Ships with built-in **fail-closed** constant-time Bearer authentication against `OPERATOR_TOKEN` (`wrangler secret put OPERATOR_TOKEN`). When `OPERATOR_TOKEN` is unset (and `ALLOW_UNAUTHENTICATED_DEV` is not `"true"`), the Worker refuses requests with **HTTP `503`** (`auth-not-configured`); missing or invalid tokens return **HTTP `401`**.
  - **Optional Cloudflare Access Zero Trust layer:** Cloudflare Access JWT validation is **not** built into the default Worker. For multi-user SSO, per-operator identity attribution, and Zero Trust device posture checks, place Cloudflare Access in front of your Worker route (or add JWT verification in an `authenticate` hook) in addition to `OPERATOR_TOKEN`.
  - Never commit `adapters/cloudflare-do/wrangler.toml`, `.dev.vars*`, or `*.token` files (all are listed in `.gitignore` while `wrangler.toml.example` stays tracked). Keep all secrets exclusively in `wrangler secret put` (or local `.dev.vars` for `wrangler dev`).
- **Always-on private hosts (24/7):**
  - Run `packages/model-proxy` as a standalone host process outside the sandboxed guest VM, and terminate remote TUI and API access over a private mesh VPN (e.g., WireGuard / Tailscale with verified peer identity) rather than exposing ports directly to the public internet.

---

## Accepted residual tradeoffs

No single deployment mode eliminates every risk without operational cost. Review and accept the residual tradeoffs for your chosen mode before deploying:

| Risk area | User-Space Laptop (`adapters/local`) | Sandboxed VM + Host Proxies (24/7) | Cloudflare DO (`adapters/cloudflare-do`) |
| --- | --- | --- | --- |
| **Credential & memory isolation** | `model-proxy` runs in-process by default (shared Node memory with the workspace server) and listens on TCP loopback `127.0.0.1` (reachable by same-host processes with a valid grant, or same-UID debugging tools). Accepted for single-developer read-only laptops; upgrade to standalone host `model-proxy` + VM for OS memory isolation. | Strong OS-process and VM memory isolation between untrusted agents and host keys. Residual risk moves to host-proxy policy correctness, hypervisor/kernel updates, and grant lifecycle management. | Secrets live in the Worker/DO V8 isolate alongside `WorkspaceEngine` (no local shell/subprocesses exist inside the isolate). Residual risk is custom adapter/tool code inside the Worker and reliance on Cloudflare's V8 isolate boundary. |
| **Filesystem & tool execution** | Zero OS sandbox: any enabled local shell/CLI tool inherits the developer's full OS user account and laptop network. Accepted only when workflows stay API-read-only + `shadow` mode. | Isolated ephemeral/scoped guest disk protects host files and keys; accepted tradeoff is higher operational burden (VM image lifecycle, backups, host monitoring). | No local disk or shell at all; cannot run local builds, tests, or CLI tools directly without delegating to an external sandbox/container `ToolEnv`. |
| **Operator authentication & attribution** | Local single-operator trust (`authenticate` defaults to `"operator"`); any same-user local process can reach `127.0.0.1:8787` (tighten local access with `--socket <path>` `0600` Unix socket). No built-in multi-user RBAC. | Depends on operator-configured mesh VPN (WireGuard/Tailscale) and reverse-proxy identity headers; misconfigured proxy trust boundaries weaken attribution. | Default ships a single shared Bearer `OPERATOR_TOKEN` (fail-closed `503` when unset). Shared tokens do not distinguish individual team members on their own — add Cloudflare Access (external Zero Trust layer) or custom JWT auth for per-user attribution. |
| **Prompt injection on untrusted inputs** | `<untrusted_pr_metadata>` framing, `POST /api/poll` schema/URL validation, and TUI BiDi/control-char sanitization shrink the attack surface, but cannot guarantee an LLM ignores injected text. Accepted via mandatory `shadow` write gates and human review before external writes. | Same LLM prompt-injection residual risk, bounded by `shadow` write gates plus VM + egress containment if code tools run. | Same LLM prompt-injection residual risk, bounded by `shadow` write gates and the lack of local shell/filesystem inside the isolate. |
| **Network egress & availability** | No kernel egress filtering; pauses while laptop sleeps (mitigated by poller lockfiles and wake catch-up caps). | Full 24/7 availability and strict egress allowlist, traded for managing host uptime, updates, and alerting. | Outbound calls are limited to explicit Worker `fetch()` paths with `redirect: "manual"` + `3xx` refusal, but have no arbitrary VPC firewall unless routed through an external gateway; subject to Worker runtime limits and third-party cloud residency. |

---

## Checklist for regulated & enterprise contracts

Before adopting or deploying `agent-workspace-kit` on a regulated, enterprise, or public-sector engagement, verify every box below:

- [ ] **License approval:** Confirm dual-licensed **`MIT OR Apache-2.0`** satisfies legal/procurement policy (choose Apache-2.0 when an explicit patent grant is required).
- [ ] **Approved provider lock:** Set `allowedProviders` strictly to contract-approved providers (`providerPolicy.allowedProviders` in `workspace.json` / comma-separated `ALLOWED_PROVIDERS` env override locally; comma-separated `ALLOWED_PROVIDERS` under `[vars]` on Cloudflare DO) and optionally add explicit `deniedProviders`; confirm empty `allowedProviders` fails closed.
- [ ] **Data residency & retention:** Verify each configured provider endpoint meets contract data-residency, encryption-in-transit, and zero-training / zero-retention terms.
- [ ] **Credential boundary verified:** Confirm zero model API keys, `OPERATOR_TOKEN` values, or VCS write tokens appear in Git history, `wrangler.toml`, agent manifests, shell history, process `argv`, or untrusted subprocess environments (and verify any local `.dev.vars*` or `0600` `*.token` files stay gitignored); verify provider keys exist only in `packages/model-proxy` (standalone host process for VM setups) or Cloudflare Worker secrets (with a rotation schedule) and TUI tokens use `WORKSPACE_API_TOKEN` or a `0600` `--token-file`.
- [ ] **Outbound redirect refusal verified:** Confirm outbound model and vault clients run with `redirect: "manual"` and refuse `3xx` responses.
- [ ] **Shadow mode confirmed on every write scope:** Verify `GET /api/gates` shows all external write actions in `shadow` mode at initial rollout and define who holds authority (`GateHolder`) to promote any gate to `live`.
- [ ] **Untrusted-code execution boundary:** Confirm laptop deployments never run untrusted PR build/test commands under developer user accounts; require an isolated VM + standalone host proxies + egress allowlist (or isolated remote container `ToolEnv`) before enabling autonomous code execution.
- [ ] **Authentication & transport:** Confirm local servers bind to loopback (`127.0.0.1`) or a `0600` Unix socket (`--socket`), Cloudflare Workers have `OPERATOR_TOKEN` set via `wrangler secret put` (and `ALLOW_UNAUTHENTICATED_DEV` unset, plus optional Cloudflare Access in front for team SSO), and 24/7 hosts enforce private mesh VPN identity on all `/api/*` routes.
- [ ] **Input & TUI hygiene verified:** Confirm pollers frame untrusted PR data inside `<untrusted_pr_metadata>`, `POST /api/poll` schema/URL validation + 2 MiB body cap remain active, and operators run the hardened `workspace-tui` with BiDi/control-char sanitization.
- [ ] **Audit trail & cost visibility:** Confirm vault drafts are committed to Git, `FeedEvent` records operator verdicts and gate changes with attribution, and per-agent / per-provider token usage (`GET /api/status` + `GET /metrics`) is monitored against budget alerts.
- [ ] **Clean-room hygiene before sharing forks:** Before publishing any customized workspace template or agent folder outside your contract boundary, scan the repository and Git history for internal hostnames, client repo names, private room IDs, personal usernames, and tokens.
