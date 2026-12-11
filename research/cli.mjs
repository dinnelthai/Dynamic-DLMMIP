// Offline CLI for research simulation, integer reconciliation, and paper experiment handoff.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createInterface} from 'node:readline';
import {Engine} from './engine.mjs';
import {IntegerKernel} from './integer.mjs';
import {normalizePosition} from './position-input.mjs';

const [command = 'help', file, mode = 'adaptive'] = process.argv.slice(2);
const defaultReq = { entry: 'holding', pool: 'DEMO_POOL', sol: 5, meme: 50000, initialPrice: 1e-4, goal: 'balanced' };
const read = p => JSON.parse(readFileSync(p, 'utf8'));
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const output = (v, manifest) => console.log(JSON.stringify({ manifest, ...v }, null, 2));
const sliceAsOf = d => {
  if (d.asof == null) return d.events;
  if (!Number.isInteger(d.asof) || d.asof < 0) throw Error('invalid asof index');
  return d.events.slice(0, d.asof);
};
try {
  if (command === 'help') console.log(
    'node research/cli.mjs demo|analyze|compare|run|shadow|opportunities|suite|evaluate|optimize|paper-next');
  else if (command === 'position-analysis') {
    const d = read(file), b = normalizePosition(d.snapshot, d.request, d.events, d.config || {});
    output({ ...Engine.analyzeRequest(b.request, sliceAsOf(d), b.config), snapshotEvidence: b.evidence,
      fidelity: b.fidelity }, { source: 'IMPORTED_UNVERIFIED', datasetSha256: hash(d), calibrated: false,
      protocolExact: false });
  } else if (command === 'reconcile') console.log(IntegerKernel.stringify(IntegerKernel.reconcile(read(file))));
  else if (command === 'suite') output(Engine.scenarioSuite(defaultReq),
    { source: 'SYNTHETIC_DEMO', calibrated: false, protocolExact: false });
  else if (command === 'evaluate' || command === 'optimize') {
    const d = read(file), res = command === 'evaluate' ? Engine.evaluateSamples(d.samples, d.config || {})
      : Engine.optimizeSamples(d.samples, d.config || {}, d.optimizer || {});
    output(res, { source: 'IMPORTED_UNVERIFIED', datasetSha256: hash(d), calibrated: false, protocolExact: false });
  } else if (command === 'paper-next') {
    const d = read(file), o = read(mode);
    if (!o.proposal || o.parameterSelection !== true || o.validation?.accepted !== true) {
      output({ status: 'NO_ACCEPTED_PROPOSAL', started: false }, { source: 'PAPER_HANDOFF' });
    } else {
      const port = Number(d.port ?? 8790);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('invalid local terminal port');
      const origin = 'http://127.0.0.1:' + port;
      const opt = { ...o.proposal, datasetSha256: o.manifest?.datasetSha256, source: o.source };
      const res = await fetch(origin + '/api/terminal/paper-start', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ draft: d.draft, policy: { ...d.policy, tuning: undefined, optimization: opt } }),
        signal: AbortSignal.timeout(45000)
      });
      const val = await res.json();
      if (!res.ok) throw Error(val.gaps?.[0] ?? 'PAPER_HANDOFF_FAILED');
      output(val, { source: 'PAPER_HANDOFF' });
    }
  } else if (command === 'shadow') {
    const d = read(file), s = Engine.createSession(d.request, d.config || {}, d.mode || 'adaptive');
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      const e = JSON.parse(line);
      if (e.type === 'ACTION') s.action(e.action, e.options || {});
      else s.push(e);
      console.log(JSON.stringify({ source: 'UNVERIFIED_EVENT_STREAM', snapshot: s.snapshot() }));
    }
  } else {
    const d = command === 'demo'
      ? { request: defaultReq, events: Engine.demo(file || 'range'), config: {} } : read(file);
    const mf = { engine: 'offline-v1', source: command === 'demo' ? 'SYNTHETIC_DEMO' : 'IMPORTED_UNVERIFIED',
      datasetSha256: hash(d), eventCount: d.events?.length ?? null, calibrated: false, protocolExact: false };
    if (command === 'analyze') output(Engine.analyzeRequest(d.request, sliceAsOf(d), d.config || {}), mf);
    else if (command === 'compare' || command === 'demo') {
      output(Engine.compare(d.request, d.events, d.config || {}), mf);
    } else if (command === 'run') output(Engine.run(d.request, d.events, d.config || {}, mode, d.manual || []), mf);
    else if (command === 'opportunities') {
      const pools = d.pools || [{ id: d.request.pool, events: d.events }];
      output({ opportunities: Engine.opportunities(pools, d.config || {}) }, mf);
    } else throw Error('Unknown command');
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
