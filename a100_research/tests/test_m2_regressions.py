"""Regression tests for M2 fixes PY-1..PY-5 and native/fallback parity."""

from __future__ import annotations

import copy
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np

from a100_research import _c_kernel, diagnostics, engine, gpu_sweep, ledger, live_bridge, warehouse
from a100_research.synthetic import DEFAULT_POOL, generate_synthetic_study


def _make_bin(bid: int, ax: int = 0, ay: int = 25_000_000_000, fgx: int = 0, fgy: int = 0,
              sup: int = 500 * (1 << 64), ver: int = 2) -> warehouse.BinState:
    return warehouse.BinState(
        bin_id=bid, amount_x_raw=ax, amount_y_raw=ay,
        price_q64_raw=1 << 64, liquidity_supply_raw=sup,
        fee_x_per_token_raw=fgx, fee_y_per_token_raw=fgy, array_version=ver,
    )


def _make_snap(slot: int, t: int, oms: int, aid: int = 0, price_h: float = 1.0,
               bins: dict[int, warehouse.BinState] | None = None,
               fee_bps: float = 100.0, flow_y: float | None = 50.0) -> warehouse.PoolSnapshot:
    if bins is None:
        bins = {
            -1: _make_bin(-1, 0, 50_000_000_000),
            0: _make_bin(0, 25_000_000, 25_000_000_000),
            1: _make_bin(1, 50_000_000, 0),
        }
    return warehouse.PoolSnapshot(
        pool=DEFAULT_POOL, day='2026-12-01', slot=slot, observed_ms=oms, t=t,
        mint_x='X' * 44, mint_y='So11111111111111111111111111111111111111112',
        decimals_x=6, decimals_y=9, active_id=aid, bin_step=100, price_human=price_h,
        exit_depth_y=100.0, fee_bps=fee_bps, protocol_share=0.05, flow_y=flow_y,
        flow_window_seconds=240 if flow_y is not None else None, buy_imbalance=0.0,
        expected_arrays=1, decoded_arrays=1, bins=bins,
    )


class M2RegressionTests(unittest.TestCase):
    def test_py1_split_chronological_strict_purge_and_slot_slicing(self) -> None:
        # 1. Single-segment dataset must NOT get wiped by max_seg_dur and must enforce >= purge_seconds
        snaps = [_make_snap(1000 + i, 10000 + i * 15, (10000 + i * 15) * 1000) for i in range(40)]
        seg = warehouse.PoolSegment(DEFAULT_POOL, 0, 'X' * 44, 'Y' * 44, 6, 9, 100, 'SOL', snaps, [])
        warehouse.ensure_segment_c_data(seg)
        ds = warehouse.PoolDataset('s', DEFAULT_POOL, 'X' * 44, 'Y' * 44, 6, 9, 100, 'SOL', [seg], [], [], {})

        tr, va, te = warehouse.split_chronological(ds, purge_seconds=60)
        self.assertTrue(tr and va and te)
        self.assertGreaterEqual(va[0].start_t - tr[-1].end_t, 60)
        self.assertGreaterEqual(te[0].start_t - va[-1].end_t, 60)

        # 2. Excessive purge_seconds must NOT fall back to purge_seconds=0
        tr2, va2, te2 = warehouse.split_chronological(ds, purge_seconds=500)
        self.assertTrue(not va2 or not te2)

        # 3. _slice_segment slices _c_data by snap_slot even when multiple slots share integer second t
        same_t_snaps = [
            _make_snap(10, 1000, 1000_000),
            _make_snap(11, 1000, 1000_500),
            _make_snap(12, 1001, 1001_000),
            _make_snap(13, 1002, 1002_000),
        ]
        seg2 = warehouse.PoolSegment(DEFAULT_POOL, 0, 'X' * 44, 'Y' * 44, 6, 9, 100, 'SOL', same_t_snaps, [])
        warehouse.ensure_segment_c_data(seg2)
        sliced = warehouse._slice_segment(seg2, same_t_snaps[1:3], 0)
        self.assertEqual(list(sliced._c_data['snap_slot']), [11, 12])

    def test_py2_strict_integer_validation_rejects_bool_and_float(self) -> None:
        b = _make_bin(-1)
        for bad in (True, False, 1.5):
            with self.assertRaises(ledger.LedgerError):
                ledger.scaled_float(1.0, bad)  # type: ignore[arg-type]
            with self.assertRaises(ledger.LedgerError):
                ledger.raw_to_human(bad, 6)  # type: ignore[arg-type]
            with self.assertRaises(ledger.LedgerError):
                ledger.checkpoint_fees(bad, 0, 0)  # type: ignore[arg-type]
            with self.assertRaises(ledger.LedgerError):
                ledger.proportional_share(b, bad, 1000, 0)  # type: ignore[arg-type]
            with self.assertRaises(ledger.LedgerError):
                ledger.principal_for_shares({-1: b}, [(bad, 1 << 64)])  # type: ignore[list-item]
            with self.assertRaises(ledger.LedgerError):
                ledger.interval_fees({-1: b}, {-1: b}, [(-1, bad)])  # type: ignore[list-item]
            with self.assertRaises(ledger.LedgerError):
                ledger.map_human_bins_to_shares({-1: b}, 0, [{'id': bad, 'x': 0.0, 'y': 1.0}], 6, 9, 0, 10**10, 0.1, 0.0)
        with self.assertRaises(ledger.LedgerError):
            ledger.scaled_float(True, 6)  # type: ignore[arg-type]

        c = engine.config({})
        for bad in (True, 1.5):
            with self.assertRaises(ValueError):
                engine.config({'regimeLookback': bad})
            with self.assertRaises(ValueError):
                engine.price(c, bad)  # type: ignore[arg-type]
            with self.assertRaises(ValueError):
                engine.weights(bad, 'spot', 0.5)  # type: ignore[arg-type]
            with self.assertRaises(ValueError):
                engine.new_state({'entry': 'holding', 'meme': 1.0, 'sol': 1.0, 'initialPrice': 1.0,
                                  'positionBins': [{'id': bad, 'x': 0.0, 'y': 1.0}]}, c)
            with self.assertRaises(ValueError):
                engine._snap_active_bin_integer(1.0, 1.0, {'xRaw': bad, 'yRaw': 10, 'decimalsX': 6, 'decimalsY': 9})

        ds = warehouse.PoolDataset('s', DEFAULT_POOL, 'X' * 44, 'Y' * 44, 6, 9, 100, 'SOL', [], [], [], {})
        for bad in (True, 1.5):
            with self.assertRaises(ValueError):
                warehouse.split_chronological(ds, purge_seconds=bad)  # type: ignore[arg-type]
            with self.assertRaises(ValueError):
                warehouse._req_int(bad, 'x')
            with self.assertRaises(ValueError):
                warehouse._opt_int(bad, 'x')

        with self.assertRaises(ValueError):
            live_bridge._extract_snapshot_bundle(
                {'pool': DEFAULT_POOL, 'slot': True, 'activeId': 0, 'binStep': 100,
                 'mintX': 'X', 'mintY': 'Y', 'decimalsX': 6, 'decimalsY': 9},
                {'status': 'BITMAP_COVERAGE_CHECKED_UNVERIFIED', 'slot': True, 'arrays': []},
                1000, '',
            )
        with self.assertRaises(ValueError):
            gpu_sweep.screen_configs_gpu([warehouse.PoolSegment(
                DEFAULT_POOL, 0, 'X', 'Y', 6, 9, 100, 'SOL', [_make_snap(1, 10, 10000)], [],
            )], [{'regimeLookback': True}])

    def test_py3_gpu_sweep_skips_underfunded_open_and_enforces_rebalance_margin(self) -> None:
        # With initial_quote_y=0.001 < operationCostSol=0.002, fallback sweep must NOT open
        snaps = [_make_snap(100 + i, 1000 + i * 15, (1000 + i * 15) * 1000) for i in range(6)]
        seg = warehouse.PoolSegment(DEFAULT_POOL, 0, 'X' * 44, 'Y' * 44, 6, 9, 100, 'SOL', snaps, [])
        with patch.dict(os.environ, {'DLMM_DISABLE_NATIVE': '1'}):
            rows = gpu_sweep.screen_configs_gpu([seg], [{}], initial_quote_y=0.001, entry='holding', device='cpu')
        self.assertEqual(rows[0]['screenTrainActiveLpPct'], 0.0)
        self.assertEqual(rows[0]['screenTrainRebalances'], 0)

        # Even with ample capital on steady prices & high minImprovementSol, must not churn rebalance
        rows2 = gpu_sweep.screen_configs_gpu(
            [seg], [{'minImprovementSol': 5.0, 'cooldownSeconds': 1}],
            initial_quote_y=10.0, entry='holding', device='cpu',
        )
        self.assertEqual(rows2[0]['screenTrainRebalances'], 0)

    def test_py4_atomic_validation_prevents_partial_state_mutation(self) -> None:
        c = engine.config({'executionDelaySeconds': 0})
        s = engine.new_state({'entry': 'holding', 'meme': 10.0, 'sol': 10.0, 'initialPrice': 1.0}, c)
        mkt = {
            'type': 'MARKET', 'id': 'm0', 't': 1000, 'pool': DEFAULT_POOL, 'references': [],
            'paperTargetMode': True,
            'targetReference': {'pool': DEFAULT_POOL, 'price': 1.0, 'depth': 50.0,
                                'basis': 'TARGET_BIN_SNAPSHOT', 'observedAt': 1000, 'availableAt': 1000},
            'exitDepth': 50.0, 'flowSol': 50.0, 'flowWindowSeconds': 240,
        }
        engine.event(s, c, mkt)
        engine.apply_action(s, c, {'type': 'OPEN', 'spec': {'shape': 'spot', 'width': 2, 'bidFraction': 0.5, 'askFraction': 0.5}}, 1000)

        # Invalid REPOSITION (bad poolBins key during deploy or bad width) must leave s untouched
        snap_before = copy.deepcopy(s)
        with self.assertRaises(ValueError):
            engine.apply_action(s, c, {'type': 'REPOSITION', 'spec': {'shape': 'spot', 'width': True, 'bidFraction': 0.5, 'askFraction': 0.5}}, 1500)
        self.assertEqual(s['wallet'], snap_before['wallet'])
        self.assertEqual(s['cost'], snap_before['cost'])
        self.assertEqual(s['rebalances'], snap_before['rebalances'])
        self.assertEqual(s['bins'], snap_before['bins'])

        # Invalid event must NOT pollute s['seen'] or s['lastTime']
        with self.assertRaises(ValueError):
            engine.event(s, c, {'type': 'LIQUIDITY_UPDATE', 'id': 'bad_lu', 't': 1550, 'bin': True, 'externalLiquiditySol': 10.0})
        self.assertNotIn('bad_lu', s['seen'])
        self.assertEqual(s['lastTime'], 1000)

        # PaperLedger.apply_action catching KeyError/ValueError/TypeError atomically
        q = 1 << 64
        b0 = _make_bin(-1)
        pl = ledger.PaperLedger(6, 9, 0, 10_000_000_000, 0, 10_000_000_000, 10.0)
        pl.apply_action('OPEN', {-1: b0}, 0, q, 1000, 0.002, 1.0, 0.1, 8, 30.0,
                        planned_bins=[{'id': -1, 'x': 0.0, 'y': 1.5}])
        wy0, cost0, reb0 = pl.wallet_y_raw, pl.cost_y_raw, pl.rebalances
        with self.assertRaises(ledger.LedgerError):
            pl.apply_action('REPOSITION', {-1: b0}, 0, q, 1100, 0.002, 1.0, 0.1, 8, 30.0,
                            planned_bins=[{'id': -1, 'x': 0.0}])  # missing 'y' -> KeyError -> rolled back
        self.assertEqual((pl.wallet_y_raw, pl.cost_y_raw, pl.rebalances), (wy0, cost0, reb0))
        self.assertTrue(pl.is_open)

    def test_py5_diagnostics_warehouse_engine_and_live_bridge_edge_cases(self) -> None:
        # 1. diagnostics: interval_fees regressed still updates principal_for_shares
        q = 1 << 64
        b0 = _make_bin(-1, ay=20_000_000_000, fgy=10 * q)
        b1 = _make_bin(-1, ay=30_000_000_000, fgy=5 * q)  # regressed fee growth, +50% y reserves!
        ok, alpha, gf, _ = diagnostics._eval_fixed_window_exact(
            [_make_snap(1, 1000, 1000_000, bins={-1: b0}), _make_snap(2, 1015, 1015_000, bins={-1: b1})],
            'spot', 1, 6, 9, 0, 10_000_000_000, 0.002, 0.1, 1.0,
        )
        self.assertTrue(ok)
        self.assertGreater(alpha, 0.5)  # principal grew by +50%, not left stale!
        self.assertEqual(gf, 0.0)

        # 2. fee_rate_from_state bounds pw <= 18
        with self.assertRaises(ledger.LedgerError):
            ledger.fee_rate_from_state({'static': {'base_factor': '1', 'base_fee_power_factor': '19',
                                                   'variable_fee_control': '0', 'protocol_share': '0'},
                                        'variable': {'volatility_accumulator': '0'}}, 100)

        # 3. engine.price abs(bid) > 16384 raises ValueError & _release returns dust
        c = engine.config({})
        with self.assertRaises(ValueError):
            engine.price(c, 20000)
        with self.assertRaises(ValueError):
            engine.price(c, -20000)
        s = engine.new_state({'entry': 'holding', 'meme': 0.0, 'sol': 10.0, 'initialPrice': 1.0}, c)
        s['bins'] = [{'id': 0, 'x': 0.0, 'y': 1.0, 'liquidity': 1.0}]
        s['wallet']['y'] = 9.0
        engine._release(s, 1.0 - 1e-12)
        self.assertEqual(s['bins'], [])
        self.assertAlmostEqual(s['wallet']['y'], 10.0, places=12)

        # 4. live_bridge skips None slot/blockTime without crashing
        txs, sws = live_bridge._extract_decoded_swaps({
            'pool': DEFAULT_POOL, 'gaps': [],
            'transactions': [{'signature': 'a' * 64, 'slot': None, 'blockTime': 1000, 'success': True}],
            'events': [{'signature': 'a' * 64, 'slot': 100, 'blockTime': None, 'direction': 'X_TO_Y'}],
        })
        self.assertEqual((txs, sws), ([], []))

    def test_native_vs_fallback_smoke_parity(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            sd = generate_synthetic_study(Path(td), days=2, snapshots_per_day=30)
            ds = warehouse.load_pool_dataset(sd, DEFAULT_POOL)
            tr, va, te = warehouse.split_chronological(ds, purge_seconds=30)
            rep_nat = engine.replay_segment_exact(tr[0], mode='adaptive', record_steps=False)
            scr_nat = gpu_sweep.screen_configs_gpu(tr, [{}, {'lambda': 0.3}])
            ora_nat = diagnostics.compute_oracle_bounds(va + te)
            with patch.dict(os.environ, {'DLMM_DISABLE_NATIVE': '1'}):
                rep_py = engine.replay_segment_exact(tr[0], mode='adaptive', record_steps=False)
                scr_py = gpu_sweep.screen_configs_gpu(tr, [{}, {'lambda': 0.3}])
                ora_py = diagnostics.compute_oracle_bounds(va + te)
            self.assertAlmostEqual(rep_nat.initial_nav_y, rep_py.initial_nav_y, places=9)
            self.assertEqual(len(scr_nat), len(scr_py))
            self.assertTrue(ora_nat['available'] and ora_py['available'])


if __name__ == '__main__':
    unittest.main()
