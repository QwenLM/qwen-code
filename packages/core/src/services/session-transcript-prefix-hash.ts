/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import fs from 'node:fs';
import type * as fsp from 'node:fs/promises';
import { Readable } from 'node:stream';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  isUnverifiableIdentityError,
  openNoFollow,
} from '../utils/no-follow-open.js';
import {
  forEachPrunedTranscriptLine,
  getRustTranscriptIndexMinBytes,
  hasPruneTranscriptHelper,
  isRustTranscriptIndexDisabled,
  verifyTranscriptPrefixWithRust,
  type RustPrunedTranscriptHashMeta,
  type RustPruneTranscriptOptions,
  type RustVerifyPrefixResult,
} from './session-scanner.js';

const debugLogger = createDebugLogger('SESSION_TRANSCRIPT');

export const PREFIX_HASH_CHUNK_BYTES = 256 * 1024;
export const PREFIX_CHUNK_SIZE = 1024 * 1024;
export const MAX_JS_MIDSTATE_DELTA_BYTES = 2 * 1024 * 1024;
export const JS_MIDSTATE_DELTA_BASE_RATIO = 16;
export const PREFIX_SHA256_HEX_LENGTH = 64;
export const PREFIX_SHA256_PLACEHOLDER = '0'.repeat(PREFIX_SHA256_HEX_LENGTH);

// Clamp pure-JS double hashing at min(rustMinBytes, 2 MiB) to mirror the
// base-side preferMidstate boundary, and only pay the O(base) native OpenSSL
// re-verify when the delta is large enough relative to the base
// (deltaBytes * 16 >= baseBytes) that re-reading the base beats pure-JS
// continuation.
export function shouldAvoidPureJsMidstateDelta(
  deltaBytes: number,
  baseBytes: number,
): boolean {
  if (deltaBytes <= 0) return false;
  const cap = Math.min(
    getRustTranscriptIndexMinBytes(),
    MAX_JS_MIDSTATE_DELTA_BYTES,
  );
  return (
    deltaBytes >= cap && deltaBytes * JS_MIDSTATE_DELTA_BASE_RATIO >= baseBytes
  );
}

export type SessionTranscriptIndexCacheAdmissionReason =
  | 'admitted'
  | 'budget_dropped_incremental'
  | 'budget_rejected_index'
  | 'io_error'
  | 'snapshot_changed'
  | 'stale';

export interface SessionTranscriptIndexCacheAdmission {
  reason: SessionTranscriptIndexCacheAdmissionReason;
  distinctUuids: number;
}

let lastIndexCacheAdmissionForTest:
  | SessionTranscriptIndexCacheAdmission
  | undefined;

export function recordIndexCacheAdmissionForTest(
  reason?: SessionTranscriptIndexCacheAdmissionReason,
  distinctUuids = 0,
): void {
  lastIndexCacheAdmissionForTest = reason
    ? { reason, distinctUuids }
    : undefined;
}

export function getLastSessionTranscriptIndexCacheAdmissionForTest():
  | SessionTranscriptIndexCacheAdmission
  | undefined {
  return lastIndexCacheAdmissionForTest;
}

// Test-only: override the single-pass Rust hash outcome so tests can
// deterministically exercise fail-closed ('') sidecar protection.
let rustTranscriptHashOutcomeForTest: string | undefined;

export function setRustTranscriptHashOutcomeForTest(
  outcome: string | undefined,
): void {
  rustTranscriptHashOutcomeForTest = outcome;
}

// ---------- Zero-dependency FIPS 180-4 SHA-256 with serializable midstate ----------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
  0x1f83d9ab, 0x5be0cd19,
]);

const HEX_LOWER_RE = /^[0-9a-f]*$/;

export interface Sha256Midstate {
  readonly state: Uint32Array;
  readonly tail: Uint8Array;
  readonly totalLength: number;
}

export function serializeSha256Midstate(midstate: Sha256Midstate): string {
  const stateBuf = Buffer.allocUnsafe(32);
  for (let i = 0; i < 8; i += 1) {
    stateBuf.writeUInt32BE(midstate.state[i]!, i * 4);
  }
  return `${stateBuf.toString('hex')}:${midstate.totalLength}:${Buffer.from(
    midstate.tail.buffer,
    midstate.tail.byteOffset,
    midstate.tail.byteLength,
  ).toString('hex')}`;
}

export function parseSha256Midstate(spec: string): Sha256Midstate | undefined {
  const parts = spec.split(':');
  if (parts.length !== 3) return undefined;
  const [stateHex, lenStr, tailHex] = parts;
  if (
    !stateHex ||
    stateHex.length !== 64 ||
    !HEX_LOWER_RE.test(stateHex) ||
    !lenStr ||
    !/^[0-9]+$/.test(lenStr) ||
    tailHex === undefined ||
    tailHex.length > 126 ||
    tailHex.length % 2 !== 0 ||
    !HEX_LOWER_RE.test(tailHex)
  ) {
    return undefined;
  }
  const totalLength = Number(lenStr);
  if (!Number.isSafeInteger(totalLength) || totalLength < 0) {
    return undefined;
  }
  if (tailHex.length !== (totalLength % 64) * 2) {
    return undefined;
  }
  const stateBuf = Buffer.from(stateHex, 'hex');
  const state = new Uint32Array(8);
  for (let i = 0; i < 8; i += 1) {
    state[i] = stateBuf.readUInt32BE(i * 4);
  }
  const tail = new Uint8Array(Buffer.from(tailHex, 'hex'));
  return { state, tail, totalLength };
}

export class Sha256Incremental {
  private readonly state: Uint32Array;
  private readonly buf: Uint8Array;
  private bufLen: number;
  private totalLen: number;
  private readonly w = new Uint32Array(64);

  private constructor(
    state: Uint32Array,
    tail: Uint8Array,
    totalLength: number,
  ) {
    this.state = new Uint32Array(state);
    this.buf = new Uint8Array(64);
    this.buf.set(tail);
    this.bufLen = tail.length;
    this.totalLen = totalLength;
  }

  static create(): Sha256Incremental {
    return new Sha256Incremental(SHA256_IV, new Uint8Array(0), 0);
  }

  static fromMidstate(midstate: Sha256Midstate): Sha256Incremental {
    return new Sha256Incremental(
      midstate.state,
      midstate.tail,
      midstate.totalLength,
    );
  }

  get totalLength(): number {
    return this.totalLen;
  }

  clone(): Sha256Incremental {
    return new Sha256Incremental(
      this.state,
      this.buf.subarray(0, this.bufLen),
      this.totalLen,
    );
  }

  exportMidstate(): Sha256Midstate {
    return {
      state: new Uint32Array(this.state),
      tail: new Uint8Array(this.buf.subarray(0, this.bufLen)),
      totalLength: this.totalLen,
    };
  }

  private compressBlock(block: Uint8Array, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      w[i] =
        ((block[j]! << 24) |
          (block[j + 1]! << 16) |
          (block[j + 2]! << 8) |
          block[j + 3]!) >>>
        0;
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 =
        ((w15 >>> 7) | (w15 << 25)) ^
        ((w15 >>> 18) | (w15 << 14)) ^
        (w15 >>> 3);
      const s1 =
        ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = this.state[0]!;
    let b = this.state[1]!;
    let c = this.state[2]!;
    let d = this.state[3]!;
    let e = this.state[4]!;
    let f = this.state[5]!;
    let g = this.state[6]!;
    let h = this.state[7]!;

    for (let i = 0; i < 64; i += 1) {
      const s1 =
        ((e >>> 6) | (e << 26)) ^
        ((e >>> 11) | (e << 21)) ^
        ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 =
        ((a >>> 2) | (a << 30)) ^
        ((a >>> 13) | (a << 19)) ^
        ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }

    this.state[0] = (this.state[0]! + a) >>> 0;
    this.state[1] = (this.state[1]! + b) >>> 0;
    this.state[2] = (this.state[2]! + c) >>> 0;
    this.state[3] = (this.state[3]! + d) >>> 0;
    this.state[4] = (this.state[4]! + e) >>> 0;
    this.state[5] = (this.state[5]! + f) >>> 0;
    this.state[6] = (this.state[6]! + g) >>> 0;
    this.state[7] = (this.state[7]! + h) >>> 0;
  }

  update(data: Uint8Array): void {
    const len = data.length;
    if (len === 0) return;
    this.totalLen += len;
    let offset = 0;
    if (this.bufLen > 0) {
      const take = Math.min(64 - this.bufLen, len);
      this.buf.set(data.subarray(0, take), this.bufLen);
      this.bufLen += take;
      offset += take;
      if (this.bufLen === 64) {
        this.compressBlock(this.buf, 0);
        this.bufLen = 0;
      }
    }
    while (offset + 64 <= len) {
      this.compressBlock(data, offset);
      offset += 64;
    }
    if (offset < len) {
      const rem = data.subarray(offset);
      this.buf.set(rem, 0);
      this.bufLen = rem.length;
    }
  }

  digestBytes(): Buffer {
    const copy = this.clone();
    const bitLen = BigInt(copy.totalLen) * 8n;
    copy.buf[copy.bufLen] = 0x80;
    copy.bufLen += 1;
    if (copy.bufLen > 56) {
      copy.buf.fill(0, copy.bufLen, 64);
      copy.compressBlock(copy.buf, 0);
      copy.bufLen = 0;
    }
    copy.buf.fill(0, copy.bufLen, 56);
    const padBuf = Buffer.from(copy.buf.buffer, copy.buf.byteOffset, 64);
    padBuf.writeBigUInt64BE(bitLen, 56);
    copy.compressBlock(copy.buf, 0);
    const out = Buffer.allocUnsafe(32);
    for (let i = 0; i < 8; i += 1) {
      out.writeUInt32BE(copy.state[i]!, i * 4);
    }
    return out;
  }

  digestHex(): string {
    return this.digestBytes().toString('hex');
  }
}

// ---------- Chunked SHA-256 prefix state for parallel verification ----------

export interface PrefixChunkDigest {
  readonly chunkSize: number;
  readonly totalLength: number;
  readonly fullChunkHashes: Buffer;
  readonly chunkRoot: string;
}

export interface PrefixChunkState extends PrefixChunkDigest {
  readonly tailMidstate: Sha256Midstate;
}

export function toPrefixChunkDigest(
  state: PrefixChunkState | PrefixChunkDigest,
): PrefixChunkDigest {
  return {
    chunkSize: state.chunkSize,
    totalLength: state.totalLength,
    fullChunkHashes: state.fullChunkHashes,
    chunkRoot: state.chunkRoot,
  };
}

const PREFIX_SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function isValidPrefixChunkDigest(
  digest: PrefixChunkDigest | undefined,
  expectedLength: number,
): digest is PrefixChunkDigest {
  if (!digest) return false;
  if (
    !Number.isSafeInteger(digest.chunkSize) ||
    digest.chunkSize < 64 ||
    digest.chunkSize % 64 !== 0 ||
    digest.chunkSize > 64 * 1024 * 1024
  ) {
    return false;
  }
  if (
    !Number.isSafeInteger(expectedLength) ||
    expectedLength <= 0 ||
    digest.totalLength !== expectedLength
  ) {
    return false;
  }
  if (!PREFIX_SHA256_HEX_RE.test(digest.chunkRoot)) {
    return false;
  }
  const expectedFullBytes = Math.floor(expectedLength / digest.chunkSize) * 32;
  return digest.fullChunkHashes.length === expectedFullBytes;
}

export function computePrefixChunkRootFromTailDigest(
  chunkSize: number,
  totalLength: number,
  fullChunkHashes: Buffer,
  tailDigest: Buffer | undefined,
): string {
  const hash = crypto.createHash('sha256');
  if (fullChunkHashes.length > 0) {
    hash.update(fullChunkHashes);
  }
  if (tailDigest && tailDigest.length > 0) {
    hash.update(tailDigest);
  }
  const meta = Buffer.allocUnsafe(16);
  meta.writeBigUInt64LE(BigInt(chunkSize), 0);
  meta.writeBigUInt64LE(BigInt(totalLength), 8);
  hash.update(meta);
  return hash.digest('hex');
}

export function computePrefixChunkRoot(
  chunkSize: number,
  totalLength: number,
  fullChunkHashes: Buffer,
  tailMidstate: Sha256Midstate,
): string {
  return computePrefixChunkRootFromTailDigest(
    chunkSize,
    totalLength,
    fullChunkHashes,
    tailMidstate.totalLength > 0
      ? Sha256Incremental.fromMidstate(tailMidstate).digestBytes()
      : undefined,
  );
}

/**
 * OpenSSL-backed streaming chunked SHA-256 hasher for paths that produce
 * `SerializedPrefixChunkDigest` snapshots (such as live prompt-time recording
 * or full JS scans) without running pure-JS SHA-256 on bulk data.
 */
export class OpenSslPrefixChunkHasher {
  readonly chunkSize: number;
  private totalLen: number;
  private readonly fullChunks: Buffer[];
  private current: crypto.Hash;
  private currentBytes: number;

  private constructor(
    chunkSize: number,
    totalLength: number,
    fullChunkHashes: Buffer,
    current: crypto.Hash,
    currentBytes: number,
  ) {
    this.chunkSize = chunkSize;
    this.totalLen = totalLength;
    this.fullChunks =
      fullChunkHashes.length > 0 ? [Buffer.from(fullChunkHashes)] : [];
    this.current = current;
    this.currentBytes = currentBytes;
  }

  static create(chunkSize = PREFIX_CHUNK_SIZE): OpenSslPrefixChunkHasher {
    return new OpenSslPrefixChunkHasher(
      chunkSize,
      0,
      Buffer.alloc(0),
      crypto.createHash('sha256'),
      0,
    );
  }

  static fromFullChunkHashes(
    fullChunkHashes: Buffer,
    tailChunkBytes: Buffer,
    chunkSize = PREFIX_CHUNK_SIZE,
  ): OpenSslPrefixChunkHasher | undefined {
    if (
      !Number.isSafeInteger(chunkSize) ||
      chunkSize < 64 ||
      chunkSize % 64 !== 0 ||
      chunkSize > 64 * 1024 * 1024 ||
      fullChunkHashes.length % 32 !== 0 ||
      tailChunkBytes.length >= chunkSize
    ) {
      return undefined;
    }
    const current = crypto.createHash('sha256');
    if (tailChunkBytes.length > 0) {
      current.update(tailChunkBytes);
    }
    const totalLength =
      (fullChunkHashes.length / 32) * chunkSize + tailChunkBytes.length;
    return new OpenSslPrefixChunkHasher(
      chunkSize,
      totalLength,
      fullChunkHashes,
      current,
      tailChunkBytes.length,
    );
  }

  get totalLength(): number {
    return this.totalLen;
  }

  update(data: Uint8Array): void {
    let offset = 0;
    while (offset < data.length) {
      const need = this.chunkSize - this.currentBytes;
      const take = Math.min(need, data.length - offset);
      this.current.update(data.subarray(offset, offset + take));
      offset += take;
      this.currentBytes += take;
      this.totalLen += take;
      if (this.currentBytes === this.chunkSize) {
        this.fullChunks.push(this.current.digest());
        this.current = crypto.createHash('sha256');
        this.currentBytes = 0;
      }
    }
  }

  toDigest(): PrefixChunkDigest | undefined {
    if (this.totalLen <= 0) return undefined;
    const fullChunkHashes =
      this.fullChunks.length === 0
        ? Buffer.alloc(0)
        : this.fullChunks.length === 1
          ? this.fullChunks[0]!
          : Buffer.concat(this.fullChunks);
    const tailDigest =
      this.currentBytes > 0 ? this.current.copy().digest() : undefined;
    const chunkRoot = computePrefixChunkRootFromTailDigest(
      this.chunkSize,
      this.totalLen,
      fullChunkHashes,
      tailDigest,
    );
    return {
      chunkSize: this.chunkSize,
      totalLength: this.totalLen,
      fullChunkHashes,
      chunkRoot,
    };
  }

  toSerializedDigest(): SerializedPrefixChunkDigest | undefined {
    const digest = this.toDigest();
    return digest
      ? encodeSerializedPrefixChunkDigest(digest, this.totalLen)
      : undefined;
  }
}

export class PrefixChunkAccumulator {
  private readonly chunkSize: number;
  private totalLen: number;
  private readonly fullChunks: Buffer[];
  private current: Sha256Incremental;

  private constructor(
    chunkSize: number,
    totalLength: number,
    baseFullChunkHashes: Buffer,
    tailMidstate: Sha256Midstate,
  ) {
    this.chunkSize = chunkSize;
    this.totalLen = totalLength;
    this.fullChunks =
      baseFullChunkHashes.length > 0 ? [Buffer.from(baseFullChunkHashes)] : [];
    this.current = Sha256Incremental.fromMidstate(tailMidstate);
  }

  static create(chunkSize = PREFIX_CHUNK_SIZE): PrefixChunkAccumulator {
    return new PrefixChunkAccumulator(
      chunkSize,
      0,
      Buffer.alloc(0),
      Sha256Incremental.create().exportMidstate(),
    );
  }

  static fromState(state: PrefixChunkState): PrefixChunkAccumulator {
    return new PrefixChunkAccumulator(
      state.chunkSize,
      state.totalLength,
      state.fullChunkHashes,
      state.tailMidstate,
    );
  }

  update(data: Uint8Array): void {
    let offset = 0;
    while (offset < data.length) {
      const need = this.chunkSize - this.current.totalLength;
      const take = Math.min(need, data.length - offset);
      this.current.update(data.subarray(offset, offset + take));
      offset += take;
      this.totalLen += take;
      if (this.current.totalLength === this.chunkSize) {
        this.fullChunks.push(this.current.digestBytes());
        this.current = Sha256Incremental.create();
      }
    }
  }

  finalizeState(): PrefixChunkState {
    const fullChunkHashes =
      this.fullChunks.length === 0
        ? Buffer.alloc(0)
        : this.fullChunks.length === 1
          ? this.fullChunks[0]!
          : Buffer.concat(this.fullChunks);
    const tailMidstate = this.current.exportMidstate();
    const chunkRoot = computePrefixChunkRoot(
      this.chunkSize,
      this.totalLen,
      fullChunkHashes,
      tailMidstate,
    );
    return {
      chunkSize: this.chunkSize,
      totalLength: this.totalLen,
      fullChunkHashes,
      tailMidstate,
      chunkRoot,
    };
  }
}

export function estimatePrefixChunkStateBytes(
  state: PrefixChunkState | PrefixChunkDigest | undefined,
): number {
  if (!state) return 0;
  // fullChunkHashes buffer + optional tail midstate + 128B chunkRoot UTF-16 string + object headers.
  const tailBytes =
    'tailMidstate' in state ? 32 + state.tailMidstate.tail.byteLength : 0;
  return 256 + 128 + state.fullChunkHashes.byteLength + tailBytes;
}

export function estimatePrefixHashMetadataBytes(state: {
  linearMidstate?: Sha256Midstate;
  chunkState?: PrefixChunkState;
  chunkDigest?: PrefixChunkDigest;
}): number {
  return (
    (state.linearMidstate ? 128 : 0) +
    estimatePrefixChunkStateBytes(state.chunkState ?? state.chunkDigest)
  );
}

export function buildPrefixChunkStateFromRustHash(
  rustHash: RustPrunedTranscriptHashMeta,
  baseChunkState: PrefixChunkState | undefined,
  snapshotSize: number,
): PrefixChunkState | undefined {
  if (snapshotSize <= 0) return undefined;
  const chunkSize = rustHash.chunkSize;
  if (baseChunkState && baseChunkState.chunkSize !== chunkSize) {
    return undefined;
  }
  const tailMidstate = parseSha256Midstate(rustHash.tailMidstate);
  if (!tailMidstate || tailMidstate.totalLength !== snapshotSize % chunkSize) {
    return undefined;
  }
  const deltaBuf = Buffer.from(rustHash.deltaFullChunkHashes, 'hex');
  const fullChunkHashes = baseChunkState
    ? Buffer.concat([baseChunkState.fullChunkHashes, deltaBuf])
    : deltaBuf;
  const expectedFullBytes = Math.floor(snapshotSize / chunkSize) * 32;
  if (fullChunkHashes.length !== expectedFullBytes) {
    return undefined;
  }
  const chunkRoot = computePrefixChunkRoot(
    chunkSize,
    snapshotSize,
    fullChunkHashes,
    tailMidstate,
  );
  if (rustHash.chunkRoot !== undefined && rustHash.chunkRoot !== chunkRoot) {
    return undefined;
  }
  return {
    chunkSize,
    totalLength: snapshotSize,
    fullChunkHashes,
    tailMidstate,
    chunkRoot,
  };
}

export function buildVerifiedPrefixFromRustUpgrade(
  result: RustVerifyPrefixResult,
  baseSize: number,
  expectedSha256: string,
):
  | { linearMidstate: Sha256Midstate; chunkState: PrefixChunkState }
  | undefined {
  if (
    !result.matched ||
    !result.linearMidstate ||
    !result.chunkSize ||
    result.fullChunkHashes === undefined ||
    !result.tailMidstate ||
    !result.chunkRoot
  ) {
    return undefined;
  }
  const linearMidstate = parseSha256Midstate(result.linearMidstate);
  const tailMidstate = parseSha256Midstate(result.tailMidstate);
  if (
    !linearMidstate ||
    linearMidstate.totalLength !== baseSize ||
    Sha256Incremental.fromMidstate(linearMidstate).digestHex() !==
      expectedSha256 ||
    !tailMidstate ||
    tailMidstate.totalLength !== baseSize % result.chunkSize
  ) {
    return undefined;
  }
  const fullChunkHashes = Buffer.from(result.fullChunkHashes, 'hex');
  if (fullChunkHashes.length !== Math.floor(baseSize / result.chunkSize) * 32) {
    return undefined;
  }
  const chunkRoot = computePrefixChunkRoot(
    result.chunkSize,
    baseSize,
    fullChunkHashes,
    tailMidstate,
  );
  if (chunkRoot !== result.chunkRoot) {
    return undefined;
  }
  return {
    linearMidstate,
    chunkState: {
      chunkSize: result.chunkSize,
      totalLength: baseSize,
      fullChunkHashes,
      tailMidstate,
      chunkRoot,
    },
  };
}

function closeReadOnlyHandleBestEffort(handle: fsp.FileHandle): Promise<void> {
  // Ignore close errors on read-only handles so cleanup never masks the
  // primary read result or refusal/abort error.
  return handle.close().catch(() => {});
}

export interface OpenRegularTranscriptFileOptions {
  signal?: AbortSignal;
  /**
   * When true, falls back to a check-then-open sequence (`lstat` followed by a
   * non-blocking open) if `openNoFollow` cannot prove inode identity (e.g.
   * Windows FAT/exFAT/SMB volumes that report inode 0). Because inode 0 cannot
   * prove cross-syscall identity via `assertSameIdentity`, this fallback is
   * explicitly check-then-open rather than race-proof; static symlinks and
   * non-regular files are still rejected by `lstat` and `handle.stat()`.
   */
  allowUnverifiableIdentityFallback?: boolean;
}

export async function openRegularTranscriptFileWithStat(
  filePath: string,
  options: OpenRegularTranscriptFileOptions = {},
): Promise<{ handle: fsp.FileHandle; stats: fs.Stats } | undefined> {
  const { signal, allowUnverifiableIdentityFallback = false } = options;
  signal?.throwIfAborted();
  let handle: fsp.FileHandle;
  try {
    handle = await openNoFollow(filePath, { nonBlocking: true });
  } catch (error) {
    if (
      allowUnverifiableIdentityFallback &&
      isUnverifiableIdentityError(error)
    ) {
      signal?.throwIfAborted();
      try {
        const lstat = await fs.promises.lstat(filePath);
        if (!lstat.isFile()) return undefined;
        signal?.throwIfAborted();
        const nonBlock =
          typeof fs.constants.O_NONBLOCK === 'number'
            ? fs.constants.O_NONBLOCK
            : 0;
        handle = await fs.promises.open(
          filePath,
          fs.constants.O_RDONLY | nonBlock,
        );
      } catch (fallbackError) {
        signal?.throwIfAborted();
        const fallbackCode = (fallbackError as NodeJS.ErrnoException).code;
        if (
          fallbackCode === 'ELOOP' ||
          fallbackCode === 'ENOENT' ||
          fallbackCode === 'ENOTDIR' ||
          fallbackCode === 'EISDIR' ||
          fallbackCode === 'ENXIO'
        ) {
          return undefined;
        }
        throw fallbackError;
      }
    } else {
      signal?.throwIfAborted();
      const code = (error as NodeJS.ErrnoException).code;
      if (
        isUnverifiableIdentityError(error) ||
        code === 'ELOOP' ||
        code === 'ENOENT' ||
        code === 'ENOTDIR' ||
        code === 'EISDIR' ||
        code === 'ENXIO'
      ) {
        return undefined;
      }
      throw error;
    }
  }
  try {
    signal?.throwIfAborted();
    const stats = await handle.stat();
    if (!stats.isFile()) {
      await closeReadOnlyHandleBestEffort(handle);
      return undefined;
    }
    return { handle, stats };
  } catch (error) {
    await closeReadOnlyHandleBestEffort(handle);
    throw error;
  }
}

export async function openRegularTranscriptFile(
  filePath: string,
  signal?: AbortSignal,
): Promise<fsp.FileHandle | undefined> {
  const opened = await openRegularTranscriptFileWithStat(filePath, { signal });
  return opened?.handle;
}

/**
 * Streams bytes from an already-opened {@link fsp.FileHandle} via positional
 * `handle.read(...)` without closing the handle when the stream ends or is
 * destroyed. The caller remains the sole owner and closes the handle after any
 * follow-up reads on the same descriptor complete.
 */
export function createBorrowedHandleReadStream(
  handle: fsp.FileHandle,
  byteLimit = Infinity,
): Readable {
  let position = 0;
  let inFlight: Promise<unknown> | undefined;
  return new Readable({
    highWaterMark: 16 * 1024,
    read(size) {
      if (this.destroyed) return;
      const length = Math.min(size, byteLimit - position);
      if (length === 0) {
        this.push(null);
        return;
      }
      const buffer = Buffer.allocUnsafe(length);
      const pending = handle.read(buffer, 0, length, position).then(
        ({ bytesRead }) => {
          if (inFlight === pending) inFlight = undefined;
          if (this.destroyed) return;
          if (bytesRead === 0) {
            this.push(null);
          } else {
            position += bytesRead;
            this.push(buffer.subarray(0, bytesRead));
          }
        },
        (error) => {
          if (inFlight === pending) inFlight = undefined;
          if (!this.destroyed) this.destroy(error);
        },
      );
      inFlight = pending;
    },
    destroy(error, callback) {
      if (inFlight) {
        void inFlight.finally(() => callback(error));
      } else {
        callback(error);
      }
    },
  });
}

export async function verifyByteIsNewline(
  filePath: string,
  offset: number,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (offset < 0) return false;
  const handle = await openRegularTranscriptFile(filePath, signal);
  if (!handle) return false;
  try {
    signal?.throwIfAborted();
    const buffer = Buffer.allocUnsafe(1);
    const { bytesRead } = await handle.read(buffer, 0, 1, offset);
    return bytesRead === 1 && buffer[0] === 0x0a;
  } finally {
    await closeReadOnlyHandleBestEffort(handle);
  }
}

// Empty ranges (endExclusive === startOffset) are treated as a zero-byte no-op
// without opening the path (true unless requireTrailingNewline is set), matching
// updateHashFromRange's contract; non-empty ranges enforce openRegularTranscriptFile.
export async function readRegularFileRange(params: {
  filePath: string;
  startOffset: number;
  endExclusive: number;
  requireTrailingNewline?: boolean;
  onChunk: (buffer: Buffer) => void;
  signal?: AbortSignal;
  afterChunk?: (bytes: number, signal?: AbortSignal) => Promise<void>;
}): Promise<boolean> {
  const {
    filePath,
    startOffset,
    endExclusive,
    requireTrailingNewline = false,
    onChunk,
    signal,
    afterChunk,
  } = params;
  signal?.throwIfAborted();
  if (startOffset < 0 || endExclusive < startOffset) return false;
  if (endExclusive === startOffset) return !requireTrailingNewline;
  const handle = await openRegularTranscriptFile(filePath, signal);
  if (!handle) return false;

  const expectedLength = endExclusive - startOffset;
  const buf = Buffer.allocUnsafe(
    Math.min(PREFIX_HASH_CHUNK_BYTES, expectedLength),
  );
  let position = startOffset;
  let bytesReadTotal = 0;
  let lastByte = -1;
  try {
    while (position < endExclusive) {
      signal?.throwIfAborted();
      const toRead = Math.min(buf.length, endExclusive - position);
      const { bytesRead } = await handle.read(buf, 0, toRead, position);
      signal?.throwIfAborted();
      if (bytesRead === 0) break;
      const slice = buf.subarray(0, bytesRead);
      onChunk(slice);
      position += bytesRead;
      bytesReadTotal += bytesRead;
      lastByte = slice[bytesRead - 1]!;
      if (afterChunk) await afterChunk(bytesRead, signal);
    }
  } finally {
    await closeReadOnlyHandleBestEffort(handle);
  }
  if (bytesReadTotal !== expectedLength) return false;
  if (requireTrailingNewline && lastByte !== 0x0a) return false;
  return true;
}

export async function verifyPrefixSha256(
  filePath: string,
  prefixSize: number,
  expectedSha256: string,
  signal?: AbortSignal,
  afterChunk?: (bytes: number, signal?: AbortSignal) => Promise<void>,
): Promise<crypto.Hash | undefined> {
  signal?.throwIfAborted();
  if (prefixSize <= 0 || expectedSha256.length !== PREFIX_SHA256_HEX_LENGTH) {
    return undefined;
  }
  const hash = crypto.createHash('sha256');
  const complete = await readRegularFileRange({
    filePath,
    startOffset: 0,
    endExclusive: prefixSize,
    requireTrailingNewline: true,
    onChunk: (buffer) => {
      hash.update(buffer);
    },
    signal,
    afterChunk,
  });
  if (!complete || hash.copy().digest('hex') !== expectedSha256) {
    return undefined;
  }
  return hash;
}

async function verifyPrefixWithMidstateJs(
  filePath: string,
  prefixSize: number,
  expectedSha256: string,
  signal?: AbortSignal,
  afterChunk?: (bytes: number, signal?: AbortSignal) => Promise<void>,
): Promise<
  { linearMidstate: Sha256Midstate; chunkState: PrefixChunkState } | undefined
> {
  signal?.throwIfAborted();
  if (prefixSize <= 0 || expectedSha256.length !== PREFIX_SHA256_HEX_LENGTH) {
    return undefined;
  }
  const linear = Sha256Incremental.create();
  const chunks = PrefixChunkAccumulator.create(PREFIX_CHUNK_SIZE);
  const complete = await readRegularFileRange({
    filePath,
    startOffset: 0,
    endExclusive: prefixSize,
    requireTrailingNewline: true,
    onChunk: (buffer) => {
      linear.update(buffer);
      chunks.update(buffer);
    },
    signal,
    afterChunk,
  });
  if (!complete || linear.digestHex() !== expectedSha256) {
    return undefined;
  }
  return {
    linearMidstate: linear.exportMidstate(),
    chunkState: chunks.finalizeState(),
  };
}

export async function reconstructPrefixChunkStateFromDigest(
  filePath: string,
  digest: PrefixChunkDigest,
  signal?: AbortSignal,
): Promise<PrefixChunkState | undefined> {
  signal?.throwIfAborted();
  if (!isValidPrefixChunkDigest(digest, digest.totalLength)) {
    return undefined;
  }
  const fullChunkEnd = (digest.fullChunkHashes.length / 32) * digest.chunkSize;
  const tailLength = digest.totalLength - fullChunkEnd;
  if (tailLength < 0 || tailLength >= digest.chunkSize) {
    return undefined;
  }
  const tailHasher = Sha256Incremental.create();
  let lastByte = -1;
  if (tailLength === 0) {
    const complete = await readRegularFileRange({
      filePath,
      startOffset: digest.totalLength - 1,
      endExclusive: digest.totalLength,
      onChunk: (buffer) => {
        if (buffer.length > 0) {
          lastByte = buffer[buffer.length - 1]!;
        }
      },
      signal,
    });
    if (!complete || lastByte !== 0x0a) {
      return undefined;
    }
  } else {
    const complete = await readRegularFileRange({
      filePath,
      startOffset: fullChunkEnd,
      endExclusive: digest.totalLength,
      onChunk: (buffer) => {
        if (buffer.length > 0) {
          lastByte = buffer[buffer.length - 1]!;
          tailHasher.update(buffer);
        }
      },
      signal,
    });
    if (!complete || lastByte !== 0x0a) {
      return undefined;
    }
  }
  const tailMidstate = tailHasher.exportMidstate();
  if (tailMidstate.totalLength !== tailLength) {
    return undefined;
  }
  const computedRoot = computePrefixChunkRoot(
    digest.chunkSize,
    digest.totalLength,
    digest.fullChunkHashes,
    tailMidstate,
  );
  if (computedRoot !== digest.chunkRoot) {
    return undefined;
  }
  return {
    chunkSize: digest.chunkSize,
    totalLength: digest.totalLength,
    fullChunkHashes: digest.fullChunkHashes,
    tailMidstate,
    chunkRoot: digest.chunkRoot,
  };
}

export async function reconstructOpenSslChunkHasherFromDigest(
  filePath: string,
  digest: PrefixChunkDigest,
  signal?: AbortSignal,
  requireTrailingNewline = true,
): Promise<OpenSslPrefixChunkHasher | undefined> {
  signal?.throwIfAborted();
  if (!isValidPrefixChunkDigest(digest, digest.totalLength)) {
    return undefined;
  }
  const fullChunkEnd = (digest.fullChunkHashes.length / 32) * digest.chunkSize;
  const tailLength = digest.totalLength - fullChunkEnd;
  if (tailLength < 0 || tailLength >= digest.chunkSize) {
    return undefined;
  }
  let tailBuf: Buffer = Buffer.alloc(0);
  let lastByte = -1;
  if (tailLength === 0) {
    if (requireTrailingNewline) {
      const complete = await readRegularFileRange({
        filePath,
        startOffset: digest.totalLength - 1,
        endExclusive: digest.totalLength,
        onChunk: (buffer) => {
          if (buffer.length > 0) {
            lastByte = buffer[buffer.length - 1]!;
          }
        },
        signal,
      });
      if (!complete || lastByte !== 0x0a) {
        return undefined;
      }
    }
  } else {
    const chunks: Buffer[] = [];
    let readBytes = 0;
    const complete = await readRegularFileRange({
      filePath,
      startOffset: fullChunkEnd,
      endExclusive: digest.totalLength,
      onChunk: (buffer) => {
        if (buffer.length > 0) {
          lastByte = buffer[buffer.length - 1]!;
          chunks.push(Buffer.from(buffer));
          readBytes += buffer.length;
        }
      },
      signal,
    });
    if (
      !complete ||
      readBytes !== tailLength ||
      (requireTrailingNewline && lastByte !== 0x0a)
    ) {
      return undefined;
    }
    tailBuf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
  }
  const hasher = OpenSslPrefixChunkHasher.fromFullChunkHashes(
    digest.fullChunkHashes,
    tailBuf,
    digest.chunkSize,
  );
  if (!hasher || hasher.toDigest()?.chunkRoot !== digest.chunkRoot) {
    return undefined;
  }
  return hasher;
}

export async function verifyPrefixChunkRoot(
  filePath: string,
  prefixSize: number,
  chunkSize: number,
  expectedChunkRoot: string,
  signal?: AbortSignal,
  afterChunk?: (bytes: number, signal?: AbortSignal) => Promise<void>,
): Promise<PrefixChunkState | undefined> {
  signal?.throwIfAborted();
  if (
    !Number.isSafeInteger(prefixSize) ||
    prefixSize <= 0 ||
    !Number.isSafeInteger(chunkSize) ||
    chunkSize < 64 ||
    chunkSize % 64 !== 0 ||
    chunkSize > 64 * 1024 * 1024 ||
    expectedChunkRoot.length !== PREFIX_SHA256_HEX_LENGTH
  ) {
    return undefined;
  }
  const fullChunkCount = Math.floor(prefixSize / chunkSize);
  const fullChunkEnd = fullChunkCount * chunkSize;
  const fullChunks: Buffer[] = [];
  let currentHash = crypto.createHash('sha256');
  let currentChunkBytes = 0;
  let bytesSeen = 0;
  let lastByte = -1;
  const tailHasher = Sha256Incremental.create();

  const complete = await readRegularFileRange({
    filePath,
    startOffset: 0,
    endExclusive: prefixSize,
    onChunk: (buffer) => {
      if (buffer.length === 0) return;
      lastByte = buffer[buffer.length - 1]!;
      let offset = 0;
      while (offset < buffer.length) {
        if (bytesSeen < fullChunkEnd) {
          const need = chunkSize - currentChunkBytes;
          const take = Math.min(
            need,
            buffer.length - offset,
            fullChunkEnd - bytesSeen,
          );
          currentHash.update(buffer.subarray(offset, offset + take));
          offset += take;
          bytesSeen += take;
          currentChunkBytes += take;
          if (currentChunkBytes === chunkSize) {
            fullChunks.push(currentHash.digest());
            currentHash = crypto.createHash('sha256');
            currentChunkBytes = 0;
          }
        } else {
          const tailSlice = buffer.subarray(offset);
          tailHasher.update(tailSlice);
          bytesSeen += tailSlice.length;
          offset = buffer.length;
        }
      }
    },
    signal,
    afterChunk,
  });
  if (!complete || lastByte !== 0x0a || bytesSeen !== prefixSize) {
    return undefined;
  }
  const fullChunkHashes =
    fullChunks.length === 0
      ? Buffer.alloc(0)
      : fullChunks.length === 1
        ? fullChunks[0]!
        : Buffer.concat(fullChunks);
  if (fullChunkHashes.length !== fullChunkCount * 32) {
    return undefined;
  }
  const tailMidstate = tailHasher.exportMidstate();
  if (tailMidstate.totalLength !== prefixSize - fullChunkEnd) {
    return undefined;
  }
  const chunkRoot = computePrefixChunkRoot(
    chunkSize,
    prefixSize,
    fullChunkHashes,
    tailMidstate,
  );
  if (chunkRoot !== expectedChunkRoot) {
    return undefined;
  }
  return {
    chunkSize,
    totalLength: prefixSize,
    fullChunkHashes,
    tailMidstate,
    chunkRoot,
  };
}

export type VerifiedIncrementalPrefix =
  | {
      kind: 'midstate';
      linearMidstate: Sha256Midstate;
      chunkState: PrefixChunkState;
    }
  | {
      kind: 'chunk_only';
      chunkState: PrefixChunkState;
    }
  | {
      kind: 'legacy';
      hash: crypto.Hash;
    };

export async function verifyIncrementalBasePrefix(params: {
  filePath: string;
  baseSize: number;
  expectedSha256: string;
  linearMidstate?: Sha256Midstate;
  chunkState?: PrefixChunkState;
  chunkDigest?: PrefixChunkDigest;
  preferMidstate?: boolean;
  allowRust?: boolean;
  rustMinBytes?: number;
  signal?: AbortSignal;
  afterChunk?: (bytes: number, signal?: AbortSignal) => Promise<void>;
}): Promise<VerifiedIncrementalPrefix | undefined> {
  const {
    filePath,
    baseSize,
    expectedSha256,
    linearMidstate,
    chunkState,
    chunkDigest,
    preferMidstate,
    allowRust = true,
    rustMinBytes,
    signal,
    afterChunk,
  } = params;
  signal?.throwIfAborted();
  const hasLinearSha = expectedSha256.length === PREFIX_SHA256_HEX_LENGTH;
  const effectiveChunkDigest =
    chunkState && isValidPrefixChunkDigest(chunkState, baseSize)
      ? chunkState
      : isValidPrefixChunkDigest(chunkDigest, baseSize)
        ? chunkDigest
        : undefined;
  if (baseSize <= 0 || (!hasLinearSha && !effectiveChunkDigest)) {
    return undefined;
  }

  const canUseRust =
    allowRust && !isRustTranscriptIndexDisabled() && hasPruneTranscriptHelper();
  const minBytes = rustMinBytes ?? getRustTranscriptIndexMinBytes();

  // Fast path 1: warm in-memory linearMidstate + chunkState.
  if (
    canUseRust &&
    baseSize >= minBytes &&
    hasLinearSha &&
    linearMidstate &&
    chunkState &&
    linearMidstate.totalLength === baseSize &&
    chunkState.totalLength === baseSize
  ) {
    const rustVerify = await verifyTranscriptPrefixWithRust(filePath, {
      prefixSize: baseSize,
      chunkSize: chunkState.chunkSize,
      expectedChunkRoot: chunkState.chunkRoot,
      requireTrailingNewline: true,
      signal,
    });
    if (rustVerify) {
      if (
        !rustVerify.matched ||
        Sha256Incremental.fromMidstate(linearMidstate).digestHex() !==
          expectedSha256
      ) {
        return undefined;
      }
      return {
        kind: 'midstate',
        linearMidstate,
        chunkState,
      };
    }
  }

  // Fast path 2: one-way chunkDigest (e.g. hydrated from persisted cache) or
  // warm chunk-only chunkState. Uses parallel Rust verify-prefix Mode A when
  // available, then reconstructs the <1 MiB partial tail midstate in <1 ms
  // with cryptographic cross-check against chunkRoot.
  if (effectiveChunkDigest && !(hasLinearSha && linearMidstate && chunkState)) {
    if (canUseRust && baseSize >= minBytes) {
      const rustVerify = await verifyTranscriptPrefixWithRust(filePath, {
        prefixSize: baseSize,
        chunkSize: effectiveChunkDigest.chunkSize,
        expectedChunkRoot: effectiveChunkDigest.chunkRoot,
        requireTrailingNewline: true,
        signal,
      });
      if (rustVerify) {
        if (!rustVerify.matched) {
          return undefined;
        }
        if (chunkState && chunkState.totalLength === baseSize) {
          return { kind: 'chunk_only', chunkState };
        }
        const reconstructed = await reconstructPrefixChunkStateFromDigest(
          filePath,
          effectiveChunkDigest,
          signal,
        );
        if (!reconstructed) {
          return undefined;
        }
        return { kind: 'chunk_only', chunkState: reconstructed };
      }
    }
    const verifiedChunkState = await verifyPrefixChunkRoot(
      filePath,
      baseSize,
      effectiveChunkDigest.chunkSize,
      effectiveChunkDigest.chunkRoot,
      signal,
      afterChunk,
    );
    if (
      !verifiedChunkState ||
      !verifiedChunkState.fullChunkHashes.equals(
        effectiveChunkDigest.fullChunkHashes,
      )
    ) {
      return undefined;
    }
    return { kind: 'chunk_only', chunkState: verifiedChunkState };
  }

  if (!hasLinearSha) {
    return undefined;
  }

  if (canUseRust && baseSize >= minBytes) {
    const rustUpgrade = await verifyTranscriptPrefixWithRust(filePath, {
      prefixSize: baseSize,
      chunkSize: PREFIX_CHUNK_SIZE,
      expectedSha256,
      requireTrailingNewline: true,
      signal,
    });
    if (rustUpgrade) {
      if (!rustUpgrade.matched) {
        return undefined;
      }
      const upgraded = buildVerifiedPrefixFromRustUpgrade(
        rustUpgrade,
        baseSize,
        expectedSha256,
      );
      if (upgraded) {
        return {
          kind: 'midstate',
          linearMidstate: upgraded.linearMidstate,
          chunkState: upgraded.chunkState,
        };
      }
    }
  }

  // Only compute JS midstate + chunkState for sub-threshold bases (e.g. a
  // <2 MiB JS-built base followed by a >=2 MiB append entering the Rust fast
  // track). If a large (>=minBytes) base fell through because Rust was
  // unavailable, fall back to native OpenSSL verifyPrefixSha256 instead of
  // hashing hundreds of MiB in pure JS on the main thread.
  if (preferMidstate && canUseRust && baseSize < minBytes) {
    const jsMid = await verifyPrefixWithMidstateJs(
      filePath,
      baseSize,
      expectedSha256,
      signal,
      afterChunk,
    );
    if (!jsMid) return undefined;
    return {
      kind: 'midstate',
      linearMidstate: jsMid.linearMidstate,
      chunkState: jsMid.chunkState,
    };
  }

  const legacyHash = await verifyPrefixSha256(
    filePath,
    baseSize,
    expectedSha256,
    signal,
    afterChunk,
  );
  if (!legacyHash) return undefined;
  return { kind: 'legacy', hash: legacyHash };
}

export async function updateHashFromRange(
  filePath: string,
  startOffset: number,
  endExclusive: number,
  hash: crypto.Hash,
  signal?: AbortSignal,
  afterChunk?: (bytes: number, signal?: AbortSignal) => Promise<void>,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (endExclusive <= startOffset) return true;
  return readRegularFileRange({
    filePath,
    startOffset,
    endExclusive,
    onChunk: (buffer) => {
      hash.update(buffer);
    },
    signal,
    afterChunk,
  });
}

export interface FinalizedPrefixHashState {
  prefixSha256: string;
  linearMidstate?: Sha256Midstate;
  chunkState?: PrefixChunkState;
}

export class TranscriptDeltaHasher {
  private readonly linearMidstateHasher?: Sha256Incremental;
  private readonly chunkAccumulator?: PrefixChunkAccumulator;
  private readonly legacyHash?: crypto.Hash;

  constructor(verifiedBase?: VerifiedIncrementalPrefix) {
    if (verifiedBase?.kind === 'midstate') {
      this.linearMidstateHasher = Sha256Incremental.fromMidstate(
        verifiedBase.linearMidstate,
      );
      this.chunkAccumulator = PrefixChunkAccumulator.fromState(
        verifiedBase.chunkState,
      );
    } else if (verifiedBase?.kind === 'chunk_only') {
      this.chunkAccumulator = PrefixChunkAccumulator.fromState(
        verifiedBase.chunkState,
      );
    } else {
      this.legacyHash =
        verifiedBase?.kind === 'legacy'
          ? verifiedBase.hash
          : crypto.createHash('sha256');
    }
  }

  update(chunk: Buffer): void {
    if (this.linearMidstateHasher && this.chunkAccumulator) {
      this.linearMidstateHasher.update(chunk);
      this.chunkAccumulator.update(chunk);
    } else if (this.chunkAccumulator) {
      this.chunkAccumulator.update(chunk);
    } else {
      this.legacyHash!.update(chunk);
    }
  }

  finalize(): FinalizedPrefixHashState {
    if (this.linearMidstateHasher && this.chunkAccumulator) {
      return {
        prefixSha256: this.linearMidstateHasher.digestHex(),
        linearMidstate: this.linearMidstateHasher.exportMidstate(),
        chunkState: this.chunkAccumulator.finalizeState(),
      };
    }
    if (this.chunkAccumulator) {
      return {
        prefixSha256: '',
        chunkState: this.chunkAccumulator.finalizeState(),
      };
    }
    return {
      prefixSha256: this.legacyHash!.digest('hex'),
    };
  }
}

export interface RustTranscriptIndexPassResult
  extends FinalizedPrefixHashState {
  bytesRead: number;
  endsWithNewline: boolean;
}

export async function tryRunRustTranscriptIndexPass(params: {
  filePath: string;
  scanStartOffset: number;
  snapshotSize: number;
  maxLineBytes: number;
  verifiedBase?: VerifiedIncrementalPrefix;
  chunkOnly?: boolean;
  compactTurnProjection?: boolean;
  collapseTurnProjection?: boolean;
  expectedSessionId?: string;
  initialStateJson?: string;
  checkProjectionBytes?: RustPruneTranscriptOptions['checkProjectionBytes'];
  onCollapsedProjection?: RustPruneTranscriptOptions['onCollapsedProjection'];
  verifySnapshotStable: () => Promise<boolean>;
  signal?: AbortSignal;
  afterUnit: (bytes: number, signal?: AbortSignal) => Promise<void>;
  onLine: (text: string, offset: number, length: number) => void;
  onRecord?: (value: unknown, offset: number, length: number) => boolean | void;
}): Promise<RustTranscriptIndexPassResult | undefined> {
  const expectedDeltaBytes = params.snapshotSize - params.scanStartOffset;
  if (
    expectedDeltaBytes <= 0 ||
    expectedDeltaBytes < getRustTranscriptIndexMinBytes() ||
    isRustTranscriptIndexDisabled() ||
    !hasPruneTranscriptHelper() ||
    (params.compactTurnProjection &&
      !params.collapseTurnProjection &&
      !params.onRecord) ||
    (params.collapseTurnProjection &&
      (!params.compactTurnProjection ||
        !params.expectedSessionId ||
        !params.onCollapsedProjection))
  ) {
    return undefined;
  }
  // Incremental Rust single-pass hashing requires a midstate or chunk_only
  // base; if the base only produced an opaque Node crypto.Hash (legacy
  // fallback), stay on the JS path rather than re-reading the delta.
  if (
    params.scanStartOffset > 0 &&
    params.verifiedBase?.kind !== 'midstate' &&
    params.verifiedBase?.kind !== 'chunk_only'
  ) {
    return undefined;
  }

  const baseMid =
    params.verifiedBase?.kind === 'midstate' ? params.verifiedBase : undefined;
  const baseChunk =
    params.verifiedBase?.kind === 'midstate' ||
    params.verifiedBase?.kind === 'chunk_only'
      ? params.verifiedBase.chunkState
      : undefined;
  const chunkSize = baseChunk ? baseChunk.chunkSize : PREFIX_CHUNK_SIZE;
  const linearBase = params.chunkOnly ? undefined : baseMid;
  const rustMeta = await forEachPrunedTranscriptLine(
    params.filePath,
    {
      startOffset: params.scanStartOffset,
      endOffset: params.snapshotSize,
      maxLineBytes: params.maxLineBytes,
      emitHash: true,
      chunkOnly: params.chunkOnly,
      compactTurnProjection: params.compactTurnProjection,
      collapseTurnProjection: params.collapseTurnProjection,
      expectedSessionId: params.expectedSessionId,
      initialStateJson: params.initialStateJson,
      checkProjectionBytes: params.checkProjectionBytes,
      onCollapsedProjection: params.onCollapsedProjection,
      chunkSize,
      ...(linearBase
        ? {
            initialLinearMidstate: serializeSha256Midstate(
              linearBase.linearMidstate,
            ),
            initialTailMidstate: serializeSha256Midstate(
              linearBase.chunkState.tailMidstate,
            ),
          }
        : baseChunk
          ? {
              initialTailMidstate: serializeSha256Midstate(
                baseChunk.tailMidstate,
              ),
            }
          : {}),
      signal: params.signal,
    },
    async (text, offset, length) => {
      if (!params.compactTurnProjection) {
        params.onLine(text.trim(), offset, length);
        await params.afterUnit(length, params.signal);
        return;
      }
      // Keep v1 for rollback until the helper drops --compact-turn-projection without collapse.
      if (offset !== 0 || length !== 0) {
        throw new Error('invalid compact-turn batch frame');
      }
      let batch: unknown;
      try {
        batch = JSON.parse(text);
      } catch {
        throw new Error('invalid compact-turn batch JSON');
      }
      if (!Array.isArray(batch) || batch.length === 0) {
        throw new Error('invalid compact-turn batch');
      }
      let batchBytes = 0;
      for (const entry of batch) {
        if (!Array.isArray(entry) || entry.length !== 3) {
          throw new Error('invalid compact-turn batch entry');
        }
        const [entryOffset, entryLength, value] = entry;
        if (
          typeof entryOffset !== 'number' ||
          !Number.isSafeInteger(entryOffset) ||
          entryOffset < params.scanStartOffset ||
          typeof entryLength !== 'number' ||
          !Number.isSafeInteger(entryLength) ||
          entryLength < 0 ||
          entryOffset + entryLength > params.snapshotSize ||
          (value !== null &&
            (typeof value !== 'object' || Array.isArray(value)))
        ) {
          throw new Error('invalid compact-turn batch entry');
        }
        if (params.onRecord!(value, entryOffset, entryLength) === false) {
          return;
        }
        batchBytes += entryLength;
      }
      await params.afterUnit(batchBytes, params.signal);
    },
  );
  if (
    !rustMeta ||
    rustMeta.collapsedFallback ||
    rustMeta.bytesRead !== expectedDeltaBytes
  ) {
    debugLogger.debug(
      `rust transcript index fallback file=${params.filePath} expectedDelta=${expectedDeltaBytes} actualBytes=${rustMeta?.bytesRead ?? -1}`,
    );
    return undefined;
  }

  const forcedOutcome = rustTranscriptHashOutcomeForTest;
  if (forcedOutcome !== undefined) {
    const valid =
      forcedOutcome.length === PREFIX_SHA256_HEX_LENGTH ? forcedOutcome : '';
    return {
      bytesRead: rustMeta.bytesRead,
      endsWithNewline: rustMeta.endsWithNewline,
      prefixSha256: valid,
    };
  }

  // Upstream forEachPrunedTranscriptLine enforces the #hash trailer contract
  // when emitHash: true and returns undefined on missing/malformed frames.
  const rustHash = rustMeta.hash!;

  // Fail closed on any concurrent file growth, rewrite, truncation, or inode
  // swap detected either by the helper's pre/post fstat or the caller's strict
  // snapshot-signature check (allowAppend = false): keep the scanned lines for
  // the caller's verifiedSnapshotSize gate, but refuse to emit a digest or
  // chunkState that could describe a torn mid-read snapshot.
  const snapshotStable =
    rustHash.snapshotStable && (await params.verifySnapshotStable());
  if (!snapshotStable) {
    debugLogger.debug(
      `rust transcript index snapshot moved during scan; failing closed on prefix digest file=${params.filePath}`,
    );
    return {
      bytesRead: rustMeta.bytesRead,
      endsWithNewline: rustMeta.endsWithNewline,
      prefixSha256: '',
    };
  }

  const chunkState = buildPrefixChunkStateFromRustHash(
    rustHash,
    baseChunk,
    params.snapshotSize,
  );
  if (params.chunkOnly || params.verifiedBase?.kind === 'chunk_only') {
    if (!chunkState) {
      debugLogger.debug(
        `rust transcript index chunk_only hash metadata rejected file=${params.filePath} snapshotSize=${params.snapshotSize}`,
      );
      return undefined;
    }
    debugLogger.debug(
      `rust transcript index engaged (chunk_only) file=${params.filePath} startOffset=${params.scanStartOffset} bytesRead=${rustMeta.bytesRead}`,
    );
    return {
      bytesRead: rustMeta.bytesRead,
      endsWithNewline: rustMeta.endsWithNewline,
      prefixSha256: '',
      chunkState,
    };
  }

  if (
    typeof rustHash.linearMidstate !== 'string' ||
    typeof rustHash.sha256 !== 'string'
  ) {
    return undefined;
  }
  const linearMidstate = parseSha256Midstate(rustHash.linearMidstate);
  if (
    !linearMidstate ||
    linearMidstate.totalLength !== params.snapshotSize ||
    Sha256Incremental.fromMidstate(linearMidstate).digestHex() !==
      rustHash.sha256 ||
    !chunkState
  ) {
    debugLogger.debug(
      `rust transcript index hash metadata rejected file=${params.filePath} snapshotSize=${params.snapshotSize}`,
    );
    return undefined;
  }

  debugLogger.debug(
    `rust transcript index engaged file=${params.filePath} startOffset=${params.scanStartOffset} bytesRead=${rustMeta.bytesRead}`,
  );
  return {
    bytesRead: rustMeta.bytesRead,
    endsWithNewline: rustMeta.endsWithNewline,
    prefixSha256: rustHash.sha256,
    linearMidstate,
    chunkState,
  };
}

export interface SerializedPrefixChunkDigest {
  chunkSize: number;
  chunkRoot: string;
  fullChunkHashes: string;
}

export function encodeSerializedPrefixChunkDigest(
  source: PrefixChunkState | PrefixChunkDigest | undefined,
  expectedLength: number,
): SerializedPrefixChunkDigest | undefined {
  if (!source || !isValidPrefixChunkDigest(source, expectedLength)) {
    return undefined;
  }
  const digest = toPrefixChunkDigest(source);
  return {
    chunkSize: digest.chunkSize,
    chunkRoot: digest.chunkRoot,
    fullChunkHashes: digest.fullChunkHashes.toString('base64'),
  };
}

export function decodeSerializedPrefixChunkDigest(
  serialized: SerializedPrefixChunkDigest,
  expectedLength: number,
): PrefixChunkDigest | undefined {
  const fullChunkHashes =
    serialized.fullChunkHashes.length === 0
      ? Buffer.alloc(0)
      : Buffer.from(serialized.fullChunkHashes, 'base64');
  if (fullChunkHashes.toString('base64') !== serialized.fullChunkHashes) {
    return undefined;
  }
  const chunkDigest: PrefixChunkDigest = {
    chunkSize: serialized.chunkSize,
    totalLength: expectedLength,
    fullChunkHashes,
    chunkRoot: serialized.chunkRoot,
  };
  return isValidPrefixChunkDigest(chunkDigest, expectedLength)
    ? chunkDigest
    : undefined;
}

export async function verifyAndSeedOpenSslChunkHasherAsync(params: {
  filePath: string;
  prefixSize: number;
  serialized: SerializedPrefixChunkDigest;
  allowRust?: boolean;
  rustMinBytes?: number;
  requireTrailingNewline?: boolean;
  signal?: AbortSignal;
  afterChunk?: (bytes: number, signal?: AbortSignal) => Promise<void>;
}): Promise<OpenSslPrefixChunkHasher | undefined> {
  const {
    filePath,
    prefixSize,
    serialized,
    allowRust = true,
    rustMinBytes,
    requireTrailingNewline = true,
    signal,
    afterChunk,
  } = params;
  signal?.throwIfAborted();
  const digest = decodeSerializedPrefixChunkDigest(serialized, prefixSize);
  if (!digest) return undefined;

  const canUseRust =
    allowRust && !isRustTranscriptIndexDisabled() && hasPruneTranscriptHelper();
  const minBytes = rustMinBytes ?? getRustTranscriptIndexMinBytes();
  if (canUseRust && prefixSize >= minBytes) {
    const rustVerify = await verifyTranscriptPrefixWithRust(filePath, {
      prefixSize,
      chunkSize: digest.chunkSize,
      expectedChunkRoot: digest.chunkRoot,
      requireTrailingNewline,
      signal,
    });
    if (rustVerify) {
      if (!rustVerify.matched) {
        return undefined;
      }
      return reconstructOpenSslChunkHasherFromDigest(
        filePath,
        digest,
        signal,
        requireTrailingNewline,
      );
    }
  }

  const hasher = OpenSslPrefixChunkHasher.create(digest.chunkSize);
  let lastByte = -1;
  const complete = await readRegularFileRange({
    filePath,
    startOffset: 0,
    endExclusive: prefixSize,
    onChunk: (buffer) => {
      if (buffer.length > 0) {
        lastByte = buffer[buffer.length - 1]!;
        hasher.update(buffer);
      }
    },
    signal,
    afterChunk,
  });
  if (
    !complete ||
    hasher.totalLength !== prefixSize ||
    (requireTrailingNewline && lastByte !== 0x0a)
  ) {
    return undefined;
  }
  const computed = hasher.toDigest();
  if (
    !computed ||
    computed.chunkRoot !== digest.chunkRoot ||
    !computed.fullChunkHashes.equals(digest.fullChunkHashes)
  ) {
    return undefined;
  }
  return hasher;
}

export async function verifyAndExtendSerializedChunkDigest(params: {
  filePath: string;
  baseSize: number;
  snapshotSize: number;
  serialized: SerializedPrefixChunkDigest;
  tailChunks?: readonly Buffer[];
  signal?: AbortSignal;
  afterChunk?: (bytes: number, signal?: AbortSignal) => Promise<void>;
}): Promise<SerializedPrefixChunkDigest | undefined> {
  const {
    filePath,
    baseSize,
    snapshotSize,
    serialized,
    tailChunks,
    signal,
    afterChunk,
  } = params;
  if (snapshotSize <= baseSize) {
    return undefined;
  }
  const chunkDigest = decodeSerializedPrefixChunkDigest(serialized, baseSize);
  if (!chunkDigest) {
    return undefined;
  }
  const verified = await verifyIncrementalBasePrefix({
    filePath,
    baseSize,
    expectedSha256: '',
    chunkDigest,
    signal,
    afterChunk,
  });
  if (!verified || verified.kind !== 'chunk_only') {
    return undefined;
  }
  const deltaHasher = new TranscriptDeltaHasher(verified);
  if (tailChunks !== undefined) {
    let bufferedBytes = 0;
    for (const chunk of tailChunks) {
      deltaHasher.update(chunk);
      bufferedBytes += chunk.length;
    }
    if (bufferedBytes !== snapshotSize - baseSize) {
      return undefined;
    }
  } else {
    const complete = await readRegularFileRange({
      filePath,
      startOffset: baseSize,
      endExclusive: snapshotSize,
      onChunk: (chunk) => deltaHasher.update(chunk),
      signal,
      afterChunk,
    });
    if (!complete) return undefined;
  }
  const finalized = deltaHasher.finalize();
  return encodeSerializedPrefixChunkDigest(finalized.chunkState, snapshotSize);
}
