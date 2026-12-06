# Always-On Bots & Voice (Optional 24/7 Pattern)

The public v1 `agent-workspace-kit` deliberately ships **without** a chat homeserver, bot bridge, or WebRTC audio stack. Most engineers adopting the kit on a laptop or team Cloudflare Worker do not want to operate chat bridges or local speech models, and keeping those runtimes out of core keeps onboarding fast and security audits small.

If your team runs an **always-on 24/7 host** (a dedicated workstation, private server, or team VM), you can layer **conversational chat bots** and **real-time phone/browser voice** right on top of the exact same workspace HTTP/SSE API and Git vault — **with zero changes to `packages/core`.**

---

## Core separation: operational noise in Rex, conversations in chat & voice

A common mistake with agent platforms is piping every poll tick, draft notification, and cron status line into a team chat channel. Within days, everyone mutes the channel — including the moments that actually need human judgment.

Keep the surfaces cleanly divided by intent:

| Surface | Best used for | Backed by |
| --- | --- | --- |
| **Stateless Rust TUI in Rex (`tui/`)** | Review queues, Markdown drafts, shadow-gate approvals/rejections, activity feeds, usage metrics, and attention badges (**OSC 7501 Program Activity**). | Workspace HTTP/SSE API (`/api/status`, `/api/items`, `/api/gates`, `/api/feed`, `/api/events`, `/metrics`) |
| **Conversational Chat Bot** (Matrix, Slack, Discord, etc.) | Genuine two-way asynchronous conversations: *"What is blocked across open PRs?"*, *"Summarize today's rejected drafts"*, *"Pause workspace admission until 09:00."* | Thin chat bridge calling the exact same Workspace HTTP API + reading the Git vault |
| **Real-Time Voice Gateway** (WebRTC + local STT/TTS) | Hands-free spoken conversations while walking, commuting, or away from a desk — sharing the same conversational agent and memory as chat. | WebRTC audio bridge → local VAD/STT → conversational agent → streaming local TTS |
| **Out-of-band Pager** (Alertmanager email / PagerDuty) | Host-down or critical infrastructure failures when neither Rex nor the bot host itself may be reachable. | Prometheus `/metrics` & blackbox probes |

**Rule of thumb:** Do not build alert-dumping chat bots. Let Rex's OSC 7501 badges and desktop notifications pull you directly to the exact review pane when an item reaches `needs_review` or `failed`, and reserve chat and voice for real conversations.

---

## Architecture seam

Because the workspace engine exposes a clean Web-Standard HTTP/SSE API and a Git-backed Markdown vault, conversational bots and voice act as **just another authenticated client** alongside the Rust TUI:

```mermaid
flowchart LR
    subgraph OPS["Operator & Human Surfaces"]
        REX["Rex Host + Rust TUI (Alerts · Queues · Verdicts · OSC 7501)"]
        CHAT["Chat Client (Matrix / Slack / Discord)"]
        PHONE["Phone / Browser (WebRTC Audio)"]
    end

    subgraph OPTIONAL["Optional Always-On Conversational Layer (24/7 Host)"]
        BRIDGE["Chat Bridge (DMs / Mentions Only)"]
        VOICE["Voice Gateway (WebRTC · VAD · Local STT · Streaming TTS · /v1/status)"]
        CONV["Conversational Agent (Shared Session · Skills · Capability Proxies)"]
    end

    subgraph WORKSPACE["Unchanged agent-workspace-kit Seam"]
        API["Workspace HTTP/SSE API (/api/status · /api/items · /api/gates · /api/feed · /api/events · /api/pause)"]
        VAULT["Git-Backed Markdown Vault (Notes · Drafts · Agent Folders)"]
        PROXY["Model Proxy (packages/model-proxy · API Keys · allowedProviders)"]
        PROXIES["Optional Capability Proxies (MCP / HTTP: Calendar · Mail · Search · Ticketing)"]
    end

    REX <-->|HTTP + SSE| API
    CHAT <--> BRIDGE
    PHONE <-->|WebRTC Opus| VOICE
    BRIDGE <--> CONV
    VOICE <--> CONV

    CONV -->|Authenticated HTTP| API
    CONV -->|Read / Write Notes| VAULT
    CONV -->|Model Calls| PROXY
    CONV -->|Scoped Tool Calls| PROXIES
```

Notice what stays completely decoupled:

1. **Workspace services never depend on bots, voice, or Rex.** If the chat bridge or voice service restarts, background polling, durable tasks, and write gates continue uninterrupted.
2. **State stays synchronized across every surface.** If you tell your bot over chat or voice to pause polling (`POST /api/pause`) or approve a specific item (`POST /api/items/:id/verdict`), `WorkspaceEngine` emits `status.updated` / `item.updated` over `GET /api/events`, and every open Rex TUI pane reflects the change immediately.
3. **One credential and policy boundary.** The conversational agent still routes all model calls through `packages/model-proxy` (enforcing `allowedProviders`, `redirect: "manual"` + `3xx` refusal, and secret redaction) and still hits `GateController` for any external workspace write. On a 24/7 host running alongside untrusted tool executors or VMs, run `packages/model-proxy` as a standalone host process on TCP loopback (`127.0.0.1`) rather than in-process with `adapters/local`, so provider keys remain separated across an OS-process/VM memory boundary.

---

## Layering a conversational chat bridge

A lightweight chat bridge needs only four pieces:

1. **Scoped trigger rules:** Respond only to direct messages or explicit `@mentions` in designated rooms — never broadcast passive cron/poll logs.
2. **Workspace read tools:** Wrap `GET /api/status`, `GET /api/items`, `GET /api/items/:id`, `GET /api/gates`, and `GET /api/feed` (plus read access to vault Markdown drafts) as read-only tools for the conversational agent.
3. **Explicit control actions:** Allow safe operational commands such as `POST /api/pause` or recording a human-confirmed verdict (`POST /api/items/:id/verdict`), attributing the call in `auth.operator` (e.g., `alice-via-chat`) so the audit feed records both the actor and channel.
4. **Scoped capability proxies (optional):** If the conversational bot needs personal or team tools outside Git (calendar, mail, reminders, search, issue trackers), put each capability behind a narrow HTTP or MCP host proxy rather than giving the agent raw OAuth tokens or local shell access.

---

## Layering real-time voice (WebRTC + local STT/TTS)

For an always-on workstation (especially Apple Silicon or a Linux box with local GPU/NPU acceleration), a low-latency local voice gateway pairs naturally with the same conversational agent:

### End-to-end audio turn flow

1. **WebRTC transport:** A mobile browser or lightweight app connects to the voice gateway over your private mesh VPN / TLS using WebRTC (Opus audio + built-in acoustic echo cancellation so you can speak naturally from a phone).
2. **Voice Activity Detection (VAD) + local Speech-to-Text (STT):**
   - Local VAD marks `speech_end` → `turn_end` (configurable silence window so natural pauses are not cut off prematurely).
   - A fast local STT model (for example, Whisper / MLX Whisper / faster-whisper) transcribes the utterance in ~200–400 ms without shipping raw audio to a third-party speech API.
3. **Shared conversational agent turn:**
   - The transcript is submitted to the **same** conversational agent backing your chat bridge, preserving conversation context, vault access, and workspace HTTP API tools.
4. **Latency masking + streaming local Text-to-Speech (TTS):**
   - Tool-using agent turns (fetching live workspace items, reading drafts, querying proxies) can take several seconds before the first answer sentence arrives.
   - If `first_agent_text` exceeds a short threshold (e.g., 4–6 seconds), play a brief spoken acknowledgement/filler so the call feels responsive.
   - Stream the agent's reply sentence-by-sentence into a fast local neural TTS engine (such as Pocket TTS / MLX TTS, Kokoro, or Piper) targeting <150 ms time-to-first-audio-chunk.
5. **Health & latency telemetry:**
   - Expose a loopback status endpoint (for example, `GET /v1/status`) reporting `state` (`ready` / `busy`), active `agent`, active WebRTC `connections`, and per-stage turn timings (`speech_end_to_transcript`, `transcript_to_first_agent_text`, `first_chunk_ms`) so Prometheus blackbox probes and your Rex ops tab can monitor voice readiness alongside `/metrics`.

---

## Guardrails for 24/7 bots & voice

- **Never allow voice alone to promote a write gate to `live`:** Speech-to-text mishears and ambient audio are real failure modes. Allow read queries, summarization, note capture, and `POST /api/pause` over voice, but keep `POST /api/gates/:scope/:action` (`mode: "live"`) restricted to explicit review in the TUI or an authenticated text confirmation.
- **Isolate `model-proxy` and keep bearer tokens out of `argv`:** On an always-on host, run `packages/model-proxy` as a standalone host process (outside any sandboxed guest VM) rather than sharing Node memory with agent tool runners. Supply Workspace API bearer tokens (`OPERATOR_TOKEN` / `WORKSPACE_API_TOKEN`) to chat bridges, voice gateways, and Rex/TUI launchers via `0600` token files (`--token-file`) or scoped environment variables — never `--token` on the command line or inside Rex session metadata.
- **Treat chat/voice inputs and PR metadata as untrusted data:** Keep untrusted external content framed separately from agent instructions (`AGENTS.md` / `SKILL.md`), rely on `POST /api/poll` schema & `http(s)` URL validation plus its 2 MiB body cap, and keep external writes behind `shadow` mode until reviewed.
- **Protect status & transcript endpoints:** Keep `/v1/status` and transcript logs on loopback (or behind strict authentication) and trim/expire recent transcript snippets so accidental screen shares or status checks never expose private spoken conversations.
- **Keep backups and health probes observable:** Monitor bot runner liveness, scheduler ticks, voice `/v1/status`, and encrypted state backups through Prometheus + Alertmanager so failures surface in your Rex Ops tab (and out-of-band email if the host goes down) instead of failing silently.
- **Test a full turn before relying on live voice:** Before any live walkthrough or on-call shift, run a quick end-to-end voice turn to verify microphone routing, VAD threshold, model latency, and TTS output — and keep a short recorded fallback handy for live demos.
