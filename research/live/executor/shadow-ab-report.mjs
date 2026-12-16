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

const T_975 = n => (n >= 120 ? 1.98 : n >= 60 ? 2.0 : n >= 30 ? 2.04 : n >= 20 ? 2.09 : n >= 10 ? 2.23 : 2.78);

export function summarizeTrips(rows, {holdKey = 'holdDurationMs'} = {}) {
  const trips = rows.filter(r => Number.isFinite(Number(r.realizedPnlSol)) && Number(r.allocatedSol) > 0);
  const n = trips.length;
  const pnl = trips.reduce((s, r) => s + Number(r.realizedPnlSol), 0);
  const capDays = trips.reduce((s, r) => s + (Number(r[holdKey]) || 0) / 86_400_000 * Number(r.allocatedSol), 0);
  const bps = trips.map(r => (Number(r.realizedPnlSol) / Number(r.allocatedSol)) * 1e4);
  const mean = n ? bps.reduce((s, x) => s + x, 0) / n : null;
  const sd = n > 1 ? Math.sqrt(bps.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) : null;
  const se = sd != null ? sd / Math.sqrt(n) : null;
  const inR = trips.filter(r => Number(r.inRangeTrackedSec) > 0);
  const inRangeShare = inR.length ? inR.reduce((s, r) => s + Number(r.inRangeSec), 0) / inR.reduce((s, r) => s + Number(r.inRangeTrackedSec), 0) : null;
  const byTrigger = {};
  const byPair = {};
  for (const r of trips) {
    const k = r.trigger || r.event;
    byTrigger[k] = byTrigger[k] || {n: 0, pnlSol: 0};
    byTrigger[k].n++;
    byTrigger[k].pnlSol += Number(r.realizedPnlSol);
    const p = r.pair || String(r.pool).slice(0, 6);
    byPair[p] = byPair[p] || {n: 0, pnlSol: 0};
    byPair[p].n++;
    byPair[p].pnlSol += Number(r.realizedPnlSol);
  }
  return {
    n,
    pnlSol: pnl,
    capitalDays: capDays,
    pctPerDay: capDays > 0 ? (100 * pnl) / capDays : null,
    meanBps: mean,
    ci95Bps: se != null ? [mean - T_975(n) * se, mean + T_975(n) * se] : null,
    inRangeShare,
    feeSol: trips.reduce((s, r) => s + (Number(r.feeXSol) || 0) + (Number(r.feeYSol) || 0), 0),
    swapCostSol: trips.reduce((s, r) => s + (Number(r.swapCostSol) || 0), 0),
    byTrigger,
    byPair
  };
}

function fmt(s) {
  if (!s.n) return '  (no completed trips yet)';
  const ci = s.ci95Bps ? `[${s.ci95Bps[0].toFixed(1)}, ${s.ci95Bps[1].toFixed(1)}]` : 'n/a';
  const lines = [
    `  trips=${s.n}  pnl=${s.pnlSol >= 0 ? '+' : ''}${s.pnlSol.toFixed(5)} SOL  capitalDays=${s.capitalDays.toFixed(2)}  return=${s.pctPerDay?.toFixed(3)}%/d`,
    `  per-trip mean=${s.meanBps.toFixed(1)} bps  95%CI=${ci}  inRangeShare=${s.inRangeShare != null ? (100 * s.inRangeShare).toFixed(1) + '%' : 'n/a'}  fees=${s.feeSol.toFixed(5)}  swapCost=${s.swapCostSol.toFixed(5)}`,
    `  by trigger: ${Object.entries(s.byTrigger).map(([k, v]) => `${k}=${v.n}/${v.pnlSol >= 0 ? '+' : ''}${v.pnlSol.toFixed(4)}`).join('  ')}`,
    `  by pair:    ${Object.entries(s.byPair).sort((a, b) => b[1].n - a[1].n).map(([k, v]) => `${k}=${v.n}/${v.pnlSol >= 0 ? '+' : ''}${v.pnlSol.toFixed(4)}`).join('  ')}`
  ];
  return lines.join('\n');
}

export async function buildReport({dataDir, liveDataDir, since = EVAL_START_ISO}) {
  const sinceMs = Date.parse(since);
  let meta = null;
  try {
    meta = JSON.parse(await readFile(join(dataDir, 'meta.json'), 'utf8'));
  } catch {
    meta = null;
  }
  const armNames = meta?.arms?.map(a => a.name) ?? ['CONTROL_PRE_DD90EB3', 'TREATMENT_DD90EB3'];
  const arms = {};
  for (const name of armNames) {
    const rows = (await readJsonl(join(dataDir, name, 'ledger.jsonl'))).filter(r => Date.parse(r.ts) >= sinceMs);
    arms[name] = summarizeTrips(rows);
  }
  const liveRows = (await readJsonl(join(liveDataDir, 'realized-ledger.jsonl')))
    .filter(r => r.dryRun === false && Date.parse(r.ts) >= sinceMs && Number.isFinite(Number(r.realizedPnlSol)));
  const live = summarizeTrips(liveRows);
  return {since, shadowStartedAt: meta?.startedAt ?? null, arms, live};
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
