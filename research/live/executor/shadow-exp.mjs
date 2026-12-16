#!/usr/bin/env node
/**
 * Standalone Positive-EV Multi-Arm Shadow Experiment Runner.
 *
 * - Strictly READ-ONLY: never loads a keypair, never builds or sends any transaction,
 *   and never writes to live executor state.
 * - Defaults to data/shadow-exp, SHADOW_EXP_ARMS, excludeCooldownBeforeSlice=true,
 *   fetchMaxCandidates=24, and maxProbePools=12.
 */
import {join, resolve, dirname} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {createShadowAbRunner, SHADOW_EXP_ARMS} from './shadow-ab.mjs';
import {loadRuntimeConfig} from './live-config.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export const SHADOW_EXP_DEFAULTS = Object.freeze({
  dataDir: join(REPO_ROOT, 'data', 'shadow-exp'),
  liveDataDir: join(REPO_ROOT, 'data', 'live-executor'),
  heartbeatMs: 15_000,
  maxProbePools: 12,
  fetchMaxCandidates: 24,
  excludeCooldownBeforeSlice: true
});

export function createShadowExpRunner({
  dataDir = SHADOW_EXP_DEFAULTS.dataDir,
  rpcUrl = 'https://api.mainnet-beta.solana.com',
  arms = SHADOW_EXP_ARMS,
  heartbeatMs = SHADOW_EXP_DEFAULTS.heartbeatMs,
  maxProbePools = SHADOW_EXP_DEFAULTS.maxProbePools,
  fetchMaxCandidates = SHADOW_EXP_DEFAULTS.fetchMaxCandidates,
  excludeCooldownBeforeSlice = SHADOW_EXP_DEFAULTS.excludeCooldownBeforeSlice,
  ...rest
} = {}) {
  return createShadowAbRunner({
    dataDir,
    rpcUrl,
    arms,
    heartbeatMs,
    maxProbePools,
    fetchMaxCandidates,
    excludeCooldownBeforeSlice,
    ...rest
  });
}

async function main() {
  const {values} = parseArgs({
    options: {
      'data-dir': {type: 'string'},
      'live-data-dir': {type: 'string'},
      'heartbeat-ms': {type: 'string'},
      'max-probe-pools': {type: 'string'},
      'fetch-max-candidates': {type: 'string'},
      rpc: {type: 'string'}
    }
  });
  const dataDir = values['data-dir'] || process.env.SHADOW_EXP_DATA_DIR || SHADOW_EXP_DEFAULTS.dataDir;
  const liveDir = values['live-data-dir'] || process.env.EXECUTOR_DATA_DIR || SHADOW_EXP_DEFAULTS.liveDataDir;
  let rpcUrl = values.rpc || process.env.SHADOW_EXP_RPC_URL || process.env.SHADOW_AB_RPC_URL || '';
  if (!rpcUrl) {
    const cfg = await loadRuntimeConfig(liveDir).catch(() => null);
    rpcUrl = cfg?.rpcUrl || process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
  }
  const runner = createShadowExpRunner({
    dataDir,
    rpcUrl,
    heartbeatMs: Number(values['heartbeat-ms']) || SHADOW_EXP_DEFAULTS.heartbeatMs,
    maxProbePools: Number(values['max-probe-pools']) || SHADOW_EXP_DEFAULTS.maxProbePools,
    fetchMaxCandidates: Number(values['fetch-max-candidates']) || SHADOW_EXP_DEFAULTS.fetchMaxCandidates,
    excludeCooldownBeforeSlice: SHADOW_EXP_DEFAULTS.excludeCooldownBeforeSlice,
    onLog: (level, msg) => console.error(`[shadow-exp][${level}] ${msg}`)
  });
  const shutdown = async sig => {
    console.error(`[shadow-exp] ${sig} received, stopping`);
    await runner.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', err => console.error(`[shadow-exp][WARN] unhandledRejection: ${err?.message || err}`));
  console.error(`[shadow-exp] starting arms=${SHADOW_EXP_ARMS.map(a => a.name).join(',')} dataDir=${dataDir}`);
  await runner.start();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(`[shadow-exp] FAILED: ${err?.message || err}`);
    process.exitCode = 1;
  });
}
