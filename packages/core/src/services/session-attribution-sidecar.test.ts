/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const openNoFollowControl = vi.hoisted(() => ({
  failNextClose: false,
}));

vi.mock('../utils/no-follow-open.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/no-follow-open.js')>();
  return {
    ...actual,
    openNoFollow: async (...args: Parameters<typeof actual.openNoFollow>) => {
      const handle = await actual.openNoFollow(...args);
      if (!openNoFollowControl.failNextClose) {
        return handle;
      }
      openNoFollowControl.failNextClose = false;
      const realClose = handle.close.bind(handle);
      handle.close = async () => {
        await realClose();
        throw new Error('EIO on close');
      };
      return handle;
    },
  };
});
import { Storage } from '../config/storage.js';
import type { AttributionSnapshot } from './commitAttribution.js';
import type { ChatRecord } from './chatRecordingService.js';
import {
  MAX_ATTRIBUTION_SIDECAR_BYTES,
  copyForkAttributionSidecar,
  extractLastLegacyAttributionSnapshot,
  moveSessionAttributionSidecar,
  readSessionAttributionSidecarAsync,
  removeSessionAttributionSidecar,
  resolveRestoredAttributionSnapshot,
  sessionAttributionSidecarPath,
  writeFencedSessionAttributionSidecar,
  writeSessionAttributionSidecarAsync,
} from './session-attribution-sidecar.js';
import { SessionService } from './sessionService.js';
import { SessionTranscriptReader } from './session-transcript-reader.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440101';
const FORK_ID = '550e8400-e29b-41d4-a716-446655440102';
const HISTORICAL_FORK_ID = '550e8400-e29b-41d4-a716-446655440103';

function makeSnapshot(
  promptCount: number,
  files: string[] = [`/repo/file-${promptCount}.ts`],
): AttributionSnapshot {
  const fileStates: AttributionSnapshot['fileStates'] = {};
  for (const file of files) {
    fileStates[file] = {
      aiContribution: (promptCount + 1) * 40,
      aiCreated: false,
      contentHash: `hash-${promptCount}`,
    };
  }
  return {
    type: 'attribution-snapshot',
    version: 1,
    surface: 'cli',
    fileStates,
    promptCount,
    promptCountAtLastCommit: 0,
  };
}

function makeChatRecord(
  uuid: string,
  parentUuid: string | null,
  cwd: string,
  overrides: Partial<ChatRecord> = {},
): ChatRecord {
  return {
    uuid,
    parentUuid,
    sessionId: SESSION_ID,
    timestamp: '2026-12-12T00:00:00.000Z',
    type: 'user',
    cwd,
    version: '1.0.0',
    message: { role: 'user', parts: [{ text: `msg-${uuid}` }] },
    ...overrides,
  };
}

describe('session-attribution-sidecar', () => {
  let root: string;
  let runtimeBaseDir: string;
  let chatsDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-attr-sidecar-'));
    runtimeBaseDir = path.join(root, '.qwen');
    chatsDir = path.join(
      new Storage(root, runtimeBaseDir).getProjectDir(),
      'chats',
    );
  });

  afterEach(() => {
    openNoFollowControl.failNextClose = false;
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('read, write, move, remove, and hardening', () => {
    it('round-trips compact single-line JSON with 0o600 permissions', async () => {
      const filePath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      const snapshot = makeSnapshot(3, ['/repo/a.ts', '/repo/b.ts']);

      await writeSessionAttributionSidecarAsync(filePath, snapshot);

      const raw = fs.readFileSync(filePath, 'utf8');
      expect(raw.endsWith('\n')).toBe(true);
      expect(raw.trim().includes('\n')).toBe(false);
      if (process.platform !== 'win32') {
        expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
      }
      const loaded = await readSessionAttributionSidecarAsync(filePath);
      expect(loaded?.version).toBe(1);
      expect(loaded?.snapshot).toEqual(snapshot);
    });

    it('replaces a pre-placed symlink on write without modifying its target', async () => {
      fs.mkdirSync(chatsDir, { recursive: true });
      const target = path.join(root, 'outside.txt');
      fs.writeFileSync(target, 'do-not-overwrite', 'utf8');
      const filePath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      fs.symlinkSync(target, filePath);

      await writeSessionAttributionSidecarAsync(filePath, makeSnapshot(1));

      expect(fs.lstatSync(filePath).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(target, 'utf8')).toBe('do-not-overwrite');
      expect(
        (await readSessionAttributionSidecarAsync(filePath))?.snapshot
          .promptCount,
      ).toBe(1);
    });

    it('rejects symlinks, directories, malformed payloads, and wrong schema on read', async () => {
      fs.mkdirSync(chatsDir, { recursive: true });
      const realFile = path.join(root, 'real.json');
      await writeSessionAttributionSidecarAsync(realFile, makeSnapshot(2));
      const linkPath = path.join(chatsDir, 'link.attribution.json');
      fs.symlinkSync(realFile, linkPath);

      expect(
        await readSessionAttributionSidecarAsync(linkPath),
      ).toBeUndefined();

      const dirPath = path.join(chatsDir, 'dir.attribution.json');
      fs.mkdirSync(dirPath);
      expect(await readSessionAttributionSidecarAsync(dirPath)).toBeUndefined();

      const badCases = [
        '{not json',
        JSON.stringify({
          version: 2,
          updatedAt: '',
          snapshot: makeSnapshot(1),
        }),
        JSON.stringify({
          version: 1,
          updatedAt: '',
          snapshot: { type: 'other' },
        }),
        JSON.stringify({ version: 1, updatedAt: '', snapshot: [] }),
        'null',
      ];
      for (const [idx, raw] of badCases.entries()) {
        const p = path.join(chatsDir, `bad-${idx}.attribution.json`);
        fs.writeFileSync(p, raw, 'utf8');
        expect(await readSessionAttributionSidecarAsync(p)).toBeUndefined();
      }
    });

    it('rejects a writer-fed FIFO via the regular-file fstat check', async () => {
      if (process.platform === 'win32') return;
      fs.mkdirSync(chatsDir, { recursive: true });
      const fifoPath = path.join(chatsDir, 'fifo.attribution.json');
      execFileSync('mkfifo', [fifoPath]);
      // Open both ends non-blocking so opening the FIFO succeeds and fstat.isFile() bears load.
      const keepaliveFd = fs.openSync(
        fifoPath,
        fs.constants.O_RDWR | fs.constants.O_NONBLOCK,
      );
      try {
        expect(
          await readSessionAttributionSidecarAsync(fifoPath),
        ).toBeUndefined();
      } finally {
        fs.closeSync(keepaliveFd);
      }
    });

    it('rejects a FIFO whose buffered payload reads to EOF, so only the regular-file check can reject it', async () => {
      if (process.platform === 'win32') return;
      fs.mkdirSync(chatsDir, { recursive: true });
      const fifoPath = path.join(chatsDir, 'fed-fifo.attribution.json');
      execFileSync('mkfifo', [fifoPath]);
      // Hold a reader so the writer can open, then close the writer: the bytes
      // stay buffered and the next read returns EOF rather than EAGAIN, so a
      // reader without fstat.isFile() would parse this payload.
      const readerFd = fs.openSync(
        fifoPath,
        fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
      );
      try {
        const writerFd = fs.openSync(
          fifoPath,
          fs.constants.O_WRONLY | fs.constants.O_NONBLOCK,
        );
        try {
          fs.writeSync(
            writerFd,
            `${JSON.stringify({
              version: 1,
              updatedAt: '2026-12-12T00:00:00.000Z',
              snapshot: makeSnapshot(4),
            })}\n`,
          );
        } finally {
          fs.closeSync(writerFd);
        }
        expect(
          await readSessionAttributionSidecarAsync(fifoPath),
        ).toBeUndefined();
      } finally {
        fs.closeSync(readerFd);
      }
    });

    it('keeps the previous sidecar when a snapshot exceeds the byte cap', async () => {
      const filePath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      await writeSessionAttributionSidecarAsync(filePath, makeSnapshot(1));
      const before = fs.readFileSync(filePath, 'utf8');
      const oversized: AttributionSnapshot = {
        ...makeSnapshot(2),
        fileStates: {
          '/repo/huge.ts': {
            aiContribution: 1,
            aiCreated: false,
            contentHash: 'x'.repeat(MAX_ATTRIBUTION_SIDECAR_BYTES),
          },
        },
      };

      await writeSessionAttributionSidecarAsync(filePath, oversized);

      expect(fs.readFileSync(filePath, 'utf8')).toBe(before);
      expect(
        (await readSessionAttributionSidecarAsync(filePath))?.snapshot
          .promptCount,
      ).toBe(1);
    });

    it('enforces the byte cap at the exact boundary on read', async () => {
      const filePath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      const envelope = (pad: number) =>
        `${JSON.stringify({
          version: 1,
          updatedAt: '2026-12-12T00:00:00.000Z',
          snapshot: {
            ...makeSnapshot(1),
            fileStates: {
              '/repo/pad.ts': {
                aiContribution: 1,
                aiCreated: false,
                contentHash: 'x'.repeat(pad),
              },
            },
          },
        })}\n`;
      let pad = MAX_ATTRIBUTION_SIDECAR_BYTES;
      pad -=
        Buffer.byteLength(envelope(pad), 'utf8') -
        MAX_ATTRIBUTION_SIDECAR_BYTES;
      const atCap = envelope(pad);
      expect(Buffer.byteLength(atCap, 'utf8')).toBe(
        MAX_ATTRIBUTION_SIDECAR_BYTES,
      );

      fs.mkdirSync(chatsDir, { recursive: true });
      fs.writeFileSync(filePath, atCap, 'utf8');
      expect(
        (await readSessionAttributionSidecarAsync(filePath))?.snapshot
          .promptCount,
      ).toBe(1);

      // One byte over, still valid JSON: only the size bound can reject it.
      fs.writeFileSync(filePath, envelope(pad + 1), 'utf8');
      expect(
        await readSessionAttributionSidecarAsync(filePath),
      ).toBeUndefined();
    });

    it('reads a sidecar larger than one read chunk back intact', async () => {
      const filePath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      const snapshot: AttributionSnapshot = {
        ...makeSnapshot(2),
        fileStates: {
          '/repo/pad.ts': {
            aiContribution: 1,
            aiCreated: false,
            contentHash: 'x'.repeat(600 * 1024),
          },
        },
      };
      await writeSessionAttributionSidecarAsync(filePath, snapshot);
      expect(fs.statSync(filePath).size).toBeGreaterThan(64 * 1024);

      const loaded = await readSessionAttributionSidecarAsync(filePath);
      expect(loaded?.snapshot).toEqual(snapshot);
    });

    it('serializes concurrent writes to the same sidecar so the last submission wins', async () => {
      const filePath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      await Promise.all(
        Array.from({ length: 12 }, (_, idx) =>
          writeSessionAttributionSidecarAsync(filePath, makeSnapshot(idx + 1)),
        ),
      );
      const result = await readSessionAttributionSidecarAsync(filePath);
      expect(result?.snapshot.promptCount).toBe(12);
    });

    it('orders a fenced removal after a write already queued for the same sidecar', async () => {
      const filePath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      const transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
      fs.mkdirSync(chatsDir, { recursive: true });
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify(makeChatRecord('u1', null, root))}\n`,
        'utf8',
      );

      const pendingWrite = writeSessionAttributionSidecarAsync(
        filePath,
        makeSnapshot(1),
      );
      await writeFencedSessionAttributionSidecar(
        filePath,
        undefined,
        undefined,
        {
          filePath: transcriptPath,
        },
      );
      await pendingWrite;

      expect(fs.existsSync(filePath)).toBe(false);
    });

    it('aborts cleanly when assertCanCommit throws without creating dirs or clobbering existing data', async () => {
      const missingDirFile = path.join(
        root,
        'never-created',
        `${SESSION_ID}.attribution.json`,
      );
      await expect(
        writeSessionAttributionSidecarAsync(missingDirFile, makeSnapshot(1), {
          assertCanCommit: () => {
            throw new Error('fenced');
          },
        }),
      ).rejects.toThrow('fenced');
      expect(fs.existsSync(path.dirname(missingDirFile))).toBe(false);

      const existingPath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      await writeSessionAttributionSidecarAsync(existingPath, makeSnapshot(5));
      let calls = 0;
      await expect(
        writeSessionAttributionSidecarAsync(existingPath, makeSnapshot(6), {
          assertCanCommit: () => {
            calls += 1;
            if (calls >= 2) throw new Error('commit-fenced');
          },
        }),
      ).rejects.toThrow('commit-fenced');
      expect(
        (await readSessionAttributionSidecarAsync(existingPath))?.snapshot
          .promptCount,
      ).toBe(5);
      const leftoverTmps = fs
        .readdirSync(chatsDir)
        .filter((name) => name.endsWith('.tmp'));
      expect(leftoverTmps).toEqual([]);
    });

    it('moves regular sidecars, ignores missing/symlink sources, and removes cleanly', async () => {
      const src = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      const dst = sessionAttributionSidecarPath(
        path.join(chatsDir, 'archive'),
        SESSION_ID,
      );
      moveSessionAttributionSidecar(src, dst);
      expect(fs.existsSync(path.dirname(dst))).toBe(false);

      await writeSessionAttributionSidecarAsync(src, makeSnapshot(4));
      moveSessionAttributionSidecar(src, dst);
      expect(fs.existsSync(src)).toBe(false);
      expect(
        (await readSessionAttributionSidecarAsync(dst))?.snapshot.promptCount,
      ).toBe(4);

      const outside = path.join(root, 'outside-link-target.json');
      fs.writeFileSync(outside, 'keep', 'utf8');
      fs.symlinkSync(outside, src);
      const dst2 = path.join(
        chatsDir,
        'archive2',
        `${SESSION_ID}.attribution.json`,
      );
      moveSessionAttributionSidecar(src, dst2);
      expect(fs.existsSync(dst2)).toBe(false);
      expect(fs.readFileSync(outside, 'utf8')).toBe('keep');

      removeSessionAttributionSidecar(dst);
      expect(fs.existsSync(dst)).toBe(false);
      removeSessionAttributionSidecar(dst);
    });
  });

  describe('SessionTranscriptReader and SessionService lifecycle', () => {
    function writeTranscript(records: ChatRecord[], sessionId = SESSION_ID) {
      fs.mkdirSync(chatsDir, { recursive: true });
      const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
      fs.writeFileSync(
        filePath,
        `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
        'utf8',
      );
      return filePath;
    }

    it('restores from sidecar, prefers sidecar over legacy JSONL, and falls back when sidecar is missing or corrupt', async () => {
      const legacySnap = makeSnapshot(2, ['/repo/legacy.ts']);
      const sidecarSnap = makeSnapshot(9, ['/repo/sidecar.ts']);
      writeTranscript([
        makeChatRecord('u1', null, root),
        makeChatRecord('a1', 'u1', root, {
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'done' }] },
        }),
        makeChatRecord('attr-legacy', 'a1', root, {
          type: 'system',
          subtype: 'attribution_snapshot',
          message: undefined,
          systemPayload: { snapshot: legacySnap },
        }),
      ]);
      const reader = new SessionTranscriptReader(
        root,
        undefined,
        runtimeBaseDir,
      );
      const service = new SessionService(root, { runtimeBaseDir });
      const sidecarPath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);

      // 1. No sidecar: falls back to legacy JSONL snapshot.
      const projLegacy = await reader.readRestoreProjection(SESSION_ID, {
        replay: { kind: 'all', hideInheritedHistory: false },
      });
      expect(projLegacy?.runtime.attributionSnapshot).toEqual(legacySnap);
      const loadedLegacy = await service.loadSession(SESSION_ID);
      expect(loadedLegacy?.attributionSnapshot).toBeUndefined();
      expect(
        resolveRestoredAttributionSnapshot(
          loadedLegacy?.conversation.messages ?? [],
          loadedLegacy?.attributionSnapshot,
        ),
      ).toEqual(legacySnap);

      // 2. Sidecar present: sidecar wins in both SessionTranscriptReader and SessionService.
      await writeSessionAttributionSidecarAsync(sidecarPath, sidecarSnap);
      const projSidecar = await reader.readRestoreProjection(SESSION_ID, {
        replay: { kind: 'all', hideInheritedHistory: false },
      });
      expect(projSidecar?.runtime.attributionSnapshot).toEqual(sidecarSnap);
      const loadedSidecar = await service.loadSession(SESSION_ID);
      expect(loadedSidecar?.attributionSnapshot).toEqual(sidecarSnap);
      expect(
        resolveRestoredAttributionSnapshot(
          loadedSidecar?.conversation.messages ?? [],
          loadedSidecar?.attributionSnapshot,
        ),
      ).toEqual(sidecarSnap);

      // 3. Corrupt sidecar: falls back cleanly to legacy JSONL snapshot.
      fs.writeFileSync(sidecarPath, '{corrupt', 'utf8');
      const projFallback = await reader.readRestoreProjection(SESSION_ID, {
        replay: { kind: 'all', hideInheritedHistory: false },
      });
      expect(projFallback?.runtime.attributionSnapshot).toEqual(legacySnap);
      const loadedFallback = await service.loadSession(SESSION_ID);
      expect(loadedFallback?.attributionSnapshot).toBeUndefined();
    });

    it('restores from sidecar even when the transcript has zero attribution_snapshot lines', async () => {
      const sidecarSnap = makeSnapshot(5, ['/repo/only-sidecar.ts']);
      writeTranscript([
        makeChatRecord('u1', null, root),
        makeChatRecord('a1', 'u1', root, {
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'hi' }] },
        }),
      ]);
      await writeSessionAttributionSidecarAsync(
        sessionAttributionSidecarPath(chatsDir, SESSION_ID),
        sidecarSnap,
      );
      const reader = new SessionTranscriptReader(
        root,
        undefined,
        runtimeBaseDir,
      );
      const projection = await reader.readRestoreProjection(SESSION_ID, {
        replay: { kind: 'all', hideInheritedHistory: false },
      });
      expect(projection?.runtime.attributionSnapshot).toEqual(sidecarSnap);
    });

    it('moves sidecar across archive/unarchive, loads it from archived state, and deletes it on removeSession', async () => {
      const snap = makeSnapshot(4);
      writeTranscript([makeChatRecord('u1', null, root)]);
      const activeSidecar = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      const archivedSidecar = sessionAttributionSidecarPath(
        path.join(chatsDir, 'archive'),
        SESSION_ID,
      );
      await writeSessionAttributionSidecarAsync(activeSidecar, snap);
      const service = new SessionService(root, { runtimeBaseDir });

      await service.archiveSessions([SESSION_ID]);
      expect(fs.existsSync(activeSidecar)).toBe(false);
      expect(
        (await readSessionAttributionSidecarAsync(archivedSidecar))?.snapshot,
      ).toEqual(snap);

      const loadedArchived = await service.loadArchivedSession(SESSION_ID, {
        maxBytes: 1024 * 1024,
      });
      expect(loadedArchived?.attributionSnapshot).toEqual(snap);

      await service.unarchiveSessions([SESSION_ID]);
      expect(fs.existsSync(archivedSidecar)).toBe(false);
      expect(
        (await readSessionAttributionSidecarAsync(activeSidecar))?.snapshot,
      ).toEqual(snap);

      await service.removeSession(SESSION_ID);
      expect(fs.existsSync(activeSidecar)).toBe(false);
      expect(fs.existsSync(archivedSidecar)).toBe(false);
    });

    it('removes the archived sidecar when the session is deleted while still archived', async () => {
      const snap = makeSnapshot(6);
      writeTranscript([makeChatRecord('u1', null, root)]);
      const activeSidecar = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      const archivedSidecar = sessionAttributionSidecarPath(
        path.join(chatsDir, 'archive'),
        SESSION_ID,
      );
      await writeSessionAttributionSidecarAsync(activeSidecar, snap);
      const service = new SessionService(root, { runtimeBaseDir });
      await service.archiveSessions([SESSION_ID]);
      expect(fs.existsSync(archivedSidecar)).toBe(true);

      await service.removeSession(SESSION_ID);

      expect(fs.existsSync(archivedSidecar)).toBe(false);
      expect(fs.existsSync(activeSidecar)).toBe(false);
    });

    it('discards the dropped lineage sidecar on archive conflict reconciliation', async () => {
      const service = new SessionService(root, { runtimeBaseDir });
      const activeSnap = makeSnapshot(10, ['/repo/active.ts']);
      const archivedSnap = makeSnapshot(2, ['/repo/archived.ts']);
      writeTranscript([makeChatRecord('u1', null, root)]);
      const archiveDir = path.join(chatsDir, 'archive');
      fs.mkdirSync(archiveDir, { recursive: true });
      fs.writeFileSync(
        path.join(archiveDir, `${SESSION_ID}.jsonl`),
        `${JSON.stringify(makeChatRecord('u1', null, root))}\n`,
        'utf8',
      );
      const activeSidecar = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      const archivedSidecar = sessionAttributionSidecarPath(
        archiveDir,
        SESSION_ID,
      );
      await writeSessionAttributionSidecarAsync(activeSidecar, activeSnap);
      await writeSessionAttributionSidecarAsync(archivedSidecar, archivedSnap);

      const archiveRes = await service.archiveSessions([SESSION_ID], {
        resolveConflicts: true,
      });
      expect(archiveRes.resolvedConflicts).toEqual([SESSION_ID]);
      expect(fs.existsSync(activeSidecar)).toBe(false);
      expect(
        (await readSessionAttributionSidecarAsync(archivedSidecar))?.snapshot,
      ).toEqual(archivedSnap);

      // Symmetrically verify unarchive conflict drops archived lineage sidecar.
      writeTranscript([makeChatRecord('u1', null, root)]);
      await writeSessionAttributionSidecarAsync(activeSidecar, activeSnap);
      const unarchiveRes = await service.unarchiveSessions([SESSION_ID], {
        resolveConflicts: true,
      });
      expect(unarchiveRes.resolvedConflicts).toEqual([SESSION_ID]);
      expect(fs.existsSync(archivedSidecar)).toBe(false);
      expect(
        (await readSessionAttributionSidecarAsync(activeSidecar))?.snapshot,
      ).toEqual(activeSnap);
    });

    it('strips legacy attribution_snapshot lines on forkSession and copies only the effective sidecar', async () => {
      const snap1 = makeSnapshot(1, ['/repo/t1.ts']);
      const snap2 = makeSnapshot(2, ['/repo/t2.ts']);
      const headSidecar = makeSnapshot(3, ['/repo/head.ts']);
      writeTranscript([
        makeChatRecord('u1', null, root),
        makeChatRecord('a1', 'u1', root, {
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'reply 1' }] },
        }),
        makeChatRecord('cp1', 'a1', root, {
          type: 'system',
          subtype: 'branch_checkpoint',
          message: undefined,
          systemPayload: {
            v: 1,
            startExclusiveRecordUuid: null,
            assistantRecordUuid: 'a1',
          },
        }),
        makeChatRecord('attr1', 'cp1', root, {
          type: 'system',
          subtype: 'attribution_snapshot',
          message: undefined,
          systemPayload: { snapshot: snap1 },
        }),
        makeChatRecord('u2', 'attr1', root),
        makeChatRecord('a2', 'u2', root, {
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'reply 2' }] },
        }),
        makeChatRecord('cp2', 'a2', root, {
          type: 'system',
          subtype: 'branch_checkpoint',
          message: undefined,
          systemPayload: {
            v: 1,
            startExclusiveRecordUuid: 'cp1',
            assistantRecordUuid: 'a2',
          },
        }),
        makeChatRecord('attr2', 'cp2', root, {
          type: 'system',
          subtype: 'attribution_snapshot',
          message: undefined,
          systemPayload: { snapshot: snap2 },
        }),
      ]);
      await writeSessionAttributionSidecarAsync(
        sessionAttributionSidecarPath(chatsDir, SESSION_ID),
        headSidecar,
      );
      const service = new SessionService(root, { runtimeBaseDir });

      // HEAD fork: strips legacy JSONL attribution records, copies HEAD sidecar.
      const headFork = await service.forkSession(SESSION_ID, FORK_ID);
      const headRecords = fs
        .readFileSync(headFork.filePath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as ChatRecord);
      expect(
        headRecords.some((r) => r.subtype === 'attribution_snapshot'),
      ).toBe(false);
      expect(
        (
          await readSessionAttributionSidecarAsync(
            sessionAttributionSidecarPath(chatsDir, FORK_ID),
          )
        )?.snapshot,
      ).toEqual(headSidecar);

      // Historical checkpoint fork at cp1 (before any legacy snapshot): must NOT leak headSidecar.
      const historicalFork = await service.forkSession(
        SESSION_ID,
        HISTORICAL_FORK_ID,
        { atRecordId: 'cp1' },
      );
      const histRecords = fs
        .readFileSync(historicalFork.filePath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as ChatRecord);
      expect(
        histRecords.some((r) => r.subtype === 'attribution_snapshot'),
      ).toBe(false);
      expect(
        fs.existsSync(
          sessionAttributionSidecarPath(chatsDir, HISTORICAL_FORK_ID),
        ),
      ).toBe(false);

      // Historical checkpoint fork at cp2 (after attr1, before attr2/headSidecar):
      // preserves snap1 in the new sidecar and strips attr1 from JSONL.
      const historicalFork2Id = '550e8400-e29b-41d4-a716-446655440104';
      const historicalFork2 = await service.forkSession(
        SESSION_ID,
        historicalFork2Id,
        { atRecordId: 'cp2' },
      );
      const hist2Records = fs
        .readFileSync(historicalFork2.filePath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as ChatRecord);
      expect(
        hist2Records.some((r) => r.subtype === 'attribution_snapshot'),
      ).toBe(false);
      expect(
        (
          await readSessionAttributionSidecarAsync(
            sessionAttributionSidecarPath(chatsDir, historicalFork2Id),
          )
        )?.snapshot,
      ).toEqual(snap1);

      // Direct helper coverage for copyForkAttributionSidecar warning path.
      const warn = vi.fn();
      await copyForkAttributionSidecar({
        chatsDir: path.join(root, 'bad\0dir'),
        sourceSessionId: SESSION_ID,
        newSessionId: '550e8400-e29b-41d4-a716-446655440105',
        activeMessages: [
          makeChatRecord('attr1', 'cp1', root, {
            type: 'system',
            subtype: 'attribution_snapshot',
            message: undefined,
            systemPayload: { snapshot: snap1 },
          }),
        ],
        atRecordId: 'cp2',
        warn,
      });
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('skips malformed trailing legacy attribution records when extracting fallback snapshot', () => {
      const good = makeSnapshot(4);
      const messages = [
        { subtype: 'attribution_snapshot', systemPayload: { snapshot: good } },
        { subtype: 'attribution_snapshot', systemPayload: { snapshot: null } },
        { subtype: 'attribution_snapshot', systemPayload: {} },
      ];
      expect(extractLastLegacyAttributionSnapshot(messages)).toEqual(good);
      expect(resolveRestoredAttributionSnapshot(messages, undefined)).toEqual(
        good,
      );
    });

    it('still returns the parsed snapshot if close() rejects after reading (best-effort close)', async () => {
      const filePath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      const snap = makeSnapshot(8);
      await writeSessionAttributionSidecarAsync(filePath, snap);

      openNoFollowControl.failNextClose = true;
      const loaded = await readSessionAttributionSidecarAsync(filePath);
      expect(loaded?.snapshot).toEqual(snap);
      expect(openNoFollowControl.failNextClose).toBe(false);
    });

    it('falls back to fd-bound copy+atomic write on EXDEV and rolls back destination if unlink fails', async () => {
      const src = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      const dst = sessionAttributionSidecarPath(
        path.join(chatsDir, 'other-mount'),
        SESSION_ID,
      );
      await writeSessionAttributionSidecarAsync(src, makeSnapshot(6));

      const exdev = Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
      const renameSpy = vi
        .spyOn(fs, 'renameSync')
        .mockImplementationOnce(() => {
          throw exdev;
        });
      try {
        moveSessionAttributionSidecar(src, dst);
      } finally {
        renameSpy.mockRestore();
      }
      expect(fs.existsSync(src)).toBe(false);
      expect(
        (await readSessionAttributionSidecarAsync(dst))?.snapshot.promptCount,
      ).toBe(6);

      // Rollback arm: if unlinkSync fails after EXDEV copy, remove dst so no duplicate remains.
      const dst2 = sessionAttributionSidecarPath(
        path.join(chatsDir, 'other-mount-2'),
        SESSION_ID,
      );
      const renameSpy2 = vi
        .spyOn(fs, 'renameSync')
        .mockImplementationOnce(() => {
          throw exdev;
        });
      const unlinkSpy = vi
        .spyOn(fs, 'unlinkSync')
        .mockImplementationOnce(() => {
          throw new Error('EPERM');
        });
      try {
        expect(() => moveSessionAttributionSidecar(dst, dst2)).toThrow('EPERM');
      } finally {
        renameSpy2.mockRestore();
        unlinkSpy.mockRestore();
      }
      expect(fs.existsSync(dst)).toBe(true);
      expect(fs.existsSync(dst2)).toBe(false);
    });

    it('carries the sidecar on a HEAD fork but not on a checkpoint fork of a sidecar-only source', async () => {
      fs.mkdirSync(chatsDir, { recursive: true });
      const assistant = (uuid: string, parent: string, text: string) =>
        makeChatRecord(uuid, parent, root, {
          type: 'assistant',
          message: { role: 'model', parts: [{ text }] },
        });
      const checkpoint = (
        uuid: string,
        parent: string,
        startExclusiveRecordUuid: string | null,
        assistantRecordUuid: string,
      ) =>
        makeChatRecord(uuid, parent, root, {
          type: 'system',
          subtype: 'branch_checkpoint',
          message: undefined,
          systemPayload: {
            v: 1,
            startExclusiveRecordUuid,
            assistantRecordUuid,
          },
        });
      const records: ChatRecord[] = [
        makeChatRecord('u1', null, root),
        assistant('a1', 'u1', 'reply 1'),
        checkpoint('cp1', 'a1', null, 'a1'),
        makeChatRecord('u2', 'cp1', root),
        assistant('a2', 'u2', 'reply 2'),
        checkpoint('cp2', 'a2', 'cp1', 'a2'),
      ];
      fs.writeFileSync(
        path.join(chatsDir, `${SESSION_ID}.jsonl`),
        `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
        'utf8',
      );
      const headSnapshot = makeSnapshot(5, ['/repo/head-only.ts']);
      await writeSessionAttributionSidecarAsync(
        sessionAttributionSidecarPath(chatsDir, SESSION_ID),
        headSnapshot,
      );
      const service = new SessionService(root, { runtimeBaseDir });

      const headFork = await service.forkSession(SESSION_ID, FORK_ID);
      expect(
        (
          await readSessionAttributionSidecarAsync(
            sessionAttributionSidecarPath(chatsDir, FORK_ID),
          )
        )?.snapshot,
      ).toEqual(headSnapshot);
      expect(headFork.filePath).toBeTruthy();

      // Documented limitation: a source written by this build keeps no per-turn
      // attribution history, so a checkpoint fork inherits none rather than
      // leaking post-checkpoint edits from the live HEAD sidecar.
      await service.forkSession(SESSION_ID, HISTORICAL_FORK_ID, {
        atRecordId: 'cp2',
      });
      expect(
        fs.existsSync(
          sessionAttributionSidecarPath(chatsDir, HISTORICAL_FORK_ID),
        ),
      ).toBe(false);
    });
  });
});
