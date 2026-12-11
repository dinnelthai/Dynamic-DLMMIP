#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
NODE="${NODE_BIN:-node}" CP="${COCKPIT_PORT:-8791}" LP="${LIVE_PORT:-8788}"
LC="${LIVE_CONFIG:-data/live-config-basket.json}"
mkdir -p data/run-logs && pid=""
cleanup() { trap - EXIT INT TERM && [ -n "$pid" ] && kill -TERM "$pid" 2>/dev/null || true; }
trap cleanup EXIT && trap 'exit 130' INT && trap 'exit 143' TERM
if ! "$NODE" -e 'require("net").connect(+process.argv[1],"127.0.0.1",function(){this.end()})
  .on("error",()=>process.exit(1))' "$LP" && [ -r "$LC" ]; then
  "$NODE" research/live/state-service.mjs --config "$LC" --port "$LP" >"data/run-logs/cockpit-collector.log" 2>&1 &
  pid=$!
fi
exec "$NODE" research/live/cockpit/cockpit-server.mjs --port "$CP"
