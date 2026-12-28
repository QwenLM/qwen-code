/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Part } from '@google/genai';
import type { ChatRecord } from '../../services/chatRecordingService.js';
import type { TranscriptRecordType } from '../../utils/transcript-records.js';

export const MAX_HOT_OPEN_TOOL_CALLS_PER_TURN = 1024;
export const MAX_HOT_OPEN_TOOL_CALLS_BYTES = 1 * 1024 * 1024;

export interface DanglingToolCall {
  readonly id: string;
  readonly name: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const PASS1_RECORD_STRIDE = 32;
const PASS1_SPILL_BUFFER_RECORDS = 2048;
const PASS1_READ_PAGE_BYTES = PASS1_SPILL_BUFFER_RECORDS * PASS1_RECORD_STRIDE;

export const PARENT_ROOT = -1;
export const PARENT_MISSING = -2;

const TYPE_TO_CODE: Readonly<Record<TranscriptRecordType, number>> = {
  user: 0,
  assistant: 1,
  tool_result: 2,
  system: 3,
};
const CODE_TO_TYPE: readonly TranscriptRecordType[] = [
  'user',
  'assistant',
  'tool_result',
  'system',
];

export interface Pass1RecordView {
  lineOffset: number;
  lineLength: number;
  approxBytes: number;
  fragmentIndex: number;
  packedMeta: number;
  parentFirstIdx: number;
  nextFragIdx: number;
}

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  if (code >= 65 && code <= 70) return code - 55;
  return -1;
}

function fmix32(h: number): number {
  let x = h | 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return x >>> 0;
}

/**
 * Encodes a UUID string into 4 uint32 words with zero heap allocation.
 * Standard 36-char RFC-4122 UUIDs decode bijectively into their exact 128 bits;
 * arbitrary non-UUID IDs hash into 4 independent avalanche-mixed 32-bit lanes.
 */
function encodeUuidKey128(
  uuid: string,
  out: Uint32Array,
  wordOffset: number,
): void {
  if (
    uuid.length === 36 &&
    uuid.charCodeAt(8) === 45 &&
    uuid.charCodeAt(13) === 45 &&
    uuid.charCodeAt(18) === 45 &&
    uuid.charCodeAt(23) === 45
  ) {
    let valid = true;
    let w0 = 0;
    let w1 = 0;
    let w2 = 0;
    let w3 = 0;
    let nibbleIdx = 0;
    for (let i = 0; i < 36; i += 1) {
      if (i === 8 || i === 13 || i === 18 || i === 23) continue;
      const n = hexNibble(uuid.charCodeAt(i));
      if (n < 0) {
        valid = false;
        break;
      }
      if (nibbleIdx < 8) w0 = ((w0 << 4) | n) >>> 0;
      else if (nibbleIdx < 16) w1 = ((w1 << 4) | n) >>> 0;
      else if (nibbleIdx < 24) w2 = ((w2 << 4) | n) >>> 0;
      else w3 = ((w3 << 4) | n) >>> 0;
      nibbleIdx += 1;
    }
    if (valid) {
      out[wordOffset] = w0;
      out[wordOffset + 1] = w1;
      out[wordOffset + 2] = w2;
      out[wordOffset + 3] = w3;
      return;
    }
  }

  let h0 = (0x811c9dc5 ^ uuid.length) >>> 0;
  let h1 = (0x9e3779b9 ^ Math.imul(uuid.length, 0x85ebca6b)) >>> 0;
  let h2 = (0x517cc1b7 ^ Math.imul(uuid.length, 0xc2b2ae35)) >>> 0;
  let h3 = (0x27d4eb2f ^ Math.imul(uuid.length, 0x165667b1)) >>> 0;
  for (let i = 0; i < uuid.length; i += 1) {
    const c = uuid.charCodeAt(i);
    h0 = Math.imul(h0 ^ c, 0x01000193) >>> 0;
    h1 = Math.imul(h1 ^ ((c + i) & 0xffff), 0x85ebca6b) >>> 0;
    h2 = Math.imul(((h2 << 5) | (h2 >>> 27)) ^ c, 0xc2b2ae35) >>> 0;
    h3 =
      Math.imul(((h3 << 7) | (h3 >>> 25)) ^ (c ^ (i * 31)), 0x27d4eb2f) >>> 0;
  }
  out[wordOffset] = fmix32(h0 ^ h2);
  out[wordOffset + 1] = fmix32(h1 ^ h3);
  out[wordOffset + 2] = fmix32(h2 ^ h0 ^ 0x9e3779b9);
  out[wordOffset + 3] = fmix32(h3 ^ h1 ^ 0x85ebca6b);
}

/**
 * Compact open-addressing 128-bit UUID table used strictly during Pass 1
 * chain resolution and released immediately afterward. Stores ~16 MiB for
 * 500k unique UUIDs with zero retained JS string objects.
 */
export class UuidIndexTable {
  private keys = new Uint32Array(1024 * 4);
  private firstIdxs = new Int32Array(1024);
  private lastIdxs = new Int32Array(1024);
  private buckets = new Int32Array(2048).fill(-1);
  private count = 0;
  private readonly scratch = new Uint32Array(4);
  private readonly seed0: number;
  private readonly seed1: number;

  constructor() {
    const seed = randomBytes(8);
    this.seed0 = seed.readUInt32LE(0);
    this.seed1 = seed.readUInt32LE(4);
  }

  private initialSlot(
    k0: number,
    k1: number,
    k2: number,
    k3: number,
    mask: number,
  ): number {
    let h = fmix32(k0 ^ this.seed0);
    h = fmix32((h + (k1 ^ this.seed1)) | 0);
    h = fmix32((h + (k2 ^ this.seed0)) | 0);
    h = fmix32((h + (k3 ^ this.seed1)) | 0);
    return h & mask;
  }

  lookupFirstIdx(uuid: string): number {
    encodeUuidKey128(uuid, this.scratch, 0);
    return this.lookupFirstIdxByKey(
      this.scratch[0]!,
      this.scratch[1]!,
      this.scratch[2]!,
      this.scratch[3]!,
    );
  }

  lookupFirstIdxByKey(k0: number, k1: number, k2: number, k3: number): number {
    if (this.buckets.length === 0) return -1;
    const mask = this.buckets.length - 1;
    let slot = this.initialSlot(k0, k1, k2, k3, mask);
    while (true) {
      const u = this.buckets[slot]!;
      if (u === -1) return -1;
      const base = u * 4;
      if (
        this.keys[base] === k0 &&
        this.keys[base + 1] === k1 &&
        this.keys[base + 2] === k2 &&
        this.keys[base + 3] === k3
      ) {
        return this.firstIdxs[u]!;
      }
      slot = (slot + 1) & mask;
    }
  }

  upsert(
    uuid: string,
    entryIdx: number,
  ): { readonly firstIdx: number; readonly prevLastIdx: number } {
    encodeUuidKey128(uuid, this.scratch, 0);
    const k0 = this.scratch[0]!;
    const k1 = this.scratch[1]!;
    const k2 = this.scratch[2]!;
    const k3 = this.scratch[3]!;
    if (this.buckets.length === 0) {
      this.buckets = new Int32Array(2048).fill(-1);
    } else if ((this.count + 1) * 10 >= this.buckets.length * 6) {
      this.rehash(this.buckets.length * 2);
    }
    const mask = this.buckets.length - 1;
    let slot = this.initialSlot(k0, k1, k2, k3, mask);
    while (true) {
      const u = this.buckets[slot]!;
      if (u === -1) {
        const nextU = this.count;
        this.ensureEntryCapacity(nextU + 1);
        const base = nextU * 4;
        this.keys[base] = k0;
        this.keys[base + 1] = k1;
        this.keys[base + 2] = k2;
        this.keys[base + 3] = k3;
        this.firstIdxs[nextU] = entryIdx;
        this.lastIdxs[nextU] = entryIdx;
        this.buckets[slot] = nextU;
        this.count += 1;
        return { firstIdx: entryIdx, prevLastIdx: -1 };
      }
      const base = u * 4;
      if (
        this.keys[base] === k0 &&
        this.keys[base + 1] === k1 &&
        this.keys[base + 2] === k2 &&
        this.keys[base + 3] === k3
      ) {
        const prevLastIdx = this.lastIdxs[u]!;
        this.lastIdxs[u] = entryIdx;
        return { firstIdx: this.firstIdxs[u]!, prevLastIdx };
      }
      slot = (slot + 1) & mask;
    }
  }

  maxClusterLength(): number {
    const len = this.buckets.length;
    if (len === 0 || this.count === 0) return 0;
    const firstEmpty = this.buckets.indexOf(-1);
    if (firstEmpty === -1) return len;
    let maxRun = 0;
    let run = 0;
    for (let offset = 1; offset <= len; offset += 1) {
      if (this.buckets[(firstEmpty + offset) % len] !== -1) {
        run += 1;
        if (run > maxRun) maxRun = run;
      } else {
        run = 0;
      }
    }
    return maxRun;
  }

  clear(): void {
    this.keys = new Uint32Array(0);
    this.firstIdxs = new Int32Array(0);
    this.lastIdxs = new Int32Array(0);
    this.buckets = new Int32Array(0);
    this.count = 0;
  }

  private ensureEntryCapacity(required: number): void {
    if (this.firstIdxs.length >= required) return;
    let nextCap = Math.max(this.firstIdxs.length * 2, 1024);
    while (nextCap < required) nextCap *= 2;
    const nextKeys = new Uint32Array(nextCap * 4);
    nextKeys.set(this.keys);
    this.keys = nextKeys;
    const nextFirst = new Int32Array(nextCap);
    nextFirst.set(this.firstIdxs);
    this.firstIdxs = nextFirst;
    const nextLast = new Int32Array(nextCap);
    nextLast.set(this.lastIdxs);
    this.lastIdxs = nextLast;
  }

  private rehash(nextBucketCount: number): void {
    const nextBuckets = new Int32Array(nextBucketCount).fill(-1);
    const mask = nextBucketCount - 1;
    for (let u = 0; u < this.count; u += 1) {
      const base = u * 4;
      let slot = this.initialSlot(
        this.keys[base]!,
        this.keys[base + 1]!,
        this.keys[base + 2]!,
        this.keys[base + 3]!,
        mask,
      );
      while (nextBuckets[slot] !== -1) {
        slot = (slot + 1) & mask;
      }
      nextBuckets[slot] = u;
    }
    this.buckets = nextBuckets;
  }
}

export class UnresolvedParentBuffer {
  private childIdxs = new Int32Array(0);
  private parentKeys = new Uint32Array(0);
  private count = 0;

  get length(): number {
    return this.count;
  }

  push(childIdx: number, parentUuid: string): void {
    if (this.count >= this.childIdxs.length) {
      const nextCap = Math.max(this.childIdxs.length * 2, 64);
      const nextChildren = new Int32Array(nextCap);
      nextChildren.set(this.childIdxs);
      this.childIdxs = nextChildren;
      const nextKeys = new Uint32Array(nextCap * 4);
      nextKeys.set(this.parentKeys);
      this.parentKeys = nextKeys;
    }
    this.childIdxs[this.count] = childIdx;
    encodeUuidKey128(parentUuid, this.parentKeys, this.count * 4);
    this.count += 1;
  }

  childAt(i: number): number {
    return this.childIdxs[i]!;
  }

  keyWordAt(i: number, lane: number): number {
    return this.parentKeys[i * 4 + lane]!;
  }

  clear(): void {
    this.childIdxs = new Int32Array(0);
    this.parentKeys = new Uint32Array(0);
    this.count = 0;
  }
}

/**
 * Fixed-stride (32 bytes/record) Pass 1 metadata store. Keeps up to
 * `inMemoryLimit` records in a compact flat Buffer (~3.2 MiB per 100k records)
 * and spills seamlessly to a temporary binary file beyond that threshold with
 * O(1) seek and aligned 2048-record (64 KiB) page reads.
 */
export class Pass1RecordStore {
  private memBuf = Buffer.allocUnsafe(0);
  private memCap = 0;
  private spilled = false;
  private tempDir: string | undefined;
  private fileHandle: fs.FileHandle | undefined;
  private spillWriteBuf = Buffer.allocUnsafe(0);
  private spillBufferedStart = 0;
  private spillBufferedCount = 0;
  private readPageBuf = Buffer.allocUnsafe(0);
  private readPageStartByte = -1;
  private readPageValidBytes = 0;
  private count = 0;
  private readonly ioScratch = Buffer.allocUnsafe(PASS1_RECORD_STRIDE);

  constructor(private readonly inMemoryLimit: number) {}

  get length(): number {
    return this.count;
  }

  get isSpilled(): boolean {
    return this.spilled;
  }

  async push(
    lineOffset: number,
    lineLength: number,
    approxBytes: number,
    fragmentIndex: number,
    packedMeta: number,
    parentFirstIdx: number,
  ): Promise<number> {
    const idx = this.count;
    this.count += 1;
    if (!this.spilled) {
      if (idx < this.inMemoryLimit) {
        this.ensureMemCapacity(idx + 1);
        this.writeInto(
          this.memBuf,
          idx * PASS1_RECORD_STRIDE,
          lineOffset,
          lineLength,
          approxBytes,
          fragmentIndex,
          packedMeta,
          parentFirstIdx,
          -1,
        );
        return idx;
      }
      await this.spillToDisk(idx);
    }
    if (this.spillBufferedCount >= PASS1_SPILL_BUFFER_RECORDS) {
      await this.flushSpillBuffer();
    }
    this.writeInto(
      this.spillWriteBuf,
      this.spillBufferedCount * PASS1_RECORD_STRIDE,
      lineOffset,
      lineLength,
      approxBytes,
      fragmentIndex,
      packedMeta,
      parentFirstIdx,
      -1,
    );
    this.spillBufferedCount += 1;
    return idx;
  }

  async setParentFirstIdx(idx: number, parentFirstIdx: number): Promise<void> {
    if (!this.spilled) {
      this.memBuf.writeInt32LE(parentFirstIdx, idx * PASS1_RECORD_STRIDE + 24);
      return;
    }
    if (
      idx >= this.spillBufferedStart &&
      idx < this.spillBufferedStart + this.spillBufferedCount
    ) {
      this.spillWriteBuf.writeInt32LE(
        parentFirstIdx,
        (idx - this.spillBufferedStart) * PASS1_RECORD_STRIDE + 24,
      );
      return;
    }
    this.ioScratch.writeInt32LE(parentFirstIdx, 0);
    await this.fileHandle!.write(
      this.ioScratch,
      0,
      4,
      idx * PASS1_RECORD_STRIDE + 24,
    );
    this.readPageStartByte = -1;
  }

  async setNextFragIdx(idx: number, nextFragIdx: number): Promise<void> {
    if (!this.spilled) {
      this.memBuf.writeInt32LE(nextFragIdx, idx * PASS1_RECORD_STRIDE + 28);
      return;
    }
    if (
      idx >= this.spillBufferedStart &&
      idx < this.spillBufferedStart + this.spillBufferedCount
    ) {
      this.spillWriteBuf.writeInt32LE(
        nextFragIdx,
        (idx - this.spillBufferedStart) * PASS1_RECORD_STRIDE + 28,
      );
      return;
    }
    this.ioScratch.writeInt32LE(nextFragIdx, 0);
    await this.fileHandle!.write(
      this.ioScratch,
      0,
      4,
      idx * PASS1_RECORD_STRIDE + 28,
    );
    this.readPageStartByte = -1;
  }

  async readInto(idx: number, out: Pass1RecordView): Promise<void> {
    if (!this.spilled) {
      this.decodeFrom(this.memBuf, idx * PASS1_RECORD_STRIDE, out);
      return;
    }
    if (this.spillBufferedCount > 0) {
      await this.flushSpillBuffer();
    }
    const byteOffset = idx * PASS1_RECORD_STRIDE;
    if (
      this.readPageStartByte < 0 ||
      byteOffset < this.readPageStartByte ||
      byteOffset + PASS1_RECORD_STRIDE >
        this.readPageStartByte + this.readPageValidBytes
    ) {
      if (this.readPageBuf.byteLength === 0) {
        this.readPageBuf = Buffer.allocUnsafe(PASS1_READ_PAGE_BYTES);
      }
      const pageStart =
        Math.floor(byteOffset / PASS1_READ_PAGE_BYTES) * PASS1_READ_PAGE_BYTES;
      const { bytesRead } = await this.fileHandle!.read(
        this.readPageBuf,
        0,
        PASS1_READ_PAGE_BYTES,
        pageStart,
      );
      this.readPageStartByte = pageStart;
      this.readPageValidBytes = bytesRead;
      if (byteOffset + PASS1_RECORD_STRIDE > pageStart + bytesRead) {
        throw new Error(
          `Short read from spilled import index at entry ${idx}.`,
        );
      }
    }
    this.decodeFrom(this.readPageBuf, byteOffset - this.readPageStartByte, out);
  }

  async close(): Promise<void> {
    const handle = this.fileHandle;
    const dir = this.tempDir;
    this.fileHandle = undefined;
    this.tempDir = undefined;
    this.memBuf = Buffer.allocUnsafe(0);
    this.memCap = 0;
    this.spillWriteBuf = Buffer.allocUnsafe(0);
    this.spillBufferedCount = 0;
    this.readPageBuf = Buffer.allocUnsafe(0);
    this.readPageStartByte = -1;
    this.readPageValidBytes = 0;
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private ensureMemCapacity(required: number): void {
    if (this.memCap >= required) return;
    let nextCap = Math.max(this.memCap * 2, 1024);
    while (nextCap < required) nextCap *= 2;
    nextCap = Math.min(nextCap, this.inMemoryLimit);
    const nextBuf = Buffer.allocUnsafe(nextCap * PASS1_RECORD_STRIDE);
    if (this.memCap > 0) {
      this.memBuf.copy(nextBuf, 0, 0, this.memCap * PASS1_RECORD_STRIDE);
    }
    this.memBuf = nextBuf;
    this.memCap = nextCap;
  }

  private async spillToDisk(existingCount: number): Promise<void> {
    this.tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-jsonl-import-idx-'),
    );
    const indexPath = path.join(this.tempDir, 'index.bin');
    this.fileHandle = await fs.open(indexPath, 'w+');
    if (existingCount > 0) {
      await this.fileHandle.write(
        this.memBuf,
        0,
        existingCount * PASS1_RECORD_STRIDE,
        0,
      );
    }
    this.memBuf = Buffer.allocUnsafe(0);
    this.memCap = 0;
    this.spillWriteBuf = Buffer.allocUnsafe(
      PASS1_SPILL_BUFFER_RECORDS * PASS1_RECORD_STRIDE,
    );
    this.spillBufferedStart = existingCount;
    this.spillBufferedCount = 0;
    this.spilled = true;
  }

  private async flushSpillBuffer(): Promise<void> {
    if (this.spillBufferedCount === 0) return;
    const byteLen = this.spillBufferedCount * PASS1_RECORD_STRIDE;
    await this.fileHandle!.write(
      this.spillWriteBuf,
      0,
      byteLen,
      this.spillBufferedStart * PASS1_RECORD_STRIDE,
    );
    this.spillBufferedStart += this.spillBufferedCount;
    this.spillBufferedCount = 0;
    this.readPageStartByte = -1;
  }

  private writeInto(
    buf: Buffer,
    byteOffset: number,
    lineOffset: number,
    lineLength: number,
    approxBytes: number,
    fragmentIndex: number,
    packedMeta: number,
    parentFirstIdx: number,
    nextFragIdx: number,
  ): void {
    buf.writeDoubleLE(lineOffset, byteOffset);
    buf.writeUInt32LE(lineLength >>> 0, byteOffset + 8);
    buf.writeUInt32LE(approxBytes >>> 0, byteOffset + 12);
    buf.writeUInt32LE(fragmentIndex >>> 0, byteOffset + 16);
    buf.writeUInt32LE(packedMeta >>> 0, byteOffset + 20);
    buf.writeInt32LE(parentFirstIdx, byteOffset + 24);
    buf.writeInt32LE(nextFragIdx, byteOffset + 28);
  }

  private decodeFrom(
    buf: Buffer,
    byteOffset: number,
    out: Pass1RecordView,
  ): void {
    out.lineOffset = buf.readDoubleLE(byteOffset);
    out.lineLength = buf.readUInt32LE(byteOffset + 8);
    out.approxBytes = buf.readUInt32LE(byteOffset + 12);
    out.fragmentIndex = buf.readUInt32LE(byteOffset + 16);
    out.packedMeta = buf.readUInt32LE(byteOffset + 20);
    out.parentFirstIdx = buf.readInt32LE(byteOffset + 24);
    out.nextFragIdx = buf.readInt32LE(byteOffset + 28);
  }
}

/**
 * Compact Pass 2 active-entry storage backed exclusively by flat TypedArrays
 * (~12 MiB for 500k active records; 32-bit fragment counters prevent wrap).
 */
export class ActiveEntryStore {
  fragLineOffsets: Float64Array;
  fragLineLengths: Uint32Array;
  fragIndices: Uint32Array;
  fragCount = 0;

  entryFragStarts: Uint32Array;
  entryFragCounts: Uint32Array;
  entryApproxBytes: Uint32Array;
  entryCount = 0;

  constructor(initialCapacity = 256) {
    const cap = Math.max(16, initialCapacity);
    this.fragLineOffsets = new Float64Array(cap);
    this.fragLineLengths = new Uint32Array(cap);
    this.fragIndices = new Uint32Array(cap);
    this.entryFragStarts = new Uint32Array(cap);
    this.entryFragCounts = new Uint32Array(cap);
    this.entryApproxBytes = new Uint32Array(cap);
  }

  pushFragment(
    lineOffset: number,
    lineLength: number,
    fragmentIndex: number,
  ): void {
    if (this.fragCount >= this.fragLineOffsets.length) {
      const nextCap = Math.max(this.fragLineOffsets.length * 2, 256);
      const nextOff = new Float64Array(nextCap);
      nextOff.set(this.fragLineOffsets);
      this.fragLineOffsets = nextOff;
      const nextLen = new Uint32Array(nextCap);
      nextLen.set(this.fragLineLengths);
      this.fragLineLengths = nextLen;
      const nextIdx = new Uint32Array(nextCap);
      nextIdx.set(this.fragIndices);
      this.fragIndices = nextIdx;
    }
    this.fragLineOffsets[this.fragCount] = lineOffset;
    this.fragLineLengths[this.fragCount] = lineLength;
    this.fragIndices[this.fragCount] = fragmentIndex;
    this.fragCount += 1;
  }

  commitEntry(
    fragStart: number,
    fragCount: number,
    approxBytes: number,
  ): number {
    if (this.entryCount >= this.entryFragStarts.length) {
      const nextCap = Math.max(this.entryFragStarts.length * 2, 256);
      const nextStarts = new Uint32Array(nextCap);
      nextStarts.set(this.entryFragStarts);
      this.entryFragStarts = nextStarts;
      const nextCounts = new Uint32Array(nextCap);
      nextCounts.set(this.entryFragCounts);
      this.entryFragCounts = nextCounts;
      const nextBytes = new Uint32Array(nextCap);
      nextBytes.set(this.entryApproxBytes);
      this.entryApproxBytes = nextBytes;
    }
    const idx = this.entryCount;
    this.entryFragStarts[idx] = fragStart;
    this.entryFragCounts[idx] = fragCount;
    this.entryApproxBytes[idx] = approxBytes;
    this.entryCount += 1;
    return idx;
  }

  trimToFit(): void {
    if (this.fragCount < this.fragLineOffsets.length) {
      this.fragLineOffsets = this.fragLineOffsets.slice(0, this.fragCount);
      this.fragLineLengths = this.fragLineLengths.slice(0, this.fragCount);
      this.fragIndices = this.fragIndices.slice(0, this.fragCount);
    }
    if (this.entryCount < this.entryFragStarts.length) {
      this.entryFragStarts = this.entryFragStarts.slice(0, this.entryCount);
      this.entryFragCounts = this.entryFragCounts.slice(0, this.entryCount);
    }
    this.entryApproxBytes = new Uint32Array(0);
  }
}

export class CompactTurnTable {
  entryStarts = new Uint32Array(0);
  entryCounts = new Uint32Array(0);
  statusCodes = new Uint8Array(0);
  resultEntryIdxs = new Int32Array(0);
  hotBytes = new Float64Array(0);
  cappedHotBytes = new Float64Array(0);
  publicEstBytes = new Float64Array(0);
  count = 0;

  push(
    entryStart: number,
    initialHotBytes: number,
    initialPublicEstBytes: number,
  ): number {
    if (this.count >= this.entryStarts.length) {
      const nextCap = Math.max(this.entryStarts.length * 2, 64);
      const nextStarts = new Uint32Array(nextCap);
      nextStarts.set(this.entryStarts);
      this.entryStarts = nextStarts;
      const nextCounts = new Uint32Array(nextCap);
      nextCounts.set(this.entryCounts);
      this.entryCounts = nextCounts;
      const nextStatus = new Uint8Array(nextCap);
      nextStatus.set(this.statusCodes);
      this.statusCodes = nextStatus;
      const nextRes = new Int32Array(nextCap).fill(-1);
      nextRes.set(this.resultEntryIdxs);
      this.resultEntryIdxs = nextRes;
      const nextHot = new Float64Array(nextCap);
      nextHot.set(this.hotBytes);
      this.hotBytes = nextHot;
      const nextCapped = new Float64Array(nextCap);
      nextCapped.set(this.cappedHotBytes);
      this.cappedHotBytes = nextCapped;
      const nextPublic = new Float64Array(nextCap);
      nextPublic.set(this.publicEstBytes);
      this.publicEstBytes = nextPublic;
    }
    const idx = this.count;
    this.entryStarts[idx] = entryStart;
    this.entryCounts[idx] = 1;
    this.statusCodes[idx] = 0;
    this.resultEntryIdxs[idx] = -1;
    this.hotBytes[idx] = initialHotBytes;
    this.cappedHotBytes[idx] = initialHotBytes;
    this.publicEstBytes[idx] = initialPublicEstBytes;
    this.count += 1;
    return idx;
  }

  trimForPass2(): void {
    this.entryStarts = this.entryStarts.slice(0, this.count);
    this.entryCounts = this.entryCounts.slice(0, this.count);
    this.statusCodes = this.statusCodes.slice(0, this.count);
    this.resultEntryIdxs = this.resultEntryIdxs.slice(0, this.count);
    this.hotBytes = new Float64Array(0);
    this.cappedHotBytes = new Float64Array(0);
    this.publicEstBytes = new Float64Array(0);
  }
}

export function packRecordMeta(
  type: TranscriptRecordType,
  subtypeCode: number,
  turnResultStateCode: number,
  hasCompressedHistory: boolean,
  hasCustomTitle: boolean,
  publicExtraBytes = 0,
): number {
  const extraBlocks =
    publicExtraBytes > 0
      ? Math.min(0x3ffff, Math.ceil(publicExtraBytes / 64))
      : 0;
  return (
    ((TYPE_TO_CODE[type] & 0x3) |
      ((subtypeCode & 0xff) << 2) |
      ((turnResultStateCode & 0x3) << 10) |
      ((hasCompressedHistory ? 1 : 0) << 12) |
      ((hasCustomTitle ? 1 : 0) << 13) |
      (extraBlocks << 14)) >>>
    0
  );
}

export function unpackType(packed: number): TranscriptRecordType {
  return CODE_TO_TYPE[packed & 0x3]!;
}

export function unpackSubtypeCode(packed: number): number {
  return (packed >>> 2) & 0xff;
}

export function unpackTurnResultStateCode(packed: number): number {
  return (packed >>> 10) & 0x3;
}

export function unpackHasCompressedHistory(packed: number): boolean {
  return ((packed >>> 12) & 0x1) === 1;
}

export function unpackHasCustomTitle(packed: number): boolean {
  return ((packed >>> 13) & 0x1) === 1;
}

export function unpackPublicExtraBytes(packed: number): number {
  return ((packed >>> 14) & 0x3ffff) * 64;
}

export function getEntryRawLineBytes(
  activeEntries: ActiveEntryStore,
  entryIdx: number,
): number {
  const fStart = activeEntries.entryFragStarts[entryIdx]!;
  const fCount = activeEntries.entryFragCounts[entryIdx]!;
  let bytes = 0;
  for (let f = 0; f < fCount; f += 1) {
    bytes += activeEntries.fragLineLengths[fStart + f]!;
  }
  return bytes;
}

export function collectSubTurnWindow(
  activeEntries: ActiveEntryStore,
  turns: CompactTurnTable,
  startTurn: number,
  startOffset: number,
  endTurn: number,
  includeTurnResult: boolean,
  maxWindowBytes: number,
): number[] {
  const windowEntries: number[] = [];
  let windowBytes = 0;
  let lastSingleLineOffset = -1;
  let scanTurn = startTurn;
  let scanOffset = startOffset;
  while (scanTurn < endTurn) {
    const base = turns.entryStarts[scanTurn]!;
    const count = turns.entryCounts[scanTurn]!;
    while (scanOffset < count) {
      const entryIdx = base + scanOffset;
      const fStart = activeEntries.entryFragStarts[entryIdx]!;
      const fCount = activeEntries.entryFragCounts[entryIdx]!;
      const isSameLine =
        fCount === 1 &&
        activeEntries.fragLineOffsets[fStart] === lastSingleLineOffset;
      const entryBytes = isSameLine
        ? 0
        : getEntryRawLineBytes(activeEntries, entryIdx);
      if (
        windowEntries.length > 0 &&
        !isSameLine &&
        windowBytes + entryBytes > maxWindowBytes
      ) {
        break;
      }
      windowEntries.push(entryIdx);
      windowBytes += entryBytes;
      lastSingleLineOffset =
        fCount === 1 ? activeEntries.fragLineOffsets[fStart]! : -1;
      scanOffset += 1;
    }
    if (scanOffset < count) {
      break;
    }
    if (includeTurnResult) {
      const resIdx = turns.resultEntryIdxs[scanTurn]!;
      if (resIdx >= 0) {
        windowEntries.push(resIdx);
        windowBytes += getEntryRawLineBytes(activeEntries, resIdx);
        lastSingleLineOffset = -1;
      }
    }
    scanTurn += 1;
    scanOffset = 0;
  }
  return windowEntries;
}

export function mergeClosedDanglingToolCalls(input: {
  readonly publicDanglingByTurn: ReadonlyMap<number, number>;
  readonly hotDanglingByTurn: ReadonlyMap<number, number>;
  readonly firstStreamedPublicTurn: number;
  readonly priorClosedDanglingToolCalls?: number;
  readonly priorClosedDanglingByTurn?: Readonly<Record<number, number>>;
  readonly hasPriorCounts: boolean;
}): { readonly count: number; readonly ambiguousScalarOverlap: boolean } {
  const {
    publicDanglingByTurn,
    hotDanglingByTurn,
    firstStreamedPublicTurn,
    priorClosedDanglingToolCalls,
    priorClosedDanglingByTurn,
    hasPriorCounts,
  } = input;
  if (!hasPriorCounts) {
    const allTurnKeys = new Set<number>([
      ...publicDanglingByTurn.keys(),
      ...hotDanglingByTurn.keys(),
    ]);
    let total = 0;
    for (const turnIdx of allTurnKeys) {
      total += Math.max(
        publicDanglingByTurn.get(turnIdx) ?? 0,
        hotDanglingByTurn.get(turnIdx) ?? 0,
      );
    }
    return { count: total, ambiguousScalarOverlap: false };
  }

  let total = 0;
  const rerunTurnKeys = new Set<number>();
  for (const turnIdx of publicDanglingByTurn.keys()) {
    if (turnIdx >= firstStreamedPublicTurn) rerunTurnKeys.add(turnIdx);
  }
  for (const turnIdx of hotDanglingByTurn.keys()) {
    if (turnIdx >= firstStreamedPublicTurn) rerunTurnKeys.add(turnIdx);
  }
  for (const turnIdx of rerunTurnKeys) {
    total += Math.max(
      publicDanglingByTurn.get(turnIdx) ?? 0,
      hotDanglingByTurn.get(turnIdx) ?? 0,
    );
  }

  if (priorClosedDanglingByTurn) {
    const priorKeys = new Set<number>();
    for (const key of Object.keys(priorClosedDanglingByTurn)) {
      const turnIdx = Number(key);
      if (
        Number.isInteger(turnIdx) &&
        turnIdx >= 0 &&
        turnIdx < firstStreamedPublicTurn
      ) {
        priorKeys.add(turnIdx);
      }
    }
    for (const turnIdx of hotDanglingByTurn.keys()) {
      if (turnIdx < firstStreamedPublicTurn) priorKeys.add(turnIdx);
    }
    for (const turnIdx of priorKeys) {
      const rawVal = priorClosedDanglingByTurn[turnIdx];
      const priorVal =
        typeof rawVal === 'number' && Number.isFinite(rawVal)
          ? Math.max(0, rawVal)
          : 0;
      total += Math.max(priorVal, hotDanglingByTurn.get(turnIdx) ?? 0);
    }
    return { count: total, ambiguousScalarOverlap: false };
  }

  let hotPriorDangling = 0;
  for (const [turnIdx, count] of hotDanglingByTurn.entries()) {
    if (turnIdx < firstStreamedPublicTurn) {
      hotPriorDangling += count;
    }
  }
  const priorScalar =
    typeof priorClosedDanglingToolCalls === 'number' &&
    Number.isFinite(priorClosedDanglingToolCalls)
      ? Math.max(0, priorClosedDanglingToolCalls)
      : 0;
  if (priorScalar > 0 && hotPriorDangling > 0) {
    return { count: 0, ambiguousScalarOverlap: true };
  }
  return {
    count: total + priorScalar + hotPriorDangling,
    ambiguousScalarOverlap: false,
  };
}

interface TrackedOpenCall {
  readonly id: string;
  readonly name: string;
  readonly bytes: number;
}

/**
 * Bounded per-turn tracker and filter for `functionCall` / `functionResponse`
 * pairing on the hot journal path. Answered calls release their slots/bytes
 * immediately; past the cap, overflow `functionCall` parts (and any matching
 * responses for untracked calls once overflow occurs) are omitted from the hot
 * journal so settled model history preserves strict call/response pairing
 * while keeping per-turn heap strictly bounded.
 */
export class HotOpenToolCallTracker {
  private readonly open = new Map<string, TrackedOpenCall>();
  private retainedBytes = 0;
  private overflowCount = 0;

  constructor(
    private readonly maxCalls = MAX_HOT_OPEN_TOOL_CALLS_PER_TURN,
    private readonly maxBytes = MAX_HOT_OPEN_TOOL_CALLS_BYTES,
  ) {}

  get size(): number {
    return this.open.size;
  }

  get overflowCalls(): number {
    return this.overflowCount;
  }

  trackAndFilter(record: ChatRecord): ChatRecord | undefined {
    const parts = record.message?.parts;
    if (!Array.isArray(parts) || parts.length === 0) {
      return record;
    }
    if (record.type === 'assistant') {
      const keptParts: Part[] = [];
      let dropped = false;
      for (const part of parts) {
        if (!isPlainObject(part) || !isPlainObject(part['functionCall'])) {
          keptParts.push(part);
          continue;
        }
        const call = part['functionCall'];
        const id = typeof call['id'] === 'string' ? call['id'] : '';
        const rawName = typeof call['name'] === 'string' ? call['name'] : '';
        if (id.length === 0) {
          keptParts.push(part);
          continue;
        }
        const name = rawName.length > 0 ? rawName : 'unknown_tool';
        const existing = this.open.get(id);
        const callBytes =
          128 + Buffer.byteLength(id, 'utf8') + Buffer.byteLength(name, 'utf8');
        if (existing) {
          const delta = callBytes - existing.bytes;
          if (this.retainedBytes + delta <= this.maxBytes) {
            this.open.set(id, { id, name, bytes: callBytes });
            this.retainedBytes += delta;
            keptParts.push(part);
          } else {
            // Retain the already-admitted smaller call entry so it still closes
            // cleanly, and omit the oversized duplicate call part.
            this.overflowCount += 1;
            dropped = true;
          }
          continue;
        }
        if (
          this.open.size >= this.maxCalls ||
          this.retainedBytes + callBytes > this.maxBytes
        ) {
          this.overflowCount += 1;
          dropped = true;
          continue;
        }
        this.open.set(id, { id, name, bytes: callBytes });
        this.retainedBytes += callBytes;
        keptParts.push(part);
      }
      if (!dropped) return record;
      if (keptParts.length === 0) return undefined;
      return {
        ...record,
        message: { ...record.message!, parts: keptParts },
      };
    }

    if (record.type === 'tool_result') {
      const keptParts: Part[] = [];
      let droppedResponse = false;
      let keptResponseCount = 0;
      for (const part of parts) {
        if (!isPlainObject(part) || !isPlainObject(part['functionResponse'])) {
          keptParts.push(part);
          continue;
        }
        const id =
          typeof part['functionResponse']['id'] === 'string'
            ? part['functionResponse']['id']
            : '';
        if (id.length === 0) {
          keptParts.push(part);
          keptResponseCount += 1;
          continue;
        }
        const existing = this.open.get(id);
        if (existing) {
          this.open.delete(id);
          this.retainedBytes -= existing.bytes;
          keptParts.push(part);
          keptResponseCount += 1;
        } else if (this.overflowCount > 0) {
          droppedResponse = true;
        } else {
          keptParts.push(part);
          keptResponseCount += 1;
        }
      }
      if (!droppedResponse) return record;
      if (keptResponseCount === 0) return undefined;
      let nextToolCallResult = record.toolCallResult;
      if (nextToolCallResult) {
        const metaCallId = nextToolCallResult.callId;
        const metaKept = keptParts.some(
          (p) =>
            isPlainObject(p) &&
            isPlainObject(p['functionResponse']) &&
            p['functionResponse']['id'] === metaCallId,
        );
        if (!metaKept) {
          nextToolCallResult = undefined;
        }
      }
      const { toolCallResult: _ignored, ...rest } = record;
      return {
        ...rest,
        ...(nextToolCallResult ? { toolCallResult: nextToolCallResult } : {}),
        message: { ...record.message!, parts: keptParts },
      };
    }

    return record;
  }

  values(): DanglingToolCall[] {
    const out: DanglingToolCall[] = [];
    for (const entry of this.open.values()) {
      out.push({ id: entry.id, name: entry.name });
    }
    return out;
  }

  reset(): void {
    this.open.clear();
    this.retainedBytes = 0;
    this.overflowCount = 0;
  }
}
