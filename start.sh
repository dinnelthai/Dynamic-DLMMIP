#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")" && umask 077
NODE="${NODE_BIN:-node}" LP="${LIVE_PORT:-8788}" EP="${EXTRA_LIVE_PORT:-8789}" WP="${WEB_PORT:-8790}"
LIVE_CFG="${LIVE_CONFIG:-data/live-config-basket.json}" EXTRA_CFG="${EXTRA_LIVE_CONFIG:-}"
TERM_CFG="${TERMINAL_CONFIG:-data/terminal-config-basket.json}"
command -v "$NODE" >/dev/null && command -v curl >/dev/null || { echo "Node 22 and curl required." && exit 1; }
for c in "$LIVE_CFG" "$TERM_CFG" ${EXTRA_CFG:+"$EXTRA_CFG"}; do [ -r "$c" ] || { echo "Missing $c" && exit 1; }; done
port_free() { "$NODE" -e 'require("net").createServer().on("error",()=>process.exit(1))' \
  -e '.listen(+process.argv[1],"127.0.0.1",function(){this.close()})' "$1"; }
stop_old() {
  port_free "$1" && return 0
  local pids pid cmd cwd i
  pids=$(command -v lsof >/dev/null && lsof -nP -tiTCP:"$1" -sTCP:LISTEN || true) && [ -n "$pids" ] || return 1
  for pid in $pids; do
    cmd=$(ps -p "$pid" -o command= 2>/dev/null || true)
    cwd=$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)
    [[ "$cmd" == *"research/live/$2 "* && "$cwd" = "$(pwd -P)" ]] && kill -TERM "$pid" 2>/dev/null || return 1
  done
  for i in {1..60}; do kill -0 $pids 2>/dev/null || { port_free "$1" && return 0; } && sleep 1; done && return 1
}
stop_old "$WP" terminal-server.mjs && stop_old "$LP" state-service.mjs
[ -n "$EXTRA_CFG" ] && stop_old "$EP" state-service.mjs
mkdir -p data/run-logs && LOG_DIR=$(mktemp -d "data/run-logs/run-$(date +%Y%m%d-%H%M%S)-XXXXXX")
ln -sfn "$(basename "$LOG_DIR")" data/run-logs/latest && PIDS=() NAMES=() LOGS=()
cleanup() { trap - EXIT INT TERM && kill -TERM "${PIDS[@]}" 2>/dev/null || true && wait 2>/dev/null || true; }
trap cleanup EXIT && trap 'exit 130' INT && trap 'exit 143' TERM
start_svc() {
  "$NODE" "research/live/$1" --config "$2" --port "$3" >"$4" 2>&1 &
  local pid=$! i
  PIDS+=("$pid") NAMES+=("$5") LOGS+=("$4")
  for i in {1..60}; do
    kill -0 "$pid" 2>/dev/null && curl -fsS --max-time 1 -H "Host: 127.0.0.1:$3" \
      "http://127.0.0.1:$3/health" >/dev/null 2>&1 && return 0
    kill -0 "$pid" 2>/dev/null && sleep 1 || break
  done
  tail -n 20 "$4" 2>/dev/null || true && return 1
}
start_svc state-service.mjs "$LIVE_CFG" "$LP" "$LOG_DIR/collector.log" "collector:$LP"
[ -n "$EXTRA_CFG" ] && start_svc state-service.mjs "$EXTRA_CFG" "$EP" "$LOG_DIR/extra.log" "extra:$EP"
start_svc terminal-server.mjs "$TERM_CFG" "$WP" "$LOG_DIR/terminal.log" "terminal:$WP"
echo "Terminal: http://127.0.0.1:$WP | Status: ./scripts/status-live.sh | Logs: $LOG_DIR/"
while sleep 2; do
  for i in "${!PIDS[@]}"; do
    kill -0 "${PIDS[$i]}" 2>/dev/null || { echo "[CRASH] ${NAMES[$i]}" && tail -n 20 "${LOGS[$i]}" || true && exit 1; }
  done
done
