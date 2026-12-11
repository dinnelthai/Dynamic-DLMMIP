const updatePlanButton = () => ($('generatePlan').disabled = !!S.busy.plan || !!S.busy.mgmt || !canAnalyze());
const applyServiceMarket = (m, g = null) => (!m || m.display?.kind !== 'POOL_OBSERVATION_ONLY' || m.expiresAt
  <= Date.now() ? $('actualBinRows').replaceChildren() : fillTable('actualBinRows', m.display.rows, (b) =>
  [b.binId, fmt(b.priceSolPerMeme)]), S.rev = g, archiveExpiredReport(m, g), S.mkt = m,
$('reviewDot').dataset.ready = String(canAnalyze()), updatePlanButton());
const clearSrvPos = () => ([...S.srvPos].forEach((i) => positions.get(i)?.source === 'service' && positions.delete(i)),
  S.srvPos.clear(), !positions.has(positionSelected) && (positionSelected = positions.keys().next().value ?? null),
  renderPosition());
async function refreshService({ initial = false } = {}) {
  if (S.busy.ref) return;
  const g = S.gen.ref = (S.gen.ref || 0) + 1, sc = target, ep = poolEpoch;
  S.busy.ref = true;
  try { const x = await apiJson(() => terminalGet('/api/terminal/state', sc, 10000));
    if (g !== S.gen.ref || !sameScope(ep, sc, poolEpoch, target)) return;
    check(addr(x.pool) && !x.decisionReady && !x.executionReady, '不符'), S.srvPool = x.pool;
    if (initial && !target && !$('pool').value) $('pool').value = x.pool, $('poolForm').requestSubmit();
    if (target !== x.pool) return applyServiceMarket(null), applyMonitoring([]), clearSrvPos();
    const m = x.status === 'CAPTURED_UNVERIFIED' && hash(x.market?.rawHash) && x.market.expiresAt > Date.now()
      ? x.market : null;
    applyServiceMarket(m, x.reviewGate), (x.positions ?? []).forEach((p) => p?.pool === target && addr(p.position)
      && (positions.set(p.position, { snapshot: p, management: null, source: 'service' }), S.srvPos.add(p.position)));
    applyMonitoring(x.monitoring ?? []), renderPosition();
  } catch { g === S.gen.ref && sameScope(ep, sc, poolEpoch, target) && (applyServiceMarket(null), clearSrvPos()); }
  finally { S.busy.ref = false, updatePlanButton(); }
}
const handleTargetChange = () => target !== S.prev && (clearPaperReport(), renderAutoPaper(null),
  clearWalletPositions(), S.prev = target, poolEpoch++, S.chart = null, resetPositions(), applyServiceMarket(null),
  S.srvPos.clear(), closeResearchReview());
on('poolForm', 'submit', () => (handleTargetChange(), target && target === $('pool').value.trim() && refreshService()));
on('pool', 'input', handleTargetChange), on('request', 'input', updatePlanButton);
on('refreshState', 'click', () => refreshService());
