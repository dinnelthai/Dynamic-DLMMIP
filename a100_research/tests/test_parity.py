"""Exact numerical parity tests against Node.js research/engine.mjs, integer.mjs, and Paper cores."""

from __future__ import annotations

import json
from pathlib import Path
import subprocess
import unittest

from a100_research.engine import (
    bid_cap,
    classify,
    config,
    decide,
    evaluate,
    forecast,
    new_state,
    plan_bins,
    reference,
    risk,
    weights,
)
from a100_research.ledger import (
    checkpoint_fees,
    fee_rate_from_state,
    interval_fees,
    principal_for_shares,
    proportional_share,
    scaled_float,
)
from a100_research.warehouse import BinState

REPO_ROOT = Path(__file__).resolve().parents[2]


def _run_node(script: str) -> dict:
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Node exited {proc.returncode}: {proc.stderr}")
    return json.loads(proc.stdout)


class JsParityTests(unittest.TestCase):
    def test_integer_kernel_and_paper_ledger_exact_parity(self) -> None:
        js_out = _run_node(
            """
import {IntegerKernel as K} from './research/integer.mjs';
import {scaledFloat} from './research/live/allocation-diagnostic.mjs';
import {proportionalShare, principalForShares} from './research/live/paper-share-core.mjs';
import {checkpointFees, intervalFees} from './research/live/paper-fee-core.mjs';

const Q = 1n << 64n;
const feeRes = K.feeRate({
  binStep: '100',
  baseFactor: '10000',
  baseFeePowerFactor: '0',
  variableFeeControl: '40000',
  volatilityAccumulator: '120',
  protocolShare: '500'
});

const sf1 = scaledFloat(0.123456789, 9);
const sf2 = scaledFloat(0.002, 9, true);

const binBefore = {
  binId: -1,
  version: 2,
  amountXRaw: '0',
  amountYRaw: '25000000000',
  priceQ64Raw: String(Q / 1000n),
  liquiditySupplyRaw: String(500n * Q),
  feeXPerTokenRaw: String(10n * Q),
  feeYPerTokenRaw: String(20n * Q),
  openOrderAmountRaw: null,
  totalProcessingOrderAmountRaw: null,
  processedOrderRemainingAmountRaw: null
};
const binAfter = {
  ...binBefore,
  amountYRaw: '26000000000',
  liquiditySupplyRaw: String(520n * Q),
  feeXPerTokenRaw: String(13n * Q),
  feeYPerTokenRaw: String(27n * Q)
};

const shareAlloc = proportionalShare(binBefore, {binId: -1, memeRaw: '0', solRaw: '1500000000'}, 0);
const prevMap = new Map([[-1, binBefore]]);
const currMap = new Map([[-1, binAfter]]);
const shares = [{binId: -1, shareRaw: shareAlloc.shareRaw}];
const princ = principalForShares(currMap, shares);
const iv1 = intervalFees(prevMap, currMap, shares, []);
const iv2 = intervalFees(prevMap, currMap, shares, iv1.growth);
const ck = checkpointFees(-1, BigInt(shareAlloc.shareRaw), {x: 0n, y: 0n}, {x: 3n * Q + 12345n, y: 0n});

console.log(JSON.stringify({
  feeRate: {base: String(feeRes.base), variable: String(feeRes.variable), total: String(feeRes.total)},
  sf1: String(sf1),
  sf2: String(sf2),
  shareAlloc,
  princ: {x: String(princ.x), y: String(princ.y)},
  iv1: {fx: String(iv1.fees.x), fy: String(iv1.fees.y), gx: iv1.growth[0].xRaw, gy: iv1.growth[0].yRaw},
  iv2: {fx: String(iv2.fees.x), fy: String(iv2.fees.y), gx: iv2.growth[0].xRaw, gy: iv2.growth[0].yRaw},
  ck: {fx: String(ck.feeX), fy: String(ck.feeY)}
}));
"""
        )

        b_base, b_var, b_tot, _, _ = fee_rate_from_state(
            {
                "static": {
                    "base_factor": "10000",
                    "base_fee_power_factor": "0",
                    "variable_fee_control": "40000",
                    "protocol_share": "500",
                },
                "variable": {"volatility_accumulator": "120"},
            },
            100,
        )
        self.assertEqual(str(b_base), js_out["feeRate"]["base"])
        self.assertEqual(str(b_var), js_out["feeRate"]["variable"])
        self.assertEqual(str(b_tot), js_out["feeRate"]["total"])
        self.assertEqual(str(scaled_float(0.123456789, 9)), js_out["sf1"])
        self.assertEqual(str(scaled_float(0.002, 9, ceil=True)), js_out["sf2"])

        q = 1 << 64
        b0 = BinState(-1, 0, 25_000_000_000, q // 1000, 500 * q, 10 * q, 20 * q, 2)
        b1 = BinState(-1, 0, 26_000_000_000, q // 1000, 520 * q, 13 * q, 27 * q, 2)
        alloc = proportional_share(b0, 0, 1_500_000_000, 0)
        self.assertEqual(str(alloc.share_raw), js_out["shareAlloc"]["shareRaw"])
        self.assertEqual(str(alloc.opening_principal_y_raw), js_out["shareAlloc"]["openingPrincipalYRaw"])
        self.assertEqual(str(alloc.rounding_dust_y_raw), js_out["shareAlloc"]["roundingDustYRaw"])

        px, py = principal_for_shares({-1: b1}, [(-1, alloc.share_raw)])
        self.assertEqual(str(px), js_out["princ"]["x"])
        self.assertEqual(str(py), js_out["princ"]["y"])

        fx1, fy1, g1 = interval_fees({-1: b0}, {-1: b1}, [(-1, alloc.share_raw)], None)
        self.assertEqual(str(fx1), js_out["iv1"]["fx"])
        self.assertEqual(str(fy1), js_out["iv1"]["fy"])
        self.assertEqual(str(g1[-1][0]), js_out["iv1"]["gx"])
        self.assertEqual(str(g1[-1][1]), js_out["iv1"]["gy"])

        fx2, fy2, g2 = interval_fees({-1: b0}, {-1: b1}, [(-1, alloc.share_raw)], g1)
        self.assertEqual(str(fx2), js_out["iv2"]["fx"])
        self.assertEqual(str(fy2), js_out["iv2"]["fy"])
        self.assertEqual(str(g2[-1][0]), js_out["iv2"]["gx"])
        self.assertEqual(str(g2[-1][1]), js_out["iv2"]["gy"])

        ckx, cky = checkpoint_fees(alloc.share_raw, 3 * q + 12345, 0)
        self.assertEqual(str(ckx), js_out["ck"]["fx"])
        self.assertEqual(str(cky), js_out["ck"]["fy"])

    def test_strategy_engine_float_and_decision_parity(self) -> None:
        js_out = _run_node(
            """
import {Engine as E} from './research/engine.mjs';
const c = E.config({binStepBps: 100, anchorPrice: 0.001, feeBps: 80, protocolShare: 0.05});
const req = {entry: 'holding', pool: 'TEST_POOL', meme: 5000, sol: 5, initialPrice: 0.001, goal: 'balanced', allowDispose: false};
const s = E.newState(req, c);
const prices = [0.001, 0.00101, 0.00099, 0.00101, 0.001];
for (let i = 0; i < prices.length; i++) {
  const t = 1000 + i * 15;
  const p = prices[i];
  E.event(s, c, {
    type: 'MARKET',
    id: 'm' + i,
    t,
    pool: 'TEST_POOL',
    references: [],
    paperTargetMode: true,
    targetReference: {pool: 'TEST_POOL', price: p, depth: 30, basis: 'TARGET_BIN_SNAPSHOT', observedAt: t, availableAt: t},
    exitDepth: 30,
    tokenSafe: null,
    holderShare: null,
    holderOutflow: null,
    buyImbalance: 0.1,
    flowSol: 12,
    flowWindowSeconds: 240
  });
}
const bins = [];
for (let b = -10; b <= 10; b++) bins.push({id: b, externalLiquiditySol: 40});
E.event(s, c, {type: 'POOL_STATE', id: 'ps0', t: 1060, bins});
const g = E.classify(s, c);
const r = E.risk(s, c, s.market.ref.price);
const cap = E.bidCap(s, c, s.market.ref.price, E.planBins(c, s.market.ref.price, 1, 0, {shape: 'bid_ask', width: 4, alphaBid: 0.5, alphaAsk: 0.5}));
const w = E.weights(4, 'asymmetric' === 'asymmetric' ? 'hybrid' : 'spot', 0.75, -1);
const dec = E.decide(s, c, 'adaptive');
console.log(JSON.stringify({
  regime: g.regime,
  trend: g.features.trend,
  vol: g.features.volatility,
  eff: g.features.efficiency,
  cap,
  weights: w,
  decision: {
    actionType: dec.action.type,
    label: dec.action.label ?? null,
    spec: dec.action.spec ?? null,
    reason: dec.reason,
    utility: dec.selected?.utility ?? null,
    cvar: dec.selected?.cvar ?? null,
    expectedAlpha: dec.selected?.expectedAlpha ?? null,
    feasibleCount: dec.candidates.filter(x => x.feasible).length
  }
}));
"""
        )

        c = config({"binStepBps": 100, "anchorPrice": 0.001, "feeBps": 80, "protocolShare": 0.05})
        req = {"entry": "holding", "pool": "TEST_POOL", "meme": 5000.0, "sol": 5.0, "initialPrice": 0.001, "goal": "balanced", "allowDispose": False}
        s = new_state(req, c)
        prices = [0.001, 0.00101, 0.00099, 0.00101, 0.001]
        for i, p in enumerate(prices):
            t = 1000 + i * 15
            mkt = {
                "type": "MARKET",
                "id": f"m{i}",
                "t": t,
                "pool": "TEST_POOL",
                "references": [],
                "paperTargetMode": True,
                "targetReference": {"pool": "TEST_POOL", "price": p, "depth": 30.0, "basis": "TARGET_BIN_SNAPSHOT", "observedAt": t, "availableAt": t},
                "exitDepth": 30.0,
                "tokenSafe": None,
                "holderShare": None,
                "holderOutflow": None,
                "buyImbalance": 0.1,
                "flowSol": 12.0,
                "flowWindowSeconds": 240,
            }
            ref = reference(mkt, c)
            s["market"] = {**mkt, "ref": ref}
            s["history"].append(s["market"])
            s["lastTime"] = t
        s["poolBins"] = {b: 40.0 for b in range(-10, 11)}

        g = classify(s, c)
        self.assertEqual(g["regime"], js_out["regime"])
        self.assertAlmostEqual(g["features"]["trend"], js_out["trend"], places=12)
        self.assertAlmostEqual(g["features"]["volatility"], js_out["vol"], places=12)
        self.assertAlmostEqual(g["features"]["efficiency"], js_out["eff"], places=12)

        cap = bid_cap(s, c, s["market"]["ref"]["price"], plan_bins(c, s["market"]["ref"]["price"], 1.0, 0.0, {"shape": "bid_ask", "width": 4, "alphaBid": 0.5, "alphaAsk": 0.5}))
        self.assertAlmostEqual(cap, js_out["cap"], places=12)

        w = weights(4, "hybrid", 0.75, -1.0)
        for a, b in zip(w, js_out["weights"]):
            self.assertAlmostEqual(a, b, places=12)

        dec = decide(s, c, "adaptive")
        self.assertEqual(dec["action"]["type"], js_out["decision"]["actionType"])
        self.assertEqual(dec["action"].get("label"), js_out["decision"]["label"])
        self.assertEqual(dec["reason"], js_out["decision"]["reason"])
        self.assertEqual(sum(1 for x in dec["candidates"] if x.get("feasible")), js_out["decision"]["feasibleCount"])
        if dec.get("selected"):
            self.assertAlmostEqual(dec["selected"]["utility"], js_out["decision"]["utility"], places=9)
            self.assertAlmostEqual(dec["selected"]["cvar"], js_out["decision"]["cvar"], places=9)
            self.assertAlmostEqual(dec["selected"]["expectedAlpha"], js_out["decision"]["expectedAlpha"], places=9)



    def test_reduce_preserves_accrued_fees_and_is_atomic(self) -> None:
        from a100_research.ledger import LedgerError, PaperLedger
        q = 1 << 64
        b0 = BinState(-1, 0, 25_000_000_000, q // 1000, 500 * q, 10 * q, 20 * q, 2)
        b1 = BinState(-1, 0, 25_000_000_000, q // 1000, 500 * q, 10 * q, 30 * q, 2)
        b2 = BinState(-1, 0, 25_000_000_000, q // 1000, 500 * q, 10 * q, 40 * q, 2)
        ledger = PaperLedger(
            decimals_x=6, decimals_y=9,
            wallet_x_raw=0, wallet_y_raw=10_000_000_000,
            baseline_x_raw=0, baseline_y_raw=10_000_000_000,
            initial_nav_y=10.0,
        )
        ledger.apply_action(
            "OPEN", {-1: b0}, 0, q // 1000, 1000, 0.002, 1.0, 0.1, 8, 30.0,
            planned_bins=[{"id": -1, "x": 0.0, "y": 1.5}],
        )
        ledger.update_on_snapshot({-1: b0}, {-1: b1})
        fee_before_reduce = ledger.pending_fee_y_raw
        self.assertGreater(fee_before_reduce, 0)
        # Failed REDUCE (unfunded cost or invalid fraction) must NOT deduct operation cost or mutate shares/principals
        wallet_before_fail = ledger.wallet_y_raw
        cost_before_fail = ledger.cost_y_raw
        shares_before_fail = list(ledger.shares)
        with self.assertRaises(LedgerError):
            ledger.apply_action("REDUCE", {-1: b1}, 0, q // 1000, 1010, 1000.0, 1.0, 0.1, 8, 30.0, reduce_fraction=0.5)
        with self.assertRaises(LedgerError):
            ledger.apply_action("REDUCE", {-1: b1}, 0, q // 1000, 1010, 0.002, 1.0, 0.1, 8, 30.0, reduce_fraction=0.0)
        self.assertEqual(ledger.wallet_y_raw, wallet_before_fail)
        self.assertEqual(ledger.cost_y_raw, cost_before_fail)
        self.assertEqual(ledger.shares, shares_before_fail)
        # Successful REDUCE must preserve fee_before_reduce and add new fees on next snapshot
        ledger.apply_action("REDUCE", {-1: b1}, 0, q // 1000, 1020, 0.002, 1.0, 0.1, 8, 30.0, reduce_fraction=0.5)
        self.assertEqual(ledger.fee_carry_y_raw, fee_before_reduce)
        ledger.update_on_snapshot({-1: b1}, {-1: b2})
        self.assertGreater(ledger.pending_fee_y_raw, fee_before_reduce)

    def test_zero_score_verdict_not_treated_as_negative_infinity(self) -> None:
        from types import SimpleNamespace
        from a100_research.diagnostics import classify_feasibility_verdict
        ds = SimpleNamespace(pool="TEST_POOL", audit={"snapshotCount": 200, "estimatedCoverageRatio": 0.95})
        seg = SimpleNamespace(snapshots=[1, 2, 3])
        sweep_out = {
            "incumbent": {"row": {
                "validation": {"netAlphaPct": 0.0, "score": 0.0, "riskBreaches": 0},
                "test": {"netAlphaPct": 0.0, "score": 0.0, "riskBreaches": 0, "activeLpPct": 0.0},
            }},
            "challenger": {"row": {
                "validation": {"netAlphaPct": 0.05, "score": -0.5, "riskBreaches": 0},
                "test": {"netAlphaPct": 0.05, "score": -0.5, "riskBreaches": 0},
            }},
            "staticControls": {
                m: {"validation": {"score": 0.0 if m == "no_lp" else -1.0}, "test": {"score": 0.0 if m == "no_lp" else -1.0}}
                for m in ("no_lp", "spot", "curve", "bid_ask")
            },
        }
        diag = {
            "oracle": {"available": True, "staticOracleAlphaPct": 0.5, "dynamicOracleAlphaPct": 1.0},
            "o01PathModel": {"empiricalGainPct": 0.0},
            "o02RegimeDetection": {"regimeSwitches": 0},
            "o03O05FeeForecast": {"biasRatio": 0.0},
            "o04O06ActionsAndRejections": {"topRejectionReasons": {}},
            "o07SwapMarkout": {"lpBidMeanMarkoutBps": 0.0, "lpAskMeanMarkoutBps": 0.0},
        }
        verdict = classify_feasibility_verdict(ds, [seg], [seg], [seg], sweep_out, diag)
        self.assertEqual(verdict["verdictCode"], "ALGORITHM_BOTTLENECK")

    def test_active_bin_proportional_adaptation(self) -> None:
        c = config({"binStepBps": 100, "anchorPrice": 1.0})
        bins = plan_bins(c, 1.0, 10.0, 10.0, {"shape": "curve", "width": 4, "active": 0.2}, active_bin_ratio=0.75)
        mid_bin = next(b for b in bins if b["id"] == 0)
        ratio = mid_bin["y"] / (mid_bin["x"] * 1.0 + mid_bin["y"])
        self.assertAlmostEqual(ratio, 0.75, places=9)
        self.assertAlmostEqual(sum(b["x"] for b in bins), 10.0, places=9)
        self.assertAlmostEqual(sum(b["y"] for b in bins), 10.0, places=9)


    def test_active_open_alpha_cvar_and_corroborated_reference_parity(self) -> None:
        from a100_research.engine import reference_uncertainty

        js_out = _run_node(
            """
import {Engine as E} from './research/engine.mjs';
const c = E.config({binStepBps: 100, anchorPrice: 0.0001, feeBps: 100, forecastHorizonSeconds: 1800, executionDelaySeconds: 0});
const req = {entry: 'holding', pool: 'DEMO_POOL', meme: 50000, sol: 5, initialPrice: 0.0001, goal: 'balanced', allowDispose: false};
const s = E.newState(req, c);
const prices = [0.0001, 0.000101, 0.000099, 0.000101, 0.0001];
for (let i = 0; i < prices.length; i++) {
  const t = i * 60;
  const p = prices[i];
  E.event(s, c, {
    type: 'MARKET',
    id: 'm' + i,
    t,
    pool: 'DEMO_POOL',
    references: [
      {pool: 'REF_A', price: p * 1.002, depth: 40, observedAt: t, availableAt: t},
      {pool: 'REF_B', price: p * 0.999, depth: 40, observedAt: t, availableAt: t}
    ],
    paperTargetMode: true,
    targetReference: {pool: 'DEMO_POOL', price: p, depth: 30, basis: 'TARGET_BIN_SNAPSHOT', observedAt: t, availableAt: t},
    exitDepth: 30,
    tokenSafe: true,
    holderShare: 0.25,
    holderOutflow: 0.01,
    buyImbalance: 0.05,
    flowSol: 150,
    flowWindowSeconds: 240
  });
}
const bins = [];
for (let b = -20; b <= 20; b++) bins.push({id: b, externalLiquiditySol: 80});
E.event(s, c, {type: 'POOL_STATE', id: 'ps', t: 240, bins});
const unc = E.referenceUncertainty(s, c);
const dec = E.decide(s, c, 'adaptive');
console.log(JSON.stringify({
  refBasis: s.market.ref.basis,
  refConfidence: s.market.ref.confidence,
  unc,
  actionType: dec.action.type,
  label: dec.action.label,
  utility: dec.selected.utility,
  alphaCvar: dec.selected.alphaCvar,
  cvar: dec.selected.cvar,
  baseAlphaCvar: dec.candidates[0].alphaCvar
}));
"""
        )

        c = config({"binStepBps": 100, "anchorPrice": 0.0001, "feeBps": 100, "forecastHorizonSeconds": 1800, "executionDelaySeconds": 0})
        req = {"entry": "holding", "pool": "DEMO_POOL", "meme": 50000.0, "sol": 5.0, "initialPrice": 0.0001, "goal": "balanced", "allowDispose": False}
        s = new_state(req, c)
        for i, p in enumerate([0.0001, 0.000101, 0.000099, 0.000101, 0.0001]):
            t = i * 60
            mkt = {
                "type": "MARKET",
                "id": f"m{i}",
                "t": t,
                "pool": "DEMO_POOL",
                "references": [
                    {"pool": "REF_A", "price": p * 1.002, "depth": 40.0, "observedAt": t, "availableAt": t},
                    {"pool": "REF_B", "price": p * 0.999, "depth": 40.0, "observedAt": t, "availableAt": t},
                ],
                "paperTargetMode": True,
                "targetReference": {"pool": "DEMO_POOL", "price": p, "depth": 30.0, "basis": "TARGET_BIN_SNAPSHOT", "observedAt": t, "availableAt": t},
                "exitDepth": 30.0,
                "tokenSafe": True,
                "holderShare": 0.25,
                "holderOutflow": 0.01,
                "buyImbalance": 0.05,
                "flowSol": 150.0,
                "flowWindowSeconds": 240,
            }
            ref = reference(mkt, c)
            s["market"] = {**mkt, "ref": ref}
            s["history"].append(s["market"])
            s["lastTime"] = t
        s["poolBins"] = {b: 80.0 for b in range(-20, 21)}
        unc = reference_uncertainty(s, c)
        dec = decide(s, c, "adaptive")

        self.assertEqual(s["market"]["ref"]["basis"], "TARGET_CORROBORATED_MULTI")
        self.assertEqual(s["market"]["ref"]["basis"], js_out["refBasis"])
        self.assertEqual(s["market"]["ref"]["confidence"], js_out["refConfidence"])
        self.assertAlmostEqual(unc, js_out["unc"], places=12)
        self.assertEqual(dec["action"]["type"], "OPEN")
        self.assertEqual(dec["action"]["type"], js_out["actionType"])
        self.assertEqual(dec["action"]["label"], js_out["label"])
        self.assertEqual(dec["candidates"][0]["alphaCvar"], 0.0)
        self.assertAlmostEqual(dec["selected"]["utility"], js_out["utility"], places=9)
        self.assertAlmostEqual(dec["selected"]["alphaCvar"], js_out["alphaCvar"], places=9)
        self.assertAlmostEqual(dec["selected"]["cvar"], js_out["cvar"], places=9)

    def test_gpu_sweep_validation_gate_blocks_overfit_train_challenger(self) -> None:
        from unittest.mock import patch
        from a100_research import gpu_sweep

        fake_screen = [
            {"configId": 0, "isIncumbent": True, "overrides": {}, "screenTrainAlphaPct": 0.0, "screenTrainMaxDrawdownPct": 0.0, "screenTrainFeesY": 0.0, "screenTrainRebalances": 0, "screenTrainActiveLpPct": 0.0, "screenScore": 0.0},
            {"configId": 1, "isIncumbent": False, "overrides": {"lambda": 0.1}, "screenTrainAlphaPct": 1.0, "screenTrainMaxDrawdownPct": 0.1, "screenTrainFeesY": 0.1, "screenTrainRebalances": 1, "screenTrainActiveLpPct": 50.0, "screenScore": 0.95},
        ]

        def fake_replay(segs, ov, mode, initial_quote_y=10.0, entry="holding", record_steps=False):
            if mode != "adaptive":
                return {"mode": mode, "segmentCount": 1, "netAlphaPct": 0.0, "score": 0.0, "riskBreaches": 0, "replays": []}
            is_ch = bool(ov)
            tag = segs[0] if segs else "none"
            if tag == "train":
                return {"mode": mode, "segmentCount": 1, "netAlphaPct": 0.5 if is_ch else 0.0, "score": 0.5 if is_ch else 0.0, "riskBreaches": 0, "replays": []}
            if tag == "val":
                # Challenger overfits train and underperforms incumbent on validation!
                return {"mode": mode, "segmentCount": 1, "netAlphaPct": -0.2 if is_ch else 0.1, "score": -0.2 if is_ch else 0.1, "riskBreaches": 0, "replays": []}
            if is_ch:
                raise AssertionError("Frozen Test must NOT be evaluated on a challenger rejected by Validation!")
            return {"mode": mode, "segmentCount": 1, "netAlphaPct": 0.05, "score": 0.05, "riskBreaches": 0, "replays": []}

        with patch.object(gpu_sweep, "generate_parameter_grid", return_value=[{}, {"lambda": 0.1}]), patch.object(
            gpu_sweep, "screen_configs_gpu", return_value=fake_screen
        ), patch.object(gpu_sweep, "replay_split_exact", side_effect=fake_replay):
            out = gpu_sweep.run_gpu_sweep(["train"], ["val"], ["test"], device_request="cpu", max_configs=2, top_k=1)
            self.assertIsNone(out["challenger"])
            self.assertIsNone(out["verifiedRows"][1]["test"])

    def test_o04_active_bin_dust_fallback_and_share_cap_spillover(self) -> None:
        from a100_research.engine import deploy, price
        from a100_research.ledger import map_human_bins_to_shares, scaled_float
        from a100_research.warehouse import BinState

        # Reproduce real 9ToMYnmE dust-residue active bin (x=52, y=871M) + thin adjacent bin
        c = config({"binStepBps": 20, "anchorPrice": 1.0, "maxBinShare": 0.1, "minSolReserve": 1.0})
        bins = plan_bins(
            c,
            1.0,
            4.0,
            4.0,
            {"shape": "curve", "width": 4, "active": 0.2},
            active_bin_ratio=0.9999999,
            active_bin_raw={"xRaw": 52, "yRaw": 871019488, "decimalsX": 6, "decimalsY": 6},
            active_bin_allowed=True,
        )
        # Active bin cannot accept proportional integer deposit -> cleanly spilled to adjacent one-sided bins
        self.assertFalse(any(b["id"] == 0 for b in bins))
        self.assertAlmostEqual(sum(b["x"] for b in bins), 4.0, places=9)
        self.assertAlmostEqual(sum(b["y"] for b in bins), 4.0, places=9)

        # Reproduce thin adjacent bin (ext=10, 10% cap=1.0) overflowing into deeper neighbors
        s = new_state({"entry": "holding", "pool": "THIN", "meme": 5.0, "sol": 5.0, "initialPrice": 1.0}, c)
        s["market"] = {"paperTargetMode": True, "activeBinRatio": None, "activeBinAllowed": False, "ref": {"valid": True, "price": 1.0, "depth": 100.0, "expiresAt": 9999}}
        s["poolBins"] = {-4: 100.0, -3: 100.0, -2: 100.0, -1: 10.0, 1: 10.0, 2: 100.0, 3: 100.0, 4: 100.0}
        deploy(s, c, 1.0, {"shape": "curve", "width": 4, "bidFraction": 0.8, "askFraction": 0.8, "active": 0.2})
        # Every deployed bin must strictly respect 10% share limit against external liquidity
        for b in s["bins"]:
            ext = s["poolBins"][b["id"]]
            self.assertLessEqual(b["liquidity"] / (ext + b["liquidity"]), 0.10)
        # And verify exact integer mapping succeeds without PAPER_SHARE_LIMIT_OR_DUST
        bmap = {}
        for bid, ext in s["poolBins"].items():
            px = price(c, bid)
            bmap[bid] = BinState(
                bin_id=bid,
                amount_x_raw=scaled_float(ext / px, 6) if bid > 0 else 0,
                amount_y_raw=scaled_float(ext, 6) if bid < 0 else 0,
                price_q64_raw=int(px * (1 << 64)),
                liquidity_supply_raw=10**18,
                fee_x_per_token_raw=0,
                fee_y_per_token_raw=0,
                array_version=2,
            )
        allocs = map_human_bins_to_shares(bmap, 0, s["bins"], 6, 6, scaled_float(5.0, 6), scaled_float(5.0, 6), 1.0, 0.002, 0.1)
        self.assertEqual(len(allocs), len(s["bins"]))

    def test_o03_multi_turn_churn_forecast_scales_with_horizon(self) -> None:
        from a100_research.engine import evaluate, event, forecast

        fees = []
        for hor in (480, 3600):
            c = config({"binStepBps": 20, "anchorPrice": 1.0, "feeBps": 20, "forecastHorizonSeconds": hor, "executionDelaySeconds": 0})
            s = new_state({"entry": "holding", "pool": "CHURN", "meme": 5.0, "sol": 5.0, "initialPrice": 1.0}, c)
            for i in range(5):
                t = i * 60
                event(s, c, {
                    "type": "MARKET", "id": f"m{i}", "t": t, "pool": "CHURN", "references": [],
                    "paperTargetMode": True,
                    "targetReference": {"pool": "CHURN", "price": 1.0, "depth": 500.0, "basis": "TARGET_BIN_SNAPSHOT", "observedAt": t, "availableAt": t},
                    "exitDepth": 500.0, "flowSol": 1000.0, "flowWindowSeconds": 240,
                    "tokenSafe": None, "holderShare": None, "holderOutflow": None, "buyImbalance": 0.0,
                })
            s["poolBins"] = {b: 50.0 for b in range(-12, 13)}
            sc = forecast(s, c)
            ev = evaluate(s, c, {"type": "OPEN", "spec": {"shape": "spot", "width": 4, "bidFraction": 0.5, "askFraction": 0.5, "active": 0.0}}, sc)
            self.assertTrue(ev["feasible"])
            fees.append(ev["expectedFee"])
        # Longer horizon must yield strictly higher predicted fees instead of flatlining at 1x bin turnover
        self.assertGreater(fees[1], fees[0] * 2.0)

    def test_p0_bleed_downtrend_exit_and_p1_narrow_step_entry_parity(self) -> None:
        js_out = _run_node(
            """
import {Engine as E} from './research/engine.mjs';

// 1. Narrow-step (binStep=20) steady range pool: opens cleanly with extended 2400s horizon & scaled hurdle
const c20 = E.config({binStepBps: 20, anchorPrice: 1.0, feeBps: 20, protocolShare: 0.05});
const s20 = E.newState({entry: 'holding', pool: 'STEADY_20', meme: 5, sol: 5, initialPrice: 1.0}, c20);
const p20 = [1.0, 1.0005, 0.9998, 1.0003, 1.0];
for (let i = 0; i < p20.length; i++) {
  const t = 1000 + i * 15;
  E.event(s20, c20, {
    type: 'MARKET', id: 's' + i, t, pool: 'STEADY_20', references: [], paperTargetMode: true,
    targetReference: {pool: 'STEADY_20', price: p20[i], depth: 120, basis: 'TARGET_BIN_SNAPSHOT', observedAt: t, availableAt: t},
    exitDepth: 120, flowSol: 80, flowWindowSeconds: 240, buyImbalance: 0.0
  });
}
const bins20 = [];
for (let b = -12; b <= 12; b++) bins20.push({id: b, externalLiquiditySol: 150});
E.event(s20, c20, {type: 'POOL_STATE', id: 'ps20', t: 1060, bins: bins20});
const d20 = E.decide(s20, c20, 'adaptive');

// 2. Downtrend exposed-Bid rescue when open
const c100 = E.config({binStepBps: 100, anchorPrice: 1.0, feeBps: 100, cooldownSeconds: 600});
const sDt = E.newState({entry: 'holding', pool: 'DT_POOL', meme: 5, sol: 5, initialPrice: 1.0}, c100);
sDt.bins = [{id: -1, x: 0, y: 2.5, liquidity: 2.5}, {id: 1, x: 2.0, y: 0, liquidity: 2.02}];
sDt.wallet = {x: 3.0, y: 2.5};
sDt.status = 'OPEN';
sDt.lastActionTime = 1000;
sDt.lastRegime = 'DOWNTREND';
const pDt = [1.0, 0.992, 0.984, 0.976, 0.968];
for (let i = 0; i < pDt.length; i++) {
  const t = 1015 + i * 15;
  E.event(sDt, c100, {
    type: 'MARKET', id: 'd' + i, t, pool: 'DT_POOL', references: [], paperTargetMode: true,
    targetReference: {pool: 'DT_POOL', price: pDt[i], depth: 80, basis: 'TARGET_BIN_SNAPSHOT', observedAt: t, availableAt: t},
    exitDepth: 80, flowSol: 8, flowWindowSeconds: 240, buyImbalance: -0.3
  });
}
const binsDt = [];
for (let b = -12; b <= 12; b++) binsDt.push({id: b, externalLiquiditySol: 80});
E.event(sDt, c100, {type: 'POOL_STATE', id: 'psDt', t: 1075, bins: binsDt});
const dDt = E.decide(sDt, c100, 'adaptive');

// 3. 30-minute rolling peak slow-bleed stress (-9% over 20 minutes without single-step shock)
const sBl = E.newState({entry: 'holding', pool: 'BLEED_POOL', meme: 5, sol: 5, initialPrice: 1.0}, c100);
for (let i = 0; i <= 20; i++) {
  const t = 2000 + i * 60;
  const px = Math.exp(-0.0046 * i); // ~ -8.8% over 20 min, tiny -0.46% per minute
  E.event(sBl, c100, {
    type: 'MARKET', id: 'b' + i, t, pool: 'BLEED_POOL', references: [], paperTargetMode: true,
    targetReference: {pool: 'BLEED_POOL', price: px, depth: 80, basis: 'TARGET_BIN_SNAPSHOT', observedAt: t, availableAt: t},
    exitDepth: 80, flowSol: 8, flowWindowSeconds: 240, buyImbalance: -0.1
  });
}
const gBl = E.classify(sBl, c100);

console.log(JSON.stringify({
  d20: {type: d20.action.type, utility: d20.selected.utility},
  dDt: {type: dDt.action.type, reason: dDt.reason},
  gBl: {regime: gBl.regime, flags: gBl.flags}
}));
"""
        )

        from a100_research.engine import event as py_event

        c20 = config({"binStepBps": 20, "anchorPrice": 1.0, "feeBps": 20, "protocolShare": 0.05})
        s20 = new_state({"entry": "holding", "pool": "STEADY_20", "meme": 5.0, "sol": 5.0, "initialPrice": 1.0}, c20)
        for i, px in enumerate([1.0, 1.0005, 0.9998, 1.0003, 1.0]):
            t = 1000 + i * 15
            py_event(s20, c20, {
                "type": "MARKET", "id": f"s{i}", "t": t, "pool": "STEADY_20", "references": [], "paperTargetMode": True,
                "targetReference": {"pool": "STEADY_20", "price": px, "depth": 120.0, "basis": "TARGET_BIN_SNAPSHOT", "observedAt": t, "availableAt": t},
                "exitDepth": 120.0, "flowSol": 80.0, "flowWindowSeconds": 240, "buyImbalance": 0.0,
            })
        s20["poolBins"] = {b: 150.0 for b in range(-12, 13)}
        d20 = decide(s20, c20, "adaptive")
        self.assertEqual(d20["action"]["type"], "OPEN")
        self.assertEqual(d20["action"]["type"], js_out["d20"]["type"])
        self.assertAlmostEqual(d20["selected"]["utility"], js_out["d20"]["utility"], places=9)

        c100 = config({"binStepBps": 100, "anchorPrice": 1.0, "feeBps": 100, "cooldownSeconds": 600})
        s_dt = new_state({"entry": "holding", "pool": "DT_POOL", "meme": 5.0, "sol": 5.0, "initialPrice": 1.0}, c100)
        s_dt["bins"] = [{"id": -1, "x": 0.0, "y": 2.5, "liquidity": 2.5}, {"id": 1, "x": 2.0, "y": 0.0, "liquidity": 2.02}]
        s_dt["wallet"] = {"x": 3.0, "y": 2.5}
        s_dt["status"] = "OPEN"
        s_dt["lastActionTime"] = 1000
        s_dt["lastRegime"] = "DOWNTREND"
        for i, px in enumerate([1.0, 0.992, 0.984, 0.976, 0.968]):
            t = 1015 + i * 15
            py_event(s_dt, c100, {
                "type": "MARKET", "id": f"d{i}", "t": t, "pool": "DT_POOL", "references": [], "paperTargetMode": True,
                "targetReference": {"pool": "DT_POOL", "price": px, "depth": 80.0, "basis": "TARGET_BIN_SNAPSHOT", "observedAt": t, "availableAt": t},
                "exitDepth": 80.0, "flowSol": 8.0, "flowWindowSeconds": 240, "buyImbalance": -0.3,
            })
        s_dt["poolBins"] = {b: 80.0 for b in range(-12, 13)}
        d_dt = decide(s_dt, c100, "adaptive")
        self.assertEqual(d_dt["action"]["type"], "REMOVE_AND_HOLD")
        self.assertIn(d_dt["reason"], ("DOWNTREND_BID_PROTECTION", "MAX_FEASIBLE_UTILITY"))
        self.assertEqual(d_dt["action"]["type"], js_out["dDt"]["type"])
        self.assertEqual(d_dt["reason"], js_out["dDt"]["reason"])

        import math
        s_bl = new_state({"entry": "holding", "pool": "BLEED_POOL", "meme": 5.0, "sol": 5.0, "initialPrice": 1.0}, c100)
        for i in range(21):
            t = 2000 + i * 60
            px = math.exp(-0.0046 * i)
            py_event(s_bl, c100, {
                "type": "MARKET", "id": f"b{i}", "t": t, "pool": "BLEED_POOL", "references": [], "paperTargetMode": True,
                "targetReference": {"pool": "BLEED_POOL", "price": px, "depth": 80.0, "basis": "TARGET_BIN_SNAPSHOT", "observedAt": t, "availableAt": t},
                "exitDepth": 80.0, "flowSol": 8.0, "flowWindowSeconds": 240, "buyImbalance": -0.1,
            })
        g_bl = classify(s_bl, c100)
        self.assertEqual(g_bl["regime"], "STRESS")
        self.assertIn("SLOW_BLEED_STRESS", g_bl["flags"])
        self.assertEqual(g_bl["regime"], js_out["gBl"]["regime"])
        self.assertEqual(g_bl["flags"], js_out["gBl"]["flags"])

    def test_exact_human_03_and_snap_gt_2p53_three_way_parity(self) -> None:
        from a100_research._c_kernel import AVAILABLE as C_AVAIL, evaluate_plans_c
        from a100_research.engine import (
            _exact_human,
            _get_price_lut,
            _snap_active_bin_integer,
            _weights_tuple,
            market_admission,
        )

        x_big = (1 << 53) + 1
        y_big = 12345678901234567
        js_out = _run_node(
            f"""
import {{exactHuman, snapActiveBinInteger, scaledFloatBigInt}} from './research/engine/liquidity.mjs';
const h03 = exactHuman(300000n, 6);
const s03 = snapActiveBinInteger(0.3, 0.3, {{xRaw: '30000000', yRaw: '30000000', decimalsX: 6, decimalsY: 6}});
const sBig = snapActiveBinInteger(0.01, 0.01, {{xRaw: '{x_big}', yRaw: '{y_big}', decimalsX: 18, decimalsY: 18}});
console.log(JSON.stringify({{
  h03,
  sf03: String(scaledFloatBigInt(h03, 6)),
  s03,
  sBig
}}));
"""
        )
        py_h03 = _exact_human(300000, 6)
        self.assertEqual(py_h03, js_out["h03"])
        self.assertEqual(str(scaled_float(py_h03, 6)), js_out["sf03"])

        py_s03 = _snap_active_bin_integer(0.3, 0.3, {"xRaw": 30000000, "yRaw": 30000000, "decimalsX": 6, "decimalsY": 6})
        self.assertEqual(list(py_s03), js_out["s03"])

        py_sbig = _snap_active_bin_integer(0.01, 0.01, {"xRaw": x_big, "yRaw": y_big, "decimalsX": 18, "decimalsY": 18})
        self.assertEqual(list(py_sbig), js_out["sBig"])
        rx, ry = scaled_float(py_sbig[0], 18), scaled_float(py_sbig[1], 18)
        self.assertGreater(rx, 0)
        self.assertGreater(ry, 0)
        self.assertLessEqual(abs(rx * y_big - ry * x_big), max(x_big, y_big))

        q = 1 << 64
        b_active = BinState(0, 30_000_000, 30_000_000, q, 1000 * q, 0, 0, 2)
        alloc = proportional_share(b_active, scaled_float(py_s03[0], 6), scaled_float(py_s03[1], 6), 0)
        self.assertGreater(alloc.share_raw, 0)

        if C_AVAIL:
            c = config({
                "binStepBps": 100, "anchorPrice": 1.0, "operationCostSol": 0.0,
                "minSolReserve": 0.0, "executionDelaySeconds": 0,
                "maxInventoryRatio": 1.0, "maxLossSol": 100.0,
            })
            s = new_state({"entry": "holding", "pool": "PARITY", "meme": 0.3, "sol": 0.3, "initialPrice": 1.0}, c)
            s["market"] = {
                "t": 1000,
                "paperTargetMode": True,
                "exitDepth": 100.0,
                "activeBinAllowed": True,
                "activeBinRaw": {"xRaw": 30_000_000, "yRaw": 30_000_000, "decimalsX": 6, "decimalsY": 6},
                "ref": {"valid": True, "price": 1.0, "depth": 100.0, "expiresAt": 2000},
            }
            s["lastTime"] = 1000
            g = {"regime": "HEALTHY_RANGE", "flags": [], "features": {"volatility": 0.02}}
            sc = [{"name": "flat", "weight": 1.0, "_compiled": [(0, 1060, 1.0, True, 1180, {}, {})]}]
            plan = {"type": "OPEN", "spec": {"shape": "spot", "width": 2, "bidFraction": 1.0, "askFraction": 1.0, "active": 1.0}}
            res = evaluate_plans_c(
                s, c, [plan], sc, g, None,
                lut=_get_price_lut(c), weights_fn=_weights_tuple,
                fallback_eval_fn=evaluate, classify_fn=classify, market_admission_fn=market_admission,
            )
            self.assertIsNotNone(res)
            self.assertTrue(res[0]["feasible"], msg=res[0])
            c_mid = next(b for b in res[0]["allocation"] if b["id"] == 0)
            self.assertEqual(c_mid["x"], py_s03[0])
            self.assertEqual(c_mid["y"], py_s03[1])

    def test_p0_6_double_rounding_gt_2p53_exact_human_and_snap_three_way_parity(self) -> None:
        from a100_research._c_kernel import AVAILABLE as C_AVAIL, evaluate_plans_c
        from a100_research.engine import (
            _exact_human,
            _get_price_lut,
            _snap_active_bin_integer,
            _weights_tuple,
            market_admission,
        )

        probes = [
            (90071992547409911, 1),
            (14073748835532797, 2),
            (28147497671065594, 2),
            (10995116277759993, 4),
            (87960930222079991, 4),
            (85899345919999991, 7),
            (83886079999999991, 10),
            (11258999068426231, 1),
        ]
        js_out = _run_node(
            f"""
import {{exactHuman, snapActiveBinInteger, scaledFloatBigInt}} from './research/engine/liquidity.mjs';
const probes = {json.dumps([[str(r), d] for r, d in probes])};
const eh = probes.map(([r, d]) => exactHuman(BigInt(r), d));
const snapReject = snapActiveBinInteger(9007199254740992.0, 9007199254740992.0, {{
  xRaw: '90071992547409911', yRaw: '90071992547409920', decimalsX: 1, decimalsY: 1
}});
const snapMatch = snapActiveBinInteger(9007199254740992.0, 90071992547409920.0, {{
  xRaw: '90071992547409919', yRaw: '900719925474099200', decimalsX: 1, decimalsY: 1
}});
console.log(JSON.stringify({{eh, snapReject, snapMatch}}));
"""
        )
        for (r, dec), jv in zip(probes, js_out["eh"]):
            pv = _exact_human(r, dec)
            self.assertEqual(pv, jv, msg=f"mismatch at r={r}, dec={dec}")
            self.assertGreaterEqual(scaled_float(pv, dec), r)

        py_reject = _snap_active_bin_integer(
            9007199254740992.0, 9007199254740992.0,
            {"xRaw": 90071992547409911, "yRaw": 90071992547409920, "decimalsX": 1, "decimalsY": 1},
        )
        self.assertEqual(list(py_reject), [0.0, 0.0])
        self.assertEqual(list(py_reject), js_out["snapReject"])

        py_match = _snap_active_bin_integer(
            9007199254740992.0, 90071992547409920.0,
            {"xRaw": 90071992547409919, "yRaw": 900719925474099200, "decimalsX": 1, "decimalsY": 1},
        )
        self.assertEqual(list(py_match), [9007199254740992.0, 90071992547409920.0])
        self.assertEqual(list(py_match), js_out["snapMatch"])

        if C_AVAIL:
            c = config({
                "binStepBps": 100, "anchorPrice": 1.0, "operationCostSol": 0.0,
                "minSolReserve": 0.0, "executionDelaySeconds": 0,
                "maxInventoryRatio": 1.0, "maxLossSol": 1e20, "maxInventoryTokens": 1e20,
            })
            sc = [{"name": "flat", "weight": 1.0, "_compiled": [(0, 1060, 1.0, True, 1180, {}, {})]}]
            g = {"regime": "HEALTHY_RANGE", "flags": [], "features": {"volatility": 0.02}}
            plan = {"type": "OPEN", "spec": {"shape": "spot", "width": 2, "bidFraction": 1.0, "askFraction": 1.0, "active": 1.0}}

            # Case 1: 90071992547409911 / 90071992547409920 must reject active bin identically in C
            s_rej = new_state({"entry": "holding", "pool": "P_REJ", "meme": 9007199254740992.0, "sol": 9007199254740992.0, "initialPrice": 1.0}, c)
            s_rej["market"] = {
                "t": 1000, "paperTargetMode": True, "exitDepth": 1e20, "activeBinAllowed": True,
                "activeBinRaw": {"xRaw": 90071992547409911, "yRaw": 90071992547409920, "decimalsX": 1, "decimalsY": 1},
                "ref": {"valid": True, "price": 1.0, "depth": 1e20, "expiresAt": 2000},
            }
            s_rej["lastTime"] = 1000
            res_rej = evaluate_plans_c(
                s_rej, c, [plan], sc, g, None,
                lut=_get_price_lut(c), weights_fn=_weights_tuple,
                fallback_eval_fn=evaluate, classify_fn=classify, market_admission_fn=market_admission,
            )
            self.assertIsNotNone(res_rej)
            self.assertTrue(res_rej[0]["feasible"], msg=res_rej[0])
            self.assertFalse(any(b["id"] == 0 for b in res_rej[0]["allocation"]))

            # Case 2: 90071992547409919 / 900719925474099200 must snap to (9007199254740992.0, 90071992547409920.0) identically in C
            s_ok = new_state({"entry": "holding", "pool": "P_OK", "meme": 9007199254740992.0, "sol": 90071992547409920.0, "initialPrice": 1.0}, c)
            s_ok["market"] = {
                "t": 1000, "paperTargetMode": True, "exitDepth": 1e20, "activeBinAllowed": True,
                "activeBinRaw": {"xRaw": 90071992547409919, "yRaw": 900719925474099200, "decimalsX": 1, "decimalsY": 1},
                "ref": {"valid": True, "price": 1.0, "depth": 1e20, "expiresAt": 2000},
            }
            s_ok["lastTime"] = 1000
            res_ok = evaluate_plans_c(
                s_ok, c, [plan], sc, g, None,
                lut=_get_price_lut(c), weights_fn=_weights_tuple,
                fallback_eval_fn=evaluate, classify_fn=classify, market_admission_fn=market_admission,
            )
            self.assertIsNotNone(res_ok)
            self.assertTrue(res_ok[0]["feasible"], msg=res_ok[0])
            c_mid = next(b for b in res_ok[0]["allocation"] if b["id"] == 0)
            self.assertEqual((c_mid["x"], c_mid["y"]), py_match)


if __name__ == "__main__":
    unittest.main()
