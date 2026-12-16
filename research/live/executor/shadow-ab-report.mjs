#!/usr/bin/env node
/**
 * Pre-registered evaluation report: shadow A/B arms vs live ledger since the evaluation start.
 * Usage: node research/live/executor/shadow-ab-report.mjs [--data-dir data/shadow-ab] [--live-data-dir data/live-executor] [--since ISO]
 */
import {readFile} from 'node:fs/promises';
import {join, resolve, dirname} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const EVAL_START_ISO = '2026-12-16T05:45:38Z';

async function readJsonl(path) {
  try {
    return (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l));
  } catch {
    return [];
  }
}

// Exact two-sided 95% Student-t critical values t_{0.975, df} for df = n - 1.
const T_975_BY_DF = [
  null, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228,
  2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086,
  2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042
];
export function tCrit95(n) {
  const df = Math.trunc(Number(n)) - 1;
  if (!(df >= 1)) return null;
  if (df < T_975_BY_DF.length) return T_975_BY_DF[df];
  if (df >= 120) return 1.98;
  if (df >= 60) return 2.0;
  return 2.042;
}

const isValidTripRow = r =>
  r != null &&
  r.realizedPnlSol !== null &&
  r.realizedPnlSol !== undefined &&
  r.allocatedSol !== null &&
  r.allocatedSol !== undefined &&
  Number.isFinite(Number(r.realizedPnlSol)) &&
  Number.isFinite(Number(r.allocatedSol)) &&
  Number(r.allocatedSol) > 0;

export function summarizeTrips(rows, {holdKey = 'holdDurationMs', wallClockDays = null, capitalSol = null} = {}) {
  const trips = rows.filter(isValidTripRow);
  const n = trips.length;
  const pnl = trips.reduce((s, r) => s + Number(r.realizedPnlSol), 0);
  const capDays = trips.reduce((s, r) => s + (Number(r[holdKey]) || 0) / 86_400_000 * Number(r.allocatedSol), 0);
  const effWallDays = wallClockDays != null && Number.isFinite(Number(wallClockDays)) && Number(wallClockDays) > 0
    ? Number(wallClockDays)
    : null;
  const effCapSol = capitalSol != null && Number.isFinite(Number(capitalSol)) && Number(capitalSol) > 0
    ? Number(capitalSol)
    : null;
  const utilizationPct = effWallDays != null && effCapSol != null
    ? (capDays / (effWallDays * effCapSol)) * 100
    : null;
  const tripsPerDay = effWallDays != null ? n / effWallDays : null;
  const bps = trips.map(r => (Number(r.realizedPnlSol) / Number(r.allocatedSol)) * 1e4);
  const mean = n ? bps.reduce((s, x) => s + x, 0) / n : null;
  const sd = n > 1 ? Math.sqrt(bps.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) : null;
  const se = sd != null ? sd / Math.sqrt(n) : null;
  const tCrit = tCrit95(n);
  const inR = trips.filter(r => Number(r.inRangeTrackedSec) > 0);
  const inRangeShare = inR.length ? inR.reduce((s, r) => s + Number(r.inRangeSec), 0) / inR.reduce((s, r) => s + Number(r.inRangeTrackedSec), 0) : null;
  const byTrigger = {};
  const byPair = {};
  let harvestCount = 0;
  let stopLossCount = 0;
  let breakdownPnlSum = 0;
  let breakdownCount = 0;
  for (const r of trips) {
    const k = r.trigger || r.event;
    byTrigger[k] = byTrigger[k] || {n: 0, pnlSol: 0};
    byTrigger[k].n++;
    byTrigger[k].pnlSol += Number(r.realizedPnlSol);
    const p = r.pair || String(r.pool).slice(0, 6);
    byPair[p] = byPair[p] || {n: 0, pnlSol: 0};
    byPair[p].n++;
    byPair[p].pnlSol += Number(r.realizedPnlSol);
    if (r.event === 'HARVEST_BOUNCE_PURE_SOL') harvestCount++;
    if (r.event === 'STOP_LOSS_BREAKDOWN') {
      stopLossCount++;
      breakdownCount++;
      breakdownPnlSum += Number(r.realizedPnlSol);
    }
  }
  return {
    n,
    pnlSol: pnl,
    capitalDays: capDays,
    utilizationPct,
    tripsPerDay,
    pctPerDay: capDays > 0 ? (100 * pnl) / capDays : null,
    meanBps: mean,
    ci95Bps: se != null && tCrit != null ? [mean - tCrit * se, mean + tCrit * se] : null,
    inRangeShare,
    feeSol: trips.reduce((s, r) => s + (Number(r.feeXSol) || 0) + (Number(r.feeYSol) || 0), 0),
    swapCostSol: trips.reduce((s, r) => s + (Number(r.swapCostSol) || 0), 0),
    harvestCount,
    stopLossCount,
    harvestToStopLossRatio: stopLossCount > 0 ? harvestCount / stopLossCount : null,
    meanBreakdownPnlSol: breakdownCount > 0 ? breakdownPnlSum / breakdownCount : null,
    byTrigger,
    byPair
  };
}

/** Paired daily PnL difference (rowsA - rowsB) grouped by UTC calendar day, with t-distribution 95% CI. */
export function computePairedDailyDiff(rowsA, rowsB) {
  const byDayA = new Map();
  const byDayB = new Map();
  const days = new Set();
  for (const r of rowsA.filter(isValidTripRow)) {
    const day = typeof r.ts === 'string' ? r.ts.slice(0, 10) : null;
    if (!day) continue;
    days.add(day);
    byDayA.set(day, (byDayA.get(day) || 0) + Number(r.realizedPnlSol));
  }
  for (const r of rowsB.filter(isValidTripRow)) {
    const day = typeof r.ts === 'string' ? r.ts.slice(0, 10) : null;
    if (!day) continue;
    days.add(day);
    byDayB.set(day, (byDayB.get(day) || 0) + Number(r.realizedPnlSol));
  }
  const sortedDays = [...days].sort();
  const byDay = sortedDays.map(day => {
    const aSol = byDayA.get(day) || 0;
    const bSol = byDayB.get(day) || 0;
    return {day, aSol, bSol, diffSol: aSol - bSol};
  });
  const n = byDay.length;
  const totalDiffSol = byDay.reduce((s, d) => s + d.diffSol, 0);
  const meanDiffSol = n > 0 ? totalDiffSol / n : null;
  const sd = n > 1 ? Math.sqrt(byDay.reduce((s, d) => s + (d.diffSol - meanDiffSol) ** 2, 0) / (n - 1)) : null;
  const se = sd != null ? sd / Math.sqrt(n) : null;
  const tCrit = tCrit95(n);
  return {
    days: n,
    totalDiffSol,
    meanDiffSol,
    ci95DiffSol: se != null && tCrit != null ? [meanDiffSol - tCrit * se, meanDiffSol + tCrit * se] : null,
    byDay
  };
}

function fmt(s) {
  if (!s.n) return '  (no completed trips yet)';
  const ci = s.ci95Bps ? `[${s.ci95Bps[0].toFixed(1)}, ${s.ci95Bps[1].toFixed(1)}]` : 'n/a';
  const ratio = s.harvestToStopLossRatio != null ? `${s.harvestToStopLossRatio.toFixed(2)} (${s.harvestCount}/${s.stopLossCount})` : `${s.harvestCount}/${s.stopLossCount}`;
  const slAvg = s.meanBreakdownPnlSol != null ? `${s.meanBreakdownPnlSol >= 0 ? '+' : ''}${s.meanBreakdownPnlSol.toFixed(5)} SOL` : 'n/a';
  const utilStr = s.utilizationPct != null ? `${s.utilizationPct.toFixed(1)}%` : 'n/a';
  const tpdStr = s.tripsPerDay != null ? `${s.tripsPerDay.toFixed(2)}/d` : 'n/a';
  const lines = [
    `  trips=${s.n} (${tpdStr})  pnl=${s.pnlSol >= 0 ? '+' : ''}${s.pnlSol.toFixed(5)} SOL  capitalDays=${s.capitalDays.toFixed(2)}  util=${utilStr}  return=${s.pctPerDay?.toFixed(3)}%/d`,
    `  per-trip mean=${s.meanBps.toFixed(1)} bps  95%CI=${ci}  inRangeShare=${s.inRangeShare != null ? (100 * s.inRangeShare).toFixed(1) + '%' : 'n/a'}  fees=${s.feeSol.toFixed(5)}  swapCost=${s.swapCostSol.toFixed(5)}`,
    `  harvest/SL=${ratio}  meanBreakdownPnl=${slAvg}`,
    `  by trigger: ${Object.entries(s.byTrigger).map(([k, v]) => `${k}=${v.n}/${v.pnlSol >= 0 ? '+' : ''}${v.pnlSol.toFixed(4)}`).join('  ')}`,
    `  by pair:    ${Object.entries(s.byPair).sort((a, b) => b[1].n - a[1].n).map(([k, v]) => `${k}=${v.n}/${v.pnlSol >= 0 ? '+' : ''}${v.pnlSol.toFixed(4)}`).join('  ')}`
  ];
  return lines.join('\n');
}

export async function buildReport({dataDir, liveDataDir, since = EVAL_START_ISO, nowMs = Date.now(), defaultCapitalSol = 5}) {
  const sinceMs = Date.parse(since);
  let meta = null;
  try {
    meta = JSON.parse(await readFile(join(dataDir, 'meta.json'), 'utf8'));
  } catch {
    meta = null;
  }
  const shadowStartedMs = meta?.startedAt ? Date.parse(meta.startedAt) : NaN;
  const armStartMs = Number.isFinite(shadowStartedMs)
    ? (Number.isFinite(sinceMs) ? Math.max(sinceMs, shadowStartedMs) : shadowStartedMs)
    : sinceMs;
  const armWallClockDays = Number.isFinite(armStartMs) && nowMs > armStartMs ? (nowMs - armStartMs) / 86_400_000 : null;
  const liveWallClockDays = Number.isFinite(sinceMs) && nowMs > sinceMs ? (nowMs - sinceMs) / 86_400_000 : null;
  const armMetas = Array.isArray(meta?.arms) ? meta.arms : [];
  const armNames = armMetas.length ? armMetas.map(a => a.name) : ['CONTROL_PRE_DD90EB3', 'TREATMENT_DD90EB3'];
  const arms = {};
  const armRows = {};
  for (const name of armNames) {
    const rows = (await readJsonl(join(dataDir, name, 'ledger.jsonl'))).filter(r => Date.parse(r.ts) >= sinceMs);
    armRows[name] = rows;
    const armMeta = armMetas.find(a => a.name === name);
    const metaCap = Number(armMeta?.risk?.capitalSol ?? armMeta?.capitalSol);
    const capitalSol = Number.isFinite(metaCap) && metaCap > 0 ? metaCap : defaultCapitalSol;
    arms[name] = summarizeTrips(rows, {wallClockDays: armWallClockDays, capitalSol});
  }
  const liveRows = liveDataDir
    ? (await readJsonl(join(liveDataDir, 'realized-ledger.jsonl')))
      .filter(r => r.dryRun === false && Date.parse(r.ts) >= sinceMs && isValidTripRow(r))
    : [];
  const live = summarizeTrips(liveRows, {wallClockDays: liveWallClockDays, capitalSol: defaultCapitalSol});
  const pairedDailyDiff = (armRows.TREATMENT_DD90EB3 && armRows.CONTROL_PRE_DD90EB3)
    ? computePairedDailyDiff(armRows.TREATMENT_DD90EB3, armRows.CONTROL_PRE_DD90EB3)
    : null;
  return {since, shadowStartedAt: meta?.startedAt ?? null, arms, live, pairedDailyDiff};
}

async function main() {
  const {values} = parseArgs({options: {'data-dir': {type: 'string'}, 'live-data-dir': {type: 'string'}, since: {type: 'string'}, json: {type: 'boolean'}}});
  const rep = await buildReport({
    dataDir: values['data-dir'] || join(REPO_ROOT, 'data', 'shadow-ab'),
    liveDataDir: values['live-data-dir'] || join(REPO_ROOT, 'data', 'live-executor'),
    since: values.since || EVAL_START_ISO
  });
  if (values.json) {
    console.log(JSON.stringify(rep, null, 2));
    return;
  }
  const days = (Date.now() - Date.parse(rep.since)) / 86_400_000;
  console.log(`Pre-registered evaluation since ${rep.since} (${days.toFixed(2)} days elapsed; shadow started ${rep.shadowStartedAt ?? 'n/a'})`);
  console.log(`\nLIVE (dd90eb3):\n${fmt(rep.live)}`);
  for (const [name, s] of Object.entries(rep.arms)) console.log(`\nSHADOW ${name}:\n${fmt(s)}`);
  if (rep.pairedDailyDiff && rep.pairedDailyDiff.days > 0) {
    const pd = rep.pairedDailyDiff;
    const ci = pd.ci95DiffSol ? `[${pd.ci95DiffSol[0].toFixed(5)}, ${pd.ci95DiffSol[1].toFixed(5)}]` : 'n/a (need >=2 days)';
    console.log(`\nPAIRED DAILY DIFF (TREATMENT - CONTROL): days=${pd.days}  total=${pd.totalDiffSol >= 0 ? '+' : ''}${pd.totalDiffSol.toFixed(5)} SOL  mean/d=${pd.meanDiffSol >= 0 ? '+' : ''}${pd.meanDiffSol.toFixed(5)} SOL  95%CI=${ci}`);
  }
  const gate = rep.live.n >= 110 && days >= 7;
  console.log(`\nD7 gate reached: ${gate ? 'YES' : 'NO'} (need >=7 days and >=110 live trips; have ${days.toFixed(1)}d / ${rep.live.n})`);
  if (rep.live.n >= 200 && rep.live.ci95Bps && rep.live.ci95Bps[1] < 0) {
    console.log('STOP RULE TRIGGERED: >=200 live trips and per-trip 95% CI upper bound < 0 -> pause live per pre-registration.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(`[shadow-ab-report] FAILED: ${err?.message || err}`);
    process.exitCode = 1;
  });
}
