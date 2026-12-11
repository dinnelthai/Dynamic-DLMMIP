import { runCaptureReferences } from './live-inspect.mjs';
runCaptureReferences(process.argv.slice(2)).catch(() => {
  console.error('T06 blocked: check inputs, dependencies, RPC or local storage.');
  process.exitCode = 1;
});
