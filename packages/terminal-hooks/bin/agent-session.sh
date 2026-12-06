#!/usr/bin/env bash
# Portable interactive terminal session wrapper for agent-workspace-kit.
#
# Abstracts session lifecycle across Rex, Herdr, and plain terminals so workspace
# core and polling loops never hardcode multiplexer flags.
#
# Usage:
#   agent-session.sh [--backend rex|herdr|plain|auto] <launch|attach|status|resume> [options] [-- command...]
#
# Actions:
#   launch    Start or open an interactive agent or TUI tab/session
#   attach    Attach to or focus an existing session/window
#   status    Inspect running sessions for the active backend
#   resume    Resume a session or print/run the exact command cleanly
#
# Options:
#   --backend <NAME>    Backend override: rex | herdr | plain | auto (env: AGENT_SESSION_BACKEND)
#   -s, --session <ID>  Session or workspace label (default: workspace)
#   -w, --window <NAME> Tab or window title (optional)
#   -c, --cwd <DIR>     Working directory (optional)
#   -S, --server <URI>  Rex server address (default: $REX_SERVER)
#   --print-only        Print the exact command without executing it
#   --dry-run           Alias for --print-only
#   -h, --help          Show this help
set -euo pipefail

BACKEND_OVERRIDE=""
ACTION=""
SESSION="workspace"
SESSION_EXPLICIT=0
WINDOW=""
WINDOW_EXPLICIT=0
WORK_DIR=""
REX_SERVER_OPT="${REX_SERVER:-}"
PRINT_ONLY=0
CMD_ARGS=()
REX_PREFIX=()

usage() {
	sed -n '2,24p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

die() {
	echo "agent-session: $*" >&2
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

quote_cmd() {
	local out="" part
	for part in "$@"; do
		if [[ -n "$out" ]]; then
			out+=" "
		fi
		out+="$(printf '%q' "$part")"
	done
	printf '%s' "$out"
}

find_rex() {
	if [[ -n "${REX_BIN:-}" && -x "$REX_BIN" ]]; then
		echo "$REX_BIN"
		return 0
	fi
	if command -v rex >/dev/null 2>&1; then
		command -v rex
		return 0
	fi
	if [[ -n "${REX_BIN_DIR:-}" && -x "${REX_BIN_DIR}/rex" ]]; then
		echo "${REX_BIN_DIR}/rex"
		return 0
	fi
	if [[ -n "${HOME:-}" && -x "${HOME}/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex" ]]; then
		echo "${HOME}/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex"
		return 0
	fi
	return 1
}

find_herdr() {
	if [[ -n "${HERDR_BIN:-}" && -x "$HERDR_BIN" ]]; then
		echo "$HERDR_BIN"
		return 0
	fi
	if command -v herdr >/dev/null 2>&1; then
		command -v herdr
		return 0
	fi
	return 1
}

resolve_backend() {
	local requested="${BACKEND_OVERRIDE:-${AGENT_SESSION_BACKEND:-auto}}"
	case "$requested" in
	rex | herdr | plain)
		echo "$requested"
		return 0
		;;
	auto | "") ;;
	*)
		die "unsupported backend \"${requested}\" (expected rex, herdr, plain, or auto)"
		;;
	esac

	# Prefer the active terminal environment when its CLI is present.
	if [[ "${TERM_PROGRAM:-}" == "rex" || -n "${REX_SERVER:-}" ]]; then
		if find_rex >/dev/null 2>&1; then
			echo "rex"
			return 0
		fi
	fi
	if [[ "${TERM_PROGRAM:-}" == "herdr" || -n "${HERDR_SESSION:-}" ]]; then
		if find_herdr >/dev/null 2>&1; then
			echo "herdr"
			return 0
		fi
	fi

	# Otherwise auto-detect installed CLIs, falling back cleanly to plain terminal.
	if find_rex >/dev/null 2>&1; then
		echo "rex"
	elif find_herdr >/dev/null 2>&1; then
		echo "herdr"
	else
		echo "plain"
	fi
}

build_rex_prefix() {
	REX_PREFIX=("$REX_CMD")
	if [[ -n "$REX_SERVER_OPT" ]]; then
		REX_PREFIX+=(-S "$REX_SERVER_OPT")
	fi
}

rex_session_exists() {
	build_rex_prefix
	local json
	json="$("${REX_PREFIX[@]}" session ls --json 2>/dev/null || true)"
	[[ -n "$json" ]] || return 1
	if command -v jq >/dev/null 2>&1; then
		jq -e --arg label "$SESSION" \
			'(.sessions? // .) | if type == "array" then any(.[]; type == "object" and .label? == $label) else false end' \
			<<<"$json" >/dev/null 2>&1
		return $?
	fi
	local escaped="$SESSION"
	escaped="${escaped//\\/\\\\}"
	escaped="${escaped//\"/\\\"}"
	grep -Fq -e "\"label\":\"${escaped}\"" -e "\"label\": \"${escaped}\"" <<<"$json"
}

run_or_print() {
	if ((PRINT_ONLY)); then
		quote_cmd "$@"
		echo
		return 0
	fi
	"$@"
}

run_rex() {
	REX_CMD="$(find_rex)" || die "backend \"rex\" requested but rex binary was not found"
	build_rex_prefix

	case "$ACTION" in
	launch)
		local -a args=()
		if [[ -n "$WINDOW" ]] && ((SESSION_EXPLICIT == 0)) && [[ -n "${REX_BLOCK:-}" ]]; then
			args=("${REX_PREFIX[@]}" window new -s "$REX_BLOCK" "$WINDOW")
		elif [[ -n "$WINDOW" ]] && ((PRINT_ONLY == 0)) && rex_session_exists; then
			args=("${REX_PREFIX[@]}" window new -s "$SESSION" "$WINDOW")
		else
			args=("${REX_PREFIX[@]}" session new "$SESSION")
			[[ -n "$WINDOW" ]] && args+=(--window "$WINDOW")
		fi
		[[ -n "$WORK_DIR" ]] && args+=(-c "$WORK_DIR")
		if ((${#CMD_ARGS[@]} > 0)); then
			args+=(-- "${CMD_ARGS[@]}")
		fi
		run_or_print "${args[@]}"
		;;
	attach)
		if [[ -n "$WINDOW" ]]; then
			run_or_print "${REX_PREFIX[@]}" window focus -s "$SESSION" "$WINDOW"
		else
			run_or_print "${REX_PREFIX[@]}" focus -s "$SESSION" 1
		fi
		;;
	status)
		run_or_print "${REX_PREFIX[@]}" session ls
		;;
	resume)
		if ((PRINT_ONLY)); then
			if ((${#CMD_ARGS[@]} > 0)); then
				local -a args=("${REX_PREFIX[@]}" session new "$SESSION")
				[[ -n "$WINDOW" ]] && args+=(--window "$WINDOW")
				[[ -n "$WORK_DIR" ]] && args+=(-c "$WORK_DIR")
				args+=(-- "${CMD_ARGS[@]}")
				quote_cmd "${args[@]}"
				echo
			elif [[ -n "$WINDOW" ]]; then
				quote_cmd "${REX_PREFIX[@]}" window focus -s "$SESSION" "$WINDOW"
				echo
			else
				quote_cmd "${REX_PREFIX[@]}" focus -s "$SESSION" 1
				echo
			fi
			return 0
		fi
		if rex_session_exists; then
			if [[ -n "$WINDOW" ]]; then
				"${REX_PREFIX[@]}" window focus -s "$SESSION" "$WINDOW"
			else
				"${REX_PREFIX[@]}" focus -s "$SESSION" 1
			fi
		elif ((${#CMD_ARGS[@]} > 0)); then
			local -a args=("${REX_PREFIX[@]}" session new "$SESSION")
			[[ -n "$WINDOW" ]] && args+=(--window "$WINDOW")
			[[ -n "$WORK_DIR" ]] && args+=(-c "$WORK_DIR")
			args+=(-- "${CMD_ARGS[@]}")
			"${args[@]}"
		else
			echo "agent-session (rex): session \"${SESSION}\" not found; start it with:"
			if [[ -n "$WINDOW" ]]; then
				quote_cmd "${REX_PREFIX[@]}" session new "$SESSION" --window "$WINDOW"
			else
				quote_cmd "${REX_PREFIX[@]}" session new "$SESSION"
			fi
			echo
		fi
		;;
	esac
}

run_herdr() {
	HERDR_CMD="$(find_herdr)" || die "backend \"herdr\" requested but herdr binary was not found"

	case "$ACTION" in
	launch)
		local -a args=("$HERDR_CMD" tab create --workspace "$SESSION")
		[[ -n "$WINDOW" ]] && args+=(--title "$WINDOW")
		[[ -n "$WORK_DIR" ]] && args+=(--cwd "$WORK_DIR")
		if ((${#CMD_ARGS[@]} > 0)); then
			args+=(-- "${CMD_ARGS[@]}")
		fi
		run_or_print "${args[@]}"
		;;
	attach)
		if [[ -n "$WINDOW" ]]; then
			run_or_print "$HERDR_CMD" tab focus "$WINDOW" --workspace "$SESSION"
		else
			run_or_print "$HERDR_CMD" workspace focus "$SESSION"
		fi
		;;
	status)
		run_or_print "$HERDR_CMD" status
		;;
	resume)
		if ((${#CMD_ARGS[@]} > 0)); then
			local -a args=("$HERDR_CMD" tab create --workspace "$SESSION")
			[[ -n "$WINDOW" ]] && args+=(--title "$WINDOW")
			[[ -n "$WORK_DIR" ]] && args+=(--cwd "$WORK_DIR")
			args+=(-- "${CMD_ARGS[@]}")
			run_or_print "${args[@]}"
		elif [[ -n "$WINDOW" ]]; then
			run_or_print "$HERDR_CMD" tab focus "$WINDOW" --workspace "$SESSION"
		else
			run_or_print "$HERDR_CMD" workspace focus "$SESSION"
		fi
		;;
	esac
}

plain_formatted_command() {
	local cmd_text=""
	if ((${#CMD_ARGS[@]} > 0)); then
		cmd_text="$(quote_cmd "${CMD_ARGS[@]}")"
	else
		cmd_text="$(quote_cmd "${SHELL:-/bin/sh}")"
	fi
	if [[ -n "$WORK_DIR" ]]; then
		printf 'cd %q && %s' "$WORK_DIR" "$cmd_text"
	else
		printf '%s' "$cmd_text"
	fi
}

run_plain() {
	case "$ACTION" in
	launch)
		if ((PRINT_ONLY)); then
			plain_formatted_command
			echo
			return 0
		fi
		if [[ -n "$WORK_DIR" ]]; then
			cd "$WORK_DIR"
		fi
		if ((${#CMD_ARGS[@]} > 0)); then
			"${CMD_ARGS[@]}"
		else
			"${SHELL:-/bin/sh}"
		fi
		;;
	attach)
		echo "agent-session (plain): no multiplexer session to attach (session: ${SESSION})"
		if ((${#CMD_ARGS[@]} > 0)); then
			echo "Run directly: $(plain_formatted_command)"
		fi
		;;
	status)
		echo "backend=plain session=${SESSION} cwd=${WORK_DIR:-$PWD} pid=$$"
		;;
	resume)
		local formatted
		formatted="$(plain_formatted_command)"
		if ((PRINT_ONLY)) || ((${#CMD_ARGS[@]} == 0)); then
			echo "$formatted"
			return 0
		fi
		if [[ -n "$WORK_DIR" ]]; then
			cd "$WORK_DIR"
		fi
		"${CMD_ARGS[@]}"
		;;
	esac
}

parse_cli() {
	while (($# > 0)); do
		case "$1" in
		--)
			shift
			CMD_ARGS=("$@")
			break
			;;
		-h | --help | help)
			usage
			exit 0
			;;
		--backend)
			[[ $# -ge 2 ]] || die "--backend requires a value"
			BACKEND_OVERRIDE="$2"
			shift 2
			;;
		--backend=*)
			BACKEND_OVERRIDE="${1#*=}"
			shift
			;;
		-s | --session)
			[[ $# -ge 2 ]] || die "$1 requires a value"
			SESSION="$2"
			SESSION_EXPLICIT=1
			shift 2
			;;
		--session=*)
			SESSION="${1#*=}"
			SESSION_EXPLICIT=1
			shift
			;;
		-w | --window)
			[[ $# -ge 2 ]] || die "$1 requires a value"
			WINDOW="$2"
			WINDOW_EXPLICIT=1
			shift 2
			;;
		--window=*)
			WINDOW="${1#*=}"
			WINDOW_EXPLICIT=1
			shift
			;;
		-c | --cwd)
			[[ $# -ge 2 ]] || die "$1 requires a value"
			WORK_DIR="$2"
			shift 2
			;;
		--cwd=*)
			WORK_DIR="${1#*=}"
			shift
			;;
		-S | --server)
			[[ $# -ge 2 ]] || die "$1 requires a value"
			REX_SERVER_OPT="$2"
			shift 2
			;;
		--server=*)
			REX_SERVER_OPT="${1#*=}"
			shift
			;;
		--print-only | --dry-run)
			PRINT_ONLY=1
			shift
			;;
		launch | attach | status | resume)
			if [[ -z "$ACTION" ]]; then
				ACTION="$1"
			else
				die "unexpected argument: $1"
			fi
			shift
			;;
		*)
			die "unknown option or action: $1"
			;;
		esac
	done

	if [[ -z "$ACTION" ]]; then
		usage
		exit 0
	fi

	validate_label "session" "$SESSION"
	if ((WINDOW_EXPLICIT)) || [[ -n "$WINDOW" ]]; then
		validate_label "window" "$WINDOW"
	fi
}

main() {
	parse_cli "$@"
	local backend
	backend="$(resolve_backend)"
	case "$backend" in
	rex) run_rex ;;
	herdr) run_herdr ;;
	plain) run_plain ;;
	*) die "unexpected backend: $backend" ;;
	esac
}

main "$@"
