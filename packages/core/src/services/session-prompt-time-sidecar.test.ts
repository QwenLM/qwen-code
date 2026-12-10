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
  writeSessionPromptTimeSidecarAsync,
  writeSessionPromptTimeSidecarIfFreshAsync,
} from './session-prompt-time-sidecar.js';

describe('session-prompt-time-sidecar', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-time-sidecar-'));
  });

  afterEach(() => {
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
    const bloom = buildPromptUuidBloom(['u1', 'a1'], 2)!;
    const base = {
      fileIdentity: { dev: 7, ino: 42 },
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
        { dev: 7, ino: 42, size: 1024 },
        existing,
        base,
      ),
    ).toBe('skipped');
    expect(fs.statSync(sidecarPath).ino).toBe(statBeforeSkip.ino);

    // Upgrade with prefixChunkDigest writes a new atomic snapshot.
    expect(
      await writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        { dev: 7, ino: 42, size: 1024 },
        existing,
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
        { dev: 7, ino: 42, size: 1024 },
        afterUpgrade,
        { ...upgraded, prefixSha256: undefined },
      ),
    ).toBe('skipped');

    // A stale pending whose snapshotSize is behind existing on disk skips.
    expect(
      await writeSessionPromptTimeSidecarIfFreshAsync(
        sidecarPath,
        { dev: 7, ino: 42, size: 2048 },
        afterUpgrade,
        { ...base, snapshotSize: 512 },
      ),
    ).toBe('skipped');
  });
});
