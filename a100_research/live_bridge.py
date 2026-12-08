from __future__ import annotations; import datetime as dt; import hashlib; import json; import os; from pathlib import Path; import shutil
import subprocess; import tempfile; from typing import Any, Iterator; from urllib.parse import urlparse; import pyarrow as pa; import pyarrow.parquet as pq
from .schemas import HEX64_RE, IDL_BLOB, POOL_RE, SCHEMAS; from .warehouse import sha256_file, verify_revision
def _iso_to_ms(iso_str: str | None) -> int | None:
    if not iso_str or not isinstance(iso_str, str):
        return None
    s = iso_str.strip()
    try:
        parsed = dt.datetime.fromisoformat(s[:-1] + '+00:00' if s.endswith('Z') else s)
        return int(round((parsed if parsed.tzinfo else parsed.replace(tzinfo=dt.timezone.utc)).timestamp() * 1000.0))
    except ValueError:
        return None
def _ms_to_utc_day(ms: int) -> str:
    return dt.datetime.fromtimestamp(ms / 1000.0, tz=dt.timezone.utc).strftime('%Y-%m-%d')
def _day_bounds_ms(day_str: str) -> tuple[int, int]:
    lo = int(dt.datetime.strptime(day_str, '%Y-%m-%d').replace(tzinfo=dt.timezone.utc).timestamp() * 1000); return (lo, lo + 86400000)
def _idl_git_blob_sha1(path: Path) -> str:
    raw = path.read_bytes(); return hashlib.sha1(f'blob {len(raw)}\x00'.encode('ascii') + raw).hexdigest()
def _redact_url(raw_url: str | None) -> dict[str, Any]:
    if not raw_url:
        return {'configured': False, 'scheme': None, 'host': None}
    try:
        u = urlparse(raw_url)
        return {'configured': bool(u.scheme and u.hostname), 'scheme': u.scheme, 'host': u.hostname, 'isPublicMainnetDefault': u.hostname == 'api.mainnet-beta.solana.com'}
    except Exception:
        return {'configured': False, 'scheme': None, 'host': None}
def preflight_live_environment(repo_root: Path, live_config_path: Path | None=None, terminal_config_path: Path | None=None) -> dict[str, Any]:
    repo_root = Path(repo_root).resolve(); data_dir = repo_root / 'data'
    l_cfg = Path(live_config_path) if live_config_path else data_dir / 'live-config-basket.json'
    t_cfg = Path(terminal_config_path) if terminal_config_path else data_dir / 'terminal-config-basket.json'
    l_cfg = l_cfg if l_cfg.is_absolute() else repo_root / l_cfg; t_cfg = t_cfg if t_cfg.is_absolute() else repo_root / t_cfg; checks, blockers = ([], [])
    node_bin, node_ver, node_ok = (os.environ.get('NODE_BIN') or shutil.which('node'), None, False)
    if node_bin:
        try:
            node_ver = subprocess.run([node_bin, '--version'], capture_output=True, text=True, timeout=5).stdout.strip()
            node_ok = int(node_ver.lstrip('v').split('.')[0]) >= 20
        except Exception:
            node_ok = False
    checks.append({'id': 'node_runtime', 'ok': node_ok, 'version': node_ver})
    if not node_ok:
        blockers.append('NODE_22_REQUIRED')
    live_nm = repo_root / 'research' / 'live' / 'node_modules'
    missing_pkgs = [p for p in ('@meteora-ag/dlmm', '@solana/web3.js', '@solana/spl-token', '@coral-xyz/anchor') if not (live_nm / p).exists() and (not (repo_root / 'node_modules' / p).exists())]
    checks.append({'id': 'live_node_modules', 'ok': not missing_pkgs, 'missing': missing_pkgs})
    if missing_pkgs:
        blockers.append('LIVE_SDK_DEPENDENCIES_MISSING')
    idl_file = data_dir / 'raw' / 'dlmm-idl.json'; idl_ok = idl_file.is_file() and _idl_git_blob_sha1(idl_file) == IDL_BLOB
    checks.append({'id': 'pinned_idl', 'ok': idl_ok, 'path': str(idl_file.relative_to(repo_root)) if idl_file.exists() else 'data/raw/dlmm-idl.json'})
    if not idl_ok:
        blockers.append('PINNED_DLMM_IDL_MISSING_OR_MISMATCH')
    for cid, cpath in (('live_config', l_cfg), ('terminal_config', t_cfg)):
        if cpath.is_file():
            try:
                pl = json.loads(cpath.read_text(encoding='utf-8')); pool = pl.get('pool')
                ok = isinstance(pool, str) and POOL_RE.fullmatch(pool) is not None
                checks.append({'id': cid, 'ok': ok, 'path': str(cpath), 'pool': pool, 'researchPoolsCount': len(pl.get('researchPools') or [])})
                if not ok:
                    blockers.append(f'{cid.upper()}_INVALID_POOL')
            except Exception:
                checks.append({'id': cid, 'ok': False, 'path': str(cpath)}); blockers.append(f'{cid.upper()}_MALFORMED_JSON')
        else:
            checks.append({'id': cid, 'ok': False, 'path': str(cpath)}); blockers.append(f'{cid.upper()}_MISSING')
    rpc_info = _redact_url(os.environ.get('SOLANA_RPC_URL')); checks.append({'id': 'solana_rpc_env', 'ok': rpc_info['configured'], **rpc_info})
    if not rpc_info['configured']:
        blockers.append('SOLANA_RPC_URL_NOT_SET')
    raw_dir, live_dir = (data_dir / 'raw', data_dir / 'live')
    return {'readyForStartSh': not blockers, 'blockers': blockers, 'checks': checks, 'localArchive': {'rawAccountCaptures': len(list(raw_dir.glob('accounts-*'))) if raw_dir.is_dir() else 0, 'rawSwapCaptures': len(list(raw_dir.glob('swaps-*'))) if raw_dir.is_dir() else 0, 'liveStatePools': [p.name for p in sorted(live_dir.iterdir()) if p.is_dir()] if live_dir.is_dir() else []}}
_NODE_DECODE_SCRIPT = "\nimport {createWriteStream, readFileSync} from 'node:fs';\nimport {readFile} from 'node:fs/promises';\nimport {join} from 'node:path';\nimport {createHash} from 'node:crypto';\nimport {createRequire} from 'node:module';\nimport {readCapture, decodePool, PROGRAM, IDL_BLOB, blob} from './research/live/inspect-pool.mjs';\nimport {decodeBins} from './research/live/inspect-bins.mjs';\nimport {resolveReadMessage} from './research/live/transaction-version.mjs';\nimport {verifyIndexPages} from './research/live/history-index-evidence.mjs';\nimport {collapseSingleSwapTwin} from './research/live/paper-event-core.mjs';\n\nconst req = createRequire(new URL('./research/live/inspect-swaps.mjs', import.meta.url));\nconst anchor = req('@coral-xyz/anchor'), bs58Mod = req('bs58'), bs58 = bs58Mod.decode ? bs58Mod : bs58Mod.default, {PublicKey} = req('@solana/web3.js');\nconst payload = JSON.parse(readFileSync(process.argv[1], 'utf8'));\nconst idlBytes = await readFile(payload.idl);\nif (blob(idlBytes) !== IDL_BLOB) throw new Error('pinned IDL mismatch');\nconst idl = JSON.parse(idlBytes), coder = new anchor.BorshCoder(idl), parser = new anchor.EventParser(PROGRAM, coder);\nconst swapDiscs = idl.instructions.filter(x => /^swap/i.test(x.name)).map(x => Buffer.from(x.discriminator)), TAG = Buffer.from('e445a52e51cb9a1d', 'hex');\nconst sha = b => createHash('sha256').update(b).digest('hex'), key = v => new PublicKey(v).toBase58(), assert = (v, m) => { if (!v) throw new Error(m); };\nconst u = (v, bits = 64) => { const n = BigInt(v.toString()); assert(n >= 0n && n < (1n << BigInt(bits)), 'invalid uint'); return n.toString(); };\nconst i32 = v => { assert(Number.isInteger(v) && v >= -2147483648 && v <= 2147483647, 'invalid bin id'); return v; };\n\nfunction normalize(e, pool) {\n  const d = e.data;\n  if (!['Swap', 'Swap2Evt'].includes(e.name) || key(d.lb_pair) !== pool) return null;\n  assert(typeof d.swap_for_y === 'boolean', 'direction absent');\n  const row = {event: e.name, pool, from: key(d.from), startBinId: i32(d.start_bin_id), endBinId: i32(d.end_bin_id), swapForY: d.swap_for_y, direction: d.swap_for_y ? 'X_TO_Y' : 'Y_TO_X', amountInRaw: u(d.amount_in), amountOutRaw: u(d.amount_out), feeBpsFieldRaw: u(d.fee_bps, 128), protocolFeeRaw: u(d.protocol_fee), hostFeeRaw: u(d.host_fee), perBinStatus: 'UNAVAILABLE'};\n  if (e.name === 'Swap2Evt') { assert(typeof d.fees_on_input === 'boolean' && typeof d.fees_on_token_x === 'boolean', 'fee flags'); Object.assign(row, {amountLeftRaw: u(d.amount_left), mmFeeRaw: u(d.mm_fee), limitOrderFeeRaw: u(d.limit_order_fee), feeOnInput: d.fees_on_input, feeToken: d.fees_on_token_x ? 'X' : 'Y'}); }\n  else Object.assign(row, {legacyFeeRaw: u(d.fee), mmFeeRaw: null, feeToken: null});\n  return row;\n}\n\nconst out = createWriteStream(payload.outPath, {encoding: 'utf8'});\nconst writeLine = obj => new Promise(res => out.write(JSON.stringify(obj) + '\n') ? res() : out.once('drain', res));\n\nfor (const dir of payload.accountDirs) {\n  try {\n    const {m, accounts} = await readCapture(dir), raw = accounts.get(m.pool);\n    assert(raw && !raw.executable && raw.owner.equals(PROGRAM), 'Pool owner mismatch');\n    const ctx = {m, accounts, coder: coder.accounts, pair: coder.accounts.decode('LbPair', raw.data)}, p = ctx.pair;\n    const feeState = (p?.parameters && p?.v_parameters) ? {static: {base_factor: String(p.parameters.base_factor ?? 0), base_fee_power_factor: String(p.parameters.base_fee_power_factor ?? 0), variable_fee_control: String(p.parameters.variable_fee_control ?? 0), protocol_share: String(p.parameters.protocol_share ?? 0)}, variable: {volatility_accumulator: String(p.v_parameters.volatility_accumulator ?? 0)}} : null;\n    await writeLine({kind: 'market', dir, manifest: ctx.m, identity: decodePool(ctx), bins: decodeBins(ctx), feeState});\n  } catch (e) { await writeLine({kind: 'error', dir, reason: String(e?.message || e)}); }\n}\n\nconst txCache = new Map(), blkCache = new Map();\nfor (const dir of payload.swapDirs) {\n  try {\n    const m = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));\n    assert(m.schemaVersion === 1 && m.commitment === 'finalized' && key(m.pool) === m.pool && Array.isArray(m.files) && Array.isArray(m.signatures), 'invalid manifest');\n    if (m.position && key(m.position)) continue;\n    const files = new Map();\n    for (const f of m.files) { assert(typeof f.file === 'string' && /^(signatures-\\d+|block-\\d+|tx-[1-9A-HJ-NP-Za-km-z]{64,88})\\.json$/.test(f.file) && !files.has(f.file), 'invalid evidence path'); files.set(f.file, f); }\n    const load = async (file, method, param) => {\n      const f = files.get(file); assert(f && f.method === method && f.params?.[0] === param && f.params?.[1]?.commitment === 'finalized', 'mismatched finalized evidence');\n      const b = await readFile(join(dir, file)); assert(sha(b) === f.sha256, 'hash mismatch');\n      const p = JSON.parse(b); assert(p.jsonrpc === '2.0' && p.id === f.requestId && !p.error && p.result != null, 'invalid rpc payload');\n      return p.result;\n    };\n    const gaps = [...(m.gaps ?? [])];\n    try {\n      const pages = [];\n      for (const file of [...files.keys()].filter(k => k.startsWith('signatures-')).sort((a, b) => Number(a.slice(11, -5)) - Number(b.slice(11, -5)))) pages.push({file, request: files.get(file), rows: await load(file, 'getSignaturesForAddress', m.indexAddress)});\n      verifyIndexPages(m, pages);\n    } catch { gaps.push({reason: 'HISTORY_INDEX_EVIDENCE_INVALID'}); }\n    const seen = new Set(), transactions = [], events = [];\n    for (const s of m.signatures) {\n      try {\n        assert(typeof s.signature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(s.signature) && Number.isSafeInteger(s.slot) && s.slot >= 0 && !seen.has(s.signature), 'bad sig');\n        seen.add(s.signature);\n        const ck = `${m.pool}:${s.signature}:${files.get('tx-' + s.signature + '.json')?.sha256 || ''}:${files.get('block-' + s.slot + '.json')?.sha256 || ''}`;\n        let hit = txCache.get(ck);\n        if (!hit) {\n          const tx = await load('tx-' + s.signature + '.json', 'getTransaction', s.signature);\n          assert(tx.slot === s.slot && tx.transaction.signatures[0] === s.signature && tx.meta && JSON.stringify(s.err) === JSON.stringify(tx.meta.err) && s.blockTime === tx.blockTime, 'tx mismatch');\n          const bk = `${s.slot}:${files.get('block-' + s.slot + '.json')?.sha256 || ''}`;\n          let sigs = blkCache.get(bk);\n          if (!sigs) { const b = await load('block-' + s.slot + '.json', 'getBlock', s.slot); assert(Array.isArray(b.signatures) && new Set(b.signatures).size === b.signatures.length, 'bad block'); sigs = b.signatures; if (blkCache.size > 4000) blkCache.clear(); blkCache.set(bk, sigs); }\n          const txIndex = sigs.indexOf(s.signature); assert(txIndex >= 0, 'tx missing in block');\n          const {meta, msg, keys, version} = resolveReadMessage(tx);\n          const record = {signature: s.signature, slot: s.slot, txIndex, blockTime: tx.blockTime, transactionVersion: version, success: meta.err === null, networkFeeLamports: Number.isSafeInteger(meta.fee) ? String(meta.fee) : null, eventCount: 0};\n          const txGaps = [], txEvents = [];\n          if (record.success) {\n            const cpi = [], logs = [];\n            for (const g of meta.innerInstructions ?? []) for (const [ii, ix] of g.instructions.entries()) {\n              if (keys[ix.programIdIndex] !== PROGRAM.toBase58() || typeof ix.data !== 'string') continue;\n              const raw = Buffer.from(bs58.decode(ix.data)); if (raw.length < 8 || !raw.subarray(0, 8).equals(TAG)) continue;\n              const e = coder.events.decode(raw.subarray(8).toString('base64')); if (!e) { txGaps.push({signature: s.signature, reason: 'UNKNOWN_CPI_EVENT'}); continue; }\n              const row = normalize(e, m.pool); if (row) cpi.push({...row, outerIndex: g.index, innerIndex: ii, source: 'CPI'});\n            }\n            if (Array.isArray(meta.logMessages)) { for (const e of parser.parseLogs(meta.logMessages)) { const row = normalize(e, m.pool); if (row) logs.push({...row, outerIndex: null, innerIndex: null, source: 'LOG'}); } }\n            else txGaps.push({signature: s.signature, reason: 'LOGS_UNAVAILABLE'});\n            const fp = r => JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => !['outerIndex', 'innerIndex', 'source'].includes(k))));\n            if (cpi.length && logs.length && JSON.stringify(cpi.map(fp)) !== JSON.stringify(logs.map(fp))) txGaps.push({signature: s.signature, reason: 'CPI_LOG_EVENT_MISMATCH'});\n            if (!cpi.length && logs.length) txGaps.push({signature: s.signature, reason: 'LOG_ONLY_NO_INSTRUCTION_PATH'});\n            let calls = 0;\n            for (const ix of [...(msg.instructions ?? []), ...(meta.innerInstructions ?? []).flatMap(g => g.instructions)]) {\n              if (keys[ix.programIdIndex] === PROGRAM.toBase58() && keys[ix.accounts?.[0]] === m.pool && typeof ix.data === 'string') { const d = Buffer.from(bs58.decode(ix.data)); if (swapDiscs.some(t => d.subarray(0, t.length).equals(t))) calls++; }\n            }\n            const rows = collapseSingleSwapTwin(cpi.length ? cpi : logs, calls);\n            if (calls !== rows.length) txGaps.push({signature: s.signature, reason: 'SWAP_CALL_EVENT_COUNT_MISMATCH', calls, events: rows.length});\n            if (meta.innerInstructions == null) txGaps.push({signature: s.signature, reason: 'INNER_INSTRUCTIONS_UNAVAILABLE'});\n            rows.forEach((row, ei) => txEvents.push({...row, signature: s.signature, slot: s.slot, txIndex, eventIndex: ei, blockTime: tx.blockTime, id: `${s.signature}:${row.source}:${row.outerIndex ?? 'unknown'}:${row.innerIndex ?? ei}`}));\n            record.eventCount = rows.length; record.swapCalls = calls;\n          }\n          hit = {record, txGaps, txEvents}; if (txCache.size > 50000) txCache.clear(); txCache.set(ck, hit);\n        }\n        transactions.push(hit.record); gaps.push(...hit.txGaps); events.push(...hit.txEvents);\n      } catch (e) { gaps.push({signature: s.signature, reason: 'TRANSACTION_INSPECTION_FAILED', detail: String(e?.message || e).slice(0, 180)}); }\n    }\n    await writeLine({kind: 'swap', dir, decoded: {pool: m.pool, idlBlob: IDL_BLOB, position: null, gaps, transactions, events}});\n  } catch (e) { await writeLine({kind: 'error', dir, reason: String(e?.message || e)}); }\n}\nawait new Promise(res => out.end(res));\n"
def _iter_decoded_raw_captures_via_node(repo_root: Path, idl_path: Path, account_dirs: list[Path], swap_dirs: list[Path]) -> Iterator[dict[str, Any]]:
    if not account_dirs and (not swap_dirs):
        return
    node_bin = os.environ.get('NODE_BIN') or shutil.which('node')
    if not node_bin or not idl_path.is_file():
        yield {'kind': 'error', 'reason': 'NODE_OR_IDL_UNAVAILABLE'}; return
    with tempfile.TemporaryDirectory(prefix='dlmm_live_bridge_') as tmp_dir:
        in_p, out_p = (Path(tmp_dir) / 'input.json', Path(tmp_dir) / 'output.jsonl')
        in_p.write_text(json.dumps({'idl': str(idl_path), 'outPath': str(out_p), 'accountDirs': [str(p) for p in account_dirs], 'swapDirs': [str(p) for p in swap_dirs]}), encoding='utf-8')
        proc = subprocess.run([node_bin, '--input-type=module', '-e', _NODE_DECODE_SCRIPT, str(in_p)], cwd=str(repo_root), capture_output=True, text=True)
        if proc.returncode != 0:
            yield {'kind': 'error', 'reason': proc.stderr.strip() or f'NODE_EXIT_{proc.returncode}'}; return
        if out_p.is_file():
            for line in out_p.read_text(encoding='utf-8').splitlines():
                if line.strip():
                    yield json.loads(line)
def _extract_snapshot_bundle(identity: dict[str, Any], bins_report: dict[str, Any], observed_ms: int, source_sha: str, fee_state: dict[str, Any] | None=None) -> dict[str, Any] | None:
    pool = identity.get('pool')
    if not isinstance(pool, str) or POOL_RE.fullmatch(pool) is None or bins_report.get('status') != 'BITMAP_COVERAGE_CHECKED_UNVERIFIED' or (identity.get('slot') != bins_report.get('slot')):
        return None
    sides = identity.get('sides') or []
    if len(sides) == 2 and 'decimals' in sides[0] and ('decimals' in sides[1]):
        dx, dy = (int(sides[0]['decimals']), int(sides[1]['decimals']))
    elif 'decimalsX' in identity and 'decimalsY' in identity:
        dx, dy = (int(identity['decimalsX']), int(identity['decimalsY']))
    else:
        return None
    slot, mint_x, mint_y, active_id, bin_step = (int(identity['slot']), str(identity['mintX']), str(identity['mintY']), int(identity['activeId']), int(identity['binStep']))
    cov, arrays = (bins_report.get('coverage') or {}, bins_report.get('arrays') or [])
    exp_a, dec_a = (int(cov.get('expected', len(arrays))), int(cov.get('decoded', len(arrays))))
    if exp_a != dec_a or cov.get('missing', 0) != 0 or cov.get('unsupported', 0) != 0:
        return None
    src_hash = source_sha if isinstance(source_sha, str) and HEX64_RE.fullmatch(source_sha) else hashlib.sha256(f'{pool}:{slot}:{observed_ms}'.encode()).hexdigest()
    dec_hash = hashlib.sha256(json.dumps({'pool': pool, 'slot': slot, 'activeId': active_id, 'arrays': len(arrays)}, sort_keys=True).encode()).hexdigest()
    day_str, idl_b = (_ms_to_utc_day(observed_ms), str(identity.get('idlBlob') or IDL_BLOB))
    pool_row = {'pool': pool, 'day': day_str, 'source_sha256': src_hash, 'idlBlob': idl_b, 'mintX': mint_x, 'mintY': mint_y, 'feeStateJson': json.dumps(fee_state, separators=(',', ':')) if fee_state else None, 'decoded_sha256': dec_hash, 'slot': slot, 'observedAtMs': int(observed_ms), 'decimalsX': dx, 'decimalsY': dy, 'activeId': active_id, 'binStep': bin_step, 'expectedArrays': exp_a, 'decodedArrays': dec_a}
    bin_rows = [{'pool': pool, 'day': day_str, 'source_sha256': src_hash, 'idlBlob': idl_b, 'mintX': mint_x, 'mintY': mint_y, 'arrayAddress': str(arr.get('address') or 'Arr' + '1' * 41), 'amountXRaw': str(b.get('amountXRaw', '0')), 'amountYRaw': str(b.get('amountYRaw', '0')), 'priceQ64Raw': str(b['priceQ64Raw']), 'liquiditySupplyRaw': str(b.get('liquiditySupplyRaw', '0')), 'feeXPerTokenRaw': str(b.get('feeXPerTokenRaw', '0')), 'feeYPerTokenRaw': str(b.get('feeYPerTokenRaw', '0')), 'openOrderAmountRaw': None if b.get('openOrderAmountRaw') is None else str(b['openOrderAmountRaw']), 'totalProcessingOrderAmountRaw': None if b.get('totalProcessingOrderAmountRaw') is None else str(b['totalProcessingOrderAmountRaw']), 'processedOrderRemainingAmountRaw': None if b.get('processedOrderRemainingAmountRaw') is None else str(b['processedOrderRemainingAmountRaw']), 'slot': slot, 'observedAtMs': int(observed_ms), 'decimalsX': dx, 'decimalsY': dy, 'activeId': active_id, 'binStep': bin_step, 'arrayIndex': int(arr.get('index', 0)), 'arrayVersion': int(arr.get('version', 2)), 'binId': int(b['binId'])} for arr in arrays for b in arr.get('bins') or ()]
    return {'pool': pool, 'day': day_str, 'slot': slot, 'observedAtMs': int(observed_ms), 'pool_row': pool_row, 'bin_rows': bin_rows} if bin_rows else None
def _extract_decoded_swaps(decoded: dict[str, Any], pool_filter: str | None=None) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    pool = decoded.get('pool')
    if not isinstance(pool, str) or POOL_RE.fullmatch(pool) is None or (pool_filter and pool != pool_filter) or (decoded.get('position') is not None) or decoded.get('gaps'):
        return ([], [])
    tx_rows, swap_rows, tx_map = ([], [], {})
    for tx in decoded.get('transactions') or ():
        sig, bt, slot = (tx.get('signature'), tx.get('blockTime'), tx.get('slot'))
        if not isinstance(sig, str) or bt is None or slot is None:
            continue
        ok = tx.get('success') is True
        rec = {'pool': pool, 'day': _ms_to_utc_day(int(bt) * 1000), 'source_sha256': hashlib.sha256(sig.encode()).hexdigest(), 'signature': sig, 'decodeStatus': 'DECODED_UNVERIFIED' if ok else 'FAILED_TRANSACTION', 'gapsJson': '[]', 'slot': int(slot), 'blockTime': int(bt), 'txIndex': int(tx.get('txIndex', 0)), 'swapCount': int(tx.get('eventCount', 0)), 'liquidityCount': 0}
        tx_rows.append(rec)
        if ok:
            tx_map[sig] = rec
    for ev in decoded.get('events') or ():
        sig, direction = (ev.get('signature'), ev.get('direction'))
        if not isinstance(sig, str) or (tx_rec := tx_map.get(sig)) is None or direction not in ('X_TO_Y', 'Y_TO_X'):
            continue
        swap_rows.append({'pool': pool, 'day': tx_rec['day'], 'source_sha256': tx_rec['source_sha256'], 'id': str(ev.get('id') or f"{sig}:{ev.get('eventIndex', 0)}"), 'signature': sig, 'event': str(ev.get('event') or 'Swap2Evt'), 'direction': direction, 'source': str(ev.get('source') or 'CPI'), 'idlBlob': str(decoded.get('idlBlob') or IDL_BLOB), 'feeToken': ev.get('feeToken'), 'orderSource': 'BLOCK_SIGNATURES', 'decodeStatus': 'DECODED_UNVERIFIED', 'amountInRaw': str(ev['amountInRaw']), 'amountOutRaw': str(ev['amountOutRaw']), 'feeBpsFieldRaw': str(ev.get('feeBpsFieldRaw') or '0'), 'protocolFeeRaw': str(ev.get('protocolFeeRaw') or '0'), 'hostFeeRaw': str(ev.get('hostFeeRaw') or '0'), 'legacyFeeRaw': None if ev.get('legacyFeeRaw') is None else str(ev['legacyFeeRaw']), 'mmFeeRaw': None if ev.get('mmFeeRaw') is None else str(ev['mmFeeRaw']), 'amountLeftRaw': None if ev.get('amountLeftRaw') is None else str(ev['amountLeftRaw']), 'limitOrderFeeRaw': None if ev.get('limitOrderFeeRaw') is None else str(ev['limitOrderFeeRaw']), 'slot': int(ev['slot']), 'txIndex': int(ev.get('txIndex', tx_rec['txIndex'])), 'eventIndex': int(ev.get('eventIndex', 0)), 'blockTime': int(ev['blockTime']), 'outerIndex': int(ev['outerIndex']) if ev.get('outerIndex') is not None else 0, 'innerIndex': int(ev['innerIndex']) if ev.get('innerIndex') is not None else 0, 'startBinId': int(ev.get('startBinId', 0)), 'endBinId': int(ev.get('endBinId', 0)), 'feeOnInput': bool(ev.get('feeOnInput', True))})
    return (tx_rows, swap_rows)
def export_live_to_warehouse(repo_root: Path, output_dir: Path, data_dir: Path | None=None, pool_filter: str | None=None, study_name: str | None=None, idl_path: Path | None=None) -> dict[str, Any]:
    repo_root = Path(repo_root).resolve(); d_root = Path(data_dir).resolve() if data_dir else repo_root / 'data'
    idl_file = Path(idl_path).resolve() if idl_path else d_root / 'raw' / 'dlmm-idl.json'; out_root = Path(output_dir).expanduser().resolve()
    snapshots_by_pool_slot: dict[tuple[str, int], dict[str, Any]] = {}; txs_by_pool_sig: dict[tuple[str, str], dict[str, Any]] = {}
    swaps_by_pool_id: dict[tuple[str, str], dict[str, Any]] = {}; decode_warnings: list[Any] = []
    def _add_bundle(b: dict[str, Any] | None) -> None:
        if b is not None and (not pool_filter or b['pool'] == pool_filter):
            key = (b['pool'], b['slot'])
            if (prev := snapshots_by_pool_slot.get(key)) is None or b['observedAtMs'] >= prev['observedAtMs']:
                snapshots_by_pool_slot[key] = b
    def _ingest_swaps(dec: dict[str, Any]) -> None:
        t_rows, s_rows = _extract_decoded_swaps(dec, pool_filter=pool_filter)
        for tr in t_rows:
            txs_by_pool_sig[tr['pool'], tr['signature']] = tr
        for sr in s_rows:
            swaps_by_pool_id[sr['pool'], sr['id']] = sr
    if (live_root := (d_root / 'live')).is_dir():
        for st_file in sorted(live_root.glob('*/state.json')):
            try:
                st = json.loads(st_file.read_text(encoding='utf-8'))
            except Exception as exc:
                decode_warnings.append({'file': str(st_file), 'reason': str(exc)}); continue
            p_addr = st.get('pool')
            if pool_filter and p_addr != pool_filter:
                continue
            streams = st.get('streams') or {}; mkt_s = streams.get('market') or {}
            for ev_obj, rec_ms in ((mkt_s.get('evidence'), mkt_s.get('receivedAt')), (mkt_s.get('previousEvidence'), mkt_s.get('previousReceivedAt'))):
                if isinstance(ev_obj, dict) and isinstance(rec_ms, int):
                    ident = ev_obj.get('identity') or {}
                    _add_bundle(_extract_snapshot_bundle(ident, ev_obj.get('bins') or {}, rec_ms, str(ident.get('rawHash') or ''), ev_obj.get('feeState')))
            hist_s = streams.get(f'history:{p_addr}') or {}
            for ev_obj in (hist_s.get('evidence'), hist_s.get('previousEvidence')):
                if isinstance(ev_obj, dict) and isinstance((dec := (ev_obj.get('decoded') or (ev_obj.get('recentHead') or {}).get('evidence', {}).get('decoded'))), dict):
                    _ingest_swaps(dec)
    pending_acc, pending_sw = ([], [])
    if (raw_root := (d_root / 'raw')).is_dir():
        for cdir in sorted((p for p in raw_root.iterdir() if p.is_dir() and (p / 'manifest.json').is_file())):
            try:
                m = json.loads((cdir / 'manifest.json').read_text(encoding='utf-8'))
            except Exception:
                continue
            if pool_filter and m.get('pool') != pool_filter:
                continue
            sidecar = cdir / 'decoded.json'
            if cdir.name.startswith('accounts-') and m.get('status') in ('CAPTURED_UNVERIFIED', 'PARTIAL'):
                obs_ms = _iso_to_ms(m.get('receivedAt') or m.get('requestedAt'))
                if sidecar.is_file() and obs_ms is not None:
                    try:
                        sc = json.loads(sidecar.read_text(encoding='utf-8'))
                        _add_bundle(_extract_snapshot_bundle(sc['identity'], sc['bins'], obs_ms, (m.get('raw') or {}).get('sha256', ''), sc.get('feeState')))
                        continue
                    except Exception as exc:
                        decode_warnings.append({'dir': str(cdir), 'reason': str(exc)})
                if not (isinstance(m.get('pool'), str) and isinstance(m.get('contextSlot'), int) and ((m['pool'], m['contextSlot']) in snapshots_by_pool_slot)):
                    pending_acc.append(cdir)
            elif cdir.name.startswith('swaps-') and m.get('status') == 'BOUNDED_SAMPLE_CAPTURED_UNVERIFIED' and (m.get('position') is None):
                if sidecar.is_file():
                    try:
                        _ingest_swaps(json.loads(sidecar.read_text(encoding='utf-8'))); continue
                    except Exception as exc:
                        decode_warnings.append({'dir': str(cdir), 'reason': str(exc)})
                pending_sw.append(cdir)
    for item in _iter_decoded_raw_captures_via_node(repo_root, idl_file, pending_acc, pending_sw):
        if item.get('kind') == 'error':
            decode_warnings.append(item)
        elif item.get('kind') == 'market' and (obs_ms := _iso_to_ms(item['manifest'].get('receivedAt') or item['manifest'].get('requestedAt'))) is not None:
            _add_bundle(_extract_snapshot_bundle(item['identity'], item['bins'], obs_ms, str((item['manifest'].get('raw') or {}).get('sha256') or ''), item.get('feeState')))
        elif item.get('kind') == 'swap':
            _ingest_swaps(item['decoded'])
    if not snapshots_by_pool_slot:
        raise ValueError('NO_ELIGIBLE_LIVE_SNAPSHOTS_FOUND')
    study_id = study_name or (out_root.name if out_root.name.startswith('study-') else 'study-live-export-0001')
    study_dir = out_root if out_root.name == study_id else out_root / study_id; study_dir.mkdir(parents=True, exist_ok=True)
    existing_revisions: dict[tuple[str, str], dict[str, Any]] = {}; existing_pools_anchor: dict[str, int] = {}; started_ms_candidates: list[int] = []
    cat_path = study_dir / 'catalog.json'
    if cat_path.is_file():
        try:
            old_cat = json.loads(cat_path.read_text(encoding='utf-8'))
            if isinstance(old_cat.get('startedMs'), int):
                started_ms_candidates.append(int(old_cat['startedMs']))
            for pe in old_cat.get('pools') or ():
                if isinstance(pe.get('pool'), str) and isinstance(pe.get('anchorExclusive'), int):
                    existing_pools_anchor[pe['pool']] = int(pe['anchorExclusive'])
            for rev in old_cat.get('revisions') or ():
                existing_revisions[rev['pool'], rev['day']] = rev
        except Exception:
            pass
    partitions: dict[tuple[str, str], dict[str, list[dict[str, Any]]]] = {}
    for b in sorted(snapshots_by_pool_slot.values(), key=lambda x: (x['pool'], x['slot'])):
        part = partitions.setdefault((b['pool'], b['day']), {k: [] for k in SCHEMAS}); part['pool_snapshots'].append(b['pool_row'])
        part['bin_snapshots'].extend(b['bin_rows']); started_ms_candidates.append(b['observedAtMs']); cand_a = max(0, b['slot'] - 1)
        existing_pools_anchor[b['pool']] = cand_a if b['pool'] not in existing_pools_anchor else min(existing_pools_anchor[b['pool']], cand_a)
    exported_pools = {p for p, _ in partitions}
    for tr in sorted(txs_by_pool_sig.values(), key=lambda x: (x['pool'], x['slot'], x['txIndex'])):
        if (tr['pool'], tr['day']) in partitions:
            partitions[tr['pool'], tr['day']]['transactions'].append(tr)
    for sr in sorted(swaps_by_pool_id.values(), key=lambda x: (x['pool'], x['slot'], x['txIndex'], x['eventIndex'])):
        if (sr['pool'], sr['day']) in partitions:
            partitions[sr['pool'], sr['day']]['swaps'].append(sr)
    written_revisions = []
    for (pool, day_str), tables_data in sorted(partitions.items()):
        tmp_dir = study_dir / pool / day_str / '_staging_export'; shutil.rmtree(tmp_dir, ignore_errors=True); tmp_dir.mkdir(parents=True, exist_ok=True)
        files_meta, fp_h = ([], hashlib.sha256(f'{pool}:{day_str}:v3'.encode()))
        for kind, schema in SCHEMAS.items():
            pq_path = tmp_dir / f'{kind}.parquet'; tbl = pa.Table.from_pylist(tables_data[kind], schema=schema)
            pq.write_table(tbl, pq_path, compression='zstd'); f_sha = sha256_file(pq_path); fp_h.update(f'{kind}:{f_sha}'.encode())
            files_meta.append({'path': pq_path.name, 'kind': kind, 'rows': tbl.num_rows, 'bytes': pq_path.stat().st_size, 'sha256': f_sha})
        fp = fp_h.hexdigest(); rev_name = f'revision-{fp}'; rev_dir = study_dir / pool / day_str / rev_name; shutil.rmtree(rev_dir, ignore_errors=True)
        tmp_dir.rename(rev_dir); lo_ms, hi_ms = _day_bounds_ms(day_str); slots = [int(r['slot']) for r in tables_data['pool_snapshots']]
        dec_tx_n = sum((1 for r in tables_data['transactions'] if r['decodeStatus'] == 'DECODED_UNVERIFIED'))
        manifest = {'schemaVersion': 1, 'kind': 'FORWARD_DAILY_OBSERVATIONS', 'pool': pool, 'day': day_str, 'createdAt': dt.datetime.now(dt.timezone.utc).isoformat(), 'fingerprint': fp, 'fingerprintVersion': 3, 'fromMs': lo_ms, 'untilMs': hi_ms, 'partialUtcDay': True, 'sourceState': {'anchor': max(0, min(slots) - 1), 'watermark': max(slots), 'snapshots': {'n': len(slots), 'maxSlot': max(slots)}, 'indexed': {'n': 0}, 'transactions': {'n': len(tables_data['transactions']), 'decoded': dec_tx_n}, 'nullBlockTime': 0}, 'quality': {'tx_DECODED_UNVERIFIED': dec_tx_n}, 'files': files_meta, 'snapshotClock': 'LOCAL_RECEIPT_UTC', 'transactionClock': 'CHAIN_BLOCK_TIME_UTC', 'historyComplete': False, 'exactReplayReady': False, 'statisticalSufficiency': 'NOT_ASSESSED', 'rawEvidenceRetainedInSQLite': False}
        m_path = rev_dir / 'manifest.json'; m_path.write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
        verify_revision(study_dir, pool, day_str, rev_name, verify_hashes=True)
        rev_entry = {'pool': pool, 'day': day_str, 'revision': rev_name, 'manifest': f'{pool}/{day_str}/{rev_name}/manifest.json', 'manifestSha256': sha256_file(m_path), 'sourceState': manifest['sourceState'], 'quality': manifest['quality'], 'files': files_meta, 'rowsByTable': {k: len(v) for k, v in tables_data.items()}}
        existing_revisions[pool, day_str] = rev_entry; written_revisions.append(rev_entry)
    all_revs = [existing_revisions[k] for k in sorted(existing_revisions)]
    cat_path.write_text(json.dumps({'schemaVersion': 1, 'kind': 'FORWARD_DATASET_CATALOG', 'study': study_id, 'startedMs': min(started_ms_candidates) if started_ms_candidates else 0, 'pools': [{'pool': p, 'anchorExclusive': a} for p, a in sorted(existing_pools_anchor.items())], 'generatedAt': dt.datetime.now(dt.timezone.utc).isoformat(), 'revisions': all_revs, 'historyComplete': False, 'exactReplayReady': False, 'cloudUploadVerified': False}, indent=2) + '\n', encoding='utf-8')
    return {'status': 'OK', 'study': study_id, 'studyRoot': str(study_dir), 'poolsExported': sorted(exported_pools), 'snapshotsExported': len(snapshots_by_pool_slot), 'swapsExported': len(swaps_by_pool_id), 'revisionsWritten': len(written_revisions), 'totalRevisionsInCatalog': len(all_revs), 'warnings': decode_warnings[:20]}
