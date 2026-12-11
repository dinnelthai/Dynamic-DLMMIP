import { runCheckLocal } from './live-inspect.mjs';
runCheckLocal(process.argv.slice(2)).catch(() => {
  console.error('Local checks failed: configuration or environment unavailable.');
  process.exitCode = 1;
});
