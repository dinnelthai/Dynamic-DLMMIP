import { runStateService } from './live-inspect.mjs';
runStateService(process.argv.slice(2)).catch((e) => {
  console.error('State service failed: ' + e.message);
  process.exitCode = 1;
});
