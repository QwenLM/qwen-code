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
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { ApprovalMode } from '../config/approval-mode.js';
import type { AttributionSnapshot } from './commitAttribution.js';
import {
  ChatRecordingService,
  type ChatRecord,
  type ManagedSessionRecordWriter,
} from './chatRecordingService.js';
import {
  copyForkAttributionSidecar,
  extractLastLegacyAttributionSnapshot,
  moveSessionAttributionSidecar,
  readSessionAttributionSidecar,
  readSessionAttributionSidecarAsync,
  removeSessionAttributionSidecar,
  resolveRestoredAttributionSnapshot,
  sessionAttributionSidecarPath,
  writeFencedSessionAttributionSidecar,
  writeSessionAttributionSidecarAsync,
} from './session-attribution-sidecar.js';
import { SessionService } from './sessionService.js';
import { SessionTranscriptReader } from './session-transcript-reader.js';
import { SessionWriterLease } from './session-writer-lease.js';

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
      const syncRead = readSessionAttributionSidecar(filePath);
      const asyncRead = await readSessionAttributionSidecarAsync(filePath);
      expect(syncRead?.version).toBe(1);
      expect(syncRead?.snapshot).toEqual(snapshot);
      expect(asyncRead?.snapshot).toEqual(snapshot);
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
        readSessionAttributionSidecar(filePath)?.snapshot.promptCount,
      ).toBe(1);
    });

    it('rejects symlinks, directories, malformed payloads, and wrong schema on read', async () => {
      fs.mkdirSync(chatsDir, { recursive: true });
      const realFile = path.join(root, 'real.json');
      await writeSessionAttributionSidecarAsync(realFile, makeSnapshot(2));
      const linkPath = path.join(chatsDir, 'link.attribution.json');
      fs.symlinkSync(realFile, linkPath);

      expect(readSessionAttributionSidecar(linkPath)).toBeUndefined();
      expect(
        await readSessionAttributionSidecarAsync(linkPath),
      ).toBeUndefined();

      const dirPath = path.join(chatsDir, 'dir.attribution.json');
      fs.mkdirSync(dirPath);
      expect(readSessionAttributionSidecar(dirPath)).toBeUndefined();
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
        expect(readSessionAttributionSidecar(p)).toBeUndefined();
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
        expect(readSessionAttributionSidecar(fifoPath)).toBeUndefined();
        expect(
          await readSessionAttributionSidecarAsync(fifoPath),
        ).toBeUndefined();
      } finally {
        fs.closeSync(keepaliveFd);
      }
    });

    it('enforces maxBytes at the exact boundary on sync and async reads', async () => {
      const filePath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      await writeSessionAttributionSidecarAsync(filePath, makeSnapshot(1));
      const exactSize = fs.statSync(filePath).size;

      expect(
        readSessionAttributionSidecar(filePath, { maxBytes: exactSize })
          ?.snapshot.promptCount,
      ).toBe(1);
      expect(
        readSessionAttributionSidecar(filePath, { maxBytes: exactSize - 1 }),
      ).toBeUndefined();
      expect(
        (
          await readSessionAttributionSidecarAsync(filePath, {
            maxBytes: exactSize,
          })
        )?.snapshot.promptCount,
      ).toBe(1);
      expect(
        await readSessionAttributionSidecarAsync(filePath, {
          maxBytes: exactSize - 1,
        }),
      ).toBeUndefined();
    });

    it('honors AbortSignal on async read', async () => {
      const filePath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      await writeSessionAttributionSidecarAsync(filePath, makeSnapshot(1));
      const controller = new AbortController();
      controller.abort();

      await expect(
        readSessionAttributionSidecarAsync(filePath, {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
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
        readSessionAttributionSidecar(existingPath)?.snapshot.promptCount,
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
      expect(readSessionAttributionSidecar(dst)?.snapshot.promptCount).toBe(4);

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

  describe('ChatRecordingService real-filesystem integration', () => {
    function makeConfig(sessionId = SESSION_ID): Config {
      const storage = new Storage(root, runtimeBaseDir);
      return {
        getSessionId: () => sessionId,
        getProjectRoot: () => root,
        getCliVersion: () => '1.0.0',
        storage,
        getModel: () => 'qwen3-coder-plus',
        getAuthType: () => undefined,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getFastModel: () => undefined,
        isInteractive: () => false,
        getDebugMode: () => false,
        getToolRegistry: () => ({ getTool: () => undefined }),
        getResumedSessionData: () => undefined,
        getSessionService: () => new SessionService(root, { runtimeBaseDir }),
      } as unknown as Config;
    }

    it('writes 20 distinct turn snapshots to a single constant-size sidecar with zero JSONL attribution lines', async () => {
      const config = makeConfig();
      const recorder = new ChatRecordingService(config, undefined, false);
      const transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
      const sidecarPath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);

      for (let i = 1; i <= 20; i++) {
        recorder.recordUserMessage([{ text: `turn ${i}` }]);
        recorder.recordAttributionSnapshot(
          makeSnapshot(
            i,
            Array.from({ length: i }, (_, idx) => `/repo/src/file-${idx}.ts`),
          ),
        );
      }
      await recorder.flush();

      const lines = fs
        .readFileSync(transcriptPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as ChatRecord);
      expect(lines).toHaveLength(20);
      expect(lines.some((r) => r.subtype === 'attribution_snapshot')).toBe(
        false,
      );

      const sidecar = await readSessionAttributionSidecarAsync(sidecarPath);
      expect(sidecar?.snapshot.promptCount).toBe(20);
      expect(Object.keys(sidecar?.snapshot.fileStates ?? {})).toHaveLength(20);
    });

    it('keeps managed sessions routing attribution_snapshot through managedSink without creating a local sidecar', async () => {
      const config = makeConfig();
      const recorder = new ChatRecordingService(config, undefined, true);
      const written: ChatRecord[] = [];
      const sink: ManagedSessionRecordWriter = {
        canCarry: () => true,
        write: vi.fn(async (record: ChatRecord) => {
          written.push(record);
        }),
        project: vi.fn(async () => []),
        stopAdvancing: vi.fn(async () => {}),
        logSize: () => 0,
        commitProof: () =>
          ({
            kind: 'managed',
            logSize: 0,
            lastCommittedSeq: 0,
            activationEpoch: 1,
            headSha256: '0'.repeat(64),
          }) as unknown as ReturnType<
            ManagedSessionRecordWriter['commitProof']
          >,
      };
      const fakeLease = {
        sessionId: SESSION_ID,
        ownerId: 'owner-1',
        transcriptPath: path.join(chatsDir, `${SESSION_ID}.jsonl`),
        isReleased: false,
        appendJsonLine: vi.fn(async () => {}),
        assertOwnedAndUnchanged: vi.fn(async () => {}),
        release: vi.fn(async () => {}),
        sealForHandoff: vi.fn(async () => {}),
      } as unknown as SessionWriterLease;

      recorder.bindManagedSink(sink);
      recorder.activate(fakeLease);
      recorder.recordAttributionSnapshot(makeSnapshot(7));
      await recorder.flush();

      expect(written.map((r) => r.subtype)).toEqual(['attribution_snapshot']);
      expect(
        fs.existsSync(sessionAttributionSidecarPath(chatsDir, SESSION_ID)),
      ).toBe(false);
    });

    it('fences out attribution sidecar writes after archive or lease release', async () => {
      const config = makeConfig();
      const transcriptPath = path.join(chatsDir, `${SESSION_ID}.jsonl`);
      const sidecarPath = sessionAttributionSidecarPath(chatsDir, SESSION_ID);
      const service = new SessionService(root, { runtimeBaseDir });

      // Legacy archive fence: after archiving the session, the old recorder
      // must not recreate an active `.attribution.json` sidecar.
      const legacy = new ChatRecordingService(config, undefined, false);
      legacy.recordUserMessage([{ text: 'before archive' }]);
      await legacy.flush();
      const archived = await service.archiveSessions([SESSION_ID]);
      expect(archived.archived).toEqual([SESSION_ID]);

      legacy.recordAttributionSnapshot(makeSnapshot(99));
      await legacy.flush();
      expect(fs.existsSync(sidecarPath)).toBe(false);

      // Leased writer fence: once the real lease is released, writeFenced rejects.
      const leasedId = FORK_ID;
      const leasedTranscript = path.join(chatsDir, `${leasedId}.jsonl`);
      fs.mkdirSync(chatsDir, { recursive: true });
      fs.writeFileSync(
        leasedTranscript,
        `${JSON.stringify(makeChatRecord('u1', null, root, { sessionId: leasedId }))}\n`,
        'utf8',
      );
      const lease = await SessionWriterLease.acquire({
        runtimeBaseDir,
        processKind: 'acp',
        sessionId: leasedId,
        transcriptPath: leasedTranscript,
        qwenVersion: '1.0.0',
      });
      const leasedSidecar = sessionAttributionSidecarPath(chatsDir, leasedId);
      await writeFencedSessionAttributionSidecar(
        leasedSidecar,
        makeSnapshot(1),
        lease,
      );
      expect(
        readSessionAttributionSidecar(leasedSidecar)?.snapshot.promptCount,
      ).toBe(1);
      await lease.release();
      await expect(
        writeFencedSessionAttributionSidecar(
          leasedSidecar,
          makeSnapshot(2),
          lease,
        ),
      ).rejects.toThrow();
      expect(
        readSessionAttributionSidecar(leasedSidecar)?.snapshot.promptCount,
      ).toBe(1);
      expect(fs.existsSync(transcriptPath)).toBe(false);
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
      expect(readSessionAttributionSidecar(archivedSidecar)?.snapshot).toEqual(
        snap,
      );

      const loadedArchived = await service.loadArchivedSession(SESSION_ID, {
        maxBytes: 1024 * 1024,
      });
      expect(loadedArchived?.attributionSnapshot).toEqual(snap);

      await service.unarchiveSessions([SESSION_ID]);
      expect(fs.existsSync(archivedSidecar)).toBe(false);
      expect(readSessionAttributionSidecar(activeSidecar)?.snapshot).toEqual(
        snap,
      );

      await service.removeSession(SESSION_ID);
      expect(fs.existsSync(activeSidecar)).toBe(false);
      expect(fs.existsSync(archivedSidecar)).toBe(false);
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
      expect(readSessionAttributionSidecar(archivedSidecar)?.snapshot).toEqual(
        archivedSnap,
      );

      // Symmetrically verify unarchive conflict drops archived lineage sidecar.
      writeTranscript([makeChatRecord('u1', null, root)]);
      await writeSessionAttributionSidecarAsync(activeSidecar, activeSnap);
      const unarchiveRes = await service.unarchiveSessions([SESSION_ID], {
        resolveConflicts: true,
      });
      expect(unarchiveRes.resolvedConflicts).toEqual([SESSION_ID]);
      expect(fs.existsSync(archivedSidecar)).toBe(false);
      expect(readSessionAttributionSidecar(activeSidecar)?.snapshot).toEqual(
        activeSnap,
      );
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
        readSessionAttributionSidecar(
          sessionAttributionSidecarPath(chatsDir, FORK_ID),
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
        readSessionAttributionSidecar(
          sessionAttributionSidecarPath(chatsDir, historicalFork2Id),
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
      expect(readSessionAttributionSidecar(dst)?.snapshot.promptCount).toBe(6);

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

    it('does not re-append legacy attribution_snapshot to JSONL during restoreToolBranch on local sessions', async () => {
      const promptId = `${SESSION_ID}########1`;
      const callArgs = { file_path: '/repo/a.ts' };
      const transcriptPath = writeTranscript([
        makeChatRecord('u1', null, root, { promptId }),
        makeChatRecord('a1', 'u1', root, {
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              { functionCall: { id: 'call-1', name: 'edit', args: callArgs } },
            ],
          },
        }),
        makeChatRecord('tr1', 'a1', root, {
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'call-1',
                  name: 'edit',
                  response: { output: 'old' },
                },
              },
            ],
          },
        }),
        makeChatRecord('title1', 'tr1', root, {
          type: 'system',
          subtype: 'custom_title',
          message: undefined,
          systemPayload: { customTitle: 'Keep Me', titleSource: 'manual' },
        }),
        makeChatRecord('attr-legacy', 'title1', root, {
          type: 'system',
          subtype: 'attribution_snapshot',
          message: undefined,
          systemPayload: { snapshot: makeSnapshot(1) },
        }),
      ]);
      const service = new SessionService(root, { runtimeBaseDir });
      const resumed = await service.loadSession(SESSION_ID);
      expect(resumed).toBeDefined();

      const storage = new Storage(root, runtimeBaseDir);
      const config = {
        getSessionId: () => SESSION_ID,
        getProjectRoot: () => root,
        getCliVersion: () => '1.0.0',
        storage,
        getModel: () => 'qwen3-coder-plus',
        getAuthType: () => undefined,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getFastModel: () => undefined,
        isInteractive: () => false,
        getDebugMode: () => false,
        getToolRegistry: () => ({ getTool: () => undefined }),
        getResumedSessionData: () => resumed,
        getSessionService: () => service,
      } as unknown as Config;

      const lease = await SessionWriterLease.acquire({
        runtimeBaseDir,
        processKind: 'acp',
        sessionId: SESSION_ID,
        transcriptPath,
        qwenVersion: '1.0.0',
      });
      const recorder = new ChatRecordingService(config, undefined, true);
      recorder.activate(lease, resumed);
      try {
        const restored = await recorder.restoreToolBranch({
          sessionId: SESSION_ID,
          originalCallId: 'call-1',
          name: 'edit',
          args: callArgs,
          promptId,
          execution: { callId: 'call-2', name: 'edit', args: callArgs },
          responseParts: [
            {
              functionResponse: {
                id: 'call-2',
                name: 'edit',
                response: { output: 'new' },
              },
            },
          ],
          toolCallResult: {
            callId: 'call-2',
            status: 'success',
            resultDisplay: 'updated',
          },
          truncatedCount: 1,
          survivingFileHistorySnapshots: [],
          isCurrent: () => true,
        });
        expect(restored).toBe(true);
      } finally {
        await recorder.close();
      }

      const allRecords = fs
        .readFileSync(transcriptPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as ChatRecord);
      const rewindIdx = allRecords.findIndex((r) => r.subtype === 'rewind');
      expect(rewindIdx).toBeGreaterThan(-1);
      const postRewind = allRecords.slice(rewindIdx + 1);
      expect(postRewind.some((r) => r.subtype === 'custom_title')).toBe(true);
      expect(postRewind.some((r) => r.subtype === 'attribution_snapshot')).toBe(
        false,
      );
    });
  });
});
