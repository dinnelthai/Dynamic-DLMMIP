import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha } from './evidence-digest.mjs';
export const terminalScriptNames = Object.freeze(['state.js', 'dom.js', 'api.js', 'session.js', 'strategy.js',
  'navigation.js', 'position.js', 'shadow.js', 'scope.js', 'research.js', 'market.js', 'strategy-report.js',
  'market-state.js', 'strategy-request.js', 'monitor.js', 'wallet.js', 'wallet-position.js', 'external.js',
  'review.js', 'performance.js', 'paper.js', 'app.js']);
export const terminalAssetNames = Object.freeze(['terminal.css', ...terminalScriptNames]);
export async function loadTerminalAssets(root) {
  const dir = join(root, 'research/live/terminal-assets'), assets = new Map(), hashes = [];
  for (const n of terminalAssetNames) {
    const b = await readFile(join(dir, n)), t = n.endsWith('.css') ? 'text/css' : 'text/javascript';
    if (!b.length || b.length > 524288) throw Error('TERMINAL_ASSET_SIZE');
    assets.set('/assets/' + n, { bytes: b, type: t + '; charset=utf-8' }), hashes.push({ name: n, sha256: sha(b) });
  }
  return { assets, assetHash: sha(JSON.stringify(hashes)), hashes };
}
export const terminalScriptSource = (a) => terminalScriptNames.map((n) => a.get('/assets/' + n).bytes.toString())
  .join('\n');
export function verifyTerminalMarkup(h, s) {
  const ls = [...h.matchAll(/<script defer src="\/assets\/([^"]+)"><\/script>/g)].map((x) => x[1]);
  if (JSON.stringify(ls) !== JSON.stringify(terminalScriptNames) || !h.includes('/assets/terminal.css')
    || [...h.matchAll(/<script\b/g)].length !== ls.length) throw Error('TERMINAL_ASSET_MARKUP');
  new Function(s);
  const ids = [...h.matchAll(/\bid="([^"]+)"/g)].map((x) => x[1]);
  if (ids.length !== new Set(ids).size || [...s.matchAll(/\$\('([^']+)'\)/g)].some((x) => !ids.includes(x[1])))
    throw Error('TERMINAL_DOM_IDS');
  return { ids: ids.length, scripts: ls.length };
}
