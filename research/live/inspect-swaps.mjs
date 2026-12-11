import { cliRun, inspectSwapsCapture } from './live-inspect.mjs';
export { inspectSwapsCapture };
cliRun(import.meta.url, { capture: { type: 'string' }, idl: { type: 'string' }, identity: { type: 'string' } },
  'node research/live/inspect-swaps.mjs --capture DIR --idl FILE [--identity FILE]', async (v) => {
    const r = await inspectSwapsCapture({ capture: v.capture, idl: v.idl, identityPath: v.identity ?? null });
    console.log(JSON.stringify(r, null, 2));
    if (r.status !== 'EVENTS_DECODED_UNVERIFIED') process.exitCode = 1;
  }, (e) => console.error('T04 inspection blocked: ' + e.message));
