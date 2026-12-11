import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { sha } from './live-contract.mjs';

export async function sourceInventory(root) {
  const paths = [];
  const walk = async (dir) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && (e.name.endsWith('.mjs') || ['package.json', 'package-lock.json'].includes(e.name))) {
        paths.push(p);
      }
    }
  };
  await walk(join(root, 'research'));
  paths.sort();
  const entries = [], modules = new Map();
  for (const p of paths) {
    const bytes = await readFile(p), path = relative(root, p).replaceAll('\\', '/');
    if (path.endsWith('.mjs')) modules.set(p, bytes.toString('utf8'));
    if (!path.endsWith('.test.mjs') && path !== 'research/test.mjs') entries.push({ path, sha256: sha(bytes) });
  }
  if (!entries.some((e) => e.path === 'research/live/terminal-server.mjs')
    || !entries.some((e) => e.path === 'research/engine.mjs')) throw Error('SOURCE_INVENTORY_INCOMPLETE');
  return { backendHash: sha(JSON.stringify(entries)), paperModelHash: paperModelFingerprint(entries),
    entries, modules };
}
const impRe = new RegExp(
  '^\\s*(?:import\\s+(?:[^;\\n]+?\\s+from\\s+)?|export\\s*\\{[^}]*\\}\\s*from\\s*)'
  + '[\'"](.{1,2}/[^\'"\\n]+\\.mjs)[\'"]',
  'gm');
export function auditRelativeImports(modules) {
  const missing = [], edges = new Map();
  for (const [p, source] of modules) {
    const deps = [];
    for (const m of source.matchAll(impRe)) {
      const target = resolve(dirname(p), m[1]);
      if (!modules.has(target)) missing.push({ from: p, to: target });
      else deps.push(target);
    }
    edges.set(p, deps);
  }
  const visited = new Set(), active = new Set(), stack = [], cycles = [];
  const visit = (p) => {
    if (active.has(p)) return void cycles.push([...stack.slice(stack.indexOf(p)), p]);
    if (visited.has(p)) return;
    active.add(p), stack.push(p);
    for (const d of edges.get(p) ?? []) visit(d);
    stack.pop(), active.delete(p), visited.add(p);
  };
  for (const p of edges.keys()) visit(p);
  return { moduleCount: modules.size, missing, cycles };
}
const paperModelFiles = new Set([
  'engine.mjs', 'integer.mjs', 'engine-input.mjs', 'paper-snapshot-run-core.mjs', 'paper-snapshot.mjs',
  'paper-share-core.mjs', 'paper-adaptive-core.mjs', 'paper-fee-core.mjs', 'allocation-diagnostic.mjs',
  'preview-plans.mjs', 'preview-management.mjs', 'review-observations.mjs', 'research-input-status.mjs',
  'market-features.mjs', 'state-core.mjs', 'reference-math.mjs', 'market-api.mjs', 'capture-references.mjs',
  'quote-evidence.mjs', 'external-market.mjs', 'capture-holder-features.mjs', 'inspect-pool.mjs',
  'inspect-bins.mjs', 'sdk-runtime.mjs', 'bin-version.mjs', 'bitmap.mjs', 'research-contract.mjs',
  'evidence-digest.mjs', 'package.json', 'package-lock.json',
]);
export const paperModelFingerprint = (entries) => sha(JSON.stringify(entries.filter(
  ({ path }) => path.startsWith('research/engine/')
    || paperModelFiles.has(path.replace(/^research\/(?:live\/)?/, '')))));
