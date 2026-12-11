"""Warehouse discovery, strict Parquet verification, causal flow loading, and CSR packing."""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections import Counter, deque
from dataclasses import dataclass, field
import datetime as dt
import hashlib
import json
import math
from pathlib import Path
import shutil
from typing import Any
import numpy as np
import pyarrow.parquet as pq

from .ledger import Q64, U64_MAX, U128_MAX, LedgerError, fee_rate_from_state
from .schemas import DAY_RE, HEX64_RE, IDL_BLOB, KNOWN_QUOTE_MINTS, POOL_RE, SCHEMAS, is_strict_int, strict_int


def _require(ok: bool, reason: str) -> None:
    if not ok:
        raise ValueError(reason)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1048576), b''):
            h.update(chunk)
    return h.hexdigest()


def _req_int(v: Any, name: str) -> int:
    _require(v is not None and not isinstance(v, (bool, float)), f'INVALID_RAW_INT:{name}')
    if isinstance(v, int):
        _require(v >= 0, f'INVALID_RAW_INT:{name}')
        return v
    s = str(v).strip()
    _require(s != '' and s.isascii() and s.isdigit(), f'INVALID_RAW_INT:{name}')
    return int(s)


def _opt_int(v: Any, name: str = 'opt') -> int | None:
    if v is None or v == '':
        return None
    _require(not isinstance(v, (bool, float)), f'INVALID_RAW_INT:{name}')
    if isinstance(v, int):
        return v
    s = str(v).strip()
    mag = s[1:] if s.startswith('-') else s
    _require(mag != '' and mag.isascii() and mag.isdigit(), f'INVALID_RAW_INT:{name}')
    return int(s)


@dataclass(frozen=True)
class BinState:
    bin_id: int
    amount_x_raw: int
    amount_y_raw: int
    price_q64_raw: int
    liquidity_supply_raw: int
    fee_x_per_token_raw: int
    fee_y_per_token_raw: int
    array_version: int
    open_order_amount_raw: int | None = None
    total_processing_order_amount_raw: int | None = None
    processed_order_remaining_amount_raw: int | None = None
    has_active_orders: bool = field(init=False, repr=False, compare=False)

    def __post_init__(self) -> None:
        orders = (self.open_order_amount_raw, self.total_processing_order_amount_raw,
                  self.processed_order_remaining_amount_raw)
        val = any(x is not None for x in orders) if self.array_version == 2 else any(bool(x) for x in orders)
        object.__setattr__(self, 'has_active_orders', val)


@dataclass(frozen=True)
class SwapObs:
    slot: int
    block_time: int
    tx_index: int
    event_index: int
    direction: str
    start_bin_id: int
    end_bin_id: int
    amount_in_raw: int
    amount_out_raw: int
    mm_fee_raw: int | None
    fee_token: str | None
    decode_status: str


@dataclass
class PoolSnapshot:
    pool: str
    day: str
    slot: int
    observed_ms: int
    t: int
    mint_x: str
    mint_y: str
    decimals_x: int
    decimals_y: int
    active_id: int
    bin_step: int
    price_human: float | None
    exit_depth_y: float | None
    fee_bps: float | None
    protocol_share: float | None
    flow_y: float | None
    flow_window_seconds: int | None
    buy_imbalance: float | None
    expected_arrays: int
    decoded_arrays: int
    bins: dict[int, BinState]
    fee_state: dict[str, Any] | None = None
    interval_id: int | None = None


@dataclass
class PoolSegment:
    pool: str
    segment_id: int
    mint_x: str
    mint_y: str
    decimals_x: int
    decimals_y: int
    bin_step: int
    quote_symbol: str
    snapshots: list[PoolSnapshot]
    swaps: list[SwapObs]
    interval_id: int | None = None
    _c_data: dict[str, Any] | None = field(default=None, init=False, repr=False, compare=False)

    @property
    def start_t(self) -> int:
        return self.snapshots[0].t

    @property
    def end_t(self) -> int:
        return self.snapshots[-1].t

    @property
    def anchor_price(self) -> float:
        return float(10 ** (self.decimals_x - self.decimals_y))


@dataclass
class PoolDataset:
    study: str
    pool: str
    mint_x: str
    mint_y: str
    decimals_x: int
    decimals_y: int
    bin_step: int
    quote_symbol: str
    segments: list[PoolSegment]
    swaps: list[SwapObs]
    selection: list[dict[str, Any]]
    audit: dict[str, Any]


_SNAP_FLT_ATTRS = (
    ('snap_ed', 'exit_depth_y'), ('snap_fbps', 'fee_bps'), ('snap_pshare', 'protocol_share'),
    ('snap_flow', 'flow_y'), ('snap_fwin', 'flow_window_seconds'), ('snap_bimb', 'buy_imbalance'),
)
_SNAP_KEYS = ('snap_t', 'snap_slot', 'snap_aid', 'snap_px', *(k for k, _ in _SNAP_FLT_ATTRS))
_BIN_U64_KEYS = ('bin_ax', 'bin_ay', 'bin_pq_lo', 'bin_pq_hi', 'bin_sup_lo', 'bin_sup_hi',
                 'bin_fgx_lo', 'bin_fgx_hi', 'bin_fgy_lo', 'bin_fgy_hi')
_BIN_KEYS = ('bin_id', *_BIN_U64_KEYS, 'bin_ver', 'bin_flags')
_SW_KEYS = ('sw_slot', 'sw_bt', 'sw_dir', 'sw_in', 'sw_out')


def ensure_segment_c_data(seg: PoolSegment) -> dict[str, Any]:
    snaps = [s for s in seg.snapshots if s.price_human is not None and s.price_human > 0]
    sig = (len(snaps), snaps[0].slot if snaps else -1, snaps[-1].slot if snaps else -1, len(seg.swaps))
    if (cd := getattr(seg, '_c_data', None)) is not None and cd.get('sig') == sig:
        return cd
    T, n_alloc = len(snaps), max(1, sum(len(s.bins) for s in snaps))
    snap_off = np.empty(T + 1, dtype=np.int32)
    bin_id = np.empty(n_alloc, dtype=np.int32)
    u64 = {k: np.empty(n_alloc, dtype=np.uint64) for k in _BIN_U64_KEYS}
    bin_ver, bin_flags = np.empty(n_alloc, dtype=np.uint8), np.empty(n_alloc, dtype=np.uint8)
    cur = 0
    for i, snap in enumerate(snaps):
        snap_off[i] = cur
        for bid in sorted(snap.bins):
            b = snap.bins[bid]
            ax, ay, pq64, sup = b.amount_x_raw, b.amount_y_raw, b.price_q64_raw, b.liquidity_supply_raw
            fgx, fgy = b.fee_x_per_token_raw, b.fee_y_per_token_raw
            bin_id[cur] = bid
            u64['bin_ax'][cur], u64['bin_ay'][cur] = (ax if 0 <= ax <= U64_MAX else 0), (ay if 0 <= ay <= U64_MAX else 0)
            for kl, kh, v128 in (('bin_pq_lo', 'bin_pq_hi', pq64), ('bin_sup_lo', 'bin_sup_hi', sup),
                                 ('bin_fgx_lo', 'bin_fgx_hi', fgx), ('bin_fgy_lo', 'bin_fgy_hi', fgy)):
                u64[kl][cur], u64[kh][cur] = v128 & U64_MAX, (v128 >> 64) & U64_MAX
            bin_ver[cur] = b.array_version & 0xFF
            ok4 = 0 <= ax <= U64_MAX and 0 <= ay <= U64_MAX and 0 < sup <= U128_MAX and pq64 > 0
            bin_flags[cur] = (int(b.array_version in (2, 3)) | (int(not b.has_active_orders) << 1) | (int(ok4) << 2))
            cur += 1
    snap_off[T] = cur
    swaps, n_sw = seg.swaps, len(seg.swaps)
    cd = {
        'sig': sig, 'T': T, 'n_sw': n_sw, 'snap_off': snap_off, 'bin_id': bin_id, **u64,
        'bin_ver': bin_ver, 'bin_flags': bin_flags,
        'snap_t': np.array([s.t for s in snaps], dtype=np.int64),
        'snap_slot': np.array([s.slot for s in snaps], dtype=np.int64),
        'snap_aid': np.array([s.active_id for s in snaps], dtype=np.int32),
        'snap_px': np.array([float(s.price_human) for s in snaps], dtype=np.float64),
        **{k: np.array([math.nan if (v := getattr(s, a)) is None else float(v) for s in snaps], dtype=np.float64)
           for k, a in _SNAP_FLT_ATTRS},
        'sw_slot': np.array([sw.slot for sw in swaps], dtype=np.int64) if n_sw else np.empty(1, dtype=np.int64),
        'sw_bt': np.array([sw.block_time for sw in swaps], dtype=np.int64) if n_sw else np.empty(1, dtype=np.int64),
        'sw_dir': np.array([0 if sw.direction == 'X_TO_Y' else 1 if sw.direction == 'Y_TO_X' else 2 for sw in swaps],
                           dtype=np.uint8) if n_sw else np.empty(1, dtype=np.uint8),
        'sw_in': np.array([sw.amount_in_raw if 0 <= sw.amount_in_raw <= U64_MAX else 0 for sw in swaps],
                          dtype=np.uint64) if n_sw else np.empty(1, dtype=np.uint64),
        'sw_out': np.array([sw.amount_out_raw if 0 <= sw.amount_out_raw <= U64_MAX else 0 for sw in swaps],
                           dtype=np.uint64) if n_sw else np.empty(1, dtype=np.uint64),
    }
    seg._c_data = cd
    return cd


def resolve_study_root(study_root: Path) -> Path:
    sr = Path(study_root).expanduser()
    if (sr / 'catalog.json').is_file():
        return sr
    if sr.parent.name.startswith('datasets') and sr.parent.parent.is_dir():
        matches = sorted((d / sr.name for d in sr.parent.parent.glob('datasets*')
                          if d.is_dir() and (d / sr.name / 'catalog.json').is_file()),
                         key=lambda p: p.stat().st_mtime, reverse=True)
        if matches:
            return matches[0]
    return sr


def load_catalog(study_root: Path) -> dict[str, Any]:
    path = resolve_study_root(study_root) / 'catalog.json'
    _require(path.is_file(), f'CATALOG_NOT_FOUND:{path}')
    cat = json.loads(path.read_text(encoding='utf-8'))
    _require(cat.get('schemaVersion') == 1, 'CATALOG_SCHEMA_VERSION')
    _require(cat.get('kind') == 'FORWARD_DATASET_CATALOG', 'CATALOG_KIND')
    _require(isinstance(cat.get('revisions'), list), 'CATALOG_REVISIONS_MISSING')
    return cat


def discover_studies(drive_root: Path) -> list[dict[str, Any]]:
    root = Path(drive_root).expanduser()
    _require(root.is_dir(), f'DRIVE_ROOT_NOT_FOUND:{root}')
    candidates, seen = [], set()
    if (root / 'catalog.json').is_file():
        candidates.append(root)
    else:
        ds_dirs = sorted((d for d in root.glob('datasets*') if d.is_dir()),
                         key=lambda d: (0 if d.name == 'datasets' else 1, -d.stat().st_mtime))
        for ds in ds_dirs or [root]:
            for child in sorted(ds.iterdir()):
                if child.is_dir() and child.name not in seen and (child / 'catalog.json').is_file():
                    seen.add(child.name)
                    candidates.append(child)
    out = []
    for sdir in candidates:
        cat = load_catalog(sdir)
        revs = cat.get('revisions', [])
        out.append({'study': cat.get('study', sdir.name), 'path': str(sdir), 'startedMs': cat.get('startedMs'),
                    'dynamicPools': bool(cat.get('dynamicPools', False)),
                    'pools': sorted({p['pool'] for p in cat.get('pools', [])} | {r['pool'] for r in revs}),
                    'days': sorted({r['day'] for r in revs}), 'revisionCount': len(revs)})
    return out


def verify_revision(study_root: Path, pool: str, day: str, revision: str, verify_hashes: bool = True) -> dict[str, Any]:
    _require(POOL_RE.fullmatch(pool) is not None, f'INVALID_POOL:{pool}')
    _require(DAY_RE.fullmatch(day) is not None, f'INVALID_DAY:{day}')
    _require(revision.startswith('revision-') and HEX64_RE.fullmatch(revision[9:]) is not None,
             f'INVALID_REVISION:{revision}')
    rev_dir = study_root / pool / day / revision
    _require(rev_dir.is_dir(), f'REVISION_DIR_MISSING:{rev_dir}')
    mp = rev_dir / 'manifest.json'
    _require(mp.is_file(), f'MANIFEST_MISSING:{mp}')
    m = json.loads(mp.read_text(encoding='utf-8'))
    _require(m.get('schemaVersion') == 1 and m.get('kind') == 'FORWARD_DAILY_OBSERVATIONS', 'MANIFEST_HEADER')
    _require(m.get('pool') == pool and m.get('day') == day, 'MANIFEST_SCOPE')
    fp = m.get('fingerprint', '')
    _require(HEX64_RE.fullmatch(fp) is not None and revision == f'revision-{fp}', 'MANIFEST_FINGERPRINT')
    _require(m.get('historyComplete') is False and m.get('exactReplayReady') is False, 'MANIFEST_COMPLETENESS_FLAG')
    files = m.get('files', [])
    _require(len(files) == len(SCHEMAS) and {x['kind'] for x in files} == set(SCHEMAS), 'MANIFEST_TABLE_SET')
    for item in files:
        kind, rel = item['kind'], item['path']
        _require(rel == f'{kind}.parquet' and HEX64_RE.fullmatch(item['sha256']) is not None,
                 f'MANIFEST_FILE_SPEC:{kind}')
        pq_path = rev_dir / rel
        _require(pq_path.is_file(), f'PARQUET_MISSING:{pq_path}')
        _require(pq_path.stat().st_size == item['bytes'], f'PARQUET_SIZE_MISMATCH:{pq_path}')
        if verify_hashes:
            _require(sha256_file(pq_path) == item['sha256'], f'PARQUET_SHA256_MISMATCH:{pq_path}')
        pf = pq.ParquetFile(pq_path)
        _require(pf.metadata.num_rows == item['rows'], f'PARQUET_ROW_COUNT_MISMATCH:{pq_path}')
        _require(pf.schema_arrow.equals(SCHEMAS[kind]), f'PARQUET_SCHEMA_MISMATCH:{pq_path}')
    return m


def _revision_rank(study_root: Path, entry: dict[str, Any]) -> tuple[int, int, str]:
    rows, created = entry.get('rowsByTable', {}), ''
    m_path = study_root / entry['pool'] / entry['day'] / entry['revision'] / 'manifest.json'
    if m_path.is_file():
        try:
            created = str(json.loads(m_path.read_text(encoding='utf-8')).get('createdAt', ''))
        except Exception:
            pass
    return (int(rows.get('pool_snapshots', 0)) + int(rows.get('transactions', 0)), int(bool(created)), created)


def resolve_selection(
    study_root: Path, catalog: dict[str, Any], selection_path: Path | None = None, pool_filter: str | None = None,
) -> list[dict[str, Any]]:
    cat_index = {(r['pool'], r['day'], r['revision']): r for r in catalog.get('revisions', [])}
    if selection_path is not None:
        raw_spec = json.loads(Path(selection_path).read_text(encoding='utf-8'))
        _require(isinstance(raw_spec, list) and len(raw_spec) > 0, 'SELECTION_EMPTY')
        seen, out = set(), []
        for item in raw_spec:
            pool, day, rev = item['pool'], item['day'], item['revision']
            if pool_filter and pool != pool_filter:
                continue
            _require((pool, day) not in seen, f'DUPLICATE_POOL_DAY:{pool}/{day}')
            seen.add((pool, day))
            out.append(cat_index.get((pool, day, rev), {'pool': pool, 'day': day, 'revision': rev}))
        _require(len(out) > 0, 'SELECTION_MATCHED_NO_ROWS')
        return sorted(out, key=lambda x: (x['pool'], x['day']))
    by_pd: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for e in catalog.get('revisions', []):
        if not pool_filter or e['pool'] == pool_filter:
            by_pd.setdefault((e['pool'], e['day']), []).append(e)
    _require(len(by_pd) > 0, 'NO_MATCHING_POOL_REVISIONS')
    return [max(cands, key=lambda e: _revision_rank(study_root, e)) for _, cands in sorted(by_pd.items())]


def stage_to_cache(
    study_root: Path, selection: list[dict[str, Any]], cache_dir: Path | None,
    verify_hashes: bool = True, already_verified: bool = False,
) -> Path:
    if cache_dir is None:
        return study_root
    target = Path(cache_dir) / study_root.name
    target.mkdir(parents=True, exist_ok=True)
    cat_src, cat_dst = study_root / 'catalog.json', target / 'catalog.json'
    if not cat_dst.exists() or sha256_file(cat_src) != sha256_file(cat_dst):
        shutil.copy2(cat_src, cat_dst)
    for item in selection:
        pool, day, rev = item['pool'], item['day'], item['revision']
        src_rev, dst_rev = study_root / pool / day / rev, target / pool / day / rev
        dst_rev.mkdir(parents=True, exist_ok=True)
        m = (json.loads((src_rev / 'manifest.json').read_text(encoding='utf-8'))
             if already_verified else verify_revision(study_root, pool, day, rev, verify_hashes=verify_hashes))
        m_src, m_dst = src_rev / 'manifest.json', dst_rev / 'manifest.json'
        if not m_dst.exists() or sha256_file(m_src) != sha256_file(m_dst):
            shutil.copy2(m_src, m_dst)
        for fm in m['files']:
            fsrc, fdst = src_rev / fm['path'], dst_rev / fm['path']
            if not (fdst.exists() and fdst.stat().st_size == fm['bytes']
                    and (not verify_hashes or sha256_file(fdst) == fm['sha256'])):
                shutil.copy2(fsrc, fdst)
    return target


def _coalesce_intervals(intervals: list[dict[str, Any]], merge_gap_ms: int = 300000) -> list[dict[str, Any]]:
    if not intervals:
        return []
    ordered = sorted(intervals, key=lambda x: int(x['entered_ms']))
    merged = [dict(ordered[0])]
    for iv in ordered[1:]:
        prev, cur_lo = merged[-1], int(iv['entered_ms'])
        prev_hi, cur_hi = prev.get('exit_ms'), iv.get('exit_ms')
        if prev_hi is None or cur_lo - int(prev_hi) <= merge_gap_ms:
            prev['exit_ms'] = None if prev_hi is None or cur_hi is None else max(int(prev_hi), int(cur_hi))
        else:
            merged.append(dict(iv))
    return merged


def _interval_for_ms(
    intervals: list[dict[str, Any]], observed_ms: int,
    dynamic_pools: bool = False, _starts: list[int] | None = None,
) -> int | None:
    if not intervals:
        return -1 if dynamic_pools else None
    starts = _starts if _starts is not None else [int(iv['entered_ms']) for iv in intervals]
    if (idx := bisect_right(starts, observed_ms) - 1) < 0:
        return -1
    iv = intervals[idx]
    return int(iv['id']) if (hi := iv.get('exit_ms')) is None or observed_ms <= int(hi) else -1


def load_pool_dataset(
    study_root: Path, pool: str, selection_path: Path | None = None, max_gap_seconds: int = 300,
    flow_window_seconds: int = 240, verify_hashes: bool = True, cache_dir: Path | None = None,
) -> PoolDataset:
    study_root = resolve_study_root(study_root)
    catalog = load_catalog(study_root)
    pool_sel = [s for s in resolve_selection(study_root, catalog, selection_path=selection_path, pool_filter=pool)
                if s['pool'] == pool]
    _require(len(pool_sel) > 0, f'POOL_NOT_IN_SELECTION:{pool}')
    for s in pool_sel:
        verify_revision(study_root, s['pool'], s['day'], s['revision'], verify_hashes=verify_hashes)
    read_root = stage_to_cache(study_root, pool_sel, cache_dir, verify_hashes=verify_hashes, already_verified=True)
    pool_rows, bins_by_slot, swaps = [], {}, []
    skipped_swaps, tx_status_counts, quality_totals, null_bt = Counter(), Counter(), Counter(), 0
    for item in pool_sel:
        rev_dir = read_root / item['pool'] / item['day'] / item['revision']
        m = json.loads((rev_dir / 'manifest.json').read_text(encoding='utf-8'))
        for qk, qv in (m.get('quality') or {}).items():
            quality_totals[qk] += int(qv)
        null_bt += int((m.get('sourceState') or {}).get('nullBlockTime', 0))
        pool_rows.extend(pq.read_table(rev_dir / 'pool_snapshots.parquet').to_pylist())
        bc = pq.read_table(rev_dir / 'bin_snapshots.parquet').to_pydict()
        for sl, oms, bid, ax, ay, pq64, lsup, fgx, fgy, ver, o1, o2, o3 in zip(
            bc['slot'], bc['observedAtMs'], bc['binId'], bc['amountXRaw'], bc['amountYRaw'], bc['priceQ64Raw'],
            bc['liquiditySupplyRaw'], bc['feeXPerTokenRaw'], bc['feeYPerTokenRaw'], bc['arrayVersion'],
            bc['openOrderAmountRaw'], bc['totalProcessingOrderAmountRaw'], bc['processedOrderRemainingAmountRaw'],
        ):
            bins_by_slot.setdefault((_req_int(sl, 'slot'), _req_int(oms, 'observedAtMs')), {})[
                strict_int(bid, 'binId')
            ] = BinState(
                bid, _req_int(ax, 'amountXRaw'), _req_int(ay, 'amountYRaw'), _req_int(pq64, 'priceQ64Raw'),
                _req_int(lsup, 'liquiditySupplyRaw'), _req_int(fgx, 'feeXPerTokenRaw'),
                _req_int(fgy, 'feeYPerTokenRaw'), _req_int(ver, 'arrayVersion'),
                _opt_int(o1, 'openOrderAmountRaw'), _opt_int(o2, 'totalProcessingOrderAmountRaw'),
                _opt_int(o3, 'processedOrderRemainingAmountRaw'))
        sc = pq.read_table(rev_dir / 'swaps.parquet').to_pydict()
        for sl, bt, txi, evi, dirc, sbid, ebid, ain, aout, mmf, ftok, dst in zip(
            sc['slot'], sc['blockTime'], sc['txIndex'], sc['eventIndex'], sc['direction'], sc['startBinId'],
            sc['endBinId'], sc['amountInRaw'], sc['amountOutRaw'], sc['mmFeeRaw'], sc['feeToken'], sc['decodeStatus'],
        ):
            st = str(dst)
            if st != 'DECODED_UNVERIFIED':
                skipped_swaps[st] += 1
            elif bt is None:
                skipped_swaps['NULL_BLOCK_TIME'] += 1
            elif dirc not in ('X_TO_Y', 'Y_TO_X'):
                skipped_swaps['UNKNOWN_DIRECTION'] += 1
            else:
                swaps.append(SwapObs(
                    _req_int(sl, 'slot'), strict_int(bt, 'blockTime'), _req_int(txi, 'txIndex'),
                    _req_int(evi, 'eventIndex'), str(dirc), strict_int(sbid, 'startBinId'),
                    strict_int(ebid, 'endBinId'), _req_int(ain, 'amountInRaw'),
                    _req_int(aout, 'amountOutRaw'), _opt_int(mmf, 'mmFeeRaw'), ftok, st))
        tx_col = pq.read_table(rev_dir / 'transactions.parquet', columns=['decodeStatus']).to_pydict()['decodeStatus']
        for st_v in tx_col:
            tx_status_counts[str(st_v)] += 1
    _require(len(pool_rows) > 0, f'NO_POOL_SNAPSHOTS:{pool}')
    by_slot: dict[int, dict[str, Any]] = {}
    for r in pool_rows:
        sl = _req_int(r['slot'], 'slot')
        if sl not in by_slot or _req_int(r['observedAtMs'], 'observedAtMs') >= _req_int(
                by_slot[sl]['observedAtMs'], 'observedAtMs'):
            by_slot[sl] = r
    ordered_rows = [by_slot[k] for k in sorted(by_slot)]
    swaps_by_time = sorted(swaps, key=lambda s: (s.block_time, s.slot, s.tx_index, s.event_index))
    swap_times = [s.block_time for s in swaps_by_time]
    swaps.sort(key=lambda s: (s.slot, s.block_time, s.tx_index, s.event_index))
    swap_slots = [s.slot for s in swaps]
    dyn_pools = bool(catalog.get('dynamicPools'))
    raw_ivs = [iv for iv in catalog.get('poolIntervals') or [] if iv.get('pool') == pool] if dyn_pools else []
    intervals = _coalesce_intervals(raw_ivs, merge_gap_ms=max_gap_seconds * 1000)
    iv_starts = [int(iv['entered_ms']) for iv in intervals]
    snapshots: list[PoolSnapshot] = []
    fee_state_present = active_bin_missing = swap_lo = 0
    for row in ordered_rows:
        sl, oms = _req_int(row['slot'], 'slot'), _req_int(row['observedAtMs'], 'observedAtMs')
        t, dx, dy = oms // 1000, _req_int(row['decimalsX'], 'decimalsX'), _req_int(row['decimalsY'], 'decimalsY')
        aid, bstep = strict_int(row['activeId'], 'activeId'), _req_int(row['binStep'], 'binStep')
        bdict = bins_by_slot.get((sl, oms), {})
        act_bin = bdict.get(aid)
        price_human = exit_depth_y = None
        if act_bin and act_bin.price_q64_raw > 0:
            qa = act_bin.price_q64_raw
            price_human = qa / Q64 * 10.0 ** (dx - dy)
            min_num = 10000 - (max(200, min(1000, 8 * bstep)) if bstep > 0 else 200)
            exit_depth_y = sum(
                b.amount_y_raw for bid, b in bdict.items()
                if bid <= aid and b.price_q64_raw > 0 and b.price_q64_raw * 10000 >= qa * min_num
            ) / 10.0 ** dy
        else:
            active_bin_missing += 1
        fstate = json.loads(row['feeStateJson']) if row.get('feeStateJson') else None
        fee_bps = proto_share = None
        if fstate is not None:
            fee_state_present += 1
            if isinstance(fstate, dict):
                try:
                    _, _, _, fee_bps, proto_share = fee_rate_from_state(fstate, bstep)
                except (LedgerError, KeyError, TypeError, ValueError):
                    pass
        win_lo = t - flow_window_seconds
        while swap_lo < len(swaps_by_time) and swaps_by_time[swap_lo].block_time <= win_lo:
            swap_lo += 1
        buy_y = sell_y = 0
        for sw in swaps_by_time[swap_lo:bisect_right(swap_times, t, lo=swap_lo)]:
            if sw.slot <= sl:
                if sw.direction == 'Y_TO_X':
                    buy_y += sw.amount_in_raw
                else:
                    sell_y += sw.amount_out_raw
        gross = buy_y + sell_y
        snapshots.append(PoolSnapshot(
            pool, str(row['day']), sl, oms, t, str(row['mintX']), str(row['mintY']), dx, dy, aid, bstep,
            price_human, exit_depth_y, fee_bps, proto_share, gross / 10.0 ** dy if gross > 0 else None,
            flow_window_seconds if gross > 0 else None, (buy_y - sell_y) / gross if gross > 0 else None,
            int(row['expectedArrays']), int(row['decodedArrays']), bdict, fstate,
            _interval_for_ms(intervals, oms, dynamic_pools=dyn_pools, _starts=iv_starts)))
    segments: list[PoolSegment] = []
    cur: list[PoolSnapshot] = []

    def _flush() -> None:
        if not cur:
            return
        s0 = cur[0]
        sx, sy = 10.0 ** s0.decimals_x, 10.0 ** s0.decimals_y
        hist: deque[tuple[int, int, float]] = deque()
        win_dt, win_fee = 0, 0.0
        for ps, cs in zip(cur, cur[1:]):
            dt_s = cs.t - ps.t
            if dt_s < 0 or cs.slot <= ps.slot or cs.price_human is None or cs.price_human <= 0:
                continue
            pc, lp_fee, pbins = float(cs.price_human), 0.0, ps.bins
            for bid, cb in cs.bins.items():
                pb = pbins.get(bid)
                if (pb is None or pb.liquidity_supply_raw <= 0 or pb.has_active_orders or cb.has_active_orders
                        or pb.array_version != cb.array_version or pb.price_q64_raw != cb.price_q64_raw
                        or pb.price_q64_raw <= 0):
                    continue
                dgx = cb.fee_x_per_token_raw - pb.fee_x_per_token_raw
                dgy = cb.fee_y_per_token_raw - pb.fee_y_per_token_raw
                if (dgx == 0 and dgy == 0) or dgx < 0 or dgy < 0 or dgx >= (1 << 120) or dgy >= (1 << 120):
                    continue
                ms_hi = ((pb.liquidity_supply_raw + cb.liquidity_supply_raw) >> 1) >> 64
                lp_fee += (ms_hi * dgx >> 64) / sx * pc + (ms_hi * dgy >> 64) / sy
            hist.append((cs.t, dt_s, lp_fee))
            win_dt, win_fee = win_dt + dt_s, win_fee + lp_fee
            while hist and hist[0][0] <= cs.t - flow_window_seconds:
                _, old_dt, old_f = hist.popleft()
                win_dt, win_fee = win_dt - old_dt, win_fee - old_f
            eff_rate = (cs.fee_bps or 0.0) / 10000.0 * (1.0 - (cs.protocol_share or 0.0))
            if win_dt >= 30 and eff_rate > 1e-06:
                acc_flow = max(0.0, win_fee) / eff_rate * (flow_window_seconds / win_dt)
                if cs.flow_y is None and acc_flow > 0.0:
                    cs.flow_y, cs.flow_window_seconds = acc_flow, flow_window_seconds
                elif cs.flow_y is not None and acc_flow > 0.0 and cs.flow_y > 3.0 * acc_flow:
                    cs.flow_y = max(2.5 * acc_flow, cs.flow_y * 0.45)
        seg_sw = swaps[bisect_left(swap_slots, cur[0].slot):bisect_right(swap_slots, cur[-1].slot)]
        seg = PoolSegment(pool, len(segments), s0.mint_x, s0.mint_y, s0.decimals_x, s0.decimals_y, s0.bin_step,
                          KNOWN_QUOTE_MINTS.get(s0.mint_y, 'QUOTE_Y'), list(cur), seg_sw, s0.interval_id)
        ensure_segment_c_data(seg)
        segments.append(seg)
        cur.clear()

    for snap in snapshots:
        if snap.interval_id == -1:
            _flush()
            continue
        if cur:
            p = cur[-1]
            dt_sec = snap.t - p.t
            same = (snap.mint_x == p.mint_x and snap.mint_y == p.mint_y and snap.bin_step == p.bin_step
                    and snap.decimals_x == p.decimals_x and snap.decimals_y == p.decimals_y
                    and snap.interval_id == p.interval_id)
            if not same or dt_sec < 0 or dt_sec > max_gap_seconds or snap.slot <= p.slot:
                _flush()
        cur.append(snap)
    _flush()
    _require(len(segments) > 0, f'NO_ELIGIBLE_POOL_SEGMENTS:{pool}')
    dts = sorted(b.t - a.t for seg in segments for a, b in zip(seg.snapshots[:-1], seg.snapshots[1:]) if b.t > a.t)
    median_dt = dts[len(dts) // 2] if dts else 15
    exp_b = max(1, int(round(sum(max(0, s.end_t - s.start_t) for s in segments) / max(1, median_dt)))) + len(segments)
    first = snapshots[0]
    qsym = KNOWN_QUOTE_MINTS.get(first.mint_y, 'QUOTE_Y')
    audit = {
        'study': catalog.get('study'), 'pool': pool, 'mintX': first.mint_x, 'mintY': first.mint_y,
        'decimalsX': first.decimals_x, 'decimalsY': first.decimals_y, 'binStep': first.bin_step, 'quoteSymbol': qsym,
        'selectedRevisions': [{'pool': x['pool'], 'day': x['day'], 'revision': x['revision'],
                               'manifestSha256': x.get('manifestSha256')} for x in pool_sel],
        'snapshotCount': len(snapshots), 'segmentCount': len(segments), 'medianSnapshotIntervalSec': median_dt,
        'estimatedCoverageRatio': round(min(1.0, len(snapshots) / exp_b), 4),
        'firstTimestamp': first.t, 'lastTimestamp': snapshots[-1].t,
        'firstUtc': dt.datetime.fromtimestamp(first.t, dt.timezone.utc).isoformat(),
        'lastUtc': dt.datetime.fromtimestamp(snapshots[-1].t, dt.timezone.utc).isoformat(),
        'feeStateCoverageRatio': round(fee_state_present / len(snapshots), 4),
        'activeBinMissingCount': active_bin_missing, 'decodedSwapCount': len(swaps),
        'skippedSwapStatusCounts': dict(skipped_swaps), 'txDecodeCounts': dict(tx_status_counts),
        'nullBlockTimeTxCount': null_bt, 'manifestQualityTotals': dict(quality_totals), 'idlBlob': IDL_BLOB,
    }
    return PoolDataset(str(catalog.get('study')), pool, first.mint_x, first.mint_y, first.decimals_x,
                       first.decimals_y, first.bin_step, qsym, segments, swaps, pool_sel, audit)


def _slice_segment(seg: PoolSegment, snaps: list[PoolSnapshot], new_id: int) -> PoolSegment:
    lo, hi = snaps[0].slot, snaps[-1].slot
    out = PoolSegment(seg.pool, new_id, seg.mint_x, seg.mint_y, seg.decimals_x, seg.decimals_y, seg.bin_step,
                      seg.quote_symbol, snaps, [sw for sw in seg.swaps if lo <= sw.slot <= hi], seg.interval_id)
    if (cd := getattr(seg, '_c_data', None)) is not None and len(snaps) == len(seg.snapshots):
        out._c_data = cd
    elif cd is not None and cd['T'] >= 2:
        i0 = int(np.searchsorted(cd['snap_slot'], lo, side='left'))
        i1 = int(np.searchsorted(cd['snap_slot'], hi, side='right'))
        if i1 - i0 == sum(1 for s in snaps if s.price_human is not None and s.price_human > 0) and i1 > i0:
            b0, b1 = int(cd['snap_off'][i0]), int(cd['snap_off'][i1])
            s0 = int(np.searchsorted(cd['sw_slot'], lo, side='left')) if cd['n_sw'] else 0
            s1 = int(np.searchsorted(cd['sw_slot'], hi, side='right')) if cd['n_sw'] else 0
            n_sw, T = max(0, s1 - s0), i1 - i0
            out._c_data = {
                'sig': (T, int(cd['snap_slot'][i0]), int(cd['snap_slot'][i1 - 1]), len(out.swaps)),
                'T': T, 'n_sw': n_sw,
                'snap_off': np.ascontiguousarray(cd['snap_off'][i0:i1 + 1] - b0, dtype=np.int32),
                **{k: cd[k][i0:i1] for k in _SNAP_KEYS}, **{k: cd[k][b0:b1] for k in _BIN_KEYS},
                **{k: cd[k][s0:s1] if n_sw else cd[k][:1] for k in _SW_KEYS},
            }
    return out


def split_chronological(
    dataset: PoolDataset, train_frac: float = 0.5, val_frac: float = 0.25, purge_seconds: int = 480,
) -> tuple[list[PoolSegment], list[PoolSegment], list[PoolSegment]]:
    ps = strict_int(purge_seconds, 'purge_seconds')
    _require(ps >= 0, 'INVALID_PURGE_SECONDS')
    segs = dataset.segments
    all_snaps = [s for seg in segs for s in seg.snapshots]
    if (n := len(all_snaps)) < 12:
        return (list(segs), [], [])
    min_gap = max(1, ps)
    if len(segs) >= 3:
        pref = [0]
        for s in segs:
            pref.append(pref[-1] + len(s.snapshots))
        best: tuple[float, int, int] | None = None
        for i1 in range(1, len(segs) - 1):
            if segs[i1].start_t - segs[i1 - 1].end_t < min_gap:
                continue
            for i2 in range(i1 + 1, len(segs)):
                if (segs[i2].start_t - segs[i2 - 1].end_t >= min_gap and pref[i1] >= 3
                        and pref[i2] - pref[i1] >= 3 and n - pref[i2] >= 3):
                    cost = abs(pref[i1] / n - train_frac) + abs((pref[i2] - pref[i1]) / n - val_frac)
                    if best is None or cost < best[0]:
                        best = (cost, i1, i2)
        if best is not None:
            _, i1, i2 = best
            return ([_slice_segment(s, list(s.snapshots), k) for k, s in enumerate(segs[:i1])],
                    [_slice_segment(s, list(s.snapshots), k) for k, s in enumerate(segs[i1:i2])],
                    [_slice_segment(s, list(s.snapshots), k) for k, s in enumerate(segs[i2:])])
    times = [s.t for s in all_snaps]
    tr_end = max(3, int(n * train_frac))
    va_end = min(n - 3, max(tr_end + 3, int(n * (train_frac + val_frac))))
    tr_cut, va_lo = times[tr_end - 1], times[tr_end - 1] + min_gap
    va_cut = max(va_lo, times[min(n - 1, va_end - 1)])
    te_lo = va_cut + min_gap
    if times[-3] - times[2] >= 2 * min_gap:
        j0, j1 = bisect_left(times, va_lo), bisect_left(times, te_lo)
        if j0 + 2 >= n - 3 or j1 > n - 3 or times[min(n - 1, j0 + 2)] > va_cut:
            span = max(0, times[-1] - times[0] - 2 * min_gap)
            cand_tr = max(times[2], times[max(2, bisect_right(times, times[0] + int(round(span * train_frac))) - 1)])
            cand_j0 = bisect_left(times, cand_tr + min_gap)
            if cand_j0 + 2 <= n - 4 and times[cand_j0 + 2] + min_gap <= times[-3]:
                tr_cut, va_lo, j0 = cand_tr, cand_tr + min_gap, cand_j0
                va_cut = min(times[-3] - min_gap, max(
                    times[j0 + 2], times[max(j0 + 2, bisect_right(times, va_lo + int(round(span * val_frac))) - 1)]))
                te_lo = va_cut + min_gap
    tr_s, va_s, te_s = [], [], []
    for seg in segs:
        if len(tr := [s for s in seg.snapshots if s.t <= tr_cut]) >= 3:
            tr_s.append(_slice_segment(seg, tr, len(tr_s)))
        if len(va := [s for s in seg.snapshots if va_lo <= s.t <= va_cut]) >= 3:
            va_s.append(_slice_segment(seg, va, len(va_s)))
        if len(te := [s for s in seg.snapshots if s.t >= te_lo]) >= 3:
            te_s.append(_slice_segment(seg, te, len(te_s)))
    return (tr_s, va_s, te_s)
