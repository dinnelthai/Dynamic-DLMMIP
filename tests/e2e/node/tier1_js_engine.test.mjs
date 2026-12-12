import test from 'node:test';
import assert from 'node:assert/strict';
import {importRepoModule} from '../helpers/e2e-loader.mjs';

test('T1-JS-1 [P0-6a]: exactHuman / planBins with 0.3 at 6 decimals never under-rounds in exact binary rational scaledFloat', async () => {
  const {Engine} = await importRepoModule('research/engine.mjs');
  const {scaledFloat} = await importRepoModule('research/live/allocation-diagnostic.mjs');

  assert.equal(scaledFloat(0.3, 6), 299999n, 'IEEE-754 0.3 floors to 299999n at 6 decimals');

  const cfg = Engine.config({binStepBps: 20, anchorPrice: 1.0, referencePrice: 1.0});
  const spec = {width: 2, shape: 'spot', bidFraction: 1, askFraction: 1, active: 1.0};

  // Case A: proportional active bin hitting dx = 300000n -> exactHuman(300000n, 6) > 0.3
  const binsProp = Engine.planBins(
    cfg,
    1.0,
    1.0,
    1.0,
    spec,
    0.5,
    {xRaw: '300000', yRaw: '1000000000', decimalsX: 6, decimalsY: 9},
    true
  );
  const act = binsProp.find(b => b.id === 0);
  assert.ok(act, 'expected active bin 0 in proportional planBins output');
  assert.equal(scaledFloat(act.x, 6), 300000n, `scaledFloat(act.x, 6) must be 300000n (got ${scaledFloat(act.x, 6)}, act.x=${act.x})`);
  assert.equal(scaledFloat(act.y, 9), 1000000000n, 'scaledFloat(act.y, 9) must be 1000000000n');
  assert.ok(act.x > 0.3, `exactHuman(300000n, 6) must round up past IEEE-754 0.3 (got ${act.x})`);

  // Case B: yRaw === '0' ask-only hitting dx = 300000n via ask = 0.3000005
  const binsAskOnly = Engine.planBins(
    cfg,
    1.0,
    0,
    0.3000005,
    spec,
    0,
    {xRaw: '300000', yRaw: '0', decimalsX: 6, decimalsY: 9},
    true
  );
  const actAsk = binsAskOnly.find(b => b.id === 0);
  assert.ok(actAsk, 'expected active bin 0 in ask-only planBins output');
  assert.equal(scaledFloat(actAsk.x, 6), 300000n, `scaledFloat(actAsk.x, 6) must be 300000n (got ${scaledFloat(actAsk.x, 6)}, actAsk.x=${actAsk.x})`);
  assert.ok(actAsk.x > 0.3, `exactHuman(300000n, 6) ask-only must be > 0.3 (got ${actAsk.x})`);
});

test('T1-JS-2 [P0-6a]: snapActiveBinInteger enforces >2^53 post-snap round-trip proportionality on 18-decimal tokens (unconditional accept + reject)', async () => {
  const {Engine} = await importRepoModule('research/engine.mjs');
  const {scaledFloat} = await importRepoModule('research/live/allocation-diagnostic.mjs');

  const cfg = Engine.config({binStepBps: 20, anchorPrice: 1.0, referencePrice: 1.0});
  const spec = {width: 1, shape: 'spot', bidFraction: 1, askFraction: 1, active: 1.0};
  const xRaw = 9_007_199_254_740_993n;
  const yRaw = 12_345_678_901_234_567n;
  const tol = yRaw; // max(xRaw, yRaw)
  const rawArg = {xRaw: xRaw.toString(), yRaw: yRaw.toString(), decimalsX: 18, decimalsY: 18};

  // Unconditional acceptance: budget fits within 53-bit exact range (bid=0.005, ask=0.005)
  const binsAccept = Engine.planBins(cfg, 1.0, 0.005, 0.005, spec, 0.5, rawArg, true);
  const actAccept = binsAccept.find(b => b.id === 0);
  assert.ok(actAccept && actAccept.x > 0 && actAccept.y > 0, 'valid 18-dec active bin within round-trip tolerance must be accepted');
  const rx = scaledFloat(actAccept.x, 18);
  const ry = scaledFloat(actAccept.y, 18);
  assert.ok(rx > 0n && ry > 0n, 'snapped 18-dec active bin must keep both sides positive');
  const rdiff = rx * yRaw >= ry * xRaw ? rx * yRaw - ry * xRaw : ry * xRaw - rx * yRaw;
  assert.ok(rdiff <= tol, `18-dec post-snap round-trip drift ${rdiff} must not exceed tol ${tol}`);

  // Unconditional rejection: pre-snap passes while post-snap exactHuman ULP drift > tol (bid=1.0, ask=1.0)
  const binsReject = Engine.planBins(cfg, 1.0, 1.0, 1.0, spec, 0.5, rawArg, true);
  const actReject = binsReject.find(b => b.id === 0);
  assert.equal(actReject, undefined, 'post-snap >2^53 ULP drift exceeding tolerance must unconditionally reject active bin to [0, 0]');
});

test('T1-JS-3 [P0-6a]: planBins / snapActiveBinInteger rejects invalid decimals domain (dx > 18 or dx < 0)', async () => {
  const {Engine} = await importRepoModule('research/engine.mjs');
  const cfg = Engine.config({binStepBps: 20, anchorPrice: 1.0, referencePrice: 1.0});
  const spec = {width: 1, shape: 'spot', bidFraction: 1, askFraction: 1, active: 1.0};

  for (const badDec of [-1, 19]) {
    let threwOrEmpty = false;
    try {
      const bins = Engine.planBins(
        cfg,
        1.0,
        1.0,
        1.0,
        spec,
        0.5,
        {xRaw: '1000000', yRaw: '1000000000', decimalsX: badDec, decimalsY: 9},
        true
      );
      const act = bins.find(b => b.id === 0);
      if (!act || (act.x === 0 && act.y === 0)) threwOrEmpty = true;
    } catch {
      threwOrEmpty = true;
    }
    assert.equal(threwOrEmpty, true, `decimalsX=${badDec} must be rejected or snapped to [0, 0]`);
  }
});
