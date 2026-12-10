/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addPromptUuidToBloom,
  buildPromptUuidBloom,
  createPromptUuidBloom,
  decodePromptUuidBloom,
  encodePromptUuidBloom,
  isSameOrRicherPromptTimeSidecar,
  moveSessionPromptTimeSidecar,
  promptUuidBloomMayContain,
  readSessionPromptTimeSidecarAsync,
  removeSessionPromptTimeSidecar,
  sessionPromptTimeSidecarPath,
  setPromptTimeSidecarBeforeWriteHookForTest,
  writeSessionPromptTimeSidecarAsync,
  writeSessionPromptTimeSidecarIfFreshAsync,
} from './session-prompt-time-sidecar.js';

describe('session-prompt-time-sidecar', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-time-sidecar-'));
  });

  afterEach(() => {
    setPromptTimeSidecarBeforeWriteHookForTest(undefined);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('round-trips valid sidecars including null timestamps, managed flag, and >2^53 Windows inodes', async () => {
    const p1 = sessionPromptTimeSidecarPath(tmpDir, 'sess-1');
    const windowsIno = Number.MAX_SAFE_INTEGER + 1024;
    expect(
      await writeSessionPromptTimeSidecarAsync(p1, {
        fileIdentity: { dev: 12, ino: windowsIno },
        snapshotSize: 4096,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: '2026-06-01T11:59:00.000Z',
        leafUuid: 'leaf-1',
        firstRecordOwner: { sessionId: 'sess-1', cwd: '/repo' },
      }),
    ).toBe(true);
    expect(await readSessionPromptTimeSidecarAsync(p1)).toEqual({
      version: 1,
      fileIdentity: { dev: 12, ino: windowsIno },
      snapshotSize: 4096,
      lastUpdated: '2026-06-01T12:00:00.000Z',
      lastUserPromptAt: '2026-06-01T11:59:00.000Z',
      leafUuid: 'leaf-1',
      firstRecordOwner: { sessionId: 'sess-1', cwd: '/repo' },
    });

    const p2 = sessionPromptTimeSidecarPath(tmpDir, 'sess-2');
    const bloom = buildPromptUuidBloom(['u1', 'a1', 'u2'], 3);
    expect(bloom).toBeDefined();
    expect(
      await writeSessionPromptTimeSidecarAsync(p2, {
        fileIdentity: { dev: 1, ino: 2 },
        snapshotSize: 128,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'leaf-2',
        anchorLeafUuid: 'anchor-2',
        firstRecordOwner: { sessionId: 'sess-2', cwd: '/repo' },
        prefixUuidBloom: bloom,
        managed: true,
      }),
    ).toBe(true);
    expect(await readSessionPromptTimeSidecarAsync(p2)).toEqual({
      version: 1,
      fileIdentity: { dev: 1, ino: 2 },
      snapshotSize: 128,
      lastUpdated: '2026-06-01T12:00:00.000Z',
      lastUserPromptAt: null,
      leafUuid: 'leaf-2',
      anchorLeafUuid: 'anchor-2',
      firstRecordOwner: { sessionId: 'sess-2', cwd: '/repo' },
      prefixUuidBloom: bloom,
      managed: true,
    });
  });

  it('builds a zero-false-negative prefix UUID Bloom filter and drops saturated or oversized filters', () => {
    const uuids = Array.from({ length: 500 }, (_, i) => `uuid-${i}`);
    const encoded = buildPromptUuidBloom(uuids, uuids.length);
    expect(encoded).toBeDefined();
    const decoded = decodePromptUuidBloom(encoded!);
    expect(decoded).toBeDefined();
    for (const uuid of uuids) {
      expect(promptUuidBloomMayContain(decoded!, uuid)).toBe(true);
    }
    let falsePositives = 0;
    for (let i = 0; i < 500; i += 1) {
      if (promptUuidBloomMayContain(decoded!, `unseen-${i}`)) {
        falsePositives += 1;
      }
    }
    expect(falsePositives).toBeLessThan(20);

    // Saturated filter (count > buffer.length) returns undefined from encode so
    // the next append triggers a lightweight scan and resizes.
    const small = createPromptUuidBloom(10)!;
    for (let i = 0; i <= small.buffer.length; i += 1) {
      addPromptUuidToBloom(small, `sat-${i}`);
    }
    expect(encodePromptUuidBloom(small)).toBeUndefined();
    expect(createPromptUuidBloom(120_000)?.buffer.length).toBe(131_072);
    expect(createPromptUuidBloom(120_001)).toBeUndefined();
  });

  it('rejects malformed, corrupt, or invalid-field sidecars and honors AbortSignal', async () => {
    const missing = sessionPromptTimeSidecarPath(tmpDir, 'missing');
    expect(await readSessionPromptTimeSidecarAsync(missing)).toBeUndefined();

    const controller = new AbortController();
    controller.abort(new DOMException('aborted', 'AbortError'));
    await expect(
      readSessionPromptTimeSidecarAsync(missing, { signal: controller.signal }),
    ).rejects.toThrow();

    const badPayloads = [
      '{not json',
      JSON.stringify({ version: 2 }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: -1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 0,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: 'not-iso',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: '2026-02-30T12:00:00.000Z',
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: '',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        anchorLeafUuid: '',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '' },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixSha256: 'z'.repeat(64),
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixSha256: 'a'.repeat(66),
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixSha256: 'A'.repeat(64),
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixUuidBloom: {
          bits: Buffer.alloc(256).toString('base64'),
          hashes: 17,
          count: 1,
        },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixUuidBloom: {
          bits: Buffer.alloc(300).toString('base64'),
          hashes: 7,
          count: 1,
        },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixUuidBloom: {
          bits: `${Buffer.alloc(256).toString('base64')}!`,
          hashes: 7,
          count: 1,
        },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixUuidBloom: {
          bits: Buffer.alloc(256).toString('base64'),
          hashes: 0,
          count: 1,
        },
      }),
      // prefixChunkDigest rejection branches, one per check in
      // parsePromptChunkDigest. Fixtures use the canonical 1 MiB chunk size so a
      // 1024-byte fixture would be rejected by the size gate instead of the
      // branch under test.
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixChunkDigest: {
          chunkSize: 1024,
          chunkRoot: 'a'.repeat(64),
          fullChunkHashes: '',
        },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 2 * 1024 * 1024,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixChunkDigest: {
          chunkSize: 1024 * 1024,
          chunkRoot: 'a'.repeat(64),
          // Two full chunks require 64 digest bytes, not 32.
          fullChunkHashes: Buffer.alloc(32, 0xab).toString('base64'),
        },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixChunkDigest: {
          chunkSize: 1024 * 1024,
          chunkRoot: 'a'.repeat(64),
          // Decodes to zero bytes but is not canonical base64 for them.
          fullChunkHashes: '!',
        },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixChunkDigest: {
          chunkSize: 1024 * 1024,
          chunkRoot: 'z'.repeat(64),
          fullChunkHashes: '',
        },
      }),
      JSON.stringify({
        version: 1,
        fileIdentity: { dev: 1, ino: 1 },
        snapshotSize: 100,
        lastUpdated: '2026-06-01T12:00:00.000Z',
        lastUserPromptAt: null,
        leafUuid: 'u1',
        firstRecordOwner: { sessionId: 's', cwd: '/r' },
        prefixChunkDigest: {
          chunkSize: 1024 * 1024,
          chunkRoot: 'a'.repeat(64),
          fullChunkHashes: 0,
        },
      }),
    ];
    for (const [index, payload] of badPayloads.entries()) {
      const p = sessionPromptTimeSidecarPath(tmpDir, `bad-${index}`);
      fs.writeFileSync(p, payload, 'utf8');
      expect(await readSessionPromptTimeSidecarAsync(p)).toBeUndefined();
    }

    expect(
      await writeSessionPromptTimeSidecarAsync(
        sessionPromptTimeSidecarPath(tmpDir, 'bad-write'),
        {
          fileIdentity: { dev: 1, ino: 1 },
          snapshotSize: 0,
          lastUpdated: '2026-06-01T12:00:00.000Z',
          lastUserPromptAt: null,
          leafUuid: 'u1',
          firstRecordOwner: { sessionId: 's', cwd: '/r' },
        },
      ),
    ).toBe(false);

    // I/O failure path (parent path is a regular file -> mkdir ENOTDIR) must return false, never throw.
    const blockerFile = path.join(tmpDir, 'not-a-dir');
    fs.writeFileSync(blockerFile, 'x', 'utf8');
    expect(
      await writeSessionPromptTimeSidecarAsync(
        sessionPromptTimeSidecarPath(blockerFile, 'enotdir'),
        {
          fileIdentity: { dev: 1, ino: 1 },
          snapshotSize: 100,
          lastUpdated: '2026-06-01T12:00:00.000Z',
          lastUserPromptAt: '2026-06-01T11:00:00.000Z',
          leafUuid: 'u1',
          firstRecordOwner: { sessionId: 'enotdir', cwd: '/r' },
        },
      ),
    ).toBe(false);
  });

  it('moves and removes sidecars cleanly', async () => {
    const archiveDir = path.join(tmpDir, 'archive');
    fs.mkdirSync(archiveDir, { recursive: true });
    const src = sessionPromptTimeSidecarPath(tmpDir, 'sess-move');
    const dst = sessionPromptTimeSidecarPath(archiveDir, 'sess-move');
    // Moving a missing sidecar is a no-op.
    moveSessionPromptTimeSidecar(src, dst);
    expect(fs.existsSync(dst)).toBe(false);

    await writeSessionPromptTimeSidecarAsync(src, {
      fileIdentity: { dev: 1, ino: 2 },
      snapshotSize: 50,
      lastUpdated: '2026-06-01T12:00:00.000Z',
      lastUserPromptAt: '2026-06-01T11:00:00.000Z',
      leafUuid: 'u1',
      firstRecordOwner: { sessionId: 'sess-move', cwd: '/repo' },
    });
    moveSessionPromptTimeSidecar(src, dst);
    expect(fs.existsSync(src)).toBe(false);
    expect(fs.existsSync(dst)).toBe(true);

    removeSessionPromptTimeSidecar(dst);
    expect(fs.existsSync(dst)).toBe(false);
  });

  it('skips redundant rewrites for identical/richer sidecars while persisting upgrades asynchronously', async () => {
    const sidecarPath = sessionPromptTimeSidecarPath(tmpDir, 'sess-async');
    const transcriptPath = path.join(tmpDir, 'sess-async.jsonl');
    fs.writeFileSync(transcriptPath, 'x'.repeat(2048), 'utf8');
    const transcriptStat = fs.statSync(transcriptPath);
    const bloom = buildPromptUuidBloom(['u1', 'a1'], 2)!;
    const base = {
      fileIdentity: { dev: transcriptStat.dev, ino: transcriptStat.ino },
      snapshotSize: 1024,
      lastUpdated: '2026-12-10T00:00:00.000Z',
      lastUserPromptAt: '2026-12-10T00:00:00.000Z',
      leafUuid: 'a1',
      firstRecordOwner: { sessionId: 'sess-async', cwd: '/repo' },
      prefixSha256: 'a'.repeat(64),
      prefixUuidBloom: bloom,
    };
    const chunkDigest = {
      chunkSize: 1024 * 1024,
      chunkRoot: 'b'.repeat(64),
      fullChunkHashes: '',
    };

    expect(await writeSessionPromptTimeSidecarAsync(sidecarPath, base)).toBe(
      true,
    );
    const existing = await readSessionPromptTimeSidecarAsync(sidecarPath);
    expect(existing).toBeDefined();
    expect(isSameOrRicherPromptTimeSidecar(existing!, base)).toBe(true);
    // Pending adds prefixChunkDigest (upgrade) -> must NOT be treated as redundant.
    const upgraded = { ...base, prefixChunkDigest: chunkDigest };
    expect(isSameOrRicherPromptTimeSidecar(existing!, upgraded)).toBe(false);

    // Identical snapshot skips rewriting the file on disk (inode preserved).
    const statBeforeSkip = fs.statSync(sidecarPath);
    expect(
      await writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        transcriptPath,
        base,
      ),
    ).toBe('skipped');
    expect(fs.statSync(sidecarPath).ino).toBe(statBeforeSkip.ino);

    // Upgrade with prefixChunkDigest writes a new atomic snapshot.
    expect(
      await writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        transcriptPath,
        upgraded,
      ),
    ).toBe('written');
    const afterUpgrade = await readSessionPromptTimeSidecarAsync(sidecarPath);
    expect(afterUpgrade?.prefixChunkDigest).toEqual(chunkDigest);

    // Existing already carries both sha256 + chunkDigest: a chunk-only pending
    // for the same snapshot is not richer and must skip rewriting.
    expect(
      isSameOrRicherPromptTimeSidecar(afterUpgrade!, {
        ...upgraded,
        prefixSha256: undefined,
      }),
    ).toBe(true);
    expect(
      await writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        transcriptPath,
        { ...upgraded, prefixSha256: undefined },
      ),
    ).toBe('skipped');

    // A stale pending whose snapshotSize is behind existing on disk skips.
    expect(
      await writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        transcriptPath,
        { ...base, snapshotSize: 512 },
      ),
    ).toBe('skipped');
  });

  it('serializes sidecar writes per path so a slower older snapshot cannot regress a newer checkpoint', async () => {
    const sidecarPath = sessionPromptTimeSidecarPath(tmpDir, 'sess-order');
    const transcriptPath = path.join(tmpDir, 'sess-order.jsonl');
    fs.writeFileSync(transcriptPath, 'x'.repeat(2048), 'utf8');
    const st = fs.statSync(transcriptPath);
    const mk = (snapshotSize: number, leafUuid: string) => ({
      fileIdentity: { dev: st.dev, ino: st.ino },
      snapshotSize,
      lastUpdated: '2026-12-10T00:00:00.000Z',
      lastUserPromptAt: '2026-12-10T00:00:00.000Z',
      leafUuid,
      firstRecordOwner: { sessionId: 'sess-order', cwd: '/repo' },
      prefixSha256: 'a'.repeat(64),
    });
    const older = mk(1024, 'old-leaf');
    const newer = mk(2048, 'new-leaf');

    // Gate the first write inside its serialized section, after its freshness
    // decision, so the second call's ordering is deterministic rather than
    // dependent on filesystem timing.
    const reached: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    setPromptTimeSidecarBeforeWriteHookForTest(async () => {
      reached.push('write');
      if (reached.length === 1) await firstGate;
    });
    try {
      const oldWrite = writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        transcriptPath,
        older,
      );
      // Let the first call reach the gate before queueing the second.
      while (reached.length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const newWrite = writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        transcriptPath,
        newer,
      );
      for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      // Serialized: the newer write must not enter the write section while the
      // older one is still inside it.
      expect(reached).toHaveLength(1);
      expect(fs.existsSync(sidecarPath)).toBe(false);

      releaseFirst();
      expect(await oldWrite).toBe('written');
      expect(await newWrite).toBe('written');
      expect(reached).toHaveLength(2);
      const final = await readSessionPromptTimeSidecarAsync(sidecarPath);
      expect(final?.snapshotSize).toBe(2048);
      expect(final?.leafUuid).toBe('new-leaf');
    } finally {
      setPromptTimeSidecarBeforeWriteHookForTest(undefined);
    }
  });

  it('re-reads existing sidecar inside the serialized section so an older snapshot queued behind a newer one is skipped', async () => {
    const sidecarPath = sessionPromptTimeSidecarPath(tmpDir, 'sess-reverse');
    const transcriptPath = path.join(tmpDir, 'sess-reverse.jsonl');
    fs.writeFileSync(transcriptPath, 'x'.repeat(2048), 'utf8');
    const st = fs.statSync(transcriptPath);
    const mk = (snapshotSize: number, leafUuid: string) => ({
      fileIdentity: { dev: st.dev, ino: st.ino },
      snapshotSize,
      lastUpdated: '2026-12-10T00:00:00.000Z',
      lastUserPromptAt: '2026-12-10T00:00:00.000Z',
      leafUuid,
      firstRecordOwner: { sessionId: 'sess-reverse', cwd: '/repo' },
      prefixSha256: 'a'.repeat(64),
    });
    const newer = mk(2048, 'new-leaf');
    const older = mk(1024, 'old-leaf');

    const reached: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    setPromptTimeSidecarBeforeWriteHookForTest(async () => {
      reached.push('write');
      if (reached.length === 1) await firstGate;
    });
    try {
      const newWrite = writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        transcriptPath,
        newer,
      );
      while (reached.length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const oldWrite = writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        transcriptPath,
        older,
      );
      for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(reached).toHaveLength(1);

      releaseFirst();
      expect(await newWrite).toBe('written');
      expect(await oldWrite).toBe('skipped');
      expect(reached).toHaveLength(1);
      const final = await readSessionPromptTimeSidecarAsync(sidecarPath);
      expect(final?.snapshotSize).toBe(2048);
      expect(final?.leafUuid).toBe('new-leaf');
    } finally {
      setPromptTimeSidecarBeforeWriteHookForTest(undefined);
    }
  });

  it('resolves skipped without writing when stat fails because the transcript was unlinked', async () => {
    const sidecarPath = sessionPromptTimeSidecarPath(tmpDir, 'sess-gone');
    const transcriptPath = path.join(tmpDir, 'sess-gone.jsonl');
    fs.writeFileSync(transcriptPath, 'x'.repeat(1024), 'utf8');
    const st = fs.statSync(transcriptPath);
    const pending = {
      fileIdentity: { dev: st.dev, ino: st.ino },
      snapshotSize: 1024,
      lastUpdated: '2026-12-10T00:00:00.000Z',
      lastUserPromptAt: '2026-12-10T00:00:00.000Z',
      leafUuid: 'u1',
      firstRecordOwner: { sessionId: 'sess-gone', cwd: '/repo' },
      prefixSha256: 'a'.repeat(64),
    };
    fs.unlinkSync(transcriptPath);

    await expect(
      writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        transcriptPath,
        pending,
      ),
    ).resolves.toBe('skipped');
    expect(fs.existsSync(sidecarPath)).toBe(false);
  });

  it('shares the per-path queue between the raw writer and the freshness-checked writer, across non-canonical path aliases and prior failures', async () => {
    const sidecarPath = sessionPromptTimeSidecarPath(tmpDir, 'sess-shared');
    const nestedDir = path.join(tmpDir, 'sub');
    fs.mkdirSync(nestedDir, { recursive: true });
    // Keep raw ".." segments so the two path strings differ before resolution
    // (path.join would normalize them away up front).
    const rawAliasSidecarPath = `${tmpDir}${path.sep}.${path.sep}${path.basename(sidecarPath)}`;
    const ifFreshAliasSidecarPath = `${nestedDir}${path.sep}..${path.sep}${path.basename(sidecarPath)}`;
    expect(rawAliasSidecarPath).not.toBe(sidecarPath);
    expect(ifFreshAliasSidecarPath).not.toBe(sidecarPath);
    expect(rawAliasSidecarPath).not.toBe(ifFreshAliasSidecarPath);
    expect(path.resolve(rawAliasSidecarPath)).toBe(path.resolve(sidecarPath));
    expect(path.resolve(ifFreshAliasSidecarPath)).toBe(
      path.resolve(sidecarPath),
    );
    const transcriptPath = path.join(tmpDir, 'sess-shared.jsonl');
    fs.writeFileSync(transcriptPath, 'x'.repeat(2048), 'utf8');
    const st = fs.statSync(transcriptPath);
    const mk = (snapshotSize: number, leafUuid: string) => ({
      fileIdentity: { dev: st.dev, ino: st.ino },
      snapshotSize,
      lastUpdated: '2026-12-10T00:00:00.000Z',
      lastUserPromptAt: '2026-12-10T00:00:00.000Z',
      leafUuid,
      firstRecordOwner: { sessionId: 'sess-shared', cwd: '/repo' },
      prefixSha256: 'a'.repeat(64),
    });
    const newer = mk(2048, 'writer-leaf');
    const older = mk(1024, 'reader-old-leaf');

    const reached: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    setPromptTimeSidecarBeforeWriteHookForTest(async () => {
      reached.push('write');
      if (reached.length === 1) await firstGate;
    });
    try {
      // Raw writer (ChatRecordingService path) starts first and parks inside
      // the shared queue; the freshness-checked writer (reader path) arrives
      // via a non-canonical path alias for the same file and must wait, then
      // see the newer checkpoint on disk and skip.
      const rawWrite = writeSessionPromptTimeSidecarAsync(
        rawAliasSidecarPath,
        newer,
      );
      while (reached.length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const ifFreshWrite = writeSessionPromptTimeSidecarIfFreshAsync(
        ifFreshAliasSidecarPath,
        transcriptPath,
        older,
      );
      for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(reached).toHaveLength(1);
      expect(fs.existsSync(sidecarPath)).toBe(false);

      releaseFirst();
      expect(await rawWrite).toBe(true);
      expect(await ifFreshWrite).toBe('skipped');
      expect(reached).toHaveLength(1);
      const final = await readSessionPromptTimeSidecarAsync(sidecarPath);
      expect(final?.snapshotSize).toBe(2048);
      expect(final?.leafUuid).toBe('writer-leaf');

      // A failing write must not wedge subsequent writes on the same path.
      setPromptTimeSidecarBeforeWriteHookForTest(() => {
        throw new Error('simulated transient write error');
      });
      expect(
        await writeSessionPromptTimeSidecarAsync(sidecarPath, mk(2048, 'err')),
      ).toBe(false);
      setPromptTimeSidecarBeforeWriteHookForTest(undefined);
      expect(
        await writeSessionPromptTimeSidecarAsync(
          sidecarPath,
          mk(2048, 'recovered-leaf'),
        ),
      ).toBe(true);
      const recovered = await readSessionPromptTimeSidecarAsync(sidecarPath);
      expect(recovered?.leafUuid).toBe('recovered-leaf');
    } finally {
      setPromptTimeSidecarBeforeWriteHookForTest(undefined);
    }
  });

  it('keys the write queue per path so a parked write on one session does not block another', async () => {
    const sidecarA = sessionPromptTimeSidecarPath(tmpDir, 'sess-a');
    const sidecarB = sessionPromptTimeSidecarPath(tmpDir, 'sess-b');
    const transcriptA = path.join(tmpDir, 'sess-a.jsonl');
    const transcriptB = path.join(tmpDir, 'sess-b.jsonl');
    fs.writeFileSync(transcriptA, 'x'.repeat(1024), 'utf8');
    fs.writeFileSync(transcriptB, 'y'.repeat(1024), 'utf8');
    const stA = fs.statSync(transcriptA);
    const stB = fs.statSync(transcriptB);
    const mk = (sid: string, st: fs.Stats, leafUuid: string) => ({
      fileIdentity: { dev: st.dev, ino: st.ino },
      snapshotSize: st.size,
      lastUpdated: '2026-12-10T00:00:00.000Z',
      lastUserPromptAt: '2026-12-10T00:00:00.000Z',
      leafUuid,
      firstRecordOwner: { sessionId: sid, cwd: '/repo' },
      prefixSha256: 'a'.repeat(64),
    });

    const reached: string[] = [];
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    setPromptTimeSidecarBeforeWriteHookForTest(async (p) => {
      const resolved = path.resolve(p);
      reached.push(resolved);
      if (resolved === path.resolve(sidecarA)) {
        await gateA;
      }
    });
    try {
      const writeA = writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarA,
        transcriptA,
        mk('sess-a', stA, 'leaf-a'),
      );
      while (!reached.includes(path.resolve(sidecarA))) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      // While A is parked, both freshness-checked and raw writes on B must
      // reach the hook and complete without waiting for A.
      const writeBFresh = writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarB,
        transcriptB,
        mk('sess-b', stB, 'leaf-b-fresh'),
      );
      const raceFresh = await Promise.race([
        writeBFresh,
        new Promise<'blocked'>((resolve) =>
          setTimeout(() => resolve('blocked'), 500),
        ),
      ]);
      expect(raceFresh).toBe('written');
      expect(reached).toContain(path.resolve(sidecarB));
      expect(
        (await readSessionPromptTimeSidecarAsync(sidecarB))?.leafUuid,
      ).toBe('leaf-b-fresh');

      const writeBRaw = writeSessionPromptTimeSidecarAsync(
        sidecarB,
        mk('sess-b', stB, 'leaf-b-raw'),
      );
      const raceRaw = await Promise.race([
        writeBRaw,
        new Promise<'blocked'>((resolve) =>
          setTimeout(() => resolve('blocked'), 500),
        ),
      ]);
      expect(raceRaw).toBe(true);
      expect(
        (await readSessionPromptTimeSidecarAsync(sidecarB))?.leafUuid,
      ).toBe('leaf-b-raw');

      releaseA();
      expect(await writeA).toBe('written');
      expect(
        (await readSessionPromptTimeSidecarAsync(sidecarA))?.leafUuid,
      ).toBe('leaf-a');
    } finally {
      releaseA?.();
      setPromptTimeSidecarBeforeWriteHookForTest(undefined);
    }
  });

  it('skips writing when the transcript inode or device changed, or when truncated below pending size, and allows smaller rewrites after truncation', async () => {
    const sidecarPath = sessionPromptTimeSidecarPath(tmpDir, 'sess-guards');
    const transcriptPath = path.join(tmpDir, 'sess-guards.jsonl');
    fs.writeFileSync(transcriptPath, 'x'.repeat(2048), 'utf8');
    const origStat = fs.statSync(transcriptPath);
    const mk = (
      dev: number,
      ino: number,
      snapshotSize: number,
      leaf: string,
    ) => ({
      fileIdentity: { dev, ino },
      snapshotSize,
      lastUpdated: '2026-12-10T00:00:00.000Z',
      lastUserPromptAt: '2026-12-10T00:00:00.000Z',
      leafUuid: leaf,
      firstRecordOwner: { sessionId: 'sess-guards', cwd: '/repo' },
      prefixSha256: 'a'.repeat(64),
    });

    // 1. Device mismatch skips without creating a sidecar.
    expect(
      await writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        transcriptPath,
        mk(origStat.dev + 1, origStat.ino, 1024, 'bad-dev'),
      ),
    ).toBe('skipped');
    expect(fs.existsSync(sidecarPath)).toBe(false);

    // 2. Inode replacement (atomic rename over the transcript) skips.
    const replacementPath = path.join(tmpDir, 'sess-guards.replacement.jsonl');
    fs.writeFileSync(replacementPath, 'y'.repeat(2048), 'utf8');
    fs.renameSync(replacementPath, transcriptPath);
    const replacedStat = fs.statSync(transcriptPath);
    expect(replacedStat.ino).not.toBe(origStat.ino);
    expect(
      await writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        transcriptPath,
        mk(origStat.dev, origStat.ino, 1024, 'stale-ino'),
      ),
    ).toBe('skipped');
    expect(fs.existsSync(sidecarPath)).toBe(false);

    // 3. Truncation below pending.snapshotSize (same dev/ino) skips.
    fs.truncateSync(transcriptPath, 1024);
    expect(
      await writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        transcriptPath,
        mk(replacedStat.dev, replacedStat.ino, 2048, 'oversized-pending'),
      ),
    ).toBe('skipped');
    expect(fs.existsSync(sidecarPath)).toBe(false);

    // 4. Truncation below an existing sidecar's snapshotSize still permits
    //    rewriting a smaller valid snapshot (the currentStats.size >=
    //    existing.snapshotSize half of the recency predicate).
    expect(
      await writeSessionPromptTimeSidecarAsync(
        sidecarPath,
        mk(replacedStat.dev, replacedStat.ino, 2048, 'pre-truncate'),
      ),
    ).toBe(true);
    expect(
      await writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        transcriptPath,
        mk(replacedStat.dev, replacedStat.ino, 1024, 'post-truncate'),
      ),
    ).toBe('written');
    const afterTruncate = await readSessionPromptTimeSidecarAsync(sidecarPath);
    expect(afterTruncate?.snapshotSize).toBe(1024);
    expect(afterTruncate?.leafUuid).toBe('post-truncate');
  });
});
