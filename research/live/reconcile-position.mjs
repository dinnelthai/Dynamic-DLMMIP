import { TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { cliRun, paperTokenSupported, runReconcilePosition } from './live-inspect.mjs';
export { TOKEN_2022_PROGRAM_ID, paperTokenSupported };
cliRun(import.meta.url, { capture: { type: 'string', multiple: true }, 'pool-capture': { type: 'string' },
  idl: { type: 'string' }, owner: { type: 'string' }, position: { type: 'string' } },
'node research/live/reconcile-position.mjs --capture ...', runReconcilePosition, (e) => console.log(JSON.stringify({
  status: 'BLOCKED', reason: /^[A-Z0-9_]+$/.test(e.message) ? e.message : 'LEDGER_CAPTURE_FAILED',
  decisionReady: false, executionReady: false, pnlReady: false })));
