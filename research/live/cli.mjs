import { simulateLocalOpen, runCli } from './live-inspect.mjs';
export { simulateLocalOpen };
if ((process.argv[1] && import.meta.url === new URL(process.argv[1], 'file://').href)
  || process.argv[1]?.endsWith('research/live/cli.mjs')) {
  runCli(process.argv.slice(2));
}
