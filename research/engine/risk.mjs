// Risk limits, exit capacity proxy, bid budgeting, and liquidation estimates.
import {EPS, assert, sumBy, getPriceLut, fastPrice} from './numeric.mjs';
import {balances} from './accounting.mjs';
import {fresh} from './market.mjs';

function buildExit(bx, by, prospectiveX, depth, p) {
  if (!(Number.isFinite(p) && p > 0 && Number.isFinite(depth) && depth >= 0 && bx >= 0 && by >= 0 &&
      prospectiveX >= 0 && Number.isFinite(bx * p) && Number.isFinite(prospectiveX * p))) {
    return { status: "UNAVAILABLE", basis: "DECLARED_SELL_DEPTH_MARK_NOTIONAL_PROXY",
      capacitySol: null, currentHeadroomSol: null, prospectiveHeadroomSol: null };
  }
  const curNot = bx * p, prosNot = prospectiveX * p, capX = depth / p;
  return {
    status: "PROXY_ONLY", basis: "DECLARED_SELL_DEPTH_MARK_NOTIONAL_PROXY", capacitySol: depth,
    currentInventoryMeme: bx, prospectiveInventoryMeme: prospectiveX, currentNotionalSol: curNot,
    prospectiveNotionalSol: prosNot, currentHeadroomSol: depth - curNot, prospectiveHeadroomSol: depth - prosNot,
    currentUncoveredMeme: Math.max(0, bx - capX), prospectiveUncoveredMeme: Math.max(0, prospectiveX - capX),
    calibrated: false, executionReady: false
  };
}
function scanRisk(s, c, p, lut = getPriceLut(c)) {
  const stressP = p * (1 - c.stressDrop);
  let bx = s.wallet.x + s.pendingFees.x, by = s.wallet.y + s.pendingFees.y, bid = 0, addX = 0, stressLossBins = 0;
  for (const bi of s.bins) {
    const y = bi.y, bp = y > 0 ? fastPrice(c, lut, bi.id) : 0;
    [bx, by, bid] = [bx + bi.x, by + y, bid + y];
    if (y > 0) [addX, stressLossBins] = [addX + y / bp, stressLossBins + (stressP < bp ? y * (1 - stressP / bp) : 0)];
  }
  return { bx, by, bid, addX, stressLossBins, v: bx * p + by, stressP };
}
const exitExposure = (s, c, p) => (
  r => buildExit(r.bx, r.by, r.bx + r.addX, s.market?.exitDepth, p))(scanRisk(s, c, p));
function risk(s, c, p, lut = getPriceLut(c)) {
  const { bx, by, bid, addX, stressLossBins, v, stressP } = scanRisk(s, c, p, lut);
  const postX = bx + addX, postY = by - bid, stressedValue = bx * stressP + by - stressLossBins;
  const loss = Math.max(0, v - stressedValue, s.initialNav + s.externalFlows - stressedValue);
  const totPost = postX * p + postY, worstRatio = totPost > EPS ? postX * p / totPost : 0;
  const exit = buildExit(bx, by, postX, s.market?.exitDepth, p), violations = [];
  if (s.market?.ref.valid && (exit.status !== "PROXY_ONLY" || exit.prospectiveHeadroomSol < -EPS)) {
    violations.push("EXIT_CAPACITY");
  }
  if (s.wallet.y < c.minSolReserve - EPS) violations.push("SOL_RESERVE");
  if (postX > c.maxInventoryTokens + EPS) violations.push("INVENTORY_QUANTITY");
  if (worstRatio > c.maxInventoryRatio + EPS) violations.push("INVENTORY_RATIO");
  if (loss > c.maxLossSol + EPS) violations.push("STRESS_LOSS");
  return { bid, postX, postY, worstRatio, stressLoss: loss, stressedValue, exitExposure: exit, violations };
}
function bidCap(s, c, p, unitBins = null, lut = getPriceLut(c)) {
  assert(Number.isFinite(p) && p > 0, "invalid bidCap price");
  const r = risk(s, c, p, lut);
  if (r.violations.length || !(balances(s).x * p + balances(s).y > EPS)) return 0;
  const stressP = p * (1 - c.stressDrop);
  let quantity = 0, stress = 0;
  for (const u of unitBins ?? [{ id: null, y: 1 }]) if (u.y > 0) {
    const up = u.id === null ? p : fastPrice(c, lut, u.id);
    [quantity, stress] = [quantity + u.y / up, stress + (stressP < up ? u.y * (1 - stressP / up) : 0)];
  }
  if (!(quantity > 0)) return Math.max(0, s.wallet.y - c.minSolReserve);
  const slope = (1 - c.maxInventoryRatio) * quantity * p + c.maxInventoryRatio;
  let cap = Math.min(s.wallet.y - c.minSolReserve, (c.maxInventoryTokens - r.postX) / quantity,
    (c.maxInventoryRatio * (r.postX * p + r.postY) - r.postX * p) / slope);
  if (r.exitExposure.status === "PROXY_ONLY") {
    cap = Math.min(cap, r.exitExposure.prospectiveHeadroomSol / (quantity * p));
  } else if (s.market != null && (s.market.ref?.valid || s.market.exitDepth != null)) return 0;
  if (stress > 0) cap = Math.min(cap, (c.maxLossSol - r.stressLoss) / stress);
  return Math.max(0, cap);
}
function liquidation(s, c) {
  if (!fresh(s, c)) return { status: "UNAVAILABLE", value: null, netLiquidationValue: null };
  const p = s.market.ref.price, b = balances(s), exit = exitExposure(s, c, p);
  if (exit.status !== "PROXY_ONLY") return { status: "UNAVAILABLE", value: null, netLiquidationValue: null };
  const sell = Math.min(b.x, exit.capacitySol / p), remaining = Math.max(0, b.x - sell);
  const saleProceeds = sell * p * (1 - c.slippageBps / 10000), gross = b.y + saleProceeds;
  const costProxy = (s.bins.length > 0 || s.pendingFees.x > EPS || s.pendingFees.y > EPS) ? c.operationCostSol : 0;
  return {
    status: remaining > EPS ? "PARTIAL" : "ESTIMATE", basis: "HYPOTHETICAL_WITHDRAW_AND_SELL_PROXY_BEFORE_EXIT_COSTS",
    value: remaining > EPS ? null : gross, solProceeds: gross, markNavSol: b.x * p + b.y, walletSol: s.wallet.y,
    walletMeme: s.wallet.x, positionSol: sumBy(s.bins, x => x.y), positionMeme: sumBy(s.bins, x => x.x),
    pendingFeesSol: s.pendingFees.y, pendingFeesMeme: s.pendingFees.x, heldSolAfterWithdrawalBeforeCost: b.y,
    heldMemeAfterWithdrawal: b.x, modeledSellMeme: sell, modeledSaleProceedsSol: saleProceeds,
    modeledSlippageCostSol: sell * p - saleProceeds, grossSolAfterHypotheticalSale: gross, unsoldMeme: remaining,
    unsoldMarkValueSol: remaining * p, withdrawalOrClaimCostProxy: costProxy,
    upfrontWithdrawalCostCoveredByWallet: s.wallet.y + EPS >= costProxy,
    walletReserveHeadroomSol: s.wallet.y - costProxy - c.minSolReserve, netLiquidationValue: null,
    disposalAllowed: s.allowDispose === true, executionReady: false, calibrated: false
  };
}
export { buildExit, exitExposure, risk, bidCap, liquidation };
