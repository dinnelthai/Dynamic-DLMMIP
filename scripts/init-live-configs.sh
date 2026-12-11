#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.." && umask 077
node -e '
const fs = require("fs"), f = process.argv.includes("--force"), idl = "data/raw/dlmm-idl.json"
fs.mkdirSync("data", { recursive: true })
const put = (d, o) => (!f && fs.existsSync(d)) ? console.log("SKIP:", d) :
  (fs.writeFileSync(d, JSON.stringify(o) + "\n", { mode: 0o600 }), console.log("WROTE:", d))
const P1 = "BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y", P2 = "zxTpi4BtaWX3mgdAPoezkMD1hxx8CdeCfrqXMWvSCLX"
const ext = { fallback: true, slippageBps: 50, maxDiscountBps: 200 }
const live = (pool, references) => ({ pool, positions: [], references, autoReferenceDiscovery: true,
  provider: "solana-rpc", idl, pollSeconds: 30, positionPollSeconds: 30, referencePollSeconds: 60,
  historyPollSeconds: 30, maxAgeSeconds: 180, historyPages: 2, historyLimit: 25,
  historyRetention: 4000, historyTimeoutSeconds: 120 })
const term = (pool, researchPools, externalMarket) => ({ pool, researchPools, maxAgeSeconds: 180,
  dynamicCapture: { enabled: true, provider: "solana-rpc", idl }, externalMarket,
  monitoring: { enabled: false, intervalSeconds: 30 },
  walletEvidence: { enabled: true, expectedGenesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" } })
for (const [k, o] of [["live-config-sol-usdc.json", live(P1, ["5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
  "BVRbyLjjfSBcoyiYFuxbgKYnWuiFaF9CSXEa5vdSZ9Hh"])], ["terminal-config-sol-usdc.json",
  term(P1, [], { fallback: false })], ["live-config-meme-sol.json", live(P2,
  ["48M3tRdbVYmEbf5rCTFVAgqCCaZdChVmeg3VPBrmgT8m", "3C6qVymTAwWNKCSspmd1qbUH9avaqhsjgW2yntvEYBXt"])],
 ["terminal-config-meme-sol.json", term(P2, [], ext)],
 ["terminal-config-dual-pool.json", term(P1, [P2], ext)]]) put("data/" + k, o)
' "$@"
