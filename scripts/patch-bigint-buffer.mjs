#!/usr/bin/env node
/**
 * Upgrades bigint-buffer's slow hex-reverse pure-JS fallback to V8 native
 * DataView / Buffer BigInt intrinsics (readBigUInt64LE/BE) and removes the
 * noisy "bigint: Failed to load bindings" startup warning on systems without g++/make.
 */
import {readFile, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';

const target = resolve(process.argv[2] || 'research/live/node_modules/bigint-buffer/dist/node.js');

const FAST_IMPL = `'use strict';
Object.defineProperty(exports, "__esModule", { value: true });
let converter;
try { converter = require('bindings')('bigint_buffer'); } catch {}

function toBigIntLE(buf) {
  if (converter !== undefined) return converter.toBigInt(buf, false);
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

function toBigIntBE(buf) {
  if (converter !== undefined) return converter.toBigInt(buf, true);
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

function toBufferLE(num, width) {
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

const prev = await readFile(target, 'utf8');
if (!prev.includes('toBigIntLE')) {
  throw new Error(`Unexpected file at ${target}`);
}
await writeFile(target, FAST_IMPL, 'utf8');
console.log(`Patched ${target} with V8 native BigInt Buffer intrinsics.`);
