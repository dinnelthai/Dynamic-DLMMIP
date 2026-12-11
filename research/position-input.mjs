// Bridge decoded integer position snapshots into normalized floating-point replay inputs.
import {IntegerKernel as K} from './integer.mjs';

export function normalizePosition(snapshot, request, events, config = {}) {
  function err(c, m) {
    if (c) throw Error(m);
  }
  err(!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot), "invalid snapshot");
  err(!request || typeof request !== "object" || Array.isArray(request), "invalid request");
  err(request.entry !== "position", "integer snapshot requires existing LP entry");
  err(request.positionBins || request.pendingFeeX != null || request.pendingFeeY != null,
    "use one position source; duplicate initial inventory/fees forbidden");
  err(request.pool !== snapshot.pool, "snapshot/request pool mismatch");
  err(snapshot.tokenOrientation !== "MEME_X_SOL_Y", "explicit MEME X / SOL Y orientation required");
  err(snapshot.tokenExtensions !== false, "snapshot adapter does not support token extensions");
  err(!Number.isInteger(snapshot.decimalsX) || snapshot.decimalsX < 0 || snapshot.decimalsX > 18 ||
    snapshot.decimalsY !== 9, "invalid mint decimals");
  err(!Number.isFinite(snapshot.asOf) || snapshot.asOf < 0, "snapshot asOf required");
  err(!Array.isArray(events) || !events.length || events.some(e => !Number.isFinite(e.t) || e.t <= snapshot.asOf),
    "all replay events must be strictly after snapshot boundary");
  err(events.some(e => e.pool && e.pool !== snapshot.pool), "snapshot/event pool mismatch");
  err(typeof snapshot.binStep !== "string" || !/^\d+$/.test(snapshot.binStep),
    "snapshot bin step must be decimal integer string");
  const binStepBps = Number(snapshot.binStep), anchorPrice = Number(`1e${snapshot.decimalsX - snapshot.decimalsY}`);
  err(!Number.isInteger(binStepBps) || binStepBps < 1 || binStepBps > 65535, "invalid bin step");
  err((config.binStepBps != null && config.binStepBps !== binStepBps) ||
    (config.anchorPrice != null && Math.abs(config.anchorPrice - anchorPrice) > 1e-12 * anchorPrice),
    "snapshot price grid conflicts with config");
  const rec = K.reconcile(snapshot);
  err(rec.status === "MISMATCH", "integer position snapshot mismatch");
  const human = (v, d) => {
    err(v > BigInt(Number.MAX_SAFE_INTEGER), "raw balance exceeds safe float bridge; integer-only report required");
    return Number(v) / 10 ** d;
  };
  return {
    request: {
      ...request,
      positionBins: rec.rows.map(b => ({ id: b.binId, x: human(b.principalX, snapshot.decimalsX),
        y: human(b.principalY, snapshot.decimalsY) })),
      pendingFeeX: human(rec.totals.feeX, snapshot.decimalsX), pendingFeeY: human(rec.totals.feeY, snapshot.decimalsY)
    },
    config: { ...config, binStepBps, anchorPrice },
    evidence: JSON.parse(K.stringify(rec)), fidelity: "INTEGER_SNAPSHOT_TO_FLOATING_NORMALIZED_REPLAY_UNVERIFIED"
  };
}
