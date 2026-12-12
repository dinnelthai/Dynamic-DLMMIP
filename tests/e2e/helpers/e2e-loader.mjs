import {mkdtemp, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {Readable} from 'node:stream';
import {fileURLToPath, pathToFileURL} from 'node:url';

export const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const IDL_PATH = join(ROOT, 'data/raw/dlmm-idl.json');

export async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}

export async function importRepoModule(relPath) {
  const full = resolve(ROOT, relPath);
  try {
    return await import(pathToFileURL(full).href);
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') {
      const wrapped = new Error(
        `Required module or workspace dependency unavailable while loading ${relPath}: ${err.message}`
      );
      wrapped.cause = err;
      wrapped.code = 'E2E_DEPENDENCY_MISSING';
      throw wrapped;
    }
    throw err;
  }
}

export async function loadSolanaDeps() {
  try {
    const liveReq = createRequire(join(ROOT, 'research/live/package.json'));
    const resolveEsm = pkg => pathToFileURL(liveReq.resolve(pkg)).href;
    const [web3, splToken, anchorMod, bs58Mod] = await Promise.all([
      import(resolveEsm('@solana/web3.js')),
      import(resolveEsm('@solana/spl-token')),
      import(resolveEsm('@coral-xyz/anchor')),
      import(resolveEsm('bs58'))
    ]);
    return {
      web3,
      PublicKey: web3.PublicKey,
      VersionedTransaction: web3.VersionedTransaction,
      splToken,
      anchor: anchorMod.default ?? anchorMod,
      bs58: bs58Mod.default ?? bs58Mod
    };
  } catch (err) {
    const wrapped = new Error(
      `Workspace npm dependencies in research/live/node_modules are not installed (${err.message}). Run M1 / npm ci in research/live first.`
    );
    wrapped.cause = err;
    wrapped.code = 'E2E_NODE_MODULES_MISSING';
    throw wrapped;
  }
}

export async function loadCockpitBundle() {
  const [
    solana,
    integerMod,
    engineMod,
    simCore,
    fetcherMod,
    txXray,
    loggerMod,
    hunterMod,
    serverMod,
    sdkRuntime,
    inspectPool
  ] = await Promise.all([
    loadSolanaDeps(),
    importRepoModule('research/integer.mjs'),
    importRepoModule('research/engine.mjs'),
    importRepoModule('research/live/cockpit/simulator-core.mjs'),
    importRepoModule('research/live/cockpit/onchain-fetcher.mjs'),
    importRepoModule('research/live/cockpit/tx-xray.mjs'),
    importRepoModule('research/live/cockpit/autopilot-logger.mjs'),
    importRepoModule('research/live/cockpit/auto-hunter.mjs'),
    importRepoModule('research/live/cockpit/cockpit-server.mjs'),
    importRepoModule('research/live/sdk-runtime.mjs'),
    importRepoModule('research/live/inspect-pool.mjs')
  ]);
  return {
    ...solana,
    IntegerKernel: integerMod.IntegerKernel,
    Engine: engineMod.Engine,
    simCore,
    fetcherMod,
    txXray,
    loggerMod,
    hunterMod,
    serverMod,
    sdkRuntime,
    inspectPool
  };
}

export async function invokeAppHandler(app, method, url, {body = null, headers = {}, remoteAddress = '127.0.0.1'} = {}) {
  const req = Readable.from(body != null ? [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))] : []);
  req.method = method;
  req.url = url;
  req.headers = {host: '127.0.0.1:8791', ...headers};
  req.socket = {remoteAddress};
  req.setTimeout = () => {};

  let statusCode = 200;
  let resHeaders = {};
  const chunks = [];
  let ended = false;

  const res = {
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    setTimeout() {},
    writeHead(code, hdrs = {}) {
      statusCode = code;
      resHeaders = {...resHeaders, ...hdrs};
    },
    setHeader(k, v) {
      resHeaders[String(k).toLowerCase()] = v;
    },
    write(chunk) {
      if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    },
    end(chunk) {
      if (chunk != null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      ended = true;
      this.writableEnded = true;
    }
  };

  await app.handler(req, res);
  const raw = Buffer.concat(chunks).toString('utf8');
  return {
    statusCode,
    headers: resHeaders,
    raw,
    ended,
    json() {
      return JSON.parse(raw);
    }
  };
}
