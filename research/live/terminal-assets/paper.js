const paperComparisons = new Map(), reportName = (m) => (m === 'NO_LP' ? 'HODL' : names[m] ?? m);
const renderAutoPaper = (r) => (S.pAuto = r, $('paperAutoPause').disabled = !r?.running, $('paperAutoStart').disabled =
  !!r?.running, put('paperLiveState', r?.status ?? '等待'), fillTable('paperAutoRows', r?.rows ?? [], (x) =>
  [reportName(x.mode), x.status]));
const refreshPaperAuto = () => (S.pAuto && S.pAuto.pool !== target && renderAutoPaper(null), !S.busy.pa && target
  && ((p, g) => (S.busy.pa = true, apiJson(() => terminalGet('/api/terminal/paper-status', p)).then((r) => g
    === S.gen.pa && p === target && renderAutoPaper(r), () => {}).finally(() => (S.busy.pa = false))))(
    target, S.gen.pa = (S.gen.pa || 0) + 1));
const clearPaperReport = () => (S.gen.rep = (S.gen.rep || 0) + 1, researchReport = null, $('paperReportId').value = '',
  $('paperReportContent').hidden = true, ['paperCompareAdd', 'paperReportJSON', 'paperReportCSV'].forEach((id) =>
    ($(id).disabled = true)));
const validReportStrategies = (r) => Array.isArray(r.strategies) && (r.strategyScope === 'ADAPTIVE_ONLY'
  ? r.strategies.length === 1 && r.strategies[0]?.mode === 'adaptive' : r.strategies.length === 8);
const loadPaperResearchReport = (from) => !S.busy.rep && target && ((p, e, g) => (S.busy.rep = true, apiJson(() =>
  terminalPost('/api/terminal/paper-report', { pool: p, id: $('paperReportId').value.trim() || undefined, from },
    60000)).then((r) => g === S.gen.rep && sameScope(e, p, poolEpoch, target) && validReportStrategies(r)
  && (researchReport = r, $('paperReportContent').hidden = false, ['paperCompareAdd', 'paperReportJSON',
    'paperReportCSV'].forEach((i) => ($(i).disabled = false))), () => g === S.gen.rep && sameScope(e, p, poolEpoch,
  target) && clearPaperReport()).finally(() => (S.busy.rep = false))))(target, poolEpoch, S.gen.rep = (S.gen.rep || 0)
  + 1);
const pinPaperComparison = (r) => r && (paperComparisons.has(r.pool + ':' + r.id) || paperComparisons.size < 4)
  && (paperComparisons.set(r.pool + ':' + r.id, { ...r, decimalsY: r.decimalsY ?? 9 }), renderPaperComparisons());
const renderPaperComparisons = () => ((m, es) => (put('paperCompareStatus', `${es.length}/4`),
  fillTable('paperCompareRows', es, ([k, r]) => ((tr) => (btnCell(tr, '移除', false, () => (paperComparisons.delete(k),
    renderPaperComparisons())), tr))(rowOf([`${short(r.pool)}/${r.id}`, fmt(r.strategies.find((x) => x.mode === m)
    ?.endpointComparison?.alphaBps)])))))(($('paperCompareMode').value || 'adaptive'), [...paperComparisons.entries()]);
onClicks([['paperReportLoad', () => loadPaperResearchReport()], ['paperCompareAdd', () => pinPaperComparison(
  researchReport)], ['paperCompareClear', () => (paperComparisons.clear(), renderPaperComparisons())]]);
on('paperCompareMode', 'change', renderPaperComparisons);
