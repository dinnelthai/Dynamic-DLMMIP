rows(), renderPosition(), renderShadow(), renderMonitorRows(), renderMonitorSelection();
refreshService({ initial: true }).then(() => refreshPaperAuto());
setInterval(() => (refreshService(), refreshPaperAuto()), 15000);
setInterval(() => ((n) => (S.mkt?.expiresAt <= n && applyServiceMarket(null), archiveExpiredReport(S.mkt, S.rev),
  S.mon.size && applyMonitoring([...S.mon.values()]), S.mkt && !canAnalyze(n) && (updatePlanButton(),
  $('reviewDot').dataset.ready = 'false')))(Date.now()), 1000);
setInterval(() => (S.wallet && walletKey(S.prov) !== S.wallet && setWallet(null), updateReviewButtons()), 500);
