import {createHash, createPublicKey, randomBytes, verify as cryptoVerify} from 'node:crypto';
import {chmod, mkdir, open, readFile, unlink} from 'node:fs/promises';
import {createConnection} from 'node:net';
import {dirname, join, resolve} from 'node:path';
import bs58 from 'bs58';
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  createCloseAccountInstruction,
  getAssociatedTokenAddressSync
} from '@solana/spl-token';
import {WSOL_MINT} from './positive-ev-policy.mjs';
import {PROGRAM} from '../inspect-pool.mjs';
import {
  isZanRpcUrl,
  loadTrackedPositionPubkeys,
  positionOwnerFilter,
  positionV1Filter,
  positionV2Filter
} from './chain-reconciler.mjs';
import {
  DEFAULT_RISK_DATA_DIR,
  extractUrlPathSecrets,
  getUtcDayKey,
  maskRpcUrlForDisplay,
  redactSecrets,
  writeFileAtomic0600
} from './risk-guard.mjs';
import {
  SOLANA_PACKET_LIMIT_BYTES,
  createJsonRpcCaller,
  createTxExecutor,
  loadWalletKeypair
} from './tx-executor.mjs';

export const RUNTIME_CONFIG_FILENAME = 'runtime-config.json';
export const WALLET_KEYPAIR_FILENAME = 'wallet-keypair.json';
export const WITHDRAW_LOCK_FILENAME = 'withdraw-lock.json';
export const RPC_QUOTA_FILENAME = 'rpc-quota.json';
export const COCKPIT_AUTH_FILENAME = 'cockpit-auth.json';
export const TRUSTED_IPS_FILENAME = 'trusted-ips.json';
export const CONTROL_SOCKET_FILENAME = 'control.sock';
export const LIVE_STATUS_FILENAME = 'live-status.json';

export const DEFAULT_TRUSTED_IP_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export const DEFAULT_ZAN_MONTHLY_CREDIT_LIMIT = 50_000_000;
export const DEFAULT_ZAN_DAILY_CREDIT_BUDGET = Math.floor(DEFAULT_ZAN_MONTHLY_CREDIT_LIMIT / 30);
export const WITHDRAW_FEE_BUFFER_LAMPORTS = 1_500_000n; // 0.0015 SOL (0-byte rent-exemption 890,880 + max priority & WSOL unwrap fees)

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export const DEFAULT_RUNTIME_CONFIG = Object.freeze({
  schemaVersion: 1,
  rpcUrl: '',
  wsUrl: '',
  walletPubkey: '',
  keypairPath: '',
  jupiterApiBase: 'https://lite-api.jup.ag/swap/v1',
  jupiterApiKey: '',
  telegramBotToken: '',
  telegramChatId: '',
  dryRun: true,
  liveTradingArmed: false,
  paused: false,
  riskCaps: Object.freeze({
    maxTotalDeploySol: 3.0,
    maxSolPerPosition: 1.0,
    maxConcurrentPositions: 2,
    maxDailyDrawdownPct: 3.0
  }),
  zanMonthlyCreditLimit: DEFAULT_ZAN_MONTHLY_CREDIT_LIMIT,
  zanDailyCreditBudget: DEFAULT_ZAN_DAILY_CREDIT_BUDGET,
  pauseShadowArenaWhenLiveRunning: true,
  maxCandidatesWhenIdle: 6,
  updatedAt: null
});

export const ZAN_RPC_CREDIT_WEIGHTS = Object.freeze({
  getProgramAccounts: 50,
  getTokenAccountsByOwner: 20,
  getMultipleAccounts: 10,
  simulateTransaction: 20,
  sendTransaction: 10,
  getTransaction: 15,
  getAccountInfo: 5,
  getSlot: 5,
  getBlockHeight: 5,
  getLatestBlockhash: 5,
  getSignatureStatuses: 5,
  getRecentPrioritizationFees: 5,
  getMinimumBalanceForRentExemption: 5
});

const TRACKED_RPC_METHOD_BUCKETS = new Set([
  'getProgramAccounts',
  'getMultipleAccounts',
  'getTokenAccountsByOwner',
  'simulateTransaction',
  'sendTransaction',
  'getAccountInfo'
]);

function isLocalHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
}

function validateHttpUrl(raw, codePrefix) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`${codePrefix}:MALFORMED_URL`);
  }
  const ok = u.protocol === 'https:' || (u.protocol === 'http:' && isLocalHostname(u.hostname));
  if (!ok) {
    throw new Error(`${codePrefix}:SCHEME_MUST_BE_HTTPS_OR_LOCALHOST`);
  }
  return u.toString();
}

function validateWsUrl(raw, codePrefix) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`${codePrefix}:MALFORMED_URL`);
  }
  const ok = u.protocol === 'wss:' || (u.protocol === 'ws:' && isLocalHostname(u.hostname));
  if (!ok) {
    throw new Error(`${codePrefix}:SCHEME_MUST_BE_WSS_OR_LOCALHOST`);
  }
  return u.toString();
}

function isMaskedPlaceholder(val) {
  const s = String(val || '');
  return s.includes('••••') || s.includes('[REDACTED]');
}

/**
 * Derive a WebSocket URL from an HTTP(S) Solana RPC URL.
 * Cleanly rewrites ZAN `api.zan.top/node/v1/...` -> `api.zan.top/node/ws/v1/...`
 * while keeping already-`/node/ws/v1/...` paths intact.
 */
export function deriveWsUrlFromRpc(rpcUrl) {
  const u = new URL(String(rpcUrl || '').trim());
  if (u.protocol === 'https:') u.protocol = 'wss:';
  else if (u.protocol === 'http:') u.protocol = 'ws:';
  else if (u.protocol !== 'wss:' && u.protocol !== 'ws:') {
    throw new Error('RPC_SCHEME_INVALID');
  }
  const host = u.hostname.toLowerCase();
  if ((host === 'api.zan.top' || host.endsWith('.zan.top')) &&
      /^\/node\/v\d+\//i.test(u.pathname) &&
      !/^\/node\/ws\/v\d+\//i.test(u.pathname)) {
    u.pathname = u.pathname.replace(/^\/node\/(v\d+\/)/i, '/node/ws/$1');
  }
  return u.toString();
}

function normalizeRuntimeConfigShape(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rc = src.riskCaps && typeof src.riskCaps === 'object' ? src.riskCaps : {};
  const monthly = Number.isFinite(Number(src.zanMonthlyCreditLimit)) && Number(src.zanMonthlyCreditLimit) >= 100_000
    ? Math.trunc(Number(src.zanMonthlyCreditLimit))
    : DEFAULT_ZAN_MONTHLY_CREDIT_LIMIT;
  const daily = Number.isFinite(Number(src.zanDailyCreditBudget)) && Number(src.zanDailyCreditBudget) >= 10_000
    ? Math.trunc(Number(src.zanDailyCreditBudget))
    : Math.floor(monthly / 30);

  return {
    schemaVersion: 1,
    rpcUrl: typeof src.rpcUrl === 'string' ? src.rpcUrl.trim() : '',
    wsUrl: typeof src.wsUrl === 'string' ? src.wsUrl.trim() : '',
    walletPubkey: typeof src.walletPubkey === 'string' ? src.walletPubkey.trim() : '',
    keypairPath: typeof src.keypairPath === 'string' ? src.keypairPath.trim() : '',
    jupiterApiBase: typeof src.jupiterApiBase === 'string' && src.jupiterApiBase.trim()
      ? src.jupiterApiBase.trim()
      : DEFAULT_RUNTIME_CONFIG.jupiterApiBase,
    jupiterApiKey: typeof src.jupiterApiKey === 'string' ? src.jupiterApiKey.trim() : '',
    telegramBotToken: typeof src.telegramBotToken === 'string' ? src.telegramBotToken.trim() : '',
    telegramChatId: typeof src.telegramChatId === 'string' ? src.telegramChatId.trim() : '',
    dryRun: src.dryRun !== false,
    liveTradingArmed: Boolean(src.liveTradingArmed && src.dryRun === false),
    paused: Boolean(src.paused),
    riskCaps: {
      maxTotalDeploySol: Number.isFinite(Number(rc.maxTotalDeploySol))
        ? Number(rc.maxTotalDeploySol)
        : DEFAULT_RUNTIME_CONFIG.riskCaps.maxTotalDeploySol,
      maxSolPerPosition: Number.isFinite(Number(rc.maxSolPerPosition))
        ? Number(rc.maxSolPerPosition)
        : DEFAULT_RUNTIME_CONFIG.riskCaps.maxSolPerPosition,
      maxConcurrentPositions: Number.isInteger(Number(rc.maxConcurrentPositions))
        ? Number(rc.maxConcurrentPositions)
        : DEFAULT_RUNTIME_CONFIG.riskCaps.maxConcurrentPositions,
      maxDailyDrawdownPct: Number.isFinite(Number(rc.maxDailyDrawdownPct))
        ? Number(rc.maxDailyDrawdownPct)
        : DEFAULT_RUNTIME_CONFIG.riskCaps.maxDailyDrawdownPct
    },
    zanMonthlyCreditLimit: monthly,
    zanDailyCreditBudget: daily,
    pauseShadowArenaWhenLiveRunning: src.pauseShadowArenaWhenLiveRunning !== false,
    maxCandidatesWhenIdle: Number.isInteger(Number(src.maxCandidatesWhenIdle))
      ? Math.max(1, Math.min(12, Number(src.maxCandidatesWhenIdle)))
      : DEFAULT_RUNTIME_CONFIG.maxCandidatesWhenIdle,
    updatedAt: src.updatedAt || null
  };
}

export async function loadRuntimeConfig(dataDir = DEFAULT_RISK_DATA_DIR) {
  const filePath = join(resolve(dataDir), RUNTIME_CONFIG_FILENAME);
  try {
    const raw = await readFile(filePath, 'utf8');
    return normalizeRuntimeConfigShape(JSON.parse(raw));
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return normalizeRuntimeConfigShape({});
    }
    throw err;
  }
}

export async function saveRuntimeConfig(dataDir = DEFAULT_RISK_DATA_DIR, patch = {}, {existingConfig = null} = {}) {
  const base = existingConfig
    ? normalizeRuntimeConfigShape(existingConfig)
    : await loadRuntimeConfig(dataDir);
  const p = patch && typeof patch === 'object' ? patch : {};
  const next = {
    ...base,
    riskCaps: {...base.riskCaps}
  };

  // Write-only secret handling: blank/omitted/masked preserves existing secret
  const rpcPatchRaw = typeof p.rpcUrl === 'string' ? p.rpcUrl.trim() : '';
  const rpcChanged = Boolean(rpcPatchRaw && !isMaskedPlaceholder(rpcPatchRaw) && rpcPatchRaw !== base.rpcUrl);
  if (rpcPatchRaw && !isMaskedPlaceholder(rpcPatchRaw)) {
    next.rpcUrl = validateHttpUrl(rpcPatchRaw, 'INVALID_RPC_URL');
  }

  const wsPatchRaw = typeof p.wsUrl === 'string' ? p.wsUrl.trim() : '';
  if (wsPatchRaw && !isMaskedPlaceholder(wsPatchRaw)) {
    next.wsUrl = validateWsUrl(wsPatchRaw, 'INVALID_WS_URL');
  } else if (rpcChanged && next.rpcUrl) {
    next.wsUrl = deriveWsUrlFromRpc(next.rpcUrl);
  } else if (!next.wsUrl && next.rpcUrl) {
    next.wsUrl = deriveWsUrlFromRpc(next.rpcUrl);
  }

  if (typeof p.jupiterApiBase === 'string' && p.jupiterApiBase.trim()) {
    next.jupiterApiBase = validateHttpUrl(p.jupiterApiBase, 'INVALID_JUPITER_API_BASE');
  }

  if (p.clearJupiterApiKey === true) {
    next.jupiterApiKey = '';
  } else if (typeof p.jupiterApiKey === 'string' && p.jupiterApiKey.trim() && !isMaskedPlaceholder(p.jupiterApiKey)) {
    next.jupiterApiKey = p.jupiterApiKey.trim();
  }

  if (p.clearTelegramBotToken === true) {
    next.telegramBotToken = '';
  } else if (typeof p.telegramBotToken === 'string' && p.telegramBotToken.trim() && !isMaskedPlaceholder(p.telegramBotToken)) {
    next.telegramBotToken = p.telegramBotToken.trim();
  }

  if (typeof p.telegramChatId === 'string') {
    next.telegramChatId = p.telegramChatId.trim();
  }

  let walletChanged = false;
  if (typeof p.walletPubkey === 'string' && p.walletPubkey.trim()) {
    let pkStr;
    try {
      pkStr = new PublicKey(p.walletPubkey.trim()).toBase58();
    } catch {
      throw new Error('INVALID_WALLET_PUBKEY');
    }
    if (pkStr !== base.walletPubkey) walletChanged = true;
    next.walletPubkey = pkStr;
  }

  if (typeof p.keypairPath === 'string' && p.keypairPath.trim()) {
    const kpPath = resolve(p.keypairPath.trim());
    if (kpPath !== base.keypairPath) walletChanged = true;
    next.keypairPath = kpPath;
  }

  // Risk caps validation
  const rcPatch = p.riskCaps && typeof p.riskCaps === 'object' ? p.riskCaps : {};
  const candMaxTotal = rcPatch.maxTotalDeploySol ?? p.maxTotalDeploySol;
  const candMaxPerPos = rcPatch.maxSolPerPosition ?? p.maxSolPerPosition;
  const candMaxConc = rcPatch.maxConcurrentPositions ?? p.maxConcurrentPositions;
  const candMaxDd = rcPatch.maxDailyDrawdownPct ?? p.maxDailyDrawdownPct;

  if (candMaxTotal !== undefined) {
    const v = Number(candMaxTotal);
    if (!Number.isFinite(v) || v < 0.05 || v > 50) {
      throw new Error('INVALID_RISK_CAP:maxTotalDeploySol_OUT_OF_RANGE_[0.05,50]');
    }
    next.riskCaps.maxTotalDeploySol = v;
  }
  if (candMaxPerPos !== undefined) {
    const v = Number(candMaxPerPos);
    if (!Number.isFinite(v) || v < 0.05 || v > 20) {
      throw new Error('INVALID_RISK_CAP:maxSolPerPosition_OUT_OF_RANGE_[0.05,20]');
    }
    next.riskCaps.maxSolPerPosition = v;
  }
  if (next.riskCaps.maxSolPerPosition > next.riskCaps.maxTotalDeploySol + 1e-9) {
    throw new Error('INVALID_RISK_CAP:maxSolPerPosition_EXCEEDS_maxTotalDeploySol');
  }
  if (candMaxConc !== undefined) {
    const v = Number(candMaxConc);
    if (!Number.isInteger(v) || v < 1 || v > 10) {
      throw new Error('INVALID_RISK_CAP:maxConcurrentPositions_OUT_OF_RANGE_[1,10]');
    }
    next.riskCaps.maxConcurrentPositions = v;
  }
  if (candMaxDd !== undefined) {
    const v = Number(candMaxDd);
    if (!Number.isFinite(v) || v < 0.5 || v > 15) {
      throw new Error('INVALID_RISK_CAP:maxDailyDrawdownPct_OUT_OF_RANGE_[0.5,15]');
    }
    next.riskCaps.maxDailyDrawdownPct = v;
  }

  const zqPatch = p.zanQuotaConfig && typeof p.zanQuotaConfig === 'object' ? p.zanQuotaConfig : {};
  const candMonthly = p.zanMonthlyCreditLimit ?? zqPatch.monthlyCreditLimit;
  const candDaily = p.zanDailyCreditBudget ?? zqPatch.dailyCreditBudget;

  if (candMonthly !== undefined) {
    const v = Number(candMonthly);
    if (!Number.isFinite(v) || v < 100_000 || v > 10_000_000_000) {
      throw new Error('INVALID_ZAN_QUOTA:zanMonthlyCreditLimit');
    }
    next.zanMonthlyCreditLimit = Math.trunc(v);
    if (candDaily === undefined) {
      next.zanDailyCreditBudget = Math.floor(next.zanMonthlyCreditLimit / 30);
    }
  }
  if (candDaily !== undefined) {
    const v = Number(candDaily);
    if (!Number.isFinite(v) || v < 10_000 || v > next.zanMonthlyCreditLimit) {
      throw new Error('INVALID_ZAN_QUOTA:zanDailyCreditBudget');
    }
    next.zanDailyCreditBudget = Math.trunc(v);
  }

  if (p.pauseShadowArenaWhenLiveRunning !== undefined) {
    next.pauseShadowArenaWhenLiveRunning = Boolean(p.pauseShadowArenaWhenLiveRunning);
  }
  if (p.maxCandidatesWhenIdle !== undefined) {
    const v = Number(p.maxCandidatesWhenIdle);
    if (!Number.isInteger(v) || v < 1 || v > 12) {
      throw new Error('INVALID_CONFIG:maxCandidatesWhenIdle_OUT_OF_RANGE_[1,12]');
    }
    next.maxCandidatesWhenIdle = v;
  }

  if (p.dryRun !== undefined) {
    next.dryRun = Boolean(p.dryRun);
  }
  if (p.liveTradingArmed !== undefined) {
    next.liveTradingArmed = Boolean(p.liveTradingArmed) && !next.dryRun;
  }
  if (p.paused !== undefined) {
    next.paused = Boolean(p.paused);
  }

  // Changing RPC URL or wallet identity ALWAYS disarms live trading
  if (rpcChanged || walletChanged) {
    next.dryRun = true;
    next.liveTradingArmed = false;
  }

  next.updatedAt = new Date().toISOString();

  const filePath = join(resolve(dataDir), RUNTIME_CONFIG_FILENAME);
  await writeFileAtomic0600(filePath, JSON.stringify(next, null, 2) + '\n');
  return next;
}

/**
 * Produce a safe, zero-secret frontend configuration summary.
 */
export function maskRuntimeConfig(cfg, {withdrawLock = null} = {}) {
  const c = normalizeRuntimeConfigShape(cfg);
  let rpcHost = '';
  if (c.rpcUrl) {
    try {
      rpcHost = new URL(c.rpcUrl).host;
    } catch {
      rpcHost = '';
    }
  }
  const effectiveWs = c.wsUrl || (c.rpcUrl ? (() => { try { return deriveWsUrlFromRpc(c.rpcUrl); } catch { return ''; } })() : '');
  return {
    schemaVersion: c.schemaVersion,
    hasRpcUrl: Boolean(c.rpcUrl),
    rpcConfigured: Boolean(c.rpcUrl),
    wsConfigured: Boolean(effectiveWs),
    rpcUrlMasked: maskRpcUrlForDisplay(c.rpcUrl),
    wsUrlMasked: maskRpcUrlForDisplay(effectiveWs),
    rpcHost,
    walletPubkey: c.walletPubkey || '',
    hasKeypair: Boolean(c.keypairPath),
    jupiterApiBase: c.jupiterApiBase,
    hasJupiterApiKey: Boolean(c.jupiterApiKey),
    hasTelegramBotToken: Boolean(c.telegramBotToken),
    telegramChatId: c.telegramChatId || '',
    ownerPhantomPubkey: withdrawLock?.ownerPhantomPubkey || null,
    withdrawAddressLocked: Boolean(withdrawLock?.locked && withdrawLock?.ownerPhantomPubkey),
    dryRun: c.dryRun,
    liveTradingArmed: c.liveTradingArmed,
    paused: c.paused,
    riskCaps: {...c.riskCaps},
    zanQuotaConfig: {
      monthlyCreditLimit: c.zanMonthlyCreditLimit,
      dailyCreditBudget: c.zanDailyCreditBudget
    },
    pauseShadowArenaWhenLiveRunning: c.pauseShadowArenaWhenLiveRunning,
    maxCandidatesWhenIdle: c.maxCandidatesWhenIdle,
    updatedAt: c.updatedAt
  };
}

/**
 * Atomically generate an isolated server hot wallet (`data/live-executor/wallet-keypair.json`, 0600)
 * using exclusive `wx` creation. Refuses to overwrite an existing wallet (throws 409 WALLET_ALREADY_EXISTS).
 * NEVER returns secret key bytes.
 */
export async function initIsolatedHotWallet(dataDir = DEFAULT_RISK_DATA_DIR) {
  const dir = resolve(dataDir);
  await mkdir(dir, {recursive: true, mode: 0o700});
  if (process.platform !== 'win32') {
    await chmod(dir, 0o700).catch(() => {});
  }
  const keypairPath = join(dir, WALLET_KEYPAIR_FILENAME);
  const kp = Keypair.generate();
  const walletPubkey = kp.publicKey.toBase58();
  const payload = JSON.stringify(Array.from(kp.secretKey)) + '\n';

  let fh = null;
  try {
    fh = await open(keypairPath, 'wx', 0o600);
    await fh.writeFile(payload, 'utf8');
    await fh.sync();
    await fh.close();
    fh = null;
    if (process.platform !== 'win32') {
      await chmod(keypairPath, 0o600);
    }
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    if (err?.code === 'EEXIST') {
      const conflict = new Error('WALLET_ALREADY_EXISTS');
      conflict.code = 'WALLET_ALREADY_EXISTS';
      conflict.statusCode = 409;
      throw conflict;
    }
    await unlink(keypairPath).catch(() => {});
    throw err;
  }

  await saveRuntimeConfig(dir, {
    walletPubkey,
    keypairPath,
    dryRun: true,
    liveTradingArmed: false
  });

  return {walletPubkey, keypairPath};
}

/**
 * Create a deterministic human-readable Phantom wallet signMessage challenge with random nonce & 5-minute TTL.
 */
export function createPhantomBindChallenge({
  walletPubkey = '',
  ownerPhantomPubkey,
  action = 'BIND_WITHDRAW_OWNER',
  ttlMs = 5 * 60_000,
  nowMs = Date.now()
} = {}) {
  let ownerPk;
  try {
    ownerPk = new PublicKey(String(ownerPhantomPubkey || '').trim()).toBase58();
  } catch {
    throw new Error('INVALID_OWNER_PHANTOM_PUBKEY');
  }
  const nonce = randomBytes(16).toString('hex');
  const issuedAtMs = Number(nowMs) || Date.now();
  const expiresAtMs = issuedAtMs + Math.max(30_000, Number(ttlMs) || 5 * 60_000);
  const issuedIso = new Date(issuedAtMs).toISOString();
  const expiresIso = new Date(expiresAtMs).toISOString();
  const message = [
    'Dynamic-DLMMIP Hosted Executor Ownership Verification',
    `Action: ${String(action || 'BIND_WITHDRAW_OWNER')}`,
    `Owner Phantom Wallet: ${ownerPk}`,
    `Hosted Executor Wallet: ${walletPubkey || 'UNINITIALIZED'}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedIso}`,
    `Expires At: ${expiresIso}`,
    'Note: Signing this message proves ownership for SOL withdrawals only. It does NOT submit any blockchain transaction.'
  ].join('\n');

  return {
    message,
    nonce,
    action: String(action || 'BIND_WITHDRAW_OWNER'),
    ownerPhantomPubkey: ownerPk,
    walletPubkey: String(walletPubkey || ''),
    issuedAtMs,
    expiresAtMs
  };
}

export function normalizeWithdrawAmountKey(amountSol) {
  if (amountSol == null || amountSol === '' || String(amountSol).trim().toUpperCase() === 'MAX') {
    return 'MAX';
  }
  const n = Number(amountSol);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error('INVALID_WITHDRAW_AMOUNT');
  }
  return n.toFixed(6);
}

/**
 * Create a single-use human-readable Phantom signMessage challenge authorizing a specific pure-SOL withdrawal.
 */
export function createPhantomWithdrawChallenge({
  walletPubkey = '',
  ownerPhantomPubkey,
  amountSol = 'MAX',
  ttlMs = 5 * 60_000,
  nowMs = Date.now()
} = {}) {
  let ownerPk;
  try {
    ownerPk = new PublicKey(String(ownerPhantomPubkey || '').trim()).toBase58();
  } catch {
    throw new Error('INVALID_OWNER_PHANTOM_PUBKEY');
  }
  const amountKey = normalizeWithdrawAmountKey(amountSol);
  const nonce = randomBytes(16).toString('hex');
  const issuedAtMs = Number(nowMs) || Date.now();
  const expiresAtMs = issuedAtMs + Math.max(30_000, Number(ttlMs) || 5 * 60_000);
  const issuedIso = new Date(issuedAtMs).toISOString();
  const expiresIso = new Date(expiresAtMs).toISOString();
  const message = [
    'Dynamic-DLMMIP Authorize Pure-SOL Withdrawal',
    'Action: AUTHORIZE_PURE_SOL_WITHDRAWAL',
    `Owner Phantom Wallet: ${ownerPk}`,
    `Destination: ${ownerPk}`,
    `Hosted Executor Wallet: ${walletPubkey || 'UNINITIALIZED'}`,
    `Amount SOL: ${amountKey}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedIso}`,
    `Expires At: ${expiresIso}`,
    'Note: Signing authorizes one withdrawal ONLY to your locked Phantom wallet above.'
  ].join('\n');

  return {
    message,
    nonce,
    action: 'AUTHORIZE_PURE_SOL_WITHDRAWAL',
    ownerPhantomPubkey: ownerPk,
    walletPubkey: String(walletPubkey || ''),
    amountKey,
    issuedAtMs,
    expiresAtMs
  };
}

export function normalizeIpKey(rawIp) {
  let s = String(rawIp || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('::ffff:')) s = s.slice(7);
  // Strip optional brackets/port for IPv4:port or [IPv6]:port
  if (s.startsWith('[')) {
    const m = s.match(/^\[([^\]]+)\]/);
    if (m) s = m[1];
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(s)) {
    s = s.slice(0, s.lastIndexOf(':'));
  }
  if (!/^[0-9a-f:.]{3,64}$/.test(s)) return '';
  return s;
}

export async function readTrustedIps(dataDir = DEFAULT_RISK_DATA_DIR, nowMs = Date.now()) {
  const filePath = join(resolve(dataDir), TRUSTED_IPS_FILENAME);
  let parsed = null;
  try {
    parsed = JSON.parse(await readFile(filePath, 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') return {};
    return {};
  }
  const src = parsed?.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
  const active = {};
  for (const [ip, rec] of Object.entries(src)) {
    const key = normalizeIpKey(ip);
    const exp = Number(rec?.expiresAtMs || 0);
    if (key && Number.isFinite(exp) && exp > nowMs) {
      active[key] = {
        trustedAtMs: Number(rec?.trustedAtMs || nowMs),
        expiresAtMs: exp
      };
    }
  }
  return active;
}

export async function addTrustedIp(dataDir = DEFAULT_RISK_DATA_DIR, rawIp, {
  ttlMs = DEFAULT_TRUSTED_IP_TTL_MS,
  nowMs = Date.now(),
  maxEntries = 16
} = {}) {
  const ip = normalizeIpKey(rawIp);
  if (!ip) {
    const err = new Error('INVALID_CLIENT_IP');
    err.statusCode = 400;
    throw err;
  }
  const active = await readTrustedIps(dataDir, nowMs);
  const clampedTtl = Math.max(60_000, Math.min(30 * 24 * 60 * 60 * 1000, Number(ttlMs) || DEFAULT_TRUSTED_IP_TTL_MS));
  const expiresAtMs = nowMs + clampedTtl;
  active[ip] = {trustedAtMs: nowMs, expiresAtMs};

  // Bound to newest maxEntries IPs
  const sorted = Object.entries(active).sort((a, b) => (b[1].trustedAtMs || 0) - (a[1].trustedAtMs || 0));
  const bounded = Object.fromEntries(sorted.slice(0, Math.max(1, maxEntries)));
  const filePath = join(resolve(dataDir), TRUSTED_IPS_FILENAME);
  await writeFileAtomic0600(filePath, JSON.stringify({schemaVersion: 1, entries: bounded}, null, 2) + '\n');
  return {trustedIp: ip, expiresAtMs, trustedIpCount: Object.keys(bounded).length};
}

export async function isIpTrusted(dataDir = DEFAULT_RISK_DATA_DIR, rawIp, nowMs = Date.now()) {
  const ip = normalizeIpKey(rawIp);
  if (!ip) return false;
  const active = await readTrustedIps(dataDir, nowMs);
  return Boolean(active[ip] && active[ip].expiresAtMs > nowMs);
}

export async function clearTrustedIps(dataDir = DEFAULT_RISK_DATA_DIR) {
  const filePath = join(resolve(dataDir), TRUSTED_IPS_FILENAME);
  await writeFileAtomic0600(filePath, JSON.stringify({schemaVersion: 1, entries: {}}, null, 2) + '\n');
  return {cleared: true};
}

/**
 * Verify a Phantom Ed25519 signMessage signature using Node built-in crypto.verify (zero external deps).
 */
export function verifyPhantomSignature({publicKeyBase58, message, signatureBase58OrBytes}) {
  try {
    const pubBytes = new PublicKey(String(publicKeyBase58 || '').trim()).toBytes();
    if (pubBytes.length !== 32) return false;

    let sigBuf;
    if (Buffer.isBuffer(signatureBase58OrBytes)) {
      sigBuf = signatureBase58OrBytes;
    } else if (signatureBase58OrBytes instanceof Uint8Array) {
      sigBuf = Buffer.from(signatureBase58OrBytes);
    } else if (Array.isArray(signatureBase58OrBytes)) {
      sigBuf = Buffer.from(Uint8Array.from(signatureBase58OrBytes));
    } else if (typeof signatureBase58OrBytes === 'string' && signatureBase58OrBytes.trim()) {
      sigBuf = Buffer.from(bs58.decode(signatureBase58OrBytes.trim()));
    } else {
      return false;
    }
    if (sigBuf.length !== 64) return false;

    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pubBytes)]);
    const keyObj = createPublicKey({key: spkiDer, format: 'der', type: 'spki'});
    return cryptoVerify(null, Buffer.from(String(message ?? ''), 'utf8'), keyObj, sigBuf);
  } catch {
    return false;
  }
}

export async function readWithdrawLock(dataDir = DEFAULT_RISK_DATA_DIR) {
  const filePath = join(resolve(dataDir), WITHDRAW_LOCK_FILENAME);
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.ownerPhantomPubkey) return null;
    return parsed;
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Cryptographically verify Phantom signature and atomically lock `ownerPhantomPubkey`
 * in `data/live-executor/withdraw-lock.json` (0600).
 * Refuses to overwrite if already locked to a DIFFERENT pubkey (409 WITHDRAW_ADDRESS_LOCKED).
 */
export async function bindAndLockPhantomOwner(dataDir = DEFAULT_RISK_DATA_DIR, {
  ownerPhantomPubkey,
  message,
  signature,
  lock = true,
  nowMs = Date.now()
} = {}) {
  let ownerPk;
  try {
    ownerPk = new PublicKey(String(ownerPhantomPubkey || '').trim()).toBase58();
  } catch {
    const err = new Error('INVALID_OWNER_PHANTOM_PUBKEY');
    err.statusCode = 400;
    throw err;
  }

  const existing = await readWithdrawLock(dataDir);
  if (existing?.locked && existing.ownerPhantomPubkey && existing.ownerPhantomPubkey !== ownerPk) {
    const err = new Error('WITHDRAW_ADDRESS_LOCKED');
    err.code = 'WITHDRAW_ADDRESS_LOCKED';
    err.statusCode = 409;
    throw err;
  }

  const valid = verifyPhantomSignature({
    publicKeyBase58: ownerPk,
    message,
    signatureBase58OrBytes: signature
  });
  if (!valid) {
    const err = new Error('INVALID_PHANTOM_SIGNATURE');
    err.code = 'INVALID_PHANTOM_SIGNATURE';
    err.statusCode = 401;
    throw err;
  }

  const record = {
    schemaVersion: 1,
    ownerPhantomPubkey: ownerPk,
    locked: Boolean(existing?.locked || lock),
    lockedAt: existing?.lockedAt || new Date(nowMs).toISOString(),
    lastVerifiedAt: new Date(nowMs).toISOString(),
    verifiedMessageHash: createHash('sha256').update(String(message || ''), 'utf8').digest('hex')
  };

  const filePath = join(resolve(dataDir), WITHDRAW_LOCK_FILENAME);
  await writeFileAtomic0600(filePath, JSON.stringify(record, null, 2) + '\n');
  return record;
}

/**
 * Pure SOL withdrawal from the hosted hot wallet strictly to the locked Phantom owner pubkey.
 * Supports dry-run simulation preview (`execute: false`) and live execution (`execute: true`).
 */
export async function executePureSolWithdrawal({
  rpcUrl,
  dataDir = DEFAULT_RISK_DATA_DIR,
  keypairPath = null,
  walletKeypair = null,
  destinationPubkey,
  amountSol = null,
  execute = false,
  callRpc = null,
  txExecutor = null,
  fetcher = fetch,
  onRpcCall = null,
  checkZeroPositionsOnChain = null
} = {}) {
  let destPk;
  try {
    destPk = new PublicKey(String(destinationPubkey || '').trim());
  } catch {
    const err = new Error('INVALID_DESTINATION_PUBKEY');
    err.statusCode = 400;
    throw err;
  }
  const destStr = destPk.toBase58();

  // Hard security gate: destination MUST match locked Phantom owner in withdraw-lock.json
  const lock = await readWithdrawLock(dataDir);
  if (!lock || !lock.locked || lock.ownerPhantomPubkey !== destStr) {
    const err = new Error('WITHDRAW_DESTINATION_NOT_LOCKED_OWNER');
    err.code = 'WITHDRAW_DESTINATION_NOT_LOCKED_OWNER';
    err.statusCode = 403;
    throw err;
  }

  const kp = walletKeypair instanceof Keypair
    ? walletKeypair
    : await loadWalletKeypair({keypairPath: keypairPath || join(resolve(dataDir), WALLET_KEYPAIR_FILENAME)});
  const walletPk = kp.publicKey;
  const walletStr = walletPk.toBase58();

  const rpc = callRpc ?? createJsonRpcCaller({rpcUrl, fetcher, onRpcCall});

  // Live on-chain zero-position gate: verify 0 open Meteora DLMM PositionV2/PositionV1 accounts BEFORE unwrapping or transferring
  const verifyTrackedPositionsViaMultiGet = async () => {
    const trackedKeys = await loadTrackedPositionPubkeys(join(resolve(dataDir), 'positions'));
    if (!trackedKeys.length) return 0;
    let alive = 0;
    for (let i = 0; i < trackedKeys.length; i += 100) {
      const chunk = trackedKeys.slice(i, i + 100);
      const res = await rpc('getMultipleAccounts', [chunk, {encoding: 'base64', commitment: 'confirmed'}]);
      const vals = Array.isArray(res?.value) ? res.value : [];
      for (const acc of vals) {
        if (acc && String(acc.owner || '') === PROGRAM.toBase58() && !acc.executable) alive++;
      }
    }
    return alive;
  };
  const verifyZeroPositions = typeof checkZeroPositionsOnChain === 'function'
    ? checkZeroPositionsOnChain
    : async (ownerPk) => {
        if (isZanRpcUrl(rpcUrl)) {
          return verifyTrackedPositionsViaMultiGet();
        }
        try {
          const [v2Res, v1Res] = await Promise.all([
            rpc('getProgramAccounts', [
              PROGRAM.toBase58(),
              {
                commitment: 'confirmed',
                encoding: 'base64',
                dataSlice: {offset: 0, length: 0},
                filters: [positionV2Filter(), positionOwnerFilter(ownerPk)]
              }
            ]),
            rpc('getProgramAccounts', [
              PROGRAM.toBase58(),
              {
                commitment: 'confirmed',
                encoding: 'base64',
                dataSlice: {offset: 0, length: 0},
                filters: [positionV1Filter(), positionOwnerFilter(ownerPk)]
              }
            ])
          ]);
          const v2List = Array.isArray(v2Res) ? v2Res : (Array.isArray(v2Res?.value) ? v2Res.value : []);
          const v1List = Array.isArray(v1Res) ? v1Res : (Array.isArray(v1Res?.value) ? v1Res.value : []);
          const seen = new Set();
          for (const item of [...v2List, ...v1List]) {
            const pk = item?.pubkey;
            if (pk) seen.add(String(pk));
          }
          return seen.size;
        } catch (err) {
          const msg = String(err?.message || '');
          if (err?.name === 'AbortError' || err?.name === 'TimeoutError' || /timeout|aborted|getProgramAccounts/i.test(msg)) {
            return verifyTrackedPositionsViaMultiGet();
          }
          throw err;
        }
      };
  const activePositionsCount = Number(await verifyZeroPositions(walletPk));
  if (!Number.isFinite(activePositionsCount) || activePositionsCount > 0) {
    return {
      ok: false,
      mode: execute ? 'EXECUTED' : 'DRY_RUN_PREVIEW',
      status: 'POSITIONS_STILL_OPEN',
      error: 'POSITIONS_STILL_OPEN',
      statusCode: 409,
      activePositionsCount: Number.isFinite(activePositionsCount) ? activePositionsCount : -1,
      destinationPubkey: destStr
    };
  }

  const executor = txExecutor ?? createTxExecutor({
    rpcUrl,
    rpcCall: rpc,
    fetcher,
    walletKeypair: kp,
    walletPubkey: walletStr,
    dryRun: !execute,
    liveTradingArmed: Boolean(execute)
  });

  const wsolAtaPk = getAssociatedTokenAddressSync(new PublicKey(WSOL_MINT), walletPk, false, TOKEN_PROGRAM_ID);
  const accRes = await rpc('getMultipleAccounts', [
    [walletStr, wsolAtaPk.toBase58()],
    {encoding: 'base64', commitment: 'confirmed'}
  ]);
  const walletAcc = accRes?.value?.[0] ?? null;
  const wsolAcc = accRes?.value?.[1] ?? null;
  let nativeLamports = BigInt(walletAcc?.lamports ?? 0);
  const wsolTotalLamports = BigInt(wsolAcc?.lamports ?? 0);
  const needsUnwrap = Boolean(wsolAcc && wsolTotalLamports > 0n);
  const unwrapWsolSol = Number(wsolTotalLamports) / 1e9;

  // If executing live and WSOL ATA holds balance, unwrap it first so native SOL receives WSOL + ATA rent
  let unwrapReceipt = null;
  if (execute && needsUnwrap) {
    unwrapReceipt = await executor.simulateAndSubmit({
      buildTxForBlockhash: ({recentBlockhash, priorityMicroLamports}) => {
        const instructions = [
          ComputeBudgetProgram.setComputeUnitLimit({units: 60_000}),
          ComputeBudgetProgram.setComputeUnitPrice({microLamports: priorityMicroLamports}),
          createCloseAccountInstruction(wsolAtaPk, walletPk, walletPk, [], TOKEN_PROGRAM_ID)
        ];
        const msgV0 = new TransactionMessage({
          payerKey: walletPk,
          recentBlockhash,
          instructions
        }).compileToV0Message();
        const tx = new VersionedTransaction(msgV0);
        const bytes = Buffer.from(tx.serialize());
        if (bytes.length > SOLANA_PACKET_LIMIT_BYTES) throw new Error('UNWRAP_TX_PACKET_LIMIT_EXCEEDED');
        return {
          tx,
          packetBytes: bytes.length,
          withinPacketLimit: true,
          instructionNames: ['set_compute_unit_limit', 'set_compute_unit_price', 'close_wsol_ata']
        };
      },
      priorityFeeKeys: [walletStr, wsolAtaPk.toBase58()]
    });
    if (unwrapReceipt.status !== 'CONFIRMED' && unwrapReceipt.status !== 'CONFIRMED_IDEMPOTENT_EXISTS') {
      return {
        ok: false,
        mode: 'EXECUTED',
        status: 'WSOL_UNWRAP_FAILED',
        destinationPubkey: destStr,
        unwrapWsolSol,
        unwrapReceipt
      };
    }
    const unwrapSlot = Number(unwrapReceipt?.slot) || 0;
    let postAcc = null;
    if (unwrapSlot > 0) {
      let useMinSlot = true;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const accCfg = useMinSlot
            ? {encoding: 'base64', commitment: 'confirmed', minContextSlot: unwrapSlot}
            : {encoding: 'base64', commitment: 'confirmed'};
          postAcc = await rpc('getMultipleAccounts', [[walletStr], accCfg]);
          const gotSlot = Number(postAcc?.context?.slot) || 0;
          if (gotSlot > 0 && gotSlot < unwrapSlot && attempt < 2) {
            await new Promise(r => setTimeout(r, 250 * (attempt + 1)));
            continue;
          }
          break;
        } catch (err) {
          if (useMinSlot && err?.rpcCode === -32602) {
            useMinSlot = false;
            continue;
          }
          if ((err?.rpcCode === -32016 || /Minimum context slot/i.test(String(err?.message || ''))) && attempt < 2) {
            await new Promise(r => setTimeout(r, 250 * (attempt + 1)));
            continue;
          }
          if (useMinSlot) {
            useMinSlot = false;
            continue;
          }
          throw err;
        }
      }
    } else {
      postAcc = await rpc('getMultipleAccounts', [[walletStr], {encoding: 'base64', commitment: 'confirmed'}]);
    }
    nativeLamports = BigInt(postAcc?.value?.[0]?.lamports ?? 0);
  }

  const effectiveTotalLamports = execute ? nativeLamports : (nativeLamports + wsolTotalLamports);
  const feeBufferLamports = WITHDRAW_FEE_BUFFER_LAMPORTS;
  const maxWithdrawableLamports = effectiveTotalLamports > feeBufferLamports
    ? effectiveTotalLamports - feeBufferLamports
    : 0n;

  let transferLamports;
  if (amountSol == null || amountSol === '' || amountSol === 'MAX') {
    transferLamports = maxWithdrawableLamports;
  } else {
    const reqNum = Number(amountSol);
    if (!Number.isFinite(reqNum) || reqNum <= 0) {
      const err = new Error('INVALID_WITHDRAW_AMOUNT_SOL');
      err.statusCode = 400;
      throw err;
    }
    transferLamports = BigInt(Math.round(reqNum * 1e9));
    if (transferLamports > maxWithdrawableLamports) {
      const err = new Error(`WITHDRAW_AMOUNT_EXCEEDS_AVAILABLE:${(Number(transferLamports) / 1e9).toFixed(6)}>${(Number(maxWithdrawableLamports) / 1e9).toFixed(6)}`);
      err.statusCode = 400;
      throw err;
    }
  }

  if (transferLamports <= 0n) {
    const err = new Error('INSUFFICIENT_SOL_FOR_WITHDRAWAL');
    err.statusCode = 422;
    throw err;
  }

  const transferSol = Number(transferLamports) / 1e9;
  const estimatedFeeSol = Number(feeBufferLamports) / 1e9;

  // For dry-run preview when WSOL hasn't been unwrapped yet, include close WSOL ATA instruction in the same simulated tx
  // so simulation reflects exact post-unwrap transfer feasibility.
  const simRes = await executor.simulateAndSubmit({
    buildTxForBlockhash: ({recentBlockhash, priorityMicroLamports}) => {
      const instructions = [
        ComputeBudgetProgram.setComputeUnitLimit({units: needsUnwrap && !execute ? 80_000 : 40_000}),
        ComputeBudgetProgram.setComputeUnitPrice({microLamports: priorityMicroLamports})
      ];
      const ixNames = ['set_compute_unit_limit', 'set_compute_unit_price'];
      if (needsUnwrap && !execute) {
        instructions.push(createCloseAccountInstruction(wsolAtaPk, walletPk, walletPk, [], TOKEN_PROGRAM_ID));
        ixNames.push('close_wsol_ata');
      }
      instructions.push(SystemProgram.transfer({
        fromPubkey: walletPk,
        toPubkey: destPk,
        lamports: transferLamports
      }));
      ixNames.push('system_transfer');
      const msgV0 = new TransactionMessage({
        payerKey: walletPk,
        recentBlockhash,
        instructions
      }).compileToV0Message();
      const tx = new VersionedTransaction(msgV0);
      const bytes = Buffer.from(tx.serialize());
      if (bytes.length > SOLANA_PACKET_LIMIT_BYTES) throw new Error('WITHDRAW_TX_PACKET_LIMIT_EXCEEDED');
      return {
        tx,
        packetBytes: bytes.length,
        withinPacketLimit: true,
        instructionNames: ixNames
      };
    },
    priorityFeeKeys: [walletStr, destStr],
    minContextSlot: Number(unwrapReceipt?.slot) || 0
  });

  const postWithdrawEstimatedLamports = effectiveTotalLamports > transferLamports
    ? (effectiveTotalLamports - transferLamports)
    : 0n;
  const postWithdrawEstimatedSol = Number((Number(postWithdrawEstimatedLamports) / 1e9).toFixed(9));

  if (!execute) {
    return {
      ok: simRes.status === 'DRY_RUN_SIMULATED',
      mode: 'DRY_RUN_PREVIEW',
      status: simRes.status,
      destinationPubkey: destStr,
      transferSol: Number(transferSol.toFixed(9)),
      estimatedFeeSol,
      unwrapWsolSol: Number(unwrapWsolSol.toFixed(9)),
      availableSol: Number((Number(maxWithdrawableLamports) / 1e9).toFixed(9)),
      postWithdrawEstimatedSol,
      simulation: simRes.simulation ?? null
    };
  }

  return {
    ok: simRes.status === 'CONFIRMED' || simRes.status === 'CONFIRMED_IDEMPOTENT_EXISTS',
    mode: 'EXECUTED',
    status: simRes.status,
    destinationPubkey: destStr,
    transferSol: Number(transferSol.toFixed(9)),
    estimatedFeeSol,
    unwrapWsolSol: Number(unwrapWsolSol.toFixed(9)),
    postWithdrawEstimatedSol,
    signature: simRes.signature ?? null,
    slot: simRes.slot ?? 0,
    simulation: simRes.simulation ?? null,
    unwrapReceipt
  };
}

function getUtcMonthKey(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 7);
}

function createEmptyMethodMap() {
  return {
    getProgramAccounts: {calls: 0, credits: 0},
    getMultipleAccounts: {calls: 0, credits: 0},
    getTokenAccountsByOwner: {calls: 0, credits: 0},
    simulateTransaction: {calls: 0, credits: 0},
    sendTransaction: {calls: 0, credits: 0},
    getAccountInfo: {calls: 0, credits: 0},
    other: {calls: 0, credits: 0}
  };
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return 0;
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1));
  return Math.round(sortedNums[idx]);
}

/**
 * Real-time ZAN RPC quota & latency telemetry tracker with throttled 0600 disk persistence.
 */
export function createRpcQuotaTracker({
  dataDir = DEFAULT_RISK_DATA_DIR,
  monthlyCreditLimit = DEFAULT_ZAN_MONTHLY_CREDIT_LIMIT,
  dailyCreditBudget = null,
  persistIntervalMs = 15_000,
  nowFn = () => Date.now()
} = {}) {
  const filePath = join(resolve(dataDir), RPC_QUOTA_FILENAME);
  let effMonthlyLimit = Number.isFinite(Number(monthlyCreditLimit)) && Number(monthlyCreditLimit) > 0
    ? Math.trunc(Number(monthlyCreditLimit))
    : DEFAULT_ZAN_MONTHLY_CREDIT_LIMIT;
  let effDailyBudget = Number.isFinite(Number(dailyCreditBudget)) && Number(dailyCreditBudget) > 0
    ? Math.trunc(Number(dailyCreditBudget))
    : Math.floor(effMonthlyLimit / 30);

  let utcDay = getUtcDayKey(nowFn());
  let utcMonth = getUtcMonthKey(nowFn());
  let callsTodayUtc = 0;
  let creditsTodayUtc = 0;
  let callsMonthUtc = 0;
  let creditsMonthUtc = 0;
  let rateLimit429CountToday = 0;
  let byMethod = createEmptyMethodMap();

  const recentEvents = []; // {tsMs, credits} for 1m / 1h rolling windows
  const recentLatencies = []; // last 200 latencyMs samples
  let lastPersistMs = 0;
  let dirty = false;
  let persistInFlight = null;

  function rollPeriod(nowMs) {
    const day = getUtcDayKey(nowMs);
    const month = getUtcMonthKey(nowMs);
    if (month !== utcMonth) {
      utcMonth = month;
      callsMonthUtc = 0;
      creditsMonthUtc = 0;
    }
    if (day !== utcDay) {
      utcDay = day;
      callsTodayUtc = 0;
      creditsTodayUtc = 0;
      rateLimit429CountToday = 0;
      byMethod = createEmptyMethodMap();
    }
  }

  function pruneRolling(nowMs) {
    const cutoff1h = nowMs - 3_600_000;
    while (recentEvents.length > 0 && recentEvents[0].tsMs < cutoff1h) {
      recentEvents.shift();
    }
  }

  async function load() {
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const nowMs = nowFn();
      const today = getUtcDayKey(nowMs);
      const month = getUtcMonthKey(nowMs);
      if (parsed?.utcMonth === month) {
        utcMonth = month;
        callsMonthUtc = Math.max(0, Math.trunc(Number(parsed.callsMonthUtc) || 0));
        creditsMonthUtc = Math.max(0, Math.trunc(Number(parsed.creditsMonthUtc) || 0));
      }
      if (parsed?.utcDay === today) {
        utcDay = today;
        callsTodayUtc = Math.max(0, Math.trunc(Number(parsed.callsTodayUtc) || 0));
        creditsTodayUtc = Math.max(0, Math.trunc(Number(parsed.creditsTodayUtc) || 0));
        rateLimit429CountToday = Math.max(0, Math.trunc(Number(parsed.rateLimit429CountToday) || 0));
        if (parsed.byMethod && typeof parsed.byMethod === 'object') {
          const restored = createEmptyMethodMap();
          for (const k of Object.keys(restored)) {
            if (parsed.byMethod[k]) {
              restored[k] = {
                calls: Math.max(0, Math.trunc(Number(parsed.byMethod[k].calls) || 0)),
                credits: Math.max(0, Math.trunc(Number(parsed.byMethod[k].credits) || 0))
              };
            }
          }
          byMethod = restored;
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        // Ignore corrupt file; will overwrite cleanly on next flush
      }
    }
  }

  async function flush() {
    while (persistInFlight) {
      await persistInFlight;
    }
    if (!dirty && lastPersistMs > 0) return;
    const nowMs = nowFn();
    rollPeriod(nowMs);
    dirty = false;
    lastPersistMs = nowMs;
    const payload = JSON.stringify({
      schemaVersion: 1,
      utcDay,
      utcMonth,
      callsTodayUtc,
      creditsTodayUtc,
      callsMonthUtc,
      creditsMonthUtc,
      rateLimit429CountToday,
      byMethod,
      updatedAt: new Date(nowMs).toISOString()
    }, null, 2) + '\n';
    const p = writeFileAtomic0600(filePath, payload).catch(() => {}).finally(() => {
      if (persistInFlight === p) persistInFlight = null;
    });
    persistInFlight = p;
    await p;
    if (dirty) {
      return flush();
    }
  }

  function record({method = 'other', latencyMs = 0, ok = true, is429 = false, source = 'daemon', tsMs = nowFn()} = {}) {
    const nowMs = Number.isFinite(Number(tsMs)) ? Number(tsMs) : nowFn();
    rollPeriod(nowMs);
    const weight = ZAN_RPC_CREDIT_WEIGHTS[method] ?? 5;
    const bucket = TRACKED_RPC_METHOD_BUCKETS.has(method) ? method : 'other';

    callsTodayUtc++;
    creditsTodayUtc += weight;
    callsMonthUtc++;
    creditsMonthUtc += weight;
    if (is429) rateLimit429CountToday++;

    byMethod[bucket].calls++;
    byMethod[bucket].credits += weight;

    recentEvents.push({tsMs: nowMs, credits: weight, ok: Boolean(ok), source});
    pruneRolling(nowMs);

    const lat = Number(latencyMs);
    if (Number.isFinite(lat) && lat >= 0) {
      recentLatencies.push(lat);
      if (recentLatencies.length > 200) recentLatencies.shift();
    }

    dirty = true;
    if (nowMs - lastPersistMs >= persistIntervalMs) {
      void flush();
    }
  }

  function updateLimits({monthlyCreditLimit: m, dailyCreditBudget: d} = {}) {
    if (Number.isFinite(Number(m)) && Number(m) > 0) {
      effMonthlyLimit = Math.trunc(Number(m));
    }
    if (Number.isFinite(Number(d)) && Number(d) > 0) {
      effDailyBudget = Math.trunc(Number(d));
    } else if (Number.isFinite(Number(m)) && Number(m) > 0) {
      effDailyBudget = Math.floor(effMonthlyLimit / 30);
    }
  }

  function getSnapshot(nowMs = nowFn()) {
    rollPeriod(nowMs);
    pruneRolling(nowMs);
    const cutoff1m = nowMs - 60_000;
    let callsLast1m = 0;
    let creditsLast1m = 0;
    let callsLast1h = 0;
    let creditsLast1h = 0;
    for (const ev of recentEvents) {
      callsLast1h++;
      creditsLast1h += ev.credits;
      if (ev.tsMs >= cutoff1m) {
        callsLast1m++;
        creditsLast1m += ev.credits;
      }
    }
    const sortedLat = [...recentLatencies].sort((a, b) => a - b);
    const byMethodCopy = {};
    for (const [k, v] of Object.entries(byMethod)) {
      byMethodCopy[k] = {calls: v.calls, credits: v.credits};
    }
    return {
      utcDay,
      utcMonth,
      monthlyCreditLimit: effMonthlyLimit,
      dailyCreditBudget: effDailyBudget,
      callsLast1m,
      callsLast1h,
      creditsLast1m,
      creditsLast1h,
      callsTodayUtc,
      creditsTodayUtc,
      callsMonthUtc,
      creditsMonthUtc,
      rateLimit429CountToday,
      p50LatencyMs: percentile(sortedLat, 50),
      p95LatencyMs: percentile(sortedLat, 95),
      byMethod: byMethodCopy,
      dailyUsagePct: effDailyBudget > 0 ? Number(((creditsTodayUtc / effDailyBudget) * 100).toFixed(2)) : 0,
      monthlyUsagePct: effMonthlyLimit > 0 ? Number(((creditsMonthUtc / effMonthlyLimit) * 100).toFixed(2)) : 0,
      dirty,
      updatedAtMs: nowMs
    };
  }

  return {
    filePath,
    load,
    record,
    updateLimits,
    getSnapshot,
    flush
  };
}

/**
 * Guarantee a non-empty Cockpit auth token so `/api/live/*` is NEVER unauthenticated.
 * Uses envToken if provided, otherwise loads or atomically creates `0600` `cockpit-auth.json`.
 */
export async function ensureCockpitAuthToken(dataDir = DEFAULT_RISK_DATA_DIR, envToken = process.env.COCKPIT_AUTH_TOKEN) {
  const fromEnv = String(envToken || '').trim();
  if (fromEnv.length >= 8) {
    return {token: fromEnv, source: 'env', path: null};
  }
  const filePath = join(resolve(dataDir), COCKPIT_AUTH_FILENAME);
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.token === 'string' && parsed.token.trim().length >= 8) {
      return {token: parsed.token.trim(), source: 'file', path: filePath};
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      // Overwrite corrupt token file below
    }
  }
  const token = randomBytes(32).toString('hex');
  await writeFileAtomic0600(filePath, JSON.stringify({
    schemaVersion: 1,
    token,
    createdAt: new Date().toISOString()
  }, null, 2) + '\n');
  return {token, source: 'file', path: filePath};
}

/**
 * Send a newline-delimited JSON control command over the daemon's 0600 Unix Domain Socket (`control.sock`).
 */
export function sendControlCommand(socketPath, cmd, payload = {}, {timeoutMs = 10_000} = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const id = randomBytes(8).toString('hex');
    let settled = false;
    let buffer = '';
    const sock = createConnection(socketPath);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      rejectPromise(new Error(`CONTROL_SOCKET_TIMEOUT:${cmd}`));
    }, Math.max(200, Number(timeoutMs) || 10_000));
    if (typeof timer.unref === 'function') timer.unref();

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) rejectPromise(err);
      else resolvePromise(val);
    };

    sock.on('connect', () => {
      sock.write(JSON.stringify({id, cmd, payload}) + '\n');
    });
    sock.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        try {
          const parsed = JSON.parse(line);
          finish(null, parsed);
        } catch (err) {
          finish(new Error(`CONTROL_SOCKET_BAD_JSON:${err?.message || err}`));
        }
      }
    });
    sock.on('error', err => {
      finish(new Error(`CONTROL_SOCKET_ERROR:${redactSecrets(err?.message || String(err))}`));
    });
    sock.on('end', () => {
      if (!settled) {
        finish(new Error('CONTROL_SOCKET_CLOSED_WITHOUT_RESPONSE'));
      }
    });
  });
}

export {extractUrlPathSecrets, maskRpcUrlForDisplay};
