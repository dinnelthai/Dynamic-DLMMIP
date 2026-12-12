#!/usr/bin/env node
import {spawn} from 'node:child_process';
import {readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const NODE_E2E_DIR = join(ROOT, 'tests/e2e/node');
const PY_E2E_DIR = join(ROOT, 'tests/e2e/python');

function parseCliArgs(argv) {
  let tier = 'all';
  let track = 'all';
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg.startsWith('--tier=')) {
      tier = arg.slice('--tier='.length).trim();
    } else if (arg === '--tier' && i + 1 < argv.length) {
      tier = String(argv[++i]).trim();
    } else if (arg.startsWith('--track=')) {
      track = arg.slice('--track='.length).trim();
    } else if (arg === '--track' && i + 1 < argv.length) {
      track = String(argv[++i]).trim();
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!['1', '2', '3', '4', 'all'].includes(tier)) {
    throw new Error(`Invalid --tier value "${tier}". Expected 1|2|3|4|all.`);
  }
  if (!['node', 'python', 'all'].includes(track)) {
    throw new Error(`Invalid --track value "${track}". Expected node|python|all.`);
  }

  return {tier, track, help};
}

function runSubprocess(cmd, args, {cwd = ROOT} = {}) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const child = spawn(cmd, args, {cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => {
      const s = chunk.toString('utf8');
      stdout += s;
      process.stdout.write(s);
    });
    child.stderr.on('data', chunk => {
      const s = chunk.toString('utf8');
      stderr += s;
      process.stderr.write(s);
    });
    child.on('error', err => {
      resolve({
        exitCode: 1,
        durationMs: Date.now() - t0,
        stdout,
        stderr: stderr + '\n' + err.message
      });
    });
    child.on('close', code => {
      resolve({
        exitCode: code ?? 1,
        durationMs: Date.now() - t0,
        stdout,
        stderr
      });
    });
  });
}

function parseNodeTapCounts(output, exitCode) {
  const lastMetric = key => {
    const re = new RegExp(`^#\\s+${key}\\s+(\\d+)\\s*$`, 'gm');
    const matches = [...output.matchAll(re)];
    return matches.length ? Number(matches.at(-1)[1]) : null;
  };
  const passVal = lastMetric('pass');
  const failVal = lastMetric('fail');
  const testsVal = lastMetric('tests');
  const skippedVal = lastMetric('skipped') ?? 0;
  const cancelledVal = lastMetric('cancelled') ?? 0;
  const todoVal = lastMetric('todo') ?? 0;

  if (passVal !== null || failVal !== null || testsVal !== null) {
    const passed = passVal ?? 0;
    const baseFailed = failVal ?? 0;
    const forbidden = skippedVal + cancelledVal + todoVal;
    const failed = baseFailed + forbidden;
    const total = testsVal ?? passed + failed;
    return {
      total,
      passed,
      failed,
      skippedOrCancelled: forbidden,
      forcedExitCode: forbidden > 0 ? 1 : exitCode
    };
  }
  return {
    total: 1,
    passed: exitCode === 0 ? 1 : 0,
    failed: exitCode === 0 ? 0 : 1,
    skippedOrCancelled: 0,
    forcedExitCode: exitCode
  };
}

function parsePythonUnittestCounts(output, exitCode) {
  const combined = output;
  const ranMatches = [...combined.matchAll(/^Ran\s+(\d+)\s+tests?\s+in\s+[\d.]+s\s*$/gm)];
  const ran = ranMatches.length ? Number(ranMatches.at(-1)[1]) : 0;

  const statusMatches = [...combined.matchAll(/^(OK|FAILED)(?:\s*\(([^)]+)\))?\s*$/gm)];
  const lastStatus = statusMatches.length ? statusMatches.at(-1) : null;
  const statusKind = lastStatus?.[1] ?? null;
  const details = lastStatus?.[2] ?? '';

  const parseDetail = name => {
    const m = details.match(new RegExp(`(?:^|,)\\s*${name}=(\\d+)`));
    return m ? Number(m[1]) : 0;
  };
  const failures = parseDetail('failures');
  const errors = parseDetail('errors');
  const skipped = parseDetail('skipped');
  const expectedFailures = parseDetail('expected failures');
  const unexpectedSuccesses = parseDetail('unexpected successes');

  let baseFailed = failures + errors + unexpectedSuccesses;
  if (baseFailed === 0 && (statusKind === 'FAILED' || (exitCode !== 0 && skipped === 0))) {
    baseFailed = Math.max(1, ran);
  }
  const passed = Math.max(0, ran - failures - errors - skipped);
  const failed = baseFailed + skipped;
  const forcedExitCode = skipped > 0 ? 1 : exitCode;
  return {
    total: ran || (forcedExitCode === 0 ? 0 : 1),
    passed,
    failed,
    skippedOrCancelled: skipped,
    forcedExitCode
  };
}

async function listMatchingFiles(dir, regex) {
  try {
    const entries = await readdir(dir, {withFileTypes: true});
    return entries
      .filter(e => e.isFile() && regex.test(e.name))
      .map(e => join(dir, e.name))
      .sort();
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
}

async function runNodeTier(tierNum) {
  const files = await listMatchingFiles(NODE_E2E_DIR, new RegExp(`^tier${tierNum}_.*\\.test\\.mjs$`));
  if (!files.length) {
    return {
      track: 'node',
      tier: tierNum,
      files: [],
      total: 0,
      passed: 0,
      failed: 1,
      durationMs: 0,
      exitCode: 1,
      note: `No Node Tier ${tierNum} test files found in tests/e2e/node/`
    };
  }
  console.log(`\n=== [NODE | TIER ${tierNum}] Running ${files.length} file(s) ===`);
  const res = await runSubprocess(process.execPath, ['--test', '--test-reporter=tap', ...files]);
  const counts = parseNodeTapCounts(res.stdout + '\n' + res.stderr, res.exitCode);
  const effectiveExitCode = counts.forcedExitCode;
  return {
    track: 'node',
    tier: tierNum,
    files: files.map(f => f.slice(ROOT.length)),
    total: counts.total,
    passed: counts.passed,
    failed: counts.failed,
    durationMs: res.durationMs,
    exitCode: effectiveExitCode,
    note: counts.skippedOrCancelled > 0 ? 'SKIPPED_OR_CANCELLED_FORBIDDEN' : (effectiveExitCode === 0 ? 'OK' : 'FAIL')
  };
}

async function runPythonTier(tierNum) {
  const pattern = `test_tier${tierNum}*.py`;
  const files = await listMatchingFiles(PY_E2E_DIR, new RegExp(`^test_tier${tierNum}.*\\.py$`));
  if (!files.length) {
    return {
      track: 'python',
      tier: tierNum,
      files: [],
      total: 0,
      passed: 0,
      failed: 1,
      durationMs: 0,
      exitCode: 1,
      note: `No Python Tier ${tierNum} test files matching ${pattern} in tests/e2e/python/`
    };
  }
  console.log(`\n=== [PYTHON | TIER ${tierNum}] Running ${files.length} file(s) ===`);
  const pyBin = process.env.PYTHON_BIN || 'python3';
  const res = await runSubprocess(pyBin, ['-m', 'unittest', 'discover', '-s', 'tests/e2e/python', '-p', pattern, '-v']);
  const counts = parsePythonUnittestCounts(res.stdout + '\n' + res.stderr, res.exitCode);
  const effectiveExitCode = counts.forcedExitCode;
  return {
    track: 'python',
    tier: tierNum,
    files: files.map(f => f.slice(ROOT.length)),
    total: counts.total,
    passed: counts.passed,
    failed: counts.failed,
    durationMs: res.durationMs,
    exitCode: effectiveExitCode,
    note: counts.skippedOrCancelled > 0 ? 'SKIPPED_OR_CANCELLED_FORBIDDEN' : (effectiveExitCode === 0 ? 'OK' : 'FAIL')
  };
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Argument error: ${err.message}`);
    process.exit(2);
  }

  if (opts.help) {
    console.log('Usage: node tests/e2e/run-e2e.mjs [--tier=1|2|3|4|all] [--track=node|python|all]');
    process.exit(0);
  }

  const tiers = opts.tier === 'all' ? [1, 2, 3, 4] : [Number(opts.tier)];
  const tracks = opts.track === 'all' ? ['node', 'python'] : [opts.track];
  const results = [];
  const tStart = Date.now();

  for (const t of tiers) {
    for (const tr of tracks) {
      if (tr === 'node') {
        results.push(await runNodeTier(t));
      } else {
        results.push(await runPythonTier(t));
      }
    }
  }

  const overallDurationMs = Date.now() - tStart;
  const totalPassed = results.reduce((s, r) => s + r.passed, 0);
  const totalFailed = results.reduce((s, r) => s + r.failed, 0);
  const overallExitCode = results.some(r => r.exitCode !== 0 || r.failed > 0) ? 1 : 0;

  console.log('\n==================== E2E SUMMARY ====================');
  for (const r of results) {
    console.log(
      `[Tier ${r.tier} | ${r.track.padEnd(6)}] files=${r.files.length} passed=${r.passed} failed=${r.failed} duration=${r.durationMs}ms exitCode=${r.exitCode} (${r.note})`
    );
  }
  console.log('-----------------------------------------------------');
  console.log(
    `OVERALL: passed=${totalPassed} failed=${totalFailed} duration=${overallDurationMs}ms exitCode=${overallExitCode}`
  );
  console.log('=====================================================');

  process.exit(overallExitCode);
}

await main();
