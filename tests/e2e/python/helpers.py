"""Shared opaque-box helpers for Python/C/GPU & JS-parity E2E tests.

All third-party / compiled imports (`numpy`, `pyarrow`, `a100_research.*`) are
deferred until test execution (`load_a100_modules()`) so `unittest discover`
never crashes at import time if optional workspace dependencies are absent.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import importlib
import json
import math
from pathlib import Path
import subprocess
import sys
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

Q64 = 1 << 64
U64_MAX = (1 << 64) - 1
DEFAULT_POOL = "HKfE9AfRahft9ZLzGPeigNSGb19FqeauucUuqnAw2Fae"
DEFAULT_MINT_X = "CUg7AzWL5p8imZVqqdjEPgRhUsXAkBMW5JxkSJ9fpump"
DEFAULT_MINT_Y = "So11111111111111111111111111111111111111112"


class A100Modules:
    """Container for dynamically imported research modules."""

    def __init__(self) -> None:
        try:
            self.np = importlib.import_module("numpy")
            self.pa = importlib.import_module("pyarrow")
            self.pq = importlib.import_module("pyarrow.parquet")
            self.c_kernel = importlib.import_module("a100_research._c_kernel")
            self.engine = importlib.import_module("a100_research.engine")
            self.ledger = importlib.import_module("a100_research.ledger")
            self.gpu_sweep = importlib.import_module("a100_research.gpu_sweep")
            self.warehouse = importlib.import_module("a100_research.warehouse")
            self.diagnostics = importlib.import_module("a100_research.diagnostics")
            self.schemas = importlib.import_module("a100_research.schemas")
            self.cli = importlib.import_module("a100_research.cli")
        except (ImportError, ModuleNotFoundError) as exc:
            raise AssertionError(
                f"Required a100_research dependency unavailable "
                f"(install a100_research/requirements.txt): {exc}"
            ) from exc


def load_a100_modules() -> A100Modules:
    """Import and return all a100_research modules, failing cleanly if deps are missing."""
    return A100Modules()


def run_node_esm(script: str, timeout: int = 30) -> Any:
    """Execute a Node ESM snippet in REPO_ROOT and decode JSON from stdout."""
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if proc.returncode != 0:
        raise AssertionError(
            f"Node ESM subprocess failed (rc={proc.returncode}): {proc.stderr.strip()}"
        )
    stdout = proc.stdout.strip()
    if not stdout:
        raise AssertionError("Node ESM subprocess produced empty stdout")
    return json.loads(stdout)


def bin_price_q64(bin_id: int, bin_step: int) -> int:
    """Compute Meteora Q64 price for a given bin_id and bin_step."""
    return max(1, int(round(((1.0 + bin_step / 10000.0) ** bin_id) * Q64)))


def human_price_from_q64(price_q64: int, decimals_x: int, decimals_y: int) -> float:
    return (price_q64 / Q64) * (10.0 ** (decimals_x - decimals_y))


def make_bins_around(
    mods: A100Modules,
    active_id: int,
    bin_step: int = 100,
    decimals_x: int = 6,
    decimals_y: int = 9,
    radius: int = 12,
    liq_sol_per_bin: float = 40.0,
    supply_mult: int = 500,
    fee_x_map: dict[int, int] | None = None,
    fee_y_map: dict[int, int] | None = None,
    empty_bins: set[int] | None = None,
    skip_bins: set[int] | None = None,
    bad_order_bins: set[int] | None = None,
    bad_version_bins: set[int] | None = None,
) -> dict[int, Any]:
    """Build a realistic dict[int, BinState] centered on active_id."""
    BinState = mods.warehouse.BinState
    unit_x = 10 ** decimals_x
    unit_y = 10 ** decimals_y
    out: dict[int, Any] = {}
    empty_bins = empty_bins or set()
    skip_bins = skip_bins or set()
    bad_order_bins = bad_order_bins or set()
    bad_version_bins = bad_version_bins or set()

    for bid in range(active_id - radius, active_id + radius + 1):
        if bid in skip_bins:
            continue
        pq64 = bin_price_q64(bid, bin_step)
        hp = human_price_from_q64(pq64, decimals_x, decimals_y)
        if bid in empty_bins:
            ax, ay, sup = 0, 0, 0
        elif bid < active_id:
            ax, ay, sup = 0, int(liq_sol_per_bin * unit_y), supply_mult * Q64
        elif bid > active_id:
            ax, ay, sup = max(1, int(liq_sol_per_bin / hp * unit_x)), 0, supply_mult * Q64
        else:
            ax = max(1, int((liq_sol_per_bin * 0.5) / hp * unit_x))
            ay = int(liq_sol_per_bin * 0.5 * unit_y)
            sup = supply_mult * Q64
        fx = (fee_x_map or {}).get(bid, 0)
        fy = (fee_y_map or {}).get(bid, 0)
        ver = 1 if bid in bad_version_bins else 2
        o1 = 100 if bid in bad_order_bins else None
        out[bid] = BinState(bid, ax, ay, pq64, sup, fx, fy, ver, o1, None, None)
    return out


def make_snapshot(
    mods: A100Modules,
    slot: int,
    t: int,
    active_id: int,
    bins: dict[int, Any],
    *,
    bin_step: int = 100,
    decimals_x: int = 6,
    decimals_y: int = 9,
    exit_depth_y: float = 50.0,
    flow_y: float = 15.0,
    flow_window_seconds: int = 240,
    buy_imbalance: float = 0.05,
    fee_bps: float = 80.0,
    protocol_share: float = 0.05,
    pool: str = DEFAULT_POOL,
    day: str = "2026-11-25",
    price_human: float | None = None,
) -> Any:
    PoolSnapshot = mods.warehouse.PoolSnapshot
    if price_human is None:
        pq64 = bin_price_q64(active_id, bin_step)
        price_human = human_price_from_q64(pq64, decimals_x, decimals_y)
    return PoolSnapshot(
        pool=pool,
        day=day,
        slot=slot,
        observed_ms=t * 1000,
        t=t,
        mint_x=DEFAULT_MINT_X,
        mint_y=DEFAULT_MINT_Y,
        decimals_x=decimals_x,
        decimals_y=decimals_y,
        active_id=active_id,
        bin_step=bin_step,
        price_human=price_human,
        exit_depth_y=exit_depth_y,
        fee_bps=fee_bps,
        protocol_share=protocol_share,
        flow_y=flow_y,
        flow_window_seconds=flow_window_seconds,
        buy_imbalance=buy_imbalance,
        expected_arrays=2,
        decoded_arrays=2,
        bins=bins,
    )


def make_segment(
    mods: A100Modules,
    snapshots: list[Any],
    *,
    swaps: list[Any] | None = None,
    bin_step: int = 100,
    decimals_x: int = 6,
    decimals_y: int = 9,
    segment_id: int = 0,
    pool: str = DEFAULT_POOL,
) -> Any:
    return mods.warehouse.PoolSegment(
        pool=pool,
        segment_id=segment_id,
        mint_x=DEFAULT_MINT_X,
        mint_y=DEFAULT_MINT_Y,
        decimals_x=decimals_x,
        decimals_y=decimals_y,
        bin_step=bin_step,
        quote_symbol="SOL",
        snapshots=snapshots,
        swaps=swaps or [],
    )


def make_paper_state(
    mods: A100Modules,
    prices: list[float],
    *,
    times: list[int] | None = None,
    cfg_overrides: dict[str, Any] | None = None,
    meme: float = 5000.0,
    sol: float = 10.0,
    pool_bins_liq: float = 50.0,
    exit_depth: float = 50.0,
    flow_sol: float = 15.0,
    flow_window: int = 240,
    active_bin_raw: dict[str, Any] | None = None,
    active_bin_ratio: float | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Create (state, cfg) populated with MARKET history via engine public APIs."""
    e = mods.engine
    c = e.config({"binStepBps": 100, "anchorPrice": 1.0, **(cfg_overrides or {})})
    req = {
        "entry": "holding",
        "pool": DEFAULT_POOL,
        "meme": meme,
        "sol": sol,
        "initialPrice": prices[0],
        "goal": "balanced",
        "allowDispose": False,
    }
    s = e.new_state(req, c)
    ts_list = times if times is not None else [1000 + i * 15 for i in range(len(prices))]
    for i, (p, t) in enumerate(zip(prices, ts_list)):
        mkt: dict[str, Any] = {
            "type": "MARKET",
            "id": f"m_{i}",
            "t": t,
            "pool": DEFAULT_POOL,
            "references": [],
            "paperTargetMode": True,
            "targetReference": {
                "pool": DEFAULT_POOL,
                "price": p,
                "depth": exit_depth,
                "basis": "TARGET_BIN_SNAPSHOT",
                "observedAt": t,
                "availableAt": t,
            },
            "exitDepth": exit_depth,
            "tokenSafe": True,
            "holderShare": 0.2,
            "holderOutflow": 0.0,
            "buyImbalance": 0.05,
            "flowSol": flow_sol,
            "flowWindowSeconds": flow_window,
        }
        if active_bin_raw is not None:
            mkt["activeBinRaw"] = active_bin_raw
        if active_bin_ratio is not None:
            mkt["activeBinRatio"] = active_bin_ratio
        ref = e.reference(mkt, c)
        s["market"] = {**mkt, "ref": ref}
        s["history"].append(s["market"])
        s["lastTime"] = t
    mid = e.bin_id(c, prices[-1])
    s["poolBins"] = {b: pool_bins_liq for b in range(mid - 25, mid + 26)}
    return s, c


def write_realistic_parquet_study(
    mods: A100Modules,
    output_dir: Path,
    *,
    days: int = 3,
    snapshots_per_day: int = 90,
    step_seconds: int = 15,
    bin_step: int = 100,
    decimals_x: int = 6,
    decimals_y: int = 9,
    inject_bleed_day: int = 1,
    inject_withdrawal_shock: bool = True,
    inject_decode_glitch: bool = True,
) -> Path:
    """Write a complete SHA-256-verified Parquet study with realistic adverse scenarios."""
    pa = mods.pa
    pq = mods.pq
    SCHEMAS = mods.schemas.SCHEMAS
    IDL_BLOB = mods.schemas.IDL_BLOB
    sha256_file = mods.warehouse.sha256_file

    study_name = "study-e2e-realistic-0001"
    study_dir = Path(output_dir) / "datasets" / study_name
    study_dir.mkdir(parents=True, exist_ok=True)
    base_day = dt.date.fromisoformat("2026-11-25")
    start_ms = int(
        dt.datetime.combine(base_day, dt.time(), dt.timezone.utc).timestamp() * 1000
    )
    anchor_slot = 474700000
    slot = anchor_slot + 10
    active_id = 0
    unit_x = 10 ** decimals_x
    unit_y = 10 ** decimals_y
    cum_fg_x: dict[int, int] = {}
    cum_fg_y: dict[int, int] = {}
    revisions_catalog: list[dict[str, Any]] = []

    for d_idx in range(days):
        day_date = base_day + dt.timedelta(days=d_idx)
        day_str = day_date.isoformat()
        day_lo_ms = int(
            dt.datetime.combine(day_date, dt.time(), dt.timezone.utc).timestamp() * 1000
        )
        pool_rows, bin_rows, swap_rows, liq_rows, tx_rows, idx_rows = (
            [],
            [],
            [],
            [],
            [],
            [],
        )
        for s_idx in range(snapshots_per_day):
            slot += 25
            obs_ms = day_lo_ms + s_idx * step_seconds * 1000 + 500
            bt = obs_ms // 1000

            # Price path: Day 0 oscillates profitably; Day 1 slow bleeds gently across
            # most of the segment (>160 snapshots when snapshots_per_day >= 190) then recovers;
            # Day 2 oscillates profitably again.
            bleed_end = max(25, snapshots_per_day - 15)
            bleed_every = max(3, (bleed_end - 10) // 12)
            if d_idx == inject_bleed_day and 10 <= s_idx < bleed_end:
                if (s_idx - 10) % bleed_every == 0:
                    active_id -= 1
            elif d_idx == inject_bleed_day and s_idx >= bleed_end:
                if s_idx % 2 == 0:
                    active_id += 1
            else:
                active_id += 1 if s_idx % 2 == 0 else -1

            fee_state = {
                "static": {
                    "base_factor": "15000",
                    "filter_period": 30,
                    "decay_period": 600,
                    "reduction_factor": 5000,
                    "variable_fee_control": "0",
                    "max_volatility_accumulator": 350000,
                    "min_bin_id": -10000,
                    "max_bin_id": 10000,
                    "protocol_share": 500,
                    "base_fee_power_factor": 0,
                    "function_type": 0,
                    "collect_fee_mode": 0,
                },
                "variable": {
                    "volatility_accumulator": "0",
                    "volatility_reference": "0",
                    "index_reference": active_id,
                    "last_update_timestamp": str(bt),
                },
                "lastUpdatedAtRaw": str(bt),
                "poolStatus": 0,
            }
            src_sha = hashlib.sha256(f"e2e-snap-{slot}".encode()).hexdigest()
            dec_sha = hashlib.sha256(f"e2e-dec-{slot}".encode()).hexdigest()
            pool_rows.append(
                {
                    "pool": DEFAULT_POOL,
                    "day": day_str,
                    "source_sha256": src_sha,
                    "idlBlob": IDL_BLOB,
                    "mintX": DEFAULT_MINT_X,
                    "mintY": DEFAULT_MINT_Y,
                    "feeStateJson": json.dumps(fee_state, sort_keys=True),
                    "decoded_sha256": dec_sha,
                    "slot": slot,
                    "observedAtMs": obs_ms,
                    "decimalsX": decimals_x,
                    "decimalsY": decimals_y,
                    "activeId": active_id,
                    "binStep": bin_step,
                    "expectedArrays": 2,
                    "decodedArrays": 2,
                }
            )

            base_arr = active_id // 70
            arr_addrs = {
                base_arr - 1: "8cb7AB4rh9prA5pxCC97aeNhzENXVdRHSC49iqiLUnHy",
                base_arr: "79NmUb5hGn5eHZ4RbN21zq32RzXpP2sGkBQTBnA1rcuy",
            }
            shock_frame = inject_withdrawal_shock and d_idx == 0 and s_idx == 40
            glitch_frame = inject_decode_glitch and d_idx == 0 and s_idx == 25

            for arr_idx in (base_arr - 1, base_arr):
                arr_addr = arr_addrs[arr_idx]
                for i in range(70):
                    bid = arr_idx * 70 + i
                    raw_p = bin_price_q64(bid, bin_step)
                    human_p = human_price_from_q64(raw_p, decimals_x, decimals_y)

                    # External LP drains a held nearby bid bin (active_id - 1) on shock_frame
                    if shock_frame and bid in (active_id - 1, active_id - 2):
                        ax_raw, ay_raw, sup_raw = 0, 0, 0
                    elif bid < active_id:
                        ax_raw, ay_raw, sup_raw = 0, 15 * unit_y, 500 * Q64
                    elif bid > active_id:
                        ax_raw, ay_raw, sup_raw = (
                            max(1, int(15.0 / human_p * unit_x)),
                            0,
                            500 * Q64,
                        )
                    else:
                        ax_raw = max(1, int(7.5 / human_p * unit_x))
                        ay_raw = int(7.5 * unit_y)
                        sup_raw = 500 * Q64

                    if abs(bid - active_id) <= 6:
                        cum_fg_x[bid] = (
                            cum_fg_x.get(bid, 0)
                            + int(0.025 / human_p * unit_x) * Q64 // 500
                        )
                        cum_fg_y[bid] = (
                            cum_fg_y.get(bid, 0) + int(0.035 * unit_y) * Q64 // 500
                        )
                    else:
                        cum_fg_x.setdefault(bid, 0)
                        cum_fg_y.setdefault(bid, 0)

                    # On glitch_frame, temporarily inject active order on active_id - 1
                    # (single-frame decode/order warning) without corrupting cum_fg
                    o1 = "100" if (glitch_frame and bid == active_id - 1) else None
                    bin_rows.append(
                        {
                            "pool": DEFAULT_POOL,
                            "day": day_str,
                            "source_sha256": src_sha,
                            "idlBlob": IDL_BLOB,
                            "mintX": DEFAULT_MINT_X,
                            "mintY": DEFAULT_MINT_Y,
                            "arrayAddress": arr_addr,
                            "amountXRaw": str(ax_raw),
                            "amountYRaw": str(ay_raw),
                            "priceQ64Raw": str(raw_p),
                            "liquiditySupplyRaw": str(sup_raw),
                            "feeXPerTokenRaw": str(cum_fg_x[bid]),
                            "feeYPerTokenRaw": str(cum_fg_y[bid]),
                            "openOrderAmountRaw": o1,
                            "totalProcessingOrderAmountRaw": None,
                            "processedOrderRemainingAmountRaw": None,
                            "slot": slot,
                            "observedAtMs": obs_ms,
                            "decimalsX": decimals_x,
                            "decimalsY": decimals_y,
                            "activeId": active_id,
                            "binStep": bin_step,
                            "arrayIndex": arr_idx,
                            "arrayVersion": 2,
                            "binId": bid,
                        }
                    )

            sig = f"e2esig{slot}{s_idx:04d}".ljust(64, "1")
            tx_sha = hashlib.sha256(sig.encode()).hexdigest()
            is_buy = s_idx % 2 == 0
            hp_act = human_price_from_q64(bin_price_q64(active_id, bin_step), decimals_x, decimals_y)
            sol_vol_raw = 30 * unit_y
            x_vol_raw = max(1, int(30.0 / hp_act * unit_x))
            mm_fee = int(sol_vol_raw * 0.014)
            swap_rows.append(
                {
                    "pool": DEFAULT_POOL,
                    "day": day_str,
                    "source_sha256": tx_sha,
                    "id": f"sw-{slot}-0",
                    "signature": sig,
                    "event": "Swap2Evt",
                    "direction": "Y_TO_X" if is_buy else "X_TO_Y",
                    "source": "CPI",
                    "idlBlob": IDL_BLOB,
                    "feeToken": "Y" if is_buy else "X",
                    "orderSource": "BLOCK_SIGNATURES",
                    "decodeStatus": "DECODED_UNVERIFIED",
                    "amountInRaw": str(sol_vol_raw if is_buy else x_vol_raw),
                    "amountOutRaw": str(x_vol_raw if is_buy else sol_vol_raw),
                    "feeBpsFieldRaw": "10000000",
                    "protocolFeeRaw": str(mm_fee // 20),
                    "hostFeeRaw": "0",
                    "legacyFeeRaw": None,
                    "mmFeeRaw": str(mm_fee),
                    "amountLeftRaw": "0",
                    "limitOrderFeeRaw": "0",
                    "slot": slot,
                    "txIndex": 0,
                    "eventIndex": 0,
                    "blockTime": bt,
                    "outerIndex": 0,
                    "innerIndex": 0,
                    "startBinId": active_id,
                    "endBinId": active_id + (1 if is_buy else -1),
                    "feeOnInput": True,
                }
            )
            tx_rows.append(
                {
                    "pool": DEFAULT_POOL,
                    "day": day_str,
                    "source_sha256": tx_sha,
                    "signature": sig,
                    "decodeStatus": "DECODED_UNVERIFIED",
                    "gapsJson": "[]",
                    "slot": slot,
                    "blockTime": bt,
                    "txIndex": 0,
                    "swapCount": 1,
                    "liquidityCount": 0,
                }
            )
            if s_idx % 4 == 0:
                idx_rows.append(
                    {
                        "pool": DEFAULT_POOL,
                        "day": day_str,
                        "source_sha256": src_sha,
                        "payloadJson": json.dumps({"address": DEFAULT_POOL, "liquidity": "50000"}),
                        "observedAtMs": obs_ms,
                    }
                )

        fp = hashlib.sha256(
            f"{DEFAULT_POOL}-{day_str}-e2e-{snapshots_per_day}".encode()
        ).hexdigest()
        rev_name = f"revision-{fp}"
        rev_dir = study_dir / DEFAULT_POOL / day_str / rev_name
        rev_dir.mkdir(parents=True, exist_ok=True)
        tables_data = {
            "bin_snapshots": bin_rows,
            "pool_snapshots": pool_rows,
            "swaps": swap_rows,
            "liquidity_events": liq_rows,
            "transactions": tx_rows,
            "indexed": idx_rows,
        }
        files_meta = []
        for kind, schema in SCHEMAS.items():
            pq_path = rev_dir / f"{kind}.parquet"
            tbl = pa.Table.from_pylist(tables_data[kind], schema=schema)
            pq.write_table(tbl, pq_path, compression="zstd")
            files_meta.append(
                {
                    "path": pq_path.name,
                    "kind": kind,
                    "rows": tbl.num_rows,
                    "bytes": pq_path.stat().st_size,
                    "sha256": sha256_file(pq_path),
                }
            )
        manifest = {
            "schemaVersion": 1,
            "kind": "FORWARD_DAILY_OBSERVATIONS",
            "pool": DEFAULT_POOL,
            "day": day_str,
            "createdAt": dt.datetime.now(dt.timezone.utc).isoformat(),
            "fingerprint": fp,
            "fingerprintVersion": 3,
            "fromMs": day_lo_ms,
            "untilMs": day_lo_ms + 86400000,
            "partialUtcDay": False,
            "sourceState": {
                "anchor": anchor_slot,
                "watermark": slot,
                "snapshots": {"n": len(pool_rows), "maxSlot": slot},
                "indexed": {"n": len(idx_rows)},
                "transactions": {"n": len(tx_rows), "decoded": len(tx_rows)},
                "nullBlockTime": 0,
            },
            "quality": {"tx_DECODED_UNVERIFIED": len(tx_rows)},
            "files": files_meta,
            "snapshotClock": "LOCAL_RECEIPT_UTC",
            "transactionClock": "CHAIN_BLOCK_TIME_UTC",
            "historyComplete": False,
            "exactReplayReady": False,
            "statisticalSufficiency": "NOT_ASSESSED",
            "rawEvidenceRetainedInSQLite": False,
        }
        m_path = rev_dir / "manifest.json"
        m_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        revisions_catalog.append(
            {
                "pool": DEFAULT_POOL,
                "day": day_str,
                "revision": rev_name,
                "manifest": f"{DEFAULT_POOL}/{day_str}/{rev_name}/manifest.json",
                "manifestSha256": sha256_file(m_path),
                "sourceState": manifest["sourceState"],
                "quality": manifest["quality"],
                "files": files_meta,
                "rowsByTable": {k: len(v) for k, v in tables_data.items()},
            }
        )

    catalog = {
        "schemaVersion": 1,
        "kind": "FORWARD_DATASET_CATALOG",
        "study": study_name,
        "startedMs": start_ms,
        "pools": [{"pool": DEFAULT_POOL, "anchorExclusive": anchor_slot}],
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "revisions": revisions_catalog,
        "historyComplete": False,
        "exactReplayReady": False,
        "cloudUploadVerified": False,
    }
    (study_dir / "catalog.json").write_text(
        json.dumps(catalog, indent=2) + "\n", encoding="utf-8"
    )
    return study_dir
