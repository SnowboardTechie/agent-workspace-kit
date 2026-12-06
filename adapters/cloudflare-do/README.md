# `@agent-workspace-kit/adapter-cloudflare-do`

Cloudflare Durable Objects host adapter for `agent-workspace-kit`.

Runs `@agent-workspace-kit/core` natively inside Cloudflare Workers and SQLite-backed Durable Objects with **zero Pi Durable dependency**, **zero Node-only imports**, and **100% HTTP/SSE parity** with the local adapter and the stateless Rust Rex TUI.

## Components

- **`CloudflareDurableStore` (`src/do-store.ts`)** — Implements `DurableStore` directly on Cloudflare's `DurableObjectStorage`:
  - Namespaced KV persistence (`kv:`), atomic `claimIdempotencyKey` via `storage.transaction(...)`, and alarm-backed `scheduleWakeup` / `clearWakeup` (`storage.setAlarm()` / `storage.deleteAlarm()`).
  - Exports lightweight structural interfaces (`DoStorageLike`, `DoStateLike`, `DoNamespaceLike`) compatible with `@cloudflare/workers-types` without heavy dependency lock-in.
- **`KvOverlayVaultStore` & `GitHubApiVaultStore` (`src/git-api-vault.ts`)** — Serverless `VaultStore` implementations with no local filesystem or `git` binary:
  - `KvOverlayVaultStore`: persists agent folders and generated drafts directly in Durable Object storage (with optional seeded templates or read-through base vault).
  - `GitHubApiVaultStore`: reads and writes Markdown notes and agent folders through the GitHub Contents API (`GET`/`PUT /repos/{owner}/{repo}/contents/{path}`) over standard Web `fetch` with strict path-traversal and case-insensitive `.git` segment blocking, `https://`-only `GITHUB_API_BASE_URL`, `redirect: "manual"` with explicit 3xx rejection, 30s request timeouts, 8 MiB response size cap, and secret redaction.
- **`CloudflareBoundaryModelClient` (`src/http-model-client.ts`)** — Implements `ModelClient` inside the Worker/DO trusted secret boundary:
  - Enforces `assertProviderAllowed(req.model, policy)` before any secret lookup or outbound HTTP call.
  - Supports Anthropic Messages API, OpenAI Chat Completions API, Google Gemini API (key passed via `x-goog-api-key` header, never URL query string), and custom OpenAI-compatible/gateway URLs.
  - Enforces `https://`-only upstream base URLs, `redirect: "manual"` with explicit 3xx rejection (never forwarding credentials across redirects), 60s request timeouts, 8 MiB response size cap, omits internal metadata headers on third-party requests by default, and redacts API keys and bearer tokens from every thrown error.
- **`WorkspaceDurableObject` & Worker `fetch` entrypoint (`src/worker.ts`)** —
  - Routes `/workspaces/:name/*` (or bare `/api/*` and `/metrics` for `DEFAULT_WORKSPACE`) to `env.WORKSPACES.idFromName(name)`.
  - Authenticates requests with constant-time Bearer token comparison (`crypto.subtle.timingSafeEqual` when available, with constant-time XOR fallback) against `env.OPERATOR_TOKEN` (fails closed with HTTP `503` if unset unless `ALLOW_UNAUTHENTICATED_DEV="true"`). When `ALLOW_PUBLIC_METRICS="true"`, unauthenticated `GET /metrics` is permitted **only** for `DEFAULT_WORKSPACE` (bare `/metrics` or `/workspaces/<DEFAULT_WORKSPACE>/metrics`), never arbitrary `/workspaces/:name/metrics`, and read-only `GET /metrics` never writes DO storage.
  - Caps incoming HTTP request bodies at 2 MiB (checking both `Content-Length` and streamed bytes) at both the Worker edge and DO router, returning HTTP `413` (`payload-too-large`) when exceeded.
  - Delegates HTTP/SSE routes directly to `createWorkspaceHandler` from `@agent-workspace-kit/core`.
  - Implements `alarm()` to drain due `ScheduledWakeup` entries (capped at 25 wakeups per tick, re-arming immediately if more remain), invoke poll hooks/payloads within catch-up bounds, redact any secrets from `alarm.wakeup_failed` feed entries, clear completed wakeups, and reschedule the next alarm automatically.
  - Keeps every external write gate in `"shadow"` mode by default unless explicitly promoted by an authenticated operator.

## Local Development (`wrangler dev`)

1. Copy the example config:

   ```bash
   cd adapters/cloudflare-do
   cp wrangler.toml.example wrangler.toml
   ```

2. Create a local `.dev.vars` file (already gitignored at the repository root):

   ```dotenv
   OPERATOR_TOKEN=<your-local-dev-token>
   ANTHROPIC_API_KEY=<your-anthropic-api-key>
   # Optional for local-only unauthenticated testing (never enable in production):
   # ALLOW_UNAUTHENTICATED_DEV=true
   ```

3. Build the workspace and start Wrangler locally:

   ```bash
   npm run build --prefix ../..
   npx wrangler dev
   ```

4. Verify locally:

   ```bash
   export OPERATOR_TOKEN="<your-local-dev-token>"
   curl -H "Authorization: Bearer $OPERATOR_TOKEN" \
     http://127.0.0.1:8787/api/status
   ```

## Secret Setup & Team Deployment

1. Review `wrangler.toml` and set `[vars]` for your team:
   - `DEFAULT_WORKSPACE`, `OPERATOR_NAME`, comma-separated `ALLOWED_PROVIDERS` (and optional comma-separated `DENIED_PROVIDERS`), `MAX_ADMIT_PER_CYCLE`, `MAX_CONCURRENCY`, and `ALLOW_PUBLIC_METRICS` (`"false"` by default; `"true"` opens `GET /metrics` only for `DEFAULT_WORKSPACE`).
   - Optional GitHub vault vars: `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_BRANCH`, `GITHUB_ROOT_PREFIX`, and `https://`-only `GITHUB_API_BASE_URL`.
   - Optional `https://`-only model base URLs: `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `GEMINI_BASE_URL`, `CUSTOM_MODEL_BASE_URL`.
2. Authenticate Wrangler with your team's Cloudflare account (`npx wrangler login`).
3. Configure secrets with `wrangler secret put` (never commit secrets into `wrangler.toml`):

   ```bash
   # Required: operator bearer token (generate a high-entropy random token)
   npx wrangler secret put OPERATOR_TOKEN

   # Configure keys only for providers enabled in ALLOWED_PROVIDERS:
   npx wrangler secret put ANTHROPIC_API_KEY
   # npx wrangler secret put OPENAI_API_KEY
   # npx wrangler secret put GEMINI_API_KEY
   # npx wrangler secret put CUSTOM_MODEL_API_KEY

   # Optional: fine-grained GitHub PAT (Contents: Read & Write on your vault repo)
   # npx wrangler secret put GITHUB_TOKEN
   ```

4. Deploy the Worker and Durable Object migration:

   ```bash
   npx wrangler deploy
   ```

   For team deployments, consider placing Cloudflare Access or a custom domain in front of the Worker in addition to `OPERATOR_TOKEN`.

## Connecting the Local Rust Rex TUI

Because `WorkspaceDurableObject` serves the exact same HTTP/SSE API as the local adapter (`/api/status`, `/api/items`, `/api/items/:id/verdict`, `/api/gates`, `/api/feed`, `/api/events`, `/api/poll`, `/api/pause`, `/metrics`), the local `workspace-tui` binary and Rex host launcher connect directly over HTTPS:

```bash
# Set the operator bearer token (matches the Worker secret OPERATOR_TOKEN)
export WORKSPACE_API_TOKEN="<your-operator-token>"

# Connect workspace-tui directly to the default workspace
workspace-tui --api-url https://<worker-url>

# Or target a specific named workspace Durable Object
workspace-tui --api-url https://<worker-url>/workspaces/team-alpha

# Or launch the dedicated local Rex host (Items, Gates, Feed tabs) against the Worker
scripts/workspace-rex-host.sh start --remote https://<worker-url>

# Or for a specific named workspace Durable Object
scripts/workspace-rex-host.sh start --remote https://<worker-url>/workspaces/team-alpha
```

## Trust Boundary & Cloud vs. Local Execution

| Boundary | Local Adapter (Laptop / Workstation) | Cloudflare DO Adapter (Serverless Isolate) |
| --- | --- | --- |
| **Model secrets** | Held by local credential-isolating model proxy (`packages/model-proxy`) | Held strictly in Worker `env` secrets inside `CloudflareBoundaryModelClient`; enforced by `ProviderPolicy` before outbound `fetch` and redacted from all errors |
| **Vault storage** | Local Git checkout on disk | `GitHubApiVaultStore` (GitHub Contents REST API over `fetch`) or `KvOverlayVaultStore` (DO transactional storage) |
| **Durability & wakeups** | Local SQLite / Pi Durable runtime | Native Cloudflare Durable Object transactional storage + `setAlarm()` / `alarm()` across eviction/hibernation |
| **Tool execution** | Local shell / CLI / sandboxed subprocesses | Pure HTTP, REST API, and remote MCP tools only — no local shell, no local filesystem, no `node:*` APIs |
| **External writes** | Shadow-mode gates by default | Shadow-mode gates by default; authenticated operator must explicitly promote a gate to `"live"`, and any `"reject"` verdict demotes it back to `"shadow"` |

## Testing Offline (No Cloudflare Account Needed)

```bash
# Typecheck
npm run typecheck

# Run full simulated DO storage, eviction, alarm, auth, model-client, GitHub vault, and HTTP/SSE tests
npm test
```
