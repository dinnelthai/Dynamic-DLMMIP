from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from typing import Any, Iterator
from urllib.parse import urlparse

from .schemas import HEX64_RE, IDL_BLOB, POOL_RE, SCHEMAS, is_strict_int, sha256_file, strict_int, write_catalog_json, write_revision_files
from .warehouse import verify_revision

_opt_str = lambda v: None if v is None else str(v)
_ms_to_day = lambda ms: dt.datetime.fromtimestamp(ms / 1000.0, tz=dt.timezone.utc).strftime('%Y-%m-%d')

def _read_json_opt(path: Path) -> dict[str, Any] | None:
    try:
        return json.loads(path.read_text(encoding='utf-8')) if path.is_file() else None
    except Exception:
        return None

def _iso_to_ms(iso_str: str | None) -> int | None:
    if not iso_str or not isinstance(iso_str, str):
        return None
    s = iso_str.strip()
    try:
        p = dt.datetime.fromisoformat(s[:-1] + '+00:00' if s.endswith('Z') else s)
        return int(round((p if p.tzinfo else p.replace(tzinfo=dt.timezone.utc)).timestamp() * 1000.0))
    except ValueError:
        return None

def preflight_live_environment(repo_root: Path, live_config_path: Path | None = None, terminal_config_path: Path | None = None) -> dict[str, Any]:
    repo_root = Path(repo_root).resolve()
    data_dir = repo_root / 'data'
    l_cfg = Path(live_config_path) if live_config_path else data_dir / 'live-config-basket.json'
    t_cfg = Path(terminal_config_path) if terminal_config_path else data_dir / 'terminal-config-basket.json'
    l_cfg, t_cfg = (p if p.is_absolute() else repo_root / p for p in (l_cfg, t_cfg))
    checks, blockers = [], []
    node_bin, node_ver, node_ok = os.environ.get('NODE_BIN') or shutil.which('node'), None, False
    if node_bin:
        try:
            node_ver = subprocess.run([node_bin, '--version'], capture_output=True, text=True, timeout=5).stdout.strip()
            node_ok = int(node_ver.lstrip('v').split('.')[0]) >= 20
        except Exception:
            pass
    checks.append({'id': 'node_runtime', 'ok': node_ok, 'version': node_ver})
    if not node_ok:
        blockers.append('NODE_22_REQUIRED')
    live_nm = repo_root / 'research' / 'live' / 'node_modules'
    missing = [p for p in ('@meteora-ag/dlmm', '@solana/web3.js', '@solana/spl-token', '@coral-xyz/anchor')
               if not (live_nm / p).exists() and not (repo_root / 'node_modules' / p).exists()]
    checks.append({'id': 'live_node_modules', 'ok': not missing, 'missing': missing})
    if missing:
        blockers.append('LIVE_SDK_DEPENDENCIES_MISSING')
    idl_f = data_dir / 'raw' / 'dlmm-idl.json'
    raw_idl = idl_f.read_bytes() if idl_f.is_file() else b''
    idl_ok = bool(raw_idl) and hashlib.sha1(f'blob {len(raw_idl)}\x00'.encode('ascii') + raw_idl).hexdigest() == IDL_BLOB
    checks.append({'id': 'pinned_idl', 'ok': idl_ok, 'path': str(idl_f.relative_to(repo_root)) if idl_f.exists() else 'data/raw/dlmm-idl.json'})
    if not idl_ok:
        blockers.append('PINNED_DLMM_IDL_MISSING_OR_MISMATCH')
    for cid, cp in (('live_config', l_cfg), ('terminal_config', t_cfg)):
        if not cp.is_file():
            checks.append({'id': cid, 'ok': False, 'path': str(cp)})
            blockers.append(f'{cid.upper()}_MISSING')
        elif (pl := _read_json_opt(cp)) is None:
            checks.append({'id': cid, 'ok': False, 'path': str(cp)})
            blockers.append(f'{cid.upper()}_MALFORMED_JSON')
        else:
            ok = isinstance(pool := pl.get('pool'), str) and POOL_RE.fullmatch(pool) is not None
            checks.append({'id': cid, 'ok': ok, 'path': str(cp), 'pool': pool, 'researchPoolsCount': len(pl.get('researchPools') or [])})
            if not ok:
                blockers.append(f'{cid.upper()}_INVALID_POOL')
    u = urlparse(os.environ.get('SOLANA_RPC_URL') or '')
    rpc_ok = bool(u.scheme and u.hostname)
    checks.append({'id': 'solana_rpc_env', 'ok': rpc_ok, 'configured': rpc_ok, 'scheme': u.scheme or None, 'host': u.hostname,
                   **({'isPublicMainnetDefault': u.hostname == 'api.mainnet-beta.solana.com'} if rpc_ok else {})})
    if not rpc_ok:
        blockers.append('SOLANA_RPC_URL_NOT_SET')
    raw_d, live_d = data_dir / 'raw', data_dir / 'live'
    return {'readyForStartSh': not blockers, 'blockers': blockers, 'checks': checks, 'localArchive': {
        'rawAccountCaptures': len(list(raw_d.glob('accounts-*'))) if raw_d.is_dir() else 0,
        'rawSwapCaptures': len(list(raw_d.glob('swaps-*'))) if raw_d.is_dir() else 0,
        'liveStatePools': [p.name for p in sorted(live_d.iterdir()) if p.is_dir()] if live_d.is_dir() else []}}

_NODE_DECODE_SCRIPT = "\n".join((
    "import {createWriteStream, readFileSync} from 'node:fs'",
    "import {readCapture, decodePool, PROGRAM} from './research/live/inspect-pool.mjs'",
    "import {decodeBins} from './research/live/inspect-bins.mjs'",
    "import {inspectSwapsCapture} from './research/live/inspect-swaps.mjs'",
    "import {loadPinnedIdl} from './research/live/live-inspect.mjs'",
    "const p = JSON.parse(readFileSync(process.argv[1], 'utf8')), {coder} = await loadPinnedIdl(p.idl), out = createWriteStream(p.outPath, {encoding: 'utf8'})",
    "const wr = (o) => new Promise((r) => out.write(JSON.stringify(o)+'\\n') ? r() : out.once('drain', r))",
    "for (const dir of p.accountDirs) { try { const {m, accounts} = await readCapture(dir), raw = accounts.get(m.pool); if (!raw || raw.executable || !raw.owner.equals(PROGRAM)) throw new Error('Pool owner mismatch'); const ctx = {m, accounts, coder: coder.accounts, pair: coder.accounts.decode('LbPair', raw.data)}, {parameters: pm, v_parameters: vp} = ctx.pair || {}; const feeState = (pm && vp) ? {static: {base_factor: String(pm.base_factor ?? 0), base_fee_power_factor: String(pm.base_fee_power_factor ?? 0), variable_fee_control: String(pm.variable_fee_control ?? 0), protocol_share: String(pm.protocol_share ?? 0)}, variable: {volatility_accumulator: String(vp.volatility_accumulator ?? 0)}} : null; await wr({kind: 'market', dir, manifest: ctx.m, identity: decodePool(ctx), bins: decodeBins(ctx), feeState}) } catch (e) { await wr({kind: 'error', dir, reason: String(e?.message || e)}) } }",
    "for (const dir of p.swapDirs) { try { const d = await inspectSwapsCapture({capture: dir, idl: p.idl}); if (!d.position) await wr({kind: 'swap', dir, decoded: d}) } catch (e) { await wr({kind: 'error', dir, reason: String(e?.message || e)}) } }",
    "await new Promise((r) => out.end(r))",
))

def _iter_decoded_via_node(repo_root: Path, idl_path: Path, acc_dirs: list[Path], sw_dirs: list[Path]) -> Iterator[dict[str, Any]]:
    if not acc_dirs and not sw_dirs:
        return
    if not (node_bin := os.environ.get('NODE_BIN') or shutil.which('node')) or not idl_path.is_file():
        yield {'kind': 'error', 'reason': 'NODE_OR_IDL_UNAVAILABLE'}
        return
    with tempfile.TemporaryDirectory(prefix='dlmm_live_bridge_') as td:
        in_p, out_p = Path(td) / 'in.json', Path(td) / 'out.jsonl'
        in_p.write_text(json.dumps({'idl': str(idl_path), 'outPath': str(out_p), 'accountDirs': [str(p) for p in acc_dirs], 'swapDirs': [str(p) for p in sw_dirs]}), encoding='utf-8')
        proc = subprocess.run([node_bin, '--input-type=module', '-e', _NODE_DECODE_SCRIPT, str(in_p)], cwd=str(repo_root), capture_output=True, text=True)
        if proc.returncode != 0:
            yield {'kind': 'error', 'reason': proc.stderr.strip() or f'NODE_EXIT_{proc.returncode}'}
            return
        if out_p.is_file():
            for ln in out_p.read_text(encoding='utf-8').splitlines():
                if ln.strip():
                    yield json.loads(ln)

def _extract_snapshot_bundle(identity: dict[str, Any], bins_report: dict[str, Any], observed_ms: int, source_sha: str, fee_state: dict[str, Any] | None = None) -> dict[str, Any] | None:
    pool = identity.get('pool')
    if not isinstance(pool, str) or POOL_RE.fullmatch(pool) is None or not is_strict_int(observed_ms) or bins_report.get('status') != 'BITMAP_COVERAGE_CHECKED_UNVERIFIED' or identity.get('slot') != bins_report.get('slot'):
        return None
    sides = identity.get('sides') or []
    if len(sides) == 2 and 'decimals' in sides[0] and 'decimals' in sides[1]:
        dx, dy = strict_int(sides[0]['decimals'], 'decimalsX'), strict_int(sides[1]['decimals'], 'decimalsY')
    elif 'decimalsX' in identity and 'decimalsY' in identity:
        dx, dy = strict_int(identity['decimalsX'], 'decimalsX'), strict_int(identity['decimalsY'], 'decimalsY')
    else:
        return None
    slot, aid, bstep = strict_int(identity.get('slot'), 'slot'), strict_int(identity.get('activeId'), 'activeId'), strict_int(identity.get('binStep'), 'binStep')
    cov, arrays = bins_report.get('coverage') or {}, bins_report.get('arrays') or []
    exp_a, dec_a = strict_int(cov.get('expected', len(arrays)), 'expected'), strict_int(cov.get('decoded', len(arrays)), 'decoded')
    if exp_a != dec_a or cov.get('missing', 0) != 0 or cov.get('unsupported', 0) != 0:
        return None
    src_h = source_sha if isinstance(source_sha, str) and HEX64_RE.fullmatch(source_sha) else hashlib.sha256(f'{pool}:{slot}:{observed_ms}'.encode()).hexdigest()
    dec_h = hashlib.sha256(json.dumps({'pool': pool, 'slot': slot, 'activeId': aid, 'arrays': len(arrays)}, sort_keys=True).encode()).hexdigest()
    day_s, idl_b = _ms_to_day(observed_ms), str(identity.get('idlBlob') or IDL_BLOB)
    cmn = {'pool': pool, 'day': day_s, 'source_sha256': src_h, 'idlBlob': idl_b, 'mintX': str(identity['mintX']), 'mintY': str(identity['mintY']),
           'slot': slot, 'observedAtMs': observed_ms, 'decimalsX': dx, 'decimalsY': dy, 'activeId': aid, 'binStep': bstep}
    p_row = {**cmn, 'feeStateJson': json.dumps(fee_state, separators=(',', ':')) if fee_state else None, 'decoded_sha256': dec_h, 'expectedArrays': exp_a, 'decodedArrays': dec_a}
    b_rows = [{**cmn, 'arrayAddress': str(a.get('address') or 'Arr' + '1' * 41), 'amountXRaw': str(b.get('amountXRaw', '0')), 'amountYRaw': str(b.get('amountYRaw', '0')),
               'priceQ64Raw': str(b['priceQ64Raw']), 'liquiditySupplyRaw': str(b.get('liquiditySupplyRaw', '0')), 'feeXPerTokenRaw': str(b.get('feeXPerTokenRaw', '0')),
               'feeYPerTokenRaw': str(b.get('feeYPerTokenRaw', '0')), 'openOrderAmountRaw': _opt_str(b.get('openOrderAmountRaw')),
               'totalProcessingOrderAmountRaw': _opt_str(b.get('totalProcessingOrderAmountRaw')), 'processedOrderRemainingAmountRaw': _opt_str(b.get('processedOrderRemainingAmountRaw')),
               'arrayIndex': strict_int(a.get('index', 0), 'arrayIndex'), 'arrayVersion': strict_int(a.get('version', 2), 'arrayVersion'),
               'binId': strict_int(b.get('binId'), 'binId')} for a in arrays for b in a.get('bins') or ()]
    return {'pool': pool, 'day': day_s, 'slot': slot, 'observedAtMs': observed_ms, 'pool_row': p_row, 'bin_rows': b_rows} if b_rows else None

def _extract_decoded_swaps(decoded: dict[str, Any], pool_filter: str | None = None) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    pool = decoded.get('pool')
    if not isinstance(pool, str) or POOL_RE.fullmatch(pool) is None or (pool_filter and pool != pool_filter) or decoded.get('position') is not None or decoded.get('gaps'):
        return ([], [])
    tx_rows, sw_rows, tx_map = [], [], {}
    for tx in decoded.get('transactions') or ():
        sig, bt, sl = tx.get('signature'), tx.get('blockTime'), tx.get('slot')
        if not isinstance(sig, str) or not is_strict_int(bt) or not is_strict_int(sl):
            continue
        ok = tx.get('success') is True
        rec = {'pool': pool, 'day': _ms_to_day(bt * 1000), 'source_sha256': hashlib.sha256(sig.encode()).hexdigest(), 'signature': sig,
               'decodeStatus': 'DECODED_UNVERIFIED' if ok else 'FAILED_TRANSACTION', 'gapsJson': '[]', 'slot': sl, 'blockTime': bt,
               'txIndex': strict_int(tx.get('txIndex', 0), 'txIndex'), 'swapCount': strict_int(tx.get('eventCount', 0), 'eventCount'), 'liquidityCount': 0}
        tx_rows.append(rec)
        if ok:
            tx_map[sig] = rec
    for ev in decoded.get('events') or ():
        sig, dirc, esl, ebt = ev.get('signature'), ev.get('direction'), ev.get('slot'), ev.get('blockTime')
        if not isinstance(sig, str) or (txr := tx_map.get(sig)) is None or dirc not in ('X_TO_Y', 'Y_TO_X') or not is_strict_int(esl) or not is_strict_int(ebt):
            continue
        sw_rows.append({'pool': pool, 'day': txr['day'], 'source_sha256': txr['source_sha256'], 'id': str(ev.get('id') or f"{sig}:{ev.get('eventIndex', 0)}"),
                        'signature': sig, 'event': str(ev.get('event') or 'Swap2Evt'), 'direction': dirc, 'source': str(ev.get('source') or 'CPI'),
                        'idlBlob': str(decoded.get('idlBlob') or IDL_BLOB), 'feeToken': ev.get('feeToken'), 'orderSource': 'BLOCK_SIGNATURES',
                        'decodeStatus': 'DECODED_UNVERIFIED', 'amountInRaw': str(ev['amountInRaw']), 'amountOutRaw': str(ev['amountOutRaw']),
                        'feeBpsFieldRaw': str(ev.get('feeBpsFieldRaw') or '0'), 'protocolFeeRaw': str(ev.get('protocolFeeRaw') or '0'),
                        'hostFeeRaw': str(ev.get('hostFeeRaw') or '0'), 'legacyFeeRaw': _opt_str(ev.get('legacyFeeRaw')), 'mmFeeRaw': _opt_str(ev.get('mmFeeRaw')),
                        'amountLeftRaw': _opt_str(ev.get('amountLeftRaw')), 'limitOrderFeeRaw': _opt_str(ev.get('limitOrderFeeRaw')), 'slot': esl, 'blockTime': ebt,
                        'txIndex': strict_int(ev.get('txIndex', txr['txIndex']), 'txIndex'), 'eventIndex': strict_int(ev.get('eventIndex', 0), 'eventIndex'),
                        'outerIndex': strict_int(ev['outerIndex'], 'outerIndex') if ev.get('outerIndex') is not None else 0,
                        'innerIndex': strict_int(ev['innerIndex'], 'innerIndex') if ev.get('innerIndex') is not None else 0,
                        'startBinId': strict_int(ev.get('startBinId', 0), 'startBinId'), 'endBinId': strict_int(ev.get('endBinId', 0), 'endBinId'),
                        'feeOnInput': bool(ev.get('feeOnInput', True))})
    return (tx_rows, sw_rows)

def export_live_to_warehouse(repo_root: Path, output_dir: Path, data_dir: Path | None = None, pool_filter: str | None = None, study_name: str | None = None, idl_path: Path | None = None) -> dict[str, Any]:
    repo_root = Path(repo_root).resolve()
    d_root, out_root = Path(data_dir).resolve() if data_dir else repo_root / 'data', Path(output_dir).expanduser().resolve()
    idl_f = Path(idl_path).resolve() if idl_path else d_root / 'raw' / 'dlmm-idl.json'
    snaps_by_ps, txs_by_ps, swaps_by_pi, warns = {}, {}, {}, []

    def _add(b: dict[str, Any] | None) -> None:
        if b is not None and (not pool_filter or b['pool'] == pool_filter):
            k = (b['pool'], b['slot'])
            if k not in snaps_by_ps or b['observedAtMs'] >= snaps_by_ps[k]['observedAtMs']:
                snaps_by_ps[k] = b

    def _ing_sw(dec: dict[str, Any]) -> None:
        tr, sr = _extract_decoded_swaps(dec, pool_filter=pool_filter)
        txs_by_ps.update({(x['pool'], x['signature']): x for x in tr})
        swaps_by_pi.update({(x['pool'], x['id']): x for x in sr})

    if (live_r := d_root / 'live').is_dir():
        for sf in sorted(live_r.glob('*/state.json')):
            if (st := _read_json_opt(sf)) is None:
                warns.append({'file': str(sf), 'reason': 'MALFORMED_STATE_JSON'})
            elif not pool_filter or st.get('pool') == pool_filter:
                streams = st.get('streams') or {}
                ms = streams.get('market') or {}
                for ev, rms in ((ms.get('evidence'), ms.get('receivedAt')), (ms.get('previousEvidence'), ms.get('previousReceivedAt'))):
                    if isinstance(ev, dict) and is_strict_int(rms):
                        ident = ev.get('identity') or {}
                        _add(_extract_snapshot_bundle(ident, ev.get('bins') or {}, rms, str(ident.get('rawHash') or ''), ev.get('feeState')))
                hs = streams.get(f"history:{st.get('pool')}") or {}
                for ev in (hs.get('evidence'), hs.get('previousEvidence')):
                    if isinstance(ev, dict) and isinstance(d := ev.get('decoded') or (ev.get('recentHead') or {}).get('evidence', {}).get('decoded'), dict):
                        _ing_sw(d)
    p_acc, p_sw = [], []
    if (raw_r := d_root / 'raw').is_dir():
        for cd in sorted(p for p in raw_r.iterdir() if p.is_dir() and (p / 'manifest.json').is_file()):
            if (m := _read_json_opt(cd / 'manifest.json')) is None or (pool_filter and m.get('pool') != pool_filter):
                continue
            sc = _read_json_opt(cd / 'decoded.json')
            if cd.name.startswith('accounts-') and m.get('status') in ('CAPTURED_UNVERIFIED', 'PARTIAL'):
                oms = _iso_to_ms(m.get('receivedAt') or m.get('requestedAt'))
                if oms is not None and sc is not None:
                    try:
                        _add(_extract_snapshot_bundle(sc['identity'], sc['bins'], oms, (m.get('raw') or {}).get('sha256', ''), sc.get('feeState')))
                        continue
                    except Exception as exc:
                        warns.append({'dir': str(cd), 'reason': str(exc)})
                if not (isinstance(m.get('pool'), str) and is_strict_int(m.get('contextSlot')) and (m['pool'], m['contextSlot']) in snaps_by_ps):
                    p_acc.append(cd)
            elif cd.name.startswith('swaps-') and m.get('status') == 'BOUNDED_SAMPLE_CAPTURED_UNVERIFIED' and m.get('position') is None:
                if sc is not None:
                    try:
                        _ing_sw(sc)
                        continue
                    except Exception as exc:
                        warns.append({'dir': str(cd), 'reason': str(exc)})
                p_sw.append(cd)
    for it in _iter_decoded_via_node(repo_root, idl_f, p_acc, p_sw):
        if it.get('kind') == 'error':
            warns.append(it)
        elif it.get('kind') == 'market' and (oms := _iso_to_ms(it['manifest'].get('receivedAt') or it['manifest'].get('requestedAt'))) is not None:
            _add(_extract_snapshot_bundle(it['identity'], it['bins'], oms, str((it['manifest'].get('raw') or {}).get('sha256') or ''), it.get('feeState')))
        elif it.get('kind') == 'swap':
            _ing_sw(it['decoded'])
    if not snaps_by_ps:
        raise ValueError('NO_ELIGIBLE_LIVE_SNAPSHOTS_FOUND')
    sid = study_name or (out_root.name if out_root.name.startswith('study-') else 'study-live-export-0001')
    sdir = out_root if out_root.name == sid else out_root / sid
    sdir.mkdir(parents=True, exist_ok=True)
    ex_revs, ex_anc, starts = {}, {}, []
    if (old := _read_json_opt(sdir / 'catalog.json')) is not None:
        if is_strict_int(old.get('startedMs')):
            starts.append(int(old['startedMs']))
        ex_anc.update({pe['pool']: int(pe['anchorExclusive']) for pe in old.get('pools') or () if isinstance(pe.get('pool'), str) and is_strict_int(pe.get('anchorExclusive'))})
        ex_revs.update({(r['pool'], r['day']): r for r in old.get('revisions') or ()})
    parts: dict[tuple[str, str], dict[str, list[dict[str, Any]]]] = {}
    for b in sorted(snaps_by_ps.values(), key=lambda x: (x['pool'], x['slot'])):
        pt = parts.setdefault((b['pool'], b['day']), {k: [] for k in SCHEMAS})
        pt['pool_snapshots'].append(b['pool_row'])
        pt['bin_snapshots'].extend(b['bin_rows'])
        starts.append(b['observedAtMs'])
        ex_anc[b['pool']] = min(ex_anc.get(b['pool'], b['slot']), max(0, b['slot'] - 1))
    for tr in sorted(txs_by_ps.values(), key=lambda x: (x['pool'], x['slot'], x['txIndex'])):
        if (k := (tr['pool'], tr['day'])) in parts:
            parts[k]['transactions'].append(tr)
    for sr in sorted(swaps_by_pi.values(), key=lambda x: (x['pool'], x['slot'], x['txIndex'], x['eventIndex'])):
        if (k := (sr['pool'], sr['day'])) in parts:
            parts[k]['swaps'].append(sr)
    written = []
    for (pool, day_s), tdata in sorted(parts.items()):
        tmp = sdir / pool / day_s / '_staging_export'
        shutil.rmtree(tmp, ignore_errors=True)
        lo_ms = int(dt.datetime.strptime(day_s, '%Y-%m-%d').replace(tzinfo=dt.timezone.utc).timestamp() * 1000)
        slots = [int(r['slot']) for r in tdata['pool_snapshots']]
        man, mp, fmeta = write_revision_files(tmp, pool, day_s, '0' * 64, tdata, lo_ms, max(0, min(slots) - 1), max(slots), True)
        fph = hashlib.sha256(f'{pool}:{day_s}:v3'.encode())
        for fm in fmeta:
            fph.update(f"{fm['kind']}:{fm['sha256']}".encode())
        fp = fph.hexdigest()
        man['fingerprint'] = fp
        mp.write_text(json.dumps(man, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
        rev_n = f'revision-{fp}'
        rdir = sdir / pool / day_s / rev_n
        shutil.rmtree(rdir, ignore_errors=True)
        tmp.rename(rdir)
        verify_revision(sdir, pool, day_s, rev_n, verify_hashes=True)
        ex_revs[pool, day_s] = rev_e = {
            'pool': pool, 'day': day_s, 'revision': rev_n, 'files': fmeta, 'manifest': f'{pool}/{day_s}/{rev_n}/manifest.json',
            'manifestSha256': sha256_file(rdir / 'manifest.json'), 'sourceState': man['sourceState'],
            'quality': man['quality'], 'rowsByTable': {k: len(v) for k, v in tdata.items()}}
        written.append(rev_e)
    all_revs = [ex_revs[k] for k in sorted(ex_revs)]
    write_catalog_json(sdir, sid, min(starts) if starts else 0, [{'pool': p, 'anchorExclusive': a} for p, a in sorted(ex_anc.items())], all_revs)
    return {'status': 'OK', 'study': sid, 'studyRoot': str(sdir), 'poolsExported': sorted({p for p, _ in parts}),
            'snapshotsExported': len(snaps_by_ps), 'swapsExported': len(swaps_by_pi),
            'revisionsWritten': len(written), 'totalRevisionsInCatalog': len(all_revs), 'warnings': warns[:20]}
