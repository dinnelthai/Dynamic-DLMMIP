import { mkdir, readdir, readFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { sha, writePrivate } from './live-contract.mjs';
import { auditRelativeImports, sourceInventory } from './source-inventory.mjs';
import { loadTerminalAssets, terminalScriptSource, verifyTerminalMarkup } from './terminal-assets.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url)), research = join(root, 'research'), records = [];
const reqFiles = [
  'paper-usdc-quote', 'paper-minimum-input', 'paper-reference-fallback', 'paper-decision-config',
  'paper-router-http', 'paper-history-fs', 'paper-history-store', 'paper-window-core', 'paper-history-core',
  'paper-snapshot', 'paper-calibration-core', 'paper-pool-manager', 'paper-adaptive-core', 'paper-auto-core',
  'paper-snapshot-run-core', 'paper-share-core', 'paper-fee-core', 'paper-interval-core', 'paper-event-core',
  'paper-core', 'source-inventory', 'research-contract', 'terminal-assets', 'terminal-router', 'terminal-locks',
  'terminal-service-boundaries', 'history-index-evidence', 'incremental-ledger', 'diagnostic-log', 'research-catalog',
  'evidence-builder', 'rpc-budget', 'feature-series', 'quote-evidence', 'account-dependency-plan', 'terminal-http',
  'position-observation-workflow', 'research-replay', 'research-snapshot', 'market-features', 'rpc-read',
  'history-repair', 'collector-scheduler', 'bin-version', 'external-market', 'market-api', 'position-bin-fields',
  'price-history', 'research-input-status', 'sdk-runtime', 'transaction-version', 'wallet-position-core',
  'local-check-core', 'allocation-diagnostic', 'bitmap', 'engine-input', 'inverse-allocation-core',
  'message-audit-core', 'monitor-core', 'open-message-core', 'performance-core', 'performance-lifecycle',
  'performance-series', 'position-ledger-core', 'preview-management', 'preview-plans', 'reference-math',
  'review-core', 'shadow-summary', 'shadow', 'simulation-core', 'state-core', 'terminal-core',
  'terminal-management', 'terminal-ui', 'wallet-evidence-core', 'weight-shape-core',
].map((n) => `research/live/${n}.test.mjs`).concat([
  'engine-admission', 'engine-regime-config', 'engine-bid-budget', 'engine-selection', 'engine-parity',
  'capture-accounts', 'engine-exit', 'engine-guard', 'engine-liquidity', 'engine-path-risk', 'engine-rebalance',
  'engine-volume', 'integer', 'position-input',
].map((n) => `research/${n}.test.mjs`));
function execute(id, args, timeout = 120000) {
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });
  const result = { id, command: [process.execPath, ...args], status: r.status === 0 && !r.error ? 'PASS' : 'FAIL',
    exitCode: r.status, error: r.error?.code ?? null, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  return records.push(result), result;
}
async function walk(dir) {
  const files = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    files.push(...(e.isDirectory() ? await walk(p) : e.isFile() ? [p] : []));
  }
  return files.sort();
}
async function main() {
  if (Number(process.versions.node.split('.')[0]) < 20) throw Error('Node >=20 required');
  const files = await walk(research), modules = files.filter((p) => p.endsWith('.mjs'));
  const tests = modules.filter((p) => p.endsWith('.test.mjs')), sourceHashes = {};
  const inventory = await sourceInventory(root), graph = auditRelativeImports(inventory.modules);
  records.push({ id: 'relative-import-inventory', status: graph.missing.length ? 'FAIL' : 'PASS', ...graph,
    note: 'Literal static imports only; cycles diagnostic, native ESM tests still required' });
  const testPaths = new Set(tests.map((p) => relative(root, p).replaceAll('\\', '/')));
  const missing = reqFiles.filter((p) => !testPaths.has(p));
  records.push({ id: 'required-test-inventory', status: missing.length ? 'FAIL' : 'PASS',
    minimum: reqFiles.length, found: tests.length, missing });
  for (const p of modules) {
    sourceHashes[relative(root, p)] = sha(await readFile(p));
    execute('syntax:' + relative(root, p), ['--check', p], 15000);
  }
  const htmlPath = join(research, 'live', 'terminal.html'), html = await readFile(htmlPath, 'utf8');
  sourceHashes[relative(root, htmlPath)] = sha(html);
  let domError = null;
  try {
    const { assets, hashes } = await loadTerminalAssets(root);
    for (const a of hashes) sourceHashes['research/live/terminal-assets/' + a.name] = a.sha256;
    verifyTerminalMarkup(html, terminalScriptSource(assets));
    for (const p of files.filter((f) => f.endsWith('.js') && f.includes(join('live', 'terminal-assets')))) {
      execute('syntax:' + relative(root, p), ['--check', p], 15000);
    }
  } catch (e) { domError = e.message; }
  records.push({ id: 'terminal-asset-structure', status: domError ? 'FAIL' : 'PASS', error: domError });
  for (const p of files.filter((f) => f.endsWith('.example.json')
    || ['package.json', 'package-lock.json'].includes(basename(f)))) {
    try {
      const b = await readFile(p);
      sourceHashes[relative(root, p)] = sha(b);
      JSON.parse(b.toString('utf8'));
      records.push({ id: 'json:' + relative(root, p), status: 'PASS' });
    } catch (e) { records.push({ id: 'json:' + relative(root, p), status: 'FAIL', error: e.message }); }
  }
  if (records.every((r) => r.status === 'PASS')) {
    for (const p of tests) {
      const r = execute('test:' + relative(root, p), ['--test', '--test-reporter=tap', p], 120000);
      const total = r.stdout.match(/^# tests (\d+)$/m), passed = r.stdout.match(/^# pass (\d+)$/m);
      const bad = ['fail', 'cancelled', 'skipped', 'todo'].map((k) =>
        r.stdout.match(new RegExp('^# ' + k + ' (\\d+)$', 'm')));
      if (!total || !passed || Number(total[1]) < 1 || Number(passed[1]) !== Number(total[1])
        || bad.some((x) => !x || Number(x[1]) !== 0)) {
        r.status = 'FAIL', r.tapError = 'MISSING_OR_INCOMPLETE_TAP_COUNTS';
      }
    }
    execute('legacy-research-suite', [join(research, 'test.mjs')], 120000);
  } else records.push({ id: 'node-test-suite', status: 'BLOCKED', reason: 'STATIC_CHECK_FAILED' });
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  const dirty = spawnSync('git', ['status', '--porcelain', '--untracked-files=normal'],
    { cwd: root, encoding: 'utf8' });
  const report = { schemaVersion: 1, scope: 'OFFLINE_CODE_CHECK_ONLY',
    status: records.every((r) => r.status === 'PASS') ? 'OFFLINE_CHECKS_PASSED' : 'OFFLINE_CHECKS_FAILED',
    decisionReady: false, executionReady: false, pnlReady: false, liveAcceptance: false, node: process.version,
    platform: process.platform, commit: git.status === 0 ? git.stdout.trim() : null,
    dirty: dirty.status === 0 ? Boolean(dirty.stdout.trim()) : null, sourceHashes,
    backendHash: inventory.backendHash, generatedAt: new Date().toISOString(),
    counts: { modules: modules.length, testFiles: tests.length,
      passed: records.filter((r) => r.status === 'PASS').length,
      failed: records.filter((r) => r.status === 'FAIL').length,
      blocked: records.filter((r) => r.status === 'BLOCKED').length }, records };
  const dir = join(root, 'data', 'acceptance');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'offline-' + Date.now() + '.json');
  await writePrivate(path, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ status: report.status, counts: report.counts, report: relative(root, path),
    liveAcceptance: false }, null, 2));
  if (report.status !== 'OFFLINE_CHECKS_PASSED') process.exitCode = 1;
}
main().catch((e) => (console.error('Offline checks blocked: ' + e.message), process.exitCode = 1));
