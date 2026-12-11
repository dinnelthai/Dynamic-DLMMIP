import { captureSwaps, cliRun } from './live-inspect.mjs';
export { captureSwaps };
cliRun(import.meta.url, { pool: { type: 'string' }, position: { type: 'string' },
  pages: { type: 'string', default: '1' }, limit: { type: 'string', default: '50' }, before: { type: 'string' },
  provider: { type: 'string', default: 'solana-rpc' } },
'SOLANA_RPC_URL=... node research/live/capture-swaps.mjs --pool ADDRESS [--position ADDRESS]', async (v) => {
  const o = await captureSwaps({ pool: v.pool, position: v.position, pages: Number(v.pages), limit: Number(v.limit),
    before: v.before ?? null, provider: v.provider });
  console.log(JSON.stringify({ directory: o.directory, status: o.status, signatures: o.signatures, gaps: o.gaps,
    nextBefore: o.nextBefore }));
  if (!['BOUNDED_SAMPLE_CAPTURED_UNVERIFIED', 'EMPTY_PAGE_OBSERVED_UNVERIFIED'].includes(o.status)) {
    process.exitCode = 1;
  }
}, () => console.error('T04 capture blocked: check configuration or local storage.'));
