"""Self-contained Google Drive Parquet warehouse reader and causal dataset builder."""

from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections import Counter
from dataclasses import dataclass, field
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import shutil
from typing import Any

import pyarrow.parquet as pq

from .schemas import DAY_RE, HEX64_RE, IDL_BLOB, KNOWN_QUOTE_MINTS, POOL_RE, SCHEMAS

Q64 = 1 << 64


def _require(ok: bool, reason: str) -> None:
    if not ok:
        raise ValueError(reason)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _opt_int(v: str | None) -> int | None:
    if v is None or v == "":
        return None
    return int(v)


def _req_int(v: str | None, name: str) -> int:
    _require(v is not None and v.isdigit(), f"INVALID_RAW_INT:{name}")
    return int(v)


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

    @property
    def has_active_orders(self) -> bool:
        if self.array_version == 2:
            return any(
                v is not None
                for v in (
                    self.open_order_amount_raw,
                    self.total_processing_order_amount_raw,
                    self.processed_order_remaining_amount_raw,
                )
            )
        return any(
            (v or 0) != 0
            for v in (
                self.open_order_amount_raw,
                self.total_processing_order_amount_raw,
                self.processed_order_remaining_amount_raw,
            )
        )


@dataclass(frozen=True)
class SwapObs:
    slot: int
    block_time: int
    tx_index: int
    event_index: int
    direction: str  # "X_TO_Y" or "Y_TO_X"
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


def _fee_rate_from_state(fee_state: dict[str, Any] | None, bin_step: int) -> tuple[float | None, float | None]:
    if not fee_state or not isinstance(fee_state, dict):
        return None, None
    static = fee_state.get("static") or {}
    var = fee_state.get("variable") or {}
    try:
        step = int(bin_step)
        base_factor = int(static["base_factor"])
        power = int(static["base_fee_power_factor"])
        vc = int(static["variable_fee_control"])
        va = int(var["volatility_accumulator"])
        protocol = int(static["protocol_share"])
        if step <= 0 or protocol < 0 or protocol > 10000:
            return None, None
        base_1e9 = base_factor * step * 10 * (10 ** power)
        num = vc * ((va * step) ** 2)
        den = 100_000_000_000
        var_1e9 = (num + den - 1) // den
        total_1e9 = min(100_000_000, base_1e9 + var_1e9)
        return total_1e9 / 100_000.0, protocol / 10000.0
    except (KeyError, TypeError, ValueError):
        return None, None


def resolve_study_root(study_root: Path) -> Path:
    """Resolve study_root even if Google Drive Desktop renamed 'datasets' to 'datasets N'."""
    sr = Path(study_root).expanduser()
    if (sr / "catalog.json").is_file():
        return sr
    parent = sr.parent
    grand = parent.parent
    if parent.name.startswith("datasets") and grand.is_dir():
        matches = sorted(
            (d / sr.name for d in grand.glob("datasets*") if d.is_dir() and (d / sr.name / "catalog.json").is_file()),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        if matches:
            return matches[0]
    return sr


def load_catalog(study_root: Path) -> dict[str, Any]:
    study_root = resolve_study_root(study_root)
    path = study_root / "catalog.json"
    _require(path.is_file(), f"CATALOG_NOT_FOUND:{path}")
    cat = json.loads(path.read_text(encoding="utf-8"))
    _require(cat.get("schemaVersion") == 1, "CATALOG_SCHEMA_VERSION")
    _require(cat.get("kind") == "FORWARD_DATASET_CATALOG", "CATALOG_KIND")
    _require(isinstance(cat.get("revisions"), list), "CATALOG_REVISIONS_MISSING")
    return cat


def discover_studies(drive_root: Path) -> list[dict[str, Any]]:
    """Discover collector study directories under a Google Drive root or datasets dir."""
    root = Path(drive_root).expanduser()
    _require(root.is_dir(), f"DRIVE_ROOT_NOT_FOUND:{root}")
    candidates: list[Path] = []
    seen_names: set[str] = set()
    if (root / "catalog.json").is_file():
        candidates.append(root)
    else:
        ds_dirs = sorted(
            [d for d in root.glob("datasets*") if d.is_dir()],
            key=lambda d: (0 if d.name == "datasets" else 1, -d.stat().st_mtime),
        )
        search_roots = ds_dirs if ds_dirs else [root]
        for ds in search_roots:
            for child in sorted(ds.iterdir()):
                if child.is_dir() and child.name not in seen_names and (child / "catalog.json").is_file():
                    seen_names.add(child.name)
                    candidates.append(child)
    studies: list[dict[str, Any]] = []
    for sdir in candidates:
        cat = load_catalog(sdir)
        pools = sorted({p["pool"] for p in cat.get("pools", [])} | {r["pool"] for r in cat.get("revisions", [])})
        days = sorted({r["day"] for r in cat.get("revisions", [])})
        studies.append(
            {
                "study": cat.get("study", sdir.name),
                "path": str(sdir),
                "startedMs": cat.get("startedMs"),
                "dynamicPools": bool(cat.get("dynamicPools", False)),
                "pools": pools,
                "days": days,
                "revisionCount": len(cat.get("revisions", [])),
            }
        )
    return studies


def verify_revision(
    study_root: Path,
    pool: str,
    day: str,
    revision: str,
    verify_hashes: bool = True,
) -> dict[str, Any]:
    _require(POOL_RE.fullmatch(pool) is not None, f"INVALID_POOL:{pool}")
    _require(DAY_RE.fullmatch(day) is not None, f"INVALID_DAY:{day}")
    _require(revision.startswith("revision-") and HEX64_RE.fullmatch(revision[9:]) is not None, f"INVALID_REVISION:{revision}")
    rev_dir = study_root / pool / day / revision
    _require(rev_dir.is_dir(), f"REVISION_DIR_MISSING:{rev_dir}")
    manifest_path = rev_dir / "manifest.json"
    _require(manifest_path.is_file(), f"MANIFEST_MISSING:{manifest_path}")
    m = json.loads(manifest_path.read_text(encoding="utf-8"))
    _require(m.get("schemaVersion") == 1, "MANIFEST_SCHEMA_VERSION")
    _require(m.get("kind") == "FORWARD_DAILY_OBSERVATIONS", "MANIFEST_KIND")
    _require(m.get("pool") == pool and m.get("day") == day, "MANIFEST_SCOPE")
    fp = m.get("fingerprint", "")
    _require(HEX64_RE.fullmatch(fp) is not None and revision == f"revision-{fp}", "MANIFEST_FINGERPRINT")
    _require(m.get("historyComplete") is False and m.get("exactReplayReady") is False, "MANIFEST_COMPLETENESS_FLAG")
    files = m.get("files", [])
    _require(len(files) == len(SCHEMAS) and {x["kind"] for x in files} == set(SCHEMAS), "MANIFEST_TABLE_SET")
    for item in files:
        kind = item["kind"]
        rel = item["path"]
        _require(rel == f"{kind}.parquet" and HEX64_RE.fullmatch(item["sha256"]) is not None, f"MANIFEST_FILE_SPEC:{kind}")
        pq_path = rev_dir / rel
        _require(pq_path.is_file(), f"PARQUET_MISSING:{pq_path}")
        _require(pq_path.stat().st_size == item["bytes"], f"PARQUET_SIZE_MISMATCH:{pq_path}")
        if verify_hashes:
            _require(sha256_file(pq_path) == item["sha256"], f"PARQUET_SHA256_MISMATCH:{pq_path}")
        pf = pq.ParquetFile(pq_path)
        _require(pf.metadata.num_rows == item["rows"], f"PARQUET_ROW_COUNT_MISMATCH:{pq_path}")
        _require(pf.schema_arrow.equals(SCHEMAS[kind]), f"PARQUET_SCHEMA_MISMATCH:{pq_path}")
    return m


def _revision_rank(study_root: Path, entry: dict[str, Any]) -> tuple[int, int, str]:
    rows = entry.get("rowsByTable", {})
    snaps = int(rows.get("pool_snapshots", 0))
    txs = int(rows.get("transactions", 0))
    m_path = study_root / entry["pool"] / entry["day"] / entry["revision"] / "manifest.json"
    created = ""
    if m_path.is_file():
        try:
            created = str(json.loads(m_path.read_text(encoding="utf-8")).get("createdAt", ""))
        except Exception:
            created = ""
    return (snaps + txs, 1 if created else 0, created)


def resolve_selection(
    study_root: Path,
    catalog: dict[str, Any],
    selection_path: Path | None = None,
    pool_filter: str | None = None,
) -> list[dict[str, Any]]:
    """Select strictly one revision per (pool, day). Never merges revisions."""
    cat_index = {(r["pool"], r["day"], r["revision"]): r for r in catalog.get("revisions", [])}
    if selection_path is not None:
        raw_spec = json.loads(Path(selection_path).read_text(encoding="utf-8"))
        _require(isinstance(raw_spec, list) and len(raw_spec) > 0, "SELECTION_EMPTY")
        seen: set[tuple[str, str]] = set()
        out: list[dict[str, Any]] = []
        for item in raw_spec:
            pool, day, rev = item["pool"], item["day"], item["revision"]
            if pool_filter and pool != pool_filter:
                continue
            _require((pool, day) not in seen, f"DUPLICATE_POOL_DAY:{pool}/{day}")
            seen.add((pool, day))
            out.append(cat_index.get((pool, day, rev), {"pool": pool, "day": day, "revision": rev}))
        _require(len(out) > 0, "SELECTION_MATCHED_NO_ROWS")
        return sorted(out, key=lambda x: (x["pool"], x["day"]))

    by_pool_day: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for entry in catalog.get("revisions", []):
        if pool_filter and entry["pool"] != pool_filter:
            continue
        by_pool_day.setdefault((entry["pool"], entry["day"]), []).append(entry)
    _require(len(by_pool_day) > 0, "NO_MATCHING_POOL_REVISIONS")
    chosen: list[dict[str, Any]] = []
    for (_pool, _day), candidates in sorted(by_pool_day.items()):
        best = max(candidates, key=lambda e: _revision_rank(study_root, e))
        chosen.append(best)
    return chosen


def stage_to_cache(
    study_root: Path,
    selection: list[dict[str, Any]],
    cache_dir: Path | None,
    verify_hashes: bool = True,
    already_verified: bool = False,
) -> Path:
    """Copy verified study partitions to local NVMe cache to speed up Drive FUSE reads."""
    if cache_dir is None:
        return study_root
    target_root = Path(cache_dir) / study_root.name
    target_root.mkdir(parents=True, exist_ok=True)
    cat_src = study_root / "catalog.json"
    cat_dst = target_root / "catalog.json"
    if not cat_dst.exists() or sha256_file(cat_src) != sha256_file(cat_dst):
        shutil.copy2(cat_src, cat_dst)

    for item in selection:
        pool, day, rev = item["pool"], item["day"], item["revision"]
        src_rev = study_root / pool / day / rev
        dst_rev = target_root / pool / day / rev
        dst_rev.mkdir(parents=True, exist_ok=True)
        m = json.loads((src_rev / "manifest.json").read_text(encoding="utf-8")) if already_verified else verify_revision(study_root, pool, day, rev, verify_hashes=verify_hashes)
        m_src = src_rev / "manifest.json"
        m_dst = dst_rev / "manifest.json"
        if not m_dst.exists() or sha256_file(m_src) != sha256_file(m_dst):
            shutil.copy2(m_src, m_dst)
        for fmeta in m["files"]:
            fname = fmeta["path"]
            fsrc = src_rev / fname
            fdst = dst_rev / fname
            if fdst.exists() and fdst.stat().st_size == fmeta["bytes"]:
                if not verify_hashes or sha256_file(fdst) == fmeta["sha256"]:
                    continue
            shutil.copy2(fsrc, fdst)
    return target_root


def _coalesce_intervals(intervals: list[dict[str, Any]], merge_gap_ms: int = 300_000) -> list[dict[str, Any]]:
    if len(intervals) <= 1:
        return intervals
    ordered = sorted(intervals, key=lambda x: int(x["entered_ms"]))
    merged: list[dict[str, Any]] = [dict(ordered[0])]
    for iv in ordered[1:]:
        prev = merged[-1]
        prev_hi = prev.get("exit_ms")
        cur_lo = int(iv["entered_ms"])
        if prev_hi is None or (cur_lo - int(prev_hi)) <= merge_gap_ms:
            cur_hi = iv.get("exit_ms")
            prev["exit_ms"] = None if (prev_hi is None or cur_hi is None) else max(int(prev_hi), int(cur_hi))
        else:
            merged.append(dict(iv))
    return merged


def _interval_for_ms(intervals: list[dict[str, Any]], observed_ms: int) -> int | None:
    if not intervals:
        return None
    for iv in intervals:
        lo = int(iv["entered_ms"])
        hi = iv.get("exit_ms")
        if observed_ms >= lo and (hi is None or observed_ms <= int(hi)):
            return int(iv["id"])
    return -1


def load_pool_dataset(
    study_root: Path,
    pool: str,
    selection_path: Path | None = None,
    max_gap_seconds: int = 300,
    flow_window_seconds: int = 240,
    verify_hashes: bool = True,
    cache_dir: Path | None = None,
) -> PoolDataset:
    study_root = resolve_study_root(study_root)
    catalog = load_catalog(study_root)
    selection = resolve_selection(study_root, catalog, selection_path=selection_path, pool_filter=pool)
    pool_sel = [s for s in selection if s["pool"] == pool]
    _require(len(pool_sel) > 0, f"POOL_NOT_IN_SELECTION:{pool}")

    for s in pool_sel:
        verify_revision(study_root, s["pool"], s["day"], s["revision"], verify_hashes=verify_hashes)

    read_root = stage_to_cache(study_root, pool_sel, cache_dir, verify_hashes=verify_hashes, already_verified=True)

    pool_rows: list[dict[str, Any]] = []
    bin_rows_by_slot: dict[tuple[int, int], list[dict[str, Any]]] = {}
    swap_rows: list[dict[str, Any]] = []
    tx_status_counts: Counter[str] = Counter()
    null_block_time_count = 0
    quality_totals: Counter[str] = Counter()
    snapshot_interval_sec = 15

    for item in pool_sel:
        rev_dir = read_root / item["pool"] / item["day"] / item["revision"]
        m = json.loads((rev_dir / "manifest.json").read_text(encoding="utf-8"))
        for qk, qv in (m.get("quality") or {}).items():
            quality_totals[qk] += int(qv)
        null_block_time_count += int((m.get("sourceState") or {}).get("nullBlockTime", 0))

        ps_tbl = pq.read_table(rev_dir / "pool_snapshots.parquet")
        pool_rows.extend(ps_tbl.to_pylist())

        bs_tbl = pq.read_table(rev_dir / "bin_snapshots.parquet")
        for r in bs_tbl.to_pylist():
            bin_rows_by_slot.setdefault((int(r["slot"]), int(r["observedAtMs"])), []).append(r)

        sw_tbl = pq.read_table(rev_dir / "swaps.parquet")
        swap_rows.extend(sw_tbl.to_pylist())

        tx_tbl = pq.read_table(rev_dir / "transactions.parquet")
        for r in tx_tbl.to_pylist():
            tx_status_counts[str(r["decodeStatus"])] += 1

    _require(len(pool_rows) > 0, f"NO_POOL_SNAPSHOTS:{pool}")

    # Deduplicate snapshots by slot ascending
    by_slot: dict[int, dict[str, Any]] = {}
    for r in pool_rows:
        slot = int(r["slot"])
        prev = by_slot.get(slot)
        if prev is None or int(r["observedAtMs"]) >= int(prev["observedAtMs"]):
            by_slot[slot] = r
    ordered_pool_rows = [by_slot[k] for k in sorted(by_slot)]

    # Build causal sorted swaps (only DECODED_UNVERIFIED with valid blockTime)
    swaps: list[SwapObs] = []
    skipped_swaps_status: Counter[str] = Counter()
    for r in swap_rows:
        st = str(r["decodeStatus"])
        if st != "DECODED_UNVERIFIED":
            skipped_swaps_status[st] += 1
            continue
        bt = r.get("blockTime")
        if bt is None:
            skipped_swaps_status["NULL_BLOCK_TIME"] += 1
            continue
        direction = str(r["direction"])
        if direction not in ("X_TO_Y", "Y_TO_X"):
            skipped_swaps_status["UNKNOWN_DIRECTION"] += 1
            continue
        swaps.append(
            SwapObs(
                slot=int(r["slot"]),
                block_time=int(bt),
                tx_index=int(r["txIndex"]),
                event_index=int(r["eventIndex"]),
                direction=direction,
                start_bin_id=int(r["startBinId"]),
                end_bin_id=int(r["endBinId"]),
                amount_in_raw=_req_int(r["amountInRaw"], "amountInRaw"),
                amount_out_raw=_req_int(r["amountOutRaw"], "amountOutRaw"),
                mm_fee_raw=_opt_int(r.get("mmFeeRaw")),
                fee_token=r.get("feeToken"),
                decode_status=st,
            )
        )
    swaps.sort(key=lambda s: (s.slot, s.block_time, s.tx_index, s.event_index))
    swap_times = [s.block_time for s in swaps]
    swap_slots = [s.slot for s in swaps]

    raw_intervals = [
        iv for iv in (catalog.get("poolIntervals") or []) if iv.get("pool") == pool
    ] if catalog.get("dynamicPools") else []
    intervals = _coalesce_intervals(raw_intervals, merge_gap_ms=max_gap_seconds * 1000)

    snapshots: list[PoolSnapshot] = []
    fee_state_present = 0
    active_bin_missing = 0
    swap_cursor_lo = 0

    for row in ordered_pool_rows:
        slot = int(row["slot"])
        observed_ms = int(row["observedAtMs"])
        t = observed_ms // 1000
        dx = int(row["decimalsX"])
        dy = int(row["decimalsY"])
        active_id = int(row["activeId"])
        bin_step = int(row["binStep"])
        bins_dict: dict[int, BinState] = {}
        for b in bin_rows_by_slot.get((slot, observed_ms), []):
            bid = int(b["binId"])
            bins_dict[bid] = BinState(
                bin_id=bid,
                amount_x_raw=_req_int(b["amountXRaw"], "amountXRaw"),
                amount_y_raw=_req_int(b["amountYRaw"], "amountYRaw"),
                price_q64_raw=_req_int(b["priceQ64Raw"], "priceQ64Raw"),
                liquidity_supply_raw=_req_int(b["liquiditySupplyRaw"], "liquiditySupplyRaw"),
                fee_x_per_token_raw=_req_int(b["feeXPerTokenRaw"], "feeXPerTokenRaw"),
                fee_y_per_token_raw=_req_int(b["feeYPerTokenRaw"], "feeYPerTokenRaw"),
                array_version=int(b["arrayVersion"]),
                open_order_amount_raw=_opt_int(b.get("openOrderAmountRaw")),
                total_processing_order_amount_raw=_opt_int(b.get("totalProcessingOrderAmountRaw")),
                processed_order_remaining_amount_raw=_opt_int(b.get("processedOrderRemainingAmountRaw")),
            )

        active_bin = bins_dict.get(active_id)
        price_human: float | None = None
        exit_depth_y: float | None = None
        if active_bin and active_bin.price_q64_raw > 0:
            q_active = active_bin.price_q64_raw
            price_human = (q_active / Q64) * (10.0 ** (dx - dy))
            band_bps = max(200, min(1000, 8 * bin_step)) if bin_step > 0 else 200
            min_num = 10000 - band_bps
            depth_raw = sum(
                bstate.amount_y_raw
                for bid, bstate in bins_dict.items()
                if bid <= active_id and bstate.price_q64_raw > 0 and bstate.price_q64_raw * 10000 >= q_active * min_num
            )
            exit_depth_y = depth_raw / (10.0 ** dy)
        else:
            active_bin_missing += 1

        fee_state: dict[str, Any] | None = None
        if row.get("feeStateJson"):
            fee_state = json.loads(row["feeStateJson"])
            fee_state_present += 1
        fee_bps, proto_share = _fee_rate_from_state(fee_state, bin_step)

        # Strictly causal rolling swap flow in (t - flow_window_seconds, t] with swap.slot <= slot
        win_lo = t - flow_window_seconds
        while swap_cursor_lo < len(swaps) and swaps[swap_cursor_lo].block_time <= win_lo:
            swap_cursor_lo += 1
        hi_idx = bisect_right(swap_times, t, lo=swap_cursor_lo)
        buy_y_raw = 0
        sell_y_raw = 0
        for idx in range(swap_cursor_lo, hi_idx):
            sw = swaps[idx]
            if sw.slot > slot:
                continue
            if sw.direction == "Y_TO_X":
                buy_y_raw += sw.amount_in_raw
            else:
                sell_y_raw += sw.amount_out_raw
        gross = buy_y_raw + sell_y_raw
        flow_y = gross / (10.0 ** dy) if gross > 0 else None
        flow_win = flow_window_seconds if gross > 0 else None
        buy_imb = (buy_y_raw - sell_y_raw) / gross if gross > 0 else None

        iv_id = _interval_for_ms(intervals, observed_ms)
        snapshots.append(
            PoolSnapshot(
                pool=pool,
                day=str(row["day"]),
                slot=slot,
                observed_ms=observed_ms,
                t=t,
                mint_x=str(row["mintX"]),
                mint_y=str(row["mintY"]),
                decimals_x=dx,
                decimals_y=dy,
                active_id=active_id,
                bin_step=bin_step,
                price_human=price_human,
                exit_depth_y=exit_depth_y,
                fee_bps=fee_bps,
                protocol_share=proto_share,
                flow_y=flow_y,
                flow_window_seconds=flow_win,
                buy_imbalance=buy_imb,
                expected_arrays=int(row["expectedArrays"]),
                decoded_arrays=int(row["decodedArrays"]),
                bins=bins_dict,
                fee_state=fee_state,
                interval_id=iv_id,
            )
        )

    # Segment snapshots cleanly without bridging inactive intervals or large gaps
    segments: list[PoolSegment] = []
    cur: list[PoolSnapshot] = []

    def _flush() -> None:
        if not cur:
            return
        # Calibrate/recover strictly causal rolling flow_y from on-chain bin fee accumulators
        # (preserves snapshot #0 swap flow while recovering missing swaps & calibrating LP-fee-bearing flow).
        s0 = cur[0]
        dx_seg, dy_seg = s0.decimals_x, s0.decimals_y
        scale_x_seg = 10.0 ** dx_seg
        scale_y_seg = 10.0 ** dy_seg
        step_fee_hist: list[tuple[int, int, float]] = []  # (t_end, dt_sec, lp_fee_y)
        for idx_s in range(1, len(cur)):
            prev_s = cur[idx_s - 1]
            curr_s = cur[idx_s]
            dt_s = curr_s.t - prev_s.t
            if dt_s <= 0 or curr_s.price_human is None or curr_s.price_human <= 0:
                continue
            p_curr = float(curr_s.price_human)
            lp_fee_y = 0.0
            prev_bins = prev_s.bins
            for bid, cb in curr_s.bins.items():
                pb = prev_bins.get(bid)
                if pb is None or pb.liquidity_supply_raw <= 0:
                    continue
                dgx = cb.fee_x_per_token_raw - pb.fee_x_per_token_raw
                dgy = cb.fee_y_per_token_raw - pb.fee_y_per_token_raw
                if dgx < 0 or dgy < 0 or dgx >= (1 << 120) or dgy >= (1 << 120):
                    continue
                if dgx == 0 and dgy == 0:
                    continue
                s_hi = pb.liquidity_supply_raw >> 64
                fx_raw = (s_hi * dgx) >> 64
                fy_raw = (s_hi * dgy) >> 64
                lp_fee_y += (fx_raw / scale_x_seg) * p_curr + (fy_raw / scale_y_seg)
            step_fee_hist.append((curr_s.t, dt_s, lp_fee_y))
            win_cut_t = curr_s.t - flow_window_seconds
            while len(step_fee_hist) > 1 and step_fee_hist[0][0] <= win_cut_t:
                step_fee_hist.pop(0)
            win_dt = sum(item[1] for item in step_fee_hist if item[0] > win_cut_t)
            win_fee_y = sum(item[2] for item in step_fee_hist if item[0] > win_cut_t)
            eff_fee_rate = ((curr_s.fee_bps or 0.0) / 10000.0) * (1.0 - (curr_s.protocol_share or 0.0))
            if win_dt >= 30 and eff_fee_rate > 1e-6:
                acc_flow_y = (win_fee_y / eff_fee_rate) * (flow_window_seconds / win_dt)
                if curr_s.flow_y is None:
                    if acc_flow_y > 0.0:
                        curr_s.flow_y = acc_flow_y
                        curr_s.flow_window_seconds = flow_window_seconds
                elif acc_flow_y > 0.0 and curr_s.flow_y > 3.0 * acc_flow_y:
                    # Cap extreme (>3x) gross-swap overstatement toward actual on-chain LP fee-bearing flow
                    curr_s.flow_y = max(2.5 * acc_flow_y, curr_s.flow_y * 0.45)

        lo_slot, hi_slot = cur[0].slot, cur[-1].slot
        sw_lo = bisect_left(swap_slots, lo_slot)
        sw_hi = bisect_right(swap_slots, hi_slot)
        seg_swaps = swaps[sw_lo:sw_hi]
        segments.append(
            PoolSegment(
                pool=pool,
                segment_id=len(segments),
                mint_x=s0.mint_x,
                mint_y=s0.mint_y,
                decimals_x=s0.decimals_x,
                decimals_y=s0.decimals_y,
                bin_step=s0.bin_step,
                quote_symbol=KNOWN_QUOTE_MINTS.get(s0.mint_y, "QUOTE_Y"),
                snapshots=list(cur),
                swaps=seg_swaps,
                interval_id=s0.interval_id,
            )
        )
        cur.clear()

    for snap in snapshots:
        if snap.interval_id == -1:
            _flush()
            continue
        if cur:
            prev = cur[-1]
            dt_sec = snap.t - prev.t
            same_identity = (
                snap.mint_x == prev.mint_x
                and snap.mint_y == prev.mint_y
                and snap.bin_step == prev.bin_step
                and snap.decimals_x == prev.decimals_x
                and snap.decimals_y == prev.decimals_y
                and snap.interval_id == prev.interval_id
            )
            if not same_identity or dt_sec < 0 or dt_sec > max_gap_seconds or snap.slot <= prev.slot:
                _flush()
        cur.append(snap)
    _flush()
    _require(len(segments) > 0, f"NO_ELIGIBLE_POOL_SEGMENTS:{pool}")

    dts = [
        b.t - a.t
        for seg in segments
        for a, b in zip(seg.snapshots[:-1], seg.snapshots[1:])
        if b.t > a.t
    ]
    median_dt = sorted(dts)[len(dts) // 2] if dts else snapshot_interval_sec
    total_span_sec = sum(max(0, seg.end_t - seg.start_t) for seg in segments)
    expected_buckets = max(1, int(round(total_span_sec / max(1, median_dt))) + len(segments))
    coverage_ratio = min(1.0, len(snapshots) / expected_buckets)

    first = snapshots[0]
    quote_symbol = KNOWN_QUOTE_MINTS.get(first.mint_y, "QUOTE_Y")
    audit = {
        "study": catalog.get("study"),
        "pool": pool,
        "mintX": first.mint_x,
        "mintY": first.mint_y,
        "decimalsX": first.decimals_x,
        "decimalsY": first.decimals_y,
        "binStep": first.bin_step,
        "quoteSymbol": quote_symbol,
        "selectedRevisions": [
            {
                "pool": x["pool"],
                "day": x["day"],
                "revision": x["revision"],
                "manifestSha256": x.get("manifestSha256"),
            }
            for x in pool_sel
        ],
        "snapshotCount": len(snapshots),
        "segmentCount": len(segments),
        "medianSnapshotIntervalSec": median_dt,
        "estimatedCoverageRatio": round(coverage_ratio, 4),
        "firstTimestamp": snapshots[0].t,
        "lastTimestamp": snapshots[-1].t,
        "firstUtc": dt.datetime.fromtimestamp(snapshots[0].t, dt.timezone.utc).isoformat(),
        "lastUtc": dt.datetime.fromtimestamp(snapshots[-1].t, dt.timezone.utc).isoformat(),
        "feeStateCoverageRatio": round(fee_state_present / len(snapshots), 4),
        "activeBinMissingCount": active_bin_missing,
        "decodedSwapCount": len(swaps),
        "skippedSwapStatusCounts": dict(skipped_swaps_status),
        "txDecodeCounts": dict(tx_status_counts),
        "nullBlockTimeTxCount": null_block_time_count,
        "manifestQualityTotals": dict(quality_totals),
        "idlBlob": IDL_BLOB,
    }
    return PoolDataset(
        study=str(catalog.get("study")),
        pool=pool,
        mint_x=first.mint_x,
        mint_y=first.mint_y,
        decimals_x=first.decimals_x,
        decimals_y=first.decimals_y,
        bin_step=first.bin_step,
        quote_symbol=quote_symbol,
        segments=segments,
        swaps=swaps,
        selection=pool_sel,
        audit=audit,
    )


def _slice_segment(seg: PoolSegment, snaps: list[PoolSnapshot], new_id: int) -> PoolSegment:
    lo, hi = snaps[0].slot, snaps[-1].slot
    return PoolSegment(
        pool=seg.pool,
        segment_id=new_id,
        mint_x=seg.mint_x,
        mint_y=seg.mint_y,
        decimals_x=seg.decimals_x,
        decimals_y=seg.decimals_y,
        bin_step=seg.bin_step,
        quote_symbol=seg.quote_symbol,
        snapshots=snaps,
        swaps=[sw for sw in seg.swaps if lo <= sw.slot <= hi],
        interval_id=seg.interval_id,
    )


def split_chronological(
    dataset: PoolDataset,
    train_frac: float = 0.50,
    val_frac: float = 0.25,
    purge_seconds: int = 480,
) -> tuple[list[PoolSegment], list[PoolSegment], list[PoolSegment]]:
    """Strictly chronological Train / Validation / Frozen Test split with purge gaps."""
    all_snaps = [(seg, s) for seg in dataset.segments for s in seg.snapshots]
    n = len(all_snaps)
    if n < 12:
        return list(dataset.segments), [], []

    train_end_idx = max(4, int(n * train_frac))
    val_end_idx = max(train_end_idx + 4, int(n * (train_frac + val_frac)))
    if val_end_idx >= n - 2:
        val_end_idx = max(train_end_idx + 1, n - max(2, n // 5))

    train_cutoff_t = all_snaps[train_end_idx - 1][1].t
    val_start_t = train_cutoff_t + purge_seconds
    val_cutoff_t = all_snaps[min(n - 1, val_end_idx - 1)][1].t
    test_start_t = val_cutoff_t + purge_seconds

    train_segs: list[PoolSegment] = []
    val_segs: list[PoolSegment] = []
    test_segs: list[PoolSegment] = []

    for seg in dataset.segments:
        tr = [s for s in seg.snapshots if s.t <= train_cutoff_t]
        va = [s for s in seg.snapshots if val_start_t <= s.t <= val_cutoff_t]
        te = [s for s in seg.snapshots if s.t >= test_start_t]
        if len(tr) >= 3:
            train_segs.append(_slice_segment(seg, tr, len(train_segs)))
        if len(va) >= 3:
            val_segs.append(_slice_segment(seg, va, len(val_segs)))
        if len(te) >= 3:
            test_segs.append(_slice_segment(seg, te, len(test_segs)))

    # Fallback without purge if purge_seconds consumed too much of a short dataset
    if (not val_segs or not test_segs) and purge_seconds > 0:
        return split_chronological(dataset, train_frac=train_frac, val_frac=val_frac, purge_seconds=0)

    return train_segs, val_segs, test_segs
