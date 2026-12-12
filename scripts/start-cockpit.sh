#!/usr/bin/env bash
# Standalone launcher for Shadow Cockpit (port 8791).
# Automatically reuses any running state-service collector, or starts one if idle.
set -eu
cd "$(dirname "$0")/.."

NODE_BIN="${NODE_BIN:-node}"
COCKPIT_PORT="${COCKPIT_PORT:-8791}"
LIVE_PORT="${LIVE_PORT:-8788}"
LIVE_CONFIG="${LIVE_CONFIG:-data/live-config-basket.json}"

mkdir -p data/run-logs

port_listening() {
  "$NODE_BIN" -e 'const net=require("net");const s=net.connect(Number(process.argv[1]),"127.0.0.1",()=>{s.end();process.exit(0)});s.on("error",()=>process.exit(1))' "$1"
}

cockpit_pid=""
started_collector_pid=""
cleanup() {
  trap - EXIT INT TERM
  if [ -n "$cockpit_pid" ]; then
    kill -TERM "$cockpit_pid" 2>/dev/null || true
    wait "$cockpit_pid" 2>/dev/null || true
  fi
  if [ -n "$started_collector_pid" ]; then
    kill -TERM "$started_collector_pid" 2>/dev/null || true
    wait "$started_collector_pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if ! port_listening "$LIVE_PORT" && [ -r "$LIVE_CONFIG" ]; then
  echo "Starting background live Mainnet collector on 127.0.0.1:$LIVE_PORT..."
  "$NODE_BIN" research/live/state-service.mjs --config "$LIVE_CONFIG" --port "$LIVE_PORT" >"data/run-logs/cockpit-collector.log" 2>&1 &
  started_collector_pid=$!
else
  echo "Using Cockpit direct RPC / local snapshot mode."
fi

echo "Launching Shadow Cockpit on http://127.0.0.1:$COCKPIT_PORT ..."
"$NODE_BIN" research/live/cockpit/cockpit-server.mjs --port "$COCKPIT_PORT" &
cockpit_pid=$!
wait "$cockpit_pid"
