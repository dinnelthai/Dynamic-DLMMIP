// Finalized Solana RPC account capture with SHA-256 archival manifest.
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {parseArgs} from 'node:util';
import {createReadRpc} from './live/rpc-read.mjs';

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function pubkey(v) {
  if (typeof v !== "string" || v.length < 32 || v.length > 44) return false;
  let n = 0n, count = 0;
  for (const c of v) {
    const d = B58.indexOf(c);
    if (d < 0) return false;
    n = n * 58n + BigInt(d);
  }
  for (; n > 0n; n >>= 8n) count++;
  return count + v.match(/^1*/)[0].length === 32;
}
function inspect(payload, addresses) {
  if (!payload || payload.error || payload.id !== 1 || payload.jsonrpc !== "2.0") throw Error("invalid RPC envelope");
  const r = payload.result;
  if (!Number.isSafeInteger(r?.context?.slot) || r.context.slot < 0 ||
      !Array.isArray(r.value) || r.value.length !== addresses.length) throw Error("invalid account response");
  return addresses.map((address, i) => {
    const a = r.value[i];
    if (a === null) return { address, status: "MISSING" };
    if (!pubkey(a?.owner) || !Array.isArray(a.data) || a.data[1] !== "base64" || typeof a.data[0] !== "string" ||
        !a.data[0].length || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(a.data[0])) {
      throw Error("invalid account record");
    }
    return { address, status: "PRESENT", owner: a.owner };
  });
}
export async function captureAccounts({ pool, accounts = [], provider = 'solana-rpc', rootDir = '', rpc = null,
    rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com' }) {
  const addresses = [pool, ...accounts];
  if (addresses.some(v => !pubkey(v)) || new Set(addresses).size !== addresses.length || addresses.length > 100) {
    throw Error('Provide a valid pool and up to 99 unique additional account addresses.');
  }
  if (!/^[a-zA-Z0-9_-]{1,48}$/.test(provider)) throw Error('Provider must be a short non-secret label.');
  const endpoint = new URL(rpcUrl);
  const localHttp = endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  if (endpoint.protocol !== 'https:' && !localHttp) throw Error('RPC requires HTTPS or local HTTP.');
  const rawRoot = rootDir ? join(rootDir, 'data', 'raw') : join('data', 'raw');
  await mkdir(rawRoot, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(rawRoot, 'accounts-'));
  const relDir = rootDir ? dir.slice(rootDir.endsWith('/') ? rootDir.length : rootDir.length + 1) : dir;
  const req = { jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts',
    params: [addresses, { encoding: 'base64', commitment: 'finalized' }] };
  const manifest = {
    schemaVersion: 1, provider, commitment: 'finalized', pool, addresses, requestedAt: new Date().toISOString(),
    status: 'BLOCKED', limitations: ['Account capture only; protocol identity and completeness not validated.',
      'One RPC context; does not reconstruct historical state.']
  };
  let stage = 'network';
  try {
    const r = await (rpc || createReadRpc(endpoint, { maxBytes: 32 * 1024 * 1024 }))(req), body = r.raw;
    manifest.receivedAt = new Date().toISOString();
    manifest.httpStatus = r.httpStatus;
    manifest.rpcAttempts = r.attempts;
    stage = 'validation';
    const inspected = inspect(r.payload, addresses);
    const hash = createHash('sha256').update(body, 'utf8').digest('hex');
    stage = 'storage';
    await writeFile(join(dir, 'accounts.json'), body, { mode: 0o600, flag: 'wx' });
    manifest.raw = { file: 'accounts.json', sha256: hash };
    manifest.contextSlot = r.payload.result.context.slot;
    manifest.accounts = inspected;
    manifest.status = inspected.every(a => a.status === 'PRESENT') ? 'CAPTURED_UNVERIFIED' : 'PARTIAL';
  } catch (e) {
    manifest.receivedAt ??= new Date().toISOString();
    manifest.failureStage = stage;
    if (/^RPC_[A-Z0-9_]+$/.test(e.message)) {
      Object.assign(manifest, { rpcReason: e.message, rpcAttempts: e.attempts,
        httpStatus: e.httpStatus, rpcCode: e.rpcCode });
    }
    manifest.error = stage === 'network' ? 'RPC connection/HTTP failed'
      : stage === 'validation' ? 'RPC payload invalid or returned an error' : 'Local storage failed';
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  return { directory: relDir, absDirectory: dir, status: manifest.status, contextSlot: manifest.contextSlot,
    failureStage: manifest.failureStage, rpcReason: manifest.rpcReason };
}
async function main() {
  const { values } = parseArgs({ options: { pool: { type: 'string' }, account: { type: 'string', multiple: true },
    provider: { type: 'string', default: 'solana-rpc' }, help: { type: 'boolean' } } });
  if (values.help) return void console.log('Usage: SOLANA_RPC_URL=... node research/capture-accounts.mjs ' +
    '--pool ADDRESS [--account ADDRESS ...] [--provider LABEL]');
  const out = await captureAccounts({ pool: values.pool, accounts: values.account ?? [], provider: values.provider });
  console.log(JSON.stringify({ directory: out.directory, status: out.status, contextSlot: out.contextSlot,
    failureStage: out.failureStage, rpcReason: out.rpcReason }));
  if (out.status !== 'CAPTURED_UNVERIFIED') process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Capture aborted: check arguments, RPC and permissions.');
    process.exitCode = 1;
  });
}
