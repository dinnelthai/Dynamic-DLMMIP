const renderShadow = () => (put('shadowWindows', S.shadow?.rows.length ?? '—'), fillTable('shadowRows', ['hodl',
  ...families.slice(1)], (m) => [names[m] ?? 'HODL', fmt(S.shadow?.summaries[$('shadowSplit').value]
  ?.find((v) => v.baseline === m)?.meanGroupDeltaSol)]));
const renderPerfWindow = () => (clearEls(['performanceWindowFields', 'performanceSeriesRows']),
  $('performanceSeriesView').hidden = true, ((r, p) => (!r || r.pool !== target || r.position !== positionSelected
    || p?.owner !== r.owner) ? put('performanceWindowStatus', '导入') : (fillDl('performanceWindowFields',
    r.metrics ?? {}), r.status === 'BOUNDED_SERIES_DIAGNOSTIC' && ($('performanceSeriesView').hidden = false,
    fillTable('performanceSeriesRows', r.points ?? [], (x) => [x.slot, x.nav, x.alpha]))))(
    S.perf, positions.get(positionSelected)?.snapshot));
on('shadowSplit', 'change', renderShadow), onAll('[data-page],[data-go]', 'click', () => S.page === 'performance'
  && renderPerfWindow());
bindFiles([['shadowFile', 'clearShadow', 'shadowStatus', 8e6, (r) => (S.shadow = r, renderShadow()),
  () => (S.shadow = null, renderShadow())], ['performanceWindowFile', 'clearPerformanceWindow',
  'performanceWindowStatus', 8e6, (r) => (S.perf = r, renderPerfWindow()), () => (S.perf = null, renderPerfWindow())]]);
