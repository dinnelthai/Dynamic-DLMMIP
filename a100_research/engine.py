"""Exact Python port of research/engine/*.mjs plus real-snapshot Paper replay."""

from __future__ import annotations

from bisect import bisect_left
from collections import Counter
import copy
from dataclasses import dataclass, field
import math
from typing import Any, Callable

from .ledger import (
    LedgerError,
    PaperLedger,
    map_human_bins_to_shares,
    raw_to_human,
    scaled_float,
)
from .warehouse import PoolSegment, PoolSnapshot

EPS = 1e-9

DEFAULTS: dict[str, Any] = {
    "binStepBps": 100,
    "anchorPrice": 0.0001,
    "maxInventoryRatio": 0.65,
    "maxInventoryTokens": 200000,
    "minSolReserve": 1,
    "maxLossSol": 6,
    "stressDrop": 0.6,
    "maxBinShare": 0.1,
    "lambda": 0.5,
    "kappaSol": 0.2,
    "targetRatio": 0.45,
    "beta": 0.95,
    "minImprovementSol": 0.005,
    "uncertaintySol": 0.005,
    "operationCostSol": 0.002,
    "cooldownSeconds": 120,
    "executionDelaySeconds": 10,
    "maxRebalances": 8,
    "maxTurnoverSol": 30,
    "maxReferenceAge": 120,
    "maxReferenceDivergence": 0.05,
    "minDepthSol": 2,
    "maxHolderShare": 0.55,
    "minFlowSol": 1,
    "markoutSeconds": 30,
    "regimeLookback": 12,
    "regimeMinObservations": 3,
    "trendEfficiencyThreshold": 0.65,
    "trendLogReturnThreshold": 0.025,
    "stressLogReturnThreshold": 0.20,
    "holderOutflowThreshold": 0.1,
    "toxicMarkoutBps": 100,
    "toxicMarkoutMinSamples": 3,
    "forecastSteps": 8,
    "forecastHorizonSeconds": 480,
    "feeBps": 30,
    "protocolShare": 0.05,
    "slippageBps": 50,
    "referencePrice": 0.0001,
}

TUNING_KEYS = (
    "lambda",
    "kappaSol",
    "targetRatio",
    "minImprovementSol",
    "uncertaintySol",
    "cooldownSeconds",
)

REGIME_TUNING_KEYS = (
    "regimeLookback",
    "trendEfficiencyThreshold",
    "trendLogReturnThreshold",
    "stressLogReturnThreshold",
    "forecastHorizonSeconds",
)

ALL_TUNABLE_KEYS = TUNING_KEYS + REGIME_TUNING_KEYS


def _js_round(x: float) -> int:
    return int(math.floor(x + 0.5))


def _clip(x: float, lo: float, hi: float) -> float:
    return min(hi, max(lo, x))


def _finite(v: Any, name: str, lo: float = 0.0, hi: float = float("inf")) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or v < lo or v > hi:
        raise ValueError(f"{name} invalid")
    return float(v)


def config(overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    ov = overrides or {}
    for k in ov:
        if k not in DEFAULTS:
            raise ValueError(f"Unknown parameter {k}")
    c = {**DEFAULTS, **ov}
    for k, v in c.items():
        _finite(v, k)
    for k in (
        "maxInventoryRatio",
        "stressDrop",
        "maxBinShare",
        "targetRatio",
        "beta",
        "maxReferenceDivergence",
        "maxHolderShare",
        "protocolShare",
        "trendEfficiencyThreshold",
        "holderOutflowThreshold",
    ):
        _finite(c[k], k, 0.0, 1.0)
    if not (
        isinstance(c["regimeLookback"], int)
        and 3 <= c["regimeLookback"] <= 1000
        and isinstance(c["regimeMinObservations"], int)
        and 3 <= c["regimeMinObservations"] <= c["regimeLookback"]
        and isinstance(c["toxicMarkoutMinSamples"], int)
        and c["toxicMarkoutMinSamples"] >= 1
    ):
        raise ValueError("invalid regime sample domain")
    if not (
        c["beta"] < 1
        and c["maxBinShare"] > 0
        and c["binStepBps"] > 0
        and c["anchorPrice"] > 0
        and c["referencePrice"] > 0
        and c["feeBps"] < 10000
        and c["slippageBps"] < 10000
        and isinstance(c["forecastSteps"], int)
        and 2 <= c["forecastSteps"] <= 100
        and c["forecastHorizonSeconds"] > 0
        and isinstance(c["maxRebalances"], int)
    ):
        raise ValueError("invalid config domain")
    return c


_PRICE_CACHE: dict[tuple[float, float], dict[int, float]] = {}


def price(c: dict[str, Any], bid: int) -> float:
    if isinstance(bid, bool) or not isinstance(bid, int):
        raise ValueError("bin id must be integer")
    key = (c["anchorPrice"], c["binStepBps"])
    bucket = _PRICE_CACHE.get(key)
    if bucket is not None:
        cached = bucket.get(bid)
        if cached is not None:
            return cached
    else:
        if len(_PRICE_CACHE) >= 32:
            _PRICE_CACHE.clear()
        bucket = {}
        _PRICE_CACHE[key] = bucket
    p = key[0] * ((1.0 + key[1] / 10000.0) ** bid)
    if not math.isfinite(p) or p <= 0.0:
        raise ValueError("bin price invalid")
    bucket[bid] = p
    return p


def bin_id(c: dict[str, Any], p: float) -> int:
    _finite(p, "price", 1e-300)
    return _js_round(math.log(p / c["anchorPrice"]) / math.log(1.0 + c["binStepBps"] / 10000.0))


def cvar(losses: list[float], beta: float, weights_list: list[float] | None = None) -> float:
    if not losses:
        raise ValueError("empty loss sample")
    _finite(beta, "beta", 0.0, 1.0)
    if beta >= 1.0 or any(not math.isfinite(v) or v < 0 for v in losses):
        raise ValueError("invalid loss sample")
    w = list(weights_list) if weights_list is not None else [1.0 / len(losses)] * len(losses)
    if len(w) != len(losses) or any(not math.isfinite(v) or v < 0 for v in w):
        raise ValueError("invalid cvar weights")
    w_sum = sum(w)
    if w_sum <= EPS:
        raise ValueError("invalid cvar weights")
    pairs = sorted(((l, wi / w_sum) for l, wi in zip(losses, w)), key=lambda x: x[0], reverse=True)
    tail = 1.0 - beta
    rem = tail
    acc = 0.0
    for l_val, w_val in pairs:
        if rem <= EPS:
            break
        take = min(w_val, rem)
        acc += l_val * take
        rem -= take
    return acc / tail


def balances(s: dict[str, Any]) -> dict[str, float]:
    bins = s["bins"]
    if not bins:
        return {
            "x": s["wallet"]["x"] + s["pendingFees"]["x"],
            "y": s["wallet"]["y"] + s["pendingFees"]["y"],
        }
    bx = 0.0
    by = 0.0
    for b in bins:
        bx += b["x"]
        by += b["y"]
    return {
        "x": s["wallet"]["x"] + s["pendingFees"]["x"] + bx,
        "y": s["wallet"]["y"] + s["pendingFees"]["y"] + by,
    }


def nav(s: dict[str, Any], p: float) -> float:
    b = balances(s)
    return b["x"] * p + b["y"]


def hodl(s: dict[str, Any], p: float) -> float:
    return s["baseline"]["x"] * p + s["baseline"]["y"]


def markout_summary(s: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for side in ("bid", "ask"):
        rows = [m for m in s["marks"] if m["side"] == side]
        n = sum(m["notional"] for m in rows)
        out[side] = {
            "count": len(rows),
            "bps": (10000.0 * sum(m["net"] for m in rows) / n) if n > EPS else None,
            "net": sum(m["net"] for m in rows),
        }
    eligible = sum(1 for f in s["fills"] if f["kind"] == "LP")
    out["eligible"] = eligible
    out["coverage"] = ((out["bid"]["count"] + out["ask"]["count"]) / eligible) if eligible else None
    return out


def report_at(s: dict[str, Any], p: float) -> dict[str, Any]:
    b = balances(s)
    v = nav(s, p)
    gross_fee = s["feesEarned"]["x"] * p + s["feesEarned"]["y"]
    reward = s["rewardsEarned"]["x"] * p + s["rewardsEarned"]["y"]
    inventory = sum(f["q"] * (p - f["price"]) for f in s["fills"])
    fair = sum(f["q"] * (p - f["reference"]) for f in s["fills"] if f["reference"] is not None)
    adverse = sum(f["q"] * (f["price"] - f["reference"]) for f in s["fills"] if f["reference"] is not None)
    unattributed = sum(f["q"] * (p - f["price"]) for f in s["fills"] if f["reference"] is None)
    alpha = v - hodl(s, p)
    pnl = v - s["initialNav"] - s["externalFlows"]
    return {
        "nav": v,
        "pnl": pnl,
        "alpha": alpha,
        "hodl": hodl(s, p),
        "solBenchmark": s["initialNav"] + s["externalFlows"],
        "alphaSol": pnl,
        "fee": gross_fee,
        "reward": reward,
        "feeX": s["feesEarned"]["x"],
        "feeY": s["feesEarned"]["y"],
        "inventory": inventory,
        "fair": fair,
        "adverse": adverse,
        "unattributed": unattributed,
        "cost": s["cost"],
        "externalFlows": s["externalFlows"],
        "reference": p,
        "inventoryX": b["x"],
        "inventoryY": b["y"],
        "ratio": (b["x"] * p / v) if v > EPS else 0.0,
        "residual": alpha - (inventory + gross_fee + reward - s["cost"]),
        "unclaimed": dict(s["pendingFees"]),
        "claimed": dict(s["claimed"]),
        "markout": markout_summary(s),
        "turnover": s["turnover"],
        "rebalanceTurnover": s["rebalanceTurnover"],
        "rebalances": s["rebalances"],
    }


def new_state(request: dict[str, Any], c: dict[str, Any]) -> dict[str, Any]:
    entry = request["entry"]
    x = _finite(request["meme"], "meme")
    y = _finite(request["sol"], "sol")
    p = _finite(request["initialPrice"], "initialPrice", 1e-300)
    bins = [
        {
            "id": int(b["id"]),
            "x": _finite(b["x"], "bin x"),
            "y": _finite(b["y"], "bin y"),
            "liquidity": _finite(b["x"], "bin x") * price(c, int(b["id"])) + _finite(b["y"], "bin y"),
        }
        for b in (request.get("positionBins") or [])
    ]
    pending_fees = {
        "x": _finite(request.get("pendingFeeX", 0.0), "pendingFeeX"),
        "y": _finite(request.get("pendingFeeY", 0.0), "pendingFeeY"),
    }
    s: dict[str, Any] = {
        "wallet": {"x": x, "y": y},
        "bins": bins,
        "pendingFees": pending_fees,
        "feesEarned": {"x": 0.0, "y": 0.0},
        "rewardsEarned": {"x": 0.0, "y": 0.0},
        "poolBins": {},
        "claimed": {"x": 0.0, "y": 0.0},
        "fills": [],
        "marks": [],
        "market": None,
        "history": [],
        "baseline": {"x": 0.0, "y": 0.0},
        "initialNav": 0.0,
        "externalFlows": 0.0,
        "cost": 0.0,
        "turnover": 0.0,
        "rebalances": 0,
        "receipts": [],
        "pending": None,
        "lastActionTime": -1e12,
        "curve": [],
        "seen": set(),
        "lastTime": -1,
        "quality": [],
        "status": "OPEN" if bins else "FLAT",
        "decisions": [],
        "allowDispose": request.get("allowDispose") is True,
        "pool": request.get("pool"),
        "goal": request.get("goal", "balanced"),
        "riskLog": [],
        "rebalanceTurnover": 0.0,
    }
    s["baseline"] = balances(s)
    s["initialNav"] = nav(s, p)
    return s


def mature(s: dict[str, Any], c: dict[str, Any], m: dict[str, Any]) -> None:
    if not m["ref"]["valid"]:
        return
    for f in s["fills"]:
        if f["kind"] != "LP" or f.get("marked") or f["reference"] is None or m["t"] < f["t"] + c["markoutSeconds"]:
            continue
        f["marked"] = True
        if m["t"] - f["t"] - c["markoutSeconds"] > c["maxReferenceAge"]:
            continue
        s["marks"].append(
            {
                "t": m["t"],
                "fillId": f["id"],
                "side": "bid" if f["q"] > 0 else "ask",
                "notional": abs(f["q"]) * f["price"],
                "net": f["q"] * (m["ref"]["price"] - f["price"]) + f["feeX"] * m["ref"]["price"] + f["feeY"],
            }
        )


def reference(e: dict[str, Any], c: dict[str, Any]) -> dict[str, Any]:
    refs = e.get("references")
    if not isinstance(refs, list):
        return {"valid": False, "reason": "MISSING_REFERENCES"}
    rs = []
    for r in refs:
        obs_at = r.get("observedAt", r.get("availableAt"))
        if (
            r.get("pool") != e.get("pool")
            and isinstance(r.get("pool"), str)
            and isinstance(r.get("price"), (int, float))
            and not isinstance(r.get("price"), bool)
            and r["price"] > 0
            and math.isfinite(r["price"])
            and isinstance(r.get("depth"), (int, float))
            and not isinstance(r.get("depth"), bool)
            and math.isfinite(r["depth"])
            and r["depth"] >= c["minDepthSol"]
            and isinstance(r.get("availableAt"), (int, float))
            and math.isfinite(r["availableAt"])
            and e["t"] - c["maxReferenceAge"] <= r["availableAt"] <= e["t"]
            and isinstance(obs_at, (int, float))
            and math.isfinite(obs_at)
            and e["t"] - c["maxReferenceAge"] <= obs_at <= r["availableAt"]
        ):
            rs.append(r)
    uniq_map: dict[str, dict[str, Any]] = {}
    for r in sorted(rs, key=lambda x: x["availableAt"]):
        uniq_map[r["pool"]] = r
    uniq = list(uniq_map.values())
    if e.get("paperTargetMode") is True:
        r = e.get("targetReference")
        if (
            not r
            or r.get("pool") != e.get("pool")
            or r.get("basis") != "TARGET_BIN_SNAPSHOT"
            or not isinstance(r.get("price"), (int, float))
            or not math.isfinite(r["price"])
            or r["price"] <= 0
            or not isinstance(r.get("depth"), (int, float))
            or not math.isfinite(r["depth"])
            or r["depth"] < 0.0
            or not isinstance(r.get("observedAt"), (int, float))
            or not isinstance(r.get("availableAt"), (int, float))
            or r["observedAt"] > r["availableAt"]
            or r["availableAt"] > e["t"]
            or r["observedAt"] < e["t"] - c["maxReferenceAge"]
        ):
            return {"valid": False, "reason": "REFERENCE_UNAVAILABLE"}
        if uniq:
            ps_ind = [float(u["price"]) for u in uniq]
            indep_depth = sum(float(u["depth"]) for u in uniq)
            if math.isfinite(indep_depth) and indep_depth > 0:
                indep_price = sum(float(u["price"]) * (float(u["depth"]) / indep_depth) for u in uniq)
                if math.isfinite(indep_price) and indep_price > 0:
                    internal_spread = (max(ps_ind) - min(ps_ind)) / indep_price
                    target_div = abs(float(r["price"]) - indep_price) / indep_price
                    if internal_spread <= c["maxReferenceDivergence"] and target_div <= c["maxReferenceDivergence"]:
                        return {
                            "valid": True,
                            "price": float(r["price"]),
                            "referencePrice": indep_price,
                            "depth": float(r["depth"]),
                            "referenceDepth": indep_depth,
                            "pools": [e["pool"], *[u["pool"] for u in uniq]],
                            "basis": "TARGET_CORROBORATED_MULTI" if len(uniq) > 1 else "TARGET_CORROBORATED_SINGLE",
                            "confidence": "HIGHER" if len(uniq) > 1 else "MEDIUM",
                            "divergence": target_div,
                            "referenceDivergent": False,
                            "expiresAt": min(
                                [r["observedAt"] + c["maxReferenceAge"]]
                                + [u.get("observedAt", u["availableAt"]) + c["maxReferenceAge"] for u in uniq]
                            ),
                        }
                    return {
                        "valid": True,
                        "price": float(r["price"]),
                        "referencePrice": indep_price,
                        "depth": float(r["depth"]),
                        "pools": [e["pool"]],
                        "basis": "TARGET_POOL",
                        "confidence": "LOW",
                        "divergence": target_div,
                        "referenceDivergent": True,
                        "expiresAt": r["observedAt"] + c["maxReferenceAge"],
                    }
        return {
            "valid": True,
            "price": float(r["price"]),
            "depth": float(r["depth"]),
            "pools": [e["pool"]],
            "basis": "TARGET_POOL",
            "confidence": "LOW",
            "divergence": None,
            "referenceDivergent": False,
            "expiresAt": r["observedAt"] + c["maxReferenceAge"],
        }
    if not uniq:
        r = e.get("targetReference")
        if (
            not r
            or r.get("pool") != e.get("pool")
            or r.get("basis") != "TARGET_BIN_SNAPSHOT"
            or not isinstance(r.get("price"), (int, float))
            or not math.isfinite(r["price"])
            or r["price"] <= 0
            or not isinstance(r.get("depth"), (int, float))
            or not math.isfinite(r["depth"])
            or r["depth"] < c["minDepthSol"]
            or not isinstance(r.get("observedAt"), (int, float))
            or not isinstance(r.get("availableAt"), (int, float))
            or r["observedAt"] > r["availableAt"]
            or r["availableAt"] > e["t"]
            or r["observedAt"] < e["t"] - c["maxReferenceAge"]
        ):
            return {"valid": False, "reason": "REFERENCE_UNAVAILABLE"}
        return {
            "valid": True,
            "price": float(r["price"]),
            "depth": float(r["depth"]),
            "pools": [e["pool"]],
            "basis": "TARGET_POOL",
            "confidence": "LOW",
            "divergence": None,
            "expiresAt": r["observedAt"] + c["maxReferenceAge"],
        }
    ps = [float(r["price"]) for r in uniq]
    depth = sum(float(r["depth"]) for r in uniq)
    if not math.isfinite(depth) or depth <= 0:
        return {"valid": False, "reason": "REFERENCE_NUMERIC_DOMAIN"}
    p = sum(float(r["price"]) * (float(r["depth"]) / depth) for r in uniq)
    if not math.isfinite(p) or p <= 0:
        return {"valid": False, "reason": "REFERENCE_NUMERIC_DOMAIN"}
    div = (max(ps) - min(ps)) / p
    if div > c["maxReferenceDivergence"]:
        return {"valid": False, "reason": "REFERENCE_DIVERGENCE"}
    return {
        "valid": True,
        "price": p,
        "depth": depth,
        "pools": [r["pool"] for r in uniq],
        "basis": "MULTI_POOL" if len(uniq) > 1 else "SINGLE_POOL",
        "confidence": "HIGHER" if len(uniq) > 1 else "MEDIUM",
        "divergence": div if len(uniq) > 1 else None,
        "expiresAt": min(r.get("observedAt", r["availableAt"]) + c["maxReferenceAge"] for r in uniq),
    }


def fresh(s: dict[str, Any], c: dict[str, Any], t: float | None = None) -> bool:
    if t is None:
        t = s["lastTime"]
    m = s.get("market")
    return bool(
        m
        and m.get("ref", {}).get("valid")
        and m["t"] <= t <= m["ref"]["expiresAt"]
        and t - m["t"] <= c["maxReferenceAge"]
    )


def _is_finite_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def classify(s: dict[str, Any], c: dict[str, Any]) -> dict[str, Any]:
    m = s.get("market")
    if not m or not fresh(s, c):
        return {"regime": "UNKNOWN", "flags": ["REFERENCE_UNAVAILABLE"], "features": {}}
    flags: list[str] = []
    paper = m.get("paperTargetMode") is True
    if m.get("tokenSafe") is False or (not paper and m.get("tokenSafe") is not True):
        flags.append("TOKEN_RISK")
    elif m.get("tokenSafe") is not True:
        flags.append("TOKEN_SAFETY_UNKNOWN")
    if not _is_finite_num(m.get("holderShare")):
        flags.append("HOLDER_UNKNOWN")
    elif m["holderShare"] > c["maxHolderShare"]:
        flags.append("HOLDER_CONCENTRATION")
    if not _is_finite_num(m.get("exitDepth")) or m["exitDepth"] < c["minDepthSol"]:
        flags.append("EXIT_DEPTH_LOW")
    if (_is_finite_num(m.get("flowSol")) and m["flowSol"] < c["minFlowSol"]) or (
        not paper and not _is_finite_num(m.get("flowSol"))
    ):
        flags.append("FLOW_LOW")
    if not _is_finite_num(m.get("holderOutflow")) or not _is_finite_num(m.get("buyImbalance")):
        flags.append("FLOW_UNKNOWN")

    ref_step_sec = 60.0
    hist = s["history"][-c["regimeLookback"] :]
    ps = [x["ref"]["price"] for x in hist]
    returns = [math.log(ps[i + 1] / ps[i]) for i in range(len(ps) - 1)]
    dts = []
    for i in range(len(hist) - 1):
        t0 = hist[i].get("t")
        t1 = hist[i + 1].get("t")
        dts.append(float(t1 - t0) if (_is_finite_num(t0) and _is_finite_num(t1) and t1 > t0) else ref_step_sec)
    total_span_sec = sum(dts) if dts else 0.0
    expected_span_sec = len(returns) * ref_step_sec
    trend = sum(returns) if returns else 0.0
    raw_volatility = math.sqrt(sum(r * r for r in returns))
    time_scale = min(2.5, max(0.25, math.sqrt(expected_span_sec / total_span_sec))) if total_span_sec > 0 else 1.0
    volatility = raw_volatility * time_scale
    path = sum(abs(r) for r in returns)
    efficiency = (abs(trend) / path) if path > EPS else 0.0
    step_stress = any(r < -c["stressLogReturnThreshold"] * math.sqrt(max(1.0, dts[i]) / ref_step_sec) for i, r in enumerate(returns))
    cum_stress = False
    if len(hist) >= 2 and _is_finite_num(hist[-1].get("t")):
        t_end = hist[-1]["t"]
        acc = 0.0
        for i in range(len(returns) - 1, -1, -1):
            if _is_finite_num(hist[i].get("t")) and (t_end - hist[i]["t"]) > 180:
                break
            acc += returns[i]
            if acc < -1.5 * c["stressLogReturnThreshold"]:
                cum_stress = True
                break
    bleed_stress = False
    if paper and len(s.get("history", ())) >= 4:
        full_h = s["history"]
        t_now_h = full_h[-1].get("t")
        p_now_h = (full_h[-1].get("ref") or {}).get("price")
        if _is_finite_num(t_now_h) and _is_finite_num(p_now_h) and p_now_h > 0:
            peak_p = float(p_now_h)
            for idx_h in range(len(full_h) - 2, -1, -1):
                th = full_h[idx_h].get("t")
                if _is_finite_num(th) and (t_now_h - th) > 1800:
                    break
                ph = (full_h[idx_h].get("ref") or {}).get("price")
                if _is_finite_num(ph) and ph > peak_p:
                    peak_p = float(ph)
            bleed_th = max(0.065, min(0.14, max(2.6 * c["trendLogReturnThreshold"], 8.0 * (c["binStepBps"] / 10000.0))))
            if peak_p > p_now_h and math.log(p_now_h / peak_p) < -bleed_th:
                bleed_stress = True
                flags.append("SLOW_BLEED_STRESS")

    mat = markout_summary(s)
    proxy = m.get("proxyMarkout") or s.get("proxyMarkout")
    bid_cnt = mat["bid"]["count"] if mat["bid"]["count"] > 0 else ((proxy or {}).get("bid", {}).get("count", 0))
    bid_bps = mat["bid"]["bps"] if mat["bid"]["count"] > 0 else ((proxy or {}).get("bid", {}).get("bps"))
    ask_cnt = mat["ask"]["count"] if mat["ask"]["count"] > 0 else ((proxy or {}).get("ask", {}).get("count", 0))
    ask_bps = mat["ask"]["bps"] if mat["ask"]["count"] > 0 else ((proxy or {}).get("ask", {}).get("bps"))
    if bid_cnt >= c["toxicMarkoutMinSamples"] and _is_finite_num(bid_bps) and bid_bps < -c["toxicMarkoutBps"]:
        flags.append("TOXIC_BID")
    if ask_cnt >= c["toxicMarkoutMinSamples"] and _is_finite_num(ask_bps) and ask_bps < -c["toxicMarkoutBps"]:
        flags.append("TOXIC_ASK")

    prev_regime = s.get("lastRegime")
    up_eff_th = c["trendEfficiencyThreshold"] * 0.8 if prev_regime == "UPTREND" else c["trendEfficiencyThreshold"]
    down_eff_th = c["trendEfficiencyThreshold"] * 0.8 if prev_regime == "DOWNTREND" else c["trendEfficiencyThreshold"]

    regime = "HEALTHY_RANGE"
    if (
        "TOKEN_RISK" in flags
        or "EXIT_DEPTH_LOW" in flags
        or step_stress
        or cum_stress
        or bleed_stress
    ):
        regime = "STRESS"
    elif not paper and (
        "HOLDER_UNKNOWN" in flags or "FLOW_UNKNOWN" in flags or len(ps) < c["regimeMinObservations"]
    ):
        regime = "UNKNOWN"
    elif (
        _is_finite_num(m.get("holderOutflow"))
        and _is_finite_num(m.get("buyImbalance"))
        and m["holderOutflow"] > c["holderOutflowThreshold"]
        and m["buyImbalance"] < 0
    ):
        regime = "DISTRIBUTION_RANGE"
    elif "FLOW_LOW" in flags:
        regime = "DEAD_RANGE"
    elif efficiency > up_eff_th and trend > c["trendLogReturnThreshold"]:
        regime = "UPTREND"
    elif efficiency > down_eff_th and trend < -c["trendLogReturnThreshold"]:
        regime = "DOWNTREND"

    if paper and len(ps) < c["regimeMinObservations"]:
        flags.append("REGIME_WARMUP_PROVISIONAL")

    return {
        "regime": regime,
        "flags": flags,
        "features": {
            "trend": trend,
            "volatility": volatility,
            "rawVolatility": raw_volatility,
            "efficiency": efficiency,
            "buyImbalance": m.get("buyImbalance"),
            "holderOutflow": m.get("holderOutflow"),
            "markout": mat,
            "spanSeconds": total_span_sec,
        },
        "calibration": "UNCALIBRATED_RULES",
    }


def reference_uncertainty(s: dict[str, Any], c: dict[str, Any]) -> float:
    m = s.get("market") or {}
    ref = m.get("ref") or {}
    conf = ref.get("confidence")
    divergent = ref.get("referenceDivergent") is True
    missing = m.get("paperTargetMode") is True and (
        not _is_finite_num(m.get("holderShare"))
        or not _is_finite_num(m.get("holderOutflow"))
        or not _is_finite_num(m.get("flowSol"))
        or m.get("tokenSafe") is None
        or len(s.get("history", [])) < c["regimeMinObservations"]
    )
    conf_mult = 1.5 if conf == "LOW" else 1.25 if conf == "MEDIUM" else 1.0
    miss_add = 0.35 if missing else 0.0
    div_add = 0.5 if divergent else 0.0
    return c["uncertaintySol"] * min(2.0, conf_mult + miss_add + div_add)


def market_admission(g: dict[str, Any]) -> bool:
    return g["regime"] in ("HEALTHY_RANGE", "UPTREND", "DOWNTREND") and "HOLDER_CONCENTRATION" not in g["flags"]


def exit_exposure(s: dict[str, Any], c: dict[str, Any], p: float) -> dict[str, Any]:
    b = balances(s)
    depth = (s.get("market") or {}).get("exitDepth")
    prosp_x = b["x"] + sum(i["y"] / price(c, i["id"]) for i in s["bins"])
    valid = (
        _is_finite_num(p)
        and p > 0
        and _is_finite_num(depth)
        and depth >= 0
        and all(_is_finite_num(v) and v >= 0 for v in (b["x"], b["y"], prosp_x))
        and math.isfinite(b["x"] * p)
        and math.isfinite(prosp_x * p)
    )
    if not valid:
        return {
            "status": "UNAVAILABLE",
            "capacitySol": None,
            "currentHeadroomSol": None,
            "prospectiveHeadroomSol": None,
        }
    cur_notional = b["x"] * p
    prosp_notional = prosp_x * p
    return {
        "status": "PROXY_ONLY",
        "capacitySol": depth,
        "currentInventoryMeme": b["x"],
        "prospectiveInventoryMeme": prosp_x,
        "currentNotionalSol": cur_notional,
        "prospectiveNotionalSol": prosp_notional,
        "currentHeadroomSol": depth - cur_notional,
        "prospectiveHeadroomSol": depth - prosp_notional,
    }


def risk(s: dict[str, Any], c: dict[str, Any], p: float) -> dict[str, Any]:
    b = balances(s)
    v = nav(s, p)
    bid = sum(i["y"] for i in s["bins"])
    post_x = b["x"] + sum(i["y"] / price(c, i["id"]) for i in s["bins"])
    post_y = b["y"] - bid
    stress_p = p * (1.0 - c["stressDrop"])
    stressed_val = b["x"] * stress_p + b["y"] - sum(i["y"] * max(0.0, 1.0 - stress_p / price(c, i["id"])) for i in s["bins"])
    loss = max(0.0, v - stressed_val, s["initialNav"] + s["externalFlows"] - stressed_val)
    denom = post_x * p + post_y
    worst_ratio = (post_x * p / denom) if denom > EPS else 0.0
    ex = exit_exposure(s, c, p)
    violations: list[str] = []
    if s.get("market", {}).get("ref", {}).get("valid") and (
        ex["status"] != "PROXY_ONLY" or ex["prospectiveHeadroomSol"] < -EPS
    ):
        violations.append("EXIT_CAPACITY")
    if s["wallet"]["y"] < c["minSolReserve"] - EPS:
        violations.append("SOL_RESERVE")
    if post_x > c["maxInventoryTokens"] + EPS:
        violations.append("INVENTORY_QUANTITY")
    if worst_ratio > c["maxInventoryRatio"] + EPS:
        violations.append("INVENTORY_RATIO")
    if loss > c["maxLossSol"] + EPS:
        violations.append("STRESS_LOSS")
    return {
        "bid": bid,
        "postX": post_x,
        "postY": post_y,
        "worstRatio": worst_ratio,
        "stressLoss": loss,
        "stressedValue": stressed_val,
        "exitExposure": ex,
        "violations": violations,
    }


def bid_cap(s: dict[str, Any], c: dict[str, Any], p: float, unit_bins: list[dict[str, Any]] | None = None) -> float:
    r = risk(s, c, p)
    v = nav(s, p)
    if r["violations"] or not (v > EPS):
        return 0.0
    stress_p = p * (1.0 - c["stressDrop"])
    units = unit_bins if unit_bins is not None else [{"id": None, "y": 1.0}]
    quantity = sum(u["y"] / (p if u["id"] is None else price(c, u["id"])) for u in units)
    stress = sum(u["y"] * max(0.0, 1.0 - stress_p / (p if u["id"] is None else price(c, u["id"]))) for u in units)
    ratio_slope = (1.0 - c["maxInventoryRatio"]) * quantity * p + c["maxInventoryRatio"]
    caps = [
        s["wallet"]["y"] - c["minSolReserve"],
        (c["maxInventoryTokens"] - r["postX"]) / quantity,
        (c["maxInventoryRatio"] * (r["postX"] * p + r["postY"]) - r["postX"] * p) / ratio_slope,
    ]
    if r["exitExposure"]["status"] == "PROXY_ONLY":
        caps.append(r["exitExposure"]["prospectiveHeadroomSol"] / (quantity * p))
    elif s.get("market", {}).get("ref", {}).get("valid"):
        return 0.0
    if stress > 0:
        caps.append((c["maxLossSol"] - r["stressLoss"]) / stress)
    return max(0.0, min(caps))


def weights(n: int, shape: str, alpha: float, skew: float = 0.0) -> list[float]:
    if shape not in ("spot", "curve", "bid_ask", "hybrid"):
        raise ValueError("unknown shape")
    _finite(alpha, "hybrid alpha", 0.0, 1.0)
    edge = [0.1 + ((i + 1) / n) ** 2 for i in range(n)]
    edge_sum = sum(edge)
    curve = [math.exp(-3.0 * ((i + 1) / n) ** 2) for i in range(n)]
    raw = []
    for i in range(n):
        if shape == "spot":
            base_w = 1.0 / n
        elif shape == "curve":
            base_w = curve[i]
        elif shape == "bid_ask":
            base_w = edge[i] / edge_sum
        else:
            base_w = alpha / n + (1.0 - alpha) * edge[i] / edge_sum
        raw.append(base_w * math.exp(skew * (i + 1) / n))
    tot = sum(raw)
    return [x / tot for x in raw]


def _exact_human(raw_i: int, decimals: int) -> float:
    """Return a float whose IEEE-754 exact floor scaling equals raw_i."""
    if raw_i <= 0:
        return 0.0
    v = raw_i / (10 ** decimals)
    if scaled_float(v, decimals) < raw_i:
        v = math.nextafter(v, math.inf)
    return v


def _snap_active_bin_integer(
    act_x: float,
    act_y: float,
    raw_info: dict[str, Any],
) -> tuple[float, float]:
    """Snap active-bin (x, y) to exact integer proportionality matching ledger.proportional_share."""
    x_raw = int(raw_info["xRaw"])
    y_raw = int(raw_info["yRaw"])
    dec_x = int(raw_info["decimalsX"])
    dec_y = int(raw_info["decimalsY"])
    sx = 10 ** dec_x
    sy = 10 ** dec_y
    if x_raw <= 0 and y_raw <= 0:
        return 0.0, 0.0
    if x_raw == 0:
        dy_i = int(math.floor(max(0.0, act_y) * sy))
        return 0.0, (_exact_human(dy_i, dec_y) if dy_i > 0 else 0.0)
    if y_raw == 0:
        dx_i = int(math.floor(max(0.0, act_x) * sx))
        return ((_exact_human(dx_i, dec_x) if dx_i > 0 else 0.0), 0.0)
    dx_lim = int(math.floor(max(0.0, act_x) * sx))
    dy_lim = int(math.floor(max(0.0, act_y) * sy))
    if dx_lim <= 0 or dy_lim <= 0:
        return 0.0, 0.0
    # Bound by tighter side in exact integer arithmetic so abs(dx*y - dy*x) <= max(x, y) always holds.
    if dx_lim * y_raw <= dy_lim * x_raw:
        dx_i = dx_lim
        dy_i = (dx_i * y_raw + x_raw // 2) // x_raw
        if dy_i > dy_lim:
            dy_i = dy_lim
    else:
        dy_i = dy_lim
        dx_i = (dy_i * x_raw + y_raw // 2) // y_raw
        if dx_i > dx_lim:
            dx_i = dx_lim
    if dx_i <= 0 or dy_i <= 0 or abs(dx_i * y_raw - dy_i * x_raw) > max(x_raw, y_raw):
        return 0.0, 0.0
    hx = _exact_human(dx_i, dec_x)
    hy = _exact_human(dy_i, dec_y)
    rx = scaled_float(hx, dec_x)
    ry = scaled_float(hy, dec_y)
    if rx <= 0 or ry <= 0 or abs(rx * y_raw - ry * x_raw) > max(x_raw, y_raw):
        return 0.0, 0.0
    return hx, hy


def _cap_bins_to_pool_liquidity(
    bins: list[dict[str, Any]],
    pool_bins: dict[int, float],
    c: dict[str, Any],
    mid: int,
    active_bin_raw: dict[str, Any] | None = None,
    blocked_bins: set[int] | None = None,
) -> list[dict[str, Any]]:
    """Cap each planned bin strictly below maxBinShare (and 10% ledger share limit) and spill overflow."""
    if not bins or not pool_bins:
        return bins
    blocked = blocked_bins or set()
    # Stay strictly below both ledger's share*10 <= s (<= 1/11 of projected supply) and configured maxBinShare.
    max_ratio = min(float(c["maxBinShare"]), 0.10)
    # Since share = dep / (ext + dep) <= max_ratio => dep <= ext * max_ratio / (1 - max_ratio),
    # and ledger also requires dep <= ext / 10 (share * 10 <= s), use conservative 0.90 safety factor.
    cap_factor = min(max_ratio / max(EPS, 1.0 - max_ratio), 0.10) * 0.90

    caps: dict[int, float] = {}
    for b in bins:
        bid = int(b["id"])
        ext = pool_bins.get(bid)
        if bid in blocked or ext is None or not math.isfinite(ext) or ext <= EPS:
            caps[bid] = 0.0
        else:
            caps[bid] = float(ext) * cap_factor

    excess_x = 0.0
    excess_y = 0.0
    kept: list[dict[str, Any]] = []
    for b in bins:
        bid = int(b["id"])
        cap_val = caps[bid]
        nb = dict(b)
        if cap_val <= EPS:
            excess_x += nb["x"]
            excess_y += nb["y"]
            continue
        if nb["liquidity"] > cap_val:
            scale = cap_val / nb["liquidity"]
            nx = nb["x"] * scale
            ny = nb["y"] * scale
            if bid == mid and active_bin_raw is not None:
                nx, ny = _snap_active_bin_integer(nx, ny, active_bin_raw)
            excess_x += max(0.0, nb["x"] - nx)
            excess_y += max(0.0, nb["y"] - ny)
            nb["x"] = nx
            nb["y"] = ny
            nb["liquidity"] = nx * price(c, bid) + ny
        if nb["liquidity"] > EPS:
            kept.append(nb)

    # Redistribute capped Y excess to eligible bid bins (id < mid) with headroom, and X excess to ask bins (id > mid).
    if excess_y > EPS:
        bid_targets = [b for b in kept if int(b["id"]) < mid and caps[int(b["id"])] - b["liquidity"] > EPS]
        rem_y = excess_y
        for _ in range(3):
            if rem_y <= EPS or not bid_targets:
                break
            headrooms = [max(0.0, caps[int(b["id"])] - b["liquidity"]) for b in bid_targets]
            tot_h = sum(headrooms)
            if tot_h <= EPS:
                break
            used = 0.0
            for b, h in zip(bid_targets, headrooms):
                add_y = min(h, rem_y * (h / tot_h))
                if add_y > EPS:
                    b["y"] += add_y
                    b["liquidity"] += add_y
                    used += add_y
            rem_y -= used
            bid_targets = [b for b in bid_targets if caps[int(b["id"])] - b["liquidity"] > EPS]

    if excess_x > EPS:
        ask_targets = [b for b in kept if int(b["id"]) > mid and caps[int(b["id"])] - b["liquidity"] > EPS]
        rem_x = excess_x
        for _ in range(3):
            if rem_x <= EPS or not ask_targets:
                break
            headrooms = [max(0.0, caps[int(b["id"])] - b["liquidity"]) / price(c, int(b["id"])) for b in ask_targets]
            tot_h = sum(headrooms)
            if tot_h <= EPS:
                break
            used = 0.0
            for b, h in zip(ask_targets, headrooms):
                add_x = min(h, rem_x * (h / tot_h))
                if add_x > EPS:
                    b["x"] += add_x
                    b["liquidity"] = b["x"] * price(c, int(b["id"])) + b["y"]
                    used += add_x
            rem_x -= used
            ask_targets = [b for b in ask_targets if caps[int(b["id"])] - b["liquidity"] > EPS]

    return [b for b in sorted(kept, key=lambda r: r["id"]) if b["liquidity"] > EPS]


def plan_bins(
    c: dict[str, Any],
    p: float,
    bid: float,
    ask: float,
    spec: dict[str, Any],
    active_bin_ratio: float | None = None,
    active_bin_raw: dict[str, Any] | None = None,
    active_bin_allowed: bool = True,
) -> list[dict[str, Any]]:
    mid = bin_id(c, p)
    n = spec["width"]
    p_mid = price(c, mid)
    wb = weights(n, spec["shape"], spec.get("alphaBid", 0.5), spec.get("skewBid", 0.0))
    wa = weights(n, spec["shape"], spec.get("alphaAsk", 0.5), spec.get("skewAsk", 0.0))
    active = spec.get("active", 0.0)
    bmap: dict[int, dict[str, Any]] = {}

    def add(bid_: int, x: float, y: float) -> None:
        b = bmap.get(bid_)
        if b is None:
            b = {"id": bid_, "x": 0.0, "y": 0.0, "liquidity": 0.0}
            bmap[bid_] = b
        b["x"] += x
        b["y"] += y
        b["liquidity"] = b["x"] * price(c, bid_) + b["y"]

    act_x = ask * active
    act_y = bid * active
    if not active_bin_allowed or active <= 0.0:
        act_x = 0.0
        act_y = 0.0
    elif _is_finite_num(active_bin_ratio) and 0.0 <= active_bin_ratio <= 1.0:
        target_val = active * (ask * p_mid + bid)
        if active_bin_ratio <= EPS:
            act_y = 0.0
            act_x = min(ask, target_val / p_mid)
        elif active_bin_ratio >= 1.0 - EPS:
            act_x = 0.0
            act_y = min(bid, target_val)
        else:
            max_val = min(target_val, bid / active_bin_ratio, (ask * p_mid) / (1.0 - active_bin_ratio))
            act_y = max_val * active_bin_ratio
            act_x = (max_val * (1.0 - active_bin_ratio)) / p_mid
    if active > 0.0 and active_bin_allowed and active_bin_raw is not None and (act_x > 0.0 or act_y > 0.0):
        act_x, act_y = _snap_active_bin_integer(act_x, act_y, active_bin_raw)

    rem_bid = max(0.0, bid - act_y)
    rem_ask = max(0.0, ask - act_x)
    ax = [w / price(c, mid + 1 + i) for i, w in enumerate(wa)]
    axs = sum(ax)
    for i in range(n):
        add(mid - 1 - i, 0.0, rem_bid * wb[i])
        add(mid + 1 + i, rem_ask * ax[i] / axs, 0.0)
    add(mid, act_x, act_y)
    return [b for b in sorted(bmap.values(), key=lambda r: r["id"]) if b["liquidity"] > EPS]


def deploy(s: dict[str, Any], c: dict[str, Any], p: float, spec: dict[str, Any]) -> dict[str, float]:
    mkt = s.get("market") or {}
    ratio = mkt.get("activeBinRatio")
    ratio_val = float(ratio) if _is_finite_num(ratio) else None
    active_raw = mkt.get("activeBinRaw")
    active_allowed = mkt.get("activeBinAllowed", True) is not False
    cap = bid_cap(
        s,
        c,
        p,
        plan_bins(c, p, 1.0, 0.0, spec, active_bin_ratio=ratio_val, active_bin_raw=active_raw, active_bin_allowed=active_allowed),
    )
    bid = min(spec["bidFraction"] * cap, max(0.0, s["wallet"]["y"] - c["minSolReserve"]))
    ask = s["wallet"]["x"] * spec["askFraction"]
    bins = plan_bins(c, p, bid, ask, spec, active_bin_ratio=ratio_val, active_bin_raw=active_raw, active_bin_allowed=active_allowed)
    if mkt.get("paperTargetMode") is True and s.get("poolBins"):
        blocked = set(mkt.get("blockedBins") or ())
        bins = _cap_bins_to_pool_liquidity(bins, s["poolBins"], c, bin_id(c, p), active_bin_raw=active_raw, blocked_bins=blocked)
    s["wallet"]["y"] -= sum(b["y"] for b in bins)
    s["wallet"]["x"] -= sum(b["x"] for b in bins)
    for b in bins:
        old = next((a for a in s["bins"] if a["id"] == b["id"]), None)
        if old:
            old["x"] += b["x"]
            old["y"] += b["y"]
            old["liquidity"] += b["liquidity"]
        else:
            s["bins"].append(b)
    s["status"] = "OPEN" if s["bins"] else "FLAT"
    return {"bid": sum(b["y"] for b in bins), "ask": sum(b["x"] for b in bins)}


def _pay(s: dict[str, Any], cost: float) -> None:
    if s["wallet"]["y"] + EPS < cost:
        raise ValueError("insufficient SOL for cost")
    s["wallet"]["y"] = max(0.0, s["wallet"]["y"] - cost)
    s["cost"] += cost


def _release(s: dict[str, Any], fraction: float = 1.0) -> None:
    for b in s["bins"]:
        s["wallet"]["x"] += b["x"] * fraction
        s["wallet"]["y"] += b["y"] * fraction
        b["x"] *= 1.0 - fraction
        b["y"] *= 1.0 - fraction
        b["liquidity"] *= 1.0 - fraction
    s["bins"] = [b for b in s["bins"] if b["liquidity"] > EPS]
    s["status"] = "OPEN" if s["bins"] else "FLAT"


def _claim(s: dict[str, Any]) -> None:
    s["wallet"]["x"] += s["pendingFees"]["x"]
    s["wallet"]["y"] += s["pendingFees"]["y"]
    s["claimed"]["x"] += s["pendingFees"]["x"]
    s["claimed"]["y"] += s["pendingFees"]["y"]
    s["pendingFees"] = {"x": 0.0, "y": 0.0}


def _spot(s: dict[str, Any], c: dict[str, Any], p: float, q: float, m: dict[str, Any], t: float) -> float:
    if not m or not m.get("ref", {}).get("valid") or not _is_finite_num(m.get("exitDepth")) or m["exitDepth"] <= 0:
        return 0.0
    amount = min(abs(q), m["exitDepth"] / p)
    sign = 1.0 if q > 0 else -1.0 if q < 0 else 0.0
    e = p * (1.0 + sign * c["slippageBps"] / 10000.0)
    amount = min(amount, s["wallet"]["y"] / e if sign > 0 else s["wallet"]["x"])
    if amount < EPS:
        return 0.0
    d = sign * amount
    s["wallet"]["x"] += d
    s["wallet"]["y"] -= d * e
    s["turnover"] += amount * e
    s["fills"].append(
        {"id": f"spot:{len(s['fills'])}", "t": t, "kind": "SPOT", "q": d, "price": e, "reference": p, "feeX": 0.0, "feeY": 0.0}
    )
    return d


def apply_action(s: dict[str, Any], c: dict[str, Any], action: dict[str, Any], t: float, opts: dict[str, Any] | None = None) -> dict[str, Any]:
    opts = opts or {}
    p = s["market"]["ref"]["price"] if fresh(s, c, t) else None
    k = action["type"]
    if k == "REPOSITION":
        if not s["bins"]:
            raise ValueError("REPOSITION_REQUIRES_POSITION")
        if t - s["lastActionTime"] < c["cooldownSeconds"]:
            raise ValueError("REPOSITION_COOLDOWN")
        if not (s["rebalances"] < c["maxRebalances"] and s["rebalanceTurnover"] + s["turnover"] < c["maxTurnoverSol"]):
            raise ValueError("REBALANCE_BUDGET")
    if k in ("DISPOSE", "REMOVE_AND_DISPOSE") and s.get("allowDispose") is not True:
        raise ValueError("DISPOSAL_NOT_ALLOWED")
    if k in ("HOLD", "NO_LP"):
        return {"status": "NO_ACTION"}
    if k in ("FUND", "WITHDRAW"):
        if p is None:
            raise ValueError("reference required for external flows")
        x = _finite(action.get("x", 0.0), "flow x")
        y = _finite(action.get("y", 0.0), "flow y")
        sign = 1.0 if k == "FUND" else -1.0
        if sign < 0 and (x > min(s["wallet"]["x"], s["baseline"]["x"]) + EPS or y > min(s["wallet"]["y"], s["baseline"]["y"]) + EPS):
            raise ValueError("withdraw exceeds wallet or matched HODL inventory")
        s["wallet"]["x"] += sign * x
        s["wallet"]["y"] += sign * y
        s["baseline"]["x"] += sign * x
        s["baseline"]["y"] += sign * y
        s["externalFlows"] += sign * (x * p + y)
        return {"status": "CONFIRMED"}
    if p is None and k not in ("CLAIM", "REMOVE", "REMOVE_AND_HOLD", "REDUCE"):
        raise ValueError(f"reference required for {k}")
    _pay(s, c["operationCostSol"])
    if opts.get("fail"):
        return {"status": "FAILED", "reason": "SYNTHETIC_FAILURE"}
    if k == "CLAIM":
        _claim(s)
        return {"status": "CONFIRMED"}
    if k == "DISPOSE":
        wanted = min(_finite(action.get("quantity", s["wallet"]["x"]), "dispose quantity"), s["wallet"]["x"])
        sold = -_spot(s, c, p, -wanted, s["market"], t)
        return {"status": "PARTIAL" if sold + EPS < wanted else "CONFIRMED", "sold": sold, "remainingInventory": s["wallet"]["x"]}
    if k in ("REDUCE", "REMOVE", "REMOVE_AND_HOLD", "REMOVE_AND_DISPOSE"):
        frac = _finite(action.get("fraction", 0.5), "reduce fraction", 0.0, 1.0) if k == "REDUCE" else 1.0
        _release(s, frac * (0.5 if opts.get("partial") else 1.0))
        if k.startswith("REMOVE"):
            _claim(s)
        remaining = s["wallet"]["x"]
        sold = 0.0
        if k == "REMOVE_AND_DISPOSE" and not opts.get("partial"):
            sold = -_spot(s, c, p, -s["wallet"]["x"], s["market"], t)
            remaining = s["wallet"]["x"]
        return {
            "status": "PARTIAL" if (opts.get("partial") or (k == "REMOVE_AND_DISPOSE" and remaining > EPS)) else "CONFIRMED",
            "remainingInventory": remaining,
            "sold": sold,
        }
    if k not in ("OPEN", "ADD", "REPOSITION"):
        raise ValueError(f"unsupported action {k}")
    if k == "OPEN" and s["bins"]:
        raise ValueError("OPEN requires flat position")
    if k == "REPOSITION":
        s["rebalanceTurnover"] += sum(b["x"] * p + b["y"] for b in s["bins"])
        _release(s)
        _claim(s)
        s["rebalances"] += 1
        if opts.get("partial"):
            return {"status": "PARTIAL", "reason": "REMOVED_NOT_REDEPLOYED"}
    if action.get("acquireSol"):
        budget = min(_finite(action["acquireSol"], "acquireSol"), max(0.0, s["wallet"]["y"] - c["minSolReserve"]))
        _spot(s, c, p, budget / (p * (1.0 + c["slippageBps"] / 10000.0)), s["market"], t)
    spec = dict(action["spec"])
    d = deploy(s, c, p, spec)
    if k == "REPOSITION":
        s["rebalanceTurnover"] += d["bid"] + d["ask"] * p
    return {"status": "PARTIAL" if opts.get("partial") else "CONFIRMED", **d}


def _swap_event(
    s: dict[str, Any],
    c: dict[str, Any],
    e: dict[str, Any],
    *,
    bin_map: dict[int, dict[str, Any]] | None = None,
    record_fill: bool = True,
) -> dict[str, Any]:
    bid = e["bin"]
    p = price(c, bid)
    q = _finite(e["baseQty"], "swap baseQty")
    ext_raw = e.get("externalLiquiditySol")
    ext = _finite(ext_raw if ext_raw is not None else s["poolBins"].get(bid), "external liquidity", EPS)
    fx = _finite(e["mmFeeX"], "MM fee X")
    fy = _finite(e["mmFeeY"], "MM fee Y")
    if bin_map is not None:
        b = bin_map.get(bid)
    else:
        b = next((x for x in s["bins"] if x["id"] == bid), None)
    if not b or b["liquidity"] < EPS or q == 0:
        return {"status": "NO_ACTIVE_EXPOSURE", "requestedBaseQty": 0.0, "filledBaseQty": 0.0}
    share = b["liquidity"] / (ext + b["liquidity"])
    if share > c["maxBinShare"] + EPS:
        s["quality"].append({"id": e["id"], "reason": "FROZEN_PATH_SHARE_LIMIT", "share": share})
        return {"status": "SHARE_LIMIT", "requestedBaseQty": 0.0, "filledBaseQty": 0.0, "share": share}
    requested = q * share
    amount = min(requested, b["y"] / p if e["side"] == "LP_BUY" else b["x"])
    if amount < EPS:
        return {"status": "INVENTORY_UNAVAILABLE", "requestedBaseQty": requested, "filledBaseQty": 0.0, "share": share}
    d = amount if e["side"] == "LP_BUY" else -amount
    # In paperTargetMode forecast steps, intra-step two-way churn earns fee proportional to bin share
    # while net inventory conversion remains strictly bounded by single-side bin inventory `amount`.
    ratio = (requested / q) if (e.get("intraStepChurn") is True and requested > amount) else (amount / q)
    fee_x = fx * ratio
    fee_y = fy * ratio
    b["x"] = max(0.0, b["x"] + d)
    b["y"] = max(0.0, b["y"] - d * p)
    s["pendingFees"]["x"] += fee_x
    s["pendingFees"]["y"] += fee_y
    s["feesEarned"]["x"] += fee_x
    s["feesEarned"]["y"] += fee_y
    if record_fill:
        ref = s["market"]["ref"]["price"] if fresh(s, c, e["t"]) else None
        s["fills"].append(
            {
                "id": e["id"],
                "t": e["t"],
                "kind": "LP",
                "bin": bid,
                "q": d,
                "price": p,
                "reference": ref,
                "feeX": fee_x,
                "feeY": fee_y,
                "share": share,
            }
        )
    return {"status": "INVENTORY_LIMITED" if amount + EPS < requested else "FILLED_PROXY", "requestedBaseQty": requested, "filledBaseQty": amount, "share": share}


def _record(s: dict[str, Any], p: float, t: float) -> None:
    v = nav(s, p)
    adjusted = v - s["externalFlows"]
    peak = max([s["initialNav"], *[x["adjusted"] for x in s["curve"]], adjusted])
    s["curve"].append({"t": t, "nav": v, "adjusted": adjusted, "drawdown": ((peak - adjusted) / peak) if peak > EPS else 0.0, **balances(s)})


def event(
    s: dict[str, Any],
    c: dict[str, Any],
    e: dict[str, Any],
    record_risk: bool = True,
    *,
    precomputed_refs: dict[int, dict[str, Any]] | None = None,
    bin_map: dict[int, dict[str, Any]] | None = None,
    sim_fast: bool = False,
) -> dict[str, Any] | None:
    eid = e["id"]
    if eid in s["seen"]:
        raise ValueError("duplicate event")
    s["seen"].add(eid)
    s["lastTime"] = e["t"]
    fill_res = None
    et = e["type"]
    if et == "MARKET":
        if not s["pool"]:
            s["pool"] = e["pool"]
        ref = precomputed_refs.get(id(e)) if precomputed_refs is not None else None
        if ref is None:
            ref = reference(e, c)
        s["market"] = {**e, "ref": ref}
        if ref["valid"]:
            if not sim_fast:
                s["history"].append(s["market"])
                mature(s, c, s["market"])
        else:
            s["quality"].append({"id": eid, "reason": ref["reason"]})
    elif et == "SWAP":
        fill_res = _swap_event(s, c, e, bin_map=bin_map, record_fill=not sim_fast)
    elif et == "POOL_STATE":
        s["poolBins"] = {int(b["id"]): _finite(b["externalLiquiditySol"], "external liquidity", EPS) for b in e["bins"]}
    elif et == "LIQUIDITY_UPDATE":
        s["poolBins"][int(e["bin"])] = _finite(e["externalLiquiditySol"], "external liquidity", EPS)
    elif et == "REWARD":
        if s["bins"]:
            rx = _finite(e.get("x", 0.0), "reward x")
            ry = _finite(e.get("y", 0.0), "reward y")
            s["pendingFees"]["x"] += rx
            s["pendingFees"]["y"] += ry
            s["rewardsEarned"]["x"] += rx
            s["rewardsEarned"]["y"] += ry
    else:
        raise ValueError("unknown event type")
    if record_risk and fresh(s, c, e["t"]):
        _record(s, s["market"]["ref"]["price"], e["t"])
        r = risk(s, c, s["market"]["ref"]["price"])
        if r["violations"]:
            s["riskLog"].append({"t": e["t"], "event": eid, **r})
    return fill_res


def _clone_state_for_sim(s: dict[str, Any], history_keep: int = 64, *, lightweight: bool = False) -> dict[str, Any]:
    """Fast structural clone for scenario evaluation without deep-copying immutable history/poolBins."""
    return {
        "wallet": {"x": s["wallet"]["x"], "y": s["wallet"]["y"]},
        "bins": [{"id": b["id"], "x": b["x"], "y": b["y"], "liquidity": b["liquidity"]} for b in s["bins"]],
        "pendingFees": {"x": s["pendingFees"]["x"], "y": s["pendingFees"]["y"]},
        "feesEarned": {"x": s["feesEarned"]["x"], "y": s["feesEarned"]["y"]},
        "rewardsEarned": {"x": s["rewardsEarned"]["x"], "y": s["rewardsEarned"]["y"]},
        "poolBins": s["poolBins"],
        "claimed": {"x": s["claimed"]["x"], "y": s["claimed"]["y"]},
        "fills": [] if lightweight else [dict(f) for f in s["fills"]],
        "marks": [] if lightweight else list(s["marks"]),
        "market": s["market"],
        "history": [] if lightweight else s["history"][-history_keep:],
        "baseline": {"x": s["baseline"]["x"], "y": s["baseline"]["y"]},
        "initialNav": s["initialNav"],
        "externalFlows": s["externalFlows"],
        "cost": s["cost"],
        "turnover": s["turnover"],
        "rebalances": s["rebalances"],
        "receipts": [] if lightweight else list(s["receipts"]),
        "pending": None if s.get("pending") is None else copy.deepcopy(s["pending"]),
        "lastActionTime": s["lastActionTime"],
        "curve": [],
        "seen": set() if lightweight else (set(s["seen"]) if isinstance(s.get("seen"), set) else set()),
        "lastTime": s["lastTime"],
        "quality": [] if lightweight else list(s["quality"]),
        "status": s["status"],
        "decisions": s["decisions"],
        "allowDispose": s["allowDispose"],
        "pool": s["pool"],
        "goal": s["goal"],
        "riskLog": [],
        "rebalanceTurnover": s["rebalanceTurnover"],
    }


def execute_pending(s: dict[str, Any], c: dict[str, Any], t: float, record_curve: bool = True) -> None:
    op = s.get("pending")
    if not op:
        return
    if op["expires"] is not None and t > op["expires"]:
        s["pending"] = None
        s["receipts"].append({"id": op["id"], "t": t, "action": op["action"]["type"], "status": "EXPIRED"})
        return
    if t < op["due"]:
        return
    s["pending"] = None
    trial = _clone_state_for_sim(s, history_keep=c["regimeLookback"])
    trial["pending"] = None
    try:
        res = apply_action(trial, c, op["action"], t, op["options"])
        modeled_cost = trial["cost"] - s["cost"]
        modeled_turn = trial["turnover"] + trial["rebalanceTurnover"] - s["turnover"] - s["rebalanceTurnover"]
        if op["action"]["type"] in ("OPEN", "ADD", "REPOSITION") and res.get("status") != "FAILED" and res.get("reason") != "REMOVED_NOT_REDEPLOYED":
            if not trial.get("market", {}).get("ref", {}).get("valid"):
                raise ValueError("invalid execution reference")
            r = risk(trial, c, trial["market"]["ref"]["price"])
            g = classify(trial, c)
            if not fresh(trial, c, t):
                raise ValueError("stale execution reference")
            if trial["rebalances"] > c["maxRebalances"] or trial["rebalanceTurnover"] + trial["turnover"] > c["maxTurnoverSol"]:
                raise ValueError("turnover budget exceeded")
            if "TOXIC_BID" in g["flags"] and any(b["y"] > EPS for b in trial["bins"]):
                raise ValueError("toxic bid blocked")
            if "TOXIC_ASK" in g["flags"] and any(b["x"] > EPS for b in trial["bins"]):
                raise ValueError("toxic ask blocked")
            if r["violations"]:
                raise ValueError("execution risk: " + ",".join(r["violations"]))
            if not market_admission(g):
                raise ValueError("market admission changed")
        s.clear()
        s.update(trial)
        s["lastActionTime"] = t
        s["receipts"].append(
            {
                "id": op["id"],
                "t": t,
                "action": op["action"]["type"],
                **res,
                "modeledCostSol": modeled_cost,
                "modeledTurnoverSol": modeled_turn,
            }
        )
        if record_curve and fresh(s, c, t):
            _record(s, s["market"]["ref"]["price"], t)
    except Exception as err:
        s["pending"] = None
        s["receipts"].append({"id": op["id"], "t": t, "action": op["action"]["type"], "status": "REJECTED", "reason": str(err)})


def submit(s: dict[str, Any], c: dict[str, Any], action: dict[str, Any], t: float, options: dict[str, Any] | None = None) -> None:
    if s.get("pending"):
        raise ValueError("operation already pending")
    opts = copy.deepcopy(options or {})
    oid = f"operation:{len(s['receipts'])}"
    exp = None if opts.get("expiresAfterSeconds") is None else t + _finite(opts["expiresAfterSeconds"], "expiry")
    s["pending"] = {"id": oid, "action": copy.deepcopy(action), "due": t + c["executionDelaySeconds"], "expires": exp, "options": opts}
    s["receipts"].append({"id": oid, "t": t, "action": action["type"], "status": "SUBMITTED"})
    if c["executionDelaySeconds"] == 0:
        execute_pending(s, c, t)


def forecast(s: dict[str, Any], c: dict[str, Any]) -> list[dict[str, Any]]:
    m = s["market"]
    p = m["ref"]["price"]
    mid = bin_id(c, p)
    step = 1.0 + c["binStepBps"] / 10000.0
    is_paper = m.get("paperTargetMode") is True
    flow_window = m.get("flowWindowSeconds") if _is_finite_num(m.get("flowWindowSeconds")) and m["flowWindowSeconds"] > 0 else None
    step_seconds = c["forecastHorizonSeconds"] / c["forecastSteps"]
    realization_scale = (0.80 if c["binStepBps"] <= 30 else 0.62) if is_paper else 1.0
    decay_exp = 0.08 if c["binStepBps"] <= 30 else 0.30
    horizon_scale = ((2.0 * flow_window / max(2.0 * flow_window, c["forecastHorizonSeconds"])) ** decay_exp) * realization_scale if (is_paper and flow_window) else 1.0
    step_volume = (
        _finite(m["flowSol"], "forecast observed flow") * step_seconds / flow_window * horizon_scale
        if (flow_window and _is_finite_num(m.get("flowSol")))
        else 0.0
    )
    g = classify(s, c)
    vol = g["features"].get("volatility") or 0.02
    amp = int(_clip(_js_round(vol / math.log(step)), 2, 8))
    drift = 1 if g["regime"] == "UPTREND" else (-1 if g["regime"] == "DOWNTREND" else 0)
    steps = c["forecastSteps"]
    half_step = max(1, _js_round(amp / 2.0))
    half_n = max(1.0, steps / 2.0)
    rem_n = max(1.0, steps - half_n)
    stress_end = max(2, _js_round(amp * 1.5))
    drift_off = lambda i: drift * _js_round(i * half_step / steps)

    emp_paths = m.get("empiricalBinPaths")
    use_emp = (
        is_paper
        and isinstance(emp_paths, list)
        and len(emp_paths) == 5
        and all(isinstance(row, list) and len(row) >= 1 for row in emp_paths)
    )
    if use_emp:
        emp_weights = (0.15, 0.225, 0.25, 0.225, 0.15)
        patterns = [
            (f"emp_q{idx}", emp_weights[idx], (lambda p_row: lambda i: int(p_row[min(i - 1, len(p_row) - 1)]))(emp_paths[idx]))
            for idx in range(5)
        ]
    else:
        patterns = [
            ("range", 0.30, lambda i: _js_round(amp * math.sin(i * math.pi / 2.0))),
            ("up", 0.20, lambda i: _js_round(i * half_step / half_n)),
            ("down", 0.20, lambda i: -_js_round(i * half_step / half_n)),
            (
                "whipsaw",
                0.20,
                lambda i: _js_round(i * half_step / half_n)
                if i <= half_n
                else _js_round((steps - i) * half_step / rem_n),
            ),
            ("stress", 0.10, lambda i: -_js_round(i * stress_end / steps)),
        ]
    out = []
    for j, (name, weight, fn) in enumerate(patterns):
        events_list: list[dict[str, Any]] = []
        modeled_vol = 0.0
        missing_liq = 0
        crossed = 0
        missing_crossed = 0
        missing_ids: set[int] = set()
        for i in range(1, steps + 1):
            add_drift = (not use_emp) and (j in (0, 3))
            prev_offset = 0 if i == 1 else (fn(i - 1) + (drift_off(i - 1) if add_drift else 0))
            cur_offset = fn(i) + (drift_off(i) if add_drift else 0)
            bid = mid + cur_offset
            previous = mid + prev_offset
            px = price(c, bid)
            t = s["lastTime"] + c["forecastHorizonSeconds"] * i / steps
            events_list.append(
                {
                    "type": "MARKET",
                    "id": f"f{j}m{i}",
                    "t": t,
                    "pool": m["pool"],
                    "references": [
                        {"pool": "scenario-a", "price": px, "depth": max(10.0, m["ref"]["depth"] / 2.0), "availableAt": t},
                        {"pool": "scenario-b", "price": px, "depth": max(10.0, m["ref"]["depth"] / 2.0), "availableAt": t},
                    ],
                    "exitDepth": m.get("exitDepth"),
                    "tokenSafe": m.get("tokenSafe"),
                    "holderShare": m.get("holderShare"),
                    "holderOutflow": m.get("holderOutflow"),
                    "buyImbalance": m.get("buyImbalance"),
                    "flowSol": m.get("flowSol"),
                    "flowWindowSeconds": flow_window,
                    "paperTargetMode": is_paper,
                    "targetReference": {
                        "pool": m["pool"],
                        "price": px,
                        "depth": m.get("exitDepth"),
                        "basis": "TARGET_BIN_SNAPSHOT",
                        "observedAt": t,
                        "availableAt": t,
                    },
                }
            )
            def _target_liq(k: int) -> float | None:
                val = s["poolBins"].get(k)
                if val is not None:
                    return val
                if m["pool"] == "DEMO_POOL" and m.get("syntheticFixture") is True:
                    return 80.0
                return None

            ext = _target_liq(bid)
            crossed_eligible: list[tuple[int, float]] = []
            for k in range(min(previous, bid) + 1, max(previous, bid)):
                crossed += 1
                lv = _target_liq(k)
                if not _is_finite_num(lv) or lv <= 0:
                    missing_crossed += 1
                    missing_ids.add(k)
                else:
                    crossed_eligible.append((k, float(lv)))
            if step_volume <= 0:
                continue
            if not _is_finite_num(ext) or ext <= 0:
                missing_liq += 1
                missing_ids.add(bid)
                continue
            fill_bins = crossed_eligible + [(bid, float(ext))]
            base_side = "LP_SELL" if cur_offset >= prev_offset else "LP_BUY"
            if is_paper and len(fill_bins) == 1:
                raw_band: list[tuple[int, float, float, str]] = [(bid, float(ext), 0.50, base_side)]
                l_ext = _target_liq(bid - 1)
                r_ext = _target_liq(bid + 1)
                if _is_finite_num(l_ext) and l_ext > 0:
                    raw_band.append((bid - 1, float(l_ext), 0.25, "LP_BUY" if (bid - 1) < mid else base_side))
                if _is_finite_num(r_ext) and r_ext > 0:
                    raw_band.append((bid + 1, float(r_ext), 0.25, "LP_SELL" if (bid + 1) > mid else base_side))
                w_tot = sum(x[2] for x in raw_band)
                weighted_bins = [(x[0], x[1], step_volume * (x[2] / w_tot), x[3]) for x in raw_band]
            else:
                v_each = step_volume / len(fill_bins)
                weighted_bins = [(fb_id, fb_ext, v_each, base_side) for fb_id, fb_ext in fill_bins]

            for b_idx, (fb_id, fb_ext, bin_vol, side) in enumerate(weighted_bins):
                b_px = price(c, fb_id)
                qty = bin_vol / b_px
                fee = qty * c["feeBps"] / 10000.0 * (1.0 - c["protocolShare"])
                ev_swap: dict[str, Any] = {
                    "type": "SWAP",
                    "id": f"f{j}s{i}_{b_idx}",
                    "t": t,
                    "bin": fb_id,
                    "side": side,
                    "baseQty": qty,
                    "externalLiquiditySol": fb_ext,
                    "mmFeeX": fee if side == "LP_BUY" else 0.0,
                    "mmFeeY": (fee * b_px) if side == "LP_SELL" else 0.0,
                }
                if is_paper and (bin_vol > 0.5 * fb_ext or step_seconds >= 180.0):
                    ev_swap["intraStepChurn"] = True
                events_list.append(ev_swap)
            modeled_vol += step_volume
        out.append(
            {
                "name": name,
                "weight": weight,
                "events": events_list,
                "volumeDiagnostic": {
                    "flowWindowSeconds": flow_window,
                    "projectedVolumeSol": step_volume * steps,
                    "modeledVolumeSol": modeled_vol,
                    "missingLiquiditySteps": missing_liq,
                    "crossedBins": crossed,
                    "missingCrossedBins": missing_crossed,
                    "missingBinIds": sorted(missing_ids),
                },
            }
        )
    return out


def empirical_forecast(
    s: dict[str, Any],
    c: dict[str, Any],
    empirical_bin_paths: list[list[int]],
    weights_override: list[float] | None = None,
) -> list[dict[str, Any]]:
    """O01 Ablation forecast using empirical Train bin-offset quantiles instead of synthetic 5-path."""
    if not empirical_bin_paths:
        return forecast(s, c)
    m = s["market"]
    p = m["ref"]["price"]
    mid = bin_id(c, p)
    flow_window = m.get("flowWindowSeconds") if _is_finite_num(m.get("flowWindowSeconds")) and m["flowWindowSeconds"] > 0 else None
    step_seconds = c["forecastHorizonSeconds"] / c["forecastSteps"]
    step_volume = (_finite(m["flowSol"], "forecast observed flow") * step_seconds / flow_window) if (flow_window and _is_finite_num(m.get("flowSol"))) else 0.0
    steps = c["forecastSteps"]
    out = []
    for j, path in enumerate(empirical_bin_paths):
        events_list: list[dict[str, Any]] = []
        modeled_vol = 0.0
        for i in range(1, steps + 1):
            cur_off = path[min(i - 1, len(path) - 1)]
            prev_off = 0 if i == 1 else path[min(i - 2, len(path) - 1)]
            bid = mid + cur_off
            px = price(c, bid)
            t = s["lastTime"] + c["forecastHorizonSeconds"] * i / steps
            events_list.append(
                {
                    "type": "MARKET",
                    "id": f"e{j}m{i}",
                    "t": t,
                    "pool": m["pool"],
                    "references": [],
                    "exitDepth": m.get("exitDepth"),
                    "tokenSafe": m.get("tokenSafe"),
                    "holderShare": m.get("holderShare"),
                    "holderOutflow": m.get("holderOutflow"),
                    "buyImbalance": m.get("buyImbalance"),
                    "flowSol": m.get("flowSol"),
                    "flowWindowSeconds": flow_window,
                    "paperTargetMode": True,
                    "targetReference": {
                        "pool": m["pool"],
                        "price": px,
                        "depth": m.get("exitDepth"),
                        "basis": "TARGET_BIN_SNAPSHOT",
                        "observedAt": t,
                        "availableAt": t,
                    },
                }
            )
            ext = s["poolBins"].get(bid)
            if step_volume > 0 and _is_finite_num(ext) and ext > 0:
                qty = step_volume / px
                side = "LP_SELL" if cur_off >= prev_off else "LP_BUY"
                fee = qty * c["feeBps"] / 10000.0 * (1.0 - c["protocolShare"])
                events_list.append(
                    {
                        "type": "SWAP",
                        "id": f"e{j}s{i}",
                        "t": t,
                        "bin": bid,
                        "side": side,
                        "baseQty": qty,
                        "externalLiquiditySol": ext,
                        "mmFeeX": fee if side == "LP_BUY" else 0.0,
                        "mmFeeY": (fee * px) if side == "LP_SELL" else 0.0,
                    }
                )
                modeled_vol += step_volume
        w = weights_override[j] if weights_override else 1.0 / len(empirical_bin_paths)
        out.append({"name": f"emp_{j}", "weight": w, "events": events_list, "volumeDiagnostic": {"flowWindowSeconds": flow_window, "modeledVolumeSol": modeled_vol}})
    return out


def evaluate(
    s: dict[str, Any],
    c: dict[str, Any],
    action: dict[str, Any],
    scenarios: list[dict[str, Any]],
    mapped_start: dict[str, Any] | None = None,
    pre_filter: Callable[[list[dict[str, Any]]], str | None] | None = None,
    *,
    precomputed_regime: dict[str, Any] | None = None,
    precomputed_refs: dict[int, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    try:
        if not fresh(s, c):
            raise ValueError("REFERENCE_UNAVAILABLE_OR_STALE")
        if not scenarios or any(not v.get("events") for v in scenarios):
            raise ValueError("SCENARIO_SAMPLE_EMPTY")
        p = s["market"]["ref"]["price"]
        hold_balances = balances(s)
        base = hold_balances["x"] * p + hold_balances["y"]
        if not math.isfinite(base) or base <= 0:
            raise ValueError("SCENARIO_BASE_INVALID")

        start = _clone_state_for_sim(
            mapped_start if mapped_start is not None else s,
            history_keep=c["regimeLookback"],
            lightweight=(precomputed_regime is not None),
        )
        start["pending"] = None
        if mapped_start is None:
            apply_action(start, c, action, s["lastTime"])

        g = precomputed_regime if precomputed_regime is not None else classify(start, c)
        rr = risk(start, c, p)
        if action["type"] in ("OPEN", "ADD", "REPOSITION"):
            if not start["bins"]:
                raise ValueError("EMPTY_DEPLOYMENT")
            if not s["market"].get("paperTargetMode") and any(
                v.get("volumeDiagnostic") and (not v["volumeDiagnostic"].get("flowWindowSeconds") or v["volumeDiagnostic"].get("modeledVolumeSol", 0) <= 0)
                for v in scenarios
            ):
                raise ValueError("FORECAST_VOLUME_EVIDENCE_UNAVAILABLE")
            if not s["market"].get("paperTargetMode") and any(
                v.get("volumeDiagnostic") and (v["volumeDiagnostic"].get("missingLiquiditySteps", 0) > 0 or v["volumeDiagnostic"].get("missingCrossedBins", 0) > 0)
                for v in scenarios
            ):
                raise ValueError("FORECAST_LIQUIDITY_COVERAGE_INCOMPLETE")
            if start["turnover"] + start["rebalanceTurnover"] > c["maxTurnoverSol"] or start["rebalances"] > c["maxRebalances"]:
                raise ValueError("REBALANCE_BUDGET")
            if not market_admission(g):
                raise ValueError("MARKET_ADMISSION")
            if "TOXIC_BID" in g["flags"] and sum(b["y"] for b in start["bins"]) > EPS:
                raise ValueError("TOXIC_BID")
            if "TOXIC_ASK" in g["flags"] and sum(b["x"] for b in start["bins"]) > EPS:
                raise ValueError("TOXIC_ASK")
        if rr["violations"]:
            raise ValueError(",".join(rr["violations"]))
        if pre_filter is not None and action["type"] in ("OPEN", "ADD", "REPOSITION"):
            err = pre_filter(start["bins"])
            if err is not None:
                raise ValueError(err)

        if precomputed_refs is None:
            precomputed_refs = {
                id(e): reference(e, c)
                for sc in scenarios
                for e in sc["events"]
                if e.get("type") == "MARKET"
            }

        s_fee_x = s["feesEarned"]["x"]
        s_fee_y = s["feesEarned"]["y"]
        s_cost = s["cost"]
        s_base_x = s["baseline"]["x"]
        s_base_y = s["baseline"]["y"]
        s_ext_flows = s["externalFlows"]
        hold_x = hold_balances["x"]
        hold_y = hold_balances["y"]
        max_ref_age = c["maxReferenceAge"]
        src_state = start if mapped_start is not None else s
        need_submit = mapped_start is None and action["type"] not in ("HOLD", "NO_LP")
        s_last_time = s["lastTime"]

        out = []
        for sc in scenarios:
            sim = _clone_state_for_sim(src_state, history_keep=0, lightweight=True)
            sim["pending"] = None
            sim["lastTime"] = s_last_time
            if need_submit:
                submit(sim, c, action, s_last_time)
            bin_map = {b["id"]: b for b in sim["bins"]}
            min_nav = base
            peak_nav = base
            max_dd = 0.0
            max_alpha_shortfall = 0.0
            unobserved = 0

            # Initial observation at s_last_time (already verified fresh above)
            m0 = sim["market"]
            if m0 and m0["ref"]["valid"] and m0["t"] <= s_last_time <= m0["ref"]["expiresAt"] and s_last_time - m0["t"] <= max_ref_age:
                px = m0["ref"]["price"]
                v = nav(sim, px)
                static_nav = hold_x * px + hold_y
                if v < min_nav:
                    min_nav = v
                if v > peak_nav:
                    peak_nav = v
                dd = peak_nav - v
                if dd > max_dd:
                    max_dd = dd
                ash = static_nav - v
                if ash > max_alpha_shortfall:
                    max_alpha_shortfall = ash
            else:
                unobserved += 1

            for e in sc["events"]:
                event(sim, c, e, record_risk=False, precomputed_refs=precomputed_refs, bin_map=bin_map, sim_fast=True)
                t_now = sim["lastTime"]
                m_cur = sim["market"]
                if m_cur and m_cur["ref"]["valid"] and m_cur["t"] <= t_now <= m_cur["ref"]["expiresAt"] and t_now - m_cur["t"] <= max_ref_age:
                    px = m_cur["ref"]["price"]
                    v = nav(sim, px)
                    static_nav = hold_x * px + hold_y
                    if v < min_nav:
                        min_nav = v
                    if v > peak_nav:
                        peak_nav = v
                    dd = peak_nav - v
                    if dd > max_dd:
                        max_dd = dd
                    ash = static_nav - v
                    if ash > max_alpha_shortfall:
                        max_alpha_shortfall = ash
                else:
                    unobserved += 1
                if sim["pending"] is not None:
                    before_p = sim["pending"]
                    execute_pending(sim, c, e["t"], record_curve=False)
                    if sim["pending"] is not before_p:
                        bin_map = {b["id"]: b for b in sim["bins"]}
                        t_now = sim["lastTime"]
                        m_cur = sim["market"]
                        if m_cur and m_cur["ref"]["valid"] and m_cur["t"] <= t_now <= m_cur["ref"]["expiresAt"] and t_now - m_cur["t"] <= max_ref_age:
                            px = m_cur["ref"]["price"]
                            v = nav(sim, px)
                            static_nav = hold_x * px + hold_y
                            if v < min_nav:
                                min_nav = v
                            if v > peak_nav:
                                peak_nav = v
                            dd = peak_nav - v
                            if dd > max_dd:
                                max_dd = dd
                            ash = static_nav - v
                            if ash > max_alpha_shortfall:
                                max_alpha_shortfall = ash
                        else:
                            unobserved += 1

            if sim["pending"] or any(
                r.get("status") in ("REJECTED", "FAILED", "EXPIRED", "PARTIAL")
                for r in sim["receipts"]
            ):
                raise ValueError("SCENARIO_EXECUTION_UNAVAILABLE")
            if not fresh(sim, c):
                raise ValueError("SCENARIO_END_REFERENCE_UNAVAILABLE")
            if unobserved:
                raise ValueError("SCENARIO_PATH_REFERENCE_UNAVAILABLE")
            if any(q.get("reason") == "FROZEN_PATH_SHARE_LIMIT" for q in sim["quality"]):
                raise ValueError("FROZEN_PATH_SHARE_LIMIT")

            end_p = sim["market"]["ref"]["price"]
            end_bal = balances(sim)
            end_nav = end_bal["x"] * end_p + end_bal["y"]
            end_hodl = s_base_x * end_p + s_base_y
            end_alpha = end_nav - end_hodl - sim["externalFlows"]
            end_ratio = (end_bal["x"] * end_p / end_nav) if end_nav > EPS else 0.0
            end_fee = sim["feesEarned"]["x"] * end_p + sim["feesEarned"]["y"]

            before_nav = hold_x * end_p + hold_y
            before_alpha = before_nav - end_hodl - s_ext_flows
            before_fee = s_fee_x * end_p + s_fee_y

            out.append(
                {
                    "name": sc["name"],
                    "incrementalAlpha": end_alpha - before_alpha,
                    "pnl": end_nav - base,
                    "loss": max(0.0, base - min_nav),
                    "alphaLoss": max(0.0, max_alpha_shortfall),
                    "terminalLoss": max(0.0, base - end_nav),
                    "ratio": end_ratio,
                    "fee": end_fee - before_fee,
                    "cost": sim["cost"] - s_cost,
                }
            )

        raw_w = [float(sc["weight"]) if _is_finite_num(sc.get("weight")) and sc["weight"] > 0 else 1.0 / len(scenarios) for sc in scenarios]
        w_sum = sum(raw_w)
        norm_w = [wi / w_sum for wi in raw_w]
        for a_item, wi in zip(out, norm_w):
            a_item["weight"] = wi
        mean = lambda fn: sum(fn(a) * wi for a, wi in zip(out, norm_w))
        tail = cvar([a["loss"] for a in out], c["beta"], norm_w)
        alpha_cvar = cvar([a["alphaLoss"] for a in out], c["beta"], norm_w)
        term_cvar = cvar([a["terminalLoss"] for a in out], c["beta"], norm_w)
        utility = mean(lambda a: a["incrementalAlpha"]) - c["lambda"] * alpha_cvar - c["kappaSol"] * mean(
            lambda a: (a["ratio"] - c["targetRatio"]) ** 2
        )
        return {
            "action": action,
            "feasible": True,
            "utility": utility,
            "expectedPnl": mean(lambda a: a["pnl"]),
            "expectedAlpha": mean(lambda a: a["incrementalAlpha"]),
            "expectedFee": mean(lambda a: a["fee"]),
            "expectedOperationCost": mean(lambda a: a["cost"]),
            "cvar": tail,
            "alphaCvar": alpha_cvar,
            "terminalCvar": term_cvar,
            "allocation": [{"id": b["id"], "x": b["x"], "y": b["y"], "liquidity": b["liquidity"]} for b in start["bins"]],
            "scenarios": out,
            "risk": rr,
        }
    except Exception as err:
        return {"action": action, "feasible": False, "reason": str(err)}


def compare_with_hold(candidate: dict[str, Any], hold: dict[str, Any], c: dict[str, Any]) -> dict[str, Any]:
    if (
        not candidate.get("feasible")
        or not hold.get("feasible")
        or len(candidate.get("scenarios", [])) == 0
        or len(candidate.get("scenarios", [])) != len(hold.get("scenarios", []))
    ):
        return {"status": "HOLD_COMPARISON_UNAVAILABLE", "eligible": False}
    rows = []
    for x, h in zip(candidate["scenarios"], hold["scenarios"]):
        if x["name"] != h["name"]:
            return {"status": "HOLD_COMPARISON_UNAVAILABLE", "eligible": False}
        w = float(x["weight"]) if _is_finite_num(x.get("weight")) and x["weight"] > 0 else 1.0 / len(candidate["scenarios"])
        rows.append(
            {
                "name": x["name"],
                "weight": w,
                "netPnlDeltaSol": x["pnl"] - h["pnl"],
                "operationCostDeltaSol": x["cost"] - h["cost"],
                "feeDeltaSol": x["fee"] - h["fee"],
            }
        )
    w_sum = sum(r["weight"] for r in rows)
    net = sum(r["netPnlDeltaSol"] * r["weight"] for r in rows) / w_sum
    utility_delta = candidate["utility"] - hold["utility"]
    margin = c["minImprovementSol"] + c["uncertaintySol"]
    return {
        "status": "MATCHED_SYNTHETIC_HOLD_COMPARISON",
        "eligible": net > EPS and utility_delta > margin,
        "netPnlDeltaSol": net,
        "utilityDelta": utility_delta,
        "requiredUtilityMarginSol": margin,
    }


def candidate_plans(
    s: dict[str, Any],
    c: dict[str, Any],
    mode: str = "adaptive",
    allow_acquire_sol: bool = True,
    *,
    precomputed_regime: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    g = precomputed_regime if precomputed_regime is not None else classify(s, c)
    is_open = len(s["bins"]) > 0
    plans: list[dict[str, Any]] = [{"type": "HOLD" if is_open else "NO_LP"}]
    if is_open:
        plans.append({"type": "REDUCE", "fraction": 0.5})
        plans.append({"type": "REMOVE_AND_HOLD"})
    if s.get("allowDispose") and balances(s)["x"] > EPS:
        plans.append({"type": "REMOVE_AND_DISPOSE"})
    shapes = ("spot", "curve", "bid_ask", "hybrid", "asymmetric") if mode == "adaptive" else ("asymmetric" if mode == "asymmetric" else mode,)
    widths = (2, 4, 8) if mode == "adaptive" else (4,)
    sizes = (0.5, 0.9) if mode == "adaptive" else (1.0,)
    for shape in shapes:
        for width in widths:
            for size in sizes:
                is_asym = shape == "asymmetric"
                spec = {
                    "shape": "hybrid" if is_asym else shape,
                    "width": width,
                    "bidFraction": 0.0 if (g["regime"] == "DOWNTREND" or "TOXIC_BID" in g["flags"]) else size,
                    "askFraction": 0.0 if "TOXIC_ASK" in g["flags"] else (0.25 * size if is_asym and g["regime"] == "UPTREND" else 0.7 * size),
                    "active": 0.2 if shape == "curve" else (0.1 if shape == "spot" else 0.0),
                    "alphaBid": 0.75 if is_asym else 0.5,
                    "alphaAsk": 0.25 if is_asym else 0.5,
                    "skewBid": -1.0 if is_asym else 0.0,
                    "skewAsk": 1.0 if is_asym else 0.0,
                }
                action = {"type": "REPOSITION" if is_open else "OPEN", "label": shape, "spec": spec}
                plans.append(action)
                if allow_acquire_sol and not is_open and balances(s)["x"] < EPS and s["wallet"]["y"] > c["minSolReserve"]:
                    plans.append({**action, "acquireSol": (s["wallet"]["y"] - c["minSolReserve"]) * 0.25, "label": f"{shape}+initial_inventory"})
    if mode == "adaptive":
        for a in (0.0, 0.25, 0.5, 0.75, 1.0):
            for b in (0.0, 0.25, 0.5, 0.75, 1.0):
                plans.append(
                    {
                        "type": "REPOSITION" if is_open else "OPEN",
                        "label": "hybrid_grid",
                        "spec": {
                            "shape": "hybrid",
                            "width": 4,
                            "bidFraction": 0.0 if (g["regime"] == "DOWNTREND" or "TOXIC_BID" in g["flags"]) else 0.5,
                            "askFraction": 0.0 if "TOXIC_ASK" in g["flags"] else 0.5,
                            "alphaBid": a,
                            "alphaAsk": b,
                            "active": 0.0,
                        },
                    }
                )
    return plans


def select_by_utility(
    rows: list[dict[str, Any]],
    base: dict[str, Any] | None,
    c: dict[str, Any],
    score_key: str = "utility",
    require_baseline: bool = True,
) -> dict[str, Any] | None:
    def _valid(r: dict[str, Any] | None) -> bool:
        return bool(r and r.get("feasible") is True and isinstance(r.get(score_key), (int, float)) and math.isfinite(r[score_key]))

    baseline = base if _valid(base) else None
    if require_baseline and not baseline:
        return None
    ranked = sorted([r for r in rows if r is not base and _valid(r)], key=lambda x: x[score_key], reverse=True)
    best = ranked[0] if ranked else None
    if not baseline:
        return best
    if best and best[score_key] - baseline[score_key] > c["minImprovementSol"] + c["uncertaintySol"]:
        return best
    return baseline


def decide(
    s: dict[str, Any],
    c: dict[str, Any],
    mode: str = "adaptive",
    allow_acquire_sol: bool = True,
    forecast_fn: Callable[[dict[str, Any], dict[str, Any]], list[dict[str, Any]]] | None = None,
    allocation_filter: Callable[[dict[str, Any]], str | None] | None = None,
    skip_reposition_on_cooldown: bool = False,
) -> dict[str, Any]:
    if not fresh(s, c):
        return {"action": {"type": "REMOVE_AND_HOLD" if s["bins"] else "NO_LP"}, "reason": "UNKNOWN_REFERENCE", "candidates": [], "regime": "UNKNOWN"}
    g = classify(s, c)
    p = s["market"]["ref"]["price"]
    r = risk(s, c, p)
    prev_regime = s.get("lastRegime")
    s["lastRegime"] = g["regime"]
    if g["regime"] == "UNKNOWN" and not r["violations"] and "HOLDER_CONCENTRATION" not in g["flags"]:
        return {"action": {"type": "HOLD" if s["bins"] else "NO_LP"}, "reason": "WARMUP_OR_INSUFFICIENT_FEATURES", "regime": g["regime"], "risk": r, "candidates": []}
    if g["regime"] == "DEAD_RANGE" and not r["violations"] and "HOLDER_CONCENTRATION" not in g["flags"]:
        return {"action": {"type": "HOLD" if s["bins"] else "NO_LP"}, "reason": "DEAD_RANGE_HOLD_OR_WAIT", "regime": g["regime"], "risk": r, "candidates": []}
    if not market_admission(g):
        return {"action": {"type": "REMOVE_AND_HOLD" if s["bins"] else "NO_LP"}, "reason": "MARKET_GATE", "regime": g["regime"], "risk": r, "candidates": []}
    is_paper = s["market"].get("paperTargetMode") is True
    step_scale = _clip(c["binStepBps"] / 100.0, 0.12, 1.0) if (is_paper and c["binStepBps"] <= 50) else 1.0
    healthy_open = (
        is_paper
        and not s["bins"]
        and g["regime"] == "HEALTHY_RANGE"
        and "TOXIC_BID" not in g["flags"]
        and "TOXIC_ASK" not in g["flags"]
    )
    eff_hor = (
        int(_js_round(480.0 * min(15.0, (100.0 / max(10.0, float(c["binStepBps"]))) ** 1.65)))
        if (is_paper and c["binStepBps"] <= 50 and c["forecastHorizonSeconds"] == DEFAULTS["forecastHorizonSeconds"])
        else c["forecastHorizonSeconds"]
    )
    eval_c = (
        {**c, "forecastHorizonSeconds": eff_hor, "lambda": (c["lambda"] * step_scale) if healthy_open else c["lambda"]}
        if (is_paper and c["binStepBps"] <= 50)
        else c
    )
    sc = (forecast_fn or forecast)(s, eval_c)
    plans = candidate_plans(s, eval_c, mode, allow_acquire_sol=allow_acquire_sol, precomputed_regime=g)
    eff_cooldown = (
        max(c["cooldownSeconds"], 300)
        if (is_paper and c["binStepBps"] <= 30 and c["cooldownSeconds"] == DEFAULTS["cooldownSeconds"])
        else c["cooldownSeconds"]
    )
    reposition_blocked = bool(
        s["bins"]
        and (
            s["market"]["t"] - s["lastActionTime"] < eff_cooldown
            or s["rebalances"] >= c["maxRebalances"]
            or s["turnover"] + s["rebalanceTurnover"] >= c["maxTurnoverSol"]
        )
    )
    if skip_reposition_on_cooldown and reposition_blocked:
        plans = [a for a in plans if a["type"] != "REPOSITION"]
    pre_fn = (lambda bins: allocation_filter({"allocation": bins})) if allocation_filter is not None else None
    precomputed_refs = {
        id(e): reference(e, eval_c)
        for scen in sc
        for e in scen.get("events", ())
        for _ in (0,)
        if e.get("type") == "MARKET"
    }
    results = [
        evaluate(s, eval_c, a, sc, pre_filter=pre_fn, precomputed_regime=g, precomputed_refs=precomputed_refs)
        for a in plans
    ]
    base = results[0]
    raw_unc = reference_uncertainty(s, c)
    open_hurdle_scale = max(0.25, step_scale) if healthy_open else max(0.60, step_scale)
    eff_c = {
        **eval_c,
        "minImprovementSol": c["minImprovementSol"] * open_hurdle_scale,
        "uncertaintySol": raw_unc * open_hurdle_scale,
    }
    for row in results:
        if row["action"]["type"] == "REPOSITION" and row.get("feasible"):
            hc = compare_with_hold(row, base, eff_c)
            row["holdComparison"] = hc
            if not hc["eligible"]:
                row["feasible"] = False
                row["reason"] = "REPOSITION_NET_ADVANTAGE_NOT_ESTABLISHED"
    feasible = sorted([a for a in results if a.get("feasible")], key=lambda x: x["utility"], reverse=True)
    if not s["bins"] and not (base and base.get("feasible")):
        return {"action": {"type": "NO_LP"}, "reason": "BASELINE_UNAVAILABLE_NO_DEPLOYMENT", "regime": g["regime"], "risk": r, "candidates": results}
    if not feasible:
        return {"action": {"type": "REMOVE_AND_HOLD" if s["bins"] else "NO_LP"}, "reason": "RISK_BLOCKED", "regime": g["regime"], "risk": r, "candidates": results}
    best = select_by_utility(results, base, eff_c, require_baseline=not s["bins"])
    if best["action"]["type"] == "REPOSITION" and (
        s["market"]["t"] - s["lastActionTime"] < eff_cooldown
        or s["rebalances"] >= c["maxRebalances"]
        or s["turnover"] + s["rebalanceTurnover"] >= c["maxTurnoverSol"]
    ):
        if base and base.get("feasible"):
            best = base
        else:
            best = next((v for v in feasible if v["action"]["type"] != "REPOSITION"), {"action": {"type": "REMOVE_AND_HOLD"}, "feasible": False, "reason": "REBALANCE_BUDGET"})
    confirmed_downtrend = (g["regime"] == "DOWNTREND" and prev_regime == "DOWNTREND") or ("TOXIC_BID" in g["flags"])
    if is_paper and s["bins"] and best["action"]["type"] == "HOLD" and confirmed_downtrend:
        bid_exp_y = sum(b["y"] for b in s["bins"])
        tot_liq_y = sum(b["liquidity"] for b in s["bins"])
        if tot_liq_y > EPS and (bid_exp_y / tot_liq_y) > 0.15:
            rem_cand = next((v for v in feasible if v["action"]["type"] == "REMOVE_AND_HOLD"), None)
            if rem_cand is not None:
                return {
                    "action": rem_cand["action"],
                    "reason": "DOWNTREND_BID_PROTECTION",
                    "regime": g["regime"],
                    "risk": r,
                    "selected": rem_cand,
                    "candidates": results,
                }
    return {
        "action": best["action"],
        "reason": "BASELINE_WINS_OR_MARGIN" if best is base else "MAX_FEASIBLE_UTILITY",
        "regime": g["regime"],
        "risk": r,
        "selected": best,
        "candidates": results,
        "effectiveHorizonSeconds": eval_c["forecastHorizonSeconds"],
    }


@dataclass
class ReplayResult:
    mode: str
    config: dict[str, Any]
    initial_nav_y: float
    final_nav_y: float
    final_hodl_y: float
    net_alpha_y: float
    net_alpha_pct: float
    net_pnl_y: float
    net_pnl_pct: float
    gross_fee_y: float
    cost_y: float
    il_inventory_y: float
    max_drawdown_pct: float
    max_drawdown_y: float
    rebalances: int
    entries: int
    time_in_range_pct: float
    active_lp_pct: float
    risk_breaches: int
    score: float
    action_counts: dict[str, int] = field(default_factory=dict)
    rejection_counts: dict[str, int] = field(default_factory=dict)
    regime_counts: dict[str, int] = field(default_factory=dict)
    step_logs: list[dict[str, Any]] = field(default_factory=list)
    forecast_vs_realized_fees: list[tuple[float, float]] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def replay_segment_exact(
    segment: PoolSegment,
    cfg_overrides: dict[str, Any] | None = None,
    mode: str = "adaptive",
    initial_quote_y: float = 10.0,
    entry: str = "holding",
    forecast_fn: Callable[[dict[str, Any], dict[str, Any]], list[dict[str, Any]]] | None = None,
    record_steps: bool = True,
) -> ReplayResult:
    """Exact integer-precision observed-share Paper replay over a real PoolSegment."""
    snaps = [s for s in segment.snapshots if s.price_human is not None and s.price_human > 0]
    if len(snaps) < 2:
        raise ValueError("SEGMENT_TOO_SHORT")

    first = snaps[0]
    p0 = float(first.price_human)
    dx, dy = segment.decimals_x, segment.decimals_y
    anchor = segment.anchor_price
    base_cfg: dict[str, Any] = {
        "binStepBps": segment.bin_step,
        "anchorPrice": anchor,
        "maxInventoryTokens": max(200000.0, (initial_quote_y * 10.0) / p0),
        "maxLossSol": max(6.0, initial_quote_y * 0.8),
        "maxTurnoverSol": max(30.0, initial_quote_y * 4.0),
        "minSolReserve": min(1.0, initial_quote_y * 0.1),
    }
    if cfg_overrides:
        base_cfg.update(cfg_overrides)
    c = config(base_cfg)

    if entry == "holding":
        init_y_raw = scaled_float(initial_quote_y * 0.5, dy)
        init_x_raw = scaled_float((initial_quote_y * 0.5) / p0, dx)
    elif entry == "sol":
        init_y_raw = scaled_float(initial_quote_y, dy)
        init_x_raw = 0
    else:
        raise ValueError(f"UNSUPPORTED_ENTRY:{entry}")

    init_nav = raw_to_human(init_y_raw, dy) + raw_to_human(init_x_raw, dx) * p0
    ledger = PaperLedger(
        decimals_x=dx,
        decimals_y=dy,
        wallet_x_raw=init_x_raw,
        wallet_y_raw=init_y_raw,
        baseline_x_raw=init_x_raw,
        baseline_y_raw=init_y_raw,
        initial_nav_y=init_nav,
    )

    model_req = {
        "entry": "holding" if init_x_raw > 0 else "sol",
        "meme": raw_to_human(init_x_raw, dx),
        "sol": raw_to_human(init_y_raw, dy),
        "initialPrice": p0,
        "pool": segment.pool,
        "goal": "balanced",
        "allowDispose": False,
    }
    model = new_state(model_req, c)

    action_counts: Counter[str] = Counter()
    rejection_counts: Counter[str] = Counter()
    regime_counts: Counter[str] = Counter()
    step_logs: list[dict[str, Any]] = []
    in_range_steps = 0
    active_lp_steps = 0
    risk_breaches = 0
    static_attempted = False
    pending_intent: dict[str, Any] | None = None
    forecast_vs_realized: list[tuple[float, float]] = []
    open_forecast_queue: list[tuple[int, float, float]] = []  # (due_t, predicted_fee_y, base_gross_fee_y)
    # Causal rolling swap markout queue for snapshot-mode proxyMarkout (TOXIC_BID / TOXIC_ASK)
    swap_cursor = 0
    pending_swaps: list[tuple[int, int, str, float]] = []  # (due_t, slot, direction, p_exec)
    matured_bid_marks: list[tuple[int, float]] = []  # (matured_t, bps)
    matured_ask_marks: list[tuple[int, float]] = []
    causal_t_hist: list[int] = []
    causal_id_hist: list[int] = []
    cached_emp_paths: list[list[int]] | None = None
    cached_emp_step = -999
    scale_x = 10.0 ** dx
    scale_y = 10.0 ** dy

    prev_snap = first
    for idx, snap in enumerate(snaps):
        p = float(snap.price_human)
        if idx > 0:
            ledger.update_on_snapshot(prev_snap.bins, snap.bins)

        marks = ledger.mark_values(p)
        if ledger.is_open:
            active_lp_steps += 1
            held_ids = [bid for bid, _ in ledger.shares]
            if min(held_ids) <= snap.active_id <= max(held_ids):
                in_range_steps += 1

        step_cfg = dict(c)
        if snap.fee_bps is not None:
            step_cfg["feeBps"] = min(9999.0, float(snap.fee_bps))
        if snap.protocol_share is not None:
            step_cfg["protocolShare"] = min(1.0, max(0.0, float(snap.protocol_share)))

        # Sync JS-equivalent model state to exact PaperLedger balances
        model["wallet"] = {
            "x": raw_to_human(ledger.wallet_x_raw, dx),
            "y": raw_to_human(ledger.wallet_y_raw, dy),
        }
        model["pendingFees"] = {
            "x": raw_to_human(ledger.pending_fee_x_raw, dx),
            "y": raw_to_human(ledger.pending_fee_y_raw, dy),
        }
        model["claimed"] = {
            "x": raw_to_human(ledger.claimed_fee_x_raw, dx),
            "y": raw_to_human(ledger.claimed_fee_y_raw, dy),
        }
        model["feesEarned"] = {
            "x": model["claimed"]["x"] + model["pendingFees"]["x"],
            "y": model["claimed"]["y"] + model["pendingFees"]["y"],
        }
        model["cost"] = raw_to_human(ledger.cost_y_raw, dy)
        model["rebalanceTurnover"] = raw_to_human(ledger.turnover_y_raw, dy)
        model["rebalances"] = ledger.rebalances
        model["lastActionTime"] = ledger.last_action_time
        model["bins"] = []
        for bid, share in ledger.shares:
            b = snap.bins.get(bid)
            if b and b.liquidity_supply_raw > 0:
                bx = raw_to_human(share * b.amount_x_raw // b.liquidity_supply_raw, dx)
                by = raw_to_human(share * b.amount_y_raw // b.liquidity_supply_raw, dy)
                model["bins"].append({"id": bid, "x": bx, "y": by, "liquidity": bx * price(step_cfg, bid) + by})
        model["status"] = "OPEN" if model["bins"] else "FLAT"
        model["poolBins"] = {
            bid: raw_to_human(b.amount_x_raw, dx) * price(step_cfg, bid) + raw_to_human(b.amount_y_raw, dy)
            for bid, b in snap.bins.items()
            if (b.amount_x_raw + b.amount_y_raw) > 0
        }
        # Compute live Active Bin Y-value ratio & exact integer feasibility for O04 Active Bin adaptation
        act_bin = snap.bins.get(snap.active_id)
        active_bin_ratio: float | None = None
        active_bin_raw: dict[str, Any] | None = None
        active_bin_allowed = False
        if act_bin is not None and act_bin.liquidity_supply_raw > 0 and not act_bin.has_active_orders:
            ax_val = raw_to_human(act_bin.amount_x_raw, dx) * p
            ay_val = raw_to_human(act_bin.amount_y_raw, dy)
            if (ax_val + ay_val) > 0:
                active_bin_ratio = ay_val / (ax_val + ay_val)
                active_bin_raw = {
                    "xRaw": act_bin.amount_x_raw,
                    "yRaw": act_bin.amount_y_raw,
                    "decimalsX": dx,
                    "decimalsY": dy,
                }
                active_bin_allowed = True
        blocked_bins = [
            bid for bid, b in snap.bins.items()
            if b.has_active_orders or b.liquidity_supply_raw <= 0 or b.array_version not in (2, 3)
        ]

        # Advance strictly causal 30s proxy swap markout
        mk_sec = int(step_cfg["markoutSeconds"])
        while swap_cursor < len(segment.swaps) and segment.swaps[swap_cursor].slot <= snap.slot:
            sw = segment.swaps[swap_cursor]
            swap_cursor += 1
            if sw.amount_in_raw <= 0 or sw.amount_out_raw <= 0:
                continue
            if sw.direction == "X_TO_Y":
                x_amt = sw.amount_in_raw / scale_x
                y_amt = sw.amount_out_raw / scale_y
            else:
                y_amt = sw.amount_in_raw / scale_y
                x_amt = sw.amount_out_raw / scale_x
            if x_amt > 0 and y_amt > 0:
                pending_swaps.append((sw.block_time + mk_sec, sw.slot, sw.direction, y_amt / x_amt))
        still_pending_sw: list[tuple[int, int, str, float]] = []
        for due_t, sw_slot, sw_dir, p_exec in pending_swaps:
            if snap.t >= due_t and snap.slot > sw_slot:
                if snap.t - due_t <= int(step_cfg["maxReferenceAge"]):
                    if sw_dir == "X_TO_Y":
                        matured_bid_marks.append((snap.t, (p - p_exec) / p_exec * 10000.0))
                    else:
                        matured_ask_marks.append((snap.t, (p_exec - p) / p_exec * 10000.0))
            else:
                still_pending_sw.append((due_t, sw_slot, sw_dir, p_exec))
        pending_swaps = still_pending_sw
        win_cut = snap.t - 240
        matured_bid_marks = [(mt, mb) for mt, mb in matured_bid_marks if mt >= win_cut]
        matured_ask_marks = [(mt, mb) for mt, mb in matured_ask_marks if mt >= win_cut]
        proxy_markout = {
            "bid": {
                "count": len(matured_bid_marks),
                "bps": (sum(mb for _, mb in matured_bid_marks) / len(matured_bid_marks)) if matured_bid_marks else None,
            },
            "ask": {
                "count": len(matured_ask_marks),
                "bps": (sum(mb for _, mb in matured_ask_marks) / len(matured_ask_marks)) if matured_ask_marks else None,
            },
        }

        # Strictly causal rolling empirical quantile bin-offset paths (O01 upgrade)
        causal_t_hist.append(snap.t)
        causal_id_hist.append(snap.active_id)
        hor_sec = (
            int(_js_round(480.0 * min(15.0, (100.0 / max(10.0, float(step_cfg["binStepBps"]))) ** 1.65)))
            if (step_cfg["binStepBps"] <= 50 and int(step_cfg["forecastHorizonSeconds"]) == int(DEFAULTS["forecastHorizonSeconds"]))
            else int(step_cfg["forecastHorizonSeconds"])
        )
        f_steps = int(step_cfg["forecastSteps"])
        if len(causal_t_hist) >= 150 and (snap.t - causal_t_hist[0]) >= hor_sec + 1800 and (idx - cached_emp_step >= 24):
            cached_emp_step = idx
            max_start_idx = bisect_left(causal_t_hist, snap.t - hor_sec)
            if max_start_idx >= 120:
                sample_stride = max(1, max_start_idx // 160)
                ended_paths: list[tuple[int, list[int]]] = []
                for s_i in range(0, max_start_idx, sample_stride):
                    t0_c = causal_t_hist[s_i]
                    id0_c = causal_id_hist[s_i]
                    p_vec = [
                        causal_id_hist[min(len(causal_t_hist) - 1, bisect_left(causal_t_hist, t0_c + int(round(hor_sec * k / f_steps))))] - id0_c
                        for k in range(1, f_steps + 1)
                    ]
                    ended_paths.append((p_vec[-1], p_vec))
                if len(ended_paths) >= 60:
                    ended_paths.sort(key=lambda x: x[0])
                    n_ep = len(ended_paths)
                    cached_emp_paths = [ended_paths[min(n_ep - 1, int(q * (n_ep - 1)))][1] for q in (0.10, 0.30, 0.50, 0.70, 0.90)]

        mkt_evt = {
            "type": "MARKET",
            "id": f"snap:{snap.slot}",
            "t": snap.t,
            "pool": snap.pool,
            "references": [],
            "paperTargetMode": True,
            "targetReference": {
                "pool": snap.pool,
                "price": p,
                "depth": snap.exit_depth_y if snap.exit_depth_y is not None else 0.0,
                "basis": "TARGET_BIN_SNAPSHOT",
                "observedAt": snap.t,
                "availableAt": snap.t,
            },
            "exitDepth": snap.exit_depth_y,
            "activeBinRatio": active_bin_ratio,
            "activeBinRaw": active_bin_raw,
            "activeBinAllowed": active_bin_allowed,
            "blockedBins": blocked_bins,
            "empiricalBinPaths": cached_emp_paths,
            "proxyMarkout": proxy_markout,
            "tokenSafe": None,
            "holderShare": None,
            "holderOutflow": None,
            "buyImbalance": snap.buy_imbalance,
            "flowSol": snap.flow_y,
            "flowWindowSeconds": snap.flow_window_seconds,
        }
        ref = reference(mkt_evt, step_cfg)
        model["market"] = {**mkt_evt, "ref": ref}
        model["lastTime"] = snap.t
        if ref["valid"]:
            model["history"].append(model["market"])
            hist_cap = max(int(step_cfg["regimeLookback"]) + 4, 160)
            if len(model["history"]) > hist_cap:
                model["history"] = model["history"][-hist_cap:]

        # Resolve matured fee forecasts
        still_waiting = []
        for due_t, pred_fee, base_fee in open_forecast_queue:
            if snap.t >= due_t:
                forecast_vs_realized.append((pred_fee, marks["gross_fee_y"] - base_fee))
            else:
                still_waiting.append((due_t, pred_fee, base_fee))
        open_forecast_queue = still_waiting

        g = classify(model, step_cfg)
        regime_counts[g["regime"]] += 1
        rr = risk(model, step_cfg, p)
        if rr["violations"]:
            risk_breaches += 1

        if mode == "no_lp":
            action_counts["NO_LP"] += 1
            if record_steps:
                step_logs.append({"t": snap.t, "slot": snap.slot, "price": p, "regime": g["regime"], "action": "NO_LP", **marks})
            prev_snap = snap
            continue

        # Preflight integer-share mapping filter for adaptive/static candidates
        def _check_alloc(row: dict[str, Any]) -> str | None:
            alloc = row.get("allocation") or []
            if not alloc:
                return "EMPTY_DEPLOYMENT"
            try:
                map_human_bins_to_shares(
                    bins_map=snap.bins,
                    active_id=snap.active_id,
                    planned_bins=alloc,
                    decimals_x=dx,
                    decimals_y=dy,
                    wallet_x_raw=ledger.wallet_x_raw if not ledger.is_open else ledger.wallet_x_raw + ledger.principal_x_raw + ledger.pending_fee_x_raw,
                    wallet_y_raw=ledger.wallet_y_raw if not ledger.is_open else ledger.wallet_y_raw + ledger.principal_y_raw + ledger.pending_fee_y_raw,
                    min_quote_reserve=step_cfg["minSolReserve"],
                    operation_cost_quote=step_cfg["operationCostSol"],
                    max_bin_share=step_cfg["maxBinShare"],
                )
                return None
            except LedgerError as exc:
                return str(exc)

        chosen_action: dict[str, Any] = {"type": "HOLD" if ledger.is_open else "NO_LP"}
        chosen_reason = "DEFAULT"
        selected_pred_fee = None

        if mode in ("spot", "curve", "bid_ask"):
            if not static_attempted and not ledger.is_open and market_admission(g):
                static_attempted = True
                # Static control uses observed one-sided bins (active=0) matching fixedPaperReport
                spec = {
                    "shape": mode,
                    "width": 4,
                    "bidFraction": 0.5,
                    "askFraction": 0.7,
                    "active": 0.0,
                    "alphaBid": 0.5,
                    "alphaAsk": 0.5,
                    "skewBid": 0.0,
                    "skewAsk": 0.0,
                }
                cand = {"type": "OPEN", "label": f"static_{mode}", "spec": spec}
                ev = evaluate(model, step_cfg, cand, (forecast_fn or forecast)(model, step_cfg))
                if ev.get("feasible"):
                    err = _check_alloc(ev)
                    if err is None:
                        try:
                            ledger.apply_action(
                                action_type="OPEN",
                                curr_bins=snap.bins,
                                active_id=snap.active_id,
                                price_q64_raw=snap.bins[snap.active_id].price_q64_raw,
                                t=snap.t,
                                operation_cost_quote=step_cfg["operationCostSol"],
                                min_quote_reserve=step_cfg["minSolReserve"],
                                max_bin_share=step_cfg["maxBinShare"],
                                max_rebalances=step_cfg["maxRebalances"],
                                max_turnover_y=step_cfg["maxTurnoverSol"],
                                planned_bins=ev["allocation"],
                            )
                            chosen_action = cand
                            chosen_reason = "FIXED_BENCHMARK_OPEN"
                        except LedgerError as exc:
                            rejection_counts[str(exc)] += 1
                            chosen_reason = str(exc)
                    else:
                        rejection_counts[err] += 1
                        chosen_reason = err
                else:
                    rejection_counts[str(ev.get("reason", "STATIC_BLOCKED"))] += 1
                    chosen_reason = str(ev.get("reason", "STATIC_BLOCKED"))
        else:
            # Adaptive mode with Paper intent delay revalidation
            emergency = g["regime"] == "STRESS" or "HOLDER_CONCENTRATION" in g["flags"] or len(rr["violations"]) > 0
            if emergency and ledger.is_open:
                pending_intent = None
                try:
                    ledger.apply_action(
                        action_type="REMOVE_AND_HOLD",
                        curr_bins=snap.bins,
                        active_id=snap.active_id,
                        price_q64_raw=snap.bins[snap.active_id].price_q64_raw,
                        t=snap.t,
                        operation_cost_quote=step_cfg["operationCostSol"],
                        min_quote_reserve=step_cfg["minSolReserve"],
                        max_bin_share=step_cfg["maxBinShare"],
                        max_rebalances=step_cfg["maxRebalances"],
                        max_turnover_y=step_cfg["maxTurnoverSol"],
                    )
                    chosen_action = {"type": "REMOVE_AND_HOLD"}
                    chosen_reason = "HARD_RISK_OVERRIDE"
                except LedgerError as exc:
                    rejection_counts[str(exc)] += 1
            else:
                dec = decide(
                    model,
                    step_cfg,
                    mode="adaptive",
                    allow_acquire_sol=False,
                    forecast_fn=forecast_fn,
                    allocation_filter=_check_alloc,
                    skip_reposition_on_cooldown=True,
                )
                chosen_reason = str(dec.get("reason", ""))
                for cand in dec.get("candidates", []):
                    if not cand.get("feasible") and cand.get("reason"):
                        rejection_counts[str(cand["reason"])] += 1

                act = dec["action"]
                atype = act["type"]
                if atype in ("OPEN", "REPOSITION", "REDUCE", "REMOVE_AND_HOLD"):
                    delay = step_cfg["executionDelaySeconds"]
                    if delay <= 0 or (
                        pending_intent is not None
                        and pending_intent["type"] == atype
                        and snap.slot > pending_intent["slot"]
                        and snap.t >= pending_intent["t"] + delay
                    ):
                        pending_intent = None
                        sel = dec.get("selected") or {}
                        selected_pred_fee = sel.get("expectedFee")
                        try:
                            ledger.apply_action(
                                action_type=atype,
                                curr_bins=snap.bins,
                                active_id=snap.active_id,
                                price_q64_raw=snap.bins[snap.active_id].price_q64_raw,
                                t=snap.t,
                                operation_cost_quote=step_cfg["operationCostSol"],
                                min_quote_reserve=step_cfg["minSolReserve"],
                                max_bin_share=step_cfg["maxBinShare"],
                                max_rebalances=step_cfg["maxRebalances"],
                                max_turnover_y=step_cfg["maxTurnoverSol"],
                                planned_bins=sel.get("allocation"),
                                reduce_fraction=float(act.get("fraction", 0.5)),
                            )
                            chosen_action = act
                            if selected_pred_fee is not None and atype in ("OPEN", "REPOSITION"):
                                eff_pred_hor = int(dec.get("effectiveHorizonSeconds") or step_cfg["forecastHorizonSeconds"])
                                open_forecast_queue.append(
                                    (snap.t + eff_pred_hor, float(selected_pred_fee), marks["gross_fee_y"])
                                )
                        except LedgerError as exc:
                            rejection_counts[str(exc)] += 1
                            chosen_reason = str(exc)
                    else:
                        if pending_intent is None or pending_intent["type"] != atype or snap.t - pending_intent["t"] > 600:
                            pending_intent = {"type": atype, "slot": snap.slot, "t": snap.t}
                        chosen_action = {"type": "HOLD" if ledger.is_open else "NO_LP"}
                        chosen_reason = "PAPER_ADAPTIVE_INTENT_PENDING"
                else:
                    pending_intent = None
                    chosen_action = act

        action_counts[chosen_action["type"]] += 1
        if record_steps:
            step_logs.append(
                {
                    "t": snap.t,
                    "slot": snap.slot,
                    "activeId": snap.active_id,
                    "price": p,
                    "regime": g["regime"],
                    "action": chosen_action["type"],
                    "reason": chosen_reason,
                    **marks,
                }
            )
        prev_snap = snap

    final_marks = ledger.mark_values(float(snaps[-1].price_human))
    n_steps = len(snaps)
    net_alpha_pct = (final_marks["alpha_y"] / init_nav * 100.0) if init_nav > 1e-12 else 0.0
    net_pnl_pct = (final_marks["pnl_y"] / init_nav * 100.0) if init_nav > 1e-12 else 0.0
    dd_pct = ledger.max_drawdown_pct * 100.0
    score = net_alpha_pct - 0.5 * dd_pct - 0.5 * risk_breaches
    return ReplayResult(
        mode=mode,
        config=c,
        initial_nav_y=init_nav,
        final_nav_y=final_marks["nav_y"],
        final_hodl_y=final_marks["hodl_y"],
        net_alpha_y=final_marks["alpha_y"],
        net_alpha_pct=net_alpha_pct,
        net_pnl_y=final_marks["pnl_y"],
        net_pnl_pct=net_pnl_pct,
        gross_fee_y=final_marks["gross_fee_y"],
        cost_y=final_marks["cost_y"],
        il_inventory_y=final_marks["il_inventory_y"],
        max_drawdown_pct=dd_pct,
        max_drawdown_y=ledger.max_drawdown_y,
        rebalances=ledger.rebalances,
        entries=ledger.entries,
        time_in_range_pct=(in_range_steps / n_steps * 100.0) if n_steps else 0.0,
        active_lp_pct=(active_lp_steps / n_steps * 100.0) if n_steps else 0.0,
        risk_breaches=risk_breaches,
        score=score,
        action_counts=dict(action_counts),
        rejection_counts=dict(rejection_counts),
        regime_counts=dict(regime_counts),
        step_logs=step_logs,
        forecast_vs_realized_fees=forecast_vs_realized,
        warnings=ledger.warnings,
    )
