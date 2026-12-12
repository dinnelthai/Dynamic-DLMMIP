#!/usr/bin/env bash
# Initialize gitignored data/*-config-*.json templates for SOL/USDC and X/SOL pools.
set -eu
cd "$(dirname "$0")/.."
umask 077
FORCE=0
if [ "${1:-}" = "--force" ]; then FORCE=1; fi
mkdir -p data

write_cfg(){
  local dst="$1"
  if [ -e "$dst" ] && [ "$FORCE" -ne 1 ]; then
    echo "SKIP (exists): $dst (pass --force to overwrite)"
    cat >/dev/null
    return 0
  fi
  cat >"$dst"
  chmod 600 "$dst"
  echo "WROTE: $dst"
}

write_cfg data/live-config-sol-usdc.json << 'JSON_EOF'
{
  "pool": "BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y",
  "positions": [],
  "references": [
    "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
    "BVRbyLjjfSBcoyiYFuxbgKYnWuiFaF9CSXEa5vdSZ9Hh"
  ],
  "autoReferenceDiscovery": true,
  "provider": "solana-rpc",
  "idl": "data/raw/dlmm-idl.json",
  "pollSeconds": 30,
  "positionPollSeconds": 30,
  "referencePollSeconds": 60,
  "historyPollSeconds": 30,
  "maxAgeSeconds": 180,
  "historyPages": 2,
  "historyLimit": 25,
  "historyRetention": 4000,
  "historyTimeoutSeconds": 120
}
JSON_EOF

write_cfg data/terminal-config-sol-usdc.json << 'JSON_EOF'
{
  "pool": "BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y",
  "researchPools": [],
  "maxAgeSeconds": 180,
  "dynamicCapture": {
    "enabled": true,
    "provider": "solana-rpc",
    "idl": "data/raw/dlmm-idl.json"
  },
  "externalMarket": {
    "fallback": false
  },
  "monitoring": {
    "enabled": false,
    "intervalSeconds": 30
  },
  "walletEvidence": {
    "enabled": true,
    "expectedGenesisHash": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
  }
}
JSON_EOF

write_cfg data/live-config-meme-sol.json << 'JSON_EOF'
{
  "pool": "zxTpi4BtaWX3mgdAPoezkMD1hxx8CdeCfrqXMWvSCLX",
  "positions": [],
  "references": [
    "48M3tRdbVYmEbf5rCTFVAgqCCaZdChVmeg3VPBrmgT8m",
    "3C6qVymTAwWNKCSspmd1qbUH9avaqhsjgW2yntvEYBXt"
  ],
  "autoReferenceDiscovery": true,
  "provider": "solana-rpc",
  "idl": "data/raw/dlmm-idl.json",
  "pollSeconds": 30,
  "positionPollSeconds": 30,
  "referencePollSeconds": 60,
  "historyPollSeconds": 30,
  "maxAgeSeconds": 180,
  "historyPages": 2,
  "historyLimit": 25,
  "historyRetention": 4000,
  "historyTimeoutSeconds": 120
}
JSON_EOF

write_cfg data/terminal-config-meme-sol.json << 'JSON_EOF'
{
  "pool": "zxTpi4BtaWX3mgdAPoezkMD1hxx8CdeCfrqXMWvSCLX",
  "researchPools": [],
  "maxAgeSeconds": 180,
  "dynamicCapture": {
    "enabled": true,
    "provider": "solana-rpc",
    "idl": "data/raw/dlmm-idl.json"
  },
  "externalMarket": {
    "fallback": true,
    "slippageBps": 50,
    "maxDiscountBps": 200
  },
  "monitoring": {
    "enabled": false,
    "intervalSeconds": 30
  },
  "walletEvidence": {
    "enabled": true,
    "expectedGenesisHash": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
  }
}
JSON_EOF

write_cfg data/terminal-config-dual-pool.json << 'JSON_EOF'
{
  "pool": "BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y",
  "researchPools": [
    "zxTpi4BtaWX3mgdAPoezkMD1hxx8CdeCfrqXMWvSCLX"
  ],
  "maxAgeSeconds": 180,
  "dynamicCapture": {
    "enabled": true,
    "provider": "solana-rpc",
    "idl": "data/raw/dlmm-idl.json"
  },
  "externalMarket": {
    "fallback": true,
    "slippageBps": 50,
    "maxDiscountBps": 200
  },
  "monitoring": {
    "enabled": false,
    "intervalSeconds": 30
  },
  "walletEvidence": {
    "enabled": true,
    "expectedGenesisHash": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
  }
}
JSON_EOF

write_cfg data/live-config-basket.json << 'JSON_EOF'
{
  "pool": "EXWUUH9Au6XimBjgaJ5RxP1ZfWz6JVxzjs8cNRyyxLNr",
  "positions": [],
  "references": [],
  "autoReferenceDiscovery": true,
  "provider": "solana-rpc",
  "idl": "data/raw/dlmm-idl.json",
  "pollSeconds": 30,
  "positionPollSeconds": 30,
  "referencePollSeconds": 60,
  "historyPollSeconds": 30,
  "maxAgeSeconds": 180,
  "historyPages": 2,
  "historyLimit": 25,
  "historyRetention": 4000,
  "historyTimeoutSeconds": 120
}
JSON_EOF

write_cfg data/terminal-config-basket.json << 'JSON_EOF'
{
  "pool": "EXWUUH9Au6XimBjgaJ5RxP1ZfWz6JVxzjs8cNRyyxLNr",
  "researchPools": [],
  "maxAgeSeconds": 180,
  "dynamicCapture": {
    "enabled": true,
    "provider": "solana-rpc",
    "idl": "data/raw/dlmm-idl.json"
  },
  "externalMarket": {
    "fallback": true,
    "slippageBps": 50,
    "maxDiscountBps": 200
  },
  "monitoring": {
    "enabled": false,
    "intervalSeconds": 30
  },
  "walletEvidence": {
    "enabled": true,
    "expectedGenesisHash": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
  }
}
JSON_EOF
