import { assert } from './live-contract.mjs';
import { blob, cliRun, decodePool, IDL_BLOB, key, loadMarketCapture } from './live-inspect.mjs';
import { paperTokenSupported, PROGRAM, readCapture, SDK_COMMIT } from './live-inspect.mjs';
export { blob, decodePool, IDL_BLOB, key, loadMarketCapture, paperTokenSupported, PROGRAM, readCapture, SDK_COMMIT };
cliRun(import.meta.url, { capture: { type: 'string' }, idl: { type: 'string' } },
  'node research/live/inspect-pool.mjs --capture DIR --idl FILE', async (v) => {
    assert(v.capture && v.idl, 'capture and pinned IDL required');
    const r = decodePool(await loadMarketCapture(v.capture, v.idl));
    console.log(JSON.stringify(r, null, 2));
    if (r.status !== 'IDENTITY_CHECKED_UNVERIFIED') process.exitCode = 1;
  });
