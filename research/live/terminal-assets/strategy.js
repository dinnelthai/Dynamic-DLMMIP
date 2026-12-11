const resetDraft = () => (report?.terminalBinding && clearReport(), draft = null, $('export').disabled = true);
const rows = () => fillTable('families', families, (n) => ((f, r) => ((tr) => (btnCell(tr, r?.feasible ? '查看'
  : '无', !r?.feasible, () => (select(r), rows())), tr))(rowOf([names[n], f ? `${f.feasible}/${f.total}` : '—'])))(
  report?.planPreview?.families?.find((x) => x.family === n),
  report?.planPreview?.families?.find((x) => x.family === n)?.best));
const select = (r) => (selected = r, put('viewed', r ? names[r.family] : '—'), fillTable('binRows',
  (r?.allocation?.bins ?? []).slice(0, 101), (b) => [b.binId, fmt(b.sol), fmt(b.meme)], 3));
const clearReport = () => (report = selected = null, $('clearArchive').disabled = true, select(null), rows());
const renderReport = (r, s) => (check(r?.pool === target && r.schemaVersion === 1, '不符'), report = r,
  $('clearArchive').disabled = false, put('reportSource', s), rows(), r.planPreview?.selected && select(
    r.planPreview.selected));
on('poolForm', 'submit', (e) => (e.preventDefault(), ((v) => addr(v) && (v !== target && (target = v, clearReport(),
  resetDraft(), $('file').value = ''), put('poolStatus', '已记录')))($('pool').value.trim())));
on('pool', 'input', () => $('pool').value.trim() !== target && (target = '', clearReport(), resetDraft()));
on('entry', 'change', () => ($('meme').disabled = $('entry').value === 'sol')), on('request', 'input', resetDraft);
on('request', 'submit', (e) => (e.preventDefault(), e.submitter?.id === 'generatePlan' ? (draft && canAnalyze()
  && runScopedPost({ btn: 'generatePlan', status: 'generateStatus', url: '/api/terminal/plans', body: { draft,
    marketSlot: S.mkt.slot, marketRawHash: S.mkt.rawHash, reviewHash: S.rev.reviewHash },
  onOk: (r) => renderReport(r, 'service') })) : target && (draft = { schemaVersion: 1, pool: target,
  entry: $('entry').value, solHuman: num('sol'), memeHuman: num('meme'), goal: $('goal').value,
  horizonSeconds: num('horizon') * 60 }, $('export').disabled = false)));
on('export', 'click', () => draft && dlFile('lp-ux-draft.json', JSON.stringify(draft, null, 2)));
bindFiles([['file', 'clearArchive', 'importStatus', 8e6, ({ terminalBinding: _b, reviewId: _r, ...a }) =>
  renderReport(a, 'archive'), clearReport]]);
