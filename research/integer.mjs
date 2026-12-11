// Exact BigInt/Q64.64 Meteora DLMM integer kernel for offline reconciliation and bin quotes.
function makeIntegerKernel() {
  const Q = 1n << 64n, U128 = (1n << 128n) - 1n, U64 = (1n << 64n) - 1n;
  const F = 1000000000n, MAX_FEE = 100000000n, BPS = 10000n;
  const SDK_COMMIT = "1532e540db41ac405dbf4c5bb2ddfceaa1f98ff1", qCache = new Map();
  const isObj = v => v && typeof v === "object" && !Array.isArray(v);
  function fail(m) {
    throw Error(m);
  }
  const uint = (v, name, max = U128) => {
    if (typeof v !== "bigint" && (typeof v !== "string" || !/^\d+$/.test(v))) {
      fail(name + " must be a decimal integer string or bigint");
    }
    const n = BigInt(v);
    return n < 0n || n > max ? fail(name + " out of range") : n;
  };
  const id = v => (!Number.isInteger(v) || Math.abs(v) >= 0x80000 ? fail("bin id outside supported Q64 subset") : v);
  const ceil = (n, d) => (d <= 0n ? fail("invalid denominator") : (n + d - 1n) / d);
  const mulDiv = (x, y, d, up = false) => (d <= 0n ? fail("invalid denominator") : up ? ceil(x * y, d) : (x * y) / d);
  function qPrice(binId, step) {
    id(binId);
    const bps = uint(step, "binStep", 65535n);
    if (bps === 0n) fail("zero bin step");
    if (binId === 0) return Q;
    const ck = Number(bps) * 0x100000 + (binId + 0x80000), hit = qCache.get(ck);
    if (hit !== undefined) return hit;
    let n = Math.abs(binId), base = U128 / (Q + ((bps << 64n) / BPS)), res = Q;
    while (n) {
      if (n & 1) res = (res * base) >> 64n;
      n >>>= 1;
      if (n) base = (base * base) >> 64n;
    }
    if (res === 0n) fail("Q64 underflow");
    const out = binId > 0 ? U128 / res : res;
    if (qCache.size >= 16384) qCache.delete(qCache.keys().next().value);
    return qCache.set(ck, out).get(ck);
  }
  function feeRate(p) {
    if (!isObj(p)) fail("invalid fee parameters");
    const step = uint(p.binStep, "binStep", 65535n), base = uint(p.baseFactor, "baseFactor", 65535n);
    const power = uint(p.baseFeePowerFactor, "baseFeePowerFactor", 18n);
    const vc = uint(p.variableFeeControl, "variableFeeControl", 0xffffffffn);
    const va = uint(p.volatilityAccumulator, "volatilityAccumulator", 0xffffffffn);
    if (!step) fail("zero bin step");
    const b = base * step * 10n * 10n ** power, vs = va * step, v = ceil(vc * vs * vs, 100000000000n), tot = b + v;
    return { base: b, variable: v, total: tot > MAX_FEE ? MAX_FEE : tot };
  }
  const exclude = (gross, rate) => (g => (f => ({ net: g - f, fee: f }))(ceil(g * uint(rate, "fee rate", MAX_FEE), F)))(
    uint(gross, "gross", U64));
  function include(net, rate) {
    const n = uint(net, "net", U64), r = uint(rate, "fee rate", MAX_FEE), gross = ceil(n * F, F - r);
    return gross > U64 ? fail("gross overflow") : { gross, fee: gross - n };
  }
  function quoteMMExactIn(b, amount, swapForY, parameters) {
    if (!isObj(b) || !isObj(parameters)) fail("invalid bin or parameters");
    if (b.supportLimitOrder !== false || b.feeOnInput !== true || b.tokenExtensions !== false) {
      fail("requires explicit ordinary MM, input fee, no token extensions");
    }
    if (typeof swapForY !== "boolean") fail("swap direction required");
    const p = uint(b.priceQ64, "priceQ64"), x = uint(b.amountX, "amountX", U64), y = uint(b.amountY, "amountY", U64);
    const rate = feeRate(parameters).total, protocol = uint(parameters.protocolShare, "protocolShare", BPS);
    if (!p) fail("zero price");
    const origIn = uint(amount, "amountIn", U64), cap = swapForY ? y : x;
    let { net, fee } = exclude(origIn, rate), gross = origIn;
    const desired = swapForY ? (net * p) >> 64n : (net << 64n) / p;
    let out = desired;
    if (desired >= cap) {
      out = cap;
      ({ gross, fee } = include(swapForY ? ceil(cap << 64n, p) : ceil(cap * p, Q), rate));
    }
    if (out === 0n) return { amountIn: 0n, amountOut: 0n, fee: 0n, protocolFee: 0n,
      mmFee: 0n, remaining: origIn, status: "NO_OUTPUT" };
    const protocolFee = (fee * protocol) / BPS;
    return { amountIn: gross, amountOut: out, fee, protocolFee, mmFee: fee - protocolFee,
      remaining: origIn - gross, status: "ORDINARY_MM_QUOTE" };
  }
  function positionBin(b) {
    if (!isObj(b)) fail("invalid position bin");
    id(b.binId);
    const supply = uint(b.supply, "supply"), share = uint(b.share, "share");
    const x = uint(b.amountX, "amountX", U64), y = uint(b.amountY, "amountY", U64);
    if (share > supply) fail("position share exceeds supply");
    const gx = uint(b.feeGrowthX, "feeGrowthX"), gy = uint(b.feeGrowthY, "feeGrowthY");
    const cx = uint(b.checkpointX, "checkpointX"), cy = uint(b.checkpointY, "checkpointY");
    if (share && (gx < cx || gy < cy)) fail("fee checkpoint exceeds current growth");
    return {
      binId: b.binId, principalX: supply ? (share * x) / supply : 0n, principalY: supply ? (share * y) / supply : 0n,
      feeX: uint(b.pendingX, "pendingX", U64) + (share ? ((share >> 64n) * (gx - cx)) >> 64n : 0n),
      feeY: uint(b.pendingY, "pendingY", U64) + (share ? ((share >> 64n) * (gy - cy)) >> 64n : 0n)
    };
  }
  function reconcile(snapshot) {
    if (!isObj(snapshot) || snapshot.sdkCommit !== SDK_COMMIT) fail("SDK commit mismatch");
    if (!Array.isArray(snapshot.bins) || !snapshot.bins.length) fail("snapshot bins required");
    if (typeof snapshot.pool !== "string" || !snapshot.pool || typeof snapshot.position !== "string" ||
        !snapshot.position || !Number.isSafeInteger(snapshot.slot) || snapshot.slot < 0) {
      fail("snapshot identity/slot required");
    }
    const seen = new Set(), totals = { principalX: 0n, principalY: 0n, feeX: 0n, feeY: 0n }, rows = [];
    for (const b of snapshot.bins) {
      const r = positionBin(b);
      if (seen.has(r.binId)) fail("duplicate bin");
      seen.add(r.binId);
      for (const k of Object.keys(totals)) totals[k] += r[k];
      rows.push(r);
    }
    let discrepancies = null;
    if (snapshot.expected) {
      discrepancies = {};
      for (const k of Object.keys(totals)) discrepancies[k] = totals[k] - uint(snapshot.expected[k], "expected " + k);
    }
    return {
      sdkCommit: SDK_COMMIT, pool: snapshot.pool, position: snapshot.position, slot: snapshot.slot, rows, totals,
      discrepancies, status: discrepancies === null ? "CALCULATED_UNVERIFIED"
        : Object.values(discrepancies).every(n => n === 0n) ? "MATCHES_SUPPLIED_EXPECTED" : "MISMATCH",
      protocolReplayVerified: false, tokenTransferExtensionsApplied: false
    };
  }
  const stringify = value => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2);
  return { SDK_COMMIT, Q, F, qPrice, feeRate, exclude, include,
    quoteMMExactIn, positionBin, reconcile, stringify, mulDiv };
}
export const IntegerKernel = makeIntegerKernel();
