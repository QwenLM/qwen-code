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
  archiveMetadataPath,
  clearSessionArchived,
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

    // Compaction ran (the ledger shrank back inside the window) and was
    // lossless: the record that fell outside the tail window survived.
    expect(fs.statSync(ledgerPath).size).toBeLessThan(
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
    const ledgerPath = writeOversizedLedgerWithLiveRecordOutsideWindow(
      archiveDir,
      id,
      '2026-01-01T00:00:00.000Z',
    );

    await clearSessionArchived(archiveDir, id);

    expect(readFullLedgerEntries(ledgerPath).has(id)).toBe(false);
  });

  it('lazily compacts cleared and orphaned entries while keeping live archives', async () => {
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

    const compactedRaw = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n');
    expect(compactedRaw).toHaveLength(1);
    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.get(liveId)).toBe('2026-11-25T10:00:00.000Z');
    expect(map.has(orphanId)).toBe(false);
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

    const compactedLines = fs
      .readFileSync(ledgerPath, 'utf8')
      .trim()
      .split('\n');
    expect(compactedLines).toHaveLength(1);
    const compacted = await readArchiveMetadataMap(archiveDir);
    expect(compacted.size).toBe(1);
    expect(compacted.get(keptId)).toBe('2026-11-26T10:00:00.000Z');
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
