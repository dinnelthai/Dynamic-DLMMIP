import { errorCode } from './live-contract.mjs';
import { calculateWindow, loadPerformanceWindow } from './live-paper.mjs';
import { cliRun } from './live-inspect.mjs';
cliRun(import.meta.url, { input: { type: 'string' } },
  'node research/live/calculate-performance.mjs --input data/performance-window.json', async (v) => {
    const r = calculateWindow(await loadPerformanceWindow(v.input));
    console.log(JSON.stringify(r, null, 2));
    if (r.status === 'BLOCKED') process.exitCode = 1;
  }, (e) => console.log(JSON.stringify({ status: 'BLOCKED', reason: errorCode(e, 'PERF_INPUT_FAILED'),
    decisionReady: false, executionReady: false, pnlReady: false })));
