import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, execFile} from 'node:child_process';
import {chmod, copyFile, mkdir, readFile, stat, symlink, utimes, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {ROOT, importRepoModule, withTempDir} from '../helpers/e2e-loader.mjs';

const execFileAsync = promisify(execFile);

test('T1-OPS-1 [P0-8b]: clean-clone build assets (.gitignore, dlmm-idl.json, vendor tarball) and init-live-configs.sh basket configs', async () => {
  // 1. Verify dlmm-idl.json and vendored DLMM tarball exist and are NOT blocked by .gitignore
  const pkg = JSON.parse(await readFile(join(ROOT, 'research/live/package.json'), 'utf8'));
  const dlmmDep = pkg.dependencies?.['@meteora-ag/dlmm'] || '';
  assert.ok(dlmmDep.startsWith('file:'), 'package.json must pin @meteora-ag/dlmm via local file tarball');
  const tarballPath = join(ROOT, 'research/live', dlmmDep.slice('file:'.length));
  const idlPath = join(ROOT, 'data/raw/dlmm-idl.json');

  const [tarSt, idlSt] = await Promise.all([stat(tarballPath), stat(idlPath)]);
  assert.ok(tarSt.isFile() && tarSt.size > 1000, `vendored tarball missing or empty at ${tarballPath}`);
  assert.ok(idlSt.isFile() && idlSt.size > 1000, `dlmm-idl.json missing or empty at ${idlPath}`);

  // Verify git does not ignore either artifact
  const {stdout: ignoredOut} = await execFileAsync('git', ['check-ignore', tarballPath, idlPath], {cwd: ROOT}).catch(err => {
    // git check-ignore exits 1 when NONE of the paths are ignored (which is what we want!)
    if (err.code === 1) return {stdout: ''};
    throw err;
  });
  assert.equal(ignoredOut.trim(), '', `vendored tarball and dlmm-idl.json must not be gitignored (got: ${ignoredOut})`);

  // 2. Run init-live-configs.sh in an isolated temp workspace and verify *-basket.json generation
  await withTempDir('e2e-init-cfg-', async dir => {
    await mkdir(join(dir, 'scripts'), {recursive: true});
    const scriptCopy = join(dir, 'scripts/init-live-configs.sh');
    await copyFile(join(ROOT, 'scripts/init-live-configs.sh'), scriptCopy);
    await chmod(scriptCopy, 0o755);

    await execFileAsync('bash', [scriptCopy], {cwd: dir});
    const liveBasket = JSON.parse(await readFile(join(dir, 'data/live-config-basket.json'), 'utf8'));
    const termBasket = JSON.parse(await readFile(join(dir, 'data/terminal-config-basket.json'), 'utf8'));
    assert.ok(liveBasket.pool, 'live-config-basket.json must define primary pool');
    assert.ok(termBasket.pool, 'terminal-config-basket.json must define primary pool');
    assert.ok(Array.isArray(termBasket.researchPools), 'terminal-config-basket.json must define researchPools array');
  });
});

test('T1-OPS-2 [P0-8c]: CI workflow paper-native-engine.yml installs research/live deps and executes cockpit.test.mjs & live tests', async () => {
  const yml = await readFile(join(ROOT, '.github/workflows/paper-native-engine.yml'), 'utf8');
  assert.ok(yml.includes('cockpit.test.mjs'), 'CI workflow must execute research/live/cockpit/cockpit.test.mjs');
  assert.ok(
    yml.includes('npm ci') || yml.includes('npm install'),
    'CI workflow must install research/live npm dependencies before cockpit/live tests'
  );
  assert.ok(yml.includes('rpc-budget.test.mjs') || yml.includes('research/live/*.test.mjs'), 'CI workflow must cover full live test suite');
});

test('T1-OPS-3 [P0-8d]: raw capture GC deletes expired unreferenced capture dirs while preserving dlmm-idl.json and referenced captures', async () => {
  const rawGc = await importRepoModule('research/live/raw-gc.mjs');
  const gcFn = rawGc.pruneRawCaptures || rawGc.gcRawCaptures || rawGc.cleanupRawCaptures;
  assert.equal(typeof gcFn, 'function', 'research/live/raw-gc.mjs must export pruneRawCaptures');

  await withTempDir('e2e-raw-gc-', async dir => {
    const rawDir = join(dir, 'data/raw');
    const liveDir = join(dir, 'data/live');
    await mkdir(rawDir, {recursive: true});
    await mkdir(join(liveDir, 'PoolA'), {recursive: true});

    const idlFile = join(rawDir, 'dlmm-idl.json');
    await writeFile(idlFile, '{"version":"0.1.0"}');

    const refDir = join(rawDir, 'accounts-ref-1');
    const expUnrefAccounts = join(rawDir, 'accounts-old-1');
    const expUnrefSwaps = join(rawDir, 'swaps-old-1');
    const expUnrefRefs = join(rawDir, 'references-old-1');
    const freshUnref = join(rawDir, 'accounts-fresh-1');

    for (const d of [refDir, expUnrefAccounts, expUnrefSwaps, expUnrefRefs, freshUnref]) {
      await mkdir(d, {recursive: true});
      await writeFile(join(d, 'manifest.json'), '{}');
    }

    // Backdate expired/referenced dirs to 48 hours ago
    const oldDate = new Date(Date.now() - 48 * 3600 * 1000);
    for (const d of [refDir, expUnrefAccounts, expUnrefSwaps, expUnrefRefs]) {
      await utimes(d, oldDate, oldDate);
    }

    const stateObj = {
      pool: 'PoolA',
      streams: {
        market: {
          status: 'CAPTURED_UNVERIFIED',
          evidence: {capture: 'data/raw/accounts-ref-1'}
        }
      },
      history: {}
    };
    await writeFile(join(liveDir, 'PoolA/state.json'), JSON.stringify(stateObj));

    assert.equal(typeof rawGc.collectReferencedCaptures, 'function', 'raw-gc.mjs must export collectReferencedCaptures');
    const protectedNames = rawGc.collectReferencedCaptures(stateObj);
    await gcFn({
      rawDir,
      protectedNames,
      retentionMs: 3600_000,
      nowMs: Date.now()
    });

    // dlmm-idl.json, referenced old dir, and fresh dir MUST remain
    assert.ok((await stat(idlFile)).isFile(), 'dlmm-idl.json must NEVER be deleted by raw GC');
    assert.ok((await stat(refDir)).isDirectory(), 'referenced capture accounts-ref-1 must be preserved');
    assert.ok((await stat(freshUnref)).isDirectory(), 'fresh unreferenced capture within retention must be preserved');

    // Expired unreferenced capture dirs MUST be deleted
    for (const gone of [expUnrefAccounts, expUnrefSwaps, expUnrefRefs]) {
      await assert.rejects(() => stat(gone), {code: 'ENOENT'}, `expired unreferenced capture ${gone} must be pruned`);
    }
  });
});

test('T1-OPS-4 [P1-7a / P1-7b]: rpc-budget grant.lock and terminal-runtime acquireWriterLock recover stale dead-PID locks without clobbering fresh locks', async () => {
  const {sharedRpcBudget} = await importRepoModule('research/live/rpc-budget.mjs');
  const {acquireWriterLock} = await importRepoModule('research/live/terminal-runtime.mjs');

  await withTempDir('e2e-locks-', async dir => {
    // 1. Stale grant.lock left by dead PID 99999999 + old mtime
    const grantDir = join(dir, 'budget');
    await mkdir(grantDir, {recursive: true});
    const grantLock = join(grantDir, 'grant.lock');
    await writeFile(grantLock, '99999999:1000');
    const past = new Date(Date.now() - 30_000);
    await utimes(grantLock, past, past);

    const requestSlot = sharedRpcBudget({directory: grantDir, spacingMs: 250});
    await requestSlot(Date.now() + 2000);

    // 2. Fresh empty writer.lock (e.g. live process between open('wx') and writeFile(pid)) must NOT be immediately unlinked
    const lockPath = join(dir, 'writer.lock');
    await writeFile(lockPath, ''); // fresh mtime = now, empty content
    await assert.rejects(
      () => acquireWriterLock(lockPath),
      /EEXIST/,
      'fresh empty writer.lock within grace window must not be clobbered'
    );

    // 3. Stale dead-PID writer.lock must be recovered cleanly
    await writeFile(lockPath, '99999999');
    await utimes(lockPath, past, past);
    const h = await acquireWriterLock(lockPath);
    try {
      await h.writeFile(String(process.pid));
    } finally {
      await h.close();
    }
  });
});

test('T1-OPS-5 [P1-7c]: paper-history-store uncommitted crash tail recovery resolves PAPER_HISTORY_ORPHAN_CONFLICT on restart', async () => {
  const {createSnapshotStore} = await importRepoModule('research/live/paper-history-store.mjs');
  const {readFile: fsRead, writeFile: fsWrite, rename: fsRename, mkdir: fsMkdir} = await import('node:fs/promises');

  const mkState = (n, slot = n) => ({
    scope: 'PAPER_SNAPSHOT_FIXED_SHARE_ONLY',
    executionReady: false,
    pnlReady: false,
    id: 'run-e2e',
    pool: 'PoolE2E',
    snapshotCount: n,
    last: {slot, proof: {}},
    rows: Array.from({length: 8}, (_, i) => ({mode: String(i), status: 'HOLD_ONLY', points: [{slot, navYRaw: '100'}]}))
  });

  await withTempDir('e2e-orphan-', async dir => {
    await fsMkdir(dir, {recursive: true});
    const read = async p => fsRead(p, 'utf8');
    const atomic = async (p, v) => {
      const tmp = `${p}.tmp`;
      await fsWrite(tmp, JSON.stringify(v));
      await fsRename(tmp, p);
    };

    const store = createSnapshotStore({read, atomic, withHistory: true});
    const s1 = await store.save(dir, mkState(1, 100), null);

    // Simulate crash: history shard receives record #2 (slot 101), but checkpoint.json is NOT updated (stays at #1)
    const shardPath = join(dir, 'history-000000.json');
    const s1Records = JSON.parse(await fsRead(shardPath, 'utf8'));
    assert.equal(s1Records.length, 1);
    // Write uncommitted orphan record #2 via createPaperHistoryStore directly without updating checkpoint.json
    const {createPaperHistoryStore} = await importRepoModule('research/live/paper-history-store.mjs');
    const histOnly = createPaperHistoryStore({read, atomic});
    await histOnly.append(dir, mkState(2, 101), s1);

    // Restart: load checkpoint (sequence=1), then save new live slot 102 for sequence=2
    const loaded = await store.load(dir, 'run-e2e', 'PoolE2E');
    assert.equal(loaded.snapshotCount, 1);
    const recovered = await store.save(dir, mkState(2, 102), loaded);
    assert.equal(recovered.snapshotCount, 2);
    assert.equal(recovered.last.slot, 102);

    // Verify full chain integrity after recovery
    const verified = await histOnly.verify(dir, recovered);
    assert.equal(verified.status, 'LOCAL_HISTORY_CHAIN_VERIFIED');
    assert.equal(verified.records, 2);
  });
});

test('T1-OPS-6 [P1-7d / P1-7e]: deploy-vps-dlmm.sh & sync-vps-logs.sh remove hardcoded IP, fix permissions, and escape remote ssh arguments', async () => {
  const deploySrc = await readFile(join(ROOT, 'scripts/deploy-vps-dlmm.sh'), 'utf8');
  const syncSrc = await readFile(join(ROOT, 'scripts/sync-vps-logs.sh'), 'utf8');

  // Syntax checks
  await execFileAsync('bash', ['-n', join(ROOT, 'scripts/deploy-vps-dlmm.sh')]);
  await execFileAsync('bash', ['-n', join(ROOT, 'scripts/sync-vps-logs.sh')]);

  // No hardcoded production IP
  assert.equal(deploySrc.includes('198.84.126.51'), false, 'deploy-vps-dlmm.sh must not hardcode production IP');
  assert.equal(syncSrc.includes('198.84.126.51'), false, 'sync-vps-logs.sh must not hardcode production IP');

  // Safe non-root permissions for dlmm-idl.json / data/raw or rsync --chmod
  assert.ok(
    deploySrc.includes('--chmod=') || deploySrc.includes('chmod 644') || deploySrc.includes('chown -R dlmm:dlmm /opt/autoresearch-dlmm/data'),
    'deploy-vps-dlmm.sh must ensure dlmm user can read synced data/raw/dlmm-idl.json under umask 077'
  );

  // Opaque-box injection / word-splitting test on sync-vps-logs.sh using mock ssh & rsync in PATH
  await withTempDir('e2e-sync-esc-', async dir => {
    const binDir = join(dir, 'bin');
    const destDir = join(dir, 'dest');
    const pwnFile = join(dir, 'INJECTED_MARKER');
    const sshLog = join(dir, 'ssh_args.log');
    await mkdir(binDir, {recursive: true});
    await mkdir(destDir, {recursive: true});

    await writeFile(
      join(binDir, 'rsync'),
      '#!/usr/bin/env bash\nexit 0\n',
      {mode: 0o755}
    );
    await writeFile(
      join(binDir, 'ssh'),
      `#!/usr/bin/env bash
printf '%s\n' "$*" >> "${sshLog}"
# Evaluate remote command string like real OpenSSH sshd does
remote_cmd="\${@: -1}"
if [[ "$remote_cmd" == *"journalctl"* ]]; then
  # If unescaped '; touch ...' leaked into top-level shell, eval would execute it!
  bash -c "$remote_cmd" 2>/dev/null || true
  echo "mock-journal-line"
fi
exit 0
`,
      {mode: 0o755}
    );

    const maliciousSince = `24 hours ago; touch ${pwnFile}`;
    await execFileAsync(
      'bash',
      [
        join(ROOT, 'scripts/sync-vps-logs.sh'),
        '--host',
        'dlmm@example.invalid',
        '--dest',
        destDir,
        '--journal-since',
        maliciousSince
      ],
      {
        cwd: ROOT,
        env: {...process.env, PATH: `${binDir}:${process.env.PATH}`}
      }
    );

    // The injected file MUST NOT exist if printf '%q ' escaped --journal-since properly!
    await assert.rejects(
      () => stat(pwnFile),
      {code: 'ENOENT'},
      'sync-vps-logs.sh must escape remote ssh arguments with printf %q to prevent command injection'
    );

    // Verify mock ssh was actually invoked with journalctl and target host
    const sshLogContent = await readFile(sshLog, 'utf8');
    assert.ok(sshLogContent.includes('journalctl'), 'sync-vps-logs.sh must invoke ssh with journalctl');
    assert.ok(sshLogContent.includes('dlmm@example.invalid'), 'sync-vps-logs.sh must pass --host dlmm@example.invalid to ssh');
  });
});

test('T1-OPS-7 [P2-Ops]: start-cockpit.sh cleans up background collector on exit (no exec orphan) and patch-bigint-buffer throws RangeError on width overflow', async () => {
  // 1. patch-bigint-buffer.mjs overflow RangeError test in isolated temp file
  await withTempDir('e2e-bigint-patch-', async dir => {
    const target = join(dir, 'node.js');
    await writeFile(target, 'exports.toBigIntLE = function() {};\n', 'utf8');
    await execFileAsync(process.execPath, [join(ROOT, 'scripts/patch-bigint-buffer.mjs'), target]);

    const req = createRequire(import.meta.url);
    const patched = req(target);

    assert.equal(patched.toBigIntLE(patched.toBufferLE(0n, 8)), 0n);
    const max64 = (1n << 64n) - 1n;
    assert.equal(patched.toBigIntLE(patched.toBufferLE(max64, 8)), max64);
    assert.equal(patched.toBigIntBE(patched.toBufferBE(max64, 8)), max64);

    assert.throws(() => patched.toBufferLE(1n << 64n, 8), RangeError, 'toBufferLE overflow must throw RangeError');
    assert.throws(() => patched.toBufferBE(1n << 64n, 8), RangeError, 'toBufferBE overflow must throw RangeError');
    assert.throws(() => patched.toBufferLE(256n, 1), RangeError, '1-byte overflow must throw RangeError');
  });

  // 2. start-cockpit.sh no-exec cleanup test using isolated temp workspace + stub node
  await execFileAsync('bash', ['-n', join(ROOT, 'scripts/start-cockpit.sh')]);
  await withTempDir('e2e-start-cockpit-', async dir => {
    await mkdir(join(dir, 'scripts'), {recursive: true});
    await mkdir(join(dir, 'data'), {recursive: true});
    await mkdir(join(dir, 'research/live/cockpit'), {recursive: true});
    const scriptCopy = join(dir, 'scripts/start-cockpit.sh');
    await copyFile(join(ROOT, 'scripts/start-cockpit.sh'), scriptCopy);
    await chmod(scriptCopy, 0o755);

    // Create minimal config so start-cockpit.sh spawns background collector
    await writeFile(join(dir, 'data/live-config-basket.json'), '{}');
    const collectorPidFile = join(dir, 'collector.pid');

    // Stub node script that behaves differently for port probe (-e), state-service.mjs, and cockpit-server.mjs
    const stubNode = join(dir, 'stub-node.sh');
    await writeFile(
      stubNode,
      `#!/usr/bin/env bash
if [ "\${1:-}" = "-e" ]; then
  exit 1 # port not listening
fi
if [[ "\${1:-}" == *"state-service.mjs"* ]]; then
  echo $$ > "${collectorPidFile}"
  trap 'exit 0' TERM INT
  while true; do sleep 0.1; done
fi
if [[ "\${1:-}" == *"cockpit-server.mjs"* ]]; then
  sleep 0.4
  exit 0
fi
exit 0
`,
      {mode: 0o755}
    );

    await execFileAsync('bash', [scriptCopy], {
      cwd: dir,
      env: {...process.env, NODE_BIN: stubNode, LIVE_PORT: '19888', COCKPIT_PORT: '19891'}
    });

    // Give kernel a moment to reap the terminated collector process
    await new Promise(r => setTimeout(r, 200));
    const colPid = Number((await readFile(collectorPidFile, 'utf8')).trim());
    assert.ok(Number.isInteger(colPid) && colPid > 0);
    let alive = true;
    try {
      process.kill(colPid, 0);
    } catch (e) {
      if (e.code === 'ESRCH') alive = false;
    }
    if (alive) {
      try { process.kill(colPid, 'SIGKILL'); } catch {}
    }
    assert.equal(alive, false, `start-cockpit.sh must terminate background collector PID ${colPid} on exit (no exec orphan)`);
  });
});
