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
  ARCHIVE_METADATA_COMPACT_MIN_LINES,
  ARCHIVE_METADATA_FILENAME,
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
