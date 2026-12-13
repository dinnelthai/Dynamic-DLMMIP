#!/usr/bin/env bash
# Production VPS Deployer for Live Pure-SOL Positive-EV DLMM Executor (dlmm-live-executor.service)
# Safety:
# - NEVER overwrites remote .env, keypair files, or data/live-executor/ (positions, risk-state, .killswitch, ledger)
# - Systemd unit defaults strictly to DRY_RUN=true and LIVE_TRADING_ARMED=false
# Usage: ./scripts/deploy-live-executor.sh
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
if [[ -f "$ROOT_DIR/.env.vps" ]]; then
  # shellcheck disable=SC1091
  source "$ROOT_DIR/.env.vps"
fi
VPS_HOST="${VPS_HOST:?Set VPS_HOST in environment or .env.vps}"
VPS_PORT="${VPS_PORT:-22}"
REMOTE_DIR="${REMOTE_DIR:-/opt/autoresearch-dlmm}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519}"
SSH_OPTS=(-i "$SSH_KEY" -p "$VPS_PORT" -o BatchMode=yes -o ConnectTimeout=15)
RSYNC_SSH="ssh"
for arg in "${SSH_OPTS[@]}"; do
  [[ "$arg" != *\"* ]] || { echo "Error: SSH option cannot contain double quotes" >&2; exit 2; }
  RSYNC_SSH+=" \"$arg\""
done

echo "==> [1/5] Preparing remote directory structure on $VPS_HOST:$REMOTE_DIR (preserving data/live-executor & .env) ..."
printf -v mkdir_cmd '%q ' mkdir -p \
  "$REMOTE_DIR/data/raw" \
  "$REMOTE_DIR/data/vendor" \
  "$REMOTE_DIR/data/live-executor/positions" \
  "$REMOTE_DIR/scripts"
ssh "${SSH_OPTS[@]}" "$VPS_HOST" "$mkdir_cmd"

echo "==> Stopping dlmm-live-executor.service before syncing code & dependencies ..."
ssh "${SSH_OPTS[@]}" "$VPS_HOST" "systemctl stop dlmm-live-executor.service || true"

echo "==> [2/5] Syncing research/, pinned IDL, vendor SDK, emergency-flatten & BigInt patch ..."
rsync -az --delete \
  --chmod=Du=rwx,Dg=rx,Do=rx,Fu=rw,Fg=r,Fo=r \
  --exclude 'node_modules/' \
  --exclude '.DS_Store' \
  -e "$RSYNC_SSH" \
  "$ROOT_DIR/research/" "$VPS_HOST:$REMOTE_DIR/research/"

rsync -az \
  --chmod=Du=rwx,Dg=rx,Do=rx,Fu=rw,Fg=r,Fo=r \
  -e "$RSYNC_SSH" \
  "$ROOT_DIR/data/raw/dlmm-idl.json" "$VPS_HOST:$REMOTE_DIR/data/raw/dlmm-idl.json"

rsync -az \
  --chmod=Du=rwx,Dg=rx,Do=rx,Fu=rw,Fg=r,Fo=r \
  -e "$RSYNC_SSH" \
  "$ROOT_DIR/data/vendor/" "$VPS_HOST:$REMOTE_DIR/data/vendor/"

rsync -az \
  --chmod=Du=rwx,Dg=rx,Do=rx,Fu=rw,Fg=r,Fo=r \
  -e "$RSYNC_SSH" \
  "$ROOT_DIR/scripts/emergency-flatten.mjs" \
  "$ROOT_DIR/scripts/patch-bigint-buffer.mjs" \
  "$VPS_HOST:$REMOTE_DIR/scripts/"

echo "==> [3/5] Installing production Node dependencies & V8 BigInt patch in research/live ..."
printf -v live_dir '%q' "$REMOTE_DIR/research/live"
printf -v patch_script '%q' "$REMOTE_DIR/scripts/patch-bigint-buffer.mjs"
ssh "${SSH_OPTS[@]}" "$VPS_HOST" "cd $live_dir && npm ci --omit=dev --ignore-scripts --no-audit --no-fund && node $patch_script"

echo "==> [4/5] Configuring hardened systemd unit (dlmm-live-executor.service, default DRY_RUN=true, LIVE_TRADING_ARMED=false) ..."
printf -v remote_dir_q '%q' "$REMOTE_DIR"
ssh "${SSH_OPTS[@]}" "$VPS_HOST" "bash -s -- $remote_dir_q" <<'EOF'
set -euo pipefail
REMOTE_DIR="$1"

id -u dlmm >/dev/null 2>&1 || useradd --system --home-dir "$REMOTE_DIR" --shell /usr/sbin/nologin dlmm

cat >/etc/systemd/system/dlmm-live-executor.service <<UNIT
[Unit]
Description=Dynamic-DLMMIP Live Pure-SOL Positive-EV Execution Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=dlmm
Group=dlmm
WorkingDirectory=${REMOTE_DIR}
UMask=0077
TimeoutStopSec=30
Environment=NODE_ENV=production
Environment=NODE_OPTIONS=--max-old-space-size=384
Environment=DRY_RUN=true
Environment=LIVE_TRADING_ARMED=false
Environment=EXECUTOR_DATA_DIR=${REMOTE_DIR}/data/live-executor
EnvironmentFile=-${REMOTE_DIR}/.env
ExecStart=/usr/bin/node ${REMOTE_DIR}/research/live/executor/live-daemon.mjs
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictRealtime=true
ReadWritePaths=${REMOTE_DIR}/data/live-executor

[Install]
WantedBy=multi-user.target
UNIT

# Preserve existing .env & keypair files; tighten permissions on live-executor runtime directory
if [ ! -f "$REMOTE_DIR/.env" ]; then
  touch "$REMOTE_DIR/.env"
fi
chown root:dlmm "$REMOTE_DIR/.env"
chmod 640 "$REMOTE_DIR/.env"

chown -R dlmm:dlmm "$REMOTE_DIR/data/live-executor"
chmod 700 "$REMOTE_DIR/data/live-executor"
chmod 700 "$REMOTE_DIR/data/live-executor/positions"
chmod 644 "$REMOTE_DIR/data/raw/dlmm-idl.json"
chmod -R a+rX "$REMOTE_DIR/research" "$REMOTE_DIR/data/vendor" "$REMOTE_DIR/scripts"

# Unconditionally install the non-destructive drop-in for autoresearch-cockpit.service
# so ReadWritePaths on data/live-executor is in place even if cockpit is installed later.
mkdir -p /etc/systemd/system/autoresearch-cockpit.service.d
cat >/etc/systemd/system/autoresearch-cockpit.service.d/live-executor-rw.conf <<DROPIN
[Service]
Environment=EXECUTOR_DATA_DIR=${REMOTE_DIR}/data/live-executor
ReadWritePaths=${REMOTE_DIR}/data/live-executor
DROPIN

systemctl daemon-reload
systemctl enable dlmm-live-executor.service
systemctl restart dlmm-live-executor.service
if systemctl list-unit-files autoresearch-cockpit.service >/dev/null 2>&1 || [ -f /etc/systemd/system/autoresearch-cockpit.service ]; then
  if systemctl is-active --quiet autoresearch-cockpit.service || [ -f /etc/systemd/system/autoresearch-cockpit.service ]; then
    systemctl restart autoresearch-cockpit.service || true
  fi
fi
EOF

echo "==> [5/5] Verifying dlmm-live-executor.service (and autoresearch-cockpit.service if installed) ..."
sleep 4
ssh "${SSH_OPTS[@]}" "$VPS_HOST" "systemctl is-active dlmm-live-executor.service && journalctl -u dlmm-live-executor.service -n 15 --no-pager && (if [ -f /etc/systemd/system/autoresearch-cockpit.service ]; then systemctl is-active autoresearch-cockpit.service; fi)"
echo "==> Deploy complete: dlmm-live-executor.service (default DRY_RUN=true, LIVE_TRADING_ARMED=false)"
