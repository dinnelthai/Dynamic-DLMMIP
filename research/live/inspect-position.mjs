import { TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { cliRun, inspectPositionCapture, paperTokenSupported } from './live-inspect.mjs';
export { inspectPositionCapture, TOKEN_2022_PROGRAM_ID, paperTokenSupported };
cliRun(import.meta.url, { capture: { type: 'string' }, idl: { type: 'string' }, position: { type: 'string' },
  owner: { type: 'string' }, 'observe-v2': { type: 'boolean' } },
'node research/live/inspect-position.mjs --capture DIR --idl FILE --position ADDRESS', async (v) => {
  const r = await inspectPositionCapture({ capture: v.capture, idl: v.idl, position: v.position,
    owner: v.owner ?? null, observeV2: v['observe-v2'] === true });
  console.log(JSON.stringify(r, null, 2));
  if (!['POSITION_CALCULATED_UNVERIFIED', 'V2_POSITION_OBSERVATION_UNVERIFIED'].includes(r.status)) {
    process.exitCode = 1;
  }
}, (e) => console.error('T05 blocked: ' + e.message));
