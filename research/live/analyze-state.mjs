import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { assert } from './live-contract.mjs';
import { analyzeState as coreAnalyze } from './live-research.mjs';
const ROOT = fileURLToPath(new URL('../../', import.meta.url)), DATA = join(ROOT, 'data');
const dataPath = (p) => ((x) => (assert(((r) => r && !r.startsWith('..') && !isAbsolute(r))(relative(DATA, x)),
  'evidence must be under data/'), x))(resolve(ROOT, p));
const localRead = (p) => readFile(dataPath(p));
export const analyzeState = (opts) => coreAnalyze({ readData: localRead, ...opts });
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: v } = parseArgs({ options: { state: { type: 'string' }, request: { type: 'string' },
    review: { type: 'string' }, plans: { type: 'boolean' }, management: { type: 'boolean' },
    help: { type: 'boolean' } } });
  if (v.help) console.log('node research/live/analyze-state.mjs --state ... [--plans|--management]');
  else (async () => {
    assert(v.state && !(v.plans && v.management), 'invalid arguments');
    const state = JSON.parse(await readFile(dataPath(v.state), 'utf8'));
    const req = v.request && v.review ? JSON.parse(await localRead(v.request)) : null;
    const review = req ? JSON.parse(await localRead(v.review)) : null;
    const r = await analyzeState({ state, req, review, plans: v.plans, management: v.management });
    console.log(JSON.stringify(r, null, 2));
    if (r.status !== 'RESEARCH_DIAGNOSTIC_UNVERIFIED'
      || (v.plans && r.planPreview?.status !== 'RESEARCH_PLAN_PREVIEW_UNVERIFIED')
      || (v.management && r.managementPreview?.status !== 'RESEARCH_MANAGEMENT_PREVIEW_UNVERIFIED')) {
      process.exitCode = 1;
    }
  })().catch(() => (console.error('T08 blocked: check local state and configuration'), process.exitCode = 1));
}
