import { runDiscoverPositions } from './live-inspect.mjs';
runDiscoverPositions(process.argv.slice(2)).catch(() => {
  console.error('Position discovery blocked: check inputs, dependency installation and local environment.');
  process.exitCode = 1;
});
