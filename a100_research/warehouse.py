"""Warehouse discovery, strict Parquet verification, causal flow loading, and CSR packing."""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections import Counter, deque
from dataclasses import field, make_dataclass
import datetime as dt
import json
import math
from pathlib import Path
import shutil
from typing import Any
import numpy as np
import pyarrow.parquet as pq

from .ledger import Q64, U64_MAX, U128_MAX, LedgerError, fee_rate_from_state
from .schemas import DAY_RE, HEX64_RE, IDL_BLOB, KNOWN_QUOTE_MINTS, POOL_RE, SCHEMAS, sha256_file, strict_int

def _require(ok: bool, reason: str) -> None:
    if not ok:
        raise ValueError(reason)

def _pint(v: Any, name: str, opt: bool = False) -> int | None:
    if opt and (v is None or v == ''):
        return None
    _require(v is not None and not isinstance(v, (bool, float)), f'INVALID_RAW_INT:{name}')
    if isinstance(v, int):
        _require(opt or v >= 0, f'INVALID_RAW_INT:{name}')
        return v
    s = str(v).strip()
    mag = s[1:] if opt and s.startswith('-') else s
    _require(mag != '' and mag.isascii() and mag.isdigit(), f'INVALID_RAW_INT:{name}')
    return int(s)

_req_int = lambda v, n: int(_pint(v, n, False))
_opt_int = lambda v, n='opt': _pint(v, n, True)

def _bin_post(self: Any) -> None:
    ords = (self.open_order_amount_raw, self.total_processing_order_amount_raw, self.processed_order_remaining_amount_raw)
    object.__setattr__(self, 'has_active_orders', any(x is not None for x in ords) if self.array_version == 2 else any(bool(x) for x in ords))

BinState = make_dataclass('BinState', [
    *'bin_id amount_x_raw amount_y_raw price_q64_raw liquidity_supply_raw fee_x_per_token_raw fee_y_per_token_raw array_version'.split(),
    ('open_order_amount_raw', Any, None), ('total_processing_order_amount_raw', Any, None), ('processed_order_remaining_amount_raw', Any, None),
    ('has_active_orders', bool, field(init=False, repr=False, compare=False))], frozen=True, namespace={'__post_init__': _bin_post})
SwapObs = make_dataclass('SwapObs', 'slot block_time tx_index event_index direction start_bin_id end_bin_id amount_in_raw amount_out_raw mm_fee_raw fee_token decode_status'.split(), frozen=True)
PoolSnapshot = make_dataclass('PoolSnapshot', [
    *'pool day slot observed_ms t mint_x mint_y decimals_x decimals_y active_id bin_step price_human exit_depth_y fee_bps protocol_share flow_y flow_window_seconds buy_imbalance expected_arrays decoded_arrays bins'.split(),
    ('fee_state', Any, None), ('interval_id', Any, None)])
PoolSegment = make_dataclass('PoolSegment', [
    *'pool segment_id mint_x mint_y decimals_x decimals_y bin_step quote_symbol snapshots swaps'.split(),
    ('interval_id', Any, None), ('_c_data', Any, field(default=None, init=False, repr=False, compare=False))],
    namespace={'start_t': property(lambda s: s.snapshots[0].t), 'end_t': property(lambda s: s.snapshots[-1].t), 'anchor_price': property(lambda s: float(10 ** (s.decimals_x - s.decimals_y)))})
PoolDataset = make_dataclass('PoolDataset', 'study pool mint_x mint_y decimals_x decimals_y bin_step quote_symbol segments swaps selection audit'.split())

_SNAP_FLT_ATTRS = (('snap_ed', 'exit_depth_y'), ('snap_fbps', 'fee_bps'), ('snap_pshare', 'protocol_share'), ('snap_flow', 'flow_y'), ('snap_fwin', 'flow_window_seconds'), ('snap_bimb', 'buy_imbalance'))
_SNAP_KEYS = ('snap_t', 'snap_slot', 'snap_aid', 'snap_px', *(k for k, _ in _SNAP_FLT_ATTRS))
_BIN_U64_KEYS = ('bin_ax', 'bin_ay', 'bin_pq_lo', 'bin_pq_hi', 'bin_sup_lo', 'bin_sup_hi', 'bin_fgx_lo', 'bin_fgx_hi', 'bin_fgy_lo', 'bin_fgy_hi')
_BIN_KEYS, _SW_KEYS = ('bin_id', *_BIN_U64_KEYS, 'bin_ver', 'bin_flags'), ('sw_slot', 'sw_bt', 'sw_dir', 'sw_in', 'sw_out')

def ensure_segment_c_data(seg: PoolSegment) -> dict[str, Any]:
    snaps = [s for s in seg.snapshots if s.price_human is not None and s.price_human > 0]
    sig = (len(snaps), snaps[0].slot if snaps else -1, snaps[-1].slot if snaps else -1, len(seg.swaps))
    if (cd := getattr(seg, '_c_data', None)) is not None and cd.get('sig') == sig:
        return cd
    T, n_alloc = len(snaps), max(1, sum(len(s.bins) for s in snaps))
    snap_off, bin_id = np.empty(T + 1, dtype=np.int32), np.empty(n_alloc, dtype=np.int32)
    u64 = {k: np.empty(n_alloc, dtype=np.uint64) for k in _BIN_U64_KEYS}
    bin_ver, bin_flags, cur = np.empty(n_alloc, dtype=np.uint8), np.empty(n_alloc, dtype=np.uint8), 0
    for i, snap in enumerate(snaps):
        snap_off[i] = cur
        for bid in sorted(snap.bins):
            b = snap.bins[bid]
            ax, ay, pq64, sup = b.amount_x_raw, b.amount_y_raw, b.price_q64_raw, b.liquidity_supply_raw
            bin_id[cur], u64['bin_ax'][cur], u64['bin_ay'][cur] = bid, ax if 0 <= ax <= U64_MAX else 0, ay if 0 <= ay <= U64_MAX else 0
            for kl, kh, v128 in (('bin_pq_lo', 'bin_pq_hi', pq64), ('bin_sup_lo', 'bin_sup_hi', sup), ('bin_fgx_lo', 'bin_fgx_hi', b.fee_x_per_token_raw), ('bin_fgy_lo', 'bin_fgy_hi', b.fee_y_per_token_raw)):
                u64[kl][cur], u64[kh][cur] = v128 & U64_MAX, (v128 >> 64) & U64_MAX
            bin_ver[cur] = b.array_version & 0xFF
            bin_flags[cur] = int(b.array_version in (2, 3)) | (int(not b.has_active_orders) << 1) | (int(0 <= ax <= U64_MAX and 0 <= ay <= U64_MAX and 0 < sup <= U128_MAX and pq64 > 0) << 2)
            cur += 1
    snap_off[T] = cur
    swaps, n_sw = seg.swaps, len(seg.swaps)
    cd = {
        'sig': sig, 'T': T, 'n_sw': n_sw, 'snap_off': snap_off, 'bin_id': bin_id, **u64, 'bin_ver': bin_ver, 'bin_flags': bin_flags,
        'snap_t': np.array([s.t for s in snaps], dtype=np.int64), 'snap_slot': np.array([s.slot for s in snaps], dtype=np.int64),
        'snap_aid': np.array([s.active_id for s in snaps], dtype=np.int32), 'snap_px': np.array([float(s.price_human) for s in snaps], dtype=np.float64),
        **{k: np.array([math.nan if (v := getattr(s, a)) is None else float(v) for s in snaps], dtype=np.float64) for k, a in _SNAP_FLT_ATTRS},
        'sw_slot': np.array([sw.slot for sw in swaps], dtype=np.int64) if n_sw else np.empty(1, dtype=np.int64),
        'sw_bt': np.array([sw.block_time for sw in swaps], dtype=np.int64) if n_sw else np.empty(1, dtype=np.int64),
        'sw_dir': np.array([0 if sw.direction == 'X_TO_Y' else 1 if sw.direction == 'Y_TO_X' else 2 for sw in swaps], dtype=np.uint8) if n_sw else np.empty(1, dtype=np.uint8),
        'sw_in': np.array([sw.amount_in_raw if 0 <= sw.amount_in_raw <= U64_MAX else 0 for sw in swaps], dtype=np.uint64) if n_sw else np.empty(1, dtype=np.uint64),
        'sw_out': np.array([sw.amount_out_raw if 0 <= sw.amount_out_raw <= U64_MAX else 0 for sw in swaps], dtype=np.uint64) if n_sw else np.empty(1, dtype=np.uint64),
    }
    seg._c_data = cd
    return cd

def resolve_study_root(study_root: Path) -> Path:
    sr = Path(study_root).expanduser()
    if not (sr / 'catalog.json').is_file() and sr.parent.name.startswith('datasets') and sr.parent.parent.is_dir():
        if matches := sorted((d / sr.name for d in sr.parent.parent.glob('datasets*') if d.is_dir() and (d / sr.name / 'catalog.json').is_file()), key=lambda p: p.stat().st_mtime, reverse=True):
            return matches[0]
    return sr

def load_catalog(study_root: Path) -> dict[str, Any]:
    path = resolve_study_root(study_root) / 'catalog.json'
    _require(path.is_file(), f'CATALOG_NOT_FOUND:{path}')
    cat = json.loads(path.read_text(encoding='utf-8'))
    _require(cat.get('schemaVersion') == 1 and cat.get('kind') == 'FORWARD_DATASET_CATALOG' and isinstance(cat.get('revisions'), list), 'CATALOG_INVALID')
    return cat

def discover_studies(drive_root: Path) -> list[dict[str, Any]]:
    root = Path(drive_root).expanduser()
    _require(root.is_dir(), f'DRIVE_ROOT_NOT_FOUND:{root}')
    cands, seen = ([root] if (root / 'catalog.json').is_file() else []), set()
    if not cands:
        for ds in sorted((d for d in root.glob('datasets*') if d.is_dir()), key=lambda d: (int(d.name != 'datasets'), -d.stat().st_mtime)) or [root]:
            for ch in sorted(ds.iterdir()):
                if ch.is_dir() and ch.name not in seen and (ch / 'catalog.json').is_file():
                    seen.add(ch.name)
                    cands.append(ch)
    return [{'study': (c := load_catalog(sd)).get('study', sd.name), 'path': str(sd), 'startedMs': c.get('startedMs'), 'dynamicPools': bool(c.get('dynamicPools', False)),
             'pools': sorted({p['pool'] for p in c.get('pools', [])} | {r['pool'] for r in c.get('revisions', [])}),
             'days': sorted({r['day'] for r in c.get('revisions', [])}), 'revisionCount': len(c.get('revisions', []))} for sd in cands]

def verify_revision(study_root: Path, pool: str, day: str, revision: str, verify_hashes: bool = True) -> dict[str, Any]:
    _require(POOL_RE.fullmatch(pool) is not None and DAY_RE.fullmatch(day) is not None and revision.startswith('revision-') and HEX64_RE.fullmatch(revision[9:]) is not None, f'INVALID_REVISION:{revision}')
    rdir = study_root / pool / day / revision
    _require(rdir.is_dir() and (mp := rdir / 'manifest.json').is_file(), f'MANIFEST_MISSING:{rdir}')
    m = json.loads(mp.read_text(encoding='utf-8'))
    fp = m.get('fingerprint', '')
    _require(m.get('schemaVersion') == 1 and m.get('kind') == 'FORWARD_DAILY_OBSERVATIONS' and m.get('pool') == pool and m.get('day') == day
             and HEX64_RE.fullmatch(fp) is not None and revision == f'revision-{fp}' and m.get('historyComplete') is False and m.get('exactReplayReady') is False, 'MANIFEST_INVALID')
    files = m.get('files', [])
    _require(len(files) == len(SCHEMAS) and {x['kind'] for x in files} == set(SCHEMAS), 'MANIFEST_TABLE_SET')
    for it in files:
        k, pqp = it['kind'], rdir / it['path']
        _require(it['path'] == f'{k}.parquet' and HEX64_RE.fullmatch(it['sha256']) is not None and pqp.is_file() and pqp.stat().st_size == it['bytes'], f'PARQUET_SPEC_OR_SIZE:{pqp}')
        if verify_hashes:
            _require(sha256_file(pqp) == it['sha256'], f'PARQUET_SHA256_MISMATCH:{pqp}')
        pf = pq.ParquetFile(pqp)
        _require(pf.metadata.num_rows == it['rows'] and pf.schema_arrow.equals(SCHEMAS[k]), f'PARQUET_SCHEMA_OR_ROWS:{pqp}')
    return m

def _rev_rank(sr: Path, e: dict[str, Any]) -> tuple[int, int, str]:
    rows, mp, cr = e.get('rowsByTable', {}), sr / e['pool'] / e['day'] / e['revision'] / 'manifest.json', ''
    try:
        cr = str(json.loads(mp.read_text(encoding='utf-8')).get('createdAt', '')) if mp.is_file() else ''
    except Exception:
        pass
    return (int(rows.get('pool_snapshots', 0)) + int(rows.get('transactions', 0)), int(bool(cr)), cr)

def resolve_selection(study_root: Path, catalog: dict[str, Any], selection_path: Path | None = None, pool_filter: str | None = None) -> list[dict[str, Any]]:
    idx = {(r['pool'], r['day'], r['revision']): r for r in catalog.get('revisions', [])}
    if selection_path is not None:
        raw = json.loads(Path(selection_path).read_text(encoding='utf-8'))
        _require(isinstance(raw, list) and bool(raw), 'SELECTION_EMPTY')
        seen, out = set(), []
        for it in raw:
            p, d, rv = it['pool'], it['day'], it['revision']
            if not pool_filter or p == pool_filter:
                _require((p, d) not in seen, f'DUPLICATE_POOL_DAY:{p}/{d}')
                seen.add((p, d))
                out.append(idx.get((p, d, rv), {'pool': p, 'day': d, 'revision': rv}))
        _require(bool(out), 'SELECTION_MATCHED_NO_ROWS')
        return sorted(out, key=lambda x: (x['pool'], x['day']))
    by_pd: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for e in catalog.get('revisions', []):
        if not pool_filter or e['pool'] == pool_filter:
            by_pd.setdefault((e['pool'], e['day']), []).append(e)
    _require(bool(by_pd), 'NO_MATCHING_POOL_REVISIONS')
    return [max(cs, key=lambda e: _rev_rank(study_root, e)) for _, cs in sorted(by_pd.items())]

def stage_to_cache(study_root: Path, selection: list[dict[str, Any]], cache_dir: Path | None, verify_hashes: bool = True, already_verified: bool = False) -> Path:
    if cache_dir is None:
        return study_root
    tgt = Path(cache_dir) / study_root.name
    tgt.mkdir(parents=True, exist_ok=True)
    _cp = lambda s, d: shutil.copy2(s, d) if not d.exists() or sha256_file(s) != sha256_file(d) else None
    _cp(study_root / 'catalog.json', tgt / 'catalog.json')
    for it in selection:
        sdir, ddir = study_root / it['pool'] / it['day'] / it['revision'], tgt / it['pool'] / it['day'] / it['revision']
        ddir.mkdir(parents=True, exist_ok=True)
        m = json.loads((sdir / 'manifest.json').read_text(encoding='utf-8')) if already_verified else verify_revision(study_root, it['pool'], it['day'], it['revision'], verify_hashes)
        _cp(sdir / 'manifest.json', ddir / 'manifest.json')
        for fm in m['files']:
            if not ((fd := ddir / fm['path']).exists() and fd.stat().st_size == fm['bytes'] and (not verify_hashes or sha256_file(fd) == fm['sha256'])):
                shutil.copy2(sdir / fm['path'], fd)
    return tgt

def load_pool_dataset(study_root: Path, pool: str, selection_path: Path | None = None, max_gap_seconds: int = 300,
                      flow_window_seconds: int = 240, verify_hashes: bool = True, cache_dir: Path | None = None) -> PoolDataset:
    study_root = resolve_study_root(study_root)
    cat = load_catalog(study_root)
    sel = [s for s in resolve_selection(study_root, cat, selection_path, pool) if s['pool'] == pool]
    _require(bool(sel), f'POOL_NOT_IN_SELECTION:{pool}')
    for s in sel:
        verify_revision(study_root, s['pool'], s['day'], s['revision'], verify_hashes)
    rroot = stage_to_cache(study_root, sel, cache_dir, verify_hashes, already_verified=True)
    pool_rows, bins_by_slot, swaps, skip_sw, tx_cnt, q_tot, null_bt = [], {}, [], Counter(), Counter(), Counter(), 0
    for it in sel:
        rdir = rroot / it['pool'] / it['day'] / it['revision']
        m = json.loads((rdir / 'manifest.json').read_text(encoding='utf-8'))
        q_tot.update({k: int(v) for k, v in (m.get('quality') or {}).items()})
        null_bt += int((m.get('sourceState') or {}).get('nullBlockTime', 0))
        pool_rows.extend(pq.read_table(rdir / 'pool_snapshots.parquet').to_pylist())
        bc = pq.read_table(rdir / 'bin_snapshots.parquet').to_pydict()
        for sl, oms, bid, ax, ay, pq64, lsup, fgx, fgy, ver, o1, o2, o3 in zip(*(bc[k] for k in ('slot', 'observedAtMs', 'binId', 'amountXRaw', 'amountYRaw', 'priceQ64Raw', 'liquiditySupplyRaw', 'feeXPerTokenRaw', 'feeYPerTokenRaw', 'arrayVersion', 'openOrderAmountRaw', 'totalProcessingOrderAmountRaw', 'processedOrderRemainingAmountRaw'))):
            bins_by_slot.setdefault((_req_int(sl, 'slot'), _req_int(oms, 'observedAtMs')), {})[strict_int(bid, 'binId')] = BinState(
                bid, _req_int(ax, 'amountXRaw'), _req_int(ay, 'amountYRaw'), _req_int(pq64, 'priceQ64Raw'), _req_int(lsup, 'liquiditySupplyRaw'),
                _req_int(fgx, 'feeXPerTokenRaw'), _req_int(fgy, 'feeYPerTokenRaw'), _req_int(ver, 'arrayVersion'), _opt_int(o1), _opt_int(o2), _opt_int(o3))
        sc = pq.read_table(rdir / 'swaps.parquet').to_pydict()
        for sl, bt, txi, evi, dirc, sbid, ebid, ain, aout, mmf, ftok, dst in zip(*(sc[k] for k in ('slot', 'blockTime', 'txIndex', 'eventIndex', 'direction', 'startBinId', 'endBinId', 'amountInRaw', 'amountOutRaw', 'mmFeeRaw', 'feeToken', 'decodeStatus'))):
            if (st := str(dst)) != 'DECODED_UNVERIFIED':
                skip_sw[st] += 1
            elif bt is None:
                skip_sw['NULL_BLOCK_TIME'] += 1
            elif dirc not in ('X_TO_Y', 'Y_TO_X'):
                skip_sw['UNKNOWN_DIRECTION'] += 1
            else:
                swaps.append(SwapObs(_req_int(sl, 'slot'), strict_int(bt, 'blockTime'), _req_int(txi, 'txIndex'), _req_int(evi, 'eventIndex'), str(dirc), strict_int(sbid, 'startBinId'), strict_int(ebid, 'endBinId'), _req_int(ain, 'amountInRaw'), _req_int(aout, 'amountOutRaw'), _opt_int(mmf), ftok, st))
        tx_cnt.update(str(v) for v in pq.read_table(rdir / 'transactions.parquet', columns=['decodeStatus']).to_pydict()['decodeStatus'])
    _require(bool(pool_rows), f'NO_POOL_SNAPSHOTS:{pool}')
    by_sl: dict[int, dict[str, Any]] = {}
    for r in pool_rows:
        sl = _req_int(r['slot'], 'slot')
        if sl not in by_sl or _req_int(r['observedAtMs'], 'observedAtMs') >= _req_int(by_sl[sl]['observedAtMs'], 'observedAtMs'):
            by_sl[sl] = r
    sw_bt = sorted(swaps, key=lambda s: (s.block_time, s.slot, s.tx_index, s.event_index))
    sw_ts = [s.block_time for s in sw_bt]
    swaps.sort(key=lambda s: (s.slot, s.block_time, s.tx_index, s.event_index))
    sw_sls, dyn = [s.slot for s in swaps], bool(cat.get('dynamicPools'))
    ivs: list[dict[str, Any]] = []
    for iv in sorted(([iv for iv in cat.get('poolIntervals') or [] if iv.get('pool') == pool] if dyn else []), key=lambda x: int(x['entered_ms'])):
        if ivs and (ivs[-1].get('exit_ms') is None or int(iv['entered_ms']) - int(ivs[-1]['exit_ms']) <= max_gap_seconds * 1000):
            ivs[-1]['exit_ms'] = None if ivs[-1].get('exit_ms') is None or iv.get('exit_ms') is None else max(int(ivs[-1]['exit_ms']), int(iv['exit_ms']))
        else:
            ivs.append(dict(iv))
    iv_st, snaps, fs_cnt, ab_miss, sw_lo = [int(iv['entered_ms']) for iv in ivs], [], 0, 0, 0
    for row in (by_sl[k] for k in sorted(by_sl)):
        sl, oms = _req_int(row['slot'], 'slot'), _req_int(row['observedAtMs'], 'observedAtMs')
        t, dx, dy = oms // 1000, _req_int(row['decimalsX'], 'decimalsX'), _req_int(row['decimalsY'], 'decimalsY')
        aid, bstep, bd = strict_int(row['activeId'], 'activeId'), _req_int(row['binStep'], 'binStep'), bins_by_slot.get((sl, oms), {})
        ph = ed = None
        if (ab := bd.get(aid)) and ab.price_q64_raw > 0:
            qa = ab.price_q64_raw
            ph = qa / Q64 * 10.0 ** (dx - dy)
            mnum = 10000 - (max(200, min(1000, 8 * bstep)) if bstep > 0 else 200)
            ed = sum(b.amount_y_raw for bid, b in bd.items() if bid <= aid and b.price_q64_raw > 0 and b.price_q64_raw * 10000 >= qa * mnum) / 10.0 ** dy
        else:
            ab_miss += 1
        fs, fbps, psh = json.loads(row['feeStateJson']) if row.get('feeStateJson') else None, None, None
        if fs is not None:
            fs_cnt += 1
            if isinstance(fs, dict):
                try:
                    _, _, _, fbps, psh = fee_rate_from_state(fs, bstep)
                except (LedgerError, KeyError, TypeError, ValueError):
                    pass
        while sw_lo < len(sw_bt) and sw_bt[sw_lo].block_time <= t - flow_window_seconds:
            sw_lo += 1
        win_sw = [sw for sw in sw_bt[sw_lo:bisect_right(sw_ts, t, lo=sw_lo)] if sw.slot <= sl]
        buy_y, sell_y = sum(sw.amount_in_raw for sw in win_sw if sw.direction == 'Y_TO_X'), sum(sw.amount_out_raw for sw in win_sw if sw.direction != 'Y_TO_X')
        gr = buy_y + sell_y
        iv_id = (-1 if dyn else None) if not ivs else (-1 if (ii := bisect_right(iv_st, oms) - 1) < 0 else (int(ivs[ii]['id']) if ivs[ii].get('exit_ms') is None or oms <= int(ivs[ii]['exit_ms']) else -1))
        snaps.append(PoolSnapshot(pool, str(row['day']), sl, oms, t, str(row['mintX']), str(row['mintY']), dx, dy, aid, bstep, ph, ed, fbps, psh,
                                  gr / 10.0 ** dy if gr > 0 else None, flow_window_seconds if gr > 0 else None, (buy_y - sell_y) / gr if gr > 0 else None,
                                  int(row['expectedArrays']), int(row['decodedArrays']), bd, fs, iv_id))
    segs: list[PoolSegment] = []
    cur: list[PoolSnapshot] = []

    def _flush() -> None:
        if not cur:
            return
        s0, hist, w_dt, w_fee = cur[0], deque(), 0, 0.0
        sx, sy = 10.0 ** s0.decimals_x, 10.0 ** s0.decimals_y
        for ps, cs in zip(cur, cur[1:]):
            if (dt_s := cs.t - ps.t) < 0 or cs.slot <= ps.slot or cs.price_human is None or cs.price_human <= 0:
                continue
            pc, lpf = float(cs.price_human), 0.0
            for bid, cb in cs.bins.items():
                if ((pb := ps.bins.get(bid)) is None or pb.liquidity_supply_raw <= 0 or pb.has_active_orders or cb.has_active_orders
                        or pb.array_version != cb.array_version or pb.price_q64_raw != cb.price_q64_raw or pb.price_q64_raw <= 0):
                    continue
                dgx, dgy = cb.fee_x_per_token_raw - pb.fee_x_per_token_raw, cb.fee_y_per_token_raw - pb.fee_y_per_token_raw
                if (dgx or dgy) and 0 <= dgx < (1 << 120) and 0 <= dgy < (1 << 120):
                    ms_hi = ((pb.liquidity_supply_raw + cb.liquidity_supply_raw) >> 1) >> 64
                    lpf += (ms_hi * dgx >> 64) / sx * pc + (ms_hi * dgy >> 64) / sy
            hist.append((cs.t, dt_s, lpf))
            w_dt, w_fee = w_dt + dt_s, w_fee + lpf
            while hist and hist[0][0] <= cs.t - flow_window_seconds:
                _, odt, of = hist.popleft()
                w_dt, w_fee = w_dt - odt, w_fee - of
            er = (cs.fee_bps or 0.0) / 10000.0 * (1.0 - (cs.protocol_share or 0.0))
            if w_dt >= 30 and er > 1e-6 and (af := max(0.0, w_fee) / er * (flow_window_seconds / w_dt)) > 0.0:
                if cs.flow_y is None:
                    cs.flow_y, cs.flow_window_seconds = af, flow_window_seconds
                elif cs.flow_y > 3.0 * af:
                    cs.flow_y = max(2.5 * af, cs.flow_y * 0.45)
        seg = PoolSegment(pool, len(segs), s0.mint_x, s0.mint_y, s0.decimals_x, s0.decimals_y, s0.bin_step, KNOWN_QUOTE_MINTS.get(s0.mint_y, 'QUOTE_Y'),
                          list(cur), swaps[bisect_left(sw_sls, cur[0].slot):bisect_right(sw_sls, cur[-1].slot)], s0.interval_id)
        ensure_segment_c_data(seg)
        segs.append(seg)
        cur.clear()

    for sn in snaps:
        if sn.interval_id == -1:
            _flush()
            continue
        if cur and (any(getattr(sn, a) != getattr(cur[-1], a) for a in ('mint_x', 'mint_y', 'bin_step', 'decimals_x', 'decimals_y', 'interval_id'))
                    or sn.t - cur[-1].t < 0 or sn.t - cur[-1].t > max_gap_seconds or sn.slot <= cur[-1].slot):
            _flush()
        cur.append(sn)
    _flush()
    _require(bool(segs), f'NO_ELIGIBLE_POOL_SEGMENTS:{pool}')
    dts = sorted(b.t - a.t for seg in segs for a, b in zip(seg.snapshots[:-1], seg.snapshots[1:]) if b.t > a.t)
    mdt = dts[len(dts) // 2] if dts else 15
    exp_b = max(1, int(round(sum(max(0, s.end_t - s.start_t) for s in segs) / max(1, mdt)))) + len(segs)
    f0, qsym = snaps[0], KNOWN_QUOTE_MINTS.get(snaps[0].mint_y, 'QUOTE_Y')
    audit = {'study': cat.get('study'), 'pool': pool, 'mintX': f0.mint_x, 'mintY': f0.mint_y, 'decimalsX': f0.decimals_x, 'decimalsY': f0.decimals_y,
             'binStep': f0.bin_step, 'quoteSymbol': qsym, 'snapshotCount': len(snaps), 'segmentCount': len(segs), 'medianSnapshotIntervalSec': mdt,
             'selectedRevisions': [{'pool': x['pool'], 'day': x['day'], 'revision': x['revision'], 'manifestSha256': x.get('manifestSha256')} for x in sel],
             'estimatedCoverageRatio': round(min(1.0, len(snaps) / exp_b), 4), 'firstTimestamp': f0.t, 'lastTimestamp': snaps[-1].t,
             'firstUtc': dt.datetime.fromtimestamp(f0.t, dt.timezone.utc).isoformat(), 'lastUtc': dt.datetime.fromtimestamp(snaps[-1].t, dt.timezone.utc).isoformat(),
             'feeStateCoverageRatio': round(fs_cnt / len(snaps), 4), 'activeBinMissingCount': ab_miss, 'decodedSwapCount': len(swaps),
             'skippedSwapStatusCounts': dict(skip_sw), 'txDecodeCounts': dict(tx_cnt), 'nullBlockTimeTxCount': null_bt, 'manifestQualityTotals': dict(q_tot), 'idlBlob': IDL_BLOB}
    return PoolDataset(str(cat.get('study')), pool, f0.mint_x, f0.mint_y, f0.decimals_x, f0.decimals_y, f0.bin_step, qsym, segs, swaps, sel, audit)

def _slice_segment(seg: PoolSegment, snaps: list[PoolSnapshot], new_id: int) -> PoolSegment:
    lo, hi = snaps[0].slot, snaps[-1].slot
    out = PoolSegment(seg.pool, new_id, seg.mint_x, seg.mint_y, seg.decimals_x, seg.decimals_y, seg.bin_step, seg.quote_symbol, snaps, [sw for sw in seg.swaps if lo <= sw.slot <= hi], seg.interval_id)
    if (cd := getattr(seg, '_c_data', None)) is not None and len(snaps) == len(seg.snapshots):
        out._c_data = cd
    elif cd is not None and cd['T'] >= 2:
        i0, i1 = int(np.searchsorted(cd['snap_slot'], lo, side='left')), int(np.searchsorted(cd['snap_slot'], hi, side='right'))
        if i1 - i0 == sum(1 for s in snaps if s.price_human is not None and s.price_human > 0) and i1 > i0:
            b0, b1 = int(cd['snap_off'][i0]), int(cd['snap_off'][i1])
            s0, s1 = (int(np.searchsorted(cd['sw_slot'], lo, side='left')), int(np.searchsorted(cd['sw_slot'], hi, side='right'))) if cd['n_sw'] else (0, 0)
            n_sw, T = max(0, s1 - s0), i1 - i0
            out._c_data = {'sig': (T, int(cd['snap_slot'][i0]), int(cd['snap_slot'][i1 - 1]), len(out.swaps)), 'T': T, 'n_sw': n_sw,
                           'snap_off': np.ascontiguousarray(cd['snap_off'][i0:i1 + 1] - b0, dtype=np.int32),
                           **{k: cd[k][i0:i1] for k in _SNAP_KEYS}, **{k: cd[k][b0:b1] for k in _BIN_KEYS}, **{k: cd[k][s0:s1] if n_sw else cd[k][:1] for k in _SW_KEYS}}
    return out

def split_chronological(dataset: PoolDataset, train_frac: float = 0.5, val_frac: float = 0.25, purge_seconds: int = 480) -> tuple[list[PoolSegment], list[PoolSegment], list[PoolSegment]]:
    _require((ps := strict_int(purge_seconds, 'purge_seconds')) >= 0, 'INVALID_PURGE_SECONDS')
    segs, all_snaps = dataset.segments, [s for seg in dataset.segments for s in seg.snapshots]
    if (n := len(all_snaps)) < 12:
        return (list(segs), [], [])
    mg = max(1, ps)
    if len(segs) >= 3:
        pref = [0]
        for s in segs:
            pref.append(pref[-1] + len(s.snapshots))
        cands = [(abs(pref[i1] / n - train_frac) + abs((pref[i2] - pref[i1]) / n - val_frac), i1, i2)
                 for i1 in range(1, len(segs) - 1) if segs[i1].start_t - segs[i1 - 1].end_t >= mg and pref[i1] >= 3
                 for i2 in range(i1 + 1, len(segs)) if segs[i2].start_t - segs[i2 - 1].end_t >= mg and pref[i2] - pref[i1] >= 3 and n - pref[i2] >= 3]
        if cands:
            _, i1, i2 = min(cands)
            return ([_slice_segment(s, list(s.snapshots), k) for k, s in enumerate(segs[:i1])],
                    [_slice_segment(s, list(s.snapshots), k) for k, s in enumerate(segs[i1:i2])],
                    [_slice_segment(s, list(s.snapshots), k) for k, s in enumerate(segs[i2:])])
    times = [s.t for s in all_snaps]
    tr_e = max(3, int(n * train_frac))
    va_e = min(n - 3, max(tr_e + 3, int(n * (train_frac + val_frac))))
    tr_c, va_lo = times[tr_e - 1], times[tr_e - 1] + mg
    va_c = max(va_lo, times[min(n - 1, va_e - 1)])
    te_lo = va_c + mg
    if times[-3] - times[2] >= 2 * mg:
        j0, j1 = bisect_left(times, va_lo), bisect_left(times, te_lo)
        if j0 + 2 >= n - 3 or j1 > n - 3 or times[min(n - 1, j0 + 2)] > va_c:
            span = max(0, times[-1] - times[0] - 2 * mg)
            ctr = max(times[2], times[max(2, bisect_right(times, times[0] + int(round(span * train_frac))) - 1)])
            cj0 = bisect_left(times, ctr + mg)
            if cj0 + 2 <= n - 4 and times[cj0 + 2] + mg <= times[-3]:
                tr_c, va_lo, j0 = ctr, ctr + mg, cj0
                va_c = min(times[-3] - mg, max(times[j0 + 2], times[max(j0 + 2, bisect_right(times, va_lo + int(round(span * val_frac))) - 1)]))
                te_lo = va_c + mg
    tr_s, va_s, te_s = [], [], []
    for seg in segs:
        if len(tr := [s for s in seg.snapshots if s.t <= tr_c]) >= 3:
            tr_s.append(_slice_segment(seg, tr, len(tr_s)))
        if len(va := [s for s in seg.snapshots if va_lo <= s.t <= va_c]) >= 3:
            va_s.append(_slice_segment(seg, va, len(va_s)))
        if len(te := [s for s in seg.snapshots if s.t >= te_lo]) >= 3:
            te_s.append(_slice_segment(seg, te, len(te_s)))
    return (tr_s, va_s, te_s)
