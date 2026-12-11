#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)" && cd "$ROOT" && umask 077
[ -f "$ROOT/.env.vps" ] && source "$ROOT/.env.vps"
HOST="${VPS_HOST:-root@198.84.126.51}" PORT="${VPS_PORT:-22}"
RDIR="${VPS_REMOTE_DIR:-/opt/autoresearch-dlmm}" SVC="${VPS_SERVICE:-autoresearch-cockpit.service}"
DEST="${LOCAL_DUMP_DIR:-$ROOT/data/vps-logs}" SINCE="${JOURNAL_SINCE:-}" NO_J=0 SNAP=0 DRY=0
while [ $# -gt 0 ]; do
  k="$1" && shift
  case "$k" in
    --host) HOST="$1" ;; --port) PORT="$1" ;; --remote-dir) RDIR="$1" ;; --service) SVC="$1" ;;
    --dest) DEST="$1" ;; --journal-since) SINCE="$1" ;; --no-journal) NO_J=1 ;;
    --snapshot) SNAP=1 ;; --dry-run) DRY=1 ;;
    -h|--help) echo "Usage: $(basename "$0") [--host U@H] [--port P] [--dest D] [--dry-run]" && exit 0 ;;
    *) echo "Unknown: $k" >&2 && exit 2 ;;
  esac
  [[ "$k" == --no-journal || "$k" == --snapshot || "$k" == --dry-run ]] || shift
done
command -v ssh >/dev/null && command -v rsync >/dev/null || exit 1
SSH_CMD="ssh -i ${SSH_KEY:-$HOME/.ssh/id_ed25519} -p $PORT -o BatchMode=yes -o ConnectTimeout=15"
mkdir -p "$DEST/autopilot" "$DEST/journal"
RSYNC_ARGS=(-az --partial) && [ "$DRY" -eq 1 ] && RSYNC_ARGS+=(--dry-run -v)
rsync "${RSYNC_ARGS[@]}" -e "$SSH_CMD" "$HOST:$RDIR/data/autopilot/" "$DEST/autopilot/"
[ "$DRY" -eq 1 ] && exit 0
[ "$NO_J" -eq 0 ] && J_OUT="$DEST/journal/${SVC%.service}.log" TMP_J="${J_OUT}.tmp.$$" && \
  trap 'rm -f "$TMP_J"' EXIT && $SSH_CMD "$HOST" journalctl -u "$SVC" --no-pager -o short-iso \
  ${SINCE:+--since "$SINCE"} > "$TMP_J" && mv "$TMP_J" "$J_OUT" && trap - EXIT
ST="$($SSH_CMD "$HOST" systemctl is-active "$SVC" 2>/dev/null || true)"
printf "synced=%s\nhost=%s\nsvc=%s\nstate=%s\n" \
  "$(date -u +%FT%TZ)" "$HOST" "$SVC" "${ST:-unknown}" > "$DEST/LAST_SYNC.txt"
[ "$SNAP" -eq 1 ] && S="$DEST/snapshots/$(date +%Y%m%d-%H%M%S)" && mkdir -p "$S" && \
  cp -a "$DEST/autopilot" "$DEST/journal" "$DEST/LAST_SYNC.txt" "$S/"
ls -lh "$DEST/autopilot" "$DEST/journal"
