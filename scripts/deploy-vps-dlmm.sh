#!/usr/bin/env bash
# Production VPS Deployer for AutoResearch Pure-SOL Autonomous DLMM Arena (https://dlmm.flowgateai.com)
# Usage: ./scripts/deploy-vps-dlmm.sh [--reset-arena]
set -euo pipefail

RESET_ARENA=0
if [[ "${1:-}" == "--reset-arena" ]]; then
  RESET_ARENA=1
fi

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
VPS_HOST="root@198.84.126.51"
REMOTE_DIR="/opt/autoresearch-dlmm"
SSH_CMD="ssh -i $HOME/.ssh/id_ed25519 -o BatchMode=yes"
RSYNC_SSH="ssh -i $HOME/.ssh/id_ed25519 -o BatchMode=yes"

echo "==> [1/5] Preparing remote directory structure on $VPS_HOST:$REMOTE_DIR ..."
$SSH_CMD "$VPS_HOST" "mkdir -p $REMOTE_DIR/data/raw $REMOTE_DIR/data/vendor $REMOTE_DIR/data/autopilot $REMOTE_DIR/scripts"

echo "==> Stopping existing service before syncing & dependency install ..."
$SSH_CMD "$VPS_HOST" "systemctl stop autoresearch-cockpit.service || true"

if [[ "$RESET_ARENA" == "1" ]]; then
  STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
  echo "==> [Reset] Archiving previous autopilot logs to archive-$STAMP ..."
  $SSH_CMD "$VPS_HOST" "mkdir -p $REMOTE_DIR/data/autopilot/archive-$STAMP; mv $REMOTE_DIR/data/autopilot/*.json* $REMOTE_DIR/data/autopilot/archive-$STAMP/ 2>/dev/null || true"
fi

echo "==> [2/5] Syncing research engine, cockpit UI, pinned IDL & SDK tarball ..."
rsync -az --delete \
  --exclude 'node_modules/' \
  --exclude '.DS_Store' \
  -e "$RSYNC_SSH" \
  "$ROOT_DIR/research/" "$VPS_HOST:$REMOTE_DIR/research/"

rsync -az \
  -e "$RSYNC_SSH" \
  "$ROOT_DIR/data/raw/dlmm-idl.json" "$VPS_HOST:$REMOTE_DIR/data/raw/dlmm-idl.json"

rsync -az \
  -e "$RSYNC_SSH" \
  "$ROOT_DIR/data/vendor/" "$VPS_HOST:$REMOTE_DIR/data/vendor/"

rsync -az \
  -e "$RSYNC_SSH" \
  "$ROOT_DIR/scripts/start-cockpit.sh" "$ROOT_DIR/scripts/patch-bigint-buffer.mjs" "$VPS_HOST:$REMOTE_DIR/scripts/"

echo "==> [3/5] Installing production Node dependencies & V8 BigInt patch in research/live ..."
$SSH_CMD "$VPS_HOST" "cd $REMOTE_DIR/research/live && npm ci --omit=dev --no-audit --no-fund && node $REMOTE_DIR/scripts/patch-bigint-buffer.mjs"

echo "==> [4/5] Configuring systemd service (autoresearch-cockpit.service) & Caddy (dlmm.flowgateai.com) ..."
$SSH_CMD "$VPS_HOST" 'bash -s' <<'EOF'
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
chown -R dlmm:dlmm /opt/autoresearch-dlmm/data/autopilot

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
$SSH_CMD "$VPS_HOST" "systemctl is-active autoresearch-cockpit.service && curl -fsS http://127.0.0.1:8791/health"
echo ""
echo "==> Deploy complete: https://dlmm.flowgateai.com"
