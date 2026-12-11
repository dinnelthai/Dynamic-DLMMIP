// Bounded JSONL event/trade logger & atomic checkpoint persistence
import { appendFile, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const round = (n, d = 6) => Number((n || 0).toFixed(d))

export function createAutopilotLogger({ dataDir }) {
  const dir = join(dataDir, 'autopilot')
  const [evP, trP, cpP] = ['events.jsonl', 'trades.jsonl', 'checkpoint.json'].map(f => join(dir, f))
  const [errs, sizes] = [new Map(), new Map()]
  let [init, chain, seq] = [false, Promise.resolve(), 0]
  const mutex = fn => (chain = chain.then(fn, fn).catch(() => {}))
  const mkDir = async () => {
    if (init) return
    await mkdir(dir, { recursive: true, mode: 0o700 })
    init = true
  }
  const getSz = async p => (sizes.has(p) ? sizes.get(p)
    : sizes.set(p, await stat(p).then(s => s.size, () => 0)).get(p))

  function recordError(code, samplePool = null, detail = null) {
    const [k, now] = [String(code || 'UNKNOWN_ERROR').slice(0, 120), new Date().toISOString()]
    const cur = errs.get(k)
    if (cur) {
      return Object.assign(cur, { count: cur.count + 1, lastAt: now, samplePool: samplePool || cur.samplePool })
    }
    if (errs.size >= 128) errs.delete(errs.keys().next().value)
    errs.set(k, { count: 1, firstAt: now, lastAt: now, samplePool, detail })
  }
  const append = (p, o) => {
    const line = `${JSON.stringify({ ts: new Date().toISOString(), epochMs: Date.now(), ...o })}\n`
    const nb = Buffer.byteLength(line)
    void mutex(async () => {
      await mkDir()
      let sz = await getSz(p)
      if (sz > 0 && sz + nb > 20 * 1024 * 1024) {
        sz = await rename(p, p.replace('.jsonl', '.prev.jsonl')).then(() => 0, () => sz)
      }
      await appendFile(p, line, { encoding: 'utf8', mode: 0o600 })
      sizes.set(p, sz + nb)
    })
  }
  const logEvent = (t, p = {}) => {
    if (t.endsWith('_ERR') || t === 'ERROR' || p.error) recordError(p.error || t, p.pool)
    append(evP, { type: t, ...p })
  }
  const saveCheckpoint = snap => mutex(async () => {
    await mkDir()
    const tmp = `${cpP}.tmp-${process.pid}-${++seq}`
    const body = JSON.stringify({
      schemaVersion: 3, savedAt: new Date().toISOString(), savedEpochMs: Date.now(),
      errorBreakdown: Object.fromEntries(errs), ...snap,
    }, null, 2)
    try {
      await writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 })
      await rename(tmp, cpP)
    } catch (e) {
      await unlink(tmp).catch(() => {})
      throw e
    }
  })
  async function loadCheckpoint() {
    try {
      const p = JSON.parse(await readFile(cpP, 'utf8'))
      if (p?.schemaVersion === 3 && p?.accountingStandard === 'SOL') {
        Object.entries(p.errorBreakdown ?? {}).forEach(([k, v]) => errs.set(k, v))
        return p
      }
    } catch {}
    return null
  }
  async function tailJsonl(fp, max = 800) {
    let fh = null
    try {
      fh = await open(fp, 'r')
      const { size } = await fh.stat()
      if (size <= 0) return { totalLinesInFile: 0, returnedLines: 0, records: [] }
      const off = Math.max(0, size - 512 * 1024)
      const buf = Buffer.allocUnsafe(size - off)
      const txt = buf.subarray(0, (await fh.read(buf, 0, size - off, off)).bytesRead).toString('utf8')
      const raw = off > 0 ? (txt.includes('\n') ? txt.slice(txt.indexOf('\n') + 1) : '') : txt
      const lines = raw.trim().split('\n').filter(Boolean)
      const records = lines.slice(-max).flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } })
      return { totalLinesInFile: lines.length, returnedLines: records.length, truncatedWindow: off > 0, records }
    } catch { return { totalLinesInFile: 0, returnedLines: 0, records: [] } } finally { await fh?.close().catch(() => {}) }
  }
  async function buildDiagnosticDump(lp) {
    await chain
    const [eventJournal, tradeLedger] = await Promise.all([tailJsonl(evP, 1000), tailJsonl(trP, 500)])
    const [closed, fz] = [lp.closedBotHistory ?? [], (lp.strategies ?? []).filter(s => s.controlGroupFrozen)]
    const [wins, fzM] = [closed.filter(c => (c.realizedSol ?? 0) > 0).length,
      fz.length ? fz.reduce((a, s) => a + (s.netPnlPct || 0), 0) / fz.length : 0]
    return {
      dumpSchema: 'autoresearch-autopilot-dump-v2', accountingStandard: 'SOL',
      strategyVersion: lp.strategyVersion ?? 'v3.0-meme', exportedAt: new Date().toISOString(),
      startedAt: lp.startedAtIso ?? null, uptimeHours: lp.uptimeHours ?? 0, fidelityAudit: lp.fidelityMetrics ?? {},
      executiveSummary: {
        ...lp.summary, closedRoundTrips: closed.length, winCount: wins, lossCount: closed.length - wins,
        winRatePct: closed.length ? round((wins / closed.length) * 100, 3) : null,
        distinctErrorTypes: errs.size, totalErrorOccurrences: [...errs.values()].reduce((s, e) => s + e.count, 0),
      },
      threeStrategyComparison: (lp.strategies ?? []).map(s => {
        const fr = (s.totalSwapSlippageSol || 0) + (s.totalGasSimulatedSol || 0)
        return {
          id: s.id, name: s.name, controlGroupFrozen: Boolean(s.controlGroupFrozen),
          initialVaultSol: s.initialVaultSol, totalNavSol: round(s.totalNavSol), netPnlSol: round(s.netPnlSol),
          netPnlPct: round(s.netPnlPct, 3), alphaVsFrozenMeanPct: round((s.netPnlPct || 0) - fzM, 3),
          totalFeesEarnedSol: round(s.totalFeesEarnedSol), totalSwapSlippageSol: round(s.totalSwapSlippageSol),
          totalGasSimulatedSol: round(s.totalGasSimulatedSol), netFeeAfterFrictionSol: round(s.totalFeesEarnedSol - fr),
          feeCoverageRatio: fr > 1e-9 ? round(s.totalFeesEarnedSol / fr, 3) : null,
          maxDrawdownPct: round(s.maxDrawdownPct, 3), activeBotCount: s.activeBotCount,
          totalRebalances: s.totalRebalances, closedCount: s.closedCount,
          winRatePct: s.winRatePct != null ? round(s.winRatePct, 3) : null,
        }
      }),
      errorBreakdown: Object.fromEntries(errs), activeBots: lp.activeBots, closedBotHistory: closed,
      radarPools: lp.radarPools, portfolioCurve: lp.portfolioCurve, tradeLedger, eventJournal,
    }
  }
  const readRawEventsJsonl = async () => {
    await chain
    const r = (await tailJsonl(evP, 5000)).records
    return r.length ? `${r.map(x => JSON.stringify(x)).join('\n')}\n` : ''
  }
  return {
    logEvent, logTrade: r => append(trP, r), recordError, saveCheckpoint, loadCheckpoint,
    buildDiagnosticDump, readRawEventsJsonl, flush: () => chain,
  }
}
