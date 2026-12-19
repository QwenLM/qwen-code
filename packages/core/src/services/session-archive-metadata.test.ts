/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import lockfile from 'proper-lockfile';
import {
  ARCHIVE_METADATA_COMPACT_MAX_BYTES,
  ARCHIVE_METADATA_COMPACT_MIN_LINES,
  ARCHIVE_METADATA_FILENAME,
  ARCHIVE_METADATA_MAX_READ_BYTES,
  archiveMetadataGenerationPath,
  archiveMetadataPath,
  clearSessionArchived,
  isArchiveMetadataFilename,
  parseArchiveMetadataContent,
  readArchiveMetadataMap,
  recordSessionArchived,
} from './session-archive-metadata.js';
import { SessionService } from './sessionService.js';

function makeUuid(suffix: string): string {
  return `11111111-2222-4333-8444-${suffix.padStart(12, '0')}`;
}

function writeMinimalTranscript(
  filePath: string,
  sessionId: string,
  cwd: string,
  timestamp = '2026-10-01T00:00:00.000Z',
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const record = {
    uuid: 'rec-1',
    parentUuid: null,
    sessionId,
    timestamp,
    type: 'user',
    cwd,
    version: '0.29.0',
    message: { role: 'user', parts: [{ text: `Prompt for ${sessionId}` }] },
  };
  fs.writeFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
}

function writeOversizedLedgerWithLiveRecordOutsideWindow(
  archiveDir: string,
  liveId: string,
  liveTs: string,
): string {
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.writeFileSync(path.join(archiveDir, `${liveId}.jsonl`), '{}\n', 'utf8');
  const lines = [
    JSON.stringify({
      v: 1,
      op: 'archive',
      sessionId: liveId,
      archivedAt: liveTs,
    }),
  ];
  // Tombstones for sessions whose transcripts are already gone push the live
  // record above out of the bounded tail window without adding live entries.
  let bytes = Buffer.byteLength(`${lines[0]}\n`, 'utf8');
  for (
    let filler = 0;
    bytes <= ARCHIVE_METADATA_MAX_READ_BYTES + 4096;
    filler++
  ) {
    const line = `${JSON.stringify({
      v: 1,
      op: 'clear',
      sessionId: `filler-${filler}`,
    })}\n`;
    bytes += Buffer.byteLength(line, 'utf8');
    lines.push(line.slice(0, -1));
  }
  const ledgerPath = archiveMetadataPath(archiveDir);
  fs.writeFileSync(ledgerPath, `${lines.join('\n')}\n`, 'utf8');
  return ledgerPath;
}

function readFullLedgerEntries(ledgerPath: string): Map<string, string> {
  return parseArchiveMetadataContent(fs.readFileSync(ledgerPath, 'utf8'))
    .entries;
}

describe('session-archive-metadata', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-meta-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('records, reads, normalizes case-insensitive IDs, and clears entries', async () => {
    const archiveDir = path.join(tmpDir, 'archive');
    const upperId = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';
    const lowerId = upperId.toLowerCase();

    expect(await readArchiveMetadataMap(archiveDir)).toEqual(new Map());

    await recordSessionArchived(archiveDir, upperId, {
      archivedAt: '2026-11-25T03:00:00.000Z',
    });

    const ledgerPath = archiveMetadataPath(archiveDir);
    expect(fs.existsSync(ledgerPath)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(ledgerPath).mode & 0o777).toBe(0o600);
    }

    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.get(lowerId)).toBe('2026-11-25T03:00:00.000Z');

    await recordSessionArchived(archiveDir, lowerId, {
      archivedAt: '2026-11-26T00:00:00.000Z',
      preserveExisting: true,
    });
    expect((await readArchiveMetadataMap(archiveDir)).get(lowerId)).toBe(
      '2026-11-25T03:00:00.000Z',
    );

    await clearSessionArchived(archiveDir, upperId);
    expect((await readArchiveMetadataMap(archiveDir)).has(lowerId)).toBe(false);
  });

  it('is a zero-I/O no-op when clearing against a missing ledger', async () => {
    const archiveDir = path.join(tmpDir, 'nonexistent-archive');
    await clearSessionArchived(archiveDir, makeUuid('1'));
    expect(fs.existsSync(archiveDir)).toBe(false);
  });

  it('isolates malformed and truncated JSONL lines on read', () => {
    const id1 = makeUuid('1');
    const id2 = makeUuid('2');
    const raw = [
      JSON.stringify({
        v: 1,
        op: 'archive',
        sessionId: id1,
        archivedAt: '2026-11-20T01:00:00.000Z',
      }),
      '{corrupt json line',
      JSON.stringify({
        v: 1,
        op: 'archive',
        sessionId: id2,
        archivedAt: 'not-a-timestamp',
      }),
      JSON.stringify({
        v: 2,
        op: 'archive',
        sessionId: id2,
        archivedAt: '2026-11-21T01:00:00.000Z',
      }),
      JSON.stringify({
        v: 1,
        op: 'archive',
        sessionId: id2,
        archivedAt: '2026-11-22T01:00:00.000Z',
      }),
      '{"v":1,"op":"archive","sessionId":"truncated',
    ].join('\n');

    const { entries, totalLines } = parseArchiveMetadataContent(raw);
    expect(totalLines).toBe(6);
    expect(entries.get(id1)).toBe('2026-11-20T01:00:00.000Z');
    expect(entries.get(id2)).toBe('2026-11-22T01:00:00.000Z');
  });

  it('starts a fresh record boundary when appending after an unterminated line', async () => {
    const archiveDir = path.join(tmpDir, 'archive');
    fs.mkdirSync(archiveDir, { recursive: true });
    const keptId = makeUuid('3');
    const newId = makeUuid('4');
    const ledgerPath = archiveMetadataPath(archiveDir);
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify({
        v: 1,
        op: 'archive',
        sessionId: keptId,
        archivedAt: '2026-11-20T01:00:00.000Z',
      })}\n{"v":1,"op":"archive","sessionId":"trunc`,
      'utf8',
    );

    await recordSessionArchived(archiveDir, newId, {
      archivedAt: '2026-11-25T01:00:00.000Z',
    });

    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.get(newId)).toBe('2026-11-25T01:00:00.000Z');
    expect(map.get(keptId)).toBe('2026-11-20T01:00:00.000Z');
  });

  it('reads every live timestamp across chunk boundaries in an ID-sorted ledger', async () => {
    const archivedAt = '2026-11-25T10:00:00.000Z';
    const rows = Array.from({ length: 40000 }, (_, index) =>
      JSON.stringify({
        v: 1,
        op: 'archive',
        sessionId: makeUuid(String(index)),
        archivedAt,
      }),
    );
    const ledger = rows.join('\n');
    expect(Buffer.byteLength(ledger)).toBeGreaterThan(
      ARCHIVE_METADATA_MAX_READ_BYTES,
    );
    fs.writeFileSync(archiveMetadataPath(tmpDir), ledger);
    const entries = await readArchiveMetadataMap(tmpDir);
    expect(entries.size).toBe(rows.length);
    expect(entries.get(makeUuid('0'))).toBe(archivedAt);
    expect(entries.get(makeUuid('39999'))).toBe(archivedAt);
  });

  it('refuses to append after a peer replaces the lock before the next heartbeat', async () => {
    const ledger = archiveMetadataPath(tmpDir);
    const lock = ledger + '.lock';
    const oldLock = lock + '.old';
    let checks = 0;
    await expect(
      recordSessionArchived(tmpDir, makeUuid('1'), {
        assertCanCommit() {
          if (++checks !== 2) return;
          fs.renameSync(lock, oldLock);
          fs.mkdirSync(lock);
        },
      }),
    ).rejects.toThrow('Archive ledger lock lost');
    expect(fs.existsSync(ledger)).toBe(false);
    expect(fs.existsSync(lock)).toBe(true);
  });

  it('does not replace a peer write when the ledger lock is lost during compaction', async () => {
    const id = makeUuid('1');
    const ledger = archiveMetadataPath(tmpDir);
    fs.writeFileSync(
      ledger,
      'bad\n'.repeat(ARCHIVE_METADATA_COMPACT_MIN_LINES),
    );
    const lock = vi.spyOn(lockfile, 'lock');
    const peer = JSON.stringify({
      v: 1,
      op: 'archive',
      sessionId: makeUuid('2'),
      archivedAt: '2026-11-25T10:00:00.000Z',
    });
    try {
      let checks = 0;
      await expect(
        recordSessionArchived(tmpDir, id, {
          assertCanCommit() {
            if (++checks !== 3) return;
            fs.writeFileSync(ledger, peer);
            lock.mock.calls[0][1]?.onCompromised?.(new Error('lock lost'));
          },
        }),
      ).rejects.toThrow('lock lost');
      expect(fs.readFileSync(ledger, 'utf8')).toBe(peer);
    } finally {
      lock.mockRestore();
    }
  });

  it('keeps live records older than the read window when compacting an oversized ledger', async () => {
    const archiveDir = path.join(tmpDir, 'archive');
    fs.mkdirSync(archiveDir, { recursive: true });
    const oldestId = makeUuid('5');
    const newestId = makeUuid('6');
    for (const id of [oldestId, newestId]) {
      fs.writeFileSync(path.join(archiveDir, `${id}.jsonl`), '{}\n', 'utf8');
    }
    const oldestTs = '2026-01-01T00:00:00.000Z';
    const lines = [
      JSON.stringify({
        v: 1,
        op: 'archive',
        sessionId: oldestId,
        archivedAt: oldestTs,
      }),
    ];
    // Tombstones for sessions whose transcripts are already gone grow the
    // ledger past the bounded read window without adding live entries.
    let bytes = Buffer.byteLength(`${lines[0]}\n`, 'utf8');
    for (
      let filler = 0;
      bytes <= ARCHIVE_METADATA_MAX_READ_BYTES + 4096;
      filler++
    ) {
      const line = `${JSON.stringify({
        v: 1,
        op: 'clear',
        sessionId: `filler-${filler}`,
      })}\n`;
      bytes += Buffer.byteLength(line, 'utf8');
      lines.push(line.slice(0, -1));
    }
    const ledgerPath = archiveMetadataPath(archiveDir);
    fs.writeFileSync(ledgerPath, `${lines.join('\n')}\n`, 'utf8');
    expect(fs.statSync(ledgerPath).size).toBeGreaterThan(
      ARCHIVE_METADATA_MAX_READ_BYTES,
    );

    await recordSessionArchived(archiveDir, newestId, {
      archivedAt: '2026-11-25T10:00:00.000Z',
    });

    // Compaction ran into a new generation file (total ledger size shrank back
    // inside the window) and was lossless: the record outside the tail window survived.
    const compactedPath = archiveMetadataGenerationPath(archiveDir, 1);
    expect(fs.existsSync(ledgerPath)).toBe(false);
    expect(fs.existsSync(compactedPath)).toBe(true);
    expect(fs.statSync(compactedPath).size).toBeLessThan(
      ARCHIVE_METADATA_MAX_READ_BYTES,
    );
    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.get(newestId)).toBe('2026-11-25T10:00:00.000Z');
    expect(map.get(oldestId)).toBe(oldestTs);
  });

  it('preserves a timestamp outside the read window when repairing an archive conflict', async () => {
    const archiveDir = path.join(tmpDir, 'archive-preserve');
    const id = makeUuid('7');
    const originalTs = '2026-01-01T00:00:00.000Z';
    const ledgerPath = writeOversizedLedgerWithLiveRecordOutsideWindow(
      archiveDir,
      id,
      originalTs,
    );

    await recordSessionArchived(archiveDir, id, {
      archivedAt: '2026-11-25T10:00:00.000Z',
      preserveExisting: true,
    });

    expect(readFullLedgerEntries(ledgerPath).get(id)).toBe(originalTs);
  });

  it('clears a timestamp outside the read window on unarchive', async () => {
    const archiveDir = path.join(tmpDir, 'archive-clear');
    const id = makeUuid('8');
    writeOversizedLedgerWithLiveRecordOutsideWindow(
      archiveDir,
      id,
      '2026-01-01T00:00:00.000Z',
    );

    await clearSessionArchived(archiveDir, id);

    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.has(id)).toBe(false);
    expect(fs.existsSync(archiveMetadataGenerationPath(archiveDir, 1))).toBe(
      true,
    );
  });

  it('lazily compacts cleared and orphaned entries into a new generation while keeping live archives', async () => {
    const archiveDir = path.join(tmpDir, 'archive');
    fs.mkdirSync(archiveDir, { recursive: true });
    const liveId = makeUuid('1');
    const orphanId = makeUuid('2');
    fs.writeFileSync(path.join(archiveDir, `${liveId}.jsonl`), '{}\n', 'utf8');

    const lines: string[] = [];
    lines.push(
      JSON.stringify({
        v: 1,
        op: 'archive',
        sessionId: orphanId,
        archivedAt: '2026-11-01T00:00:00.000Z',
      }),
    );
    for (let i = 0; i < ARCHIVE_METADATA_COMPACT_MIN_LINES; i++) {
      lines.push(
        JSON.stringify({
          v: 1,
          op: i % 2 === 0 ? 'archive' : 'clear',
          sessionId: makeUuid(String(100 + Math.floor(i / 2))),
          ...(i % 2 === 0 ? { archivedAt: '2026-11-02T00:00:00.000Z' } : {}),
        }),
      );
    }
    const ledgerPath = archiveMetadataPath(archiveDir);
    fs.writeFileSync(ledgerPath, `${lines.join('\n')}\n`, 'utf8');

    await recordSessionArchived(archiveDir, liveId, {
      archivedAt: '2026-11-25T10:00:00.000Z',
    });

    const compactedPath = archiveMetadataGenerationPath(archiveDir, 1);
    expect(fs.existsSync(ledgerPath)).toBe(false);
    const compactedRaw = fs
      .readFileSync(compactedPath, 'utf8')
      .trim()
      .split('\n');
    expect(compactedRaw).toHaveLength(3);
    expect(JSON.parse(compactedRaw[0]!)).toEqual({ v: 1, op: 'snapshot' });
    expect(JSON.parse(compactedRaw[2]!)).toEqual({ v: 1, op: 'snapshot-end' });
    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.get(liveId)).toBe('2026-11-25T10:00:00.000Z');
    expect(map.has(orphanId)).toBe(false);

    // Clearing after compaction targets the active generation file.
    await clearSessionArchived(archiveDir, liveId);
    expect((await readArchiveMetadataMap(archiveDir)).has(liveId)).toBe(false);
  });

  it('skips size-based compaction until enough dead lines accumulate', async () => {
    const archiveDir = path.join(tmpDir, 'archive-all-live');
    fs.mkdirSync(archiveDir, { recursive: true });
    const archivedAt = '2026-11-20T00:00:00.000Z';
    const lines: string[] = [];
    let bytes = 0;
    let count = 0;
    while (bytes <= ARCHIVE_METADATA_COMPACT_MAX_BYTES + 4096) {
      const line = JSON.stringify({
        v: 1,
        op: 'archive',
        sessionId: makeUuid(String(count++)),
        archivedAt,
      });
      lines.push(line);
      bytes += Buffer.byteLength(`${line}\n`, 'utf8');
    }
    const ledgerPath = archiveMetadataPath(archiveDir);
    fs.writeFileSync(ledgerPath, `${lines.join('\n')}\n`, 'utf8');

    // No transcript files exist in archiveDir, so compaction would drop every
    // entry. Leaving all entries intact proves the append did not compact.
    const newId = makeUuid('999999');
    await recordSessionArchived(archiveDir, newId, {
      archivedAt: '2026-11-25T10:00:00.000Z',
    });

    const entries = await readArchiveMetadataMap(archiveDir);
    expect(entries.size).toBe(count + 1);
    expect(entries.get(newId)).toBe('2026-11-25T10:00:00.000Z');

    // Once at least ARCHIVE_METADATA_COMPACT_MIN_LINES dead lines accumulate
    // on top of the 256 KiB threshold, compaction runs and reclaims them.
    const keptId = makeUuid('888888');
    fs.writeFileSync(path.join(archiveDir, `${keptId}.jsonl`), '{}\n', 'utf8');
    const deadLines = Array.from(
      { length: ARCHIVE_METADATA_COMPACT_MIN_LINES },
      (_, i) =>
        JSON.stringify({
          v: 1,
          op: 'clear',
          sessionId: makeUuid(String(500000 + i)),
        }),
    );
    fs.appendFileSync(ledgerPath, `${deadLines.join('\n')}\n`, 'utf8');

    await recordSessionArchived(archiveDir, keptId, {
      archivedAt: '2026-11-26T10:00:00.000Z',
    });

    const compactedPath = archiveMetadataGenerationPath(archiveDir, 1);
    expect(fs.existsSync(ledgerPath)).toBe(false);
    const compactedLines = fs
      .readFileSync(compactedPath, 'utf8')
      .trim()
      .split('\n');
    expect(compactedLines).toHaveLength(3);
    const compacted = await readArchiveMetadataMap(archiveDir);
    expect(compacted.size).toBe(1);
    expect(compacted.get(keptId)).toBe('2026-11-26T10:00:00.000Z');
  });

  it('preserves a peer write and fails the stalled holder with EEXIST when link() stalls past stale-lock takeover', async () => {
    const archiveDir = path.join(tmpDir, 'archive-stall-link');
    fs.mkdirSync(archiveDir, { recursive: true });
    // Symlink gives the simulated second process a distinct in-process queue
    // key while sharing the exact same realpath lock directory and ledger dir.
    const peerDir = path.join(tmpDir, 'archive-stall-link-peer');
    fs.symlinkSync(archiveDir, peerDir, 'dir');

    const holderId = makeUuid('1001');
    const peerId = makeUuid('1002');
    for (const id of [holderId, peerId]) {
      fs.writeFileSync(path.join(archiveDir, `${id}.jsonl`), '{}\n', 'utf8');
    }
    // 85 live entries + 173 dead lines = 258 lines:
    // - Holder A brings totals to 259 > 86 * 3 (258), triggering compaction.
    // - Peer B brings totals to 260 <= 87 * 3 (261), leaving gen 1 in place so
    //   Holder A's resumed link() hits EEXIST directly.
    const seedLines: string[] = [];
    for (let i = 0; i < 85; i++) {
      seedLines.push(
        JSON.stringify({
          v: 1,
          op: 'archive',
          sessionId: makeUuid(String(5000 + i)),
          archivedAt: '2026-11-20T00:00:00.000Z',
        }),
      );
    }
    for (let i = 0; i < 173; i++) {
      seedLines.push('bad');
    }
    fs.writeFileSync(
      archiveMetadataPath(archiveDir),
      `${seedLines.join('\n')}\n`,
      'utf8',
    );

    const realLink = fs.promises.link.bind(fs.promises);
    let signalLinkEntered!: () => void;
    const linkEntered = new Promise<void>((resolve) => {
      signalLinkEntered = resolve;
    });
    let releaseLink!: () => void;
    const linkGate = new Promise<void>((resolve) => {
      releaseLink = resolve;
    });
    let intercepted = false;
    const linkSpy = vi
      .spyOn(fs.promises, 'link')
      .mockImplementation(async (existingPath, newPath) => {
        if (!intercepted) {
          intercepted = true;
          signalLinkEntered();
          await linkGate;
        }
        return realLink(existingPath, newPath);
      });

    try {
      const holderPromise = recordSessionArchived(archiveDir, holderId, {
        archivedAt: '2026-11-25T10:00:00.000Z',
      });
      await linkEntered;

      // Age the lock past the 5 s stale window so the peer performs a real
      // proper-lockfile stale takeover while the holder is stalled inside link.
      const lockDir = `${archiveMetadataPath(archiveDir)}.lock`;
      const staleDate = new Date(Date.now() - 10_000);
      fs.utimesSync(lockDir, staleDate, staleDate);

      await recordSessionArchived(peerDir, peerId, {
        archivedAt: '2026-11-25T10:05:00.000Z',
      });
      expect(fs.existsSync(archiveMetadataGenerationPath(archiveDir, 1))).toBe(
        true,
      );
      expect(fs.existsSync(archiveMetadataGenerationPath(archiveDir, 2))).toBe(
        false,
      );

      releaseLink();
      await expect(holderPromise).rejects.toThrow('Archive ledger lock lost');

      const map = await readArchiveMetadataMap(archiveDir);
      expect(map.get(peerId)).toBe('2026-11-25T10:05:00.000Z');
      expect(map.get(holderId)).toBe('2026-11-25T10:00:00.000Z');
    } finally {
      releaseLink();
      linkSpy.mockRestore();
    }
  });

  it('keeps peer state intact even if a peer compacts past the stalled holder generation before link() resumes', async () => {
    const archiveDir = path.join(tmpDir, 'archive-stall-past-gen');
    fs.mkdirSync(archiveDir, { recursive: true });
    const peerDir = path.join(tmpDir, 'archive-stall-past-gen-peer');
    fs.symlinkSync(archiveDir, peerDir, 'dir');

    const holderId = makeUuid('2001');
    const peerId = makeUuid('2002');
    for (const id of [holderId, peerId]) {
      fs.writeFileSync(path.join(archiveDir, `${id}.jsonl`), '{}\n', 'utf8');
    }
    fs.writeFileSync(
      archiveMetadataPath(archiveDir),
      'bad\n'.repeat(ARCHIVE_METADATA_COMPACT_MIN_LINES),
      'utf8',
    );

    const realLink = fs.promises.link.bind(fs.promises);
    let signalLinkEntered!: () => void;
    const linkEntered = new Promise<void>((resolve) => {
      signalLinkEntered = resolve;
    });
    let releaseLink!: () => void;
    const linkGate = new Promise<void>((resolve) => {
      releaseLink = resolve;
    });
    let intercepted = false;
    const linkSpy = vi
      .spyOn(fs.promises, 'link')
      .mockImplementation(async (existingPath, newPath) => {
        if (!intercepted) {
          intercepted = true;
          signalLinkEntered();
          await linkGate;
        }
        return realLink(existingPath, newPath);
      });

    try {
      const holderPromise = recordSessionArchived(archiveDir, holderId, {
        archivedAt: '2026-11-25T10:00:00.000Z',
      });
      await linkEntered;

      const lockDir = `${archiveMetadataPath(archiveDir)}.lock`;
      const staleDate = new Date(Date.now() - 10_000);
      fs.utimesSync(lockDir, staleDate, staleDate);

      // Peer takes over stale lock (sealing gen 1), records peerId, compacts to
      // gen 2 (removing gen 0 & gen 1), and clears holderId before holder resumes.
      await recordSessionArchived(peerDir, peerId, {
        archivedAt: '2026-11-25T10:05:00.000Z',
      });
      await clearSessionArchived(peerDir, holderId);

      // Holder's resumed link() can recreate gen 1, but post-commit verification
      // rejects and gen 2's snapshot completely supersedes the stale gen 1 file.
      releaseLink();
      await expect(holderPromise).rejects.toThrow('Archive ledger lock lost');

      const map = await readArchiveMetadataMap(archiveDir);
      expect(map.get(peerId)).toBe('2026-11-25T10:05:00.000Z');
      expect(map.has(holderId)).toBe(false);
    } finally {
      releaseLink();
      linkSpy.mockRestore();
    }
  });

  it('ignores an incomplete snapshot missing snapshot-end and recognizes generation filenames', async () => {
    const archiveDir = path.join(tmpDir, 'archive-partial-snap');
    fs.mkdirSync(archiveDir, { recursive: true });
    const id = makeUuid('3001');
    fs.writeFileSync(
      archiveMetadataPath(archiveDir),
      `${JSON.stringify({
        v: 1,
        op: 'archive',
        sessionId: id,
        archivedAt: '2026-11-25T09:00:00.000Z',
      })}\n`,
      'utf8',
    );
    fs.writeFileSync(
      archiveMetadataGenerationPath(archiveDir, 1),
      `${JSON.stringify({ v: 1, op: 'snapshot' })}\n`,
      'utf8',
    );

    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.get(id)).toBe('2026-11-25T09:00:00.000Z');

    // Subsequent appends after an unclosed snapshot must still be visible.
    const nextId = makeUuid('3002');
    await recordSessionArchived(archiveDir, nextId, {
      archivedAt: '2026-11-25T09:30:00.000Z',
    });
    const afterAppend = await readArchiveMetadataMap(archiveDir);
    expect(afterAppend.get(id)).toBe('2026-11-25T09:00:00.000Z');
    expect(afterAppend.get(nextId)).toBe('2026-11-25T09:30:00.000Z');

    expect(isArchiveMetadataFilename(ARCHIVE_METADATA_FILENAME)).toBe(true);
    expect(isArchiveMetadataFilename('archive-meta.gen-0000000001.jsonl')).toBe(
      true,
    );
    expect(isArchiveMetadataFilename('archive-meta.gen-0000000000.jsonl')).toBe(
      false,
    );
    expect(isArchiveMetadataFilename('archive-meta.jsonl.lock')).toBe(false);
    expect(isArchiveMetadataFilename(`${id}.jsonl`)).toBe(false);
  });

  it('recovers a fresh lock left behind by a crashed holder after the stale timeout', async () => {
    const archiveDir = path.join(tmpDir, 'archive-stale-lock');
    fs.mkdirSync(archiveDir, { recursive: true });
    const lockDir = `${archiveMetadataPath(archiveDir)}.lock`;
    fs.mkdirSync(lockDir);
    const id = makeUuid('42');
    await recordSessionArchived(archiveDir, id, {
      archivedAt: '2026-11-25T10:00:00.000Z',
    });
    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.get(id)).toBe('2026-11-25T10:00:00.000Z');
  }, 15_000);

  it('queues clearSessionArchived behind an in-flight first recordSessionArchived', async () => {
    const archiveDir = path.join(tmpDir, 'archive-race-clear');
    fs.mkdirSync(archiveDir, { recursive: true });
    const id = makeUuid('43');
    const recordPromise = recordSessionArchived(archiveDir, id, {
      archivedAt: '2026-11-25T10:00:00.000Z',
    });
    const clearPromise = clearSessionArchived(archiveDir, id);
    await Promise.all([recordPromise, clearPromise]);
    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.has(id)).toBe(false);
  });

  it('enforces assertCanCommit before mutating the ledger', async () => {
    const archiveDir = path.join(tmpDir, 'archive');
    const id = makeUuid('9');
    await expect(
      recordSessionArchived(archiveDir, id, {
        archivedAt: '2026-11-25T00:00:00.000Z',
        assertCanCommit: () => {
          throw new Error('writer fenced');
        },
      }),
    ).rejects.toThrow('writer fenced');
    expect(fs.existsSync(archiveMetadataPath(archiveDir))).toBe(false);
  });
});

describe('SessionService archivedAt lifecycle', () => {
  let runtimeBaseDir: string;
  let workspaceCwd: string;
  let service: SessionService;

  beforeEach(() => {
    runtimeBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-arch-rt-'));
    workspaceCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'session-arch-ws-'));
    service = new SessionService(workspaceCwd, { runtimeBaseDir });
  });

  afterEach(() => {
    fs.rmSync(runtimeBaseDir, { recursive: true, force: true });
    fs.rmSync(workspaceCwd, { recursive: true, force: true });
  });

  it('persists archivedAt on archive, preserves it on alreadyArchived, and leaves legacy archives undefined', async () => {
    const newId = makeUuid('10');
    const legacyId = makeUuid('11');
    const activeChatsDir = service.getChatsDirForArchiveState('active');
    const archiveChatsDir = service.getChatsDirForArchiveState('archived');

    const activePath = path.join(activeChatsDir, `${newId}.jsonl`);
    writeMinimalTranscript(activePath, newId, workspaceCwd);
    const oldMtime = new Date('2026-10-01T12:00:00.000Z');
    fs.utimesSync(activePath, oldMtime, oldMtime);

    const legacyPath = path.join(archiveChatsDir, `${legacyId}.jsonl`);
    writeMinimalTranscript(legacyPath, legacyId, workspaceCwd);

    const archiveResult = await service.archiveSessions([newId]);
    expect(archiveResult.archived).toEqual([newId]);

    const listed = await service.listSessions({
      archiveState: 'archived',
      size: 10,
    });
    const newItem = listed.items.find((item) => item.sessionId === newId);
    const legacyItem = listed.items.find((item) => item.sessionId === legacyId);
    expect(newItem?.archivedAt).toBeDefined();
    expect(newItem?.archivedAt).not.toBe(oldMtime.toISOString());
    expect(legacyItem).toBeDefined();
    expect(legacyItem?.archivedAt).toBeUndefined();

    const fetched = await service.getSessionListItem(newId, 'archived');
    expect(fetched?.archivedAt).toBe(newItem?.archivedAt);

    const catalogItem = await service.readCatalogSessionItem(newId, 'archived');
    expect(catalogItem?.archivedAt).toBe(newItem?.archivedAt);

    // Re-archiving an alreadyArchived session must preserve its original archivedAt.
    const originalArchivedAt = newItem!.archivedAt!;
    const secondArchive = await service.archiveSessions([newId]);
    expect(secondArchive.alreadyArchived).toEqual([newId]);
    const afterSecond = await service.getSessionListItem(newId, 'archived');
    expect(afterSecond?.archivedAt).toBe(originalArchivedAt);
  });

  it('repairs archive conflicts without overwriting existing archivedAt and records one when absent', async () => {
    const withExistingId = makeUuid('20');
    const withoutExistingId = makeUuid('21');
    const activeChatsDir = service.getChatsDirForArchiveState('active');
    const archiveChatsDir = service.getChatsDirForArchiveState('archived');

    for (const id of [withExistingId, withoutExistingId]) {
      writeMinimalTranscript(
        path.join(activeChatsDir, `${id}.jsonl`),
        id,
        workspaceCwd,
      );
      writeMinimalTranscript(
        path.join(archiveChatsDir, `${id}.jsonl`),
        id,
        workspaceCwd,
      );
    }

    const existingTs = '2026-11-10T08:00:00.000Z';
    await recordSessionArchived(archiveChatsDir, withExistingId, {
      archivedAt: existingTs,
    });

    const result = await service.archiveSessions(
      [withExistingId, withoutExistingId],
      { resolveConflicts: true },
    );
    expect(result.resolvedConflicts).toEqual([
      withExistingId,
      withoutExistingId,
    ]);

    const map = await readArchiveMetadataMap(archiveChatsDir);
    expect(map.get(withExistingId)).toBe(existingTs);
    expect(map.get(withoutExistingId)).toBeDefined();
  });

  it('clears archivedAt on unarchive and delete without creating a ledger on active delete', async () => {
    const sessionId = makeUuid('30');
    const activeOnlyId = makeUuid('31');
    const activeChatsDir = service.getChatsDirForArchiveState('active');
    const archiveChatsDir = service.getChatsDirForArchiveState('archived');

    writeMinimalTranscript(
      path.join(activeChatsDir, `${activeOnlyId}.jsonl`),
      activeOnlyId,
      workspaceCwd,
    );
    await service.removeSession(activeOnlyId);
    expect(
      fs.existsSync(path.join(archiveChatsDir, ARCHIVE_METADATA_FILENAME)),
    ).toBe(false);

    writeMinimalTranscript(
      path.join(activeChatsDir, `${sessionId}.jsonl`),
      sessionId,
      workspaceCwd,
    );
    await service.archiveSessions([sessionId]);
    expect((await readArchiveMetadataMap(archiveChatsDir)).has(sessionId)).toBe(
      true,
    );

    const unarchiveResult = await service.unarchiveSessions([sessionId]);
    expect(unarchiveResult.unarchived).toEqual([sessionId]);
    expect((await readArchiveMetadataMap(archiveChatsDir)).has(sessionId)).toBe(
      false,
    );

    // Re-archive and delete permanently via removeSessions.
    await service.archiveSessions([sessionId]);
    expect((await readArchiveMetadataMap(archiveChatsDir)).has(sessionId)).toBe(
      true,
    );

    const removeResult = await service.removeSessions([sessionId]);
    expect(removeResult.removed).toEqual([sessionId]);
    expect((await readArchiveMetadataMap(archiveChatsDir)).has(sessionId)).toBe(
      false,
    );
  });
});
