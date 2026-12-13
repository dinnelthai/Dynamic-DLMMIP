#!/usr/bin/env node
import {readFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {SIM_WALLET_PUBKEY} from '../research/live/cockpit/tx-xray.mjs';
import {loadWalletKeypair} from '../research/live/executor/tx-executor.mjs';
import {runEmergencyFlatten} from '../research/live/executor/jupiter-liquidator.mjs';
import {redactSecrets} from '../research/live/executor/risk-guard.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const DEFAULT_IDL_PATH = join(REPO_ROOT, 'data', 'raw', 'dlmm-idl.json');

export {runEmergencyFlatten};

async function loadDotEnvNonOverwriting(envPath) {
  let raw;
  try {
    raw = await readFile(envPath, 'utf8');
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const cleaned = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eq = cleaned.indexOf('=');
    if (eq <= 0) continue;
    const key = cleaned.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || process.env[key] !== undefined) continue;
    let val = cleaned.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

async function main() {
  await loadDotEnvNonOverwriting(join(REPO_ROOT, '.env'));

  const {values} = parseArgs({
    options: {
      'dry-run': {type: 'boolean', default: false},
      execute: {type: 'boolean', default: false},
      wallet: {type: 'string'},
      keypair: {type: 'string'},
      rpc: {type: 'string'},
      'unwrap-wsol': {type: 'boolean', default: false},
      'max-slippage-bps': {type: 'string', default: '200'},
      'max-price-impact-pct': {type: 'string', default: '35.0'},
      json: {type: 'boolean', default: false},
      help: {type: 'boolean', default: false}
    }
  });

  if (values.help) {
    console.log(
      'Usage: node scripts/emergency-flatten.mjs [--dry-run | --execute] [--wallet PUBKEY] [--keypair PATH] [--rpc URL] [--unwrap-wsol] [--max-slippage-bps 200] [--max-price-impact-pct 35.0] [--json]\n' +
      'Safety: Defaults to --dry-run (simulateTransaction only). --execute additionally requires LIVE_TRADING_ARMED=true and a 0600 keypair.'
    );
    return;
  }

  if (values['dry-run'] && values.execute) {
    throw new Error('CANNOT_SPECIFY_BOTH_DRY_RUN_AND_EXECUTE');
  }

  const executeMode = Boolean(values.execute);
  const dryRun = !executeMode;
  const liveTradingArmed = executeMode && process.env.LIVE_TRADING_ARMED === 'true';

  if (executeMode && !liveTradingArmed) {
    throw new Error('LIVE_EXECUTION_BLOCKED: set LIVE_TRADING_ARMED=true to allow --execute');
  }

  let walletKeypair = null;
  let walletPubkey = values.wallet || process.env.EXECUTOR_WALLET_PUBKEY || null;
  let walletSource = values.wallet ? 'CLI_WALLET' : 'ENV_WALLET';

  if (executeMode || values.keypair || process.env.EXECUTOR_KEYPAIR_PATH || process.env.EXECUTOR_KEYPAIR_JSON) {
    walletKeypair = await loadWalletKeypair({keypairPath: values.keypair || process.env.EXECUTOR_KEYPAIR_PATH || null});
    walletPubkey = walletKeypair.publicKey.toBase58();
    walletSource = 'KEYPAIR';
  } else if (!walletPubkey && dryRun) {
    walletPubkey = SIM_WALLET_PUBKEY;
    walletSource = 'DRY_RUN_DEFAULT_PUBKEY';
  }

  const maxPriceImpactPct = Number(values['max-price-impact-pct']);
  if (!Number.isFinite(maxPriceImpactPct) || maxPriceImpactPct <= 0 || maxPriceImpactPct > 99) {
    throw new Error(`INVALID_MAX_PRICE_IMPACT_PCT:${values['max-price-impact-pct']}`);
  }

  const report = await runEmergencyFlatten({
    walletPubkey,
    walletKeypair,
    walletSource,
    rpcUrl: values.rpc || process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
    idlPath: DEFAULT_IDL_PATH,
    dryRun,
    liveTradingArmed,
    unwrapWsol: Boolean(values['unwrap-wsol']),
    maxSlippageBps: Number(values['max-slippage-bps']) || 200,
    maxAllowedPriceImpactPct: maxPriceImpactPct
  });

  if (executeMode && !report.allFlattenedOk) {
    process.exitCode = 1;
  }

  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`[emergency-flatten] mode=${report.mode} wallet=${report.wallet} (${report.walletSource}) slot=${report.slot}`);
  console.log(`  initialNavSol=${report.initialNavSol.toFixed(6)} SOL | positions=${report.summary.positionsProcessed}/${report.summary.positionsDiscovered} | tokensToLiquidate=${report.summary.tokensLiquidated}/${report.summary.tokensDiscoveredToLiquidate} | emptyAtas=${report.summary.emptyAtasReclaimed}`);
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(`[emergency-flatten] FAILED: ${redactSecrets(err?.message || err, [process.env.JUPITER_API_KEY])}`);
    process.exitCode = 1;
  });
}
