#!/usr/bin/env bash
# Production VPS Deployer for AutoResearch Pure-SOL Autonomous DLMM Arena (https://dlmm.flowgateai.com)
# Usage: ./scripts/deploy-vps-dlmm.sh [--reset-arena]
set -euo pipefail

RESET_ARENA=0
if [[ "${1:-}" == "--reset-arena" ]]; then
  RESET_ARENA=1
fi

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

echo "==> [1/5] Preparing remote directory structure on $VPS_HOST:$REMOTE_DIR ..."
printf -v mkdir_cmd '%q ' mkdir -p "$REMOTE_DIR/data/raw" "$REMOTE_DIR/data/vendor" "$REMOTE_DIR/data/autopilot" "$REMOTE_DIR/scripts"
ssh "${SSH_OPTS[@]}" "$VPS_HOST" "$mkdir_cmd"

echo "==> Stopping existing service before syncing & dependency install ..."
ssh "${SSH_OPTS[@]}" "$VPS_HOST" "systemctl stop autoresearch-cockpit.service || true"

if [[ "$RESET_ARENA" == "1" ]]; then
  STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
  echo "==> [Reset] Archiving previous autopilot logs to archive-$STAMP ..."
  printf -v archive_dir '%q' "$REMOTE_DIR/data/autopilot/archive-$STAMP"
  printf -v autopilot_glob '%q' "$REMOTE_DIR/data/autopilot"
  ssh "${SSH_OPTS[@]}" "$VPS_HOST" "mkdir -p $archive_dir && mv $autopilot_glob/*.json* $archive_dir/ 2>/dev/null || true"
fi

echo "==> [2/5] Syncing research engine, cockpit UI, pinned IDL & SDK tarball ..."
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
  "$ROOT_DIR/scripts/start-cockpit.sh" "$ROOT_DIR/scripts/patch-bigint-buffer.mjs" "$VPS_HOST:$REMOTE_DIR/scripts/"

echo "==> [3/5] Installing production Node dependencies & V8 BigInt patch in research/live ..."
printf -v live_dir '%q' "$REMOTE_DIR/research/live"
printf -v patch_script '%q' "$REMOTE_DIR/scripts/patch-bigint-buffer.mjs"
ssh "${SSH_OPTS[@]}" "$VPS_HOST" "cd $live_dir && npm ci --omit=dev --ignore-scripts --no-audit --no-fund && node $patch_script"

echo "==> [4/5] Configuring systemd service (autoresearch-cockpit.service) & Caddy (dlmm.flowgateai.com) ..."
ssh "${SSH_OPTS[@]}" "$VPS_HOST" 'bash -s' <<'EOF'
set -euo pipefail

id -u dlmm >/dev/null 2>&1 || useradd --system --home-dir /opt/autoresearch-dlmm --shell /usr/sbin/nologin dlmm

cat >/etc/systemd/system/autoresearch-cockpit.service <<'UNIT'
[Unit]
Description=AutoResearch DLMM Pure-SOL Autonomous Shadow Arena
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=dlmm
Group=dlmm
WorkingDirectory=/opt/autoresearch-dlmm
Environment=NODE_ENV=production
Environment=NODE_OPTIONS=--max-old-space-size=384
Environment=COCKPIT_HOST=127.0.0.1
Environment=COCKPIT_PORT=8791
EnvironmentFile=-/opt/autoresearch-dlmm/.env
ExecStart=/usr/bin/node /opt/autoresearch-dlmm/research/live/cockpit/cockpit-server.mjs --host 127.0.0.1 --port 8791
Restart=always
RestartSec=4
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/autoresearch-dlmm/data

[Install]
WantedBy=multi-user.target
UNIT

if [ ! -f /opt/autoresearch-dlmm/.env ] || ! grep -q '^COCKPIT_AUTH_TOKEN=' /opt/autoresearch-dlmm/.env; then
  touch /opt/autoresearch-dlmm/.env
  printf '\nCOCKPIT_AUTH_TOKEN=%s\n' "$(openssl rand -hex 24)" >> /opt/autoresearch-dlmm/.env
fi
chown root:dlmm /opt/autoresearch-dlmm/.env
chmod 640 /opt/autoresearch-dlmm/.env
chown -R dlmm:dlmm /opt/autoresearch-dlmm/data
chmod 644 /opt/autoresearch-dlmm/data/raw/dlmm-idl.json
chmod -R a+rX /opt/autoresearch-dlmm/research /opt/autoresearch-dlmm/data/vendor

systemctl daemon-reload
systemctl enable autoresearch-cockpit.service
systemctl restart autoresearch-cockpit.service

if ! grep -q '^dlmm\.flowgateai\.com' /etc/caddy/Caddyfile; then
  cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-dlmm
  cat >>/etc/caddy/Caddyfile <<'CADDY'

dlmm.flowgateai.com {
	encode zstd gzip

	header {
		Strict-Transport-Security "max-age=31536000; includeSubDomains"
		X-Content-Type-Options "nosniff"
		X-Frame-Options "DENY"
		Referrer-Policy "no-referrer"
		-Server
	}

	reverse_proxy 127.0.0.1:8791 {
		flush_interval -1
	}
}
CADDY
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  systemctl reload caddy
fi
EOF

echo "==> [5/5] Waiting for autonomous Mainnet pool scan & verifying Pure-SOL service health ..."
sleep 7
ssh "${SSH_OPTS[@]}" "$VPS_HOST" "systemctl is-active autoresearch-cockpit.service && curl -fsS http://127.0.0.1:8791/health"
echo ""
echo "==> Deploy complete: https://dlmm.flowgateai.com"
