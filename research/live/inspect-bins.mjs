import { assert } from './live-contract.mjs';
import { cliRun, decodeBins, decodeMarketCapture, loadMarketCapture } from './live-inspect.mjs';
export { decodeBins, decodeMarketCapture };
cliRun(import.meta.url, { capture: { type: 'string' }, idl: { type: 'string' } },
  'node research/live/inspect-bins.mjs --capture DIR --idl FILE', async (v) => {
    assert(v.capture && v.idl, 'capture and pinned IDL required');
    const r = decodeBins(await loadMarketCapture(v.capture, v.idl));
    console.log(JSON.stringify(r, null, 2));
    if (r.status !== 'BITMAP_COVERAGE_CHECKED_UNVERIFIED') process.exitCode = 1;
  });
