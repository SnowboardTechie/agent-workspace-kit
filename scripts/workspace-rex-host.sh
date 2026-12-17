#!/usr/bin/env bash
# Generic dedicated Rex host launcher for agent-workspace-kit.
#
# Runs an isolated `rex server run` holding one session with three tabs (`Items`, `Gates`, `Feed`),
# each running `workspace-tui` against either a local workspace API or a remote team / Cloudflare
# Durable Objects HTTPS API.
#
# Defaults to local `unix://` mode (zero Tailscale required, ideal for a laptop / MacBook Pro).
# Pass `--tailscale --tailscale-hostname <name>` for always-on remote hosts.
#
# Usage:
#   workspace-rex-host.sh start [options]       Start the Rex host in background and bootstrap tabs
#   workspace-rex-host.sh run [options]         Run the Rex host in foreground (launchd/systemd KeepAlive)
#   workspace-rex-host.sh stop [options]        Stop the Rex host (preserves state in STATE_DIR)
#   workspace-rex-host.sh status [options]      Show Rex host status (exit 3 if not running)
#   workspace-rex-host.sh register [options]    Print (or with --apply, run) `rex hosts add ...`
#
# Options:
#   --local-only                     Listen on local unix:// socket only (default)
#   --api-url <URL>                  Workspace API URL (default: $WORKSPACE_API_URL or http://127.0.0.1:8787)
#   --remote <HTTPS_URL>             Remote HTTPS Workspace API URL (e.g. Cloudflare DO / team host)
#   --token-file <PATH>              Path to file containing Bearer token (env: WORKSPACE_API_TOKEN_FILE)
#   --tailscale                      Enable Tailscale tsnet enrollment on the Rex host
#   --tailscale-hostname <NAME>      Tailscale device name (implies --tailscale; default: workspace-rex)
#   --workspace <NAME>               Session & Rex host label (default: $WORKSPACE_NAME or Workspace)
#   --state-dir <DIR>                State & socket dir (default: ~/.local/state/agent-workspace-kit/rex-host)
#   --tui-bin <PATH>                 Path to workspace-tui binary (env: WORKSPACE_TUI)
#   --rex-bin <PATH>                 Path to rex binary (env: REX_BIN)
#   --agent-tabs-hook <CMD>          Executable run detached after bootstrap to reconcile the sibling
#                                    Agent Tabs session (env: AGENT_TABS_RECONCILE_CMD)
#   --apply                          Execute `rex hosts add` during `register`
#   -h, --help                       Show this help
#
# Environment:
#   WORKSPACE_API_URL, WORKSPACE_API_TOKEN, WORKSPACE_API_TOKEN_FILE, WORKSPACE_TUI_OSC7501,
#   WORKSPACE_TUI, WORKSPACE_NAME, STATE_DIR, TAILSCALE_HOSTNAME, TAILNET, REX_BIN, REX_BIN_DIR,
#   AGENT_TABS_RECONCILE_CMD
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_STATE_BASE="${XDG_STATE_HOME:-$HOME/.local/state}"
STATE_DIR="${STATE_DIR:-${DEFAULT_STATE_BASE}/agent-workspace-kit/rex-host}"
WORKSPACE_NAME="${WORKSPACE_NAME:-Workspace}"
TAILSCALE_HOSTNAME="${TAILSCALE_HOSTNAME:-workspace-rex}"
API_URL="${WORKSPACE_API_URL:-http://127.0.0.1:8787}"
API_TOKEN="${WORKSPACE_API_TOKEN:-}"
API_TOKEN_FILE="${WORKSPACE_API_TOKEN_FILE:-}"
EFFECTIVE_TOKEN_FILE=""
MANAGED_TOKEN_FILE=""
TUI_BIN_OVERRIDE="${WORKSPACE_TUI:-}"
REX_BIN_OVERRIDE="${REX_BIN:-}"
AGENT_TABS_HOOK="${AGENT_TABS_RECONCILE_CMD:-}"
USE_TAILSCALE=0
APPLY_REGISTER=0
TAB_ENV=()
SERVER_RUN_ARGS=()

usage() {
	sed -n '2,37p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

die() {
	echo "workspace-rex-host: $*" >&2
	exit 1
}

validate_label() {
	local kind="$1"
	local val="$2"
	if [[ -z "${val//[[:space:]]/}" ]]; then
		die "${kind} must not be empty"
	fi
	if (LC_ALL=C; [[ "$val" == *[[:cntrl:]]* ]]); then
		die "${kind} must not contain control characters or newlines"
	fi
	local trimmed="${val#"${val%%[![:space:]]*}"}"
	if [[ "$trimmed" == -* ]]; then
		die "${kind} must not start with '-': ${val}"
	fi
}

init_paths() {
	SESSION_LABEL="$WORKSPACE_NAME"
	HOST_NAME="$WORKSPACE_NAME"
	SOCKET="${STATE_DIR}/server.sock"
	SERVER="unix://${SOCKET}"
	LOG="${STATE_DIR}/server.log"
	PIDFILE="${STATE_DIR}/server.pid"
	MANAGED_TOKEN_FILE="${STATE_DIR}/api.token"
}

find_rex() {
	if [[ -n "$REX_BIN_OVERRIDE" ]]; then
		echo "$REX_BIN_OVERRIDE"
	elif command -v rex >/dev/null 2>&1; then
		command -v rex
	elif [[ -n "${REX_BIN_DIR:-}" && -x "${REX_BIN_DIR}/rex" ]]; then
		echo "${REX_BIN_DIR}/rex"
	elif [[ -x "$HOME/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex" ]]; then
		echo "$HOME/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex"
	else
		die "rex not found: install rex or pass --rex-bin / set REX_BIN"
	fi
}

find_tui() {
	if [[ -n "$TUI_BIN_OVERRIDE" ]]; then
		echo "$TUI_BIN_OVERRIDE"
	elif command -v workspace-tui >/dev/null 2>&1; then
		command -v workspace-tui
	elif [[ -x "${HERE}/../tui/target/release/workspace-tui" ]]; then
		echo "$(cd "${HERE}/../tui/target/release" && pwd)/workspace-tui"
	elif [[ -x "${HERE}/../tui/target/debug/workspace-tui" ]]; then
		echo "$(cd "${HERE}/../tui/target/debug" && pwd)/workspace-tui"
	else
		die "workspace-tui not found: build tui/ (cargo build --release) or pass --tui-bin / set WORKSPACE_TUI"
	fi
}

# Run rex strictly against this host without starting a stray default server.
host_rex() {
	"$REX" --autostart=false -S "$SERVER" "$@"
}

running() {
	[[ -S "$SOCKET" ]] && host_rex server status >/dev/null 2>&1
}

wait_ready() {
	local pid="$1"
	local tries=100
	while ((tries-- > 0)); do
		if running; then
			return 0
		fi
		if ! kill -0 "$pid" 2>/dev/null; then
			if [[ -f "$LOG" ]]; then
				echo "--- ${LOG}" >&2
				tail -n 20 "$LOG" >&2 || true
			fi
			echo "workspace-rex-host: server exited before socket became ready" >&2
			return 1
		fi
		sleep 0.1
	done
	echo "workspace-rex-host: socket ${SOCKET} not ready after 10 s (log: ${LOG})" >&2
	return 1
}

prepare_token_file() {
	EFFECTIVE_TOKEN_FILE=""
	if [[ -n "$API_TOKEN_FILE" ]]; then
		[[ -f "$API_TOKEN_FILE" && -r "$API_TOKEN_FILE" ]] || die "token file does not exist or is not readable: ${API_TOKEN_FILE}"
		EFFECTIVE_TOKEN_FILE="$API_TOKEN_FILE"
	elif [[ -n "$API_TOKEN" ]]; then
		(
			umask 077
			rm -f "$MANAGED_TOKEN_FILE"
			set -C
			printf '%s\n' "$API_TOKEN" >"$MANAGED_TOKEN_FILE"
			chmod 600 "$MANAGED_TOKEN_FILE"
		)
		EFFECTIVE_TOKEN_FILE="$MANAGED_TOKEN_FILE"
	elif ! running; then
		rm -f "$MANAGED_TOKEN_FILE"
	fi
}

cleanup_managed_token_file() {
	if [[ -n "${MANAGED_TOKEN_FILE:-}" && "${API_TOKEN_FILE:-}" != "$MANAGED_TOKEN_FILE" ]]; then
		rm -f "$MANAGED_TOKEN_FILE"
	fi
}

session_exists() {
	local label="$1"
	local json
	json="$(host_rex session ls --json 2>/dev/null || true)"
	[[ -n "$json" ]] || return 1
	if command -v jq >/dev/null 2>&1; then
		jq -e --arg label "$label" \
			'(.sessions? // .) | if type == "array" then any(.[]; type == "object" and .label? == $label) else false end' \
			<<<"$json" >/dev/null 2>&1
		return $?
	fi
	local escaped="$label"
	escaped="${escaped//\\/\\\\}"
	escaped="${escaped//\"/\\\"}"
	grep -Fq -e "\"label\":\"${escaped}\"" -e "\"label\": \"${escaped}\"" <<<"$json"
}

build_tab_env() {
	TAB_ENV=(
		"REX_SERVER=${SERVER}"
		"TERM_PROGRAM=rex"
		"REX_BIN=${REX}"
		"WORKSPACE_API_URL=${API_URL}"
	)
	if [[ -n "${WORKSPACE_TUI_OSC7501:-}" ]]; then
		TAB_ENV+=("WORKSPACE_TUI_OSC7501=${WORKSPACE_TUI_OSC7501}")
	fi
}

# Run the Agent Tabs reconcile hook detached and non-fatally, so a restarted host (which runs with
# --restore=false) re-opens its sibling Agent Tabs session right away. The hook is a single
# executable path (no shell evaluation); it gets REX_SERVER and AGENT_TABS_WORKSPACE.
run_agent_tabs_hook() {
	local hook="$AGENT_TABS_HOOK"
	[[ -n "${hook//[[:space:]]/}" ]] || return 0
	if [[ ! -f "$hook" || ! -x "$hook" ]]; then
		echo "workspace-rex-host: agent tabs hook is not an executable file, skipping: ${hook}" >&2
		return 0
	fi
	local hook_log="${STATE_DIR}/agent-tabs-hook.log"
	(
		REX_SERVER="$SERVER" AGENT_TABS_WORKSPACE="$SESSION_LABEL" \
			nohup "$hook" </dev/null >>"$hook_log" 2>&1 &
	) || echo "workspace-rex-host: failed to start agent tabs hook ${hook}" >&2
	echo "agent tabs hook started: ${hook} (log: ${hook_log})"
	return 0
}

bootstrap() {
	bootstrap_session
	run_agent_tabs_hook
}

bootstrap_session() {
	local tui
	tui="$(find_tui)"
	if session_exists "$SESSION_LABEL"; then
		echo "session \"${SESSION_LABEL}\" already exists"
		return 0
	fi
	build_tab_env
	local -a tui_base=("$tui" --api-url "$API_URL")
	if [[ -n "$EFFECTIVE_TOKEN_FILE" ]]; then
		tui_base+=(--token-file "$EFFECTIVE_TOKEN_FILE")
	fi
	host_rex session new "$SESSION_LABEL" --window "Items" --keep-open --shell=none -- env "${TAB_ENV[@]}" "${tui_base[@]}" --tab items >/dev/null
	host_rex window new -s "$SESSION_LABEL" "Gates" --focus=false --keep-open --shell=none -- env "${TAB_ENV[@]}" "${tui_base[@]}" --tab gates >/dev/null
	host_rex window new -s "$SESSION_LABEL" "Feed" --focus=false --keep-open --shell=none -- env "${TAB_ENV[@]}" "${tui_base[@]}" --tab feed >/dev/null
	echo "session \"${SESSION_LABEL}\" created with tabs Items, Gates, Feed (api: ${API_URL})"
}

build_server_run_args() {
	SERVER_RUN_ARGS=(server run --listen "$SERVER" --state-dir "$STATE_DIR" --no-fs --restore=false)
	if ((USE_TAILSCALE)); then
		SERVER_RUN_ARGS+=(--tailscale --tailscale-hostname "$TAILSCALE_HOSTNAME")
	fi
}

cmd_start() {
	mkdir -p "$STATE_DIR"
	chmod 700 "$STATE_DIR"
	prepare_token_file
	unset WORKSPACE_API_TOKEN
	if running; then
		echo "workspace Rex host \"${HOST_NAME}\" is already running at ${SERVER}"
	else
		[[ -S "$SOCKET" ]] && rm -f "$SOCKET"
		build_server_run_args
		nohup "$REX" --autostart=false "${SERVER_RUN_ARGS[@]}" >>"$LOG" 2>&1 </dev/null &
		local server_pid=$!
		echo "$server_pid" >"$PIDFILE"
		if ! wait_ready "$server_pid"; then
			kill "$server_pid" 2>/dev/null || true
			rm -f "$PIDFILE"
			cleanup_managed_token_file
			return 1
		fi
		if ((USE_TAILSCALE)); then
			echo "started workspace Rex host \"${HOST_NAME}\" at ${SERVER} and https://${TAILSCALE_HOSTNAME}.<tailnet>.ts.net"
		else
			echo "started workspace Rex host \"${HOST_NAME}\" at ${SERVER} (local only)"
		fi
	fi
	bootstrap
	if ((USE_TAILSCALE)); then
		echo "Tailscale: run '$0 status' for enrollment state (first start prints a sign-in URL in ${LOG})."
	fi
}

cmd_run() {
	mkdir -p "$STATE_DIR"
	chmod 700 "$STATE_DIR"
	if running; then
		die "workspace Rex host \"${HOST_NAME}\" is already running at ${SERVER}; stop it before foreground run"
	fi
	prepare_token_file
	unset WORKSPACE_API_TOKEN
	[[ -S "$SOCKET" ]] && rm -f "$SOCKET"
	build_server_run_args
	"$REX" --autostart=false "${SERVER_RUN_ARGS[@]}" &
	RUN_SERVER_PID=$!
	echo "$RUN_SERVER_PID" >"$PIDFILE"
	cleanup() {
		trap - EXIT TERM INT HUP
		if running; then
			host_rex server stop >/dev/null 2>&1 || true
		fi
		if [[ -n "${RUN_SERVER_PID:-}" ]] && kill -0 "$RUN_SERVER_PID" 2>/dev/null; then
			kill "$RUN_SERVER_PID" 2>/dev/null || true
		fi
		if [[ -n "${RUN_SERVER_PID:-}" ]]; then
			wait "$RUN_SERVER_PID" 2>/dev/null || true
		fi
		rm -f "$PIDFILE"
		cleanup_managed_token_file
	}
	trap cleanup EXIT
	trap 'cleanup; exit 0' TERM INT HUP
	wait_ready "$RUN_SERVER_PID"
	bootstrap
	local status=0
	wait "$RUN_SERVER_PID" || status=$?
	trap - EXIT TERM INT HUP
	rm -f "$PIDFILE"
	cleanup_managed_token_file
	return "$status"
}

cmd_stop() {
	if ! running; then
		echo "workspace Rex host \"${HOST_NAME}\" is not running"
		rm -f "$PIDFILE" "$MANAGED_TOKEN_FILE"
		return 0
	fi
	host_rex server stop
	rm -f "$PIDFILE" "$MANAGED_TOKEN_FILE"
	echo "stopped workspace Rex host \"${HOST_NAME}\"; state kept in ${STATE_DIR}"
}

cmd_status() {
	if ! running; then
		echo "workspace Rex host \"${HOST_NAME}\" is not running (socket ${SOCKET})"
		return 3
	fi
	host_rex server status
	if [[ -f "$LOG" ]]; then
		local url
		url="$(grep -Eo 'https://login\.tailscale\.com/[^ "]+' "$LOG" | tail -n 1 || true)"
		[[ -n "$url" ]] && echo "Tailscale sign-in URL from log: ${url}"
	fi
	return 0
}

tailnet_suffix() {
	if [[ -n "${TAILNET:-}" ]]; then
		echo "$TAILNET"
	elif command -v tailscale >/dev/null 2>&1; then
		tailscale status --json 2>/dev/null | sed -n 's/.*"MagicDNSSuffix": *"\([^"]*\)".*/\1/p' | awk 'NR==1 { print }' || true
	fi
}

cmd_register() {
	local endpoint url=""
	if ((USE_TAILSCALE)); then
		local tailnet
		tailnet="$(tailnet_suffix)"
		[[ -n "$tailnet" ]] || tailnet="<tailnet>.ts.net"
		url="https://${TAILSCALE_HOSTNAME}.${tailnet}"
		endpoint="$url"
	else
		endpoint="$SERVER"
	fi
	if ((APPLY_REGISTER)); then
		[[ "$endpoint" != *"<tailnet>"* ]] || die "register --apply: set TAILNET (the tailnet DNS suffix) first"
		"$REX" hosts add "$HOST_NAME" "$endpoint"
	else
		printf '%q ' rex hosts add "$HOST_NAME" "$endpoint"
		echo
	fi
	if [[ -n "$url" ]]; then
		echo "Rex app: add ${url} as a remote host to connect from desktop or mobile." >&2
	fi
}

parse_cli() {
	SUBCOMMAND=""
	while (($# > 0)); do
		case "$1" in
		start | run | stop | status | register)
			if [[ -z "$SUBCOMMAND" ]]; then
				SUBCOMMAND="$1"
			else
				die "unexpected argument: $1"
			fi
			shift
			;;
		-h | --help | help)
			usage
			exit 0
			;;
		--local-only)
			USE_TAILSCALE=0
			shift
			;;
		--tailscale)
			USE_TAILSCALE=1
			shift
			;;
		--tailscale-hostname)
			[[ $# -ge 2 ]] || die "--tailscale-hostname requires a value"
			TAILSCALE_HOSTNAME="$2"
			USE_TAILSCALE=1
			shift 2
			;;
		--tailscale-hostname=*)
			TAILSCALE_HOSTNAME="${1#*=}"
			USE_TAILSCALE=1
			shift
			;;
		--api-url)
			[[ $# -ge 2 ]] || die "--api-url requires a value"
			API_URL="$2"
			shift 2
			;;
		--api-url=*)
			API_URL="${1#*=}"
			shift
			;;
		--remote)
			[[ $# -ge 2 ]] || die "--remote requires an https:// URL"
			[[ "$2" == https://* ]] || die "--remote expects an https:// URL (got: $2)"
			API_URL="$2"
			shift 2
			;;
		--remote=*)
			local val="${1#*=}"
			[[ "$val" == https://* ]] || die "--remote expects an https:// URL (got: $val)"
			API_URL="$val"
			shift
			;;
		--token | --token=*)
			die "--token is not supported because CLI arguments are visible to other local users; set WORKSPACE_API_TOKEN env var or pass --token-file <PATH>"
			;;
		--token-file)
			[[ $# -ge 2 ]] || die "--token-file requires a value"
			[[ -n "$2" ]] || die "--token-file must not be empty"
			API_TOKEN_FILE="$2"
			shift 2
			;;
		--token-file=*)
			API_TOKEN_FILE="${1#*=}"
			[[ -n "$API_TOKEN_FILE" ]] || die "--token-file must not be empty"
			shift
			;;
		--workspace)
			[[ $# -ge 2 ]] || die "--workspace requires a value"
			WORKSPACE_NAME="$2"
			shift 2
			;;
		--workspace=*)
			WORKSPACE_NAME="${1#*=}"
			shift
			;;
		--state-dir)
			[[ $# -ge 2 ]] || die "--state-dir requires a value"
			STATE_DIR="$2"
			shift 2
			;;
		--state-dir=*)
			STATE_DIR="${1#*=}"
			shift
			;;
		--tui-bin)
			[[ $# -ge 2 ]] || die "--tui-bin requires a value"
			TUI_BIN_OVERRIDE="$2"
			shift 2
			;;
		--tui-bin=*)
			TUI_BIN_OVERRIDE="${1#*=}"
			shift
			;;
		--rex-bin)
			[[ $# -ge 2 ]] || die "--rex-bin requires a value"
			REX_BIN_OVERRIDE="$2"
			shift 2
			;;
		--rex-bin=*)
			REX_BIN_OVERRIDE="${1#*=}"
			shift
			;;
		--agent-tabs-hook)
			[[ $# -ge 2 ]] || die "--agent-tabs-hook requires a value"
			AGENT_TABS_HOOK="$2"
			shift 2
			;;
		--agent-tabs-hook=*)
			AGENT_TABS_HOOK="${1#*=}"
			shift
			;;
		--apply)
			APPLY_REGISTER=1
			shift
			;;
		*)
			die "unknown option: $1"
			;;
		esac
	done

	if [[ -z "$SUBCOMMAND" ]]; then
		usage
		exit 0
	fi

	validate_label "workspace" "$WORKSPACE_NAME"
	if ((USE_TAILSCALE)); then
		validate_label "tailscale hostname" "$TAILSCALE_HOSTNAME"
	fi
}

main() {
	parse_cli "$@"
	init_paths
	REX="$(find_rex)"
	"cmd_${SUBCOMMAND}"
}

main "$@"
