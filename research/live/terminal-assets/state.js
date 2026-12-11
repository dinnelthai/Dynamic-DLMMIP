'use strict';
const names = { NO_LP: 'No LP', spot: 'Spot', curve: 'Curve', bid_ask: 'Bid-Ask', hybrid: 'Hybrid',
  asymmetric: 'Asymmetric', hybrid_grid: 'Hybrid Grid' }, families = Object.keys(names);
const actionNames = { HOLD: 'Hold', REDUCE: 'Reduce', REPOSITION: 'Reposition', REMOVE_AND_HOLD: 'Remove' };
const posActions = Object.keys(actionNames), S = { page: 'terminal', prev: '', gen: {}, busy: {},
  srvPos: new Set(), mon: new Map(), revOk: false, revExp: 0, obsExp: 0, extExp: 0 };
const sameScope = (e0, t0, e1, t1) => e0 === e1 && t0 === t1;
function check(ok, m) { if (!ok) throw Error(m); }
let target = '', report = null, draft = null, selected = null, poolEpoch = 0, positionGeneration = 0,
  positions = new Map(), positionSelected = null, managementSelected = null, perfPositionScope = null,
  accountingGeneration = 0, researchReport = null;
const addr = (v) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v ?? ''), hash = (v) => /^[0-9a-f]{64}$/.test(v ?? '');
const isInt = (n, lo = 0, hi = Infinity) => Number.isSafeInteger(n) && n >= lo && n <= hi;
const reasonText = (v) => (v ? String(v).replaceAll('_', ' ') : '—');
const manageReady = (x, o, n = Date.now()) => !!o?.snapshot && o.source === 'service'
  && x?.status === 'CAPTURED_UNVERIFIED' && isInt(x.expiresAt, n + 1) && !!x.commonMarketCapture
  && isInt(x.rangeExpiresAt, n + 1) && x.slot === o.snapshot.slot && x.rawHash === o.snapshot.rawHash
  && isInt(x.managementGate?.expiresAt, n + 1) && x.managementGate.status === 'PREFLIGHT_MATCHED_UNVERIFIED'
  && hash(x.managementGate.reviewHash) && hash(x.managementGate.policyHash);
const matchesManagementBinding = (b, x, o, m, n = Date.now()) => !!b && manageReady(x, o, n)
  && b.position === x.position && b.scope === 'RESEARCH_ONLY' && b.marketSlot === m?.slot && b.marketRawHash
  === m?.rawHash && b.reviewHash === x.managementGate.reviewHash && hash(b.requestHash) && isInt(b.expiresAt, n + 1);
const canAnalyze = (n = Date.now()) => !!S.mkt && S.mkt.expiresAt > n && target === S.srvPool
  && S.rev?.status === 'PREFLIGHT_MATCHED_UNVERIFIED' && S.rev.expiresAt > n;
const archiveExpiredReport = (m, g) => ((b) => b && (!m || b.marketSlot !== m.slot || b.marketRawHash !== m.rawHash
  || g?.reviewHash !== b.reviewHash || b.expiresAt <= Date.now()) && (({ terminalBinding: _b, reviewId: _r, ...a }) =>
  (report = a, put('reportSource', '历史 · ' + b.marketSlot)))(report))(report?.terminalBinding);
