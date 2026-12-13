import {randomBytes} from 'node:crypto';
import {chmod, mkdir, open, readFile, rename, stat, unlink} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {POSITION_RENT_SOL} from '../cockpit/simulator-core.mjs';

export const DEFAULT_RISK_DATA_DIR = resolve('data', 'live-executor');

export const DEFAULT_RISK_CONFIG = Object.freeze({
  maxTotalDeploySol: 3.0,
  maxSolPerPosition: 1.0,
  maxConcurrentPositions: 2,
  maxDailyDrawdownPct: 3.0,
  maxConsecutiveTxFailures: 3,
  maxRpcDisconnectMs: 60_000,
  minDeploySol: 0.05,
  reserveGasSol: 0.08,
  positionRentSol: POSITION_RENT_SOL
});

const RISK_ENV_SPECS = Object.freeze([
  {envKey: 'MAX_TOTAL_DEPLOY_SOL', cfgKey: 'maxTotalDeploySol', integer: false, max: Infinity},
  {envKey: 'MAX_SOL_PER_POSITION', cfgKey: 'maxSolPerPosition', integer: false, max: Infinity},
  {envKey: 'MAX_CONCURRENT_POSITIONS', cfgKey: 'maxConcurrentPositions', integer: true, max: Infinity},
  {envKey: 'MAX_DAILY_DRAWDOWN_PCT', cfgKey: 'maxDailyDrawdownPct', integer: false, max: 100}
]);

/**
 * Resolve risk configuration with precedence: explicit config > process.env > DEFAULT_RISK_CONFIG.
 * Throws immediately if any non-empty risk cap env var is invalid or non-positive.
 */
export function resolveRiskConfigFromEnv(env = process.env, explicitConfig = {}) {
  const envOverrides = {};
  const src = env && typeof env === 'object' ? env : {};
  for (const spec of RISK_ENV_SPECS) {
    const raw = src[spec.envKey];
    if (raw === undefined || raw === null) continue;
    const trimmed = String(raw).trim();
    if (!trimmed) continue;
    const parsed = Number(trimmed);
    const valid = Number.isFinite(parsed) &&
      parsed > 0 &&
      parsed <= spec.max &&
      (!spec.integer || Number.isInteger(parsed));
    if (!valid) {
      throw new Error(`INVALID_RISK_CONFIG_ENV:${spec.envKey}=${trimmed}`);
    }
    envOverrides[spec.cfgKey] = parsed;
  }
  const cleanExplicit = {};
  if (explicitConfig && typeof explicitConfig === 'object') {
    for (const [k, v] of Object.entries(explicitConfig)) {
      if (v !== undefined) cleanExplicit[k] = v;
    }
  }
  return {
    ...DEFAULT_RISK_CONFIG,
    ...envOverrides,
    ...cleanExplicit
  };
}

export function getUtcDayKey(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Extract secret tokens (path API keys, query keys, userinfo credentials) from an RPC/WS URL
 * so they can be registered in extraSecrets for universal log/alert redaction.
 */
export function extractUrlPathSecrets(urlStr) {
  const raw = String(urlStr || '').trim();
  if (!raw) return [];
  const found = new Set();
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return [];
  }
  if (parsed.password && parsed.password.length >= 6) found.add(parsed.password);
  if (parsed.username && parsed.username.length >= 6) found.add(parsed.username);

  for (const [k, v] of parsed.searchParams.entries()) {
    if (/(?:api[-_]?key|key|token|secret|auth|pass)/i.test(k) && v && v.length >= 6) {
      found.add(v);
    }
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const prev = i > 0 ? segments[i - 1].toLowerCase() : '';
    const isKnownPrefix = /^(?:v\d+|rpc|solana|mainnet|devnet|testnet)$/.test(prev);
    const isZanAfterNetwork = i >= 2 && /^(?:mainnet|devnet|testnet)$/.test(prev);
    if ((isKnownPrefix || isZanAfterNetwork) && /^[A-Za-z0-9_-]{12,}$/.test(seg) && !/^(?:solana|mainnet|devnet|testnet|node|ws|rpc|v\d+)$/i.test(seg)) {
      found.add(seg);
    } else if (/^[0-9a-f]{24,}$/i.test(seg)) {
      found.add(seg);
    }
  }
  return [...found];
}

/**
 * Mask sensitive credentials / API key path segments in an RPC or WS URL for safe UI display.
 * Example: https://api.zan.top/node/v1/solana/mainnet/abcdef1234567890 ->
 *          https://api.zan.top/node/v1/solana/mainnet/••••7890
 */
export function maskRpcUrlForDisplay(urlStr) {
  const raw = String(urlStr || '').trim();
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return redactSecrets(raw);
  }
  const maskToken = tok => {
    const s = String(tok || '');
    if (s.length >= 8) return `••••${s.slice(-4)}`;
    return '••••';
  };
  let origin = `${parsed.protocol}//`;
  if (parsed.username || parsed.password) {
    origin += '••••@';
  }
  origin += parsed.host;

  const segments = parsed.pathname.split('/');
  const maskedSegments = segments.map((seg, idx) => {
    if (!seg) return seg;
    const prev = idx > 0 ? segments[idx - 1].toLowerCase() : '';
    const isKnownPrefix = /^(?:v\d+|rpc|solana|mainnet|devnet|testnet)$/.test(prev);
    if (isKnownPrefix && /^[A-Za-z0-9_-]{12,}$/.test(seg) && !/^(?:solana|mainnet|devnet|testnet|node|ws|rpc|v\d+)$/i.test(seg)) {
      return maskToken(seg);
    }
    if (/^[0-9a-f]{24,}$/i.test(seg)) {
      return maskToken(seg);
    }
    return seg;
  });

  const maskedParams = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    if (/(?:api[-_]?key|key|token|secret|auth|pass)/i.test(k) && v) {
      maskedParams.push(`${encodeURIComponent(k)}=${maskToken(v)}`);
    } else {
      maskedParams.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    }
  }
  const qs = maskedParams.length ? `?${maskedParams.join('&')}` : '';
  return `${origin}${maskedSegments.join('/')}${qs}`;
}

/**
 * Redact RPC/WS API keys, query credentials, Telegram bot tokens, and explicit secrets
 * before writing to logs, `.killswitch`, or Telegram alerts.
 */
export function redactSecrets(input, extraSecrets = []) {
  let out = String(input ?? '');
  if (!out) return out;

  for (const sec of Array.isArray(extraSecrets) ? extraSecrets : []) {
    const s = String(sec || '').trim();
    if (s.length >= 6) {
      out = out.replaceAll(s, '[REDACTED]');
    }
  }

  // Redact Telegram bot tokens in URLs
  out = out.replace(/\/bot\d+:[A-Za-z0-9_-]+/g, '/bot[REDACTED]');
  // Redact URL userinfo credentials
  out = out.replace(/(https?|wss?):\/\/[^/\s@"'`,;)}\]<>\\]+@/gi, '$1://[REDACTED]@');
  // Redact sensitive query params (api-key, api_key, key, token, secret, auth, pass)
  out = out.replace(
    /([?&][^=&\s#"'`,;)}\]<>\\]*(?:api[-_]?key|key|token|secret|auth|pass)[^=&\s#"'`,;)}\]<>\\]*)=([^&\s#"'`,;)}\]<>\\]+)/gi,
    '$1=[REDACTED]'
  );
  // Redact ZAN RPC/WS path keys: /node/v1/solana/mainnet/<KEY> and /node/ws/v1/solana/mainnet/<KEY>
  out = out.replace(
    /(\/node\/(?:ws\/)?v\d+\/[^/\s"'`,;)}\]<>\\]+\/[^/\s"'`,;)}\]<>\\]+\/)([^/?#\s"'`,;)}\]<>\\]{10,})(?=[/?#\s"'`,;)}\]<>\\]|$)/gi,
    '$1[REDACTED]'
  );
  // Redact long path tokens commonly used in Alchemy/QuickNode/Helius/ZAN URLs
  out = out.replace(
    /(\/(?:v\d+|rpc|solana|mainnet|devnet|testnet)\/)([A-Za-z0-9_-]{16,})(?=[/?#\s"'`,;)}\]<>\\]|$)/gi,
    '$1[REDACTED]'
  );
  out = out.replace(
    /(\/)([0-9a-f]{24,})(?=[/?#\s"'`,;)}\]<>\\]|$)/gi,
    '$1[REDACTED]'
  );
  return out;
}

export async function writeFileAtomic0600(filePath, content) {
  const absPath = resolve(filePath);
  const dir = dirname(absPath);
  await mkdir(dir, {recursive: true, mode: 0o700});
  if (process.platform !== 'win32') {
    await chmod(dir, 0o700).catch(() => {});
  }
  const tmpPath = `${absPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fh = null;
  try {
    fh = await open(tmpPath, 'wx', 0o600);
    await fh.writeFile(content, 'utf8');
    await fh.sync();
    await fh.close();
    fh = null;
    await rename(tmpPath, absPath);
    if (process.platform !== 'win32') {
      await chmod(absPath, 0o600);
    }
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  return absPath;
}

async function fileExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Hard capital & drawdown risk guard for the Live Pure-SOL Positive-EV Executor.
 *
 * Enforces:
 * - Hard capital limits: MAX_TOTAL_DEPLOY_SOL (3.0), MAX_SOL_PER_POSITION (1.0), MAX_CONCURRENT_POSITIONS (2)
 * - Native SOL rent + wrap + gas reserve enforcement (`nativeSol >= wrapNeeded + POSITION_RENT_SOL + reserveGasSol`)
 * - UTC daily max drawdown hard kill-switch (3.0%): persisted atomically (0600) to risk-state.json
 *   so `kill -9` restarts cannot wipe the baseline; triggers emergency flatten + writes .killswitch (0600)
 * - Consecutive tx failure (>=3) & RPC/WS disconnect (>60s) circuit breakers that pause NEW opens
 *   without ever blocking emergency closes/flattens.
 */
export function createRiskGuard({
  dataDir = DEFAULT_RISK_DATA_DIR,
  statePath = null,
  killSwitchPath = null,
  config = {},
  env = process.env,
  extraSecrets = [],
  onEmergencyFlatten = null,
  onAlert = () => {},
  nowFn = () => Date.now()
} = {}) {
  const cfg = resolveRiskConfigFromEnv(env, config);
  const resolvedDataDir = resolve(dataDir);
  const resolvedStatePath = statePath ? resolve(statePath) : join(resolvedDataDir, 'risk-state.json');
  const resolvedKillSwitchPath = killSwitchPath ? resolve(killSwitchPath) : join(resolvedDataDir, '.killswitch');

  const sanitize = v => redactSecrets(v, extraSecrets);

  let initialized = false;
  let killSwitchActive = false;
  let killSwitchReason = null;
  let killSwitchInfo = null;
  let flattenInFlight = null;

  let dailyState = {
    schemaVersion: 1,
    utcDay: null,
    dayStartNavSol: null,
    dayHighNavSol: null,
    lastNavSol: null,
    lastUpdatedAt: null
  };

  let consecutiveTxFailures = 0;
  let lastTxFailureError = null;
  let txFailurePaused = false;

  let lastHealthyRpcAt = nowFn();
  let rpcDisconnectedSince = null;
  let rpcDisconnectPaused = false;
  let lastRpcError = null;

  async function emitAlert(payload) {
    try {
      await onAlert(payload);
    } catch {
      // Never allow alert delivery failure to disrupt risk enforcement
    }
  }

  async function persistDailyState() {
    const payload = JSON.stringify({
      ...dailyState,
      schemaVersion: 1
    }, null, 2) + '\n';
    await writeFileAtomic0600(resolvedStatePath, payload);
  }

  async function readKillSwitchFile() {
    const exists = await fileExists(resolvedKillSwitchPath);
    if (!exists) return null;
    try {
      const raw = await readFile(resolvedKillSwitchPath, 'utf8');
      return JSON.parse(raw);
    } catch {
      return {
        reason: 'KILLSWITCH_FILE_PRESENT',
        rawUnparseable: true,
        flattenStatus: 'UNKNOWN'
      };
    }
  }

  async function init() {
    if (initialized) return getStatus();

    const ks = await readKillSwitchFile();
    if (ks) {
      killSwitchActive = true;
      killSwitchReason = ks.reason || 'KILLSWITCH_FILE_PRESENT';
      killSwitchInfo = ks;
    }

    try {
      const raw = await readFile(resolvedStatePath, 'utf8');
      const parsed = JSON.parse(raw);
      const today = getUtcDayKey(nowFn());
      if (parsed && parsed.utcDay === today && Number.isFinite(parsed.dayStartNavSol) && parsed.dayStartNavSol > 0) {
        dailyState = {
          schemaVersion: 1,
          utcDay: parsed.utcDay,
          dayStartNavSol: Number(parsed.dayStartNavSol),
          dayHighNavSol: Number.isFinite(parsed.dayHighNavSol)
            ? Math.max(Number(parsed.dayStartNavSol), Number(parsed.dayHighNavSol))
            : Number(parsed.dayStartNavSol),
          lastNavSol: Number.isFinite(parsed.lastNavSol) ? Number(parsed.lastNavSol) : Number(parsed.dayStartNavSol),
          lastUpdatedAt: parsed.lastUpdatedAt || null
        };
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        // Corrupt state file will be overwritten on next valid on-chain NAV observation
      }
    }

    initialized = true;
    return getStatus();
  }

  async function checkKillSwitchOnDisk() {
    if (killSwitchActive) return true;
    const ks = await readKillSwitchFile();
    if (ks) {
      killSwitchActive = true;
      killSwitchReason = ks.reason || 'KILLSWITCH_FILE_PRESENT';
      killSwitchInfo = ks;
      return true;
    }
    return false;
  }

  async function runFlattenAndPersistKillSwitch({
    reason,
    drawdownPct = null,
    referenceNavSol = null,
    currentNavSol = null,
    utcDay = getUtcDayKey(nowFn()),
    isRetry = false
  }) {
    if (flattenInFlight) {
      return flattenInFlight;
    }

    flattenInFlight = (async () => {
      const nowIso = new Date(nowFn()).toISOString();
      const safeReason = sanitize(reason);
      killSwitchActive = true;
      killSwitchReason = safeReason;
      const prevSkippedMints = Array.isArray(killSwitchInfo?.skippedUnroutableMints)
        ? killSwitchInfo.skippedUnroutableMints
        : [];
      killSwitchInfo = {
        schemaVersion: 1,
        triggeredAt: killSwitchInfo?.triggeredAt || nowIso,
        lastFlattenAttemptAt: nowIso,
        utcDay,
        reason: safeReason,
        drawdownPct,
        maxDailyDrawdownPct: cfg.maxDailyDrawdownPct,
        referenceNavSol,
        currentNavSol,
        flattenStatus: 'PENDING',
        skippedUnroutableMints: [...new Set(prevSkippedMints.filter(Boolean).map(String))].sort()
      };

      // Write .killswitch atomically BEFORE running flatten so a crash mid-flatten still leaves trading permanently halted
      await writeFileAtomic0600(resolvedKillSwitchPath, JSON.stringify(killSwitchInfo, null, 2) + '\n');

      let flattenResult = null;
      let flattenError = null;
      if (typeof onEmergencyFlatten === 'function') {
        try {
          flattenResult = await onEmergencyFlatten({
            reason: safeReason,
            drawdownPct,
            referenceNavSol,
            currentNavSol,
            utcDay,
            isRetry,
            killSwitchPath: resolvedKillSwitchPath
          });
        } catch (err) {
          flattenError = sanitize(err?.message || String(err));
        }
      }

      const flattenOk = flattenError == null && flattenResult != null &&
        (flattenResult.allFlattenedOk !== undefined ? Boolean(flattenResult.allFlattenedOk) : true);
      const flattenStatus = flattenError
        ? 'FAILED'
        : (!flattenResult ? 'NO_HANDLER' : (flattenOk ? 'EXECUTED' : 'PARTIAL_OR_FAILED'));

      const newlySkippedMints = [
        ...(Array.isArray(flattenResult?.summary?.skippedUnroutableTokens) ? flattenResult.summary.skippedUnroutableTokens : []),
        ...(Array.isArray(flattenResult?.liquidationReceipts)
          ? flattenResult.liquidationReceipts
            .filter(r => r?.status === 'SKIPPED_UNROUTABLE_SPAM_OR_DUST' && r.inputMint)
            .map(r => r.inputMint)
          : [])
      ];
      const mergedSkippedMints = [...new Set([
        ...(Array.isArray(killSwitchInfo.skippedUnroutableMints) ? killSwitchInfo.skippedUnroutableMints : []),
        ...newlySkippedMints.filter(Boolean).map(String)
      ])].sort();

      killSwitchInfo = {
        ...killSwitchInfo,
        flattenStatus,
        flattenError,
        flattenSummary: flattenResult?.summary ?? null,
        skippedUnroutableMints: mergedSkippedMints
      };
      await writeFileAtomic0600(resolvedKillSwitchPath, JSON.stringify(killSwitchInfo, null, 2) + '\n');

      await emitAlert({
        level: 'CRITICAL',
        event: isRetry ? 'KILLSWITCH_FLATTEN_RETRY' : 'KILLSWITCH_TRIGGERED',
        reason: safeReason,
        drawdownPct,
        referenceNavSol,
        currentNavSol,
        utcDay,
        killSwitchPath: resolvedKillSwitchPath,
        flattenStatus,
        flattenError
      });

      return {
        triggered: true,
        allFlattenedOk: flattenOk,
        killSwitchPath: resolvedKillSwitchPath,
        killSwitchInfo,
        flattenResult,
        flattenError
      };
    })();

    try {
      return await flattenInFlight;
    } finally {
      flattenInFlight = null;
    }
  }

  async function triggerKillSwitch(params) {
    return runFlattenAndPersistKillSwitch({...params, isRetry: false});
  }

  async function retryKillSwitchFlatten(params) {
    return runFlattenAndPersistKillSwitch({...params, isRetry: true});
  }

  /**
   * Evaluate on-chain totalNavSol against UTC daily high-water mark.
   * Persists daily anchor atomically (0600). If drawdown >= maxDailyDrawdownPct,
   * immediately fires onEmergencyFlatten and writes .killswitch (0600).
   */
  async function evaluateDailyDrawdown(totalNavSol, {nowMs = nowFn()} = {}) {
    if (!initialized) await init();
    const nav = Number(totalNavSol);
    if (!Number.isFinite(nav) || nav < 0) {
      throw new Error('INVALID_ONCHAIN_NAV_SOL');
    }

    const alreadyLocked = await checkKillSwitchOnDisk();
    const utcDay = getUtcDayKey(nowMs);

    if (dailyState.utcDay !== utcDay || !(dailyState.dayStartNavSol > 0)) {
      dailyState = {
        schemaVersion: 1,
        utcDay,
        dayStartNavSol: nav,
        dayHighNavSol: nav,
        lastNavSol: nav,
        lastUpdatedAt: new Date(nowMs).toISOString()
      };
      await persistDailyState();
    } else {
      const prevHigh = Math.max(dailyState.dayStartNavSol, dailyState.dayHighNavSol || 0);
      dailyState.dayHighNavSol = Math.max(prevHigh, nav);
      dailyState.lastNavSol = nav;
      dailyState.lastUpdatedAt = new Date(nowMs).toISOString();
      await persistDailyState();
    }

    const referenceNavSol = Math.max(dailyState.dayStartNavSol || 0, dailyState.dayHighNavSol || 0);
    const drawdownPct = referenceNavSol > 0
      ? Math.max(0, ((referenceNavSol - nav) / referenceNavSol) * 100)
      : 0;

    if (alreadyLocked) {
      return {
        ok: false,
        killSwitchActive: true,
        newlyTriggered: false,
        utcDay,
        referenceNavSol,
        currentNavSol: nav,
        drawdownPct,
        killSwitchInfo
      };
    }

    if (referenceNavSol > 0 && drawdownPct >= cfg.maxDailyDrawdownPct - 1e-9) {
      const trig = await triggerKillSwitch({
        reason: `DAILY_MAX_DRAWDOWN_BREACHED:${drawdownPct.toFixed(2)}%>=${cfg.maxDailyDrawdownPct.toFixed(2)}%`,
        drawdownPct,
        referenceNavSol,
        currentNavSol: nav,
        utcDay
      });
      return {
        ok: false,
        killSwitchActive: true,
        newlyTriggered: true,
        utcDay,
        referenceNavSol,
        currentNavSol: nav,
        drawdownPct,
        killSwitchInfo: trig.killSwitchInfo,
        flattenResult: trig.flattenResult,
        flattenError: trig.flattenError
      };
    }

    return {
      ok: true,
      killSwitchActive: false,
      newlyTriggered: false,
      utcDay,
      referenceNavSol,
      currentNavSol: nav,
      drawdownPct
    };
  }

  /**
   * Check whether opening a new position is permitted under hard capital limits,
   * native SOL rent/wrap reserves, kill-switch status, and circuit breakers.
   */
  async function canOpenPosition({
    requestedSol,
    activePositionsCount = 0,
    currentDeployedSol = 0,
    spendableLiquidSol = null,
    nativeSol = null,
    existingWsolSol = 0,
    nowMs = nowFn()
  }) {
    if (!initialized) await init();
    if (await checkKillSwitchOnDisk()) {
      return {
        allowed: false,
        rejectCode: 'KILLSWITCH_ACTIVE',
        reason: `Trading permanently halted by .killswitch (${killSwitchInfo?.reason || 'manual reset required'})`
      };
    }

    // Refresh RPC disconnect state before permitting an open
    await checkRpcHealth(nowMs);

    if (txFailurePaused) {
      return {
        allowed: false,
        rejectCode: 'CIRCUIT_BREAKER_TX_FAILURES',
        reason: `New opens paused after ${consecutiveTxFailures} consecutive tx failures (last: ${lastTxFailureError || 'unknown'})`
      };
    }
    if (rpcDisconnectPaused) {
      const elapsedSec = Math.round((nowMs - (rpcDisconnectedSince ?? lastHealthyRpcAt)) / 1000);
      return {
        allowed: false,
        rejectCode: 'CIRCUIT_BREAKER_RPC_DISCONNECT',
        reason: `New opens paused due to RPC/WS disconnect (${elapsedSec}s > ${Math.round(cfg.maxRpcDisconnectMs / 1000)}s)`
      };
    }

    const posCount = Math.max(0, Math.trunc(Number(activePositionsCount) || 0));
    if (posCount >= cfg.maxConcurrentPositions) {
      return {
        allowed: false,
        rejectCode: 'MAX_CONCURRENT_POSITIONS_REACHED',
        reason: `Active positions ${posCount} >= hard cap ${cfg.maxConcurrentPositions}`
      };
    }

    const reqSol = Number(requestedSol);
    if (!Number.isFinite(reqSol) || reqSol < cfg.minDeploySol) {
      return {
        allowed: false,
        rejectCode: 'BELOW_MIN_DEPLOY_SOL',
        reason: `Requested ${Number.isFinite(reqSol) ? reqSol.toFixed(4) : 'NaN'} SOL < min ${cfg.minDeploySol} SOL`
      };
    }

    if (reqSol > cfg.maxSolPerPosition + 1e-9) {
      return {
        allowed: false,
        rejectCode: 'MAX_SOL_PER_POSITION_EXCEEDED',
        reason: `Requested ${reqSol.toFixed(4)} SOL > per-position hard cap ${cfg.maxSolPerPosition} SOL`
      };
    }

    const deployed = Math.max(0, Number(currentDeployedSol) || 0);
    if (deployed + reqSol > cfg.maxTotalDeploySol + 1e-9) {
      return {
        allowed: false,
        rejectCode: 'MAX_TOTAL_DEPLOY_SOL_EXCEEDED',
        reason: `Total deploy ${(deployed + reqSol).toFixed(4)} SOL > hard cap ${cfg.maxTotalDeploySol} SOL`
      };
    }

    if (nativeSol != null) {
      const wsolAvail = Math.max(0, Number(existingWsolSol) || 0);
      const wrapNeeded = Math.max(0, reqSol - wsolAvail);
      const requiredNative = wrapNeeded + cfg.positionRentSol + cfg.reserveGasSol;
      if (Number(nativeSol) + 1e-9 < requiredNative) {
        return {
          allowed: false,
          rejectCode: 'INSUFFICIENT_NATIVE_SOL_FOR_RENT_AND_WRAP',
          reason: `Native SOL ${Number(nativeSol).toFixed(4)} < required ${requiredNative.toFixed(4)} SOL (wrap ${wrapNeeded.toFixed(4)} + position rent ${cfg.positionRentSol.toFixed(4)} + gas reserve ${cfg.reserveGasSol.toFixed(4)})`
        };
      }
    }

    if (spendableLiquidSol != null) {
      const totalReserve = nativeSol != null ? (cfg.positionRentSol + cfg.reserveGasSol) : cfg.reserveGasSol;
      const avail = Math.max(0, Number(spendableLiquidSol) - totalReserve);
      if (reqSol > avail + 1e-9) {
        return {
          allowed: false,
          rejectCode: 'INSUFFICIENT_SPENDABLE_SOL',
          reason: `Requested ${reqSol.toFixed(4)} SOL > available ${avail.toFixed(4)} SOL (after ${totalReserve.toFixed(4)} SOL gas/rent reserve)`
        };
      }
    }

    return {
      allowed: true,
      rejectCode: null,
      approvedSol: reqSol,
      remainingDeploySol: Math.max(0, cfg.maxTotalDeploySol - deployed - reqSol)
    };
  }

  /**
   * Compute the maximum safe SOL allocation for a new position within all hard caps
   * and native SOL rent + gas reserves.
   */
  function computeSafeAllocSol({
    desiredSol = cfg.maxSolPerPosition,
    currentDeployedSol = 0,
    spendableLiquidSol = Infinity,
    nativeSol = null,
    existingWsolSol = 0
  }) {
    const deployed = Math.max(0, Number(currentDeployedSol) || 0);
    const remainingTotal = Math.max(0, cfg.maxTotalDeploySol - deployed);
    let availLiquid;
    if (nativeSol != null) {
      const availNativeForWrap = Math.max(0, Number(nativeSol) - cfg.positionRentSol - cfg.reserveGasSol);
      const availByNative = availNativeForWrap + Math.max(0, Number(existingWsolSol) || 0);
      const availBySpendable = Number.isFinite(spendableLiquidSol)
        ? Math.max(0, Number(spendableLiquidSol) - cfg.positionRentSol - cfg.reserveGasSol)
        : Infinity;
      availLiquid = Math.min(availByNative, availBySpendable);
    } else {
      availLiquid = Number.isFinite(spendableLiquidSol)
        ? Math.max(0, Number(spendableLiquidSol) - cfg.reserveGasSol)
        : cfg.maxSolPerPosition;
    }
    const raw = Math.min(Number(desiredSol) || cfg.maxSolPerPosition, cfg.maxSolPerPosition, remainingTotal, availLiquid);
    return raw >= cfg.minDeploySol ? Number(raw.toFixed(6)) : 0;
  }

  /**
   * Emergency closes, stop-losses, and flushes are NEVER blocked by circuit breakers or kill-switch.
   */
  function canExecuteEmergencyClose() {
    return true;
  }

  async function recordTxFailure(err, context = {}) {
    consecutiveTxFailures++;
    lastTxFailureError = sanitize(err?.message || String(err || 'TX_FAILED'));
    if (consecutiveTxFailures >= cfg.maxConsecutiveTxFailures && !txFailurePaused) {
      txFailurePaused = true;
      await emitAlert({
        level: 'WARN',
        event: 'CIRCUIT_BREAKER_TX_FAILURES',
        consecutiveTxFailures,
        threshold: cfg.maxConsecutiveTxFailures,
        error: lastTxFailureError,
        context
      });
    }
    return {consecutiveTxFailures, paused: txFailurePaused};
  }

  function recordTxSuccess({isBackgroundCleanup = false} = {}) {
    if (isBackgroundCleanup && txFailurePaused) {
      return {consecutiveTxFailures, paused: true, ignoredBackgroundCleanup: true};
    }
    const wasPaused = txFailurePaused;
    consecutiveTxFailures = 0;
    lastTxFailureError = null;
    txFailurePaused = false;
    if (wasPaused) {
      void emitAlert({
        level: 'INFO',
        event: 'CIRCUIT_BREAKER_TX_RECOVERED',
        recoveredAt: new Date(nowFn()).toISOString()
      });
    }
    return {consecutiveTxFailures, paused: false, recovered: wasPaused};
  }

  async function recordRpcHealthy(nowMs = nowFn()) {
    const wasPaused = rpcDisconnectPaused;
    lastHealthyRpcAt = nowMs;
    rpcDisconnectedSince = null;
    rpcDisconnectPaused = false;
    lastRpcError = null;
    if (wasPaused) {
      await emitAlert({
        level: 'INFO',
        event: 'CIRCUIT_BREAKER_RPC_RECOVERED',
        recoveredAt: new Date(nowMs).toISOString()
      });
    }
    return {paused: false, lastHealthyRpcAt};
  }

  async function recordRpcFailure(err, nowMs = nowFn()) {
    lastRpcError = sanitize(err?.message || String(err || 'RPC_ERROR'));
    if (rpcDisconnectedSince === null) {
      rpcDisconnectedSince = nowMs;
    }
    return checkRpcHealth(nowMs);
  }

  async function checkRpcHealth(nowMs = nowFn()) {
    const refTs = rpcDisconnectedSince !== null ? rpcDisconnectedSince : lastHealthyRpcAt;
    const disconnectDurationMs = Math.max(0, nowMs - refTs);
    if (disconnectDurationMs > cfg.maxRpcDisconnectMs && !rpcDisconnectPaused) {
      rpcDisconnectPaused = true;
      await emitAlert({
        level: 'WARN',
        event: 'CIRCUIT_BREAKER_RPC_DISCONNECT',
        disconnectDurationMs,
        thresholdMs: cfg.maxRpcDisconnectMs,
        error: lastRpcError
      });
    }
    return {
      paused: rpcDisconnectPaused,
      disconnectDurationMs,
      lastHealthyRpcAt,
      rpcDisconnectedSince
    };
  }

  /**
   * Operator-initiated reset of circuit breakers and/or .killswitch.
   * When clearing .killswitch on the same UTC day, pass `reanchorDailyNavSol` (>0) so
   * dayStartNavSol and dayHighNavSol re-anchor to live NAV and do not immediately re-trip.
   */
  async function resetCircuitBreakers({
    clearKillSwitch = false,
    reanchorDailyNavSol = null,
    clearTxFailures = false,
    clearRpcDisconnect = false,
    operatorReason = 'OPERATOR_RESET'
  } = {}) {
    if (!initialized) await init();
    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const safeReason = sanitize(operatorReason || 'OPERATOR_RESET');

    let clearedKillSwitch = false;
    let reanchoredDailyNavSol = null;
    let clearedTxFailures = false;
    let clearedRpcDisconnect = false;

    if (clearKillSwitch) {
      await unlink(resolvedKillSwitchPath).catch(err => {
        if (err?.code !== 'ENOENT') throw err;
      });
      killSwitchActive = false;
      killSwitchReason = null;
      killSwitchInfo = null;
      clearedKillSwitch = true;

      const reanchorNum = Number(reanchorDailyNavSol);
      if (reanchorDailyNavSol != null && Number.isFinite(reanchorNum) && reanchorNum > 0) {
        const utcDay = getUtcDayKey(nowMs);
        dailyState = {
          schemaVersion: 1,
          utcDay,
          dayStartNavSol: reanchorNum,
          dayHighNavSol: reanchorNum,
          lastNavSol: reanchorNum,
          lastUpdatedAt: nowIso
        };
        await persistDailyState();
        reanchoredDailyNavSol = reanchorNum;
      }
    }

    if (clearTxFailures) {
      consecutiveTxFailures = 0;
      lastTxFailureError = null;
      txFailurePaused = false;
      clearedTxFailures = true;
    }

    if (clearRpcDisconnect) {
      rpcDisconnectedSince = null;
      rpcDisconnectPaused = false;
      lastRpcError = null;
      lastHealthyRpcAt = nowMs;
      clearedRpcDisconnect = true;
    }

    await emitAlert({
      level: 'INFO',
      event: 'CIRCUIT_BREAKERS_RESET',
      operatorReason: safeReason,
      clearedKillSwitch,
      reanchoredDailyNavSol,
      clearedTxFailures,
      clearedRpcDisconnect,
      resetAt: nowIso
    });

    return {
      ok: true,
      operatorReason: safeReason,
      clearedKillSwitch,
      reanchoredDailyNavSol,
      clearedTxFailures,
      clearedRpcDisconnect,
      resetAt: nowIso,
      status: getStatus()
    };
  }

  /**
   * Re-anchor today's UTC daily NAV baseline after an intentional operator SOL withdrawal
   * so legitimate outbound transfers never trigger a false 3% daily drawdown kill-switch.
   */
  async function reanchorDailyNav(newNavSol) {
    if (!initialized) await init();
    const navNum = Number(newNavSol);
    if (!Number.isFinite(navNum) || navNum < 0) {
      throw new Error('INVALID_REANCHOR_NAV_SOL');
    }
    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const utcDay = getUtcDayKey(nowMs);
    dailyState = {
      schemaVersion: 1,
      utcDay,
      dayStartNavSol: navNum,
      dayHighNavSol: navNum,
      lastNavSol: navNum,
      lastUpdatedAt: nowIso
    };
    await persistDailyState();
    return {ok: true, utcDay, reanchoredNavSol: navNum, updatedAt: nowIso, status: getStatus()};
  }

  function updateConfig(nextCaps = {}) {
    if (!nextCaps || typeof nextCaps !== 'object') return cfg;
    if (Number.isFinite(Number(nextCaps.maxTotalDeploySol)) && Number(nextCaps.maxTotalDeploySol) > 0) {
      cfg.maxTotalDeploySol = Number(nextCaps.maxTotalDeploySol);
    }
    if (Number.isFinite(Number(nextCaps.maxSolPerPosition)) && Number(nextCaps.maxSolPerPosition) > 0) {
      cfg.maxSolPerPosition = Number(nextCaps.maxSolPerPosition);
    }
    if (Number.isInteger(Number(nextCaps.maxConcurrentPositions)) && Number(nextCaps.maxConcurrentPositions) >= 1) {
      cfg.maxConcurrentPositions = Number(nextCaps.maxConcurrentPositions);
    }
    if (Number.isFinite(Number(nextCaps.maxDailyDrawdownPct)) && Number(nextCaps.maxDailyDrawdownPct) > 0 && Number(nextCaps.maxDailyDrawdownPct) <= 100) {
      cfg.maxDailyDrawdownPct = Number(nextCaps.maxDailyDrawdownPct);
    }
    if (Number.isInteger(Number(nextCaps.maxConsecutiveTxFailures)) && Number(nextCaps.maxConsecutiveTxFailures) >= 1) {
      cfg.maxConsecutiveTxFailures = Number(nextCaps.maxConsecutiveTxFailures);
    }
    if (Number.isFinite(Number(nextCaps.maxRpcDisconnectMs)) && Number(nextCaps.maxRpcDisconnectMs) >= 1000) {
      cfg.maxRpcDisconnectMs = Number(nextCaps.maxRpcDisconnectMs);
    }
    return cfg;
  }

  function getStatus() {
    const refNav = Math.max(Number(dailyState.dayStartNavSol) || 0, Number(dailyState.dayHighNavSol) || 0);
    const curNav = Number(dailyState.lastNavSol);
    const computedDdPct = (refNav > 0 && Number.isFinite(curNav) && curNav >= 0)
      ? Math.max(0, ((refNav - curNav) / refNav) * 100)
      : (Number.isFinite(Number(killSwitchInfo?.drawdownPct)) ? Math.max(0, Number(killSwitchInfo.drawdownPct)) : 0);
    return {
      config: cfg,
      initialized,
      statePath: resolvedStatePath,
      killSwitchPath: resolvedKillSwitchPath,
      killSwitchActive,
      killSwitchReason,
      killSwitchInfo,
      dailyState: {...dailyState},
      dailyDrawdownPct: Number(computedDdPct.toFixed(4)),
      maxDailyDrawdownPct: cfg.maxDailyDrawdownPct,
      maxConsecutiveTxFailures: cfg.maxConsecutiveTxFailures,
      consecutiveTxFailures,
      txFailurePaused,
      rpcDisconnectPaused,
      lastHealthyRpcAt,
      rpcDisconnectedSince,
      openPaused: killSwitchActive || txFailurePaused || rpcDisconnectPaused
    };
  }

  return {
    config: cfg,
    statePath: resolvedStatePath,
    killSwitchPath: resolvedKillSwitchPath,
    init,
    updateConfig,
    evaluateDailyDrawdown,
    triggerKillSwitch,
    retryKillSwitchFlatten,
    resetCircuitBreakers,
    reanchorDailyNav,
    canOpenPosition,
    computeSafeAllocSol,
    canExecuteEmergencyClose,
    recordTxFailure,
    recordTxSuccess,
    recordRpcHealthy,
    recordRpcFailure,
    checkRpcHealth,
    isKillSwitchActive: () => killSwitchActive,
    getStatus
  };
}
