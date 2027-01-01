/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs, {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import {
  readArtifactSnapshot,
  saveArtifactSnapshot,
} from '../tools/artifact/artifact-snapshots.js';
import { SessionService } from './sessionService.js';
import {
  HistoryBusyError,
  holdHistoryOwner,
  withHistoryMaintenance,
} from './history-ownership.js';
import { readSessionArchiveGeneration } from './session-archive-write-fence.js';
import { upsertSessionPr } from './session-pr-service.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from './session-title-sidecar.js';
import { SessionTransferPrBindingsError } from './session-transfer-cleanup.js';
import {
  getSessionWriterLockPath,
  SessionTranscriptChangedError,
  SessionWriterConflictError,
} from './session-writer-lease.js';

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';
const CHILD_ID = '550e8400-e29b-41d4-a716-446655440001';

describe('SessionService.removeTransferredSession', () => {
  let root: string;
  let sourceRoot: string;
  let runtimeBaseDir: string;
  let source: SessionService;

  function record(type: string, uuid: string, parentUuid: string | null) {
    return {
      uuid,
      parentUuid,
      sessionId: SESSION_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type,
      cwd: sourceRoot,
      version: '1.0.0',
      message: { role: type === 'user' ? 'user' : 'model', parts: [] },
    };
  }

  const writeTranscript = (sessionId = SESSION_ID): string => {
    const transcriptPath = source.getSessionTranscriptPath(sessionId);
    mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const lines = [
      record('user', 'u1', null),
      record('assistant', 'a1', 'u1'),
    ].map((r) => JSON.stringify({ ...r, sessionId }));
    writeFileSync(transcriptPath, `${lines.join('\n')}\n`, { mode: 0o600 });
    return transcriptPath;
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'qwen-transfer-cleanup-'));
    sourceRoot = path.join(root, 'source');
    runtimeBaseDir = path.join(root, '.qwen');
    mkdirSync(sourceRoot);
    source = new SessionService(sourceRoot, { runtimeBaseDir });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  async function appendSnapshot(sourcePath: string) {
    const snapshot = await saveArtifactSnapshot(
      '<p>saved</p>',
      'Saved webpage',
      'https://example.com/',
      SESSION_ID,
      runtimeBaseDir,
    );
    const timestamp = record('user', 'u1', null).timestamp;
    const snapshotRecord = {
      ...record('system', 'artifact', 'a1'),
      subtype: 'session_artifact_snapshot',
      systemPayload: {
        v: 2,
        sessionId: SESSION_ID,
        sequence: 1,
        recordedAt: timestamp,
        artifacts: [
          {
            ...snapshot,
            id: 'saved-webpage',
            source: 'tool',
            toolName: 'artifact',
            status: 'available',
            retention: 'restorable',
            clientRetained: false,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        ],
      },
    };
    appendFileSync(sourcePath, `${JSON.stringify(snapshotRecord)}\n`);
    return snapshot;
  }

  it('removes only the confirmed active history and its sidecars after transfer', async () => {
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(runtimeBaseDir);
    const file = writeTranscript();
    const snapshot = await appendSnapshot(file);
    const title = sessionTitleSidecarPath(path.dirname(file), SESSION_ID);
    writeSessionTitleSidecar(title, 'Transferred', 'manual');
    const retained = [
      path.join(runtimeBaseDir, 'file-history', SESSION_ID, 'backup'),
      path.join(runtimeBaseDir, 'resources', SESSION_ID, 'data'),
      path.join(sourceRoot, 'report.md'),
      sessionTitleSidecarPath(
        path.join(path.dirname(file), 'archive'),
        SESSION_ID,
      ),
    ];
    for (const item of retained) {
      mkdirSync(path.dirname(item), { recursive: true });
      writeFileSync(item, 'keep');
    }
    const release = holdHistoryOwner(runtimeBaseDir, sourceRoot, 'runtime');
    expect(release).toBeDefined();
    try {
      await expect(
        withHistoryMaintenance(runtimeBaseDir, sourceRoot, async () => true),
      ).rejects.toBeInstanceOf(HistoryBusyError);
      await expect(
        source.removeTransferredSession(SESSION_ID, () => {
          expect(existsSync(file)).toBe(true);
        }),
      ).resolves.toBe(true);
    } finally {
      release?.();
    }
    expect(existsSync(file)).toBe(false);
    expect(existsSync(title)).toBe(false);
    expect(readSessionArchiveGeneration(file)).toBeDefined();
    await expect(readArtifactSnapshot(snapshot, runtimeBaseDir)).resolves.toBe(
      '<p>saved</p>',
    );
    for (const item of retained)
      expect(readFileSync(item, 'utf8')).toBe('keep');
    await expect(
      source.removeTransferredSession(SESSION_ID, vi.fn()),
    ).resolves.toBe(false);
  });

  it('does not rewrite a draft directory failure as report state', async () => {
    const file = writeTranscript();
    const chats = source.getChatsDirForArchiveState('active');
    const reportDrafts = path.join(path.dirname(chats), 'report-drafts');
    writeFileSync(reportDrafts, 'occupied');
    await expect(
      source.removeTransferredSession(SESSION_ID, vi.fn()),
    ).rejects.toThrow('Invalid report directory');
    expect(readFileSync(file, 'utf8')).toContain('"uuid":"a1"');
  });

  it('keeps the transcript when source removal finds a PR binding', async () => {
    const file = writeTranscript();
    const prFile = source.getPrSessionPathForArchiveState(SESSION_ID, 'active');
    await upsertSessionPr(prFile, {
      number: 42,
      url: 'https://github.com/example/project/pull/42',
      role: 'review',
    });
    const transcript = readFileSync(file);
    const bindings = readFileSync(prFile);

    await expect(
      source.removeTransferredSession(SESSION_ID, vi.fn()),
    ).rejects.toBeInstanceOf(SessionTransferPrBindingsError);
    expect(readFileSync(file)).toEqual(transcript);
    expect(readFileSync(prFile)).toEqual(bindings);
  });

  it('rejects a competing writer and an archived copy without changing either history', async () => {
    const file = writeTranscript();
    const original = readFileSync(file, 'utf8');
    const writer = await source.acquireSessionWriterLease(SESSION_ID, {
      processKind: 'acp',
      reclaimPolicy: 'never',
    });
    try {
      await expect(
        source.removeTransferredSession(SESSION_ID, vi.fn()),
      ).rejects.toBeInstanceOf(SessionWriterConflictError);
      await writer.assertOwnedAndUnchanged();
    } finally {
      await writer.release();
    }
    const archived = path.join(
      path.dirname(file),
      'archive',
      path.basename(file),
    );
    mkdirSync(path.dirname(archived));
    writeFileSync(archived, original);
    await expect(
      source.removeTransferredSession(SESSION_ID, vi.fn()),
    ).rejects.toBeInstanceOf(SessionTranscriptChangedError);
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(readFileSync(archived, 'utf8')).toBe(original);
    expect(readSessionArchiveGeneration(file)).toBeUndefined();
  });

  it('does not clear metadata of a session recreated while the removal is syncing', async () => {
    const file = writeTranscript();
    const title = sessionTitleSidecarPath(path.dirname(file), SESSION_ID);
    const unlink = fs.unlinkSync;
    vi.spyOn(fs, 'unlinkSync').mockImplementation((name) => {
      unlink(name);
      if (name === file) {
        writeTranscript();
        writeFileSync(title, 'new session title');
      }
    });
    await expect(
      source.removeTransferredSession(SESSION_ID, vi.fn()),
    ).rejects.toBeInstanceOf(SessionTranscriptChangedError);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(title, 'utf8')).toBe('new session title');
  });

  it('rechecks ownership immediately before unlinking a transferred transcript', async () => {
    const file = writeTranscript();
    const lock = getSessionWriterLockPath(runtimeBaseDir, SESSION_ID);
    const reject = new Error('workspace changed');
    await expect(
      source.removeTransferredSession(SESSION_ID, () => {
        if (existsSync(lock)) throw reject;
      }),
    ).rejects.toBe(reject);
    expect(existsSync(file)).toBe(true);
    expect(readSessionArchiveGeneration(file)).toBeUndefined();
    expect(existsSync(lock)).toBe(false);
  });

  async function legacyRecorder(resumed: boolean) {
    const { ChatRecordingService } = await import('./chatRecordingService.js');
    const file = resumed
      ? writeTranscript()
      : source.getSessionTranscriptPath(SESSION_ID);
    const loaded = resumed ? await source.loadSession(SESSION_ID) : undefined;
    if (resumed) expect(loaded).toBeDefined();
    const config = {
      getResumedSessionData: () => loaded,
      getSessionService: () => source,
      getSessionId: () => SESSION_ID,
      getProjectRoot: () => sourceRoot,
      getCliVersion: () => '1.0.0',
      getModel: () => 'test',
      getAuthType: () => 'test',
      getApprovalMode: () => 'default',
      storage: new Storage(sourceRoot, runtimeBaseDir),
    };
    const recorder = new ChatRecordingService(
      config as unknown as ConstructorParameters<
        typeof ChatRecordingService
      >[0],
      undefined,
      false,
    );
    return { file, recorder, config };
  }

  it.each([false, true])(
    'moves resumed history claims on a storage switch (transcript claim fails=%s)',
    async (failClaim) => {
      const { recorder, config } = await legacyRecorder(true);
      const nextRoot = path.join(root, 'next');
      const next = new SessionService(nextRoot, { runtimeBaseDir });
      const probe = (sessionId?: string) =>
        withHistoryMaintenance(
          runtimeBaseDir,
          nextRoot,
          async () => true,
          sessionId
            ? { transcript: next.getSessionTranscriptPath(sessionId) }
            : undefined,
        );
      try {
        config.storage = new Storage(nextRoot, runtimeBaseDir);
        if (failClaim) {
          vi.spyOn(fs, 'mkdtempSync').mockImplementationOnce(() => {
            throw new Error('cannot claim transcript');
          });
        }
        recorder.resetStoragePaths();
        await expect(
          source.removeTransferredSession(SESSION_ID, vi.fn()),
        ).resolves.toBe(true);
        await expect(probe()).rejects.toBeInstanceOf(HistoryBusyError);
        await expect(probe(SESSION_ID)).rejects.toBeInstanceOf(
          HistoryBusyError,
        );
        if (failClaim) {
          await expect(probe(CHILD_ID)).rejects.toBeInstanceOf(
            HistoryBusyError,
          );
        } else {
          await expect(probe(CHILD_ID)).resolves.toBe(true);
        }
      } finally {
        await recorder.close();
      }
      await expect(probe()).resolves.toBe(true);
      await expect(probe(SESSION_ID)).resolves.toBe(true);
    },
  );

  it.each([false, true])(
    'keeps a legacy recorder writable when transfer cleanup is refused (resumed=%s)',
    async (resumed) => {
      const { file, recorder } = await legacyRecorder(resumed);
      try {
        if (resumed) {
          await expect(
            withHistoryMaintenance(
              runtimeBaseDir,
              sourceRoot,
              async () => true,
            ),
          ).rejects.toBeInstanceOf(HistoryBusyError);
          await expect(
            source.removeTransferredSession(SESSION_ID, vi.fn()),
          ).rejects.toBeInstanceOf(HistoryBusyError);
        }
        recorder.recordUserMessage('new prompt');
        await recorder.flush();
        const other = writeTranscript(CHILD_ID);
        const release = holdHistoryOwner(runtimeBaseDir, sourceRoot, 'runtime');
        try {
          await expect(
            source.removeTransferredSession(CHILD_ID, vi.fn()),
          ).resolves.toBe(true);
          expect(existsSync(other)).toBe(false);
        } finally {
          release?.();
        }
        await expect(
          source.removeTransferredSession(SESSION_ID, vi.fn()),
        ).rejects.toBeInstanceOf(HistoryBusyError);
        recorder.recordAssistantTurn({ model: 'test', message: 'late reply' });
        await recorder.flush();
        expect(readFileSync(file, 'utf8')).toContain('late reply');
      } finally {
        await recorder.close();
      }
      await expect(
        source.removeTransferredSession(SESSION_ID, vi.fn()),
      ).resolves.toBe(true);
    },
  );
});
