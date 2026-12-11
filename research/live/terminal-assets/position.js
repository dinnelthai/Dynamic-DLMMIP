const renderManageRows = () => fillTable('manageRows', posActions, (t) => ((rs) => ((best, tr) => (btnCell(tr,
  best ? '查看' : '无', !best, () => (managementSelected = best, renderManageRows())), tr))(rs.filter((x) =>
  x.feasible).sort((a, b) => b.score - a.score)[0], rowOf([actionNames[t], String(rs.length)])))(
  (positions.get(positionSelected)?.management?.managementPreview?.candidates ?? []).filter((x) =>
    x.action.type === t)));
function renderPosition() {
  put('positionCount', String(positions.size));
  fillTable('positionRows', [...positions.entries()], ([id, o]) => ((p) => ((tr) => (btnCell(tr, '查看', false,
    () => positionSelected !== id && (positionGeneration++, positionSelected = id, managementSelected = null,
      renderPosition())), tr))(rowOf([short(id), o.source, p.slot, `${p.lowerBinId}..${p.upperBinId}`])))(
    o.snapshot), 5);
  const o = positions.get(positionSelected), p = o?.snapshot, ps = JSON.stringify([positionSelected, p?.owner ?? null]);
  $('positionPerformance').disabled = !p, renderManageRows(), renderMonitorSelection();
  perfPositionScope !== ps ? (perfPositionScope = ps, S.perf = null, $('performanceSeriesView').hidden = true,
    clearEls(['performanceWindowFields', 'performanceSeriesRows'])) : S.perf && renderPerfWindow();
}
const resetPositions = () => (S.life = S.perf = null, S.mon.clear(), renderMonitorRows(), positionGeneration++,
  positions.clear(), positionSelected = managementSelected = null, renderPosition());
const renderMonitorRows = () => fillTable('monitorRows', [...S.mon.entries()], ([id, x]) => [short(id),
  reasonText(x.reason), manageReady(x, positions.get(id)) ? '匹配' : '未就绪'], 3);
const renderMonitorSelection = () => ((x, o) => ((ready) => ($('manageGateDot').dataset.ready = String(ready),
  $('evaluatePosition').disabled = !ready || !!S.busy.mgmt))(manageReady(x, o)))(
  S.mon.get(positionSelected), positions.get(positionSelected));
const applyMonitoring = (rows) => (S.mon = new Map((Array.isArray(rows) ? rows : []).filter((x) => addr(x?.position)
  && ['BLOCKED', 'CAPTURED_UNVERIFIED'].includes(x.status)).map((x) => [x.position, { ...x, rangeExpiresAt:
  x.commonMarketCapture ? Math.min(x.expiresAt, S.mkt?.expiresAt ?? 0) : 0 }])), renderMonitorRows(),
renderMonitorSelection());
const clearWalletPositions = ({ preserveAccounting = false } = {}) => (!preserveAccounting && (accountingGeneration++,
  $('positionAccountingFields').replaceChildren()), S.gen.pr = (S.gen.pr || 0) + 1, S.wIdx = null,
$('walletPositionRows').replaceChildren());
on('clearPositions', 'click', resetPositions);
