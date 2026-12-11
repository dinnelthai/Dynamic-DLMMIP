import { runCaptureWallet } from './live-inspect.mjs';
runCaptureWallet(process.argv.slice(2)).catch((e) => {
  const m = String(e.message);
  console.log(JSON.stringify({ status: 'BLOCKED', decisionReady: false, executionReady: false,
    reason: /^(WALLET|RPC)_[A-Z0-9_]+$|^TOKEN_ACCOUNT_INVALID$|^INVALID_PUBLIC_KEY$/.test(m)
      ? m : 'WALLET_CAPTURE_FAILED' }));
  process.exitCode = 1;
});
