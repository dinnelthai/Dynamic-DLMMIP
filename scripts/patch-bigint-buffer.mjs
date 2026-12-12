#!/usr/bin/env node
/**
 * Upgrades bigint-buffer's slow hex-reverse pure-JS fallback to V8 native
 * Buffer BigInt intrinsics (readBigUInt64LE/BE & writeBigUInt64LE/BE), avoids
 * unmaintained native N-API v1 bindings (preventing ABI crashes across Node
 * upgrades and "bigint: Failed to load bindings" warnings), and resolves
 * reliably from any working directory (including npm postinstall).
 */
import {readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const defaultTarget = fileURLToPath(
  new URL('../research/live/node_modules/bigint-buffer/dist/node.js', import.meta.url)
);
const target = process.argv[2] ? resolve(process.argv[2]) : defaultTarget;

const FAST_IMPL = `'use strict';
Object.defineProperty(exports, "__esModule", { value: true });

function asBuf(buf) {
  if (Buffer.isBuffer(buf)) return buf;
  if (ArrayBuffer.isView(buf)) return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  throw new TypeError('Expected Buffer or Uint8Array');
}

function toBigIntLE(rawBuf) {
  const buf = asBuf(rawBuf);
  const len = buf.length;
  if (len === 0) return 0n;
  if (len === 8) return buf.readBigUInt64LE(0);
  let res = 0n;
  let i = len;
  while (i >= 8) {
    i -= 8;
    res = (res << 64n) | buf.readBigUInt64LE(i);
  }
  while (i > 0) {
    i -= 1;
    res = (res << 8n) | BigInt(buf[i]);
  }
  return res;
}
exports.toBigIntLE = toBigIntLE;

function toBigIntBE(rawBuf) {
  const buf = asBuf(rawBuf);
  const len = buf.length;
  if (len === 0) return 0n;
  if (len === 8) return buf.readBigUInt64BE(0);
  let res = 0n;
  let i = 0;
  while (i + 8 <= len) {
    res = (res << 64n) | buf.readBigUInt64BE(i);
    i += 8;
  }
  while (i < len) {
    res = (res << 8n) | BigInt(buf[i]);
    i += 1;
  }
  return res;
}
exports.toBigIntBE = toBigIntBE;

function checkWidthAndSign(num, width) {
  if (!Number.isInteger(width) || width < 0) throw new RangeError('Invalid byte width');
  if (typeof num !== 'bigint') num = BigInt(num);
  if (num < 0n) throw new RangeError('Negative BigInt not supported for unsigned buffer');
  if (width === 0 ? num > 0n : (num >> BigInt(width * 8)) > 0n) {
    throw new RangeError('BigInt exceeds byte width');
  }
  return num;
}

function toBufferLE(num, width) {
  num = checkWidthAndSign(num, width);
  if (width === 8) {
    const out = Buffer.allocUnsafe(8);
    out.writeBigUInt64LE(BigInt.asUintN(64, num), 0);
    return out;
  }
  const out = Buffer.alloc(width);
  let v = num;
  let i = 0;
  while (i + 8 <= width && v > 0n) {
    out.writeBigUInt64LE(BigInt.asUintN(64, v), i);
    v >>= 64n;
    i += 8;
  }
  while (i < width && v > 0n) {
    out[i++] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}
exports.toBufferLE = toBufferLE;

function toBufferBE(num, width) {
  num = checkWidthAndSign(num, width);
  if (width === 8) {
    const out = Buffer.allocUnsafe(8);
    out.writeBigUInt64BE(BigInt.asUintN(64, num), 0);
    return out;
  }
  const out = Buffer.alloc(width);
  let v = num;
  let i = width;
  while (i >= 8 && v > 0n) {
    i -= 8;
    out.writeBigUInt64BE(BigInt.asUintN(64, v), i);
    v >>= 64n;
  }
  while (i > 0 && v > 0n) {
    i -= 1;
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}
exports.toBufferBE = toBufferBE;
`;

let prev = null;
try {
  prev = await readFile(target, 'utf8');
} catch (err) {
  if (err?.code === 'ENOENT' && !process.argv[2]) {
    process.exit(0);
  }
  throw err;
}
if (!prev.includes('toBigIntLE')) {
  throw new Error(`Unexpected file at ${target}`);
}
await writeFile(target, FAST_IMPL, 'utf8');
console.log(`Patched ${target} with V8 native BigInt Buffer intrinsics.`);
