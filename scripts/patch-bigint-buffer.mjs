#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const target = process.argv[2] ? resolve(process.argv[2])
  : fileURLToPath(new URL('../research/live/node_modules/bigint-buffer/dist/node.js', import.meta.url));
const FAST_IMPL = `'use strict';
Object.defineProperty(exports, '__esModule', { value: true });
const asBuf = (r) => Buffer.isBuffer(r) ? r : ArrayBuffer.isView(r)
  ? Buffer.from(r.buffer, r.byteOffset, r.byteLength) : (() => { throw new TypeError('Expected Buffer'); })();
const rd = (b, o, le) => le ? b.readBigUInt64LE(o) : b.readBigUInt64BE(o);
function toBigInt(raw, le) {
  const b = asBuf(raw), n = b.length, k = n >> 3;
  if (!n) return 0n;
  if (n === 8) return rd(b, 0, le);
  if (n === 16) return le ? (rd(b, 8, true) << 64n) | rd(b, 0, true) : (rd(b, 0, false) << 64n) | rd(b, 8, false);
  let r = 0n;
  for (let i = 0; i < k; i++) r = (r << 64n) | rd(b, le ? (k - 1 - i) * 8 + (n & 7) : i * 8, le);
  for (let i = 0; i < (n & 7); i++) r = (r << 8n) | BigInt(b[le ? (n & 7) - 1 - i : k * 8 + i]);
  return r;
}
function toBuffer(num, w, le) {
  let v = typeof num === 'bigint' ? num : BigInt(num), out = Buffer.alloc(w > 0 ? w : 0);
  if (!Number.isInteger(w) || w < 0 || v < 0n) throw new RangeError('Invalid width or negative BigInt');
  for (let i = 0; i + 8 <= w && v > 0n; i += 8, v >>= 64n)
    le ? out.writeBigUInt64LE(BigInt.asUintN(64, v), i) : out.writeBigUInt64BE(BigInt.asUintN(64, v), w - 8 - i);
  for (let i = (w >> 3) * 8; i < w && v > 0n; i++, v >>= 8n) out[le ? i : w - 1 - i] = Number(v & 0xffn);
  return out;
}
exports.toBigIntLE = (b) => toBigInt(b, true);
exports.toBigIntBE = (b) => toBigInt(b, false);
exports.toBufferLE = (n, w) => toBuffer(n, w, true);
exports.toBufferBE = (n, w) => toBuffer(n, w, false);
`;
const prev = await readFile(target, 'utf8').catch((e) => (e?.code === 'ENOENT' && !process.argv[2])
  ? process.exit(0) : Promise.reject(e));
if (!prev.includes('toBigIntLE')) throw new Error('Unexpected file at ' + target);
await writeFile(target, FAST_IMPL, 'utf8');
console.log('Patched ' + target);
