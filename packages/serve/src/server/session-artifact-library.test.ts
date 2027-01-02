/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getHarnessSessionFilePath } from '@qwen-code/qwen-code-core/services/harness-transcript-io.js';
import {
  hasArtifactScanHelper,
  resetSessionArtifactScannerForTesting,
  setSessionArtifactScanSpawnForTesting,
} from '@qwen-code/qwen-code-core/services/session-artifact-scanner.js';
import {
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  stableSessionArtifactId,
} from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  SessionConflictError,
  SessionNotFoundError,
} from '../acp-session-bridge.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { SessionTranscriptTooLargeError } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  artifactLibraryMemberError,
  readPersistedWorkspaceArtifactLibrary,
  readPersistedWorkspaceSessionMetadata,
} from './session-artifact-library.js';
import { WorkspaceArtifactCache } from './workspace-artifact-cache.js';

const id = '550e8400-e29b-41d4-a716-446655440000';
const createdAt = '2026-10-20T00:00:00Z';
let root: string;
let runtime: WorkspaceRuntime;
let chats: string;
let file: string;

function record(uuid: string, fields: Record<string, unknown>) {
  return (
    JSON.stringify({
      uuid,
      parentUuid: null,
      sessionId: id,
      cwd: root,
      timestamp: createdAt,
      version: '0.26.1',
      ...fields,
    }) + '\n'
  );
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-artifact-metadata-'));
  runtime = {
    workspaceCwd: root,
    sessionRuntimeBaseDir: path.join(root, 'runtime'),
    bridge: {
      getSessionSummary: vi.fn(() => {
        throw new SessionNotFoundError(id);
      }),
      listWorkspaceSessions: vi.fn(() => []),
    },
  } as unknown as WorkspaceRuntime;
  const storage = new Storage(root, runtime.sessionRuntimeBaseDir);
  chats = path.join(storage.getProjectDir(), 'chats');
  await fs.mkdir(chats, { recursive: true });
  file = path.join(chats, `${id}.jsonl`);
  await fs.writeFile(
    file,
    record('first-prompt', {
      type: 'user',
      message: { role: 'user', parts: [{ text: 'First prompt' }] },
    }),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

describe('artifact library session metadata', () => {
  it('lists cold Harness sessions and refreshes the empty library on archive and removal', async () => {
    await fs.unlink(file);
    const native = getHarnessSessionFilePath(
      runtime.sessionRuntimeBaseDir,
      root,
      id,
    );
    const archived = getHarnessSessionFilePath(
      runtime.sessionRuntimeBaseDir,
      root,
      id,
      'archived',
    );
    await fs.mkdir(path.dirname(archived), { recursive: true });
    await fs.writeFile(
      native,
      record('prompt', {
        type: 'user',
        message: { role: 'user', content: 'Harness prompt' },
      }),
    );
    const cache = new WorkspaceArtifactCache(runtime);
    expect(await cache.read(id)).toMatchObject({
      sessionId: id,
      artifacts: [],
      session: { archiveState: 'active', displayName: 'Harness prompt' },
    });
    expect(await cache.sessionIds()).toEqual([id]);
    await fs.rename(native, archived);
    expect((await cache.read(id)).session.archiveState).toBe('archived');
    await fs.unlink(archived);
    await expect(cache.read(id)).rejects.toBeInstanceOf(SessionNotFoundError);
  });

  it('does not serve an empty library for a mismatched Harness ID', async () => {
    await fs.unlink(file);
    const native = getHarnessSessionFilePath(
      runtime.sessionRuntimeBaseDir,
      root,
      id,
    );
    await fs.mkdir(path.dirname(native), { recursive: true });
    await fs.writeFile(
      native,
      record('prompt', {
        sessionId: '550e8400-e29b-41d4-a716-446655440001',
        type: 'user',
        message: { role: 'user', content: 'Wrong session' },
      }),
    );
    await expect(
      new WorkspaceArtifactCache(runtime).read(id),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
  });

  it('reads original creation, prompt fallback and default source from a cold transcript', async () => {
    const result = await readPersistedWorkspaceArtifactLibrary(runtime, id);
    expect(result.session).toEqual({
      displayName: 'First prompt',
      createdAt,
      archiveState: 'active',
      sourceType: 'default',
    });
    expect(result.artifacts).toEqual([]);
  });

  it('retains resource_inspection attribution and refreshes metadata after rename and archive without replaying cache hits', async () => {
    await fs.appendFile(
      file,
      record('source', {
        type: 'system',
        subtype: 'session_source',
        systemPayload: {
          sourceType: 'resource_inspection',
          sourceId: 'resource-123',
        },
      }),
    );
    const metadataRead = vi.spyOn(
      SessionService.prototype,
      'getSessionListItem',
    );
    const snapshotRead = vi.spyOn(
      SessionService.prototype,
      'readSessionArtifactSnapshot',
    );
    const cache = new WorkspaceArtifactCache(runtime);
    const initial = await cache.read(id);
    expect(initial.session).toMatchObject({
      sourceType: 'resource_inspection',
      sourceId: 'resource-123',
      createdAt,
    });
    expect(await cache.read(id)).toBe(initial);
    expect(metadataRead).toHaveBeenCalledOnce();
    expect(snapshotRead).toHaveBeenCalledOnce();

    const service = new SessionService(root, {
      runtimeBaseDir: runtime.sessionRuntimeBaseDir,
    });
    expect(await service.renameSession(id, 'Renamed task')).toBe(true);
    const renamed = await cache.read(id);
    expect(renamed.session).toEqual({
      ...initial.session,
      displayName: 'Renamed task',
    });
    expect(await cache.read(id)).toBe(renamed);
    expect(metadataRead).toHaveBeenCalledTimes(2);

    await fs.mkdir(path.join(chats, 'archive'));
    await fs.rename(file, path.join(chats, 'archive', `${id}.jsonl`));
    const archived = await cache.read(id);
    expect(archived.session).toEqual({
      ...renamed.session,
      archiveState: 'archived',
    });
    expect(await cache.read(id)).toBe(archived);
    expect(metadataRead).toHaveBeenCalledTimes(3);
    expect(metadataRead).toHaveBeenLastCalledWith(id, 'archived');
    expect(snapshotRead).toHaveBeenCalledTimes(3);
  });

  it('includes an unnamed artifact-only journal with its original creation time', async () => {
    await fs.writeFile(
      file,
      record('artifacts', {
        type: 'system',
        subtype: 'session_artifact_snapshot',
        systemPayload: {
          v: 2,
          sessionId: id,
          sequence: 0,
          recordedAt: createdAt,
          artifacts: [],
          tombstonedIds: [],
          stickyEphemeralIds: [],
        },
      }),
    );
    expect(
      (await readPersistedWorkspaceArtifactLibrary(runtime, id)).session,
    ).toEqual({
      createdAt,
      archiveState: 'active',
      sourceType: 'default',
    });
  });

  it('preserves detailed transcript limit failures for workspace artifact-library members', () => {
    const error = new SessionTranscriptTooLargeError(
      id,
      64 * 1024 * 1024,
      32 * 1024 * 1024,
      {
        dimension: 'artifact_library',
        measuredBytes: 64 * 1024 * 1024,
        retryable: true,
      },
    );
    expect(artifactLibraryMemberError(error)).toEqual({
      status: 413,
      code: 'transcript_too_large',
      message: error.message,
      snapshotSize: 64 * 1024 * 1024,
      maxBytes: 32 * 1024 * 1024,
      dimension: 'artifact_library',
      measuredBytes: 64 * 1024 * 1024,
      retryable: true,
    });
  });

  it('returns absent live persistence without inventing metadata and rejects ambiguous or symlink storage', async () => {
    await fs.unlink(file);
    expect(
      await readPersistedWorkspaceSessionMetadata(runtime, id),
    ).toBeUndefined();
    await fs.writeFile(
      file,
      record('prompt', {
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Prompt' }] },
      }),
    );
    await fs.mkdir(path.join(chats, 'archive'));
    const archived = path.join(chats, 'archive', `${id}.jsonl`);
    await fs.copyFile(file, archived);
    await expect(
      readPersistedWorkspaceSessionMetadata(runtime, id),
    ).rejects.toThrow(SessionConflictError);
    await fs.unlink(file);
    await fs.symlink(path.join(root, 'missing.jsonl'), file);
    await expect(
      readPersistedWorkspaceSessionMetadata(runtime, id),
    ).rejects.toMatchObject({
      reason: 'non_regular',
    });
  });

  it.skipIf(!hasArtifactScanHelper())(
    'scans multiple active and archived cold sessions in a single Rust helper invocation and skips warm cache hits',
    async () => {
      const savedMinFiles = process.env['QWEN_ARTIFACT_SCAN_MIN_FILES'];
      const savedMinBytes = process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'];
      const savedDisable = process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'];
      const savedGlobal = process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
      try {
        delete process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'];
        delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
        process.env['QWEN_ARTIFACT_SCAN_MIN_FILES'] = '2';
        process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'] = String(100 * 1024 * 1024);

        const archiveDir = path.join(chats, 'archive');
        await fs.mkdir(archiveDir, { recursive: true });
        const secondId = '550e8400-e29b-41d4-a716-446655440001';
        const thirdId = '550e8400-e29b-41d4-a716-446655440002';
        const thirdArtifactId = stableSessionArtifactId(
          thirdId,
          'workspace:summary.md',
        );
        await fs.writeFile(
          path.join(chats, `${secondId}.jsonl`),
          JSON.stringify({
            uuid: 'u2',
            parentUuid: null,
            sessionId: secondId,
            cwd: root,
            timestamp: createdAt,
            version: '0.29.5',
            type: 'user',
            message: { role: 'user', parts: [{ text: 'Second prompt' }] },
          }) + '\n',
        );
        await fs.writeFile(
          path.join(archiveDir, `${thirdId}.jsonl`),
          [
            {
              uuid: 'u3',
              parentUuid: null,
              sessionId: thirdId,
              cwd: root,
              timestamp: createdAt,
              version: '0.29.5',
              type: 'user',
              message: { role: 'user', parts: [{ text: 'Third prompt' }] },
            },
            {
              uuid: 'art3',
              parentUuid: 'u3',
              sessionId: thirdId,
              cwd: root,
              timestamp: createdAt,
              version: '0.29.5',
              type: 'system',
              subtype: 'session_artifact_event',
              systemPayload: {
                v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
                sessionId: thirdId,
                sequence: 1,
                recordedAt: createdAt,
                changes: [
                  {
                    action: 'created',
                    artifactId: thirdArtifactId,
                    artifact: {
                      id: thirdArtifactId,
                      title: 'Summary',
                      kind: 'file',
                      storage: 'workspace',
                      workspacePath: 'summary.md',
                      source: 'tool',
                      status: 'available',
                      retention: 'restorable',
                      clientRetained: false,
                      createdAt,
                      updatedAt: createdAt,
                    },
                  },
                ],
              },
            },
          ]
            .map((entry) => JSON.stringify(entry))
            .join('\n') + '\n',
        );

        let spawnCount = 0;
        setSessionArtifactScanSpawnForTesting(((
          ...args: Parameters<typeof spawn>
        ) => {
          spawnCount += 1;
          return spawn(...args);
        }) as typeof spawn);

        const cache = new WorkspaceArtifactCache(runtime);
        const ids = [id, secondId, thirdId];
        const closeEmitter = new EventEmitter() as EventEmitter & {
          writableEnded: boolean;
        };
        closeEmitter.writableEnded = false;

        const firstBatch = await cache.runBatchRead(
          ids,
          () => Promise.all(ids.map((sessionId) => cache.read(sessionId))),
          { cancelOnClose: closeEmitter },
        );
        expect(spawnCount).toBe(1);
        expect(firstBatch[0]?.artifacts).toEqual([]);
        expect(firstBatch[1]?.artifacts).toEqual([]);
        expect(firstBatch[2]?.artifacts.map((a) => a.id)).toEqual([
          thirdArtifactId,
        ]);
        expect(firstBatch[2]?.session.archiveState).toBe('archived');
        expect(closeEmitter.listenerCount('close')).toBe(0);

        // Second batch hits warm cold cache entries -> 0 helper spawns.
        const secondBatch = await cache.runBatchRead(ids, () =>
          Promise.all(ids.map((sessionId) => cache.read(sessionId))),
        );
        expect(spawnCount).toBe(1);
        expect(secondBatch).toEqual(firstBatch);

        // Disconnect via cancelOnClose kills the in-flight batch helper and
        // never spawns replacement single-session helpers for in-flight reads.
        const freshCache = new WorkspaceArtifactCache(runtime);
        process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'] = '0';
        let spawnsDuringDisconnect = 0;
        let fakeKill: ReturnType<typeof vi.fn> | undefined;
        setSessionArtifactScanSpawnForTesting((() => {
          spawnsDuringDisconnect += 1;
          const child = new EventEmitter() as EventEmitter & {
            stdin: PassThrough;
            stdout: PassThrough;
            killed: boolean;
            exitCode: number | null;
            signalCode: NodeJS.Signals | null;
            kill: ReturnType<typeof vi.fn>;
          };
          child.stdin = new PassThrough();
          child.stdout = new PassThrough();
          child.killed = false;
          child.exitCode = null;
          child.signalCode = null;
          fakeKill = vi.fn(() => {
            child.killed = true;
            return true;
          });
          child.kill = fakeKill;
          return child;
        }) as unknown as typeof spawn);

        const disconnectEmitter = new EventEmitter() as EventEmitter & {
          writableEnded: boolean;
          destroyed: boolean;
        };
        disconnectEmitter.writableEnded = false;
        disconnectEmitter.destroyed = false;

        const disconnectBatch = await freshCache.runBatchRead(
          ids,
          async () => {
            const inFlight = Promise.all(
              ids.map((sessionId) => freshCache.read(sessionId)),
            );
            disconnectEmitter.destroyed = true;
            disconnectEmitter.emit('close');
            return await inFlight;
          },
          { cancelOnClose: disconnectEmitter },
        );
        expect(fakeKill).toHaveBeenCalledOnce();
        expect(spawnsDuringDisconnect).toBe(1);
        expect(disconnectBatch[2]?.artifacts.map((a) => a.id)).toEqual([
          thirdArtifactId,
        ]);

        // Ownership isolation: two workspaces whose sanitizeCwd collides onto
        // the same chats directory + a session owned live by another workspace.
        // Only Workspace A's owned cold transcripts may be sent to the helper.
        const collideRoot = await fs.mkdtemp(
          path.join(os.tmpdir(), 'qwen-collide-art-'),
        );
        try {
          const wsA = path.join(collideRoot, 'proj_one');
          const wsB = path.join(collideRoot, 'proj-one');
          await fs.mkdir(wsA);
          await fs.mkdir(wsB);
          const storageA = new Storage(wsA, runtime.sessionRuntimeBaseDir);
          const storageB = new Storage(wsB, runtime.sessionRuntimeBaseDir);
          expect(storageA.getProjectDir()).toBe(storageB.getProjectDir());
          const sharedChats = path.join(storageA.getProjectDir(), 'chats');
          await fs.mkdir(sharedChats, { recursive: true });

          const ownedA1 = '550e8400-e29b-41d4-a716-446655440101';
          const ownedA2 = '550e8400-e29b-41d4-a716-446655440102';
          const foreignB = '550e8400-e29b-41d4-a716-446655440103';
          const liveOtherWs = '550e8400-e29b-41d4-a716-446655440104';
          const truncatedUnknown = '550e8400-e29b-41d4-a716-446655440105';
          const throwingOwnerId = '550e8400-e29b-41d4-a716-446655440106';
          const writeTranscript = (sid: string, cwdVal: string) =>
            fs.writeFile(
              path.join(sharedChats, `${sid}.jsonl`),
              JSON.stringify({
                uuid: `u-${sid}`,
                parentUuid: null,
                sessionId: sid,
                cwd: cwdVal,
                timestamp: createdAt,
                version: '0.29.5',
                type: 'user',
                message: { role: 'user', parts: [{ text: sid }] },
              }) + '\n',
            );
          await Promise.all([
            writeTranscript(ownedA1, wsA),
            writeTranscript(ownedA2, wsA),
            writeTranscript(foreignB, wsB),
            writeTranscript(liveOtherWs, wsA),
            fs.writeFile(
              path.join(sharedChats, `${truncatedUnknown}.jsonl`),
              '{"uuid":"trunc","type":"user"',
            ),
            writeTranscript(throwingOwnerId, wsA),
          ]);

          const runtimeA = {
            ...runtime,
            workspaceCwd: wsA,
            bridge: {
              ...runtime.bridge,
              listWorkspaceSessions: vi.fn(() => []),
              getSessionSummary: vi.fn((sid: string) => {
                throw new SessionNotFoundError(sid);
              }),
            },
          } as unknown as WorkspaceRuntime;

          const sentSessionIds: string[] = [];
          setSessionArtifactScanSpawnForTesting(((
            ...args: Parameters<typeof spawn>
          ) => {
            const realChild = spawn(...args);
            const stdin = realChild.stdin!;
            const origEnd = stdin.end.bind(stdin);
            stdin.end = ((chunk?: unknown, ...rest: unknown[]) => {
              if (typeof chunk === 'string') {
                for (const line of chunk.trim().split('\n')) {
                  if (!line) continue;
                  const parsed = JSON.parse(line) as {
                    expectedSessionId: string;
                  };
                  sentSessionIds.push(parsed.expectedSessionId);
                }
              }
              return (origEnd as (...a: unknown[]) => unknown)(chunk, ...rest);
            }) as typeof stdin.end;
            return realChild;
          }) as typeof spawn);

          const cacheA = new WorkspaceArtifactCache(runtimeA);
          const queryIds = [
            ownedA1,
            ownedA2,
            foreignB,
            liveOtherWs,
            truncatedUnknown,
            throwingOwnerId,
          ];
          await cacheA.runBatchRead(
            queryIds,
            () =>
              Promise.all([ownedA1, ownedA2].map((sid) => cacheA.read(sid))),
            {
              canPrefetchSession: (sid) => {
                if (sid === throwingOwnerId) {
                  throw new Error('bridge lookup boom');
                }
                return sid !== liveOtherWs;
              },
            },
          );
          expect(sentSessionIds.sort()).toEqual([ownedA1, ownedA2].sort());
          expect(sentSessionIds).not.toContain(foreignB);
          expect(sentSessionIds).not.toContain(liveOtherWs);
          expect(sentSessionIds).not.toContain(truncatedUnknown);
          expect(sentSessionIds).not.toContain(throwingOwnerId);
        } finally {
          await fs.rm(collideRoot, { recursive: true, force: true });
        }
      } finally {
        resetSessionArtifactScannerForTesting();
        if (savedMinFiles === undefined)
          delete process.env['QWEN_ARTIFACT_SCAN_MIN_FILES'];
        else process.env['QWEN_ARTIFACT_SCAN_MIN_FILES'] = savedMinFiles;
        if (savedMinBytes === undefined)
          delete process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'];
        else process.env['QWEN_ARTIFACT_SCAN_MIN_BYTES'] = savedMinBytes;
        if (savedDisable === undefined)
          delete process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'];
        else process.env['QWEN_DISABLE_RUST_ARTIFACT_SCAN'] = savedDisable;
        if (savedGlobal === undefined)
          delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
        else process.env['QWEN_DISABLE_RUST_SESSION_SCAN'] = savedGlobal;
      }
    },
  );
});
