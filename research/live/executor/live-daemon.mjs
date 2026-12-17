#!/usr/bin/env node
import {appendFile, chmod, mkdir, readFile, stat, unlink} from 'node:fs/promises';
import {createServer} from 'node:net';
import {dirname, join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {fileURLToPath, pathToFileURL} from 'node:url';
import anchor from '@coral-xyz/anchor';
import {Connection, PublicKey} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync
} from '@solana/spl-token';
import {IntegerKernel as K} from '../../integer.mjs';
import sdk from '../sdk-runtime.mjs';
import {
  computeEffectiveVolatilityState,
  q64ToHumanPrice,
  POSITION_RENT_SOL
} from '../cockpit/simulator-core.mjs';
import {SIM_WALLET_PUBKEY} from '../cockpit/tx-xray.mjs';
import {createDirectOnChainFetcher} from '../cockpit/onchain-fetcher.mjs';
import {
  WSOL_MINT,
  DECISION_SIGNALS,
  screenLiveCandidate,
  computeDynamicPositionSizeSol,
  createPositiveEvPolicyEngine
} from './positive-ev-policy.mjs';
import {
  createChainReconciler,
  restoreExecutorStateFromSnapshot
} from './chain-reconciler.mjs';
import {
  createJsonRpcCaller,
  createTxExecutor,
  loadWalletKeypair
} from './tx-executor.mjs';
import {
  ATA_RENT_SOL,
  DEFAULT_URGENT_SLIPPAGE_LADDER_BPS,
  createJupiterLiquidator,
  runEmergencyFlatten
} from './jupiter-liquidator.mjs';
import {
  createRiskGuard,
  DEFAULT_RISK_DATA_DIR,
  extractUrlPathSecrets,
  maskRpcUrlForDisplay,
  redactSecrets,
  resolveRiskConfigFromEnv,
  writeFileAtomic0600
} from './risk-guard.mjs';
import {
  CONTROL_SOCKET_FILENAME,
  LIVE_STATUS_FILENAME,
  createRpcQuotaTracker,
  deriveWsUrlFromRpc,
  executePureSolWithdrawal,
  initIsolatedHotWallet,
  loadRuntimeConfig,
  maskRuntimeConfig,
  readWithdrawLock,
  saveRuntimeConfig,
  sendControlCommand
} from './live-config.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..', '..', '..');
const DEFAULT_IDL_PATH = join(REPO_ROOT, 'data', 'raw', 'dlmm-idl.json');

export const DEFAULT_HEARTBEAT_MS = 10_000;
export const DEFAULT_LEDGER_FILENAME = 'realized-ledger.jsonl';
export const DEFAULT_ENTRY_META_FILENAME = 'entry-meta.json';
export const DEFAULT_METEORA_PAIRS_API = 'https://dlmm.datapi.meteora.ag/pools';
export const DEFAULT_DRY_RUN_SIM_COOLDOWN_MS = 300_000;
export const DEFAULT_SPAM_MINT_QUARANTINE_MS = 30 * 60_000;
export const DEFAULT_SAFETY_REJECT_TTL_MS = 30 * 60_000;
export const DEFAULT_MAX_SNAPSHOT_AGE_MS = 15_000;
export const ECONOMICALLY_UNSWAPPABLE_DUST_SOL = 0.00005;
export const UNROUTABLE_DUST_QUARANTINE_SOL = 0.0005;

export const MINT_LEVEL_SAFETY_REJECT_CODES = Object.freeze(new Set([
  'TOKEN_2022_TRANSFER_FEE_TOO_HIGH',
  'TRANSFER_FEE_TOO_HIGH',
  'FREEZE_AUTHORITY_RISK',
  'FREEZE_AUTHORITY_PRESENT',
  'TOKEN_2022_PERMANENT_DELEGATE',
  'PERMANENT_DELEGATE_PRESENT',
  'TOKEN_2022_TRANSFER_HOOK',
  'TRANSFER_HOOK_PRESENT',
  'TOKEN_2022_NON_TRANSFERABLE'
]));

export const PERMANENT_SAFETY_REJECT_CODES = Object.freeze(new Set([
  ...MINT_LEVEL_SAFETY_REJECT_CODES,
  'FARMED_POOL_BLOCKED',
  'POOL_DISABLED',
  'NON_SOL_QUOTE_BLOCKED'
]));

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

export {deriveWsUrlFromRpc, sendControlCommand};

const REJECT_REASON_ZH = Object.freeze({
  PRICE_SERIES_WARMING_UP: '价格样本预热中（等待链上采样达标）',
  VR4_NON_CONSOLIDATING: 'VR(4) 过高，行情非震荡区间',
  EFFICIENCY_TRENDING: '路径效率过高，处于单边趋势中',
  STRESS_DUMP: '检测到急跌/砸盘风险，禁止入场',
  DOWNTREND_BLOCKED: '中期持续下跌趋势（接飞刀拦截），暂避入场',
  TOXIC_FLOW_30S_BLOCKED: '30秒有毒流 Markout 超标，暂避入场',
  FLAT_QUANTIZED_PRICE_SERIES: '价格无实质跳动，等待真实波动',
  NEGATIVE_EV_NO_LP: 'Feynman-Kac 净期望收益为负，持纯 SOL 观望',
  SHALLOW_EXIT_DEPTH: '池子 SOL 退出深度不足',
  INSUFFICIENT_DECODED_BID_BINS: '可用买盘 Bin 数量不足',
  INSUFFICIENT_ALLOC_SOL: '可分配 SOL 低于最小开仓门槛',
  FARMED_POOL_BLOCKED: '含激励 Farm 池，已拦截',
  NON_SOL_QUOTE_BLOCKED: '非 */SOL 计价池，已拦截',
  FREEZE_AUTHORITY_RISK: '代币存在 Freeze Authority 风险',
  POOL_DISABLED: '池子状态已禁用',
  TOKEN_2022_TRANSFER_FEE_TOO_HIGH: 'Token-2022 转账税过高',
  TOKEN_2022_PERMANENT_DELEGATE: 'Token-2022 存在永久授权风险',
  TOKEN_2022_TRANSFER_HOOK: 'Token-2022 存在 TransferHook 风险',
  TOKEN_2022_NON_TRANSFERABLE: 'Token-2022 不可转移',
  MEME_FRESH_BLOCKED: '新币/低成熟度 Meme，不满足准入分层',
  STABLE_OR_EXCLUDED_ASSET: '稳定币或排除资产',
  DEAD_FLOW: '24h 成交量或手续费过低',
  FEE_TOO_HIGH: '池子费率过高',
  SKIPPED_DUPLICATE_MINT_X: '同币种已有活跃仓位或冷却中',
  DRY_RUN_COOLDOWN: '模拟开仓冷却期内',
  POOL_STOP_LOSS_COOLDOWN: '该池近期触发止损，实盘冷却保护中',
  GLOBAL_BREAKDOWN_PAUSE: '多池共振止损，全局单边下跌休眠避险中',
  OPEN_PAUSED: '风控暂停开仓中'
});

function translateRejectReasonZh(rejectCode, fallbackReason = '') {
  if (rejectCode && REJECT_REASON_ZH[rejectCode]) {
    return REJECT_REASON_ZH[rejectCode];
  }
  return fallbackReason || rejectCode || '未满足入场条件';
}

/**
 * Decode Meteora LbPair bytes received directly from a WebSocket onAccountChange notification,
 * including effective lazy volatility decay and collectFeeMode for accurate toxic-flow tracking.
 */
export function decodeLbPairWsBytes(data, coder, nowSec = Math.floor(Date.now() / 1000)) {
  if (!Buffer.isBuffer(data) || data.length < 200) {
    throw new Error('LB_PAIR_WS_BYTES_TOO_SHORT');
  }
  const pair = coder.decode('LbPair', data);
  const activeId = Number(pair.active_id);
  const binStep = Number(pair.bin_step);
  if (!Number.isInteger(activeId) || !(binStep > 0)) {
    throw new Error('LB_PAIR_WS_INVALID_FIELDS');
  }
  const p = pair.parameters ?? {};
  const vp = pair.v_parameters ?? {};
  const baseFactor = Number(p.base_factor ?? 10000);
  const baseFeePowerFactor = Number(p.base_fee_power_factor ?? 0);
  const variableFeeControl = Number(p.variable_fee_control ?? 0);
  const protocolShare = Number(p.protocol_share ?? 500);
  const collectFeeMode = Number(p.collect_fee_mode ?? 0);
  const {volatilityAccumulator, volatilityReference, indexReference} = computeEffectiveVolatilityState(p, vp, activeId, nowSec);
  const rate = K.feeRate({
    binStep: BigInt(binStep),
    baseFactor: BigInt(baseFactor),
    baseFeePowerFactor: BigInt(baseFeePowerFactor),
    variableFeeControl: BigInt(variableFeeControl),
    volatilityAccumulator: BigInt(volatilityAccumulator)
  });
  const totalFeeBps = Number(rate.total) / 1e5;
  const baseFeeBps = Math.min(totalFeeBps, Number(rate.base) / 1e5);
  return {
    activeId,
    binStep,
    mintX: new PublicKey(pair.token_x_mint).toBase58(),
    mintY: new PublicKey(pair.token_y_mint).toBase58(),
    vaultX: new PublicKey(pair.reserve_x).toBase58(),
    vaultY: new PublicKey(pair.reserve_y).toBase58(),
    feeParams: {
      baseFactor,
      baseFeePowerFactor,
      variableFeeControl,
      volatilityAccumulator,
      volatilityReference,
      indexReference,
      protocolShare,
      collectFeeMode,
      baseFeeBps,
      variableFeeBps: Math.max(0, totalFeeBps - baseFeeBps),
      totalFeeBps
    }
  };
}

/**
 * Default Meteora TokenX/SOL candidate pool fetcher pre-screened via Section 0 `screenLiveCandidate`.
 * Capped to `maxCandidates` (default 4) RPC probes per heartbeat cycle. Never throws into daemon loop.
 */
export function createDefaultMeteoraCandidateFetcher({
  fetcher = fetch,
  apiUrl = process.env.METEORA_PAIRS_API_URL || DEFAULT_METEORA_PAIRS_API,
  maxCandidates = 4,
  timeoutMs = 8000,
  isExcluded = null,
  screenConfig = {},
  onError = () => {}
} = {}) {
  const lastScanStats = {apiScanned: 0, tierAdmitted: 0, updatedAtMs: 0};
  async function fetchDefaultCandidates(opts = {}) {
    const cap = Math.max(1, Math.min(50, Math.trunc(Number(opts?.maxCandidates ?? maxCandidates) || 4)));
    try {
      const qs = new URLSearchParams({
        page: '1',
        page_size: '50',
        query: WSOL_MINT,
        sort_by: 'volume_24h:desc'
      });
      const res = await fetcher(`${apiUrl}?${qs.toString()}`, {
        method: 'GET',
        headers: {'accept': 'application/json'},
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error'
      });
      if (!res.ok) return [];
      const payload = await res.json();
      const rawList = Array.isArray(payload?.data)
        ? payload.data
        : (Array.isArray(payload?.pairs) ? payload.pairs : (Array.isArray(payload) ? payload : []));

      const admitted = [];
      for (const raw of rawList) {
        const screened = screenLiveCandidate(raw, screenConfig);
        if (!screened.admitted) continue;
        if (typeof isExcluded === 'function' && isExcluded({pool: screened.pool, mintX: screened.mintX})) {
          continue;
        }
        const currentPrice = Number(raw.current_price ?? raw.currentPrice) || 0;
        admitted.push({
          ...raw,
          pool: screened.pool,
          mintX: screened.mintX,
          mintY: screened.mintY,
          symbolX: screened.symbolX,
          decimalsX: screened.decimalsX,
          decimalsY: screened.decimalsY,
          currentPrice,
          binStep: screened.binStep,
          baseFeePct: screened.baseFeePct,
          dynFeePct: screened.dynFeePct,
          tvl: screened.tvl,
          fees24h: screened.fees24h,
          fees30m: screened.fees30m,
          vol24h: screened.vol24h,
          holders: screened.holders,
          marketCap: screened.marketCap,
          solUsd: screened.solUsd,
          assetTier: screened.assetTier
        });
      }

      lastScanStats.apiScanned = rawList.length;
      lastScanStats.tierAdmitted = admitted.length;
      lastScanStats.updatedAtMs = Date.now();

      admitted.sort((a, b) => (b.fees24h / Math.max(1, b.tvl)) - (a.fees24h / Math.max(1, a.tvl)));
      return admitted.slice(0, cap);
    } catch (err) {
      onError(err);
      return [];
    }
  }
  fetchDefaultCandidates.getLastScanStats = () => ({...lastScanStats});
  return fetchDefaultCandidates;
}

/**
 * Non-blocking Telegram Bot notifier.
 * No-op when unconfigured; never throws into the daemon loop; never logs or leaks secrets.
 */
export function createTelegramNotifier({
  botToken = process.env.TELEGRAM_BOT_TOKEN || '',
  chatId = process.env.TELEGRAM_CHAT_ID || '',
  fetcher = fetch,
  timeoutMs = 6000,
  extraSecrets = [],
  onError = () => {}
} = {}) {
  const token = String(botToken || '').trim();
  const chat = String(chatId || '').trim();
  const enabled = Boolean(token && chat);
  const secrets = [token, ...extraSecrets].filter(Boolean);
  let sentCount = 0;
  let errorCount = 0;

  async function send(text, {parseMode = null} = {}) {
    if (!enabled) return {sent: false, skipped: true};
    const safeText = redactSecrets(String(text || ''), secrets).slice(0, 3900);
    const body = {
      chat_id: chat,
      text: safeText,
      disable_web_page_preview: true
    };
    if (parseMode) body.parse_mode = parseMode;

    try {
      const res = await fetcher(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error'
      });
      if (!res.ok) {
        errorCount++;
        onError(new Error(`TELEGRAM_HTTP_${res.status}`));
        return {sent: false, status: res.status};
      }
      sentCount++;
      return {sent: true, status: res.status};
    } catch (err) {
      errorCount++;
      const safeErr = new Error(redactSecrets(err?.message || 'TELEGRAM_SEND_FAILED', secrets));
      onError(safeErr);
      return {sent: false, error: safeErr.message};
    }
  }

  return {
    enabled,
    send,
    getStats: () => ({enabled, sentCount, errorCount})
  };
}

/**
 * Create a real Solana WebSocket LbPair subscriber backed by @solana/web3.js Connection.
 * Supports null-data guards and full Connection recreation on reconnect.
 */
export function createSolanaWsSubscriber({
  rpcUrl,
  wsUrl = null,
  commitment = 'confirmed'
}) {
  const resolvedWsUrl = wsUrl || deriveWsUrlFromRpc(rpcUrl);
  let connection = new Connection(rpcUrl, {commitment, wsEndpoint: resolvedWsUrl});
  const activeIds = new Set();
  let lastSubscribeAt = 0;

  return {
    wsUrl: resolvedWsUrl,
    subscribe(poolAddress, onUpdate) {
      lastSubscribeAt = Date.now();
      const pubkey = new PublicKey(poolAddress);
      const subId = connection.onAccountChange(
        pubkey,
        (accountInfo, context) => {
          if (!accountInfo?.data || accountInfo.data.length === 0) return;
          onUpdate({
            pool: poolAddress,
            data: Buffer.from(accountInfo.data),
            slot: Number(context?.slot ?? 0),
            receivedAt: Date.now()
          });
        },
        commitment
      );
      activeIds.add(subId);
      return subId;
    },
    async unsubscribe(subId) {
      activeIds.delete(subId);
      try {
        await connection.removeAccountChangeListener(subId);
      } catch {
        // Ignore already-closed socket errors
      }
    },
    isConnecting() {
      const ws = connection._rpcWebSocket;
      if (!ws) return false;
      if (ws.socket?.readyState === 0) return true;
      const rs = ws.socket?.readyState;
      if (ws.ready !== true && rs !== 2 && rs !== 3 && lastSubscribeAt > 0 && (Date.now() - lastSubscribeAt) < 5000) {
        return true;
      }
      return false;
    },
    isConnected() {
      const ws = connection._rpcWebSocket;
      if (!ws) return true;
      if (ws.ready === true || ws.socket?.readyState === 1 || ws.socket?.readyState === 0) return true;
      const rs = ws.socket?.readyState;
      if (rs !== 2 && rs !== 3 && lastSubscribeAt > 0 && (Date.now() - lastSubscribeAt) < 5000) {
        return true;
      }
      return false;
    },
    async reconnect() {
      const ids = [...activeIds];
      activeIds.clear();
      lastSubscribeAt = 0;
      await Promise.all(ids.map(id => connection.removeAccountChangeListener(id).catch(() => {})));
      try {
        connection._rpcWebSocket?.close?.();
      } catch {
        // Ignore socket close error
      }
      connection = new Connection(rpcUrl, {commitment, wsEndpoint: resolvedWsUrl});
    },
    async close() {
      const ids = [...activeIds];
      activeIds.clear();
      await Promise.all(ids.map(id => connection.removeAccountChangeListener(id).catch(() => {})));
      try {
        connection._rpcWebSocket?.close?.();
      } catch {
        // Ignore socket close error
      }
    }
  };
}

/**
 * Append a structured realized-ledger JSONL record (0600 permissions).
 */
export async function appendRealizedLedgerRecord(ledgerPath, record) {
  const absPath = resolve(ledgerPath);
  const dir = dirname(absPath);
  await mkdir(dir, {recursive: true, mode: 0o700});
  if (process.platform !== 'win32') {
    await chmod(dir, 0o700).catch(() => {});
  }
  const line = JSON.stringify({
    schemaVersion: 1,
    ts: new Date().toISOString(),
    ...record
  }) + '\n';
  await appendFile(absPath, line, {encoding: 'utf8', mode: 0o600});
  if (process.platform !== 'win32') {
    await chmod(absPath, 0o600).catch(() => {});
  }
}

/**
 * Create the Live Pure-SOL Positive-EV Execution Daemon:
 * - WebSocket <1s instant breakdown stop-loss (+ Jupiter liquidation) & pure-SOL bounce harvest
 * - Per-pool & per-mint in-flight mutexes + single-flight heartbeat mutex + graceful drain on stop()
 * - 10s heartbeat fallback: Truth-from-Chain reconciliation, daily drawdown kill-switch with crash-safe
 *   flatten retry, WS subscription recovery + health circuit breaker, empty shell & residual Token X cleanup,
 *   and positive-EV entry evaluation with native SOL rent + multi-open WSOL tracking
 * - Persistent 0600 entry-meta.json, realized ledger JSONL, secret-redacted Telegram Bot alerts.
 */
export function createLiveDaemon({
  walletPubkey = null,
  walletKeypair = null,
  rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  wsUrl = process.env.SOLANA_WS_URL || null,
  rpcCall = null,
  fetcher = fetch,
  jupiterApiBase = process.env.JUPITER_API_BASE || undefined,
  jupiterApiKey = process.env.JUPITER_API_KEY || undefined,
  telegramBotToken = process.env.TELEGRAM_BOT_TOKEN || '',
  telegramChatId = process.env.TELEGRAM_CHAT_ID || '',
  idlPath = DEFAULT_IDL_PATH,
  dataDir = DEFAULT_RISK_DATA_DIR,
  positionsDir = null,
  ledgerPath = null,
  entryMetaPath = null,
  statusPath = null,
  controlSocketPath = null,
  enableControlSocket = undefined,
  dryRun = process.env.DRY_RUN !== 'false',
  liveTradingArmed = process.env.LIVE_TRADING_ARMED === 'true',
  paused: initialPaused = false,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  pausedIdleReconcileIntervalMs = 60_000,
  drainTimeoutMs = 20_000,
  dryRunSimCooldownMs = DEFAULT_DRY_RUN_SIM_COOLDOWN_MS,
  dryRunSimExitCooldownMs = DEFAULT_DRY_RUN_SIM_COOLDOWN_MS,
  enableDefaultCandidateScanner = false,
  maxCandidatesWhenIdle = 6,
  maxCandidatesWhenActive = 4,
  excludeCooldownBeforeSlice = false,
  keepWarmDuringCooldown = false,
  dynamicSizingConfig = null,
  zanMonthlyCreditLimit = 50_000_000,
  zanDailyCreditBudget = null,
  pauseShadowArenaWhenLiveRunning = true,
  riskConfig = {},
  policyConfig = {},
  initialRuntimeConfig = null,
  reconciler = null,
  txExecutor = null,
  liquidator = null,
  policyEngine = null,
  riskGuard = null,
  wsSubscriber = null,
  telegram = null,
  rpcQuotaTracker = null,
  emergencyFlatten = null,
  fetchCandidates = undefined,
  fetchMarket = null,
  marketFetcher = null,
  spamMintQuarantineMs = DEFAULT_SPAM_MINT_QUARANTINE_MS,
  safetyRejectTtlMs = DEFAULT_SAFETY_REJECT_TTL_MS,
  maxSnapshotAgeMs = DEFAULT_MAX_SNAPSHOT_AGE_MS,
  poolStopLossCooldownMs = 6 * 3600 * 1000,
  poolConsecutiveStopLossCooldownMs = 18 * 3600 * 1000,
  poolStopLossCooldownMinLossSol = 0.0005,
  globalBreakdownWindowMs = 90 * 60 * 1000,
  globalBreakdownDistinctPools = 2,
  globalBreakdownPauseMs = 3 * 3600 * 1000,
  navHistoryIntervalMs = 15 * 60 * 1000,
  heartbeatHighLatencyMs = 5000,
  txFetchRetryDelayMs = 350,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  nowFn = () => Date.now(),
  onLog = () => {}
} = {}) {
  let effectiveDryRun = dryRun !== false;
  let effectiveArmed = !effectiveDryRun && liveTradingArmed === true;
  let isPaused = Boolean(initialPaused);
  if (!effectiveDryRun && !effectiveArmed) {
    throw new Error('LIVE_DAEMON_REQUIRES_LIVE_TRADING_ARMED_TRUE');
  }
  if (effectiveArmed && !walletKeypair) {
    throw new Error('LIVE_DAEMON_REQUIRES_WALLET_KEYPAIR');
  }

  let activeKeypair = walletKeypair || null;
  let activeWallet = activeKeypair
    ? activeKeypair.publicKey.toBase58()
    : (walletPubkey instanceof PublicKey ? walletPubkey.toBase58() : (walletPubkey || null));
  let activeRpcUrl = String(rpcUrl || '').trim();
  let activeWsUrl = wsUrl ? String(wsUrl).trim() : null;
  let activeJupiterApiBase = jupiterApiBase;
  let activeJupiterApiKey = jupiterApiKey;
  let activeTelegramBotToken = telegramBotToken;
  let activeTelegramChatId = telegramChatId;
  let activeMaxCandidatesWhenIdle = Math.max(1, Math.min(12, Math.trunc(Number(maxCandidatesWhenIdle) || 6)));
  const activeMaxCandidatesWhenActive = Math.max(1, Math.min(12, Math.trunc(Number(maxCandidatesWhenActive) || 4)));
  let activePauseShadowArena = pauseShadowArenaWhenLiveRunning !== false;

  const resolvedDataDir = resolve(dataDir);
  const resolvedPositionsDir = positionsDir ? resolve(positionsDir) : join(resolvedDataDir, 'positions');
  const resolvedLedgerPath = ledgerPath ? resolve(ledgerPath) : join(resolvedDataDir, DEFAULT_LEDGER_FILENAME);
  const resolvedEntryMetaPath = entryMetaPath ? resolve(entryMetaPath) : join(resolvedDataDir, DEFAULT_ENTRY_META_FILENAME);
  const resolvedStatusPath = statusPath ? resolve(statusPath) : join(resolvedDataDir, LIVE_STATUS_FILENAME);
  const resolvedControlSocketPath = controlSocketPath ? resolve(controlSocketPath) : join(resolvedDataDir, CONTROL_SOCKET_FILENAME);
  const resolvedCooldownStatePath = join(resolvedDataDir, 'cooldown-state.json');
  const resolvedNavHistoryPath = join(resolvedDataDir, 'nav-history.jsonl');
  let lastNavHistoryWriteMs = 0;

  function collectExtraSecrets() {
    return [...new Set([
      process.env.TELEGRAM_BOT_TOKEN,
      process.env.JUPITER_API_KEY,
      activeTelegramBotToken,
      activeJupiterApiKey,
      ...extractUrlPathSecrets(activeRpcUrl),
      ...extractUrlPathSecrets(activeWsUrl),
      ...extractUrlPathSecrets(process.env.SOLANA_RPC_URL),
      ...extractUrlPathSecrets(process.env.SOLANA_WS_URL)
    ].filter(Boolean))];
  }

  let extraSecrets = collectExtraSecrets();
  const sanitize = v => redactSecrets(v, extraSecrets);
  const safeLog = (level, msg) => onLog(level, sanitize(msg));

  const quotaTracker = rpcQuotaTracker ?? createRpcQuotaTracker({
    dataDir: resolvedDataDir,
    monthlyCreditLimit: zanMonthlyCreditLimit,
    dailyCreditBudget: zanDailyCreditBudget,
    nowFn
  });
  const onRpcCallMetric = evt => quotaTracker.record(evt);
  let quotaLoaded = false;
  let cachedWithdrawLock = null;
  let activeRuntimeConfig = initialRuntimeConfig ? {...initialRuntimeConfig} : null;

  function isStandbyUnconfigured() {
    if (!activeWallet) return true;
    if (!reconciler && !activeRpcUrl) return true;
    return false;
  }

  function getMode() {
    if (isStandbyUnconfigured()) return 'STANDBY_UNCONFIGURED';
    if (isPaused) return 'PAUSED';
    if (effectiveArmed && !effectiveDryRun) return 'LIVE';
    return 'DRY_RUN';
  }

  let resolvedRiskCfg = riskGuard?.config ?? resolveRiskConfigFromEnv(process.env, riskConfig);

  let tg = telegram ?? createTelegramNotifier({
    botToken: activeTelegramBotToken,
    chatId: activeTelegramChatId,
    fetcher,
    extraSecrets
  });

  function buildChainReconciler() {
    if (reconciler) return reconciler;
    if (!activeRpcUrl) return null;
    return createChainReconciler({
      idlPath,
      rpcUrl: activeRpcUrl,
      rpcCall,
      fetcher,
      positionsDir: resolvedPositionsDir,
      tokenScanIntervalMs: 90_000,
      nowFn,
      onRpcCall: onRpcCallMetric
    });
  }

  function buildExecutor() {
    if (txExecutor) return txExecutor;
    if (!activeRpcUrl && !rpcCall) return null;
    return createTxExecutor({
      rpcUrl: activeRpcUrl || 'https://api.mainnet-beta.solana.com',
      rpcCall,
      fetcher,
      walletKeypair: activeKeypair,
      walletPubkey: activeWallet,
      positionsDir: resolvedPositionsDir,
      dryRun: effectiveDryRun,
      liveTradingArmed: effectiveArmed,
      onRpcCall: onRpcCallMetric,
      config: {
        maxSolPerPosition: resolvedRiskCfg.maxSolPerPosition
      }
    });
  }

  function buildLiquidator(execInst) {
    if (liquidator) return liquidator;
    if (!activeRpcUrl && !rpcCall) return null;
    return createJupiterLiquidator({
      rpcUrl: activeRpcUrl || 'https://api.mainnet-beta.solana.com',
      rpcCall,
      fetcher,
      jupiterApiBase: activeJupiterApiBase,
      jupiterApiKey: activeJupiterApiKey,
      walletKeypair: activeKeypair,
      walletPubkey: activeWallet,
      dryRun: effectiveDryRun,
      liveTradingArmed: effectiveArmed,
      txExecutor: execInst,
      onRpcCall: onRpcCallMetric
    });
  }

  let chainReconciler = buildChainReconciler();
  let executor = buildExecutor();
  let jupLiquidator = buildLiquidator(executor);
  const effMaxSnapshotAgeMs = Math.max(1000, Number(policyConfig?.maxSnapshotAgeMs ?? maxSnapshotAgeMs) || DEFAULT_MAX_SNAPSHOT_AGE_MS);
  const effSafetyRejectTtlMs = Math.max(1000, Number(safetyRejectTtlMs) || DEFAULT_SAFETY_REJECT_TTL_MS);
  const defaultMinSampleIntervalMs = Math.max(1000, Math.floor((Number(heartbeatMs) || DEFAULT_HEARTBEAT_MS) * 0.8));
  const policy = policyEngine ?? createPositiveEvPolicyEngine({
    minSampleIntervalMs: defaultMinSampleIntervalMs,
    maxSampleGapMs: 120_000,
    requireFreshSnapshot: true,
    maxSnapshotAgeMs: effMaxSnapshotAgeMs,
    ...policyConfig
  });

  const safetyRejectedPools = new Map(); // pool -> expiresAtMs
  const safetyRejectedMints = new Map(); // mintX -> expiresAtMs

  function isSafetyRejected({pool, mintX} = {}) {
    const now = nowFn();
    if (pool) {
      const exp = safetyRejectedPools.get(pool) ?? 0;
      if (exp > now) return true;
      if (exp > 0) safetyRejectedPools.delete(pool);
    }
    if (mintX) {
      const exp = safetyRejectedMints.get(mintX) ?? 0;
      if (exp > now) return true;
      if (exp > 0) safetyRejectedMints.delete(mintX);
    }
    return false;
  }

  function isCandidateExcluded({pool, mintX} = {}) {
    if (isSafetyRejected({pool, mintX})) return true;
    if (!excludeCooldownBeforeSlice) return false;
    if (pool) {
      if (activePositionsByPool.has(pool) || inFlightPools.has(pool)) return true;
      const slState = effectiveArmed ? poolStopLossState.get(pool) : null;
      if (slState && slState.cooldownUntil > nowFn()) return true;
    }
    if (mintX) {
      if (inFlightMints.has(mintX)) return true;
      for (const list of activePositionsByPool.values()) {
        if (list.some(p => p.mintX === mintX)) return true;
      }
    }
    return false;
  }

  const candidateFetcher = fetchCandidates !== undefined
    ? fetchCandidates
    : (enableDefaultCandidateScanner
      ? createDefaultMeteoraCandidateFetcher({
        fetcher,
        maxCandidates: activeMaxCandidatesWhenIdle,
        isExcluded: isCandidateExcluded,
        onError: err => safeLog('WARN', `Candidate scan error: ${err?.message || err}`)
      })
      : null);

  let directMarketFetcher = marketFetcher;
  async function resolveMarketSnapshot(poolAddress, cand = null) {
    let snap = null;
    if (typeof fetchMarket === 'function') {
      snap = await fetchMarket(poolAddress, cand);
    } else if (reconciler && !enableDefaultCandidateScanner && !cand && !directMarketFetcher) {
      // Offline / injected-reconciler unit test mode without live market fetcher
      return null;
    } else {
      if (!directMarketFetcher && activeRpcUrl) {
        directMarketFetcher = createDirectOnChainFetcher({idlPath, rpcUrl: activeRpcUrl, fetcher, onRpcCall: onRpcCallMetric});
      }
      if (!directMarketFetcher) return null;
      if (cand && typeof directMarketFetcher.primePoolHint === 'function') {
        directMarketFetcher.primePoolHint(poolAddress, cand);
      }
      const maxAgeMs = Math.min(4000, Math.max(1000, Math.floor((Number(heartbeatMs) || DEFAULT_HEARTBEAT_MS) / 2)));
      snap = await directMarketFetcher.fetchLiveSnapshot(poolAddress, {maxAgeMs});
    }
    if (snap && typeof snap === 'object') {
      const ts = Number(snap.receivedAt ?? snap.fetchedAtMs);
      if (Number.isFinite(ts) && ts > 0 && (nowFn() - ts) > effMaxSnapshotAgeMs) {
        return null;
      }
    }
    return snap;
  }

  const flattenFn = emergencyFlatten ?? (async (ctx = {}) => runEmergencyFlatten({
    walletPubkey: activeWallet,
    walletKeypair: activeKeypair,
    walletSource: activeKeypair ? 'KEYPAIR' : 'PUBKEY',
    rpcUrl: activeRpcUrl,
    rpcCall,
    fetcher,
    jupiterApiBase: activeJupiterApiBase,
    jupiterApiKey: activeJupiterApiKey,
    idlPath,
    dryRun: ctx.forceDryRun === true ? true : (ctx.forceExecute === true ? false : effectiveDryRun),
    liveTradingArmed: ctx.forceDryRun === true ? false : (ctx.forceExecute === true ? Boolean(activeKeypair) : effectiveArmed),
    positionsDir: resolvedPositionsDir,
    knownPoolByMint: buildKnownPoolByMint(),
    onRpcCall: onRpcCallMetric
  }));

  function buildRiskGuard(customRiskCfg = riskConfig) {
    if (riskGuard) return riskGuard;
    return createRiskGuard({
      dataDir: resolvedDataDir,
      config: customRiskCfg,
      extraSecrets,
      nowFn,
      onEmergencyFlatten: async ctx => {
        const res = await flattenFn(ctx);
        ingestFlattenSkippedMints(res);
        await recordLedger({
          event: ctx.isRetry ? 'KILLSWITCH_FLATTEN_RETRY' : 'KILLSWITCH_FLATTEN',
          trigger: ctx.reason,
          pool: null,
          positionPubkey: null,
          navBeforeSol: ctx.currentNavSol,
          navAfterSol: res?.finalNavSol ?? ctx.currentNavSol,
          drawdownSol: ctx.referenceNavSol > 0 ? Number((ctx.currentNavSol - ctx.referenceNavSol).toFixed(6)) : 0,
          drawdownPct: ctx.drawdownPct != null ? Number((-ctx.drawdownPct).toFixed(4)) : null,
          allFlattenedOk: res?.allFlattenedOk ?? null,
          status: res?.allFlattenedOk === false ? 'PARTIAL_OR_FAILED' : (res?.mode || 'EXECUTED'),
          summary: res?.summary ?? null
        });
        return res;
      },
      onAlert: async alert => {
        const modeTag = effectiveDryRun ? '[DRY-RUN]' : '[LIVE]';
        safeLog('WARN', `${modeTag} Risk alert ${alert.event}: ${alert.reason || alert.error || alert.operatorReason || 'triggered'}`);
        if (alert.event === 'KILLSWITCH_TRIGGERED' || alert.event === 'KILLSWITCH_FLATTEN_RETRY') {
          await tg.send(
            `${modeTag} ${alert.event === 'KILLSWITCH_FLATTEN_RETRY' ? 'KILL-SWITCH FLATTEN RETRY' : 'KILL-SWITCH TRIGGERED!'}\nReason: ${alert.reason}\nRef NAV: ${Number(alert.referenceNavSol || 0).toFixed(4)} SOL -> Current: ${Number(alert.currentNavSol || 0).toFixed(4)} SOL\nFlatten: ${alert.flattenStatus}${alert.flattenError ? ` (${alert.flattenError})` : ''}\nLockfile: ${alert.killSwitchPath}`
          );
        } else if (alert.event === 'CIRCUIT_BREAKER_TX_FAILURES') {
          await tg.send(
            `${modeTag} CIRCUIT BREAKER: New opens paused after ${alert.consecutiveTxFailures} consecutive tx failures.\nLast error: ${alert.error}`
          );
        } else if (alert.event === 'CIRCUIT_BREAKER_TX_RECOVERED') {
          await tg.send(`${modeTag} Tx execution recovered. Consecutive failure circuit breaker cleared.`);
        } else if (alert.event === 'CIRCUIT_BREAKER_RPC_DISCONNECT') {
          await tg.send(
            `${modeTag} CIRCUIT BREAKER: New opens paused — RPC/WS disconnected for ${Math.round((alert.disconnectDurationMs || 0) / 1000)}s.`
          );
        } else if (alert.event === 'CIRCUIT_BREAKER_RPC_RECOVERED') {
          await tg.send(`${modeTag} RPC/WS connection recovered. Circuit breaker cleared.`);
        } else if (alert.event === 'CIRCUIT_BREAKERS_RESET') {
          await tg.send(
            `${modeTag} Circuit breakers reset by operator (${alert.operatorReason}). KillSwitch cleared: ${alert.clearedKillSwitch}${alert.reanchoredDailyNavSol != null ? `, NAV re-anchored to ${Number(alert.reanchoredDailyNavSol).toFixed(4)} SOL` : ''}.`
          );
        }
      }
    });
  }

  let guard = buildRiskGuard(riskConfig);

  // Runtime state
  let coder = null;
  let running = false;
  let stopping = false;
  let entryMetaLoaded = false;
  let heartbeatTimer = null;
  let controlServer = null;
  let wsInstance = wsSubscriber;
  let lastSnapshot = null;
  let lastRestoredState = null;
  let lastCycleError = null;
  let cycleCount = 0;
  let lastReconcileAtMs = 0;
  let cycleInFlight = null;

  const dryRunHealthState = {
    startedAtMs: nowFn(),
    simTxPassCount: 0,
    simTxFailCount: 0,
    wsReconnects: 0,
    wsVerifiedAtMs: null,
    wsMessageCount: 0
  };
  let dryRunWsProbePools = [];

  let lastCandidateFunnel = {
    updatedAtMs: 0,
    stages: {
      apiScanned: 0,
      tierAdmitted: 0,
      probed: 0,
      onchainProbed: 0,
      seriesReady: 0,
      positiveEv: 0
    },
    candidates: [],
    topCandidates: []
  };

  // Per-pool / per-mint mutexes, graceful drain tracking & live metadata
  const inFlightPools = new Set();
  const inFlightMints = new Set();
  const mintLockQueues = new Map(); // mint -> {tail: Promise, count: number}
  const inFlightTasks = new Set();
  const wsSubscriptions = new Map(); // pool -> {subId, subscribedAt}
  const pendingWsUpdates = new Map(); // pool -> {pool, data, slot, receivedAt}
  const maxSeenSlotByPool = new Map(); // pool -> max slot
  const activePositionsByPool = new Map(); // pool -> position[]
  const entryMetaByPosition = new Map(); // positionPubkey -> {pool, mintX, allocatedSol, modelExpectedDailyEvPct, modelWidthBins, touchedRange, openedAt}
  const knownPoolByMint = new Map(); // mintX -> pool
  const dryRunSimulatedOpens = new Map(); // pool -> lastSimAtMs
  const dryRunSimulatedExits = new Map(); // positionAddress -> lastSimExitAtMs (real on-chain positions in non-armed mode)
  // Per-position in-range time accounting (in-memory; resets on restart, so trackedMs is reported alongside).
  const inRangeByPosition = new Map(); // positionAddress -> {lastTs, lastInRange, inRangeMs, trackedMs}
  const IN_RANGE_MAX_GAP_MS = 120_000;

  function trackInRange(position, activeId, nowMs = nowFn()) {
    if (!position?.address || !Number.isInteger(activeId)) return null;
    const inRange = activeId >= position.lowerBinId && activeId <= position.upperBinId;
    let st = inRangeByPosition.get(position.address);
    if (!st) {
      st = {lastTs: nowMs, lastInRange: inRange, inRangeMs: 0, trackedMs: 0};
      inRangeByPosition.set(position.address, st);
      return st;
    }
    const dt = Math.max(0, Math.min(IN_RANGE_MAX_GAP_MS, nowMs - st.lastTs));
    st.trackedMs += dt;
    if (st.lastInRange) st.inRangeMs += dt;
    st.lastTs = nowMs;
    st.lastInRange = inRange;
    return st;
  }

  function countTrackedPositions() {
    return [...activePositionsByPool.values()].reduce((s, l) => s + (Array.isArray(l) ? l.length : 0), 0);
  }

  async function warnIfLivePositionsUnmanaged(trigger) {
    const n = countTrackedPositions();
    if (n === 0 || effectiveArmed) return;
    const msg = `${trigger}: ${n} real on-chain position(s) are now in NON-ARMED mode — exits are SIMULATED only (no stop-loss broadcast). Use PAUSED from LIVE (keeps protective exits) or EMERGENCY_FLATTEN.`;
    safeLog('WARN', msg);
    try { await tg.send(`[WARN] ${msg}`); } catch {}
  }
  const quarantinedResidualMints = new Map(); // mint -> retryAfterMs
  const poolStopLossState = new Map(); // pool -> {consecutiveLosses, cooldownUntil}
  const recentBreakdownByPool = new Map(); // pool -> lastLossStopMs
  let globalBreakdownPauseUntil = 0;

  let txDeltaRpcCall = rpcCall ?? (!reconciler && !txExecutor && activeRpcUrl ? createJsonRpcCaller({rpcUrl: activeRpcUrl, fetcher, onRpcCall: onRpcCallMetric}) : null);
  let cachedPositionRentExemptSol = null;

  async function resolveActualPositionRentSol(positionAddress, openSignature = null) {
    if (typeof txDeltaRpcCall !== 'function') return POSITION_RENT_SOL;
    if (positionAddress) {
      try {
        const res = await txDeltaRpcCall('getAccountInfo', [
          positionAddress,
          {encoding: 'base64', commitment: 'confirmed'}
        ]);
        const lam = Number(res?.value?.lamports);
        if (Number.isFinite(lam) && lam > 0) {
          return Number((lam / 1e9).toFixed(8));
        }
      } catch {
        // Fall through to tx meta / rent exemption lookup
      }
    }
    if (openSignature && positionAddress) {
      const delta = await computeConfirmedTxSolDelta([openSignature], {positionAddress});
      if (delta?.positionRentRefundedSol != null && delta.positionRentRefundedSol < 0) {
        return Number(Math.abs(delta.positionRentRefundedSol).toFixed(8));
      }
    }
    if (cachedPositionRentExemptSol != null) return cachedPositionRentExemptSol;
    try {
      const minLam = Number(await txDeltaRpcCall('getMinimumBalanceForRentExemption', [8120]));
      if (Number.isFinite(minLam) && minLam > 0) {
        cachedPositionRentExemptSol = Number((minLam / 1e9).toFixed(8));
        return cachedPositionRentExemptSol;
      }
    } catch {
      // Fall back to POSITION_RENT_SOL
    }
    return POSITION_RENT_SOL;
  }

  function ingestFlattenSkippedMints(flattenResult) {
    if (!flattenResult || typeof flattenResult !== 'object') return;
    const retryUntil = nowFn() + spamMintQuarantineMs;
    const knownPools = buildKnownPoolByMint();
    const skippedFromSummary = Array.isArray(flattenResult?.summary?.skippedUnroutableTokens)
      ? flattenResult.summary.skippedUnroutableTokens
      : [];
    for (const mint of skippedFromSummary) {
      if (mint) quarantinedResidualMints.set(String(mint), retryUntil);
    }
    const receipts = Array.isArray(flattenResult?.liquidationReceipts) ? flattenResult.liquidationReceipts : [];
    for (const r of receipts) {
      const mint = r?.inputMint;
      if (!mint) continue;
      if (r.status === 'SKIPPED_UNROUTABLE_SPAM_OR_DUST') {
        quarantinedResidualMints.set(String(mint), retryUntil);
        continue;
      }
      const isUnroutableAbort = r.status === 'ABORTED' && (
        r.rejectCode === 'JUPITER_ROUTE_UNAVAILABLE' ||
        r.rejectCode === 'ZERO_AMOUNT' ||
        !r.rejectCode
      );
      if (isUnroutableAbort && !knownPools.has(mint)) {
        quarantinedResidualMints.set(String(mint), retryUntil);
      }
    }
  }

  function trackTask(promise) {
    inFlightTasks.add(promise);
    promise.finally(() => inFlightTasks.delete(promise));
    return promise;
  }

  async function initEntryMeta() {
    if (entryMetaLoaded) return;
    entryMetaLoaded = true;
    try {
      const raw = await readFile(resolvedEntryMetaPath, 'utf8');
      const parsed = JSON.parse(raw);
      const entries = parsed?.positions && typeof parsed.positions === 'object' ? parsed.positions : {};
      for (const [posKey, meta] of Object.entries(entries)) {
        if (!meta || typeof meta !== 'object') continue;
        entryMetaByPosition.set(posKey, {...meta});
        if (meta.mintX && meta.pool) knownPoolByMint.set(meta.mintX, meta.pool);
      }
      const mintPools = parsed?.knownPoolByMint && typeof parsed.knownPoolByMint === 'object' ? parsed.knownPoolByMint : {};
      for (const [mint, pool] of Object.entries(mintPools)) {
        if (mint && pool) knownPoolByMint.set(mint, pool);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        safeLog('WARN', `Could not read entry-meta.json: ${err?.message || err}`);
      }
    }
    try {
      const rawCd = await readFile(resolvedCooldownStatePath, 'utf8');
      const parsedCd = JSON.parse(rawCd);
      const nowMs = nowFn();
      if (Number(parsedCd?.globalBreakdownPauseUntil) > nowMs) {
        globalBreakdownPauseUntil = Number(parsedCd.globalBreakdownPauseUntil);
      }
      const poolsObj = parsedCd?.poolStopLossState && typeof parsedCd.poolStopLossState === 'object' ? parsedCd.poolStopLossState : {};
      for (const [pool, st] of Object.entries(poolsObj)) {
        if (pool && Number(st?.cooldownUntil) > nowMs) {
          poolStopLossState.set(pool, {
            consecutiveLosses: Math.max(1, Number(st.consecutiveLosses) || 1),
            cooldownUntil: Number(st.cooldownUntil)
          });
        }
      }
      const recentObj = parsedCd?.recentBreakdownByPool && typeof parsedCd.recentBreakdownByPool === 'object' ? parsedCd.recentBreakdownByPool : {};
      for (const [pool, ts] of Object.entries(recentObj)) {
        if (pool && Number(ts) > 0 && (nowMs - Number(ts)) <= globalBreakdownWindowMs) {
          recentBreakdownByPool.set(pool, Number(ts));
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        safeLog('WARN', `Could not read cooldown-state.json: ${err?.message || err}`);
      }
    }
  }

  async function persistCooldownState() {
    try {
      const nowMs = nowFn();
      const poolsObj = {};
      for (const [pool, st] of poolStopLossState.entries()) {
        if (st?.cooldownUntil > nowMs) poolsObj[pool] = st;
      }
      const recentObj = {};
      for (const [pool, ts] of recentBreakdownByPool.entries()) {
        if (nowMs - ts <= globalBreakdownWindowMs) recentObj[pool] = ts;
      }
      await writeFileAtomic0600(
        resolvedCooldownStatePath,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date(nowMs).toISOString(),
          globalBreakdownPauseUntil: globalBreakdownPauseUntil > nowMs ? globalBreakdownPauseUntil : 0,
          poolStopLossState: poolsObj,
          recentBreakdownByPool: recentObj
        }, null, 2) + '\n'
      );
    } catch (err) {
      safeLog('WARN', `Failed to persist cooldown-state.json: ${err?.message || err}`);
    }
  }

  async function persistEntryMeta() {
    try {
      const positionsObj = {};
      for (const [k, v] of entryMetaByPosition.entries()) {
        positionsObj[k] = v;
      }
      const mintMapObj = {};
      for (const [m, p] of buildKnownPoolByMint().entries()) {
        mintMapObj[m] = p;
      }
      await writeFileAtomic0600(
        resolvedEntryMetaPath,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date(nowFn()).toISOString(),
          positions: positionsObj,
          knownPoolByMint: mintMapObj
        }, null, 2) + '\n'
      );
    } catch (err) {
      safeLog('WARN', `Failed to persist entry-meta.json: ${err?.message || err}`);
    }
  }

  function pruneStaleEntryMeta(onChainPositions = [], {graceMs = 60_000, nowMs = nowFn()} = {}) {
    if (entryMetaByPosition.size === 0) return 0;
    const liveAddrs = new Set((onChainPositions ?? []).map(p => p?.address).filter(Boolean));
    let pruned = 0;
    for (const [posKey, meta] of [...entryMetaByPosition.entries()]) {
      if (liveAddrs.has(posKey)) continue;
      if (graceMs > 0 && Number.isFinite(Number(meta?.openedAt)) && (nowMs - Number(meta.openedAt)) < graceMs) {
        continue;
      }
      if (meta?.mintX && meta?.pool) knownPoolByMint.set(meta.mintX, meta.pool);
      entryMetaByPosition.delete(posKey);
      inRangeByPosition.delete(posKey);
      dryRunSimulatedExits.delete(posKey);
      pruned++;
    }
    return pruned;
  }

  function buildKnownPoolByMint() {
    const out = new Map(knownPoolByMint);
    for (const meta of entryMetaByPosition.values()) {
      if (meta?.mintX && meta?.pool) out.set(meta.mintX, meta.pool);
    }
    for (const list of activePositionsByPool.values()) {
      for (const pos of list) {
        if (pos.mintX && pos.pool) out.set(pos.mintX, pos.pool);
      }
    }
    return out;
  }

  function enrichPositionWithEntryMeta(pos) {
    const meta = entryMetaByPosition.get(pos.address);
    if (!meta) return pos;
    return {
      ...pos,
      allocatedSol: Number.isFinite(Number(meta.allocatedSol)) ? Number(meta.allocatedSol) : pos.allocatedSol,
      touchedRange: Boolean(pos.touchedRange || meta.touchedRange)
    };
  }

  async function ensureCoder() {
    if (!coder) {
      let idlObj = null;
      if (idlPath) {
        try {
          idlObj = JSON.parse(await readFile(idlPath, 'utf8'));
        } catch (err) {
          if (err?.code !== 'ENOENT') throw err;
        }
      }
      coder = new anchor.BorshAccountsCoder(idlObj || sdk.IDL);
    }
    return coder;
  }

  function ensureWsSubscriber() {
    if (!wsInstance && activeRpcUrl) {
      wsInstance = createSolanaWsSubscriber({rpcUrl: activeRpcUrl, wsUrl: activeWsUrl});
    }
    return wsInstance;
  }

  async function recordLedger(entry) {
    try {
      await appendRealizedLedgerRecord(resolvedLedgerPath, {
        dryRun: effectiveDryRun,
        broadcasted: effectiveArmed,
        wallet: activeWallet,
        ...entry
      });
    } catch (err) {
      safeLog('WARN', `Failed to append realized-ledger: ${err?.message || err}`);
    }
  }

  /**
   * Execute per-pool action under strict inFlightPools mutex so WS and heartbeat never race.
   * Before releasing the lock, drains any newer-slot coalesced WS update in `pendingWsUpdates`.
   */
  async function withPoolLock(pool, fn) {
    if (inFlightPools.has(pool)) {
      return {skipped: true, reason: 'POOL_ACTION_IN_FLIGHT', pool};
    }
    inFlightPools.add(pool);
    const p = (async () => {
      try {
        const result = await fn();
        while (!stopping && pendingWsUpdates.has(pool) && (activePositionsByPool.get(pool)?.length ?? 0) > 0) {
          const nextUpd = pendingWsUpdates.get(pool);
          pendingWsUpdates.delete(pool);
          const curMax = maxSeenSlotByPool.get(pool) ?? 0;
          if (nextUpd.slot > 0 && curMax > 0 && nextUpd.slot <= curMax) {
            continue;
          }
          try {
            await processWsLbPairUpdateLocked(nextUpd);
          } catch (err) {
            safeLog('ERROR', `Drained WS handler error for ${pool}: ${err?.message || err}`);
          }
        }
        if ((activePositionsByPool.get(pool)?.length ?? 0) === 0) {
          pendingWsUpdates.delete(pool);
        }
        return result;
      } finally {
        inFlightPools.delete(pool);
      }
    })();
    return trackTask(p);
  }

  /**
   * Execute per-mint liquidation under strict inFlightMints mutex to prevent double-selling.
   * When wait=true (position exits), queues FIFO behind any in-flight mint task instead of skipping.
   * When wait=false (Step 4b background cleanup), skips immediately if mint is busy.
   */
  async function withMintLock(mint, fn, {wait = false} = {}) {
    const existing = mintLockQueues.get(mint);
    if (!wait && (existing || inFlightMints.has(mint))) {
      return {skipped: true, reason: 'MINT_LIQUIDATION_IN_FLIGHT', mint};
    }
    const prevTail = existing ? existing.tail : Promise.resolve();
    const entry = existing ?? {tail: Promise.resolve(), count: 0};
    entry.count++;
    mintLockQueues.set(mint, entry);
    inFlightMints.add(mint);

    const runPromise = prevTail.catch(() => {}).then(async () => {
      try {
        return await fn();
      } finally {
        entry.count--;
        if (entry.count <= 0) {
          mintLockQueues.delete(mint);
          inFlightMints.delete(mint);
        }
      }
    });
    entry.tail = runPromise;
    return trackTask(runPromise);
  }

  function resolveTokenProgramId(progHint) {
    if (progHint instanceof PublicKey) {
      return progHint.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
    }
    return progHint === TOKEN_2022_PROGRAM_ID.toBase58() ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  }

  function deriveUserAta(mintStr, tokenProgramId) {
    return getAssociatedTokenAddressSync(
      new PublicKey(mintStr),
      new PublicKey(activeWallet),
      false,
      resolveTokenProgramId(tokenProgramId)
    ).toBase58();
  }

  function estimateTxGasSol(receipt) {
    const baseLamports = 5000;
    const cu = Number(receipt?.simulation?.unitsConsumed || 200000);
    const micro = Number(receipt?.priorityMicroLamports || 0);
    const prioLamports = Math.ceil((cu * micro) / 1_000_000);
    return (baseLamports + prioLamports) / 1e9;
  }

  async function fetchLiveSpendableSol(minSlot = 0) {
    if (!effectiveArmed) return null;
    if (typeof chainReconciler.fetchWalletSpendableSol === 'function') {
      try {
        const fresh = await chainReconciler.fetchWalletSpendableSol(activeWallet, {minContextSlot: minSlot});
        if (fresh && Number.isFinite(Number(fresh.spendableLiquidSol))) {
          return fresh;
        }
      } catch {
        // Fallback to lastSnapshot
      }
    }
    return null;
  }

  /**
   * Derive exact per-exit net liquid SOL (native + WSOL) delta and exact on-chain rent flows
   * (WSOL ATA, PositionV2, and userAtaX) directly from confirmed transaction meta (post-SIMD-0194 accurate,
   * zero cross-pool contamination under concurrent WS exits). Retries getTransaction up to 3 attempts on null/transient errors.
   */
  async function computeConfirmedTxSolDelta(signatures, {positionAddress = null, userAtaX = null} = {}) {
    if (!effectiveArmed || typeof txDeltaRpcCall !== 'function') return null;
    const uniqSigs = [...new Set((signatures ?? []).filter(s => typeof s === 'string' && s.length > 0))];
    if (uniqSigs.length === 0) return null;

    let totalNativeDeltaLamports = 0n;
    let totalWsolDeltaLamports = 0n;
    let totalWsolRentRefundedLamports = 0n;
    let totalPositionRentRefundedLamports = 0n;
    let totalUserAtaXRentRefundedLamports = 0n;
    let sawPositionAccount = false;
    let sawUserAtaXAccount = false;

    const maxTxFetchAttempts = 5;
    for (const sig of uniqSigs) {
      let tx = null;
      for (let attempt = 1; attempt <= maxTxFetchAttempts; attempt++) {
        try {
          tx = await txDeltaRpcCall('getTransaction', [
            sig,
            {encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0}
          ]);
        } catch {
          tx = null;
        }
        if (tx) break;
        if (attempt < maxTxFetchAttempts) {
          await sleep(Math.max(1, Number(txFetchRetryDelayMs) || 350) * attempt);
        }
      }
      const meta = tx?.meta;
      const staticKeys = tx?.transaction?.message?.accountKeys;
      if (!meta || !Array.isArray(meta.preBalances) || !Array.isArray(meta.postBalances) || !Array.isArray(staticKeys)) {
        return null;
      }
      const loadedWritable = Array.isArray(meta.loadedAddresses?.writable) ? meta.loadedAddresses.writable : [];
      const loadedReadonly = Array.isArray(meta.loadedAddresses?.readonly) ? meta.loadedAddresses.readonly : [];
      const allKeys = [...staticKeys, ...loadedWritable, ...loadedReadonly];
      const keyStrings = allKeys.map(k => (typeof k === 'string' ? k : (typeof k?.pubkey === 'string' ? k.pubkey : k?.pubkey?.toBase58?.() || '')));
      const walletIdx = keyStrings.indexOf(activeWallet);
      if (walletIdx < 0 || walletIdx >= meta.preBalances.length || walletIdx >= meta.postBalances.length) {
        return null;
      }

      totalNativeDeltaLamports += BigInt(meta.postBalances[walletIdx]) - BigInt(meta.preBalances[walletIdx]);

      if (positionAddress) {
        const posIdx = keyStrings.indexOf(positionAddress);
        if (posIdx >= 0 && posIdx < meta.preBalances.length && posIdx < meta.postBalances.length) {
          sawPositionAccount = true;
          totalPositionRentRefundedLamports += BigInt(meta.preBalances[posIdx]) - BigInt(meta.postBalances[posIdx]);
        }
      }
      if (userAtaX) {
        const ataIdx = keyStrings.indexOf(userAtaX);
        if (ataIdx >= 0 && ataIdx < meta.preBalances.length && ataIdx < meta.postBalances.length) {
          sawUserAtaXAccount = true;
          totalUserAtaXRentRefundedLamports += BigInt(meta.preBalances[ataIdx]) - BigInt(meta.postBalances[ataIdx]);
        }
      }

      const preWsolMap = new Map();
      const postWsolMap = new Map();
      for (const b of meta.preTokenBalances ?? []) {
        if (b?.owner === activeWallet && b?.mint === WSOL_MINT && Number.isInteger(b.accountIndex)) {
          preWsolMap.set(b.accountIndex, BigInt(b.uiTokenAmount?.amount || '0'));
        }
      }
      for (const b of meta.postTokenBalances ?? []) {
        if (b?.owner === activeWallet && b?.mint === WSOL_MINT && Number.isInteger(b.accountIndex)) {
          postWsolMap.set(b.accountIndex, BigInt(b.uiTokenAmount?.amount || '0'));
        }
      }

      const wsolIndices = new Set([...preWsolMap.keys(), ...postWsolMap.keys()]);
      for (const idx of wsolIndices) {
        const preAmt = preWsolMap.get(idx) ?? 0n;
        const postAmt = postWsolMap.get(idx) ?? 0n;
        totalWsolDeltaLamports += postAmt - preAmt;

        if (idx >= 0 && idx < meta.preBalances.length && idx < meta.postBalances.length) {
          const preLam = BigInt(meta.preBalances[idx]);
          const postLam = BigInt(meta.postBalances[idx]);
          const preRent = preLam > preAmt ? preLam - preAmt : 0n;
          const postRent = postLam > postAmt ? postLam - postAmt : 0n;
          // Positive when WSOL ATA was closed/unwrapped (rent returned to wallet), negative when newly created
          totalWsolRentRefundedLamports += preRent - postRent;
        }
      }
    }

    return {
      spendableDeltaSol: Number(totalNativeDeltaLamports + totalWsolDeltaLamports) / 1e9,
      wsolAtaRentRefundedSol: Number(totalWsolRentRefundedLamports) / 1e9,
      positionRentRefundedSol: sawPositionAccount ? Number(totalPositionRentRefundedLamports) / 1e9 : null,
      userAtaXRentRefundedSol: sawUserAtaXAccount ? Number(totalUserAtaXRentRefundedLamports) / 1e9 : null,
      signaturesChecked: uniqSigs.length
    };
  }

  async function refreshLiveSpendableSnapshot(minSlot = 0) {
    if (!effectiveArmed || !lastSnapshot) return;
    const fresh = await fetchLiveSpendableSol(minSlot);
    if (fresh) {
      lastSnapshot = {
        ...lastSnapshot,
        slot: Math.max(Number(lastSnapshot.slot) || 0, Number(fresh.slot) || 0),
        nativeSolLamports: fresh.nativeSolLamports,
        nativeSol: fresh.nativeSol,
        wsolLamports: fresh.wsolLamports,
        wsolSol: fresh.wsolSol,
        spendableLiquidSol: fresh.spendableLiquidSol
      };
      return;
    }
    if (typeof chainReconciler.reconcileWallet === 'function') {
      try {
        const refreshedSnap = await chainReconciler.reconcileWallet(activeWallet, {
          knownPoolByMint: buildKnownPoolByMint(),
          minContextSlot: minSlot
        });
        if (refreshedSnap) lastSnapshot = refreshedSnap;
      } catch {
        // Keep existing lastSnapshot on transient error
      }
    }
  }

  /**
   * Close a position (for STOP_LOSS_BREAKDOWN or HARVEST_BOUNCE_PURE_SOL),
   * liquidate any withdrawn Token X via Jupiter on breakdown (even if pre-sweep snapshot had amountXRaw='0'),
   * log accurate realized PnL to realized-ledger, and alert Telegram.
   */
  async function executePositionExit({position, market, decision, source = 'HEARTBEAT'}) {
    const exitStartMs = nowFn();
    // P0 (mode safety): when NOT armed (DRY_RUN, or PAUSED from DRY_RUN), every tracked position is a REAL
    // on-chain position reconciled from the wallet. A simulated close must never mutate local state
    // (active map / entry-meta cost basis) and must not spam the ledger every heartbeat/WS tick.
    if (!effectiveArmed) {
      const lastSimExitAt = dryRunSimulatedExits.get(position.address) ?? 0;
      if (lastSimExitAt > 0 && (exitStartMs - lastSimExitAt) < Math.max(0, Number(dryRunSimExitCooldownMs) || 0)) {
        return {status: 'DRY_RUN_EXIT_THROTTLED', closeReceipt: null, liquidationReceipt: null};
      }
      dryRunSimulatedExits.set(position.address, exitStartMs);
    }
    const isBreakdown = decision.signal === DECISION_SIGNALS.STOP_LOSS_BREAKDOWN;
    const isBounceHarvest = decision.signal === DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL;
    const closeMarket = {
      pool: position.pool,
      mintX: position.mintX,
      mintY: position.mintY || WSOL_MINT,
      vaultX: position.vaultX,
      vaultY: position.vaultY,
      tokenProgramX: position.tokenProgramX,
      tokenProgramY: position.tokenProgramY,
      activeId: market.activeId,
      binStep: market.binStep ?? position.binStep
    };

    const navBeforeSol = lastSnapshot?.totalNavSol ?? null;
    let preExitSpendableSol = Number.isFinite(Number(lastSnapshot?.spendableLiquidSol))
      ? Number(lastSnapshot.spendableLiquidSol)
      : null;
    let preCloseAtaExists = null;
    const derivedUserAtaX = position.mintX && position.mintX !== WSOL_MINT
      ? deriveUserAta(position.mintX, position.tokenProgramX)
      : null;
    // Fast-path urgent stop-loss: skip pre-close accounting RPCs (~1.0-1.5s latency savings)
    // and rely on post-confirmation getTransaction meta delta for exact realized SOL accounting.
    if (effectiveArmed && !isBreakdown) {
      const freshPre = await fetchLiveSpendableSol(Number(lastSnapshot?.slot) || 0);
      if (freshPre) {
        preExitSpendableSol = Number(freshPre.spendableLiquidSol);
      }
      if (derivedUserAtaX && typeof jupLiquidator.getAtaBalanceRaw === 'function') {
        try {
          const preAta = await jupLiquidator.getAtaBalanceRaw(derivedUserAtaX, position.tokenProgramX);
          if (preAta?.known) preCloseAtaExists = preAta.exists === true;
        } catch {
          // Keep preCloseAtaExists = null on transient RPC error
        }
      }
    }
    const entryMeta = entryMetaByPosition.get(position.address) ?? null;

    let closeReceipt;
    try {
      closeReceipt = await executor.executeClosePosition({
        market: closeMarket,
        positionPubkey: position.address,
        lowerBinId: position.lowerBinId,
        upperBinId: position.upperBinId,
        positionVersion: position.version || 'V2',
        bpsToRemove: position.isEmpty ? 0 : 10000,
        isEmpty: Boolean(position.isEmpty),
        includeClaimFee: !position.isEmpty,
        ensureUserAtas: !position.isEmpty,
        urgent: isBreakdown
      });
    } catch (err) {
      await guard.recordTxFailure(err, {action: decision.signal, pool: position.pool, position: position.address, source});
      throw err;
    }

    const closeOk = closeReceipt.status === 'DRY_RUN_SIMULATED' ||
      closeReceipt.status === 'CONFIRMED' ||
      closeReceipt.status === 'CONFIRMED_IDEMPOTENT_EXISTS';

    if (closeOk) {
      guard.recordTxSuccess();
      if (effectiveDryRun && closeReceipt.status === 'DRY_RUN_SIMULATED') {
        dryRunHealthState.simTxPassCount++;
      }
    } else {
      if (effectiveDryRun) dryRunHealthState.simTxFailCount++;
      await guard.recordTxFailure(new Error(`CLOSE_STATUS_${closeReceipt.status}`), {
        action: decision.signal,
        pool: position.pool,
        position: position.address,
        source
      });
      return {status: 'CLOSE_FAILED', closeReceipt, liquidationReceipt: null};
    }

    // P0-1: On STOP_LOSS_BREAKDOWN whenever mintX !== WSOL:
    // - In LIVE mode: ALWAYS re-scan post-close wallet Token X ATA balance regardless of stale pre-sweep amountXRaw === '0'.
    // - In DRY_RUN mode: if activeId < lowerBinId, synthesize full conversion of remaining amountY into Token X
    //   so Jupiter liquidation runs and realized SOL is never double-counted.
    let liquidationReceipt = null;
    const staleAmountXRaw = BigInt(position.amountXRaw || '0') + BigInt(position.feeXRaw || '0');
    const staleAmountXHuman = Number(position.amountX || 0) + Number(position.feeX || 0);
    const staleAmountYHuman = Number(position.amountY || 0);
    const feeYHuman = Number(position.feeY || 0);
    const fullDownsideSweep = isBreakdown && Number.isInteger(market.activeId) && market.activeId < position.lowerBinId;

    let effectiveAmountXHuman = staleAmountXHuman;
    let effectiveAmountYHuman = staleAmountYHuman;
    let liqAmountRaw = staleAmountXRaw;

    if (fullDownsideSweep && !effectiveArmed && staleAmountYHuman > 0 && position.mintX !== WSOL_MINT) {
      const decimalsX = position.decimalsX ?? 6;
      const decimalsY = position.decimalsY ?? 9;
      const binStep = market.binStep ?? position.binStep ?? 25;
      const midBin = Math.round((position.lowerBinId + position.upperBinId) / 2);
      const avgFillPrice = q64ToHumanPrice(K.qPrice(midBin, BigInt(binStep)).toString(), decimalsX, decimalsY);
      const convertedXHuman = avgFillPrice > 0 ? staleAmountYHuman / avgFillPrice : 0;
      const convertedXRaw = BigInt(Math.max(0, Math.round(convertedXHuman * (10 ** decimalsX))));
      effectiveAmountXHuman = staleAmountXHuman + convertedXHuman;
      liqAmountRaw = staleAmountXRaw + convertedXRaw;
      effectiveAmountYHuman = 0;
    }

    const shouldCheckLiquidation = isBreakdown && position.mintX !== WSOL_MINT && (effectiveArmed || liqAmountRaw > 0n);
    const shouldCheckBouncePostClose = isBounceHarvest && position.mintX !== WSOL_MINT && effectiveArmed;
    const closeSlot = Number(closeReceipt.slot) || 0;
    const activePx = Number(market.activePrice || position.activePrice || 0);
    let postCloseSnap = null;
    let finalPostExitSnap = null;
    let inlineAtaCloseResult = null;
    let ataExistsAfterClose = null;
    let ataRentLamportsAfterClose = null;
    let ataWithheldAmountAfterClose = 0n;
    const otherActivePosSharesMint = [...activePositionsByPool.values()].some(
      list => list.some(p => p.address !== position.address && p.mintX === position.mintX)
    );

    if (shouldCheckLiquidation || shouldCheckBouncePostClose) {
      const dryRunOnChainMintBal = (!effectiveArmed && lastSnapshot)
        ? (lastSnapshot.residualTokens ?? [])
          .filter(t => t.mint === position.mintX && !t.isFrozen)
          .reduce((s, t) => s + BigInt(t.amountRaw || '0'), 0n)
        : null;

      // P1-2: Queue behind any in-flight mintX lock (wait: true) so Step 4b residual swaps NEVER cause
      // an exit liquidation to be skipped; re-fetch authoritative ATA balance AFTER acquiring the lock!
      await withMintLock(position.mintX, async () => {
        let liqAta = derivedUserAtaX;
        let postLockAmountRaw = isBreakdown ? liqAmountRaw : 0n;

        if (effectiveArmed) {
          let gotDirectBal = false;
          if (derivedUserAtaX && typeof jupLiquidator.getAtaBalanceRaw === 'function') {
            try {
              const bal = await jupLiquidator.getAtaBalanceRaw(derivedUserAtaX, position.tokenProgramX, {
                minContextSlot: closeSlot
              });
              if (bal?.known) {
                gotDirectBal = true;
                ataExistsAfterClose = bal.exists === true;
                if (bal.accountLamports != null) ataRentLamportsAfterClose = bal.accountLamports;
                if (bal.withheldAmountRaw != null) ataWithheldAmountAfterClose = BigInt(bal.withheldAmountRaw);
                postLockAmountRaw = bal.amountRaw ?? 0n;
                if (postLockAmountRaw > 0n) {
                  const decimalsX = position.decimalsX ?? 6;
                  effectiveAmountXHuman = Number(postLockAmountRaw) / (10 ** decimalsX);
                  if (fullDownsideSweep) effectiveAmountYHuman = 0;
                }
              }
            } catch {
              // Fall back to reconcileWallet below
            }
          }
          if (!gotDirectBal) {
            try {
              postCloseSnap = await chainReconciler.reconcileWallet(activeWallet, {
                knownPoolByMint: buildKnownPoolByMint(),
                minContextSlot: closeSlot,
                expectedAbsentPositions: [position.address]
              });
              finalPostExitSnap = postCloseSnap;
              const tok = postCloseSnap.residualTokens.find(t => t.mint === position.mintX && !t.isFrozen);
              const emptyAta = (postCloseSnap.closableEmptyAtas ?? []).find(a => a.mint === position.mintX && !a.isFrozen);
              if (tok && BigInt(tok.amountRaw || '0') > 0n) {
                postLockAmountRaw = BigInt(tok.amountRaw);
                liqAta = tok.address;
                ataExistsAfterClose = true;
                effectiveAmountXHuman = Number(tok.amount || 0);
                if (fullDownsideSweep) effectiveAmountYHuman = 0;
              } else {
                postLockAmountRaw = 0n;
                if (emptyAta) {
                  liqAta = emptyAta.address;
                  ataExistsAfterClose = true;
                  if (emptyAta.rentLamports != null) ataRentLamportsAfterClose = BigInt(emptyAta.rentLamports);
                  if (emptyAta.withheldAmountRaw != null) ataWithheldAmountAfterClose = BigInt(emptyAta.withheldAmountRaw);
                } else {
                  ataExistsAfterClose = false;
                }
              }
            } catch {
              // Fall back to estimated postLockAmountRaw if post-close scan fails
            }
          }
        }

        if (postLockAmountRaw > 0n) {
          const decimalsX = position.decimalsX ?? 6;
          const postLockHuman = Number(postLockAmountRaw) / (10 ** decimalsX);
          const estValSol = activePx > 0 ? postLockHuman * activePx : 0;
          const skipBounceDust = isBounceHarvest && (
            (activePx > 0 && estValSol < ECONOMICALLY_UNSWAPPABLE_DUST_SOL) ||
            nowFn() < (quarantinedResidualMints.get(position.mintX) ?? 0)
          );
          if (skipBounceDust) {
            if (activePx > 0 && estValSol < ECONOMICALLY_UNSWAPPABLE_DUST_SOL) {
              quarantinedResidualMints.set(position.mintX, nowFn() + spamMintQuarantineMs);
            }
          } else {
            try {
              liquidationReceipt = await jupLiquidator.liquidateTokenToSol({
                inputMint: position.mintX,
                amountRaw: postLockAmountRaw,
                ataAddress: liqAta,
                tokenProgramId: position.tokenProgramX,
                slippageLadderBps: isBreakdown ? DEFAULT_URGENT_SLIPPAGE_LADDER_BPS : null,
                closeEmptyAta: !otherActivePosSharesMint,
                onChainAtaBalanceRaw: dryRunOnChainMintBal,
                minContextSlot: closeSlot,
                urgent: isBreakdown
              });
              const liqOk = liquidationReceipt.status === 'DRY_RUN_SIMULATED' ||
                liquidationReceipt.status === 'DRY_RUN_QUOTE_VERIFIED' ||
                liquidationReceipt.status === 'CONFIRMED' ||
                liquidationReceipt.status === 'CONFIRMED_IDEMPOTENT_EXISTS';
              const isUnroutableBounceDust = isBounceHarvest &&
                liquidationReceipt.status === 'ABORTED' &&
                (liquidationReceipt.rejectCode === 'JUPITER_ROUTE_UNAVAILABLE' || liquidationReceipt.rejectCode === 'ZERO_AMOUNT' || !liquidationReceipt.rejectCode) &&
                activePx > 0 && estValSol < UNROUTABLE_DUST_QUARANTINE_SOL;
              if (liqOk) {
                guard.recordTxSuccess();
              } else if (isUnroutableBounceDust) {
                quarantinedResidualMints.set(position.mintX, nowFn() + spamMintQuarantineMs);
              } else {
                await guard.recordTxFailure(new Error(`LIQUIDATION_STATUS_${liquidationReceipt.status}`), {
                  action: 'JUPITER_LIQUIDATE',
                  pool: position.pool,
                  mint: position.mintX
                });
              }
            } catch (err) {
              await guard.recordTxFailure(err, {action: 'JUPITER_LIQUIDATE', pool: position.pool, mint: position.mintX});
              liquidationReceipt = {status: 'ERROR', error: sanitize(err?.message || String(err))};
            }
          }
        } else if (effectiveArmed && ataExistsAfterClose === true && !otherActivePosSharesMint && liqAta && typeof jupLiquidator.closeEmptyAtas === 'function') {
          // P1-3: Close empty userAtaX inline on bounce harvest / zero-X exit to reclaim ATA rent cleanly
          try {
            inlineAtaCloseResult = await jupLiquidator.closeEmptyAtas({
              ataEntries: [{
                address: liqAta,
                mint: position.mintX,
                tokenProgramId: position.tokenProgramX,
                ...(ataRentLamportsAfterClose != null ? {rentLamports: ataRentLamportsAfterClose} : {}),
                ...(ataWithheldAmountAfterClose > 0n ? {withheldAmountRaw: ataWithheldAmountAfterClose} : {})
              }],
              minContextSlot: closeSlot
            });
          } catch (err) {
            inlineAtaCloseResult = {status: 'ERROR', error: sanitize(err?.message || String(err))};
          }
        }
      }, {wait: true});
    }

    // In LIVE mode, capture post-exit chain-reconciled wallet snapshot (with minContextSlot) so realizedSolOut
    // reflects exact on-chain SOL conservation and NEVER double-counts stale amountY + solFromJup on in-range exits.
    if (effectiveArmed) {
      const inlineAtaSlot = (inlineAtaCloseResult?.batches ?? []).reduce((m, b) => Math.max(m, Number(b?.slot) || 0), 0);
      const targetMinSlot = Math.max(closeSlot, Number(liquidationReceipt?.maxConfirmedSlot) || 0, inlineAtaSlot);
      const needFinalSnap = !finalPostExitSnap || Boolean(liquidationReceipt) || Boolean(inlineAtaCloseResult);
      if (needFinalSnap) {
        try {
          finalPostExitSnap = await chainReconciler.reconcileWallet(activeWallet, {
            knownPoolByMint: buildKnownPoolByMint(),
            minContextSlot: targetMinSlot,
            expectedAbsentPositions: [position.address]
          });
        } catch {
          // Retain postCloseSnap if available, else fall back to estimated proceeds
        }
      }
      if (finalPostExitSnap) {
        lastSnapshot = finalPostExitSnap;
      }
    }

    // Remove closed position from local active map & persisted entry-meta.json.
    // P0 (mode safety): only a REAL broadcast close may drop the position & its cost basis. A DRY_RUN
    // simulated close leaves the on-chain position intact, so keep it tracked with its allocatedSol.
    const closeWasBroadcast = closeReceipt.status === 'CONFIRMED' || closeReceipt.status === 'CONFIRMED_IDEMPOTENT_EXISTS';
    if (closeWasBroadcast) {
      const remaining = (activePositionsByPool.get(position.pool) ?? []).filter(p => p.address !== position.address);
      if (remaining.length > 0) activePositionsByPool.set(position.pool, remaining);
      else activePositionsByPool.delete(position.pool);
      entryMetaByPosition.delete(position.address);
      dryRunSimulatedExits.delete(position.address);
      await persistEntryMeta();
    }

    // Compute accurate realized SOL PnL, slippage, gas, rent recovery
    let solFromClose = effectiveAmountYHuman + feeYHuman;
    if (isBounceHarvest && Number.isInteger(market.activeId) && market.activeId > position.upperBinId) {
      // Symmetrically reflect 100% conversion back into pure SOL on bounce harvest above upperBinId
      const convertedBackSol = staleAmountXHuman * activePx;
      solFromClose = staleAmountYHuman + feeYHuman + convertedBackSol;
      if (entryMeta?.allocatedSol > 0 && solFromClose < entryMeta.allocatedSol && staleAmountXHuman === 0 && staleAmountYHuman < entryMeta.allocatedSol) {
        solFromClose = entryMeta.allocatedSol + feeYHuman;
      }
    }
    const solFromJup = Number(liquidationReceipt?.totalOutSol || 0);
    const expectedXSol = effectiveAmountXHuman * activePx;
    const slippageBps = ((shouldCheckLiquidation || shouldCheckBouncePostClose) && expectedXSol > 0 && solFromJup > 0)
      ? Number((((expectedXSol - solFromJup) / expectedXSol) * 10000).toFixed(2))
      : 0;
    const gasSol = Number((estimateTxGasSol(closeReceipt) + (liquidationReceipt?.chunks?.length || 0) * 0.000015).toFixed(8));
    const ataRentRefundedFromLiq = effectiveArmed
      ? (liquidationReceipt?.ataCloseResult?.status === 'CONFIRMED' ? Number(liquidationReceipt.ataCloseResult.expectedRentRefundSol || 0) : 0)
      : Number(liquidationReceipt?.ataCloseResult?.expectedRentRefundSol || 0);
    const ataRentRefundedInline = effectiveArmed
      ? (inlineAtaCloseResult?.status === 'CONFIRMED' ? Number(inlineAtaCloseResult.expectedRentRefundSol || 0) : 0)
      : Number(inlineAtaCloseResult?.expectedRentRefundSol || 0);
    const ataRentActuallyRefunded = ataRentRefundedFromLiq + ataRentRefundedInline;
    const ataRentSpentOnClose = (effectiveArmed && !position.isEmpty && preCloseAtaExists === false && ataExistsAfterClose === true)
      ? (ataRentLamportsAfterClose != null ? Number(ataRentLamportsAfterClose) / 1e9 : ATA_RENT_SOL)
      : 0;
    const fallbackPosRentSol = Number(position.rentSol || POSITION_RENT_SOL);
    const netRentFlowSol = Number((fallbackPosRentSol + ataRentActuallyRefunded - ataRentSpentOnClose).toFixed(8));
    const isExecutedLeg = (leg) => Boolean(
      leg && (leg.broadcasted || leg.status === 'CONFIRMED' || leg.status === 'CONFIRMED_IDEMPOTENT_EXISTS')
    );
    const executedExitLegs = effectiveArmed
      ? [
        ...(closeReceipt.chunked && Array.isArray(closeReceipt.chunks)
          ? closeReceipt.chunks
          : [closeReceipt]).filter(isExecutedLeg),
        ...(liquidationReceipt?.chunks ?? []).filter(isExecutedLeg),
        ...(liquidationReceipt?.ataCloseResult?.batches ?? []).filter(isExecutedLeg),
        ...(inlineAtaCloseResult?.batches ?? []).filter(isExecutedLeg)
      ]
      : [];
    const allExitLegsHaveSignature = executedExitLegs.length > 0 &&
      executedExitLegs.every(leg => typeof leg?.signature === 'string' && leg.signature.length > 0);
    const exitConfirmedSignatures = allExitLegsHaveSignature
      ? executedExitLegs.map(leg => leg.signature)
      : [];
    const txDelta = effectiveArmed && allExitLegsHaveSignature && exitConfirmedSignatures.length > 0
      ? await computeConfirmedTxSolDelta(exitConfirmedSignatures, {
        positionAddress: position.address,
        userAtaX: derivedUserAtaX
      })
      : null;
    const usedTxMetaDelta = txDelta !== null;
    const txPosRentFlowSol = txDelta?.positionRentRefundedSol != null
      ? txDelta.positionRentRefundedSol
      : fallbackPosRentSol;
    const txAtaXRentFlowSol = txDelta?.userAtaXRentRefundedSol != null
      ? txDelta.userAtaXRentRefundedSol
      : (ataRentActuallyRefunded - ataRentSpentOnClose);
    const exactTxNetRentFlowSol = usedTxMetaDelta
      ? Number((txPosRentFlowSol + txAtaXRentFlowSol + txDelta.wsolAtaRentRefundedSol).toFixed(8))
      : netRentFlowSol;
    const rentRecoveredSol = Number((
      (txDelta?.positionRentRefundedSol != null ? Math.max(0, txDelta.positionRentRefundedSol) : fallbackPosRentSol) +
      (txDelta?.userAtaXRentRefundedSol != null ? Math.max(0, txDelta.userAtaXRentRefundedSol) : ataRentActuallyRefunded)
    ).toFixed(8));
    const hasWalletChainDelta =
      effectiveArmed &&
      preExitSpendableSol !== null &&
      finalPostExitSnap != null &&
      Number.isFinite(Number(finalPostExitSnap.spendableLiquidSol));
    const estimatedSolOut = Number((solFromClose + solFromJup).toFixed(8));
    let usedChainDelta = usedTxMetaDelta || hasWalletChainDelta;
    let accountingFallback = null;
    let realizedSolOut;
    if (usedTxMetaDelta) {
      realizedSolOut = Number(Math.max(0, txDelta.spendableDeltaSol - exactTxNetRentFlowSol).toFixed(8));
    } else if (hasWalletChainDelta) {
      const rawChainSolOut = Number(finalPostExitSnap.spendableLiquidSol) - preExitSpendableSol - netRentFlowSol;
      // Guard against stale pre-exit RPC balance reads (e.g., closing within seconds of open) producing false 0 SOL / -100% PnL.
      if (rawChainSolOut <= 0 && estimatedSolOut > 0) {
        realizedSolOut = estimatedSolOut;
        usedChainDelta = false;
        accountingFallback = 'ESTIMATED_STALE_PRE_BALANCE';
      } else {
        realizedSolOut = Number(Math.max(0, rawChainSolOut).toFixed(8));
      }
    } else {
      realizedSolOut = estimatedSolOut;
    }
    const allocatedSol = entryMeta?.allocatedSol ?? Number(position.allocatedSol || position.principalValueSol || 0);
    const realizedPnlSol = allocatedSol > 0
      ? Number((usedChainDelta ? (realizedSolOut - allocatedSol) : (realizedSolOut - allocatedSol - gasSol)).toFixed(8))
      : null;
    const realizedPnlPct = (allocatedSol > 0 && realizedPnlSol !== null)
      ? Number(((realizedPnlSol / allocatedSol) * 100).toFixed(4))
      : null;

    // Live feedback cooldowns: penalize toxic pools that suffer meaningful loss-making stop-losses
    // (ignore pure gas-friction defensive cancels like -0.00004 SOL), and pause new opens globally
    // when >=2 distinct pools break down within the regime window.
    if (effectiveArmed && realizedPnlSol !== null) {
      const exitNowMs = nowFn();
      const minCooldownLossSol = Math.max(0, Number(poolStopLossCooldownMinLossSol) || 0);
      const isMeaningfulBreakdownLoss = isBreakdown && (minCooldownLossSol > 0
        ? realizedPnlSol <= -minCooldownLossSol
        : realizedPnlSol < 0);
      if (isMeaningfulBreakdownLoss) {
        const prev = poolStopLossState.get(position.pool) ?? {consecutiveLosses: 0, cooldownUntil: 0};
        const consecutiveLosses = prev.consecutiveLosses + 1;
        const cooldownMs = consecutiveLosses >= 2 ? poolConsecutiveStopLossCooldownMs : poolStopLossCooldownMs;
        const cooldownUntil = exitNowMs + Math.max(0, Number(cooldownMs) || 0);
        poolStopLossState.set(position.pool, {consecutiveLosses, cooldownUntil});
        safeLog(
          'WARN',
          `[LIVE] Pool ${position.pool} entered stop-loss cooldown (${Math.round((cooldownUntil - exitNowMs) / 60000)}m, consecutiveLosses=${consecutiveLosses}, pnl=${realizedPnlSol.toFixed(6)}SOL)`
        );

        recentBreakdownByPool.set(position.pool, exitNowMs);
        for (const [bp, ts] of recentBreakdownByPool.entries()) {
          if (exitNowMs - ts > globalBreakdownWindowMs) {
            recentBreakdownByPool.delete(bp);
          }
        }
        if (recentBreakdownByPool.size >= globalBreakdownDistinctPools && globalBreakdownPauseMs > 0) {
          globalBreakdownPauseUntil = Math.max(globalBreakdownPauseUntil, exitNowMs + globalBreakdownPauseMs);
          safeLog(
            'WARN',
            `[LIVE] Global breakdown pause activated for ${Math.round((globalBreakdownPauseUntil - exitNowMs) / 60000)}m (${recentBreakdownByPool.size} distinct pools stopped out within ${Math.round(globalBreakdownWindowMs / 60000)}m)`
          );
        }
        await persistCooldownState();
      } else if (realizedPnlSol > 0) {
        if (poolStopLossState.delete(position.pool)) {
          await persistCooldownState();
        }
      }
    }

    const exitPair = entryMeta?.pair ?? (position.symbolX ? `${position.symbolX}/SOL` : null);
    const holdDurationMs = Number.isFinite(Number(entryMeta?.openedAt))
      ? Math.max(0, nowFn() - Number(entryMeta.openedAt))
      : null;
    const exitElapsedMs = Math.max(0, nowFn() - exitStartMs);
    const estimatedFeeSol = Number((feeYHuman + Number(position.feeX || 0) * activePx).toFixed(8));
    const feeXSol = Number((Number(position.feeX || 0) * activePx).toFixed(8));
    const feeYSol = Number(feeYHuman.toFixed(8));
    // Signed exit slippage + latency drift in SOL (matches signed slippageBps; avoids upward bias from clamping rebounds to 0).
    const swapCostSol = ((shouldCheckLiquidation || shouldCheckBouncePostClose) && expectedXSol > 0 && solFromJup > 0)
      ? Number((expectedXSol - solFromJup).toFixed(8))
      : 0;
    const inRangeStats = trackInRange(position, market.activeId);
    const inRangeSec = inRangeStats ? Math.round(inRangeStats.inRangeMs / 1000) : null;
    const inRangeTrackedSec = inRangeStats ? Math.round(inRangeStats.trackedMs / 1000) : null;
    if (closeWasBroadcast) inRangeByPosition.delete(position.address);

    await recordLedger({
      event: decision.signal,
      source,
      trigger: decision.trigger,
      pool: position.pool,
      pair: exitPair,
      positionPubkey: position.address,
      lowerBinId: position.lowerBinId,
      upperBinId: position.upperBinId,
      activeIdAtExit: market.activeId,
      modelExpectedDailyEvPct: entryMeta?.modelExpectedDailyEvPct ?? null,
      modelWidthBins: entryMeta?.modelWidthBins ?? position.binCount ?? (position.upperBinId - position.lowerBinId + 1),
      allocatedSol,
      realizedSolOut,
      realizedPnlSol,
      realizedPnlPct,
      estimatedFeeSol,
      feeXSol,
      feeYSol,
      swapCostSol,
      inRangeSec,
      inRangeTrackedSec,
      holdDurationMs,
      exitElapsedMs,
      accountingFallback,
      slippageBps,
      gasSol,
      rentRecoveredSol,
      navBeforeSol,
      signature: closeReceipt.signature ?? null,
      liquidationStatus: liquidationReceipt?.status ?? null,
      status: closeReceipt.status
    });

    const modeTag = effectiveDryRun ? '[DRY-RUN]' : '[LIVE]';
    const label = isBreakdown ? 'STOP-LOSS BREAKDOWN' : 'HARVEST BOUNCE PURE SOL';
    safeLog(
      'INFO',
      `${modeTag} CLOSE ${label} (${source}) pair=${exitPair || position.pool} pool=${position.pool} pos=${position.address} trigger=${decision.trigger} activeId=${market.activeId} out=${realizedSolOut.toFixed(6)}SOL pnl=${realizedPnlSol != null ? `${realizedPnlSol >= 0 ? '+' : ''}${realizedPnlSol.toFixed(6)}` : 'N/A'}SOL fee~=${estimatedFeeSol.toFixed(6)}SOL rent=+${rentRecoveredSol.toFixed(5)}SOL exitMs=${exitElapsedMs}ms status=${closeReceipt.status}`
    );
    await tg.send(
      `${modeTag} ${label} (${source})\nPool: ${position.pool}\nPosition: ${position.address}\nTrigger: ${decision.trigger} (activeId=${market.activeId}, range=[${position.lowerBinId}..${position.upperBinId}])\nOut: ${realizedSolOut.toFixed(6)} SOL | Rent: +${rentRecoveredSol.toFixed(5)} SOL | Gas: ${gasSol.toFixed(6)} SOL${liquidationReceipt ? `\nJupiter: ${liquidationReceipt.status} (${solFromJup.toFixed(6)} SOL)` : ''}`
    );

    return {
      status: closeReceipt.status,
      signal: decision.signal,
      source,
      positionPubkey: position.address,
      pool: position.pool,
      closeReceipt,
      liquidationReceipt,
      realizedSolOut,
      realizedPnlSol,
      slippageBps,
      gasSol,
      rentRecoveredSol
    };
  }

  async function processWsLbPairUpdateLocked({pool, data, slot = 0, receivedAt = nowFn()}) {
    const currentPositions = activePositionsByPool.get(pool) ?? [];
    if (currentPositions.length === 0) {
      return {handled: false, reason: 'NO_ACTIVE_POSITION_FOR_POOL', pool};
    }

    const prevSlot = maxSeenSlotByPool.get(pool) ?? 0;
    if (slot > 0 && prevSlot > 0 && slot < prevSlot) {
      return {handled: false, reason: 'STALE_WS_SLOT', pool, slot, prevSlot};
    }
    if (slot > prevSlot) maxSeenSlotByPool.set(pool, slot);

    const activeCoder = await ensureCoder();
    const decoded = decodeLbPairWsBytes(data, activeCoder, Math.floor(receivedAt / 1000));
    dryRunHealthState.wsVerifiedAtMs = receivedAt;
    dryRunHealthState.wsMessageCount++;
    const refPos = currentPositions[0];
    const decimalsX = refPos.decimalsX ?? 6;
    const decimalsY = refPos.decimalsY ?? 9;
    const activePriceQ64 = K.qPrice(decoded.activeId, BigInt(decoded.binStep)).toString();
    const activePrice = q64ToHumanPrice(activePriceQ64, decimalsX, decimalsY);

    const wsMarket = {
      pool,
      slot,
      receivedAt,
      activeId: decoded.activeId,
      binStep: decoded.binStep,
      activePrice,
      decimalsX,
      decimalsY,
      mintX: decoded.mintX,
      mintY: decoded.mintY,
      vaultX: decoded.vaultX,
      vaultY: decoded.vaultY,
      feeParams: decoded.feeParams,
      binMap: new Map()
    };

    const actions = [];
    let metaDirty = false;

    for (const rawPos of [...currentPositions]) {
      if (rawPos.quoteIsSol === false) {
        safeLog('WARN', `Skipping non-SOL-quote position ${rawPos.address} in pool ${pool} (quoteIsSol=false)`);
        continue;
      }
      const pos = enrichPositionWithEntryMeta(rawPos);
      trackInRange(pos, decoded.activeId, receivedAt);
      if (decoded.activeId >= pos.lowerBinId && decoded.activeId <= pos.upperBinId) {
        const existingMeta = entryMetaByPosition.get(pos.address);
        if (existingMeta && !existingMeta.touchedRange) {
          existingMeta.touchedRange = true;
          metaDirty = true;
        }
      }

      // When activeId strictly exceeds upperBinId on DLMM, a pure-SOL bid position [lower..upper]
      // has converted 100% back to pure Token Y (SOL). Restore amountY alongside zeroing amountX so
      // stale partially-filled heartbeat balances never falsely trigger SOL_STOP_LOSS_PCT on bounce.
      let posView = pos;
      if (decoded.activeId > pos.upperBinId) {
        const prevAmountX = Math.max(0, Number(pos.amountX) || 0);
        const prevAmountY = Math.max(0, Number(pos.amountY) || 0);
        const allocSol = Number.isFinite(Number(pos.allocatedSol)) && Number(pos.allocatedSol) > 0
          ? Number(pos.allocatedSol)
          : 0;
        const restoredAmountY = allocSol > 0
          ? Math.max(prevAmountY, allocSol)
          : (prevAmountY + prevAmountX * activePrice);
        posView = {
          ...pos,
          amountX: 0,
          amountXRaw: '0',
          amountY: restoredAmountY
        };
      }

      const decision = policy.evaluatePool({
        cand: null,
        market: wsMarket,
        position: posView
      });

      if (decision.signal === DECISION_SIGNALS.STOP_LOSS_BREAKDOWN ||
          decision.signal === DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL) {
        const exitRes = await executePositionExit({
          position: pos,
          market: wsMarket,
          decision,
          source: 'WEBSOCKET'
        });
        actions.push(exitRes);
      }
    }

    if (metaDirty) await persistEntryMeta();
    if (actions.length > 0) {
      await writeLiveStatus();
    }

    return {
      handled: true,
      pool,
      slot,
      activeId: decoded.activeId,
      activePrice,
      actions
    };
  }

  /**
   * Handle an incoming WebSocket LbPair account byte update in <1s.
   * Guards against regressive slots, coalesces newer updates arriving during an in-flight pool lock,
   * and immediately closes (+ Jupiter liquidates) on breakdown or bounce harvest.
   */
  async function handleWsLbPairUpdate({pool, data, slot = 0, receivedAt = nowFn()}) {
    if (!Buffer.isBuffer(data) || data.length === 0) {
      return {handled: false, reason: 'EMPTY_WS_ACCOUNT_DATA', pool};
    }
    const positions = activePositionsByPool.get(pool);
    if (!positions || positions.length === 0) {
      const sub = wsSubscriptions.get(pool);
      if (effectiveDryRun && sub?.isDryRunProbe) {
        try {
          const activeCoder = await ensureCoder();
          const decoded = decodeLbPairWsBytes(data, activeCoder, Math.floor(receivedAt / 1000));
          const firstVerify = dryRunHealthState.wsVerifiedAtMs === null;
          dryRunHealthState.wsVerifiedAtMs = receivedAt;
          dryRunHealthState.wsMessageCount++;
          if (firstVerify) {
            safeLog('INFO', `[DRY-RUN] WS verified on probe pool ${pool} (slot=${slot}, activeId=${decoded.activeId})`);
          }
          return {handled: true, dryRunProbe: true, pool, slot, activeId: decoded.activeId};
        } catch (err) {
          safeLog('WARN', `[DRY-RUN] WS probe decode failed for ${pool}: ${err?.message || err}`);
          return {handled: false, dryRunProbe: true, reason: 'WS_PROBE_DECODE_ERROR', pool};
        }
      }
      return {handled: false, reason: 'NO_ACTIVE_POSITION_FOR_POOL', pool};
    }

    const prevSlot = maxSeenSlotByPool.get(pool) ?? 0;
    if (slot > 0 && prevSlot > 0 && slot < prevSlot) {
      return {handled: false, reason: 'STALE_WS_SLOT', pool, slot, prevSlot};
    }

    if (inFlightPools.has(pool)) {
      const existingPending = pendingWsUpdates.get(pool);
      const minAcceptableSlot = Math.max(prevSlot, existingPending?.slot ?? 0);
      if (!existingPending || slot === 0 || slot > minAcceptableSlot) {
        pendingWsUpdates.set(pool, {pool, data, slot, receivedAt});
      }
      return {skipped: true, coalesced: true, reason: 'POOL_ACTION_IN_FLIGHT', pool, slot};
    }

    return withPoolLock(pool, () => processWsLbPairUpdateLocked({pool, data, slot, receivedAt}));
  }

  /**
   * Synchronize WebSocket LbPair subscriptions with all currently held position pools.
   * Reconnects dropped subscriptions (recreating Connection) and unsubscribes flat pools.
   */
  async function syncWsSubscriptions() {
    const desiredPools = new Set(activePositionsByPool.keys());
    const probePoolsSet = new Set();
    if (effectiveDryRun && !isPaused && !isStandbyUnconfigured() && !guard.isKillSwitchActive() && desiredPools.size === 0) {
      for (const p of dryRunWsProbePools) {
        if (p) {
          desiredPools.add(p);
          probePoolsSet.add(p);
        }
      }
    }
    const ws = desiredPools.size > 0 || wsSubscriptions.size > 0 ? ensureWsSubscriber() : null;
    if (!ws) return {subscribed: 0, unsubscribed: 0, reconnected: 0, activeCount: 0};

    let subscribed = 0;
    let unsubscribed = 0;
    let reconnected = 0;

    // Unsubscribe pools we no longer hold (or probe pools that changed)
    for (const [pool, sub] of [...wsSubscriptions.entries()]) {
      if (!desiredPools.has(pool)) {
        await ws.unsubscribe(sub.subId);
        wsSubscriptions.delete(pool);
        unsubscribed++;
      } else {
        sub.isDryRunProbe = probePoolsSet.has(pool);
      }
    }

    // If WS reports disconnected (and is NOT mid-handshake CONNECTING), recreate socket & force re-subscribe
    const connecting = typeof ws.isConnecting === 'function' ? ws.isConnecting() : false;
    const connected = typeof ws.isConnected === 'function' ? ws.isConnected() : true;
    if (!connected && !connecting && desiredPools.size > 0) {
      safeLog('WARN', `WS disconnected with ${desiredPools.size} desired pool(s); reconnecting...`);
      for (const [pool, sub] of [...wsSubscriptions.entries()]) {
        await ws.unsubscribe(sub.subId);
        wsSubscriptions.delete(pool);
      }
      if (typeof ws.reconnect === 'function') {
        await ws.reconnect();
      }
      dryRunHealthState.wsVerifiedAtMs = null;
      reconnected = desiredPools.size;
      safeLog('INFO', `WS reconnected; re-subscribing ${reconnected} pool(s)`);
    }

    for (const pool of desiredPools) {
      if (wsSubscriptions.has(pool)) continue;
      const isDryRunProbe = probePoolsSet.has(pool);
      const subId = await ws.subscribe(pool, update => {
        if (!update?.data || update.data.length === 0) return;
        handleWsLbPairUpdate({
          pool: update.pool || pool,
          data: update.data,
          slot: update.slot,
          receivedAt: update.receivedAt ?? nowFn()
        }).catch(err => {
          safeLog('ERROR', `WS handler error for ${pool}: ${err?.message || err}`);
        });
      });
      wsSubscriptions.set(pool, {subId, subscribedAt: nowFn(), isDryRunProbe});
      subscribed++;
      safeLog('INFO', `WS subscribed pool=${pool}${isDryRunProbe ? ' (dry-run probe)' : ''}`);
    }

    return {subscribed, unsubscribed, reconnected, activeCount: wsSubscriptions.size};
  }

  /**
   * Single-flight 10s heartbeat reconciliation & execution cycle.
   */
  async function runHeartbeatCycle() {
    if (controlMutationActive) {
      return {skipped: true, reason: 'CONTROL_MUTATION_IN_FLIGHT'};
    }
    if (cycleInFlight) {
      return {skipped: true, reason: 'HEARTBEAT_CYCLE_IN_FLIGHT'};
    }
    const p = executeHeartbeatCycleInternal();
    cycleInFlight = p;
    trackTask(p);
    try {
      return await p;
    } finally {
      if (cycleInFlight === p) cycleInFlight = null;
    }
  }

  async function executeHeartbeatCycleInternal() {
    cycleCount++;
    await initEntryMeta();
    await guard.init();
    if (!quotaLoaded) {
      quotaLoaded = true;
      await quotaTracker.load();
    }
    try {
      cachedWithdrawLock = await readWithdrawLock(resolvedDataDir);
    } catch {
      // Retain previous cachedWithdrawLock
    }
    const cycleStartMs = nowFn();

    if (isStandbyUnconfigured()) {
      await writeLiveStatus();
      return {
        cycle: cycleCount,
        ok: true,
        mode: 'STANDBY_UNCONFIGURED',
        standby: true,
        wallet: activeWallet,
        slot: 0,
        totalNavSol: null,
        activePositionsCount: 0,
        riskStatus: guard.getStatus()
      };
    }

    // Throttle redundant 10s RPC wallet scans when PAUSED, disarmed, and completely flat
    // (never throttles when LIVE-armed, kill-switch active, or any open position/residual asset exists).
    const pausedIdleThrottleMs = Math.max(0, Number(pausedIdleReconcileIntervalMs) || 0);
    const hasTrackedAssets = countTrackedPositions() > 0 ||
      (lastSnapshot?.positions?.length ?? 0) > 0 ||
      (lastRestoredState?.emptyPositionsToClose?.length ?? 0) > 0 ||
      (lastRestoredState?.residualTokensToLiquidate?.length ?? 0) > 0 ||
      (lastRestoredState?.closableEmptyAtas?.length ?? 0) > 0;
    const canThrottlePausedIdle = isPaused &&
      !effectiveArmed &&
      !guard.isKillSwitchActive() &&
      lastSnapshot !== null &&
      !hasTrackedAssets &&
      inFlightPools.size === 0 &&
      inFlightMints.size === 0 &&
      pausedIdleThrottleMs > 0 &&
      lastReconcileAtMs > 0 &&
      (cycleStartMs - lastReconcileAtMs) < pausedIdleThrottleMs;
    if (canThrottlePausedIdle) {
      await writeLiveStatus();
      return {
        cycle: cycleCount,
        ok: true,
        mode: getMode(),
        pausedIdleThrottled: true,
        wallet: activeWallet,
        slot: lastSnapshot.slot,
        totalNavSol: lastSnapshot.totalNavSol,
        activePositionsCount: 0,
        riskStatus: guard.getStatus()
      };
    }

    // 1. Truth-from-Chain reconciliation (throttle legacy Position V1 gPA to startup + every 6th cycle = 60s)
    const includeV1Positions = cycleCount === 1 || cycleCount % 6 === 0;
    let snapshot;
    try {
      snapshot = await chainReconciler.reconcileWallet(activeWallet, {
        knownPoolByMint: buildKnownPoolByMint(),
        includeV1Positions
      });
      lastReconcileAtMs = nowFn();
      lastCycleError = null;
    } catch (err) {
      lastCycleError = sanitize(err?.message || String(err));
      safeLog('WARN', `Heartbeat #${cycleCount} RPC reconcile error: ${lastCycleError}`);
      await guard.recordRpcFailure(err, nowFn());
      await writeLiveStatus();
      return {
        cycle: cycleCount,
        ok: false,
        mode: getMode(),
        error: lastCycleError,
        riskStatus: guard.getStatus()
      };
    }

    lastSnapshot = snapshot;
    const restored = restoreExecutorStateFromSnapshot(snapshot);
    lastRestoredState = restored;

    // P1-1 / P2-1: Feed BOTH HTTP RPC and active WS connection health into riskGuard (respecting CONNECTING grace)!
    const wsNeeded = restored.activePositionsByPool.size > 0 || wsSubscriptions.size > 0;
    const wsHealthy = !wsNeeded || !wsInstance ||
      (typeof wsInstance.isConnecting === 'function' && wsInstance.isConnecting()) ||
      typeof wsInstance.isConnected !== 'function' ||
      wsInstance.isConnected();
    if (!wsHealthy) {
      safeLog('WARN', `Heartbeat #${cycleCount} WS unhealthy (subscribed=${wsSubscriptions.size})`);
      await guard.recordRpcFailure(new Error('WS_DISCONNECTED'), nowFn());
    } else {
      await guard.recordRpcHealthy(nowFn());
    }

    // Update activePositionsByPool from Truth-from-Chain (skip pools currently mid-action so we don't clobber)
    // P2-2: Skip non-SOL-quote positions (quoteIsSol === false) with a clear warning log so manual SOL/USDC
    // positions in a shared wallet are never mis-evaluated as SOL quote.
    const filteredActiveByPool = new Map();
    for (const [pool, list] of restored.activePositionsByPool.entries()) {
      const solQuoteList = [];
      for (const pos of list) {
        if (pos.quoteIsSol === false) {
          safeLog('WARN', `Skipping non-SOL-quote position ${pos.address} on pool ${pool} (mintY=${pos.mintY || 'unknown'}, quoteIsSol=false)`);
          continue;
        }
        solQuoteList.push(pos);
      }
      if (solQuoteList.length > 0) {
        filteredActiveByPool.set(pool, solQuoteList);
      }
    }
    for (const pool of [...activePositionsByPool.keys()]) {
      if (!inFlightPools.has(pool) && !filteredActiveByPool.has(pool)) {
        activePositionsByPool.delete(pool);
      }
    }
    for (const [pool, list] of filteredActiveByPool.entries()) {
      if (!inFlightPools.has(pool)) {
        activePositionsByPool.set(pool, list);
      }
      for (const pos of list) {
        if (pos.mintX) knownPoolByMint.set(pos.mintX, pool);
      }
    }
    // Prune stale closed entries from entry-meta.json on full V1+V2 reconciliation scans when no pool is mid-action.
    if (effectiveArmed && includeV1Positions && inFlightPools.size === 0) {
      if (pruneStaleEntryMeta(snapshot.positions) > 0) {
        await persistEntryMeta();
      }
    }

    // 2. Daily drawdown hard kill-switch evaluation
    // P0-2: Defer drawdown ONLY when in-flight exits/liquidations exist or a KNOWN traded mint is unpriced.
    // Unknown 3rd-party spam airdrop tokens stay valued at 0 SOL and NEVER disable the 3% daily kill-switch.
    const knownPools = buildKnownPoolByMint();
    const hasUnpricedKnownMint = (snapshot.unpricedResidualMints ?? []).some(m => knownPools.has(m));
    const deferDrawdown = inFlightPools.size > 0 || inFlightMints.size > 0 || hasUnpricedKnownMint;
    let ddRes;

    if (guard.isKillSwitchActive()) {
      ddRes = {
        ok: false,
        killSwitchActive: true,
        newlyTriggered: false,
        currentNavSol: snapshot.totalNavSol,
        referenceNavSol: guard.getStatus().dailyState?.dayHighNavSol ?? snapshot.totalNavSol,
        killSwitchInfo: guard.getStatus().killSwitchInfo
      };
    } else if (deferDrawdown) {
      ddRes = {
        ok: true,
        deferred: true,
        deferReason: inFlightPools.size > 0 || inFlightMints.size > 0
          ? 'IN_FLIGHT_EXIT_OR_LIQUIDATION'
          : 'UNPRICED_KNOWN_TRADED_MINT',
        killSwitchActive: false,
        newlyTriggered: false,
        currentNavSol: snapshot.totalNavSol
      };
    } else {
      ddRes = await guard.evaluateDailyDrawdown(snapshot.totalNavSol, {nowMs: nowFn()});
    }

    // P0-3: When kill-switch is active, NEVER open new positions, AND keep retrying emergency flatten
    // if crash/partial failure left open positions or actionable residual Token X stranded!
    if (ddRes.killSwitchActive) {
      let retryFlattenResult = null;
      const nowMs = nowFn();
      const persistedSkippedMints = new Set([
        ...(Array.isArray(ddRes.killSwitchInfo?.skippedUnroutableMints) ? ddRes.killSwitchInfo.skippedUnroutableMints : []),
        ...(Array.isArray(guard.getStatus().killSwitchInfo?.skippedUnroutableMints) ? guard.getStatus().killSwitchInfo.skippedUnroutableMints : [])
      ]);
      const actionableResiduals = restored.residualTokensToLiquidate.filter(t => {
        if (persistedSkippedMints.has(t.mint)) return false;
        if (nowMs < (quarantinedResidualMints.get(t.mint) ?? 0)) return false;
        if (Number(t.priceSol) > 0 && Number(t.valueSol) < ECONOMICALLY_UNSWAPPABLE_DUST_SOL) return false;
        return true;
      });
      const hasStrandedAssets = (snapshot.positions?.length ?? 0) > 0 || actionableResiduals.length > 0;
      if (!ddRes.newlyTriggered && hasStrandedAssets) {
        retryFlattenResult = await guard.retryKillSwitchFlatten({
          reason: ddRes.killSwitchInfo?.reason || 'KILLSWITCH_CRASH_RECOVERY_FLATTEN',
          referenceNavSol: ddRes.referenceNavSol ?? guard.getStatus().dailyState?.dayHighNavSol ?? snapshot.totalNavSol,
          currentNavSol: snapshot.totalNavSol,
          drawdownPct: ddRes.drawdownPct ?? ddRes.killSwitchInfo?.drawdownPct ?? null
        });
        ingestFlattenSkippedMints(retryFlattenResult?.flattenResult);
      }
      await syncWsSubscriptions().catch(() => {});
      await writeLiveStatus();
      return {
        cycle: cycleCount,
        ok: false,
        mode: getMode(),
        haltedByKillSwitch: true,
        newlyTriggeredKillSwitch: ddRes.newlyTriggered,
        retryFlattenResult,
        drawdown: ddRes,
        totalNavSol: snapshot.totalNavSol,
        slot: snapshot.slot,
        riskStatus: guard.getStatus()
      };
    }

    // 3. Sync / reconnect WS subscriptions for all active position pools
    const wsSync = await syncWsSubscriptions();
    if (wsSync.reconnected > 0) {
      dryRunHealthState.wsReconnects += wsSync.reconnected;
    }

    // 4a. Reclaim empty position shells (~0.0574 SOL rent each)
    const emptyShellActions = [];
    for (const emptyPos of restored.emptyPositionsToClose) {
      if (emptyPos.quoteIsSol === false) {
        safeLog('WARN', `Skipping non-SOL-quote empty position ${emptyPos.address} on pool ${emptyPos.pool} (quoteIsSol=false)`);
        continue;
      }
      const res = await withPoolLock(emptyPos.pool, async () => {
        try {
          const receipt = await executor.executeClosePosition({
            market: {
              pool: emptyPos.pool,
              mintX: emptyPos.mintX,
              mintY: emptyPos.mintY || WSOL_MINT,
              vaultX: emptyPos.vaultX,
              vaultY: emptyPos.vaultY,
              tokenProgramX: emptyPos.tokenProgramX,
              tokenProgramY: emptyPos.tokenProgramY,
              activeId: emptyPos.activeId,
              binStep: emptyPos.binStep
            },
            positionPubkey: emptyPos.address,
            lowerBinId: emptyPos.lowerBinId,
            upperBinId: emptyPos.upperBinId,
            positionVersion: emptyPos.version || 'V2',
            bpsToRemove: 0,
            isEmpty: true,
            includeClaimFee: false,
            ensureUserAtas: false
          });
          if (receipt.status === 'DRY_RUN_SIMULATED' || receipt.status === 'CONFIRMED' || receipt.status === 'CONFIRMED_IDEMPOTENT_EXISTS') {
            // P2-1: background cleanup does not clear an active open-tx failure breaker
            guard.recordTxSuccess({isBackgroundCleanup: true});
            if (receipt.status === 'CONFIRMED' || receipt.status === 'CONFIRMED_IDEMPOTENT_EXISTS') {
              const oldMeta = entryMetaByPosition.get(emptyPos.address);
              if (oldMeta?.mintX && oldMeta?.pool) knownPoolByMint.set(oldMeta.mintX, oldMeta.pool);
              if (entryMetaByPosition.delete(emptyPos.address)) {
                await persistEntryMeta();
              }
              inRangeByPosition.delete(emptyPos.address);
              dryRunSimulatedExits.delete(emptyPos.address);
            }
          } else {
            await guard.recordTxFailure(new Error(`EMPTY_SHELL_CLOSE_${receipt.status}`), {position: emptyPos.address});
          }
          await recordLedger({
            event: 'EMPTY_SHELL_RECLAIM',
            source: 'HEARTBEAT',
            pool: emptyPos.pool,
            positionPubkey: emptyPos.address,
            rentRecoveredSol: emptyPos.rentSol,
            gasSol: estimateTxGasSol(receipt),
            signature: receipt.signature ?? null,
            status: receipt.status
          });
          return receipt;
        } catch (err) {
          await guard.recordTxFailure(err, {action: 'EMPTY_SHELL_RECLAIM', position: emptyPos.address});
          return {status: 'ERROR', error: sanitize(err?.message || String(err)), positionPubkey: emptyPos.address};
        }
      });
      emptyShellActions.push(res);
    }

    // 4b. Liquidate stray residual Token X ATAs (non-blocking, guarded by inFlightMints & active positions)
    //     & close zero-balance empty ATAs (never closing empty userAtaX of active or in-flight positions)
    const protectedMints = new Set(inFlightMints);
    for (const list of activePositionsByPool.values()) {
      for (const p of list) {
        if (p.mintX) protectedMints.add(p.mintX);
      }
    }
    for (const [pool, list] of restored.activePositionsByPool.entries()) {
      if (inFlightPools.has(pool)) {
        for (const p of list) {
          if (p.mintX) protectedMints.add(p.mintX);
        }
      }
    }
    for (const [mint, pool] of knownPoolByMint.entries()) {
      if (inFlightPools.has(pool)) protectedMints.add(mint);
    }

    const residualActions = [];
    for (const tok of restored.residualTokensToLiquidate) {
      if (tok.mint === WSOL_MINT) continue;
      if (protectedMints.has(tok.mint)) continue;
      const retryAfter = quarantinedResidualMints.get(tok.mint) ?? 0;
      if (retryAfter > 0 && nowFn() < retryAfter) {
        continue;
      }
      if (Number(tok.priceSol) > 0 && Number(tok.valueSol) < ECONOMICALLY_UNSWAPPABLE_DUST_SOL) {
        quarantinedResidualMints.set(tok.mint, nowFn() + spamMintQuarantineMs);
        continue;
      }
      const res = await withMintLock(tok.mint, async () => {
        try {
          const liqRes = await jupLiquidator.liquidateTokenToSol({
            inputMint: tok.mint,
            amountRaw: tok.amountRaw,
            ataAddress: tok.address,
            tokenProgramId: tok.tokenProgramId,
            slippageLadderBps: DEFAULT_URGENT_SLIPPAGE_LADDER_BPS,
            closeEmptyAta: true,
            onChainAtaBalanceRaw: effectiveDryRun ? BigInt(tok.amountRaw || '0') : null,
            urgent: true
          });
          const isUnknownMint = !knownPools.has(tok.mint);
          const isLowValDust = Number(tok.priceSol) > 0 && Number(tok.valueSol) < UNROUTABLE_DUST_QUARANTINE_SOL;
          const isUnroutableAbort = liqRes.status === 'ABORTED' &&
            (liqRes.rejectCode === 'JUPITER_ROUTE_UNAVAILABLE' || liqRes.rejectCode === 'ZERO_AMOUNT' || !liqRes.rejectCode);
          const shouldQuarantine = isUnroutableAbort && (isUnknownMint || isLowValDust);

          if (liqRes.status === 'DRY_RUN_SIMULATED' ||
              liqRes.status === 'DRY_RUN_QUOTE_VERIFIED' ||
              liqRes.status === 'CONFIRMED' ||
              liqRes.status === 'CONFIRMED_IDEMPOTENT_EXISTS') {
            quarantinedResidualMints.delete(tok.mint);
            guard.recordTxSuccess({isBackgroundCleanup: true});
          } else if (shouldQuarantine) {
            // Quarantine unroutable spam airdrops and economically unswappable Token X dust without tripping tx-failure breaker
            quarantinedResidualMints.set(tok.mint, nowFn() + spamMintQuarantineMs);
          } else {
            await guard.recordTxFailure(new Error(`RESIDUAL_LIQ_${liqRes.status}`), {mint: tok.mint});
          }
          await recordLedger({
            event: 'RESIDUAL_LIQUIDATION',
            source: 'HEARTBEAT',
            pool: tok.pricePool ?? null,
            positionPubkey: null,
            inputMint: tok.mint,
            realizedSolOut: liqRes.totalOutSol ?? 0,
            rentRecoveredSol: liqRes.ataCloseResult?.expectedRentRefundSol ?? 0,
            status: liqRes.status,
            quarantined: shouldQuarantine
          });
          return liqRes;
        } catch (err) {
          await guard.recordTxFailure(err, {action: 'RESIDUAL_LIQUIDATION', mint: tok.mint});
          return {status: 'ERROR', mint: tok.mint, error: sanitize(err?.message || String(err))};
        }
      }, {wait: false});
      residualActions.push(res);
    }

    let emptyAtaResult = null;
    const safeEmptyAtas = restored.closableEmptyAtas.filter(a => !protectedMints.has(a.mint));
    if (safeEmptyAtas.length > 0) {
      try {
        emptyAtaResult = await jupLiquidator.closeEmptyAtas({ataEntries: safeEmptyAtas});
      } catch (err) {
        emptyAtaResult = {status: 'ERROR', error: sanitize(err?.message || String(err))};
      }
    }

    // 4c. Auto-unwrap accumulated WSOL when nativeSol dips low (so gas/rent never starves opens despite large WSOL)
    let wsolUnwrapResult = null;
    const nativeLowThreshold = (Number(guard.config.positionRentSol) || POSITION_RENT_SOL) +
      (Number(guard.config.reserveGasSol) || 0.08) * 1.5;
    if (inFlightPools.size === 0 &&
        inFlightMints.size === 0 &&
        !ddRes.killSwitchActive &&
        Number(snapshot.nativeSol ?? 0) < nativeLowThreshold &&
        Number(snapshot.wsolSol ?? 0) > 0.1 &&
        typeof jupLiquidator.unwrapWsolAta === 'function') {
      try {
        wsolUnwrapResult = await jupLiquidator.unwrapWsolAta({wsolAta: snapshot.wsolAta});
      } catch (err) {
        wsolUnwrapResult = {status: 'ERROR', error: sanitize(err?.message || String(err))};
      }
    }

    // In LIVE mode, refresh lastSnapshot & cycle snapshot after any confirmed Step 4 balance mutation
    if (effectiveArmed) {
      const isConfirmed = r => r?.status === 'CONFIRMED' || r?.status === 'CONFIRMED_IDEMPOTENT_EXISTS';
      const step4Mutated = emptyShellActions.some(isConfirmed) ||
        residualActions.some(isConfirmed) ||
        isConfirmed(emptyAtaResult) ||
        isConfirmed(wsolUnwrapResult);
      if (step4Mutated) {
        const unwrapSlot = (wsolUnwrapResult?.batches ?? []).reduce((m, b) => Math.max(m, Number(b?.slot) || 0), 0);
        const step4Slot = Math.max(
          unwrapSlot,
          ...emptyShellActions.map(r => Number(r?.slot) || 0),
          ...residualActions.map(r => Number(r?.maxConfirmedSlot) || 0)
        );
        await refreshLiveSpendableSnapshot(step4Slot);
        if (lastSnapshot) snapshot = lastSnapshot;
      }
    }

    // 5. Heartbeat fallback evaluation of all open positions (fetch HTTP market snapshot BEFORE acquiring withPoolLock)
    const positionActions = [];
    for (const [pool] of [...activePositionsByPool.entries()]) {
      let liveMarket = null;
      if ((activePositionsByPool.get(pool)?.length ?? 0) > 0) {
        try {
          liveMarket = await resolveMarketSnapshot(pool);
        } catch {
          liveMarket = null;
        }
        if (liveMarket && Number(snapshot.slot) > 0 && Number(liveMarket.slot) > 0 && Number(liveMarket.slot) < Number(snapshot.slot)) {
          liveMarket = null;
        }
      }
      const res = await withPoolLock(pool, async () => {
        const actions = [];
        const currentList = activePositionsByPool.get(pool) ?? [];
        if (currentList.length === 0) return actions;
        const marketSlot = Number(liveMarket?.slot ?? snapshot.slot) || 0;
        const maxSeen = maxSeenSlotByPool.get(pool) ?? 0;
        if (marketSlot > 0 && maxSeen > 0 && marketSlot < maxSeen) {
          return actions;
        }
        if (marketSlot > maxSeen) maxSeenSlotByPool.set(pool, marketSlot);
        for (const rawPos of [...currentList]) {
          if (rawPos.quoteIsSol === false) {
            safeLog('WARN', `Skipping non-SOL-quote position ${rawPos.address} on pool ${pool} (quoteIsSol=false)`);
            continue;
          }
          const pos = enrichPositionWithEntryMeta(rawPos);
          const market = liveMarket ?? {
            pool: pos.pool,
            slot: snapshot.slot,
            receivedAt: snapshot.reconciledAt,
            activeId: pos.activeId,
            binStep: pos.binStep,
            activePrice: pos.activePrice,
            decimalsX: pos.decimalsX ?? 6,
            decimalsY: pos.decimalsY ?? 9,
            mintX: pos.mintX,
            mintY: pos.mintY,
            vaultX: pos.vaultX,
            vaultY: pos.vaultY,
            feeParams: {
              baseFeeBps: pos.binStep,
              variableFeeBps: 0,
              totalFeeBps: pos.binStep,
              protocolShare: 500,
              collectFeeMode: 0,
              volatilityAccumulator: 0
            },
            binMap: new Map()
          };
          const decision = policy.evaluatePool({cand: null, market, position: pos});
          trackInRange(pos, market.activeId);
          if (decision.signal === DECISION_SIGNALS.STOP_LOSS_BREAKDOWN ||
              decision.signal === DECISION_SIGNALS.HARVEST_BOUNCE_PURE_SOL) {
            actions.push(await executePositionExit({
              position: pos,
              market,
              decision,
              source: 'HEARTBEAT'
            }));
          }
        }
        return actions;
      });
      if (Array.isArray(res)) positionActions.push(...res);
    }

    // 6. Evaluate candidate openings when riskGuard permits & not paused (P0-2: nativeSol rent + multi-open WSOL depletion + DRY_RUN dedup + P1-2 per-mintX dedup)
    const openActions = [];
    const funnelRows = [];
    let funnelOnchainProbed = 0;
    let funnelSeriesReady = 0;
    let funnelPositiveEv = 0;
    let funnelApiScanned = 0;
    let funnelTierAdmitted = 0;
    const minSamplesCfg = policy?.config?.minPriceSamples ?? 9;

    if (typeof candidateFetcher === 'function' && !guard.getStatus().openPaused && !isPaused) {
      let activeCount = [...activePositionsByPool.values()].reduce((s, l) => s + l.length, 0);
      const probeLimit = activeCount === 0 ? activeMaxCandidatesWhenIdle : activeMaxCandidatesWhenActive;
      const candidates = await candidateFetcher({maxCandidates: probeLimit});
      const candList = Array.isArray(candidates) ? candidates : [];
      const scanStats = typeof candidateFetcher.getLastScanStats === 'function'
        ? candidateFetcher.getLastScanStats()
        : null;
      funnelApiScanned = scanStats?.apiScanned || candList.length;
      funnelTierAdmitted = scanStats?.tierAdmitted || candList.length;

      let deployedSol = [...activePositionsByPool.values()]
        .flat()
        .reduce((s, p) => s + Number(p.principalValueSol || 0), 0);
      let spendableSol = Number(snapshot.spendableLiquidSol ?? 0);
      let remainingNativeSol = Number(snapshot.nativeSol ?? snapshot.spendableLiquidSol ?? 0);
      let remainingWsolLamports = BigInt(snapshot.wsolLamports || '0');
      const activeMintXs = new Set();
      for (const list of activePositionsByPool.values()) {
        for (const p of list) {
          if (p.mintX) activeMintXs.add(p.mintX);
        }
      }
      const openedMintsThisCycle = new Set();
      const probedPoolsThisCycle = new Set();

      for (const cand of candList) {
        const pool = String(cand?.pool || cand?.address || '').trim();
        const pairLabel = `${cand?.symbolX || cand?.token_x?.symbol || pool.slice(0, 6)}/SOL`;
        const candTier = cand?.assetTier || 'UNKNOWN';
        if (!pool) continue;
        probedPoolsThisCycle.add(pool);
        if (activePositionsByPool.has(pool) || inFlightPools.has(pool)) {
          funnelRows.push({
            pool,
            pair: pairLabel,
            tier: candTier,
            samples: 0,
            minSamples: minSamplesCfg,
            vr4: null,
            efficiency: null,
            toxicMarkoutBps: null,
            netEvDailyPct: null,
            status: 'ACTIVE',
            rejectCode: null,
            rejectReasonZh: '持仓监控中'
          });
          continue;
        }
        const candMintX = String(cand?.mintX || cand?.token_x?.address || '').trim();
        if (isSafetyRejected({pool, mintX: candMintX})) {
          continue;
        }
        const cycleNowMs = nowFn();
        const inGlobalPause = effectiveArmed && globalBreakdownPauseUntil > cycleNowMs;
        const slState = effectiveArmed ? poolStopLossState.get(pool) : null;
        const inPoolCooldown = Boolean(slState && slState.cooldownUntil > cycleNowMs);
        if (inGlobalPause || inPoolCooldown) {
          const cdCode = inGlobalPause ? 'GLOBAL_BREAKDOWN_PAUSE' : 'POOL_STOP_LOSS_COOLDOWN';
          let samples = 0;
          let vr4 = null;
          let efficiency = null;
          let toxicMarkoutBps = null;
          if (keepWarmDuringCooldown) {
            const warmRes = await withPoolLock(pool, async () => {
              const market = await resolveMarketSnapshot(pool, cand);
              if (!market) return null;
              funnelOnchainProbed++;
              const obs = policy.observeMarket(market);
              if (obs?.features?.ready) funnelSeriesReady++;
              return obs;
            });
            if (warmRes && !warmRes.skipped) {
              const feat = warmRes.features ?? null;
              samples = Number(feat?.sampleCount ?? 0);
              vr4 = feat?.vr4 != null ? Number(feat.vr4.toFixed(3)) : null;
              efficiency = feat?.efficiency != null ? Number(feat.efficiency.toFixed(3)) : null;
              toxicMarkoutBps = Number.isFinite(Number(warmRes?.toxicFlow?.bidMarkoutBps))
                ? Number(Number(warmRes.toxicFlow.bidMarkoutBps).toFixed(1))
                : null;
            }
          }
          funnelRows.push({
            pool,
            pair: pairLabel,
            tier: candTier,
            samples,
            minSamples: minSamplesCfg,
            vr4,
            efficiency,
            toxicMarkoutBps,
            netEvDailyPct: null,
            status: 'COOLDOWN',
            rejectCode: cdCode,
            rejectReasonZh: translateRejectReasonZh(cdCode)
          });
          continue;
        }
        if (candMintX && (activeMintXs.has(candMintX) || inFlightMints.has(candMintX) || openedMintsThisCycle.has(candMintX))) {
          funnelRows.push({
            pool,
            pair: pairLabel,
            tier: candTier,
            samples: 0,
            minSamples: minSamplesCfg,
            vr4: null,
            efficiency: null,
            toxicMarkoutBps: null,
            netEvDailyPct: null,
            status: 'REJECTED',
            rejectCode: 'SKIPPED_DUPLICATE_MINT_X',
            rejectReasonZh: translateRejectReasonZh('SKIPPED_DUPLICATE_MINT_X')
          });
          continue;
        }

        const lastSimAt = effectiveDryRun ? (dryRunSimulatedOpens.get(pool) ?? 0) : 0;
        const inDryRunCooldown = effectiveDryRun && lastSimAt > 0 && (nowFn() - lastSimAt < dryRunSimCooldownMs);

        const existingWsolSol = Number(remainingWsolLamports) / 1e9;
        const allocSol = guard.computeSafeAllocSol({
          desiredSol: guard.config.maxSolPerPosition,
          currentDeployedSol: deployedSol,
          spendableLiquidSol: spendableSol,
          nativeSol: remainingNativeSol,
          existingWsolSol
        });
        let budget = null;
        if (!inDryRunCooldown) {
          budget = await guard.canOpenPosition({
            requestedSol: allocSol,
            activePositionsCount: activeCount,
            currentDeployedSol: deployedSol,
            spendableLiquidSol: spendableSol,
            nativeSol: remainingNativeSol,
            existingWsolSol,
            nowMs: nowFn()
          });
          if (!budget.allowed) break;
        }

        const openRes = await withPoolLock(pool, async () => {
          const market = await resolveMarketSnapshot(pool, cand);
          if (!market) return null;
          funnelOnchainProbed++;
          if (inDryRunCooldown) {
            // Keep sampling on-chain price series during DRY_RUN cooldown so there are no blind gaps
            const obs = policy.observeMarket(market);
            const feat = obs?.features ?? null;
            const samples = Number(feat?.sampleCount ?? 0);
            if (feat?.ready) funnelSeriesReady++;
            funnelRows.push({
              pool,
              pair: pairLabel,
              tier: candTier,
              samples,
              minSamples: minSamplesCfg,
              vr4: feat?.vr4 != null ? Number(feat.vr4.toFixed(3)) : null,
              efficiency: feat?.efficiency != null ? Number(feat.efficiency.toFixed(3)) : null,
              toxicMarkoutBps: Number.isFinite(Number(obs?.toxicFlow?.bidMarkoutBps))
                ? Number(Number(obs.toxicFlow.bidMarkoutBps).toFixed(1))
                : null,
              netEvDailyPct: null,
              status: 'COOLDOWN',
              rejectCode: 'DRY_RUN_COOLDOWN',
              rejectReasonZh: translateRejectReasonZh('DRY_RUN_COOLDOWN')
            });
            return {status: 'DRY_RUN_COOLDOWN', pool};
          }
          if (market.mintX && (activeMintXs.has(market.mintX) || inFlightMints.has(market.mintX) || openedMintsThisCycle.has(market.mintX))) {
            funnelRows.push({
              pool,
              pair: pairLabel,
              tier: candTier,
              samples: 0,
              minSamples: minSamplesCfg,
              vr4: null,
              efficiency: null,
              toxicMarkoutBps: null,
              netEvDailyPct: null,
              status: 'REJECTED',
              rejectCode: 'SKIPPED_DUPLICATE_MINT_X',
              rejectReasonZh: translateRejectReasonZh('SKIPPED_DUPLICATE_MINT_X')
            });
            return {status: 'SKIPPED_DUPLICATE_MINT_X', pool, mintX: market.mintX};
          }
          let finalAllocSol = budget.approvedSol;
          let decision;
          if (dynamicSizingConfig?.enabled === true) {
            const dynMinSol = Math.max(0.05, Number(dynamicSizingConfig.minSolPerPosition) || 0.5);
            const dynMaxSol = Math.min(guard.config.maxSolPerPosition, Number(dynamicSizingConfig.maxSolPerPosition) || 2.0);
            const probeSol = Math.min(budget.approvedSol, dynMinSol);
            const preDec = policy.evaluatePool({cand, market, position: null, allocSol: probeSol});
            if (preDec.signal === DECISION_SIGNALS.OPEN_PURE_SOL_BID && preDec.ev && preDec.plan) {
              const dyn = computeDynamicPositionSizeSol({
                ev: preDec.ev,
                market,
                binCount: preDec.plan.binCount,
                availSol: budget.approvedSol,
                minSolPerPosition: dynMinSol,
                maxSolPerPosition: dynMaxSol,
                maxBinCrowdingPct: dynamicSizingConfig.maxBinCrowdingPct ?? 18,
                baseEvDailyPct: dynamicSizingConfig.baseEvDailyPct ?? 2.0,
                maxEvDailyPct: dynamicSizingConfig.maxEvDailyPct ?? 12.0
              });
              if (dyn.approvedSol < dynMinSol) {
                decision = {
                  ...preDec,
                  signal: DECISION_SIGNALS.NO_LP,
                  admitted: false,
                  rejectCode: dyn.cappedByCrowding ? 'BIN_CROWDING_SHARE_EXCEEDED' : 'INSUFFICIENT_ALLOC_SOL',
                  reason: `Dynamic position size ${dyn.approvedSol.toFixed(4)} SOL < min ${dynMinSol} SOL`,
                  plan: null
                };
              } else {
                finalAllocSol = dyn.approvedSol;
                decision = Math.abs(finalAllocSol - probeSol) > 1e-6
                  ? policy.evaluatePool({cand, market, position: null, allocSol: finalAllocSol})
                  : preDec;
              }
            } else {
              decision = preDec;
            }
          } else {
            decision = policy.evaluatePool({cand, market, position: null, allocSol: budget.approvedSol});
          }
          const feat = decision?.features ?? null;
          const samples = Number(feat?.sampleCount ?? 0);
          if (feat?.ready) funnelSeriesReady++;
          if (decision.signal === DECISION_SIGNALS.OPEN_PURE_SOL_BID) funnelPositiveEv++;

          funnelRows.push({
            pool,
            pair: pairLabel,
            tier: decision?.assetTier || candTier,
            samples,
            minSamples: minSamplesCfg,
            vr4: feat?.vr4 != null ? Number(feat.vr4.toFixed(3)) : null,
            efficiency: feat?.efficiency != null ? Number(feat.efficiency.toFixed(3)) : null,
            toxicMarkoutBps: Number.isFinite(Number(decision?.toxicFlow?.bidMarkoutBps))
              ? Number(Number(decision.toxicFlow.bidMarkoutBps).toFixed(1))
              : null,
            netEvDailyPct: Number.isFinite(Number(decision?.ev?.netEvDailyPct))
              ? Number(Number(decision.ev.netEvDailyPct).toFixed(3))
              : null,
            status: decision.signal === DECISION_SIGNALS.OPEN_PURE_SOL_BID
              ? 'OPEN_SIGNAL'
              : (decision.rejectCode === 'PRICE_SERIES_WARMING_UP' ? 'WARMING_UP' : 'REJECTED'),
            rejectCode: decision.rejectCode ?? null,
            rejectReasonZh: decision.signal === DECISION_SIGNALS.OPEN_PURE_SOL_BID
              ? `正 EV 入场信号 (+${Number(decision.ev?.netEvDailyPct || 0).toFixed(2)}%/d)`
              : translateRejectReasonZh(decision.rejectCode, decision.reason)
          });

          if (decision.signal !== DECISION_SIGNALS.OPEN_PURE_SOL_BID || !decision.plan) {
            if (decision.rejectCode && PERMANENT_SAFETY_REJECT_CODES.has(decision.rejectCode)) {
              const exp = nowFn() + effSafetyRejectTtlMs;
              safetyRejectedPools.set(pool, exp);
              const rejMint = market.mintX || candMintX;
              if (MINT_LEVEL_SAFETY_REJECT_CODES.has(decision.rejectCode) && rejMint) {
                safetyRejectedMints.set(rejMint, exp);
              }
            }
            return {status: 'NO_LP', pool, rejectCode: decision.rejectCode, reason: decision.reason};
          }

          const tokenXAtaExists =
            (snapshot.residualTokens ?? []).some(t => t.mint === market.mintX) ||
            (snapshot.closableEmptyAtas ?? []).some(a => a.mint === market.mintX);

          try {
            const receipt = await executor.executeOpenPureSolBid({
              market,
              plan: decision.plan,
              existingWsolLamports: remainingWsolLamports,
              wsolAtaExists: (snapshot.wsolAccounts?.length ?? 0) > 0,
              tokenXAtaExists
            });

            // P1-5: Clean up ephemeral / failed-simulation keyfile in BOTH DRY_RUN and LIVE modes so failed opens never leak 0600 keyfiles
            if (!receipt.broadcasted && !receipt.alreadyOnChain && receipt.positionKeyFile) {
              await unlink(receipt.positionKeyFile).catch(() => {});
            }

            const openOk = receipt.status === 'DRY_RUN_SIMULATED' ||
              receipt.status === 'CONFIRMED' ||
              receipt.status === 'CONFIRMED_IDEMPOTENT_EXISTS';

            if (openOk) {
              if (market.mintX) {
                openedMintsThisCycle.add(market.mintX);
                activeMintXs.add(market.mintX);
              }
              if (candMintX) {
                openedMintsThisCycle.add(candMintX);
                activeMintXs.add(candMintX);
              }
              guard.recordTxSuccess();
              if (effectiveDryRun) {
                dryRunSimulatedOpens.set(pool, nowFn());
                if (receipt.status === 'DRY_RUN_SIMULATED') dryRunHealthState.simTxPassCount++;
              } else {
                const actualPosRentSol = await resolveActualPositionRentSol(receipt.positionPubkey, receipt.signature ?? null);
                const synthPos = {
                  address: receipt.positionPubkey,
                  version: 'V2',
                  lbPair: pool,
                  pool,
                  mintX: market.mintX,
                  mintY: market.mintY || WSOL_MINT,
                  vaultX: market.vaultX,
                  vaultY: market.vaultY,
                  tokenProgramX: market.tokenProgramX,
                  tokenProgramY: market.tokenProgramY,
                  decimalsX: market.decimalsX ?? 6,
                  decimalsY: market.decimalsY ?? 9,
                  binStep: market.binStep,
                  activeId: market.activeId,
                  activePrice: market.activePrice,
                  lowerBinId: decision.plan.lowerBinId,
                  upperBinId: decision.plan.upperBinId,
                  binCount: decision.plan.binCount,
                  inRange: false,
                  belowRange: false,
                  aboveRange: true,
                  quoteIsSol: true,
                  isPureSol: true,
                  isEmpty: false,
                  amountY: decision.plan.amountYSol,
                  amountYRaw: decision.plan.amountYRaw,
                  amountX: 0,
                  amountXRaw: '0',
                  feeX: 0,
                  feeXRaw: '0',
                  feeY: 0,
                  feeYRaw: '0',
                  rentSol: actualPosRentSol,
                  principalValueSol: decision.plan.amountYSol,
                  allocatedSol: decision.plan.amountYSol,
                  unclaimedFeeValueSol: 0,
                  positionValueSol: decision.plan.amountYSol + actualPosRentSol,
                  touchedRange: false
                };
                const existingActive = activePositionsByPool.get(pool) ?? [];
                if (!existingActive.some(p => p.address === synthPos.address)) {
                  activePositionsByPool.set(pool, [...existingActive, synthPos]);
                }
                entryMetaByPosition.set(receipt.positionPubkey, {
                  pool,
                  mintX: market.mintX,
                  symbolX: cand?.symbolX || market?.symbolX || null,
                  pair: cand?.symbolX ? `${cand.symbolX}/SOL` : (market?.symbolX ? `${market.symbolX}/SOL` : null),
                  allocatedSol: decision.plan.amountYSol,
                  modelExpectedDailyEvPct: decision.ev?.netEvDailyPct ?? null,
                  modelWidthBins: decision.plan.binCount,
                  touchedRange: false,
                  openedAt: nowFn()
                });
                if (market.mintX) knownPoolByMint.set(market.mintX, pool);
                await persistEntryMeta();
                await refreshLiveSpendableSnapshot(Number(receipt.slot) || 0);
                if (lastSnapshot) snapshot = lastSnapshot;
              }

              await recordLedger({
                event: 'OPEN_PURE_SOL_BID',
                source: 'HEARTBEAT',
                pool,
                pair: cand?.symbolX ? `${cand.symbolX}/SOL` : (market?.symbolX ? `${market.symbolX}/SOL` : null),
                positionPubkey: receipt.positionPubkey,
                lowerBinId: decision.plan.lowerBinId,
                upperBinId: decision.plan.upperBinId,
                modelExpectedDailyEvPct: decision.ev?.netEvDailyPct ?? null,
                modelWidthBins: decision.plan.binCount,
                allocatedSol: decision.plan.amountYSol,
                gasSol: estimateTxGasSol(receipt),
                navBeforeSol: snapshot.totalNavSol,
                signature: receipt.signature ?? null,
                status: receipt.status
              });

              const modeTag = effectiveDryRun ? '[DRY-RUN]' : '[LIVE]';
              safeLog(
                'INFO',
                `${modeTag} OPEN ${cand.symbolX || pool}/SOL pool=${pool} pos=${receipt.positionPubkey} bins=[${decision.plan.lowerBinId}..${decision.plan.upperBinId}](${decision.plan.binCount}) size=${decision.plan.amountYSol.toFixed(4)}SOL ev=+${Number(decision.ev?.netEvDailyPct || 0).toFixed(2)}%/d status=${receipt.status}`
              );
              await tg.send(
                `${modeTag} OPEN PURE SOL BID\nPool: ${cand.symbolX || pool} (${pool})\nPosition: ${receipt.positionPubkey}\nRange: [${decision.plan.lowerBinId}..${decision.plan.upperBinId}] (${decision.plan.binCount} bins)\nSize: ${decision.plan.amountYSol.toFixed(4)} SOL | Model EV: +${Number(decision.ev?.netEvDailyPct || 0).toFixed(2)}%/d`
              );
            } else {
              safeLog('WARN', `${effectiveDryRun ? '[DRY-RUN]' : '[LIVE]'} OPEN FAILED pool=${pool} status=${receipt.status}`);
              if (effectiveDryRun) dryRunHealthState.simTxFailCount++;
              await guard.recordTxFailure(new Error(`OPEN_STATUS_${receipt.status}`), {pool});
            }

            return {...receipt, allocatedSol: decision.plan.amountYSol};
          } catch (err) {
            safeLog('WARN', `${effectiveDryRun ? '[DRY-RUN]' : '[LIVE]'} OPEN ERROR pool=${pool}: ${err?.message || err}`);
            if (effectiveDryRun) dryRunHealthState.simTxFailCount++;
            await guard.recordTxFailure(err, {action: 'OPEN_PURE_SOL_BID', pool});
            return {status: 'ERROR', pool, error: sanitize(err?.message || String(err))};
          }
        });

        if (openRes && (openRes.status === 'DRY_RUN_SIMULATED' || openRes.status === 'CONFIRMED' || openRes.status === 'CONFIRMED_IDEMPOTENT_EXISTS')) {
          const usedAllocSol = Number.isFinite(Number(openRes.allocatedSol)) && Number(openRes.allocatedSol) > 0
            ? Number(openRes.allocatedSol)
            : budget.approvedSol;
          const neededLamports = BigInt(Math.round(usedAllocSol * 1e9));
          const usedWsol = neededLamports <= remainingWsolLamports ? neededLamports : remainingWsolLamports;
          const wrapSol = Number(neededLamports - usedWsol) / 1e9;
          remainingWsolLamports -= usedWsol;
          remainingNativeSol = Math.max(0, remainingNativeSol - wrapSol - POSITION_RENT_SOL - 0.005);
          activeCount++;
          deployedSol += usedAllocSol;
          spendableSol = Math.max(0, spendableSol - usedAllocSol - POSITION_RENT_SOL);
        }
        if (openRes) openActions.push(openRes);
        if (!effectiveDryRun && openRes?.status === 'ERROR') {
          break;
        }
      }

      if (keepWarmDuringCooldown && effectiveArmed) {
        const warmNowMs = nowFn();
        for (const [cdPool, slState] of poolStopLossState.entries()) {
          if (!slState || !(slState.cooldownUntil > warmNowMs)) continue;
          if (probedPoolsThisCycle.has(cdPool)) continue;
          if (activePositionsByPool.has(cdPool) || inFlightPools.has(cdPool)) continue;
          if (isSafetyRejected({pool: cdPool})) continue;
          probedPoolsThisCycle.add(cdPool);
          const warmRes = await withPoolLock(cdPool, async () => {
            const market = await resolveMarketSnapshot(cdPool, null);
            if (!market) return null;
            funnelOnchainProbed++;
            const obs = policy.observeMarket(market);
            if (obs?.features?.ready) funnelSeriesReady++;
            return obs;
          });
          if (warmRes && !warmRes.skipped) {
            const feat = warmRes.features ?? null;
            funnelRows.push({
              pool: cdPool,
              pair: `${cdPool.slice(0, 6)}/SOL`,
              tier: 'COOLDOWN',
              samples: Number(feat?.sampleCount ?? 0),
              minSamples: minSamplesCfg,
              vr4: feat?.vr4 != null ? Number(feat.vr4.toFixed(3)) : null,
              efficiency: feat?.efficiency != null ? Number(feat.efficiency.toFixed(3)) : null,
              toxicMarkoutBps: Number.isFinite(Number(warmRes?.toxicFlow?.bidMarkoutBps))
                ? Number(Number(warmRes.toxicFlow.bidMarkoutBps).toFixed(1))
                : null,
              netEvDailyPct: null,
              status: 'COOLDOWN',
              rejectCode: 'POOL_STOP_LOSS_COOLDOWN',
              rejectReasonZh: translateRejectReasonZh('POOL_STOP_LOSS_COOLDOWN')
            });
          }
        }
      }

      const topRows = funnelRows.slice(0, 12);
      lastCandidateFunnel = {
        updatedAtMs: nowFn(),
        stages: {
          apiScanned: funnelApiScanned,
          tierAdmitted: funnelTierAdmitted,
          probed: funnelOnchainProbed,
          onchainProbed: funnelOnchainProbed,
          seriesReady: funnelSeriesReady,
          positiveEv: funnelPositiveEv
        },
        candidates: topRows,
        topCandidates: topRows
      };

      // In DRY_RUN with 0 active positions, keep 1 active candidate pool subscribed on WS to verify WS health
      if (effectiveDryRun && activePositionsByPool.size === 0) {
        const probePool = topRows.find(r => r?.pool)?.pool ||
          candList.map(c => String(c?.pool || c?.address || '').trim()).find(Boolean) ||
          null;
        dryRunWsProbePools = probePool ? [probePool] : [];
      } else {
        dryRunWsProbePools = [];
      }
    } else if (!effectiveDryRun || activePositionsByPool.size > 0 || isPaused) {
      dryRunWsProbePools = [];
    }

    // Ensure any newly opened positions (or DRY_RUN probe pool) are subscribed on WS
    await syncWsSubscriptions();
    await writeLiveStatus();

    const elapsedMs = nowFn() - cycleStartMs;
    if (elapsedMs > heartbeatHighLatencyMs) {
      safeLog('WARN', `Heartbeat #${cycleCount} high latency: ${elapsedMs}ms (mode=${getMode()}, positions=${[...activePositionsByPool.values()].reduce((s, l) => s + l.length, 0)})`);
    }

    return {
      cycle: cycleCount,
      ok: true,
      mode: getMode(),
      wallet: activeWallet,
      slot: snapshot.slot,
      totalNavSol: snapshot.totalNavSol,
      spendableLiquidSol: snapshot.spendableLiquidSol,
      activePositionsCount: [...activePositionsByPool.values()].reduce((s, l) => s + l.length, 0),
      drawdown: ddRes,
      wsSync,
      emptyShellActions,
      residualActions,
      emptyAtaResult,
      wsolUnwrapResult,
      positionActions,
      openActions,
      candidateFunnel: lastCandidateFunnel,
      rpcQuota: quotaTracker.getSnapshot(),
      elapsedMs,
      riskStatus: guard.getStatus()
    };
  }

  function buildDryRunHealth() {
    const nowMs = nowFn();
    const curMode = getMode();
    const activeTimer = curMode !== 'STANDBY_UNCONFIGURED' && curMode !== 'PAUSED';
    const continuousUptimeMs = activeTimer ? Math.max(0, nowMs - dryRunHealthState.startedAtMs) : 0;
    const wsConnected = !wsInstance
      ? false
      : (typeof wsInstance.isConnected === 'function' ? Boolean(wsInstance.isConnected()) : true);
    const wsRequired = Boolean(activeWsUrl || activeRpcUrl);
    const wsVerified = !wsRequired || Boolean(
      wsConnected && dryRunHealthState.wsVerifiedAtMs !== null
    );
    const qualifiedForLiveArm = Boolean(
      activeTimer &&
      activeWallet &&
      activeKeypair &&
      activeRpcUrl &&
      !guard.isKillSwitchActive() &&
      dryRunHealthState.simTxFailCount === 0 &&
      wsVerified &&
      continuousUptimeMs >= 2 * 3600 * 1000
    );
    return {
      startedAtMs: dryRunHealthState.startedAtMs,
      continuousUptimeMs,
      simTxPassCount: dryRunHealthState.simTxPassCount,
      simTxFailCount: dryRunHealthState.simTxFailCount,
      wsReconnects: dryRunHealthState.wsReconnects,
      wsVerified,
      wsVerifiedAtMs: dryRunHealthState.wsVerifiedAtMs,
      wsMessageCount: dryRunHealthState.wsMessageCount,
      qualifiedForLiveArm
    };
  }

  function buildLiveStatusSnapshot() {
    const nowMs = nowFn();
    const activePosFlat = [...activePositionsByPool.values()].flat().map(p => {
      const meta = entryMetaByPosition.get(p.address);
      const symbolX = meta?.symbolX || p.symbolX || (p.mintX ? p.mintX.slice(0, 4).toUpperCase() : 'TOKEN');
      const pair = meta?.pair || p.pair || `${symbolX}/SOL`;
      return {
        address: p.address,
        positionPubkey: p.address,
        pool: p.pool,
        mintX: p.mintX,
        symbolX,
        pair,
        lowerBinId: p.lowerBinId,
        upperBinId: p.upperBinId,
        activeId: p.activeId,
        binStep: p.binStep,
        amountX: Number(p.amountX || 0),
        amountY: Number(p.amountY || 0),
        feeX: Number(p.feeX || 0),
        feeY: Number(p.feeY || 0),
        principalValueSol: Number(p.principalValueSol || 0),
        unclaimedFeeValueSol: Number(p.unclaimedFeeValueSol || 0),
        rentSol: Number(p.rentSol || 0),
        allocatedSol: Number(meta?.allocatedSol ?? p.allocatedSol ?? p.principalValueSol ?? 0),
        modelExpectedDailyEvPct: meta?.modelExpectedDailyEvPct ?? p.modelExpectedDailyEvPct ?? null,
        inRange: Boolean(p.inRange),
        belowRange: Boolean(p.belowRange),
        aboveRange: Boolean(p.aboveRange),
        touchedRange: Boolean(p.touchedRange || meta?.touchedRange)
      };
    });

    const positionsPrincipalSol = activePosFlat.reduce((s, p) => s + p.principalValueSol, 0);
    const positionsUnclaimedFeeSol = activePosFlat.reduce((s, p) => s + p.unclaimedFeeValueSol, 0);
    const positionsRentSol = activePosFlat.reduce((s, p) => s + p.rentSol, 0);
    const residualTokensSol = (lastSnapshot?.residualTokens ?? []).reduce((s, t) => s + Number(t.valueSol || 0), 0);

    const effectiveCfg = {
      ...(activeRuntimeConfig || {}),
      rpcUrl: activeRpcUrl,
      wsUrl: activeWsUrl || '',
      walletPubkey: activeWallet || '',
      keypairPath: activeRuntimeConfig?.keypairPath || (activeKeypair ? join(resolvedDataDir, 'wallet-keypair.json') : ''),
      jupiterApiBase: activeJupiterApiBase,
      jupiterApiKey: activeJupiterApiKey || '',
      telegramBotToken: activeTelegramBotToken || '',
      telegramChatId: activeTelegramChatId || '',
      dryRun: effectiveDryRun,
      liveTradingArmed: effectiveArmed,
      paused: isPaused,
      riskCaps: {
        maxTotalDeploySol: guard.config.maxTotalDeploySol,
        maxSolPerPosition: guard.config.maxSolPerPosition,
        maxConcurrentPositions: guard.config.maxConcurrentPositions,
        maxDailyDrawdownPct: guard.config.maxDailyDrawdownPct
      },
      zanMonthlyCreditLimit: quotaTracker.getSnapshot(nowMs).monthlyCreditLimit,
      zanDailyCreditBudget: quotaTracker.getSnapshot(nowMs).dailyCreditBudget,
      pauseShadowArenaWhenLiveRunning: activePauseShadowArena,
      maxCandidatesWhenIdle: activeMaxCandidatesWhenIdle,
      updatedAt: activeRuntimeConfig?.updatedAt ?? null
    };

    const wsConnected = !wsInstance
      ? false
      : (typeof wsInstance.isConnected === 'function' ? Boolean(wsInstance.isConnected()) : true);
    const wsConnecting = !wsInstance
      ? false
      : (typeof wsInstance.isConnecting === 'function' ? Boolean(wsInstance.isConnecting()) : false);
    const effWsUrl = activeWsUrl || (activeRpcUrl ? (() => { try { return deriveWsUrlFromRpc(activeRpcUrl); } catch { return ''; } })() : '');

    const activePoolCooldowns = [];
    for (const [pool, st] of poolStopLossState.entries()) {
      if (st?.cooldownUntil > nowMs) {
        activePoolCooldowns.push({
          pool,
          consecutiveLosses: st.consecutiveLosses,
          cooldownUntilMs: st.cooldownUntil,
          remainingMin: Math.ceil((st.cooldownUntil - nowMs) / 60000)
        });
      }
    }
    let recentActiveBreakdowns = 0;
    for (const ts of recentBreakdownByPool.values()) {
      if (nowMs - ts <= globalBreakdownWindowMs) recentActiveBreakdowns++;
    }

    return {
      schemaVersion: 1,
      mode: getMode(),
      daemonPid: process.pid,
      updatedAtMs: nowMs,
      cycleCount,
      slot: lastSnapshot?.slot ?? 0,
      navBreakdown: {
        totalNavSol: lastSnapshot?.totalNavSol ?? null,
        nativeSol: lastSnapshot?.nativeSol ?? null,
        wsolSol: lastSnapshot?.wsolSol ?? null,
        spendableLiquidSol: lastSnapshot?.spendableLiquidSol ?? null,
        positionsPrincipalSol: Number(positionsPrincipalSol.toFixed(8)),
        positionsUnclaimedFeeSol: Number(positionsUnclaimedFeeSol.toFixed(8)),
        positionsRentSol: Number(positionsRentSol.toFixed(8)),
        residualTokensSol: Number(residualTokensSol.toFixed(8))
      },
      activePositions: activePosFlat,
      candidateFunnel: {
        updatedAtMs: lastCandidateFunnel.updatedAtMs,
        stages: lastCandidateFunnel.stages,
        topCandidates: lastCandidateFunnel.topCandidates
      },
      riskStatus: guard.getStatus(),
      cooldownStatus: {
        globalPauseActive: globalBreakdownPauseUntil > nowMs,
        globalPauseUntilMs: globalBreakdownPauseUntil > nowMs ? globalBreakdownPauseUntil : null,
        globalPauseRemainingMin: globalBreakdownPauseUntil > nowMs ? Math.ceil((globalBreakdownPauseUntil - nowMs) / 60000) : 0,
        recentBreakdownCount: recentActiveBreakdowns,
        poolCooldowns: activePoolCooldowns
      },
      dryRunHealth: buildDryRunHealth(),
      rpcQuota: quotaTracker.getSnapshot(nowMs),
      wsStatus: {
        connected: wsConnected,
        connecting: wsConnecting,
        subscribedPools: [...wsSubscriptions.keys()],
        wsUrlMasked: maskRpcUrlForDisplay(effWsUrl)
      },
      walletPubkey: activeWallet || '',
      ownerPhantomPubkey: cachedWithdrawLock?.ownerPhantomPubkey || null,
      withdrawAddressLocked: Boolean(cachedWithdrawLock?.locked && cachedWithdrawLock?.ownerPhantomPubkey),
      configSummary: maskRuntimeConfig(effectiveCfg, {withdrawLock: cachedWithdrawLock}),
      lastError: lastCycleError
    };
  }

  async function writeLiveStatus() {
    try {
      const snap = buildLiveStatusSnapshot();
      await writeFileAtomic0600(resolvedStatusPath, JSON.stringify(snap, null, 2) + '\n');
      const nowMs = nowFn();
      if (
        navHistoryIntervalMs > 0 &&
        snap.navBreakdown?.totalNavSol != null &&
        (lastNavHistoryWriteMs === 0 || (nowMs - lastNavHistoryWriteMs) >= navHistoryIntervalMs)
      ) {
        lastNavHistoryWriteMs = nowMs;
        await appendRealizedLedgerRecord(resolvedNavHistoryPath, {
          mode: snap.mode,
          slot: snap.slot,
          totalNavSol: snap.navBreakdown.totalNavSol,
          spendableLiquidSol: snap.navBreakdown.spendableLiquidSol,
          positionsPrincipalSol: snap.navBreakdown.positionsPrincipalSol,
          positionsUnclaimedFeeSol: snap.navBreakdown.positionsUnclaimedFeeSol,
          activePositions: snap.activePositions.length,
          globalPauseActive: Boolean(snap.cooldownStatus?.globalPauseActive)
        }).catch(() => {});
      }
      return snap;
    } catch (err) {
      safeLog('WARN', `Failed to write live-status.json: ${err?.message || err}`);
      return null;
    }
  }

  async function drainInFlightCycle() {
    if (cycleInFlight) {
      await cycleInFlight.catch(() => {});
    }
    if (inFlightTasks.size > 0) {
      await Promise.allSettled([...inFlightTasks]);
    }
  }

  async function rebuildLiveClients({recreateWs = false} = {}) {
    extraSecrets = collectExtraSecrets();
    if (!telegram) {
      tg = createTelegramNotifier({
        botToken: activeTelegramBotToken,
        chatId: activeTelegramChatId,
        fetcher,
        extraSecrets
      });
    }
    if (!reconciler) {
      chainReconciler = buildChainReconciler();
    }
    if (!txExecutor) {
      executor = buildExecutor();
    }
    if (!liquidator) {
      jupLiquidator = buildLiquidator(executor);
    }
    if (!reconciler && !txExecutor && !rpcCall && activeRpcUrl) {
      txDeltaRpcCall = createJsonRpcCaller({rpcUrl: activeRpcUrl, fetcher, onRpcCall: onRpcCallMetric});
    }
    if (!marketFetcher) {
      directMarketFetcher = null;
    }
    if (recreateWs && !wsSubscriber && wsInstance) {
      try { await wsInstance.close(); } catch {}
      wsInstance = null;
      wsSubscriptions.clear();
      dryRunHealthState.wsVerifiedAtMs = null;
      if (activeRpcUrl && (activePositionsByPool.size > 0 || (effectiveDryRun && dryRunWsProbePools.length > 0))) {
        await syncWsSubscriptions().catch(() => {});
      }
    } else if (recreateWs) {
      dryRunHealthState.wsVerifiedAtMs = null;
    }
  }

  let controlMutationChain = Promise.resolve();
  let controlMutationActive = false;
  const MAX_CONTROL_LINE_BYTES = 256 * 1024;

  function enqueueControlMutation(fn) {
    const run = controlMutationChain.then(async () => {
      controlMutationActive = true;
      try {
        return await fn();
      } finally {
        controlMutationActive = false;
      }
    }, async () => {
      controlMutationActive = true;
      try {
        return await fn();
      } finally {
        controlMutationActive = false;
      }
    });
    controlMutationChain = run.catch(() => {});
    return run;
  }

  async function handleControlCommand(req) {
    const cmd = String(req?.cmd || '').trim().toUpperCase();
    if (cmd === 'PING' || cmd === 'GET_STATUS') {
      return executeControlCommand(req);
    }
    return enqueueControlMutation(async () => {
      lastReconcileAtMs = 0;
      return executeControlCommand(req);
    });
  }

  async function executeControlCommand(req) {
    const id = req?.id ?? null;
    const cmd = String(req?.cmd || '').trim().toUpperCase();
    const payload = req?.payload && typeof req.payload === 'object' ? req.payload : {};

    try {
      if (cmd === 'PING') {
        return {id, ok: true, cmd, pong: true, pid: process.pid, mode: getMode(), tsMs: nowFn()};
      }

      if (cmd === 'GET_STATUS') {
        try { cachedWithdrawLock = await readWithdrawLock(resolvedDataDir); } catch {}
        const status = buildLiveStatusSnapshot();
        return {id, ok: true, cmd, status};
      }

      if (cmd === 'RELOAD_CONFIG') {
        await drainInFlightCycle();
        const prevMode = getMode();
        const cfg = await loadRuntimeConfig(resolvedDataDir);
        activeRuntimeConfig = cfg;
        try { cachedWithdrawLock = await readWithdrawLock(resolvedDataDir); } catch {}

        const rpcChanged = Boolean(cfg.rpcUrl && cfg.rpcUrl !== activeRpcUrl);
        const wsChanged = Boolean(cfg.wsUrl && cfg.wsUrl !== activeWsUrl);
        if (cfg.rpcUrl) activeRpcUrl = cfg.rpcUrl;
        if (cfg.wsUrl) activeWsUrl = cfg.wsUrl;
        else if (rpcChanged && activeRpcUrl) activeWsUrl = deriveWsUrlFromRpc(activeRpcUrl);
        if (cfg.jupiterApiBase) activeJupiterApiBase = cfg.jupiterApiBase;
        if (cfg.jupiterApiKey !== undefined) activeJupiterApiKey = cfg.jupiterApiKey;
        if (cfg.telegramBotToken !== undefined) activeTelegramBotToken = cfg.telegramBotToken;
        if (cfg.telegramChatId !== undefined) activeTelegramChatId = cfg.telegramChatId;
        if (cfg.walletPubkey) activeWallet = cfg.walletPubkey;
        if (cfg.keypairPath) {
          try {
            activeKeypair = await loadWalletKeypair({keypairPath: cfg.keypairPath});
            activeWallet = activeKeypair.publicKey.toBase58();
          } catch (err) {
            safeLog('WARN', `RELOAD_CONFIG could not load keypair: ${err?.message || err}`);
          }
        }
        activeMaxCandidatesWhenIdle = cfg.maxCandidatesWhenIdle ?? activeMaxCandidatesWhenIdle;
        activePauseShadowArena = cfg.pauseShadowArenaWhenLiveRunning !== false;
        quotaTracker.updateLimits({
          monthlyCreditLimit: cfg.zanMonthlyCreditLimit,
          dailyCreditBudget: cfg.zanDailyCreditBudget
        });

        const wasArmedBeforeReload = effectiveArmed;
        if (cfg.dryRun !== false || !cfg.liveTradingArmed) {
          effectiveDryRun = true;
          effectiveArmed = false;
        }
        if (cfg.paused !== undefined) {
          isPaused = Boolean(cfg.paused);
        }
        if (wasArmedBeforeReload && !effectiveArmed) {
          await warnIfLivePositionsUnmanaged('RELOAD_CONFIG disarmed LIVE');
        }

        if (!riskGuard) {
          resolvedRiskCfg = resolveRiskConfigFromEnv(process.env, cfg.riskCaps);
          if (typeof guard.updateConfig === 'function') {
            guard.updateConfig(cfg.riskCaps);
          } else {
            guard = buildRiskGuard(cfg.riskCaps);
            await guard.init();
          }
        }
        await rebuildLiveClients({recreateWs: rpcChanged || wsChanged});
        if (prevMode === 'STANDBY_UNCONFIGURED' && getMode() !== 'STANDBY_UNCONFIGURED') {
          dryRunHealthState.startedAtMs = nowFn();
          dryRunHealthState.simTxPassCount = 0;
          dryRunHealthState.simTxFailCount = 0;
          dryRunHealthState.wsReconnects = 0;
          dryRunHealthState.wsVerifiedAtMs = null;
          dryRunHealthState.wsMessageCount = 0;
        }
        const status = await writeLiveStatus();
        return {id, ok: true, cmd, mode: getMode(), configSummary: status?.configSummary ?? null};
      }

      if (cmd === 'SET_MODE') {
        await drainInFlightCycle();
        const target = String(payload.mode || '').trim().toUpperCase();
        if (!['PAUSED', 'DRY_RUN', 'LIVE'].includes(target)) {
          return {id, ok: false, cmd, error: 'INVALID_TARGET_MODE', statusCode: 400};
        }

        if (target === 'PAUSED') {
          // P0 (mode safety): PAUSED halts NEW opens only. If we were LIVE-armed, keep the live executor so
          // stop-loss / harvest exits on real on-chain positions stay protective (never silently simulated).
          // The armed flags are persisted unchanged so a daemon restart resumes as PAUSED + protective exits.
          isPaused = true;
          dryRunWsProbePools = [];
          await rebuildLiveClients();
          await syncWsSubscriptions().catch(() => {});
          activeRuntimeConfig = await saveRuntimeConfig(resolvedDataDir, {paused: true, dryRun: effectiveDryRun, liveTradingArmed: effectiveArmed}).catch(() => activeRuntimeConfig);
          if (effectiveArmed) {
            const n = countTrackedPositions();
            safeLog('INFO', `[LIVE] PAUSED: new opens halted; protective exits remain LIVE for ${n} position(s)`);
            try { await tg.send(`[LIVE] Operator PAUSED new opens. Protective exits remain LIVE for ${n} position(s).`); } catch {}
          }
          const status = await writeLiveStatus();
          return {id, ok: true, cmd, mode: getMode(), status, exitsArmed: effectiveArmed};
        }

        if (target === 'DRY_RUN') {
          const prevMode = getMode();
          const wasArmedBeforeDryRun = effectiveArmed;
          isPaused = false;
          effectiveDryRun = true;
          effectiveArmed = false;
          if (prevMode !== 'DRY_RUN') {
            dryRunHealthState.startedAtMs = nowFn();
            dryRunHealthState.wsVerifiedAtMs = null;
            dryRunHealthState.wsMessageCount = 0;
          }
          await rebuildLiveClients();
          activeRuntimeConfig = await saveRuntimeConfig(resolvedDataDir, {paused: false, dryRun: true, liveTradingArmed: false}).catch(() => activeRuntimeConfig);
          if (wasArmedBeforeDryRun) await warnIfLivePositionsUnmanaged('SET_MODE DRY_RUN');
          const status = await writeLiveStatus();
          return {id, ok: true, cmd, mode: getMode(), status};
        }

        // target === 'LIVE': enforce all preflight gates
        if (payload.confirmPhrase !== 'ARM LIVE SOL') {
          return {id, ok: false, cmd, error: 'CONFIRM_PHRASE_REQUIRED', statusCode: 400};
        }
        if (!activeKeypair) {
          // Try loading from runtime-config keypairPath or default wallet-keypair.json
          const cfg = await loadRuntimeConfig(resolvedDataDir).catch(() => null);
          const kpPath = cfg?.keypairPath || join(resolvedDataDir, 'wallet-keypair.json');
          try {
            activeKeypair = await loadWalletKeypair({keypairPath: kpPath});
            activeWallet = activeKeypair.publicKey.toBase58();
          } catch {
            return {id, ok: false, cmd, error: 'LIVE_PREFLIGHT_KEYPAIR_MISSING', statusCode: 400};
          }
        }
        if (!activeRpcUrl && !reconciler) {
          return {id, ok: false, cmd, error: 'LIVE_PREFLIGHT_RPC_MISSING', statusCode: 400};
        }
        await guard.init();
        if (guard.isKillSwitchActive()) {
          return {id, ok: false, cmd, error: 'LIVE_PREFLIGHT_KILLSWITCH_ACTIVE', statusCode: 409};
        }
        let nativeSolCheck = Number(lastSnapshot?.nativeSol ?? 0);
        if (chainReconciler && activeWallet) {
          try {
            const freshSnap = await chainReconciler.reconcileWallet(activeWallet, {
              knownPoolByMint: buildKnownPoolByMint(),
              includeV1Positions: false,
              forceFullTokenScan: true
            });
            if (freshSnap) {
              lastSnapshot = freshSnap;
              nativeSolCheck = Number(freshSnap.nativeSol ?? 0);
            }
          } catch (err) {
            return {id, ok: false, cmd, error: `LIVE_PREFLIGHT_RPC_ERROR:${sanitize(err?.message || err)}`, statusCode: 502};
          }
        }
        if (nativeSolCheck < 0.19) {
          return {
            id,
            ok: false,
            cmd,
            error: 'LIVE_PREFLIGHT_INSUFFICIENT_NATIVE_SOL',
            nativeSol: nativeSolCheck,
            requiredNativeSol: 0.19,
            statusCode: 400
          };
        }

        isPaused = false;
        effectiveDryRun = false;
        effectiveArmed = true;
        dryRunWsProbePools = [];
        await rebuildLiveClients();
        await syncWsSubscriptions().catch(() => {});
        activeRuntimeConfig = await saveRuntimeConfig(resolvedDataDir, {paused: false, dryRun: false, liveTradingArmed: true}).catch(() => activeRuntimeConfig);
        await tg.send(`[LIVE] Operator ARMED LIVE SOL execution mode.\nWallet: ${activeWallet}\nNative SOL: ${nativeSolCheck.toFixed(4)} SOL`);
        const status = await writeLiveStatus();
        return {id, ok: true, cmd, mode: getMode(), status};
      }

      if (cmd === 'EMERGENCY_FLATTEN') {
        await drainInFlightCycle();
        const execute = Boolean(payload.execute);
        const reason = sanitize(payload.reason || (execute ? 'OPERATOR_EMERGENCY_FLATTEN' : 'OPERATOR_FLATTEN_PREVIEW'));
        const preNavSol = lastSnapshot?.totalNavSol ?? null;
        if (execute) {
          effectiveDryRun = true;
          effectiveArmed = false;
          isPaused = true;
          await rebuildLiveClients();
          activeRuntimeConfig = await saveRuntimeConfig(resolvedDataDir, {paused: true, dryRun: true, liveTradingArmed: false}).catch(() => activeRuntimeConfig);
        }
        const res = await flattenFn({
          reason,
          forceExecute: execute,
          forceDryRun: !execute,
          currentNavSol: preNavSol
        });
        if (execute) {
          // Immediately refresh live chain snapshot & activePositionsByPool after flatten
          if (chainReconciler && activeWallet) {
            try {
              const postSnap = await chainReconciler.reconcileWallet(activeWallet, {
                knownPoolByMint: buildKnownPoolByMint(),
                includeV1Positions: true,
                forceFullTokenScan: true
              });
              if (postSnap) {
                lastSnapshot = postSnap;
                const postRestored = restoreExecutorStateFromSnapshot(postSnap);
                activePositionsByPool.clear();
                for (const [pool, list] of postRestored.activePositionsByPool.entries()) {
                  activePositionsByPool.set(pool, list.filter(p => p.quoteIsSol !== false));
                }
                if (pruneStaleEntryMeta(postSnap.positions, {graceMs: 0}) > 0) {
                  await persistEntryMeta();
                }
              }
            } catch {
              // Keep existing snapshot if post-flatten reconcile fails
            }
          }
          await recordLedger({
            event: 'OPERATOR_EMERGENCY_FLATTEN',
            trigger: reason,
            pool: null,
            positionPubkey: null,
            dryRun: Boolean(res?.dryRun ?? false),
            broadcasted: Boolean(res?.broadcasted ?? true),
            navBeforeSol: preNavSol ?? res?.initialNavSol ?? null,
            navAfterSol: res?.finalNavSol ?? lastSnapshot?.totalNavSol ?? null,
            allFlattenedOk: res?.allFlattenedOk ?? null,
            status: res?.allFlattenedOk === false ? 'PARTIAL_OR_FAILED' : (res?.mode || 'EXECUTED'),
            summary: res?.summary ?? null
          });
          await tg.send(`[OPERATOR] Emergency flatten executed (${reason}). allFlattenedOk=${res?.allFlattenedOk}. Mode disarmed to PAUSED.`);
        }
        await writeLiveStatus();
        return {id, ok: true, cmd, execute, result: res};
      }

      if (cmd === 'RESET_BREAKERS') {
        await drainInFlightCycle();
        const clearKillSwitch = Boolean(payload.clearKillSwitch);
        const clearTxFailures = Boolean(payload.clearTxFailures);
        const clearRpcDisconnect = Boolean(payload.clearRpcDisconnect);
        const operatorReason = sanitize(payload.operatorReason || 'OPERATOR_RESET');
        let activeCount = [...activePositionsByPool.values()].reduce((s, l) => s + l.length, 0);
        let liveNavForReanchor = Number(lastSnapshot?.totalNavSol) > 0 ? Number(lastSnapshot.totalNavSol) : null;
        if (clearKillSwitch && chainReconciler && activeWallet) {
          try {
            const freshSnap = await chainReconciler.reconcileWallet(activeWallet, {
              knownPoolByMint: buildKnownPoolByMint(),
              includeV1Positions: true,
              forceFullTokenScan: true
            });
            if (freshSnap) {
              lastSnapshot = freshSnap;
              const liveRestored = restoreExecutorStateFromSnapshot(freshSnap);
              activePositionsByPool.clear();
              for (const [pool, list] of liveRestored.activePositionsByPool.entries()) {
                activePositionsByPool.set(pool, list.filter(p => p.quoteIsSol !== false));
              }
              activeCount = Array.isArray(freshSnap.positions) ? freshSnap.positions.length : 0;
              if (Number(freshSnap.totalNavSol) > 0) {
                liveNavForReanchor = Number(freshSnap.totalNavSol);
              }
            }
          } catch (err) {
            return {
              id,
              ok: false,
              cmd,
              error: `ONCHAIN_VERIFY_FAILED:${sanitize(err?.message || err)}`,
              statusCode: 502
            };
          }
        }
        if (clearKillSwitch && activeCount > 0) {
          return {
            id,
            ok: false,
            cmd,
            error: 'RESET_KILLSWITCH_REQUIRES_ZERO_POSITIONS',
            activePositionsCount: activeCount,
            statusCode: 409
          };
        }
        const reanchorDailyNavSol = clearKillSwitch ? liveNavForReanchor : null;
        const resetRes = await guard.resetCircuitBreakers({
          clearKillSwitch,
          reanchorDailyNavSol,
          clearTxFailures,
          clearRpcDisconnect,
          operatorReason
        });
        await recordLedger({
          event: 'CIRCUIT_BREAKERS_RESET',
          trigger: operatorReason,
          pool: null,
          positionPubkey: null,
          reanchoredDailyNavSol: resetRes.reanchoredDailyNavSol,
          clearedKillSwitch: resetRes.clearedKillSwitch,
          clearedTxFailures: resetRes.clearedTxFailures,
          clearedRpcDisconnect: resetRes.clearedRpcDisconnect,
          status: 'RESET'
        });
        await writeLiveStatus();
        return {id, ok: true, cmd, result: resetRes};
      }

      if (cmd === 'WALLET_INIT') {
        await drainInFlightCycle();
        const prevMode = getMode();
        const initRes = await initIsolatedHotWallet(resolvedDataDir);
        activeKeypair = await loadWalletKeypair({keypairPath: initRes.keypairPath});
        activeWallet = initRes.walletPubkey;
        effectiveDryRun = true;
        effectiveArmed = false;
        activeRuntimeConfig = await loadRuntimeConfig(resolvedDataDir);
        await rebuildLiveClients();
        if (prevMode === 'STANDBY_UNCONFIGURED' && getMode() !== 'STANDBY_UNCONFIGURED') {
          dryRunHealthState.startedAtMs = nowFn();
          dryRunHealthState.simTxPassCount = 0;
          dryRunHealthState.simTxFailCount = 0;
          dryRunHealthState.wsReconnects = 0;
          dryRunHealthState.wsVerifiedAtMs = null;
          dryRunHealthState.wsMessageCount = 0;
        }
        await writeLiveStatus();
        return {id, ok: true, cmd, walletPubkey: initRes.walletPubkey, keypairPath: initRes.keypairPath};
      }

      if (cmd === 'WALLET_WITHDRAW') {
        await drainInFlightCycle();
        if (getMode() === 'LIVE') {
          return {id, ok: false, cmd, error: 'WITHDRAW_FORBIDDEN_IN_LIVE_MODE', statusCode: 409};
        }
        if (chainReconciler && activeWallet) {
          try {
            const freshSnap = await chainReconciler.reconcileWallet(activeWallet, {
              knownPoolByMint: buildKnownPoolByMint(),
              includeV1Positions: true,
              forceFullTokenScan: true
            });
            if (freshSnap) {
              lastSnapshot = freshSnap;
              const liveCount = Array.isArray(freshSnap.positions) ? freshSnap.positions.length : 0;
              if (liveCount > 0) {
                return {id, ok: false, cmd, error: 'WITHDRAW_REQUIRES_ZERO_ACTIVE_POSITIONS', activePositionsCount: liveCount, statusCode: 409};
              }
            }
          } catch (err) {
            return {id, ok: false, cmd, error: `ONCHAIN_VERIFY_FAILED:${sanitize(err?.message || err)}`, statusCode: 502};
          }
        } else {
          const activeCount = [...activePositionsByPool.values()].reduce((s, l) => s + l.length, 0);
          if (activeCount > 0) {
            return {id, ok: false, cmd, error: 'WITHDRAW_REQUIRES_ZERO_ACTIVE_POSITIONS', activePositionsCount: activeCount, statusCode: 409};
          }
        }
        const execute = Boolean(payload.execute);
        const wRes = await executePureSolWithdrawal({
          rpcUrl: activeRpcUrl,
          dataDir: resolvedDataDir,
          walletKeypair: activeKeypair,
          destinationPubkey: payload.destinationPubkey,
          amountSol: payload.amountSol ?? null,
          execute,
          callRpc: rpcCall ?? txDeltaRpcCall,
          txExecutor: txExecutor ?? null,
          fetcher,
          onRpcCall: onRpcCallMetric
        });
        if (execute && wRes.ok) {
          let postNavSol = Number.isFinite(Number(wRes.postWithdrawEstimatedSol))
            ? Number(wRes.postWithdrawEstimatedSol)
            : Math.max(0, Number(lastSnapshot?.totalNavSol || 0) - Number(wRes.transferSol || 0));
          if (chainReconciler && activeWallet) {
            try {
              const postSnap = await chainReconciler.reconcileWallet(activeWallet, {
                knownPoolByMint: buildKnownPoolByMint(),
                minContextSlot: Number(wRes.slot) || 0,
                includeV1Positions: false
              });
              if (postSnap && Number.isFinite(Number(postSnap.totalNavSol))) {
                const slotFresh = Number(wRes.slot) > 0 && Number(postSnap.slot) >= Number(wRes.slot);
                const navConsistent = Number(postSnap.totalNavSol) <= postNavSol + 0.01;
                if (slotFresh || navConsistent) {
                  lastSnapshot = postSnap;
                  postNavSol = Number(postSnap.totalNavSol);
                }
              }
            } catch {
              // Fall back to estimated post-withdrawal NAV so re-anchoring still prevents false 3% kill-switch
            }
          }
          if (typeof guard.reanchorDailyNav === 'function') {
            await guard.reanchorDailyNav(postNavSol).catch(() => {});
          }
          await recordLedger({
            event: 'WALLET_WITHDRAWAL',
            source: 'OPERATOR',
            pool: null,
            positionPubkey: null,
            destinationPubkey: wRes.destinationPubkey,
            transferSol: wRes.transferSol,
            reanchoredNavSol: postNavSol,
            signature: wRes.signature ?? null,
            status: wRes.status
          });
          await tg.send(`[WITHDRAW] Sent ${wRes.transferSol.toFixed(6)} SOL to locked Phantom owner ${wRes.destinationPubkey}\nPost-NAV re-anchored: ${postNavSol.toFixed(6)} SOL\nSig: ${wRes.signature || 'N/A'}`);
          await writeLiveStatus();
        }
        if (!wRes.ok) {
          return {
            id,
            ok: false,
            cmd,
            error: wRes.error || wRes.status || 'WITHDRAW_FAILED',
            statusCode: wRes.statusCode || 422,
            result: wRes
          };
        }
        return {id, ok: true, cmd, result: wRes};
      }

      return {id, ok: false, cmd, error: `UNKNOWN_CONTROL_COMMAND:${cmd}`, statusCode: 400};
    } catch (err) {
      return {
        id,
        ok: false,
        cmd,
        error: sanitize(err?.message || String(err)),
        code: err?.code || null,
        statusCode: err?.statusCode || 500
      };
    }
  }

  async function startControlServer() {
    if (controlServer) return resolvedControlSocketPath;
    await mkdir(dirname(resolvedControlSocketPath), {recursive: true, mode: 0o700});
    if (process.platform !== 'win32') {
      await chmod(dirname(resolvedControlSocketPath), 0o700).catch(() => {});
    }
    await unlink(resolvedControlSocketPath).catch(() => {});

    controlServer = createServer(socket => {
      let buf = '';
      socket.on('data', chunk => {
        buf += chunk.toString('utf8');
        if (Buffer.byteLength(buf, 'utf8') > MAX_CONTROL_LINE_BYTES) {
          if (!socket.destroyed) {
            socket.write(JSON.stringify({id: null, ok: false, error: 'CONTROL_PAYLOAD_TOO_LARGE', statusCode: 413}) + '\n');
          }
          buf = '';
          socket.destroy();
          return;
        }
        let nl = buf.indexOf('\n');
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            Promise.resolve()
              .then(() => JSON.parse(line))
              .then(req => handleControlCommand(req))
              .catch(err => ({id: null, ok: false, error: `BAD_CONTROL_REQUEST:${sanitize(err?.message || err)}`, statusCode: 400}))
              .then(resp => {
                if (!socket.destroyed) {
                  socket.write(JSON.stringify(resp) + '\n');
                }
              });
          }
          nl = buf.indexOf('\n');
        }
      });
      socket.on('error', () => {});
    });

    await new Promise((resolvePromise, rejectPromise) => {
      controlServer.once('error', rejectPromise);
      controlServer.listen(resolvedControlSocketPath, () => {
        controlServer.off('error', rejectPromise);
        resolvePromise();
      });
    });
    if (process.platform !== 'win32') {
      await chmod(resolvedControlSocketPath, 0o600).catch(() => {});
    }
    return resolvedControlSocketPath;
  }

  async function stopControlServer() {
    if (!controlServer) return;
    const srv = controlServer;
    controlServer = null;
    await new Promise(resolvePromise => {
      try {
        srv.close(() => resolvePromise());
      } catch {
        resolvePromise();
      }
    });
    await unlink(resolvedControlSocketPath).catch(() => {});
  }

  async function start() {
    if (running) return;
    running = true;
    stopping = false;
    await initEntryMeta();
    await guard.init();
    if (!quotaLoaded) {
      quotaLoaded = true;
      await quotaTracker.load();
    }
    try { cachedWithdrawLock = await readWithdrawLock(resolvedDataDir); } catch {}
    if (enableControlSocket !== false) {
      try {
        await startControlServer();
      } catch (err) {
        safeLog('WARN', `Control socket failed to start: ${err?.message || err}`);
      }
    }
    const modeTag = `[${getMode()}]`;
    await tg.send(
      `${modeTag} Live Pure-SOL Positive-EV Daemon STARTED\nWallet: ${activeWallet || 'UNCONFIGURED'}\nHeartbeat: ${heartbeatMs}ms | Caps: ${guard.config.maxSolPerPosition} SOL/pos, ${guard.config.maxTotalDeploySol} SOL total, ${guard.config.maxConcurrentPositions} pos, ${guard.config.maxDailyDrawdownPct}% max DD`
    );

    await runHeartbeatCycle();
    if (!running) return;

    heartbeatTimer = setInterval(() => {
      if (!running) return;
      runHeartbeatCycle().catch(err => {
        safeLog('ERROR', `Heartbeat cycle failed: ${err?.message || err}`);
      });
    }, Math.max(1000, Number(heartbeatMs) || DEFAULT_HEARTBEAT_MS));
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }
  }

  async function stop({timeoutMs = drainTimeoutMs} = {}) {
    running = false;
    stopping = true;
    pendingWsUpdates.clear();
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    // P0-4: Gracefully drain all in-flight WS exits, liquidations, and heartbeat cycles
    if (inFlightTasks.size > 0) {
      let timer = null;
      await Promise.race([
        Promise.allSettled([...inFlightTasks]),
        new Promise(r => {
          timer = setTimeout(r, Math.max(50, Number(timeoutMs) || 20_000));
          if (typeof timer.unref === 'function') timer.unref();
        })
      ]);
      if (timer) clearTimeout(timer);
    }
    await stopControlServer();
    if (wsInstance && typeof wsInstance.close === 'function') {
      await wsInstance.close();
    }
    wsSubscriptions.clear();
    await quotaTracker.flush().catch(() => {});
  }

  return {
    get wallet() { return activeWallet; },
    get dryRun() { return effectiveDryRun; },
    get liveTradingArmed() { return effectiveArmed; },
    get mode() { return getMode(); },
    ledgerPath: resolvedLedgerPath,
    entryMetaPath: resolvedEntryMetaPath,
    statusPath: resolvedStatusPath,
    controlSocketPath: resolvedControlSocketPath,
    get riskGuard() { return guard; },
    policyEngine: policy,
    get telegram() { return tg; },
    rpcQuotaTracker: quotaTracker,
    inFlightPools,
    inFlightMints,
    quarantinedResidualMints,
    safetyRejectedPools,
    safetyRejectedMints,
    activePositionsByPool,
    entryMetaByPosition,
    wsSubscriptions,
    persistEntryMeta,
    runHeartbeatCycle,
    handleWsLbPairUpdate,
    syncWsSubscriptions,
    handleControlCommand,
    startControlServer,
    stopControlServer,
    buildLiveStatusSnapshot,
    writeLiveStatus,
    start,
    stop,
    getState: () => ({
      running,
      mode: getMode(),
      cycleCount,
      wallet: activeWallet,
      dryRun: effectiveDryRun,
      liveTradingArmed: effectiveArmed,
      lastSlot: lastSnapshot?.slot ?? 0,
      lastTotalNavSol: lastSnapshot?.totalNavSol ?? null,
      activePools: [...activePositionsByPool.keys()],
      wsSubscribedPools: [...wsSubscriptions.keys()],
      inFlightPools: [...inFlightPools],
      inFlightMints: [...inFlightMints],
      riskStatus: guard.getStatus(),
      rpcQuota: quotaTracker.getSnapshot(),
      dryRunHealth: buildDryRunHealth(),
      candidateFunnel: lastCandidateFunnel,
      telegramStats: tg.getStats()
    })
  };
}

async function main() {
  await loadDotEnvNonOverwriting(join(REPO_ROOT, '.env'));

  const {values} = parseArgs({
    options: {
      'dry-run': {type: 'boolean', default: false},
      live: {type: 'boolean', default: false},
      once: {type: 'boolean', default: false},
      scan: {type: 'boolean', default: false},
      wallet: {type: 'string'},
      keypair: {type: 'string'},
      rpc: {type: 'string'},
      ws: {type: 'string'},
      'heartbeat-ms': {type: 'string', default: String(DEFAULT_HEARTBEAT_MS)},
      'data-dir': {type: 'string'},
      json: {type: 'boolean', default: false},
      help: {type: 'boolean', default: false}
    }
  });

  if (values.help) {
    console.log(
      'Usage: node research/live/executor/live-daemon.mjs [--dry-run | --live] [--once] [--scan] [--wallet PUBKEY] [--keypair PATH] [--rpc URL] [--ws URL] [--heartbeat-ms 10000] [--data-dir PATH] [--json]\n' +
      'Safety: Defaults strictly to --dry-run (DRY_RUN=true, simulateTransaction only). --live requires LIVE_TRADING_ARMED=true and a 0600 keypair.'
    );
    return;
  }

  if (values['dry-run'] && values.live) {
    throw new Error('CANNOT_SPECIFY_BOTH_DRY_RUN_AND_LIVE');
  }

  const dataDir = values['data-dir'] || process.env.EXECUTOR_DATA_DIR || DEFAULT_RISK_DATA_DIR;
  const runtimeCfg = await loadRuntimeConfig(dataDir).catch(() => null);

  const liveMode = Boolean(values.live);
  const dryRun = liveMode
    ? false
    : (values['dry-run']
      ? true
      : (runtimeCfg?.updatedAt ? runtimeCfg.dryRun !== false : process.env.DRY_RUN !== 'false'));
  const liveTradingArmed = !dryRun && (
    liveMode
      ? process.env.LIVE_TRADING_ARMED === 'true'
      : Boolean(runtimeCfg?.liveTradingArmed || process.env.LIVE_TRADING_ARMED === 'true')
  );

  if (!dryRun && !liveTradingArmed) {
    throw new Error('LIVE_MODE_BLOCKED: set LIVE_TRADING_ARMED=true to allow --live');
  }

  let walletKeypair = null;
  let walletPubkey = values.wallet || runtimeCfg?.walletPubkey || process.env.EXECUTOR_WALLET_PUBKEY || null;
  const keypairPath = values.keypair || runtimeCfg?.keypairPath || process.env.EXECUTOR_KEYPAIR_PATH || null;

  if (!dryRun || keypairPath || process.env.EXECUTOR_KEYPAIR_JSON) {
    try {
      walletKeypair = await loadWalletKeypair({keypairPath});
      walletPubkey = walletKeypair.publicKey.toBase58();
    } catch (err) {
      if (!dryRun || values.keypair) throw err;
    }
  }
  if (!walletPubkey && dryRun && values.once) {
    walletPubkey = SIM_WALLET_PUBKEY;
  }

  const rpcUrl = values.rpc || runtimeCfg?.rpcUrl || process.env.SOLANA_RPC_URL || (values.once ? 'https://api.mainnet-beta.solana.com' : '');
  const wsUrl = values.ws || runtimeCfg?.wsUrl || process.env.SOLANA_WS_URL || null;

  const daemon = createLiveDaemon({
    walletPubkey,
    walletKeypair,
    rpcUrl,
    wsUrl,
    jupiterApiBase: runtimeCfg?.jupiterApiBase || process.env.JUPITER_API_BASE || undefined,
    jupiterApiKey: runtimeCfg?.jupiterApiKey || process.env.JUPITER_API_KEY || undefined,
    telegramBotToken: runtimeCfg?.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN || '',
    telegramChatId: runtimeCfg?.telegramChatId || process.env.TELEGRAM_CHAT_ID || '',
    dataDir,
    dryRun,
    liveTradingArmed,
    paused: Boolean(runtimeCfg?.paused),
    riskConfig: runtimeCfg?.updatedAt ? runtimeCfg.riskCaps : {},
    initialRuntimeConfig: runtimeCfg,
    zanMonthlyCreditLimit: runtimeCfg?.zanMonthlyCreditLimit ?? 50_000_000,
    zanDailyCreditBudget: runtimeCfg?.zanDailyCreditBudget ?? null,
    pauseShadowArenaWhenLiveRunning: runtimeCfg?.pauseShadowArenaWhenLiveRunning !== false,
    maxCandidatesWhenIdle: runtimeCfg?.maxCandidatesWhenIdle ?? 6,
    enableControlSocket: !values.once,
    enableDefaultCandidateScanner: !values.once || Boolean(values.scan),
    heartbeatMs: Number(values['heartbeat-ms']) || DEFAULT_HEARTBEAT_MS,
    onLog: (level, msg) => console.error(`[live-daemon][${level}] ${msg}`)
  });

  if (values.once) {
    const res = await daemon.runHeartbeatCycle();
    await daemon.stop();
    if (values.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `[live-daemon] mode=${daemon.mode} wallet=${daemon.wallet || 'UNCONFIGURED'} ok=${res.ok} slot=${res.slot ?? 0} nav=${res.totalNavSol != null ? res.totalNavSol.toFixed(6) : 'N/A'} SOL activePositions=${res.activePositionsCount ?? 0}`
      );
      if (res.error) console.error(`[live-daemon] cycle note: ${res.error}`);
    }
    return;
  }

  const shutdown = async sig => {
    console.error(`[live-daemon] received ${sig}, draining in-flight tasks & shutting down...`);
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await daemon.start();
  console.log(`[live-daemon] running mode=${daemon.mode} wallet=${daemon.wallet || 'UNCONFIGURED'}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(`[live-daemon] FAILED: ${redactSecrets(err?.message || err)}`);
    process.exitCode = 1;
  });
}
