const walletKey = (p) => ((k) => addr(k) ? k : null)(p?.publicKey?.toBase58?.());
const closeResearchReview = () => (S.gen.rev = (S.gen.rev || 0) + 1, S.actRev = null, S.revOk = false, S.revExp = 0,
  $('reviewDialog').open && $('reviewDialog').close());
const setWallet = (v) => (S.wallet !== v && (clearWalletPositions(), S.gen.w = (S.gen.w || 0) + 1,
  closeResearchReview()), S.wallet = v, put('walletIdentity', v ? short(v) : '未连钱包'), updateReviewButtons());
const reviewSelection = (m) => !S.wallet || !S.mkt ? null : m === 'plans' ? ((b, i) => b && report?.reviewId
  && selected?.feasible && i >= 0 && canAnalyze() && b.expiresAt > Date.now() && b.marketSlot === S.mkt.slot
  && b.marketRawHash === S.mkt.rawHash && b.reviewHash === S.rev?.reviewHash ? { report, row: selected, rowIndex: i,
    wallet: S.wallet, mode: m } : null)(report?.terminalBinding, report?.planPreview?.families?.findIndex((f) =>
  f.best === selected)) : ((o, r, i) => r?.reviewId && o.snapshot.owner === S.wallet && managementSelected?.feasible
  && i >= 0 && matchesManagementBinding(r.terminalBinding, S.mon.get(positionSelected), o, S.mkt) ? { report: r,
    row: managementSelected, rowIndex: i, wallet: S.wallet, mode: m } : null)(positions.get(positionSelected),
  positions.get(positionSelected)?.management, positions.get(positionSelected)?.management?.managementPreview
    ?.candidates?.indexOf(managementSelected));
const updateReviewButtons = () => ($('reviewPlan').disabled = !reviewSelection('plans'),
  $('reviewManagement').disabled = !reviewSelection('management'), S.actRev && ((S.revOk && S.revExp <= Date.now())
  || !reviewSelection(S.actRev.mode)) && closeResearchReview());
const matchesReviewResponse = (r, c) => ((b, m) => r.reviewId === c.report.reviewId && r.mode === c.mode && r.rowIndex
  === c.rowIndex && r.pool === target && r.wallet === c.wallet && r.requestHash === b.requestHash && r.marketSlot
  === b.marketSlot && r.marketRawHash === b.marketRawHash && r.reviewHash === b.reviewHash && r.position === (m
  ? b.position : null) && r.policyHash === (m ? b.policyHash : null) && r.positionSlot === (m ? b.positionSlot : null)
  && r.positionRawHash === (m ? b.positionRawHash : null) && isInt(r.expiresAt, Date.now() + 1, b.expiresAt))(
  c.report.terminalBinding, c.mode === 'management');
const openResearchReview = (m) => ((c, ep, we) => c && (S.actRev = c, S.revOk = false, $('reviewDialog').showModal(),
  runScopedPost({ status: 'reviewMessage', url: '/api/terminal/review', ms: 10000, body: { mode: m,
    reviewId: c.report.reviewId, rowIndex: c.rowIndex, wallet: c.wallet }, guard: () => ep === S.gen.rev && we
    === (S.gen.w || 0) && $('reviewDialog').open, onOk: (r) => (check(matchesReviewResponse(r, c), '不符'),
    fillDl('reviewFields', { 钱包: r.wallet }), S.revOk = true, S.revExp = r.expiresAt) })))(reviewSelection(m),
  S.gen.rev = (S.gen.rev || 0) + 1, S.gen.w || 0);
onClicks([['reviewPlan', () => openResearchReview('plans')], ['reviewManagement', () => openResearchReview(
  'management')], ['closeReview', closeResearchReview], ['dismissReview', closeResearchReview]]);
