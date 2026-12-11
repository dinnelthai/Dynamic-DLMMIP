import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as C from './live-contract.mjs';
import { researchCatalog } from './live-research.mjs';
import * as P from './live-paper.mjs';
import * as S from './live-services.mjs';
import { decodeMarketCapture } from './live-inspect.mjs';
import { sourceInventory } from './source-inventory.mjs';
import { loadTerminalAssets, terminalScriptSource, verifyTerminalMarkup } from './terminal-assets.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url)), DATA = join(ROOT, 'data');
const { values: v } = parseArgs({ options: { config: { type: 'string' }, port: { type: 'string', default: '8790' },
  help: { type: 'boolean' } } });
if (v.help) console.log('node research/live/terminal-server.mjs --config data/terminal-config.json [--port 8790]'),
process.exit(0);
C.assert(v.config, 'CONFIG_REQUIRED');
const cfg = JSON.parse(await readFile(v.config, 'utf8')), pool = cfg.pool, port = Number(v.port);
const maxAgeMs = (cfg.maxAgeSeconds ?? 180) * 1000, extra = cfg.researchPools ?? [];
C.assert(C.poolAddress(pool) && C.intIn(port, 1024, 65535) && C.intIn(maxAgeMs, 15000, 600000), 'INVALID_CONFIG');
C.assert(Array.isArray(extra) && extra.length <= 8 && extra.every((p) => S.isValidSolanaPubkey(p) && p !== pool)
  && new Set(extra).size === extra.length, 'INVALID_RESEARCH_POOLS');
const configuredPools = new Set([pool, ...extra]), origin = 'http://127.0.0.1:' + port;
const { safeDataPath, boundedRead, jsonBody, run, send } = C.createTerminalRuntime({ ROOT, DATA });
const html = await readFile(join(ROOT, 'research/live/terminal.html'));
const { assets, assetHash } = await loadTerminalAssets(ROOT);
verifyTerminalMarkup(html.toString('utf8'), terminalScriptSource(assets));
const { backendHash, paperModelHash, entries: sourceHashes } = await sourceInventory(ROOT);
const startup = { apiVersion: 'flow-data-v12', startedAt: Date.now(), htmlHash: C.sha(html), assetHash,
  backendHash, serverHash: C.sha(await readFile(fileURLToPath(import.meta.url))) };
let stopping = false;
const isStopping = () => stopping, locks = C.createTerminalLocks();
const archives = researchCatalog(DATA, async (p, lim) => boundedRead(await safeDataPath(p), lim));
const previewCfg = cfg.dynamicCapture ?? {}, scopeService = S.createScopeService({ ROOT, DATA, pool, configuredPools,
  previewCfg, maxAgeMs, safeDataPath, boundedRead, isStopping, primaryOverview: () => review.overview() });
const { loadState, validateScope, marketSummary, scopedOverview } = scopeService;
const review = S.createReviewService({ cfg, pool, maxAgeMs, loadState, safeDataPath, boundedRead, run, validateScope,
  marketSummary });
const { loadReview, preview, rememberReport, inspectReview, inspectWalletEvidence, observeWallet } = review;
const monitor = S.createMonitorService({ DATA, cfg, pool, locks, isStopping, overview: review.overview, preview });
const indexedPool = P.cachedLoader(P.getPoolInfo, 30000), indexedHistory = P.cachedLoader(P.getPriceHistory, 60000);
const marketObservations = S.createMarketObservationService({ ROOT, DATA, cfg, maxAgeMs, validateScope, loadState,
  safeDataPath, boundedRead }), { holderObservation, externalObservation } = marketObservations;
const researchSvc = S.createResearchArchiveService({ ROOT, DATA, cfg, pool, maxAgeMs, validateScope, loadState,
  loadReview, safeDataPath, boundedRead, archives, marketObservations, sourceHashes });
const posSvc = S.createPositionService({ ROOT, DATA, cfg, previewCfg, maxAgeMs, validateScope, loadState, safeDataPath,
  boundedRead, run }), paperEntries = P.paperPoolConfig(pool, extra, cfg.paperReviews ?? {});
C.assert(!cfg.review || !paperEntries.some((e) => e.review === cfg.review), 'PAPER_POOL_REVIEW_REUSED');
const paperService = P.createPaperPoolManager({ entries: paperEntries, makeService: (entry) => {
  const sc = entry.pool, scopedLoad = () => loadState(sc);
  const sr = sc === pool ? review : S.createReviewService({ cfg: { review: entry.review }, pool: sc, maxAgeMs,
    loadState: scopedLoad, safeDataPath, boundedRead, run, validateScope, marketSummary });
  return S.createTerminalPaperService({ ROOT, DATA, pool: sc, maxAgeMs, backendHash: paperModelHash,
    io: { safeDataPath, boundedRead, run, decodeMarket: decodeMarketCapture }, loadState: scopedLoad,
    preview: sr.preview, loadReview: sr.loadReview,
    refreshFeatures: marketObservations.refreshPaperFeatures, isStopping });
} });
const server = createServer(S.createTerminalHandler({ paperService, pool, port, origin, html, assets, startup, isStopping,
  validateScope, locks, jsonBody, send, archives, ...researchSvc, publicMonitor: monitor.publicMonitor, loadState,
  maxAgeMs, indexedPool, indexedHistory, scopedOverview, ...posSvc, holderObservation, externalObservation,
  observeWallet, inspectWalletEvidence, inspectReview, rememberReport, preview }));
Object.assign(server, { requestTimeout: 45000, headersTimeout: 10000, keepAliveTimeout: 2000, maxConnections: 16 });
await new Promise((ok, fail) => (server.once('error', fail), server.listen(port, '127.0.0.1', ok)));
await monitor.start(), paperService.startScheduler(), console.log('Read-only Flow Terminal: ' + origin);
const stop = async () => !stopping && (stopping = true, server.close(),
  await Promise.all([scopeService.stop(), monitor.stop(), paperService.stop()]));
['SIGINT', 'SIGTERM'].forEach((s) => process.once(s, () => void stop().catch(() => (process.exitCode = 1))));
