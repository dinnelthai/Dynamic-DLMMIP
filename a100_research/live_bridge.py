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
import pyarrow as pa
import pyarrow.parquet as pq

from .schemas import HEX64_RE, IDL_BLOB, POOL_RE, SCHEMAS, is_strict_int, strict_int
from .warehouse import sha256_file, verify_revision


def _read_json_opt(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding='utf-8'))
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


def _ms_to_utc_day(ms: int) -> str:
    return dt.datetime.fromtimestamp(ms / 1000.0, tz=dt.timezone.utc).strftime('%Y-%m-%d')


def _day_bounds_ms(day_str: str) -> tuple[int, int]:
    lo = int(dt.datetime.strptime(day_str, '%Y-%m-%d').replace(tzinfo=dt.timezone.utc).timestamp() * 1000)
    return (lo, lo + 86400000)


def _idl_git_blob_sha1(path: Path) -> str:
    raw = path.read_bytes()
    return hashlib.sha1(f'blob {len(raw)}\x00'.encode('ascii') + raw).hexdigest()


def _redact_url(raw_url: str | None) -> dict[str, Any]:
    if raw_url:
        try:
            u = urlparse(raw_url)
            return {'configured': bool(u.scheme and u.hostname), 'scheme': u.scheme, 'host': u.hostname,
                    'isPublicMainnetDefault': u.hostname == 'api.mainnet-beta.solana.com'}
        except Exception:
            pass
    return {'configured': False, 'scheme': None, 'host': None}


def preflight_live_environment(
    repo_root: Path, live_config_path: Path | None = None, terminal_config_path: Path | None = None,
) -> dict[str, Any]:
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
            node_ok = False
    checks.append({'id': 'node_runtime', 'ok': node_ok, 'version': node_ver})
    if not node_ok:
        blockers.append('NODE_22_REQUIRED')
    live_nm = repo_root / 'research' / 'live' / 'node_modules'
    missing_pkgs = [p for p in ('@meteora-ag/dlmm', '@solana/web3.js', '@solana/spl-token', '@coral-xyz/anchor')
                    if not (live_nm / p).exists() and not (repo_root / 'node_modules' / p).exists()]
    checks.append({'id': 'live_node_modules', 'ok': not missing_pkgs, 'missing': missing_pkgs})
    if missing_pkgs:
        blockers.append('LIVE_SDK_DEPENDENCIES_MISSING')
    idl_file = data_dir / 'raw' / 'dlmm-idl.json'
    idl_ok = idl_file.is_file() and _idl_git_blob_sha1(idl_file) == IDL_BLOB
    checks.append({'id': 'pinned_idl', 'ok': idl_ok,
                   'path': str(idl_file.relative_to(repo_root)) if idl_file.exists() else 'data/raw/dlmm-idl.json'})
    if not idl_ok:
        blockers.append('PINNED_DLMM_IDL_MISSING_OR_MISMATCH')
    for cid, cpath in (('live_config', l_cfg), ('terminal_config', t_cfg)):
        if not cpath.is_file():
            checks.append({'id': cid, 'ok': False, 'path': str(cpath)})
            blockers.append(f'{cid.upper()}_MISSING')
        elif (pl := _read_json_opt(cpath)) is None:
            checks.append({'id': cid, 'ok': False, 'path': str(cpath)})
            blockers.append(f'{cid.upper()}_MALFORMED_JSON')
        else:
            pool = pl.get('pool')
            ok = isinstance(pool, str) and POOL_RE.fullmatch(pool) is not None
            checks.append({'id': cid, 'ok': ok, 'path': str(cpath), 'pool': pool,
                           'researchPoolsCount': len(pl.get('researchPools') or [])})
            if not ok:
                blockers.append(f'{cid.upper()}_INVALID_POOL')
    rpc_info = _redact_url(os.environ.get('SOLANA_RPC_URL'))
    checks.append({'id': 'solana_rpc_env', 'ok': rpc_info['configured'], **rpc_info})
    if not rpc_info['configured']:
        blockers.append('SOLANA_RPC_URL_NOT_SET')
    raw_dir, live_dir = data_dir / 'raw', data_dir / 'live'
    return {
        'readyForStartSh': not blockers, 'blockers': blockers, 'checks': checks,
        'localArchive': {
            'rawAccountCaptures': len(list(raw_dir.glob('accounts-*'))) if raw_dir.is_dir() else 0,
            'rawSwapCaptures': len(list(raw_dir.glob('swaps-*'))) if raw_dir.is_dir() else 0,
            'liveStatePools': [p.name for p in sorted(live_dir.iterdir()) if p.is_dir()] if live_dir.is_dir() else [],
        },
    }


_NODE_DECODE_SCRIPT = "\n".join([
    "import {createWriteStream, readFileSync} from 'node:fs'",
    "import {readCapture, decodePool, PROGRAM} from './research/live/inspect-pool.mjs'",
    "import {decodeBins} from './research/live/inspect-bins.mjs'",
    "import {inspectSwapsCapture} from './research/live/inspect-swaps.mjs'",
    "import {loadPinnedIdl} from './research/live/live-inspect.mjs'",
    "const payload = JSON.parse(readFileSync(process.argv[1], 'utf8'))",
    "const {coder} = await loadPinnedIdl(payload.idl)",
    "const out = createWriteStream(payload.outPath, {encoding: 'utf8'})",
    "const wr = (o) => new Promise((r) => out.write(JSON.stringify(o) + '\\n') ? r() : out.once('drain', r))",
    "for (const dir of payload.accountDirs) {",
    "  try {",
    "    const {m, accounts} = await readCapture(dir)",
    "    const raw = accounts.get(m.pool)",
    "    if (!raw || raw.executable || !raw.owner.equals(PROGRAM)) throw new Error('Pool owner mismatch')",
    "    const ctx = {m, accounts, coder: coder.accounts, pair: coder.accounts.decode('LbPair', raw.data)}",
    "    const {parameters: pm, v_parameters: vp} = ctx.pair || {}",
    "    const feeState = (pm && vp) ? {static: {base_factor: String(pm.base_factor ?? 0),",
    "      base_fee_power_factor: String(pm.base_fee_power_factor ?? 0),",
    "      variable_fee_control: String(pm.variable_fee_control ?? 0),",
    "      protocol_share: String(pm.protocol_share ?? 0)},",
    "      variable: {volatility_accumulator: String(vp.volatility_accumulator ?? 0)}} : null",
    "    await wr({kind: 'market', dir, manifest: ctx.m, identity: decodePool(ctx), bins: decodeBins(ctx), feeState})",
    "  } catch (e) { await wr({kind: 'error', dir, reason: String(e?.message || e)}) }",
    "}",
    "for (const dir of payload.swapDirs) {",
    "  try {",
    "    const decoded = await inspectSwapsCapture({capture: dir, idl: payload.idl})",
    "    if (!decoded.position) await wr({kind: 'swap', dir, decoded})",
    "  } catch (e) { await wr({kind: 'error', dir, reason: String(e?.message || e)}) }",
    "}",
    "await new Promise((res) => out.end(res))",
])
_opt_str = lambda v: None if v is None else str(v)


def _iter_decoded_raw_captures_via_node(
    repo_root: Path, idl_path: Path, account_dirs: list[Path], swap_dirs: list[Path],
) -> Iterator[dict[str, Any]]:
    if not account_dirs and not swap_dirs:
        return
    node_bin = os.environ.get('NODE_BIN') or shutil.which('node')
    if not node_bin or not idl_path.is_file():
        yield {'kind': 'error', 'reason': 'NODE_OR_IDL_UNAVAILABLE'}
        return
    with tempfile.TemporaryDirectory(prefix='dlmm_live_bridge_') as tmp_dir:
        in_p, out_p = Path(tmp_dir) / 'input.json', Path(tmp_dir) / 'output.jsonl'
        in_p.write_text(json.dumps({
            'idl': str(idl_path), 'outPath': str(out_p),
            'accountDirs': [str(p) for p in account_dirs], 'swapDirs': [str(p) for p in swap_dirs],
        }), encoding='utf-8')
        proc = subprocess.run([node_bin, '--input-type=module', '-e', _NODE_DECODE_SCRIPT, str(in_p)],
                              cwd=str(repo_root), capture_output=True, text=True)
        if proc.returncode != 0:
            yield {'kind': 'error', 'reason': proc.stderr.strip() or f'NODE_EXIT_{proc.returncode}'}
            return
        if out_p.is_file():
            for line in out_p.read_text(encoding='utf-8').splitlines():
                if line.strip():
                    yield json.loads(line)


def _extract_snapshot_bundle(
    identity: dict[str, Any], bins_report: dict[str, Any], observed_ms: int,
    source_sha: str, fee_state: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    pool = identity.get('pool')
    if (not isinstance(pool, str) or POOL_RE.fullmatch(pool) is None or not is_strict_int(observed_ms)
            or bins_report.get('status') != 'BITMAP_COVERAGE_CHECKED_UNVERIFIED'
            or identity.get('slot') != bins_report.get('slot')):
        return None
    sides = identity.get('sides') or []
    if len(sides) == 2 and 'decimals' in sides[0] and 'decimals' in sides[1]:
        dx, dy = strict_int(sides[0]['decimals'], 'decimalsX'), strict_int(sides[1]['decimals'], 'decimalsY')
    elif 'decimalsX' in identity and 'decimalsY' in identity:
        dx, dy = strict_int(identity['decimalsX'], 'decimalsX'), strict_int(identity['decimalsY'], 'decimalsY')
    else:
        return None
    slot = strict_int(identity.get('slot'), 'slot')
    active_id = strict_int(identity.get('activeId'), 'activeId')
    bin_step = strict_int(identity.get('binStep'), 'binStep')
    mint_x, mint_y = str(identity['mintX']), str(identity['mintY'])
    cov, arrays = bins_report.get('coverage') or {}, bins_report.get('arrays') or []
    exp_a = strict_int(cov.get('expected', len(arrays)), 'expected')
    dec_a = strict_int(cov.get('decoded', len(arrays)), 'decoded')
    if exp_a != dec_a or cov.get('missing', 0) != 0 or cov.get('unsupported', 0) != 0:
        return None
    src_hash = (source_sha if isinstance(source_sha, str) and HEX64_RE.fullmatch(source_sha)
                else hashlib.sha256(f'{pool}:{slot}:{observed_ms}'.encode()).hexdigest())
    dec_meta = json.dumps({'pool': pool, 'slot': slot, 'activeId': active_id, 'arrays': len(arrays)}, sort_keys=True)
    dec_hash = hashlib.sha256(dec_meta.encode()).hexdigest()
    day_str, idl_b = _ms_to_utc_day(observed_ms), str(identity.get('idlBlob') or IDL_BLOB)
    pool_row = {
        'pool': pool, 'day': day_str, 'source_sha256': src_hash, 'idlBlob': idl_b, 'mintX': mint_x, 'mintY': mint_y,
        'feeStateJson': json.dumps(fee_state, separators=(',', ':')) if fee_state else None,
        'decoded_sha256': dec_hash, 'slot': slot, 'observedAtMs': observed_ms, 'decimalsX': dx, 'decimalsY': dy,
        'activeId': active_id, 'binStep': bin_step, 'expectedArrays': exp_a, 'decodedArrays': dec_a,
    }
    bin_rows = [{
        'pool': pool, 'day': day_str, 'source_sha256': src_hash, 'idlBlob': idl_b, 'mintX': mint_x, 'mintY': mint_y,
        'arrayAddress': str(arr.get('address') or 'Arr' + '1' * 41), 'amountXRaw': str(b.get('amountXRaw', '0')),
        'amountYRaw': str(b.get('amountYRaw', '0')), 'priceQ64Raw': str(b['priceQ64Raw']),
        'liquiditySupplyRaw': str(b.get('liquiditySupplyRaw', '0')),
        'feeXPerTokenRaw': str(b.get('feeXPerTokenRaw', '0')), 'feeYPerTokenRaw': str(b.get('feeYPerTokenRaw', '0')),
        'openOrderAmountRaw': _opt_str(b.get('openOrderAmountRaw')),
        'totalProcessingOrderAmountRaw': _opt_str(b.get('totalProcessingOrderAmountRaw')),
        'processedOrderRemainingAmountRaw': _opt_str(b.get('processedOrderRemainingAmountRaw')),
        'slot': slot, 'observedAtMs': observed_ms, 'decimalsX': dx, 'decimalsY': dy,
        'activeId': active_id, 'binStep': bin_step,
        'arrayIndex': strict_int(arr.get('index', 0), 'arrayIndex'),
        'arrayVersion': strict_int(arr.get('version', 2), 'arrayVersion'),
        'binId': strict_int(b.get('binId'), 'binId'),
    } for arr in arrays for b in arr.get('bins') or ()]
    return {'pool': pool, 'day': day_str, 'slot': slot, 'observedAtMs': observed_ms,
            'pool_row': pool_row, 'bin_rows': bin_rows} if bin_rows else None


def _extract_decoded_swaps(
    decoded: dict[str, Any], pool_filter: str | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    pool = decoded.get('pool')
    if (not isinstance(pool, str) or POOL_RE.fullmatch(pool) is None
            or (pool_filter and pool != pool_filter) or decoded.get('position') is not None or decoded.get('gaps')):
        return ([], [])
    tx_rows, swap_rows, tx_map = [], [], {}
    for tx in decoded.get('transactions') or ():
        sig, bt, slot = tx.get('signature'), tx.get('blockTime'), tx.get('slot')
        if not isinstance(sig, str) or not is_strict_int(bt) or not is_strict_int(slot):
            continue
        ok = tx.get('success') is True
        rec = {
            'pool': pool, 'day': _ms_to_utc_day(bt * 1000), 'source_sha256': hashlib.sha256(sig.encode()).hexdigest(),
            'signature': sig, 'decodeStatus': 'DECODED_UNVERIFIED' if ok else 'FAILED_TRANSACTION', 'gapsJson': '[]',
            'slot': slot, 'blockTime': bt, 'txIndex': strict_int(tx.get('txIndex', 0), 'txIndex'),
            'swapCount': strict_int(tx.get('eventCount', 0), 'eventCount'), 'liquidityCount': 0,
        }
        tx_rows.append(rec)
        if ok:
            tx_map[sig] = rec
    for ev in decoded.get('events') or ():
        sig, direction, ev_slot, ev_bt = ev.get('signature'), ev.get('direction'), ev.get('slot'), ev.get('blockTime')
        if (not isinstance(sig, str) or (tx_rec := tx_map.get(sig)) is None
                or direction not in ('X_TO_Y', 'Y_TO_X') or not is_strict_int(ev_slot) or not is_strict_int(ev_bt)):
            continue
        swap_rows.append({
            'pool': pool, 'day': tx_rec['day'], 'source_sha256': tx_rec['source_sha256'],
            'id': str(ev.get('id') or f"{sig}:{ev.get('eventIndex', 0)}"), 'signature': sig,
            'event': str(ev.get('event') or 'Swap2Evt'), 'direction': direction,
            'source': str(ev.get('source') or 'CPI'), 'idlBlob': str(decoded.get('idlBlob') or IDL_BLOB),
            'feeToken': ev.get('feeToken'), 'orderSource': 'BLOCK_SIGNATURES', 'decodeStatus': 'DECODED_UNVERIFIED',
            'amountInRaw': str(ev['amountInRaw']), 'amountOutRaw': str(ev['amountOutRaw']),
            'feeBpsFieldRaw': str(ev.get('feeBpsFieldRaw') or '0'),
            'protocolFeeRaw': str(ev.get('protocolFeeRaw') or '0'), 'hostFeeRaw': str(ev.get('hostFeeRaw') or '0'),
            'legacyFeeRaw': _opt_str(ev.get('legacyFeeRaw')), 'mmFeeRaw': _opt_str(ev.get('mmFeeRaw')),
            'amountLeftRaw': _opt_str(ev.get('amountLeftRaw')),
            'limitOrderFeeRaw': _opt_str(ev.get('limitOrderFeeRaw')), 'slot': ev_slot,
            'txIndex': strict_int(ev.get('txIndex', tx_rec['txIndex']), 'txIndex'),
            'eventIndex': strict_int(ev.get('eventIndex', 0), 'eventIndex'), 'blockTime': ev_bt,
            'outerIndex': strict_int(ev['outerIndex'], 'outerIndex') if ev.get('outerIndex') is not None else 0,
            'innerIndex': strict_int(ev['innerIndex'], 'innerIndex') if ev.get('innerIndex') is not None else 0,
            'startBinId': strict_int(ev.get('startBinId', 0), 'startBinId'),
            'endBinId': strict_int(ev.get('endBinId', 0), 'endBinId'), 'feeOnInput': bool(ev.get('feeOnInput', True)),
        })
    return (tx_rows, swap_rows)


def export_live_to_warehouse(
    repo_root: Path, output_dir: Path, data_dir: Path | None = None,
    pool_filter: str | None = None, study_name: str | None = None, idl_path: Path | None = None,
) -> dict[str, Any]:
    repo_root = Path(repo_root).resolve()
    d_root = Path(data_dir).resolve() if data_dir else repo_root / 'data'
    idl_file = Path(idl_path).resolve() if idl_path else d_root / 'raw' / 'dlmm-idl.json'
    out_root = Path(output_dir).expanduser().resolve()
    snaps_by_ps: dict[tuple[str, int], dict[str, Any]] = {}
    txs_by_ps: dict[tuple[str, str], dict[str, Any]] = {}
    swaps_by_pi: dict[tuple[str, str], dict[str, Any]] = {}
    decode_warnings: list[Any] = []

    def _add_bundle(b: dict[str, Any] | None) -> None:
        if b is not None and (not pool_filter or b['pool'] == pool_filter):
            key = (b['pool'], b['slot'])
            if (prev := snaps_by_ps.get(key)) is None or b['observedAtMs'] >= prev['observedAtMs']:
                snaps_by_ps[key] = b

    def _ingest_swaps(dec: dict[str, Any]) -> None:
        t_rows, s_rows = _extract_decoded_swaps(dec, pool_filter=pool_filter)
        txs_by_ps.update({(tr['pool'], tr['signature']): tr for tr in t_rows})
        swaps_by_pi.update({(sr['pool'], sr['id']): sr for sr in s_rows})

    if (live_root := d_root / 'live').is_dir():
        for st_file in sorted(live_root.glob('*/state.json')):
            if (st := _read_json_opt(st_file)) is None:
                decode_warnings.append({'file': str(st_file), 'reason': 'MALFORMED_STATE_JSON'})
                continue
            if pool_filter and st.get('pool') != pool_filter:
                continue
            streams = st.get('streams') or {}
            mkt_s = streams.get('market') or {}
            for ev_obj, rec_ms in ((mkt_s.get('evidence'), mkt_s.get('receivedAt')),
                                   (mkt_s.get('previousEvidence'), mkt_s.get('previousReceivedAt'))):
                if isinstance(ev_obj, dict) and is_strict_int(rec_ms):
                    ident = ev_obj.get('identity') or {}
                    _add_bundle(_extract_snapshot_bundle(
                        ident, ev_obj.get('bins') or {}, rec_ms, str(ident.get('rawHash') or ''),
                        ev_obj.get('feeState')))
            hist_s = streams.get(f"history:{st.get('pool')}") or {}
            for ev_obj in (hist_s.get('evidence'), hist_s.get('previousEvidence')):
                if isinstance(ev_obj, dict) and isinstance(
                        dec := ev_obj.get('decoded') or (ev_obj.get('recentHead') or {}).get('evidence', {}).get(
                            'decoded'), dict):
                    _ingest_swaps(dec)
    pending_acc, pending_sw = [], []
    if (raw_root := d_root / 'raw').is_dir():
        for cdir in sorted(p for p in raw_root.iterdir() if p.is_dir() and (p / 'manifest.json').is_file()):
            if (m := _read_json_opt(cdir / 'manifest.json')) is None or (pool_filter and m.get('pool') != pool_filter):
                continue
            sidecar = cdir / 'decoded.json'
            if cdir.name.startswith('accounts-') and m.get('status') in ('CAPTURED_UNVERIFIED', 'PARTIAL'):
                obs_ms = _iso_to_ms(m.get('receivedAt') or m.get('requestedAt'))
                if obs_ms is not None and (sc := _read_json_opt(sidecar)) is not None:
                    try:
                        _add_bundle(_extract_snapshot_bundle(
                            sc['identity'], sc['bins'], obs_ms, (m.get('raw') or {}).get('sha256', ''),
                            sc.get('feeState')))
                        continue
                    except Exception as exc:
                        decode_warnings.append({'dir': str(cdir), 'reason': str(exc)})
                if not (isinstance(m.get('pool'), str) and is_strict_int(m.get('contextSlot'))
                        and (m['pool'], m['contextSlot']) in snaps_by_ps):
                    pending_acc.append(cdir)
            elif (cdir.name.startswith('swaps-') and m.get('status') == 'BOUNDED_SAMPLE_CAPTURED_UNVERIFIED'
                  and m.get('position') is None):
                if (sc := _read_json_opt(sidecar)) is not None:
                    try:
                        _ingest_swaps(sc)
                        continue
                    except Exception as exc:
                        decode_warnings.append({'dir': str(cdir), 'reason': str(exc)})
                pending_sw.append(cdir)
    for item in _iter_decoded_raw_captures_via_node(repo_root, idl_file, pending_acc, pending_sw):
        kind = item.get('kind')
        if kind == 'error':
            decode_warnings.append(item)
        elif kind == 'market' and (
                obs_ms := _iso_to_ms(item['manifest'].get('receivedAt') or item['manifest'].get('requestedAt'))
        ) is not None:
            _add_bundle(_extract_snapshot_bundle(
                item['identity'], item['bins'], obs_ms,
                str((item['manifest'].get('raw') or {}).get('sha256') or ''), item.get('feeState')))
        elif kind == 'swap':
            _ingest_swaps(item['decoded'])
    if not snaps_by_ps:
        raise ValueError('NO_ELIGIBLE_LIVE_SNAPSHOTS_FOUND')
    study_id = study_name or (out_root.name if out_root.name.startswith('study-') else 'study-live-export-0001')
    study_dir = out_root if out_root.name == study_id else out_root / study_id
    study_dir.mkdir(parents=True, exist_ok=True)
    existing_revs, existing_anchors, started_cands = {}, {}, []
    cat_path = study_dir / 'catalog.json'
    if (old_cat := _read_json_opt(cat_path)) is not None:
        if is_strict_int(old_cat.get('startedMs')):
            started_cands.append(int(old_cat['startedMs']))
        for pe in old_cat.get('pools') or ():
            if isinstance(pe.get('pool'), str) and is_strict_int(pe.get('anchorExclusive')):
                existing_anchors[pe['pool']] = int(pe['anchorExclusive'])
        for rev in old_cat.get('revisions') or ():
            existing_revs[rev['pool'], rev['day']] = rev
    partitions: dict[tuple[str, str], dict[str, list[dict[str, Any]]]] = {}
    for b in sorted(snaps_by_ps.values(), key=lambda x: (x['pool'], x['slot'])):
        part = partitions.setdefault((b['pool'], b['day']), {k: [] for k in SCHEMAS})
        part['pool_snapshots'].append(b['pool_row'])
        part['bin_snapshots'].extend(b['bin_rows'])
        started_cands.append(b['observedAtMs'])
        cand_a, prev_a = max(0, b['slot'] - 1), existing_anchors.get(b['pool'])
        existing_anchors[b['pool']] = cand_a if prev_a is None else min(prev_a, cand_a)
    for tr in sorted(txs_by_ps.values(), key=lambda x: (x['pool'], x['slot'], x['txIndex'])):
        if (k := (tr['pool'], tr['day'])) in partitions:
            partitions[k]['transactions'].append(tr)
    for sr in sorted(swaps_by_pi.values(), key=lambda x: (x['pool'], x['slot'], x['txIndex'], x['eventIndex'])):
        if (k := (sr['pool'], sr['day'])) in partitions:
            partitions[k]['swaps'].append(sr)
    written_revs = []
    for (pool, day_str), tables_data in sorted(partitions.items()):
        tmp_dir = study_dir / pool / day_str / '_staging_export'
        shutil.rmtree(tmp_dir, ignore_errors=True)
        tmp_dir.mkdir(parents=True, exist_ok=True)
        files_meta, fp_h = [], hashlib.sha256(f'{pool}:{day_str}:v3'.encode())
        for kind, schema in SCHEMAS.items():
            pq_path = tmp_dir / f'{kind}.parquet'
            tbl = pa.Table.from_pylist(tables_data[kind], schema=schema)
            pq.write_table(tbl, pq_path, compression='zstd')
            f_sha = sha256_file(pq_path)
            fp_h.update(f'{kind}:{f_sha}'.encode())
            files_meta.append({'path': pq_path.name, 'kind': kind, 'rows': tbl.num_rows,
                               'bytes': pq_path.stat().st_size, 'sha256': f_sha})
        fp = fp_h.hexdigest()
        rev_name = f'revision-{fp}'
        rev_dir = study_dir / pool / day_str / rev_name
        shutil.rmtree(rev_dir, ignore_errors=True)
        tmp_dir.rename(rev_dir)
        lo_ms, hi_ms = _day_bounds_ms(day_str)
        slots = [int(r['slot']) for r in tables_data['pool_snapshots']]
        dec_tx_n = sum(1 for r in tables_data['transactions'] if r['decodeStatus'] == 'DECODED_UNVERIFIED')
        manifest = {
            'schemaVersion': 1, 'kind': 'FORWARD_DAILY_OBSERVATIONS', 'pool': pool, 'day': day_str,
            'createdAt': dt.datetime.now(dt.timezone.utc).isoformat(), 'fingerprint': fp, 'fingerprintVersion': 3,
            'fromMs': lo_ms, 'untilMs': hi_ms, 'partialUtcDay': True,
            'sourceState': {'anchor': max(0, min(slots) - 1), 'watermark': max(slots),
                            'snapshots': {'n': len(slots), 'maxSlot': max(slots)}, 'indexed': {'n': 0},
                            'transactions': {'n': len(tables_data['transactions']), 'decoded': dec_tx_n},
                            'nullBlockTime': 0},
            'quality': {'tx_DECODED_UNVERIFIED': dec_tx_n}, 'files': files_meta,
            'snapshotClock': 'LOCAL_RECEIPT_UTC', 'transactionClock': 'CHAIN_BLOCK_TIME_UTC',
            'historyComplete': False, 'exactReplayReady': False,
            'statisticalSufficiency': 'NOT_ASSESSED', 'rawEvidenceRetainedInSQLite': False,
        }
        m_path = rev_dir / 'manifest.json'
        m_path.write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
        verify_revision(study_dir, pool, day_str, rev_name, verify_hashes=True)
        rev_entry = {'pool': pool, 'day': day_str, 'revision': rev_name, 'files': files_meta,
                     'manifest': f'{pool}/{day_str}/{rev_name}/manifest.json', 'manifestSha256': sha256_file(m_path),
                     'sourceState': manifest['sourceState'], 'quality': manifest['quality'],
                     'rowsByTable': {k: len(v) for k, v in tables_data.items()}}
        existing_revs[pool, day_str] = rev_entry
        written_revs.append(rev_entry)
    all_revs = [existing_revs[k] for k in sorted(existing_revs)]
    cat_path.write_text(json.dumps({
        'schemaVersion': 1, 'kind': 'FORWARD_DATASET_CATALOG', 'study': study_id,
        'startedMs': min(started_cands) if started_cands else 0,
        'pools': [{'pool': p, 'anchorExclusive': a} for p, a in sorted(existing_anchors.items())],
        'generatedAt': dt.datetime.now(dt.timezone.utc).isoformat(), 'revisions': all_revs,
        'historyComplete': False, 'exactReplayReady': False, 'cloudUploadVerified': False,
    }, indent=2) + '\n', encoding='utf-8')
    return {'status': 'OK', 'study': study_id, 'studyRoot': str(study_dir),
            'poolsExported': sorted({p for p, _ in partitions}), 'snapshotsExported': len(snaps_by_ps),
            'swapsExported': len(swaps_by_pi), 'revisionsWritten': len(written_revs),
            'totalRevisionsInCatalog': len(all_revs), 'warnings': decode_warnings[:20]}
