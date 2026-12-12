#!/usr/bin/env bash
# Sync remote VPS autoresearch-dlmm autopilot logs, checkpoint, and systemd journal to local disk.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"
umask 077

# Load optional local override file (gitignored under data/ or .env.vps)
if [ -f "$ROOT_DIR/.env.vps" ]; then
  # shellcheck disable=SC1091
  source "$ROOT_DIR/.env.vps"
fi

VPS_HOST="${VPS_HOST:-}"
VPS_PORT="${VPS_PORT:-22}"
VPS_REMOTE_DIR="${VPS_REMOTE_DIR:-/opt/autoresearch-dlmm}"
VPS_SERVICE="${VPS_SERVICE:-autoresearch-cockpit.service}"
LOCAL_DUMP_DIR="${LOCAL_DUMP_DIR:-$ROOT_DIR/data/vps-logs}"
JOURNAL_SINCE="${JOURNAL_SINCE:-}"
SKIP_JOURNAL=0
MAKE_SNAPSHOT=0
DRY_RUN=0

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Sync autopilot logs (events.jsonl, trades.jsonl, checkpoint.json) and systemd
journal from the remote VPS into local gitignored storage.

Options:
  --host USER@HOST        Remote SSH target (required via --host, VPS_HOST env, or .env.vps)
  --port PORT             SSH port (default: $VPS_PORT)
  --key PATH              SSH private key path (default: \$HOME/.ssh/id_ed25519)
  --remote-dir PATH       Remote project root (default: $VPS_REMOTE_DIR)
  --service NAME          Remote systemd unit (default: $VPS_SERVICE)
  --dest PATH             Local destination directory (default: $LOCAL_DUMP_DIR)
  --journal-since SPEC    Pass --since SPEC to journalctl (e.g. "24 hours ago")
  --no-journal            Skip dumping systemd journal logs
  --snapshot              Also save a timestamped copy under <dest>/snapshots/
  --dry-run               Preview rsync changes without writing files
  -h, --help              Show this help message

Environment overrides:
  VPS_HOST, VPS_PORT, SSH_KEY, VPS_REMOTE_DIR, VPS_SERVICE, LOCAL_DUMP_DIR, JOURNAL_SINCE
  (Can also be placed in .env.vps at repo root.)
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --host) VPS_HOST="$2"; shift 2 ;;
    --port) VPS_PORT="$2"; shift 2 ;;
    --key) SSH_KEY="${2:?--key requires a path}"; shift 2 ;;
    --remote-dir) VPS_REMOTE_DIR="$2"; shift 2 ;;
    --service) VPS_SERVICE="$2"; shift 2 ;;
    --dest) LOCAL_DUMP_DIR="$2"; shift 2 ;;
    --journal-since) JOURNAL_SINCE="$2"; shift 2 ;;
    --no-journal) SKIP_JOURNAL=1; shift ;;
    --snapshot) MAKE_SNAPSHOT=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ -z "$VPS_HOST" ]; then
  echo "Error: VPS_HOST is required (--host, environment, or .env.vps)" >&2
  exit 2
fi

if [[ -z "$VPS_SERVICE" || "$VPS_SERVICE" == */* || "$VPS_SERVICE" == "." || "$VPS_SERVICE" == ".." ]]; then
  echo "Error: Invalid service name: $VPS_SERVICE" >&2
  exit 2
fi

command -v ssh >/dev/null || { echo "ssh is required" >&2; exit 1; }
command -v rsync >/dev/null || { echo "rsync is required" >&2; exit 1; }

SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519}"
SSH_OPTS=(-i "$SSH_KEY" -p "$VPS_PORT" -o BatchMode=yes -o ConnectTimeout=15)
RSYNC_RSH="ssh"
for arg in "${SSH_OPTS[@]}"; do
  [[ "$arg" != *\"* ]] || { echo "Error: SSH option cannot contain double quotes" >&2; exit 2; }
  RSYNC_RSH+=" \"$arg\""
done

mkdir -p "$LOCAL_DUMP_DIR/autopilot" "$LOCAL_DUMP_DIR/journal"

echo "==> Syncing autopilot logs from $VPS_HOST:$VPS_REMOTE_DIR/data/autopilot/ -> $LOCAL_DUMP_DIR/autopilot/"
RSYNC_ARGS=(-az --partial)
if [ "$DRY_RUN" -eq 1 ]; then
  RSYNC_ARGS+=(--dry-run -v)
fi
rsync "${RSYNC_ARGS[@]}" -e "$RSYNC_RSH" \
  "$VPS_HOST:$VPS_REMOTE_DIR/data/autopilot/" \
  "$LOCAL_DUMP_DIR/autopilot/"

if [ "$SKIP_JOURNAL" -eq 0 ]; then
  JOURNAL_OUT="$LOCAL_DUMP_DIR/journal/${VPS_SERVICE%.service}.log"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "==> [dry-run] Would dump journalctl -u $VPS_SERVICE -> $JOURNAL_OUT"
  else
    echo "==> Dumping systemd journal ($VPS_SERVICE) -> $JOURNAL_OUT"
    TMP_JOURNAL="${JOURNAL_OUT}.tmp.$$"
    trap 'rm -f "$TMP_JOURNAL"' EXIT
    if [ -n "$JOURNAL_SINCE" ]; then
      printf -v remote_cmd '%q ' journalctl -u "$VPS_SERVICE" --no-pager -o short-iso --since "$JOURNAL_SINCE"
    else
      printf -v remote_cmd '%q ' journalctl -u "$VPS_SERVICE" --no-pager -o short-iso
    fi
    ssh "${SSH_OPTS[@]}" "$VPS_HOST" "$remote_cmd" > "$TMP_JOURNAL"
    mv "$TMP_JOURNAL" "$JOURNAL_OUT"
    trap - EXIT
  fi
fi

if [ "$DRY_RUN" -eq 0 ]; then
  SYNC_TS_UTC="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  SYNC_TS_LOCAL="$(date +%Y-%m-%dT%H:%M:%S%z)"
  printf -v status_cmd '%q ' systemctl is-active "$VPS_SERVICE"
  SERVICE_STATE="$(ssh "${SSH_OPTS[@]}" "$VPS_HOST" "$status_cmd" 2>/dev/null || true)"
  cat > "$LOCAL_DUMP_DIR/LAST_SYNC.txt" <<EOF
synced_at_utc=$SYNC_TS_UTC
synced_at_local=$SYNC_TS_LOCAL
vps_host=$VPS_HOST
vps_port=$VPS_PORT
remote_dir=$VPS_REMOTE_DIR
service=$VPS_SERVICE
service_state=${SERVICE_STATE:-unknown}
EOF

  if [ "$MAKE_SNAPSHOT" -eq 1 ]; then
    SNAP_DIR="$LOCAL_DUMP_DIR/snapshots/$(date +%Y%m%d-%H%M%S)"
    mkdir -p "$SNAP_DIR"
    cp -a "$LOCAL_DUMP_DIR/autopilot" "$SNAP_DIR/"
    if [ -d "$LOCAL_DUMP_DIR/journal" ]; then
      cp -a "$LOCAL_DUMP_DIR/journal" "$SNAP_DIR/"
    fi
    cp -a "$LOCAL_DUMP_DIR/LAST_SYNC.txt" "$SNAP_DIR/"
    echo "==> Snapshot saved: $SNAP_DIR"
  fi

  echo ""
  echo "==> Sync complete ($SYNC_TS_LOCAL) | service=$VPS_SERVICE (${SERVICE_STATE:-unknown})"
  ls -lh "$LOCAL_DUMP_DIR/autopilot" "$LOCAL_DUMP_DIR/journal"
  echo ""
  echo "==> Line counts:"
  wc -l "$LOCAL_DUMP_DIR"/autopilot/*.jsonl "$LOCAL_DUMP_DIR"/journal/*.log 2>/dev/null || true
fi
