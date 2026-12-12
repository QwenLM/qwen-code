/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  forEachPrunedTranscriptLine,
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
  setSessionScannerExecFileForTesting,
  type RustPrunedTranscriptHashMeta,
  type SessionScannerExecFile,
} from './session-scanner.js';
import {
  buildPrefixChunkStateFromRustHash,
  buildVerifiedPrefixFromRustUpgrade,
  computePrefixChunkRoot,
  encodeSerializedPrefixChunkDigest,
  MAX_JS_MIDSTATE_DELTA_BYTES,
  OpenSslPrefixChunkHasher,
  parseSha256Midstate,
  PREFIX_CHUNK_SIZE,
  PREFIX_HASH_CHUNK_BYTES,
  PrefixChunkAccumulator,
  reconstructPrefixChunkStateFromDigest,
  serializeSha256Midstate,
  setRustTranscriptHashOutcomeForTest,
  Sha256Incremental,
  shouldAvoidPureJsMidstateDelta,
  toPrefixChunkDigest,
  TranscriptDeltaHasher,
  tryRunRustTranscriptIndexPass,
  updateHashFromRange,
  verifyAndSeedOpenSslChunkHasherAsync,
  verifyByteIsNewline,
  verifyIncrementalBasePrefix,
  verifyPrefixChunkRoot,
  verifyPrefixSha256,
} from './session-transcript-prefix-hash.js';

const hasScanner = Boolean(resolveSessionScanner());

describe('session-transcript-prefix-hash', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-prefix-hash-'));
    resetSessionScannerCacheForTesting();
    setRustTranscriptHashOutcomeForTest(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetSessionScannerCacheForTesting();
    setRustTranscriptHashOutcomeForTest(undefined);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('matches OpenSSL SHA-256 across padding boundaries and midstate serialization round-trips', () => {
    const lengths = [0, 1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 129, 4096];
    for (const len of lengths) {
      const data = Buffer.alloc(len);
      for (let i = 0; i < len; i += 1) {
        data[i] = (i * 31 + 17) & 0xff;
      }
      const expected = crypto.createHash('sha256').update(data).digest('hex');

      const whole = Sha256Incremental.create();
      whole.update(data);
      expect(whole.digestHex()).toBe(expected);

      // Split at an arbitrary point, serialize midstate, deserialize, and continue.
      const split = Math.floor(len / 3);
      const first = Sha256Incremental.create();
      first.update(data.subarray(0, split));
      const spec = serializeSha256Midstate(first.exportMidstate());
      const parsed = parseSha256Midstate(spec);
      expect(parsed).toBeDefined();
      const resumed = Sha256Incremental.fromMidstate(parsed!);
      resumed.update(data.subarray(split));
      expect(resumed.digestHex()).toBe(expected);
      expect(resumed.totalLength).toBe(len);
    }
  });

  it('rejects malformed midstate specifications fail-closed', () => {
    const valid = serializeSha256Midstate(
      Sha256Incremental.create().exportMidstate(),
    );
    expect(parseSha256Midstate(valid)).toBeDefined();
    expect(parseSha256Midstate('')).toBeUndefined();
    expect(parseSha256Midstate('short:0:')).toBeUndefined();
    expect(parseSha256Midstate(`${'A'.repeat(64)}:0:`)).toBeUndefined();
    // Tail length does not match totalLength % 64
    expect(parseSha256Midstate(`${'0'.repeat(64)}:3:aa`)).toBeUndefined();
    expect(parseSha256Midstate(`${'0'.repeat(64)}:0:aa`)).toBeUndefined();
    expect(parseSha256Midstate(`${'0'.repeat(64)}:0::extra`)).toBeUndefined();
  });

  it('advances PrefixChunkAccumulator incrementally across chunk boundaries with identical chunkRoot', () => {
    const chunkSize = 4096;
    const total = Buffer.alloc(chunkSize * 3 + 777);
    for (let i = 0; i < total.length; i += 1) {
      total[i] = (i * 13 + 7) & 0xff;
    }

    const wholeAcc = PrefixChunkAccumulator.create(chunkSize);
    wholeAcc.update(total);
    const wholeState = wholeAcc.finalizeState();

    // Feed in awkward slices spanning multiple chunk boundaries.
    const step1 = PrefixChunkAccumulator.create(chunkSize);
    step1.update(total.subarray(0, 1500));
    const state1 = step1.finalizeState();
    const step2 = PrefixChunkAccumulator.fromState(state1);
    step2.update(total.subarray(1500, chunkSize * 2 + 123));
    const state2 = step2.finalizeState();
    const step3 = PrefixChunkAccumulator.fromState(state2);
    step3.update(total.subarray(chunkSize * 2 + 123));
    const state3 = step3.finalizeState();

    expect(state3.totalLength).toBe(total.length);
    expect(state3.fullChunkHashes.equals(wholeState.fullChunkHashes)).toBe(
      true,
    );
    expect(state3.chunkRoot).toBe(wholeState.chunkRoot);
    expect(
      computePrefixChunkRoot(
        chunkSize,
        total.length,
        state3.fullChunkHashes,
        state3.tailMidstate,
      ),
    ).toBe(wholeState.chunkRoot);
  });

  it.runIf(hasScanner)(
    'computes exact single-pass prefixSha256, linearMidstate, and chunkState in tryRunRustTranscriptIndexPass (full + incremental) and accelerates verification via verify-prefix',
    async () => {
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '1');

      const file = path.join(tempDir, 'single-pass.jsonl');
      const pad = 'A'.repeat(24 * 1024);
      const baseLines: string[] = [];
      for (let i = 0; i < 60; i += 1) {
        baseLines.push(
          JSON.stringify({
            uuid: `u-${i}`,
            parentUuid: i === 0 ? null : `u-${i - 1}`,
            sessionId: '11111111-2222-4333-8444-555555555555',
            timestamp: '2026-12-06T00:00:00.000Z',
            type: i === 0 ? 'user' : 'assistant',
            toolCallResult: { stdout: pad },
            message: {
              role: i === 0 ? 'user' : 'model',
              parts: [{ text: `msg-${i}` }],
            },
          }),
        );
      }
      const baseBuf = Buffer.from(`${baseLines.join('\n')}\n`, 'utf8');
      expect(baseBuf.length).toBeGreaterThan(PREFIX_CHUNK_SIZE);
      fs.writeFileSync(file, baseBuf);

      const seenBase: string[] = [];
      const pass1 = await tryRunRustTranscriptIndexPass({
        filePath: file,
        scanStartOffset: 0,
        snapshotSize: baseBuf.length,
        maxLineBytes: 32 * 1024 * 1024,
        verifySnapshotStable: async () => true,
        afterUnit: async () => {},
        onLine: (text) => {
          seenBase.push(text);
        },
      });
      expect(pass1).toBeDefined();
      expect(seenBase).toHaveLength(60);
      expect(pass1!.prefixSha256).toBe(
        crypto.createHash('sha256').update(baseBuf).digest('hex'),
      );
      expect(pass1!.linearMidstate?.totalLength).toBe(baseBuf.length);
      expect(pass1!.chunkState?.totalLength).toBe(baseBuf.length);
      expect(pass1!.chunkState?.fullChunkHashes.length).toBe(
        Math.floor(baseBuf.length / PREFIX_CHUNK_SIZE) * 32,
      );

      // Verify prefix via Rust parallel verify-prefix (--expected-chunk-root)
      const verified = await verifyIncrementalBasePrefix({
        filePath: file,
        baseSize: baseBuf.length,
        expectedSha256: pass1!.prefixSha256,
        linearMidstate: pass1!.linearMidstate,
        chunkState: pass1!.chunkState,
      });
      expect(verified?.kind).toBe('midstate');

      // Append >1 MiB delta and run incremental single-pass Rust hashing
      const deltaLines: string[] = [];
      for (let i = 60; i < 110; i += 1) {
        deltaLines.push(
          JSON.stringify({
            uuid: `u-${i}`,
            parentUuid: `u-${i - 1}`,
            sessionId: '11111111-2222-4333-8444-555555555555',
            timestamp: '2026-12-06T00:01:00.000Z',
            type: 'assistant',
            toolCallResult: { stdout: pad },
            message: { role: 'model', parts: [{ text: `msg-${i}` }] },
          }),
        );
      }
      const deltaBuf = Buffer.from(`${deltaLines.join('\n')}\n`, 'utf8');
      fs.appendFileSync(file, deltaBuf);
      const fullBuf = Buffer.concat([baseBuf, deltaBuf]);

      const pass2 = await tryRunRustTranscriptIndexPass({
        filePath: file,
        scanStartOffset: baseBuf.length,
        snapshotSize: fullBuf.length,
        maxLineBytes: 32 * 1024 * 1024,
        verifiedBase: verified,
        verifySnapshotStable: async () => true,
        afterUnit: async () => {},
        onLine: () => {},
      });
      expect(pass2).toBeDefined();
      expect(pass2!.prefixSha256).toBe(
        crypto.createHash('sha256').update(fullBuf).digest('hex'),
      );
      expect(pass2!.chunkState?.totalLength).toBe(fullBuf.length);

      // Re-verify the extended prefix via Rust chunkRoot
      const verified2 = await verifyIncrementalBasePrefix({
        filePath: file,
        baseSize: fullBuf.length,
        expectedSha256: pass2!.prefixSha256,
        linearMidstate: pass2!.linearMidstate,
        chunkState: pass2!.chunkState,
      });
      expect(verified2?.kind).toBe('midstate');

      // R1-14: A mismatched expectedSha256 paired with a valid chunkState/linearMidstate MUST fail closed
      const verifiedWrongSha = await verifyIncrementalBasePrefix({
        filePath: file,
        baseSize: fullBuf.length,
        expectedSha256: 'f'.repeat(64),
        linearMidstate: pass2!.linearMidstate,
        chunkState: pass2!.chunkState,
      });
      expect(verifiedWrongSha).toBeUndefined();

      // Single-bit in-place tamper MUST fail closed immediately
      const tampered = Buffer.from(fullBuf);
      tampered[1234] ^= 0x01;
      fs.writeFileSync(file, tampered);
      const verifiedTampered = await verifyIncrementalBasePrefix({
        filePath: file,
        baseSize: fullBuf.length,
        expectedSha256: pass2!.prefixSha256,
        linearMidstate: pass2!.linearMidstate,
        chunkState: pass2!.chunkState,
      });
      expect(verifiedTampered).toBeUndefined();

      // Truncation MUST fail closed immediately
      fs.writeFileSync(file, fullBuf.subarray(0, fullBuf.length - 1));
      const verifiedTruncated = await verifyIncrementalBasePrefix({
        filePath: file,
        baseSize: fullBuf.length,
        expectedSha256: pass2!.prefixSha256,
        linearMidstate: pass2!.linearMidstate,
        chunkState: pass2!.chunkState,
      });
      expect(verifiedTruncated).toBeUndefined();
    },
  );

  it.runIf(hasScanner)(
    'fails closed on prefixSha256 and chunkState when the snapshot moves during or immediately after single-pass Rust pruning',
    async () => {
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '1');

      const file = path.join(tempDir, 'concurrent-move.jsonl');
      const pad = 'M'.repeat(24 * 1024);
      const lines: string[] = [];
      for (let i = 0; i < 60; i += 1) {
        lines.push(
          JSON.stringify({
            uuid: `cm-${i}`,
            parentUuid: i === 0 ? null : `cm-${i - 1}`,
            sessionId: '11111111-2222-4333-8444-555555555555',
            timestamp: '2026-12-06T00:00:00.000Z',
            type: i === 0 ? 'user' : 'assistant',
            toolCallResult: { stdout: pad },
            message: {
              role: i === 0 ? 'user' : 'model',
              parts: [{ text: `cm-${i}` }],
            },
          }),
        );
      }
      const baseBuf = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
      fs.writeFileSync(file, baseBuf);

      // 1) Caller post-scan snapshot check detects movement (e.g. concurrent
      // growth, mtime rewrite, or inode replacement before admission) -> fails
      // closed to '' with no chunkState/linearMidstate while returning scanned lines.
      const seen1: string[] = [];
      const unstableByCaller = await tryRunRustTranscriptIndexPass({
        filePath: file,
        scanStartOffset: 0,
        snapshotSize: baseBuf.length,
        maxLineBytes: 32 * 1024 * 1024,
        verifySnapshotStable: async () => false,
        afterUnit: async () => {},
        onLine: (text) => {
          seen1.push(text);
        },
      });
      expect(seen1).toHaveLength(60);
      expect(unstableByCaller).toBeDefined();
      expect(unstableByCaller!.prefixSha256).toBe('');
      expect(unstableByCaller!.linearMidstate).toBeUndefined();
      expect(unstableByCaller!.chunkState).toBeUndefined();

      // 2) File grows mid-scan while Rust is deterministically still in-flight:
      // use >1 MiB of preserved user text so pruned stdout exceeds the 256 KiB
      // BufWriter + OS pipe buffer, forcing Rust to block on stdout before its
      // post-read fstat -> snapshotStable=false -> fails closed to '' even if
      // the caller check were true.
      const largeStreamFile = path.join(
        tempDir,
        'concurrent-move-stream.jsonl',
      );
      const userPad = 'U'.repeat(24 * 1024);
      const userLines: string[] = [];
      for (let i = 0; i < 60; i += 1) {
        userLines.push(
          JSON.stringify({
            uuid: `cmu-${i}`,
            parentUuid: i === 0 ? null : `cmu-${i - 1}`,
            sessionId: '11111111-2222-4333-8444-555555555555',
            timestamp: '2026-12-06T00:00:00.000Z',
            type: 'user',
            provenance: 'real_user',
            message: { role: 'user', parts: [{ text: `${i}:${userPad}` }] },
          }),
        );
      }
      const userBuf = Buffer.from(`${userLines.join('\n')}\n`, 'utf8');
      fs.writeFileSync(largeStreamFile, userBuf);

      let appendedDuringScan = false;
      const seen2: string[] = [];
      const unstableByHelper = await tryRunRustTranscriptIndexPass({
        filePath: largeStreamFile,
        scanStartOffset: 0,
        snapshotSize: userBuf.length,
        maxLineBytes: 32 * 1024 * 1024,
        verifySnapshotStable: async () => true,
        afterUnit: async () => {
          if (!appendedDuringScan) {
            appendedDuringScan = true;
            fs.appendFileSync(largeStreamFile, '{"uuid":"mid-append"}\n');
          }
        },
        onLine: (text) => {
          seen2.push(text);
        },
      });
      expect(appendedDuringScan).toBe(true);
      expect(seen2).toHaveLength(60);
      expect(unstableByHelper).toBeDefined();
      expect(unstableByHelper!.prefixSha256).toBe('');
      expect(unstableByHelper!.linearMidstate).toBeUndefined();
      expect(unstableByHelper!.chunkState).toBeUndefined();
    },
  );

  it.runIf(hasScanner)(
    'upgrades a legacy sha256-only base to midstate + chunkState via Rust verify-prefix --expected-sha256',
    async () => {
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '1');

      const file = path.join(tempDir, 'upgrade.jsonl');
      const payload = Buffer.from(
        `${JSON.stringify({ uuid: 'up-1', text: 'x'.repeat(2048) })}\n`,
        'utf8',
      );
      fs.writeFileSync(file, payload);
      const expectedSha = crypto
        .createHash('sha256')
        .update(payload)
        .digest('hex');

      const verified = await verifyIncrementalBasePrefix({
        filePath: file,
        baseSize: payload.length,
        expectedSha256: expectedSha,
      });
      expect(verified?.kind).toBe('midstate');
      if (verified?.kind === 'midstate') {
        expect(verified.linearMidstate.totalLength).toBe(payload.length);
        expect(verified.chunkState.totalLength).toBe(payload.length);
        expect(
          Sha256Incremental.fromMidstate(verified.linearMidstate).digestHex(),
        ).toBe(expectedSha);
      }

      // Mismatched sha256 must fail closed without falling back to a false pass.
      const mismatched = await verifyIncrementalBasePrefix({
        filePath: file,
        baseSize: payload.length,
        expectedSha256: 'f'.repeat(64),
      });
      expect(mismatched).toBeUndefined();
    },
  );

  it('rejects every malformed Rust hash/upgrade state shape fail-closed (R1-12) and handles exact chunkSize multiples with zero-length tail (R1-15)', async () => {
    const chunkSize = 4096;
    const exactBuf = Buffer.alloc(chunkSize * 3, 0x61);
    exactBuf[exactBuf.length - 1] = 0x0a;
    const acc = PrefixChunkAccumulator.create(chunkSize);
    acc.update(exactBuf);
    const exactState = acc.finalizeState();
    expect(exactState.tailMidstate.totalLength).toBe(0);
    expect(exactState.fullChunkHashes.length).toBe(3 * 32);

    const exactLinear = Sha256Incremental.create();
    exactLinear.update(exactBuf);
    const exactSha = exactLinear.digestHex();
    const validHashMeta: RustPrunedTranscriptHashMeta = {
      sha256: exactSha,
      linearMidstate: serializeSha256Midstate(exactLinear.exportMidstate()),
      chunkSize,
      deltaFullChunkHashes: exactState.fullChunkHashes.toString('hex'),
      tailMidstate: serializeSha256Midstate(exactState.tailMidstate),
      chunkRoot: exactState.chunkRoot,
      snapshotStable: true,
    };
    expect(
      buildPrefixChunkStateFromRustHash(
        validHashMeta,
        undefined,
        exactBuf.length,
      )?.chunkRoot,
    ).toBe(exactState.chunkRoot);

    // Cross-check exact-multiple zero-tail chunkRoot directly against Rust helper when available
    if (hasScanner) {
      const exactFile = path.join(tempDir, 'exact-multiple.jsonl');
      fs.writeFileSync(exactFile, exactBuf);
      const helperMeta = await forEachPrunedTranscriptLine(
        exactFile,
        {
          startOffset: 0,
          endOffset: exactBuf.length,
          maxLineBytes: 32 * 1024 * 1024,
          threads: 1,
          emitHash: true,
          chunkSize,
        },
        () => {},
      );
      expect(helperMeta?.hash?.chunkRoot).toBe(exactState.chunkRoot);
    }

    // R1-12: Every reject branch in buildPrefixChunkStateFromRustHash
    expect(
      buildPrefixChunkStateFromRustHash(
        { ...validHashMeta, chunkSize: chunkSize * 2 },
        exactState,
        exactBuf.length,
      ),
    ).toBeUndefined();
    expect(
      buildPrefixChunkStateFromRustHash(
        { ...validHashMeta, tailMidstate: `${'0'.repeat(64)}:1:aa` },
        undefined,
        exactBuf.length,
      ),
    ).toBeUndefined();
    expect(
      buildPrefixChunkStateFromRustHash(
        {
          ...validHashMeta,
          deltaFullChunkHashes: `${validHashMeta.deltaFullChunkHashes}${'0'.repeat(64)}`,
        },
        undefined,
        exactBuf.length,
      ),
    ).toBeUndefined();
    expect(
      buildPrefixChunkStateFromRustHash(
        { ...validHashMeta, chunkRoot: 'f'.repeat(64) },
        undefined,
        exactBuf.length,
      ),
    ).toBeUndefined();

    // R1-12: Mirrored reject branches in buildVerifiedPrefixFromRustUpgrade
    const validUpgrade = {
      matched: true,
      linearMidstate: validHashMeta.linearMidstate,
      chunkSize,
      fullChunkHashes: validHashMeta.deltaFullChunkHashes,
      tailMidstate: validHashMeta.tailMidstate,
      chunkRoot: exactState.chunkRoot,
    };
    expect(
      buildVerifiedPrefixFromRustUpgrade(
        validUpgrade,
        exactBuf.length,
        exactSha,
      ),
    ).toBeDefined();
    expect(
      buildVerifiedPrefixFromRustUpgrade(
        validUpgrade,
        exactBuf.length,
        'f'.repeat(64),
      ),
    ).toBeUndefined();
    expect(
      buildVerifiedPrefixFromRustUpgrade(
        {
          ...validUpgrade,
          fullChunkHashes: `${validUpgrade.fullChunkHashes}${'0'.repeat(64)}`,
        },
        exactBuf.length,
        exactSha,
      ),
    ).toBeUndefined();
    expect(
      buildVerifiedPrefixFromRustUpgrade(
        { ...validUpgrade, chunkRoot: 'f'.repeat(64) },
        exactBuf.length,
        exactSha,
      ),
    ).toBeUndefined();
  });

  it.runIf(hasScanner)(
    'produces JS midstate + chunkState for sub-threshold bases with preferMidstate and rejects non-newline tails (R1-9, R1-13)',
    async () => {
      const file = path.join(tempDir, 'sub-threshold.jsonl');
      const payload = Buffer.from('{"uuid":"sub-1"}\n', 'utf8');
      fs.writeFileSync(file, payload);
      const expectedSha = crypto
        .createHash('sha256')
        .update(payload)
        .digest('hex');

      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
      vi.stubEnv(
        'QWEN_TRANSCRIPT_INDEX_MIN_BYTES',
        String(payload.length + 1024),
      );
      const subThresholdMid = await verifyIncrementalBasePrefix({
        filePath: file,
        baseSize: payload.length,
        expectedSha256: expectedSha,
        preferMidstate: true,
      });
      expect(subThresholdMid?.kind).toBe('midstate');

      // Shared read loop trailing-newline guard on preferMidstate path
      const noNl = path.join(tempDir, 'sub-no-nl.jsonl');
      const noNlBuf = Buffer.from('{"uuid":"sub-no-nl"}', 'utf8');
      fs.writeFileSync(noNl, noNlBuf);
      expect(
        await verifyIncrementalBasePrefix({
          filePath: noNl,
          baseSize: noNlBuf.length,
          expectedSha256: crypto
            .createHash('sha256')
            .update(noNlBuf)
            .digest('hex'),
          preferMidstate: true,
        }),
      ).toBeUndefined();
    },
  );

  it('falls back cleanly to JS verification when Rust is disabled or helper fails, and honors pre-aborted and mid-stream AbortSignal (R1-10)', async () => {
    const file = path.join(tempDir, 'fallback.jsonl');
    const payload = Buffer.from('{"uuid":"fb-1"}\n', 'utf8');
    fs.writeFileSync(file, payload);
    const expectedSha = crypto
      .createHash('sha256')
      .update(payload)
      .digest('hex');

    // Disabled Rust -> legacy crypto.Hash
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '1');
    const legacy = await verifyIncrementalBasePrefix({
      filePath: file,
      baseSize: payload.length,
      expectedSha256: expectedSha,
    });
    expect(legacy?.kind).toBe('legacy');

    // Helper spawn failure on baseSize >= minBytes -> transparent native OpenSSL legacy fallback (never pure-JS hashing of huge bases)
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '1');
    setSessionScannerExecFileForTesting(((
      _cmd: string,
      _args: readonly string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string) => void,
    ) => {
      cb(new Error('simulated helper error'), '');
    }) as unknown as SessionScannerExecFile);
    const fallbackLargeRes = await verifyIncrementalBasePrefix({
      filePath: file,
      baseSize: payload.length,
      expectedSha256: expectedSha,
      preferMidstate: true,
    });
    expect(fallbackLargeRes?.kind).toBe('legacy');
    resetSessionScannerCacheForTesting();

    // Direct verifyPrefixSha256 rejects non-newline-terminated prefix.
    const noNl = path.join(tempDir, 'no-nl.jsonl');
    const noNlBuf = Buffer.from('{"uuid":"no-nl"}', 'utf8');
    fs.writeFileSync(noNl, noNlBuf);
    expect(
      await verifyPrefixSha256(
        noNl,
        noNlBuf.length,
        crypto.createHash('sha256').update(noNlBuf).digest('hex'),
      ),
    ).toBeUndefined();

    // Pre-aborted signal rejects immediately
    const preCtrl = new AbortController();
    preCtrl.abort(new Error('verify-aborted'));
    await expect(
      verifyIncrementalBasePrefix({
        filePath: file,
        baseSize: payload.length,
        expectedSha256: expectedSha,
        signal: preCtrl.signal,
      }),
    ).rejects.toThrow('verify-aborted');

    // R1-10: Mid-stream cancellation spanning multiple PREFIX_HASH_CHUNK_BYTES chunks
    const multiChunkFile = path.join(tempDir, 'multi-chunk-abort.jsonl');
    const multiBuf = Buffer.alloc(PREFIX_HASH_CHUNK_BYTES * 4, 0x61);
    multiBuf[multiBuf.length - 1] = 0x0a;
    fs.writeFileSync(multiChunkFile, multiBuf);
    const multiSha = crypto.createHash('sha256').update(multiBuf).digest('hex');
    const midCtrl = new AbortController();
    let chunksSeen = 0;
    await expect(
      verifyPrefixSha256(
        multiChunkFile,
        multiBuf.length,
        multiSha,
        midCtrl.signal,
        async () => {
          chunksSeen += 1;
          if (chunksSeen === 1) {
            midCtrl.abort(new Error('mid-stream-abort'));
          }
        },
      ),
    ).rejects.toThrow('mid-stream-abort');
    expect(chunksSeen).toBe(1);
  });

  it('bounds pure-JS midstate delta hashing via shouldAvoidPureJsMidstateDelta (size cap and base/delta ratio)', () => {
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '');
    expect(
      shouldAvoidPureJsMidstateDelta(MAX_JS_MIDSTATE_DELTA_BYTES - 1, 1024),
    ).toBe(false);
    expect(
      shouldAvoidPureJsMidstateDelta(
        MAX_JS_MIDSTATE_DELTA_BYTES,
        MAX_JS_MIDSTATE_DELTA_BYTES * 16,
      ),
    ).toBe(true);
    // R1-1: When base > 16 * delta (e.g., 900 MiB base + 2 MiB append), keep
    // O(delta) midstate instead of paying an O(base) native re-read.
    expect(
      shouldAvoidPureJsMidstateDelta(
        MAX_JS_MIDSTATE_DELTA_BYTES,
        MAX_JS_MIDSTATE_DELTA_BYTES * 16 + 1,
      ),
    ).toBe(false);

    // Lower threshold tightens the cap proportionally
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '16384');
    expect(shouldAvoidPureJsMidstateDelta(16383, 16384)).toBe(false);
    expect(shouldAvoidPureJsMidstateDelta(16384, 16384)).toBe(true);
    expect(shouldAvoidPureJsMidstateDelta(16384, 16384 * 17)).toBe(false);

    // Higher threshold never relaxes the cap above MAX_JS_MIDSTATE_DELTA_BYTES
    vi.stubEnv(
      'QWEN_TRANSCRIPT_INDEX_MIN_BYTES',
      String(MAX_JS_MIDSTATE_DELTA_BYTES * 10),
    );
    expect(
      shouldAvoidPureJsMidstateDelta(MAX_JS_MIDSTATE_DELTA_BYTES - 1, 1024),
    ).toBe(false);
    expect(
      shouldAvoidPureJsMidstateDelta(
        MAX_JS_MIDSTATE_DELTA_BYTES,
        MAX_JS_MIDSTATE_DELTA_BYTES,
      ),
    ).toBe(true);
  });

  it('reads exact byte ranges in updateHashFromRange and honors mid-stream AbortSignal and truncation', async () => {
    const file = path.join(tempDir, 'range.jsonl');
    const partA = Buffer.alloc(PREFIX_HASH_CHUNK_BYTES + 17, 0x41);
    const partB = Buffer.alloc(PREFIX_HASH_CHUNK_BYTES * 2 + 33, 0x42);
    const full = Buffer.concat([partA, partB]);
    fs.writeFileSync(file, full);

    const h = crypto.createHash('sha256').update(partA);
    expect(await updateHashFromRange(file, partA.length, full.length, h)).toBe(
      true,
    );
    expect(h.digest('hex')).toBe(
      crypto.createHash('sha256').update(full).digest('hex'),
    );

    // Empty/inverted range succeeds without reading
    const hEmpty = crypto.createHash('sha256');
    expect(await updateHashFromRange(file, 100, 100, hEmpty)).toBe(true);
    expect(await updateHashFromRange(file, 100, 50, hEmpty)).toBe(true);

    // Beyond EOF returns false (short read)
    const hShort = crypto.createHash('sha256');
    expect(
      await updateHashFromRange(file, partA.length, full.length + 1, hShort),
    ).toBe(false);

    // Mid-stream cancellation stops after chunk 1
    const ctrl = new AbortController();
    let seen = 0;
    const hAbort = crypto.createHash('sha256');
    await expect(
      updateHashFromRange(
        file,
        0,
        full.length,
        hAbort,
        ctrl.signal,
        async () => {
          seen += 1;
          if (seen === 1) ctrl.abort(new Error('range-aborted'));
        },
      ),
    ).rejects.toThrow('range-aborted');
    expect(seen).toBe(1);
  });

  it.skipIf(process.platform === 'win32')(
    'refuses symlinks, directories, and FIFOs without hanging across all JS prefix-hash readers',
    async () => {
      const realFile = path.join(tempDir, 'real.jsonl');
      const content = Buffer.from('{"uuid":"safe-1"}\n', 'utf8');
      fs.writeFileSync(realFile, content);
      const realSha = crypto.createHash('sha256').update(content).digest('hex');

      expect(await verifyByteIsNewline(realFile, content.length - 1)).toBe(
        true,
      );

      const symlinkPath = path.join(tempDir, 'sym.jsonl');
      fs.symlinkSync(realFile, symlinkPath);
      const danglingPath = path.join(tempDir, 'dangling.jsonl');
      fs.symlinkSync(path.join(tempDir, 'missing.jsonl'), danglingPath);
      const dirPath = path.join(tempDir, 'dir.jsonl');
      fs.mkdirSync(dirPath);
      const fifoPath = path.join(tempDir, 'pipe.fifo');
      execFileSync('mkfifo', [fifoPath]);

      for (const hostile of [symlinkPath, danglingPath, dirPath, fifoPath]) {
        expect(await verifyByteIsNewline(hostile, content.length - 1)).toBe(
          false,
        );
        expect(
          await verifyPrefixSha256(hostile, content.length, realSha),
        ).toBeUndefined();
        expect(
          await updateHashFromRange(
            hostile,
            0,
            content.length,
            crypto.createHash('sha256'),
          ),
        ).toBe(false);
        vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
        vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', String(1024 * 1024));
        expect(
          await verifyIncrementalBasePrefix({
            filePath: hostile,
            baseSize: content.length,
            expectedSha256: realSha,
            preferMidstate: true,
          }),
        ).toBeUndefined();
      }
    },
  );

  it('verifies one-way PrefixChunkDigest via Rust Mode A and JS fallback, reconstructs tailMidstate with chunkRoot cross-check, and extends chunk_only cleanly', async () => {
    const file = path.join(tempDir, 'chunk-digest.jsonl');
    const chunkSize = 1024;
    const baseLines = Array.from({ length: 40 }, (_, i) =>
      JSON.stringify({
        uuid: `b-${i}`,
        parentUuid: i === 0 ? null : `b-${i - 1}`,
        sessionId: '11111111-1111-4111-8111-111111111111',
        timestamp: '2026-12-09T00:00:00.000Z',
        type: 'user',
        message: {
          role: 'user',
          parts: [{ text: `payload-${i}-${'x'.repeat(80)}` }],
        },
      }),
    );
    const baseBuf = Buffer.from(`${baseLines.join('\n')}\n`, 'utf8');
    expect(baseBuf.length).toBeGreaterThan(chunkSize * 3);
    fs.writeFileSync(file, baseBuf);

    const acc = PrefixChunkAccumulator.create(chunkSize);
    acc.update(baseBuf);
    const fullChunkState = acc.finalizeState();
    const digest = toPrefixChunkDigest(fullChunkState);

    // Direct tail reconstruction matches the exact tailMidstate.
    const reconstructed = await reconstructPrefixChunkStateFromDigest(
      file,
      digest,
    );
    expect(reconstructed).toEqual(fullChunkState);

    // JS fallback verifyPrefixChunkRoot matches fullChunkState and detects tamper.
    const verifiedJs = await verifyPrefixChunkRoot(
      file,
      baseBuf.length,
      chunkSize,
      digest.chunkRoot,
    );
    expect(verifiedJs).toEqual(fullChunkState);
    expect(
      await verifyPrefixChunkRoot(
        file,
        baseBuf.length,
        chunkSize,
        '0'.repeat(64),
      ),
    ).toBeUndefined();

    // verifyIncrementalBasePrefix with chunkDigest only (no linearMidstate, no sha256)
    // produces kind='chunk_only' on BOTH JS fallback and Rust Mode A!
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '1');
    const verifiedChunkOnlyJs = await verifyIncrementalBasePrefix({
      filePath: file,
      baseSize: baseBuf.length,
      expectedSha256: '',
      chunkDigest: digest,
    });
    expect(verifiedChunkOnlyJs?.kind).toBe('chunk_only');
    if (verifiedChunkOnlyJs?.kind === 'chunk_only') {
      expect(verifiedChunkOnlyJs.chunkState).toEqual(fullChunkState);
    }

    // Append delta and extend via TranscriptDeltaHasher(chunk_only).
    const deltaBuf = Buffer.from(
      `${JSON.stringify({
        uuid: 'b-40',
        parentUuid: 'b-39',
        sessionId: '11111111-1111-4111-8111-111111111111',
        timestamp: '2026-12-09T00:01:00.000Z',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'delta reply' }] },
      })}\n`,
      'utf8',
    );
    fs.appendFileSync(file, deltaBuf);
    const totalBuf = Buffer.concat([baseBuf, deltaBuf]);
    const expectedAcc = PrefixChunkAccumulator.create(chunkSize);
    expectedAcc.update(totalBuf);
    const expectedState = expectedAcc.finalizeState();

    const stepper = new TranscriptDeltaHasher(verifiedChunkOnlyJs);
    stepper.update(deltaBuf);
    const stepped = stepper.finalize();
    expect(stepped.prefixSha256).toBe('');
    expect(stepped.chunkState).toEqual(expectedState);

    if (hasScanner) {
      // Rust Mode A (--expected-chunk-root) on chunkDigest only (no linearMidstate).
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
      vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '1024');
      const verifiedRust = await verifyIncrementalBasePrefix({
        filePath: file,
        baseSize: baseBuf.length,
        expectedSha256: '',
        chunkDigest: digest,
      });
      expect(verifiedRust?.kind).toBe('chunk_only');
      if (verifiedRust?.kind === 'chunk_only') {
        expect(verifiedRust.chunkState).toEqual(fullChunkState);
      }

      // Rust single-pass incremental prune-transcript with chunk_only base!
      const bigDeltaBuf = Buffer.from(
        `${Array.from({ length: 12 }, (_, i) =>
          JSON.stringify({
            uuid: `d-${i}`,
            parentUuid: i === 0 ? 'b-40' : `d-${i - 1}`,
            sessionId: '11111111-1111-4111-8111-111111111111',
            timestamp: '2026-12-09T00:02:00.000Z',
            type: 'user',
            message: {
              role: 'user',
              parts: [{ text: `big-${i}-${'y'.repeat(120)}` }],
            },
          }),
        ).join('\n')}\n`,
        'utf8',
      );
      fs.appendFileSync(file, bigDeltaBuf);
      const finalSize = totalBuf.length + bigDeltaBuf.length;
      const expectedFinalAcc = PrefixChunkAccumulator.create(chunkSize);
      expectedFinalAcc.update(Buffer.concat([totalBuf, bigDeltaBuf]));
      const rustPass = await tryRunRustTranscriptIndexPass({
        filePath: file,
        scanStartOffset: totalBuf.length,
        snapshotSize: finalSize,
        maxLineBytes: 1024 * 1024,
        verifiedBase: { kind: 'chunk_only', chunkState: expectedState },
        verifySnapshotStable: async () => true,
        afterUnit: async () => {},
        onLine: () => {},
      });
      expect(rustPass).toBeDefined();
      expect(rustPass!.prefixSha256).toBe('');
      expect(rustPass!.chunkState).toEqual(expectedFinalAcc.finalizeState());
    }

    // Tampering a single byte in the tail chunk fails reconstructPrefixChunkStateFromDigest.
    const tamperedBuf = Buffer.from(baseBuf);
    tamperedBuf[tamperedBuf.length - 5] ^= 0x01;
    fs.writeFileSync(file, tamperedBuf);
    expect(
      await reconstructPrefixChunkStateFromDigest(file, digest),
    ).toBeUndefined();
  });

  it('reconstructs and verifies exact chunk-boundary (tailLength === 0) digests and rejects non-newline-terminated aligned prefixes', async () => {
    const chunkSize = 1024;
    const alignedSize = chunkSize * 4;
    const alignedBuf = Buffer.alloc(alignedSize, 0x61);
    alignedBuf[alignedSize - 1] = 0x0a;
    const alignedFile = path.join(tempDir, 'aligned-boundary.jsonl');
    fs.writeFileSync(alignedFile, alignedBuf);

    const acc = PrefixChunkAccumulator.create(chunkSize);
    acc.update(alignedBuf);
    const expectedState = acc.finalizeState();
    expect(expectedState.tailMidstate.totalLength).toBe(0);
    const digest = toPrefixChunkDigest(expectedState);

    const reconstructed = await reconstructPrefixChunkStateFromDigest(
      alignedFile,
      digest,
    );
    expect(reconstructed).toEqual(expectedState);

    const verified = await verifyPrefixChunkRoot(
      alignedFile,
      alignedSize,
      chunkSize,
      digest.chunkRoot,
    );
    expect(verified).toEqual(expectedState);

    // Exact chunk-aligned file whose final byte is NOT 0x0a must be rejected.
    const badAlignedBuf = Buffer.alloc(alignedSize, 0x62);
    const badAlignedFile = path.join(tempDir, 'aligned-no-nl.jsonl');
    fs.writeFileSync(badAlignedFile, badAlignedBuf);
    const badAcc = PrefixChunkAccumulator.create(chunkSize);
    badAcc.update(badAlignedBuf);
    const badDigest = toPrefixChunkDigest(badAcc.finalizeState());
    expect(
      await reconstructPrefixChunkStateFromDigest(badAlignedFile, badDigest),
    ).toBeUndefined();
    expect(
      await verifyPrefixChunkRoot(
        badAlignedFile,
        alignedSize,
        chunkSize,
        badDigest.chunkRoot,
      ),
    ).toBeUndefined();
  });

  it('keeps OpenSslPrefixChunkHasher byte-for-byte identical to PrefixChunkAccumulator and verifies via Mode A and JS fallback', async () => {
    const chunkSize = 256;
    for (const totalLen of [120, chunkSize, chunkSize * 2 + 73]) {
      const data = crypto.randomBytes(totalLen);
      const refAcc = PrefixChunkAccumulator.create(chunkSize);
      const sslAcc = OpenSslPrefixChunkHasher.create(chunkSize);
      // Feed irregular slice sizes to exercise cross-boundary splitting.
      let offset = 0;
      for (const step of [19, 97, 300, 500]) {
        if (offset >= data.length) break;
        const end = Math.min(data.length, offset + step);
        refAcc.update(data.subarray(offset, end));
        sslAcc.update(data.subarray(offset, end));
        offset = end;
      }
      if (offset < data.length) {
        refAcc.update(data.subarray(offset));
        sslAcc.update(data.subarray(offset));
      }
      const refState = refAcc.finalizeState();
      const sslDigest = sslAcc.toDigest();
      expect(sslDigest).toEqual(toPrefixChunkDigest(refState));
    }

    // fromFullChunkHashes continuation parity + invalid-argument rejection.
    const prefix = Buffer.concat([
      Buffer.alloc(PREFIX_CHUNK_SIZE + 511, 0x61),
      Buffer.from('\n'),
    ]);
    const tail = Buffer.from('{"uuid":"t1"}\n');
    const whole = OpenSslPrefixChunkHasher.create(PREFIX_CHUNK_SIZE);
    whole.update(prefix);
    whole.update(tail);

    const baseHasher = OpenSslPrefixChunkHasher.create(PREFIX_CHUNK_SIZE);
    baseHasher.update(prefix);
    const baseDigest = baseHasher.toDigest()!;
    const restored = OpenSslPrefixChunkHasher.fromFullChunkHashes(
      baseDigest.fullChunkHashes,
      prefix.subarray(PREFIX_CHUNK_SIZE),
      PREFIX_CHUNK_SIZE,
    );
    expect(restored).toBeDefined();
    restored!.update(tail);
    expect(restored!.toSerializedDigest()).toEqual(whole.toSerializedDigest());
    expect(
      OpenSslPrefixChunkHasher.fromFullChunkHashes(
        Buffer.alloc(31),
        Buffer.alloc(0),
        PREFIX_CHUNK_SIZE,
      ),
    ).toBeUndefined();
    expect(
      OpenSslPrefixChunkHasher.fromFullChunkHashes(
        Buffer.alloc(0),
        Buffer.alloc(PREFIX_CHUNK_SIZE),
        PREFIX_CHUNK_SIZE,
      ),
    ).toBeUndefined();

    // verifyAndSeedOpenSslChunkHasherAsync: Rust Mode A + tamper + JS fallback.
    const filePath = path.join(tempDir, 'seed-chunk-hasher.jsonl');
    fs.writeFileSync(filePath, Buffer.concat([prefix, tail]));
    const serialized = encodeSerializedPrefixChunkDigest(
      baseDigest,
      prefix.length,
    )!;

    if (hasScanner) {
      const verifyArgs: string[][] = [];
      const realChildProcess = await import('node:child_process');
      setSessionScannerExecFileForTesting(((file, args, opts, cb) => {
        if (Array.isArray(args) && args[0] === 'verify-prefix') {
          verifyArgs.push([...args]);
        }
        return realChildProcess.execFile(
          file,
          args as string[],
          opts as Parameters<typeof realChildProcess.execFile>[2],
          cb as Parameters<typeof realChildProcess.execFile>[3],
        );
      }) as SessionScannerExecFile);
      try {
        const seededRust = await verifyAndSeedOpenSslChunkHasherAsync({
          filePath,
          prefixSize: prefix.length,
          serialized,
          allowRust: true,
          rustMinBytes: 0,
          requireTrailingNewline: true,
        });
        expect(seededRust).toBeDefined();
        expect(
          verifyArgs.some((a) => a.includes('--expected-chunk-root')),
        ).toBe(true);
        seededRust!.update(tail);
        expect(seededRust!.toSerializedDigest()).toEqual(
          whole.toSerializedDigest(),
        );
      } finally {
        setSessionScannerExecFileForTesting(undefined);
      }
    }

    // JS fallback succeeds on valid file and rejects forged fullChunkHashes.
    const seededJs = await verifyAndSeedOpenSslChunkHasherAsync({
      filePath,
      prefixSize: prefix.length,
      serialized,
      allowRust: false,
      requireTrailingNewline: true,
    });
    expect(seededJs).toBeDefined();
    seededJs!.update(tail);
    expect(seededJs!.toSerializedDigest()).toEqual(whole.toSerializedDigest());

    const badFullHashes = {
      ...serialized,
      fullChunkHashes: Buffer.alloc(32, 0xff).toString('base64'),
    };
    expect(
      await verifyAndSeedOpenSslChunkHasherAsync({
        filePath,
        prefixSize: prefix.length,
        serialized: badFullHashes,
        allowRust: false,
      }),
    ).toBeUndefined();

    // requireTrailingNewline: false accepts non-newline ending, true rejects.
    const noNlBuf = Buffer.alloc(128, 0x7a);
    const noNlFile = path.join(tempDir, 'no-nl-chunk.jsonl');
    fs.writeFileSync(noNlFile, noNlBuf);
    const noNlHasher = OpenSslPrefixChunkHasher.create(PREFIX_CHUNK_SIZE);
    noNlHasher.update(noNlBuf);
    const noNlSerialized = noNlHasher.toSerializedDigest()!;
    expect(
      await verifyAndSeedOpenSslChunkHasherAsync({
        filePath: noNlFile,
        prefixSize: noNlBuf.length,
        serialized: noNlSerialized,
        allowRust: false,
        requireTrailingNewline: true,
      }),
    ).toBeUndefined();
    expect(
      await verifyAndSeedOpenSslChunkHasherAsync({
        filePath: noNlFile,
        prefixSize: noNlBuf.length,
        serialized: noNlSerialized,
        allowRust: false,
        requireTrailingNewline: false,
      }),
    ).toBeDefined();

    // In-place 1-byte tamper in the first chunk must fail closed.
    const tampered = Buffer.concat([prefix, tail]);
    tampered[100] ^= 0x01;
    fs.writeFileSync(filePath, tampered);
    expect(
      await verifyAndSeedOpenSslChunkHasherAsync({
        filePath,
        prefixSize: prefix.length,
        serialized,
        allowRust: true,
        rustMinBytes: 0,
      }),
    ).toBeUndefined();
    expect(
      await verifyAndSeedOpenSslChunkHasherAsync({
        filePath,
        prefixSize: prefix.length,
        serialized,
        allowRust: false,
      }),
    ).toBeUndefined();

    // Tail-only tamper: an equal-length edit inside the trailing partial chunk
    // leaves every full-chunk hash intact, so only the chunk-root comparison
    // can reject it. This is the arm the fullChunkHashes check cannot cover.
    const tailTampered = Buffer.concat([prefix, tail]);
    tailTampered[PREFIX_CHUNK_SIZE + 10] ^= 0x01;
    expect(
      tailTampered
        .subarray(0, PREFIX_CHUNK_SIZE)
        .equals(prefix.subarray(0, PREFIX_CHUNK_SIZE)),
    ).toBe(true);
    fs.writeFileSync(filePath, tailTampered);
    expect(
      await verifyAndSeedOpenSslChunkHasherAsync({
        filePath,
        prefixSize: prefix.length,
        serialized,
        allowRust: false,
      }),
    ).toBeUndefined();
    expect(
      await verifyAndSeedOpenSslChunkHasherAsync({
        filePath,
        prefixSize: prefix.length,
        serialized,
        allowRust: true,
        rustMinBytes: 0,
      }),
    ).toBeUndefined();
  });
});
