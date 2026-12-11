#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)" VPS="${VPS_HOST:-root@198.84.126.51}" REM="/opt/autoresearch-dlmm"
SSH="ssh -i $HOME/.ssh/id_ed25519 -o BatchMode=yes" RST=""
if [ "${1:-}" = "--reset-arena" ]; then
  ARC="$REM/data/autopilot/archive-$(date -u +%Y%m%dT%H%M%SZ)"
  RST="mkdir -p $ARC && mv $REM/data/autopilot/*.json* $ARC/ 2>/dev/null || true"
fi
$SSH "$VPS" "mkdir -p $REM/data/{raw,vendor,autopilot} $REM/scripts && \
  (systemctl stop autoresearch-cockpit.service || true) && $RST"
for p in research/ data/raw/dlmm-idl.json data/vendor/ scripts/start-cockpit.sh scripts/patch-bigint-buffer.mjs; do
  EX=() && [ "$p" = "research/" ] && EX=(--delete --exclude node_modules/ --exclude .DS_Store)
  rsync -az "${EX[@]}" -e "$SSH" "$ROOT/$p" "$VPS:$REM/$p"
done
$SSH "$VPS" "cd $REM/research/live && npm ci --omit=dev --no-audit --no-fund && \
  node $REM/scripts/patch-bigint-buffer.mjs"
$SSH "$VPS" 'bash -s' <<'EOF'
set -euo pipefail
R=/opt/autoresearch-dlmm
id -u dlmm >/dev/null 2>&1 || useradd --system --home-dir "$R" --shell /usr/sbin/nologin dlmm
printf '%s\n' '[Unit]' 'Description=AutoResearch DLMM Pure-SOL Autonomous Shadow Arena' \
  'After=network-online.target' '[Service]' 'User=dlmm' 'Group=dlmm' "WorkingDirectory=$R" \
  'Environment=NODE_ENV=production NODE_OPTIONS=--max-old-space-size=384 COCKPIT_HOST=127.0.0.1 COCKPIT_PORT=8791' \
  "EnvironmentFile=-$R/.env" 'Restart=always' 'RestartSec=4' 'NoNewPrivileges=true' 'PrivateTmp=true' \
  "ExecStart=/usr/bin/node $R/research/live/cockpit/cockpit-server.mjs --host 127.0.0.1 --port 8791" \
  'ProtectSystem=strict' 'ProtectHome=true' "ReadWritePaths=$R/data" '[Install]' 'WantedBy=multi-user.target' \
  >/etc/systemd/system/autoresearch-cockpit.service
grep -q '^COCKPIT_AUTH_TOKEN=' "$R/.env" 2>/dev/null || \
  printf '\nCOCKPIT_AUTH_TOKEN=%s\n' "$(openssl rand -hex 24)" >> "$R/.env"
chown root:dlmm "$R/.env" && chmod 640 "$R/.env" && chown -R dlmm:dlmm "$R/data/autopilot"
systemctl daemon-reload && systemctl enable autoresearch-cockpit.service && \
  systemctl restart autoresearch-cockpit.service
grep -q '^dlmm\.flowgateai\.com' /etc/caddy/Caddyfile || {
  cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-dlmm
  printf 'dlmm.flowgateai.com {\n\tencode zstd gzip\n\treverse_proxy 127.0.0.1:8791 { flush_interval -1 }\n}\n' \
    >>/etc/caddy/Caddyfile
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && systemctl reload caddy
}
EOF
sleep 7 && $SSH "$VPS" "systemctl is-active autoresearch-cockpit.service && curl -fsS http://127.0.0.1:8791/health"
