/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express, { type Response } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  SessionTranscriptReader,
  resetSessionTranscriptIndexCacheForTest,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  MAX_SESSION_BOOKMARKS,
  sessionBookmarksSidecarPath,
  writeSessionBookmarksSidecar,
} from '@qwen-code/qwen-code-core/services/session-bookmarks-sidecar.js';
import {
  SessionArchivedError,
  SessionConflictError,
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import { registerSessionRoutes } from './session.js';

function makeBridge(opts: { liveSessionIds?: ReadonlySet<string> } = {}) {
  const flushSessionTranscript = vi.fn(async (_sessionId: string) => {});
  const bridge = {
    getSessionSummary: vi.fn((sessionId: string) => {
      if (opts.liveSessionIds?.has(sessionId)) {
        return { sessionId, hasActivePrompt: false };
      }
      throw new SessionNotFoundError(sessionId);
    }),
    getSessionTranscriptPage: vi.fn(async () => ({ records: [] })),
    getSessionTurnIndexPage: vi.fn(async () => ({ turns: [] })),
    flushSessionTranscript,
  } as unknown as AcpSessionBridge;
  return { bridge, flushSessionTranscript };
}

function makeRuntime(opts: {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
  trusted: boolean;
  runtimeBaseDir: string;
  liveSessionIds?: ReadonlySet<string>;
}) {
  const { bridge, flushSessionTranscript } = makeBridge({
    liveSessionIds: opts.liveSessionIds,
  });
  const runtime = {
    workspaceId: opts.workspaceId,
    workspaceCwd: opts.workspaceCwd,
    primary: opts.primary,
    trusted: opts.trusted,
    bridge,
    sessionRuntimeBaseDir: opts.runtimeBaseDir,
    routeFileSystemFactory: {
      forRequest: vi.fn(),
      assertCanWrite: vi.fn(),
    } as WorkspaceFileSystemFactory,
  } as WorkspaceRuntime;
  return { runtime, flushSessionTranscript };
}

function makeApp(runtimes: WorkspaceRuntime[]) {
  const app = express();
  app.use(express.json());
  const registry = createWorkspaceRegistry(runtimes);
  const primary = registry.primary;
  registerSessionRoutes(app, {
    boundWorkspace: primary.workspaceCwd,
    bridge: primary.bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: async (_sessionIds, fn) => await fn(),
    } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError: (res: Response, err: unknown) => {
      if (err instanceof SessionNotFoundError) {
        res.status(404).json({
          error: err.message,
          code: err.code,
          sessionId: err.sessionId,
        });
        return;
      }
      if (err instanceof SessionArchivedError) {
        res.status(409).json({
          error: err.message,
          code: 'session_archived',
          sessionId: err.sessionId,
        });
        return;
      }
      if (err instanceof SessionConflictError) {
        res.status(409).json({
          error: err.message,
          code: 'session_conflict',
          sessionId: err.sessionId,
        });
        return;
      }
      const status =
        err && typeof err === 'object' && 'statusCode' in err
          ? Number((err as { statusCode?: number }).statusCode ?? 500)
          : 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : String(err),
      });
    },
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });
  return app;
}

async function writeTurns(
  workspaceCwd: string,
  sessionId: string,
  turns: Array<{ uuid: string; text: string; timestamp: string }>,
): Promise<string> {
  const reader = new SessionTranscriptReader(workspaceCwd);
  const filePath = reader.getSessionFilePath(sessionId);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  let parentUuid: string | null = null;
  const lines: string[] = [];
  for (const [index, turn] of turns.entries()) {
    const replyUuid = `a-${index + 1}`;
    lines.push(
      JSON.stringify({
        uuid: turn.uuid,
        parentUuid,
        sessionId,
        timestamp: turn.timestamp,
        type: 'user',
        cwd: workspaceCwd,
        version: '0.30.5',
        message: { role: 'user', parts: [{ text: turn.text }] },
      }),
      JSON.stringify({
        uuid: replyUuid,
        parentUuid: turn.uuid,
        sessionId,
        timestamp: turn.timestamp,
        type: 'assistant',
        cwd: workspaceCwd,
        version: '0.30.5',
        message: { role: 'model', parts: [{ text: `reply ${index + 1}` }] },
      }),
    );
    parentUuid = replyUuid;
  }
  await fs.writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  return filePath;
}

describe('session turn bookmark routes', () => {
  let tmpDir: string;
  let runtimeDir: string;
  let prevRuntimeDir: string;

  beforeEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'serve-bookmarks-'));
    runtimeDir = path.join(tmpDir, 'runtime');
    await fs.mkdir(runtimeDir, { recursive: true });
    prevRuntimeDir = Storage.getRuntimeBaseDir();
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    Storage.setRuntimeBaseDir(prevRuntimeDir);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('adds, resolves in ascending ordinal order, deduplicates, prunes deleted turns, and removes bookmarks', async () => {
    const sessionId = '33333333-3333-4333-8333-333333333331';
    const primaryCwd = path.join(tmpDir, 'primary');
    await fs.mkdir(primaryCwd, { recursive: true });
    await writeTurns(primaryCwd, sessionId, [
      {
        uuid: 'u-1',
        text: 'First turn prompt',
        timestamp: '2026-12-10T10:00:00.000Z',
      },
      {
        uuid: 'u-2',
        text: 'Second turn prompt',
        timestamp: '2026-12-10T11:00:00.000Z',
      },
      {
        uuid: 'u-3',
        text: 'Third turn prompt',
        timestamp: '2026-12-10T12:00:00.000Z',
      },
    ]);
    const { runtime, flushSessionTranscript } = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: primaryCwd,
      primary: true,
      trusted: true,
      runtimeBaseDir: runtimeDir,
      liveSessionIds: new Set([sessionId]),
    });
    const app = makeApp([runtime]);

    const initial = await request(app)
      .get(`/session/${sessionId}/turn-index`)
      .query({ limit: '1', includeBookmarks: '1' });
    expect(initial.status).toBe(200);
    expect(initial.body.bookmarks).toEqual([]);

    const plain = await request(app)
      .get(`/session/${sessionId}/turn-index`)
      .query({ limit: '1' });
    expect(plain.status).toBe(200);
    expect(plain.body.bookmarks).toBeUndefined();

    // Add out of ordinal order (u-3 then u-1) and confirm live flush + sorted output.
    const addThird = await request(app).put(
      `/session/${sessionId}/bookmarks/u-3`,
    );
    expect(addThird.status).toBe(200);
    expect(flushSessionTranscript).toHaveBeenCalledWith(sessionId);
    expect(addThird.body.bookmarks).toMatchObject([
      {
        turnId: 'u-3',
        ordinal: 2,
        label: 'Third turn prompt',
        timestamp: '2026-12-10T12:00:00.000Z',
      },
    ]);
    const thirdCreatedAt = addThird.body.bookmarks[0].createdAt as string;

    const addFirst = await request(app).put(
      `/session/${sessionId}/bookmarks/u-1`,
    );
    expect(addFirst.status).toBe(200);
    expect(addFirst.body.bookmarks).toMatchObject([
      { turnId: 'u-1', ordinal: 0, label: 'First turn prompt' },
      {
        turnId: 'u-3',
        ordinal: 2,
        label: 'Third turn prompt',
        createdAt: thirdCreatedAt,
      },
    ]);

    // Idempotent PUT preserves original createdAt.
    const addThirdAgain = await request(app).put(
      `/session/${sessionId}/bookmarks/u-3`,
    );
    expect(addThirdAgain.status).toBe(200);
    expect(addThirdAgain.body.bookmarks[1].createdAt).toBe(thirdCreatedAt);

    // Head turn-index with limit=1 still resolves historical bookmark u-1.
    const indexHead = await request(app)
      .get(`/session/${sessionId}/turn-index`)
      .query({ limit: '1', includeBookmarks: '1' });
    expect(indexHead.status).toBe(200);
    expect(indexHead.body.turns).toHaveLength(1);
    expect(indexHead.body.bookmarks).toMatchObject([
      { turnId: 'u-1', ordinal: 0, label: 'First turn prompt' },
      { turnId: 'u-3', ordinal: 2, label: 'Third turn prompt' },
    ]);

    // Paginated (older-page) requests omit bookmarks even when requested.
    const olderPage = await request(app)
      .get(`/session/${sessionId}/turn-index`)
      .query({
        snapshot: indexHead.body.snapshot,
        start: '0',
        limit: '1',
        includeBookmarks: '1',
      });
    expect(olderPage.status).toBe(200);
    expect(olderPage.body.bookmarks).toBeUndefined();

    // Unknown turn returns 404.
    const missingTurn = await request(app).put(
      `/session/${sessionId}/bookmarks/u-unknown`,
    );
    expect(missingTurn.status).toBe(404);
    expect(missingTurn.body.code).toBe('turn_not_found');

    // Removing a bookmark is idempotent and returns updated list.
    const removed = await request(app).delete(
      `/session/${sessionId}/bookmarks/u-1`,
    );
    expect(removed.status).toBe(200);
    expect(removed.body.bookmarks).toMatchObject([
      { turnId: 'u-3', ordinal: 2, label: 'Third turn prompt' },
    ]);

    const removedAgain = await request(app).delete(
      `/session/${sessionId}/bookmarks/u-1`,
    );
    expect(removedAgain.status).toBe(200);
    expect(removedAgain.body.bookmarks).toHaveLength(1);

    // Rewriting transcript without u-3 prunes it automatically on read.
    await writeTurns(primaryCwd, sessionId, [
      {
        uuid: 'u-1',
        text: 'First turn prompt',
        timestamp: '2026-12-10T10:00:00.000Z',
      },
    ]);
    const afterPrune = await request(app)
      .get(`/session/${sessionId}/turn-index`)
      .query({ limit: '10', includeBookmarks: '1' });
    expect(afterPrune.status).toBe(200);
    expect(afterPrune.body.bookmarks).toEqual([]);
  });

  it('serializes concurrent bookmark writes without losing entries and enforces the cap', async () => {
    const sessionId = '33333333-3333-4333-8333-333333333332';
    const primaryCwd = path.join(tmpDir, 'concurrent');
    await fs.mkdir(primaryCwd, { recursive: true });
    await writeTurns(primaryCwd, sessionId, [
      { uuid: 'u-1', text: 'Turn 1', timestamp: '2026-12-10T10:00:00.000Z' },
      { uuid: 'u-2', text: 'Turn 2', timestamp: '2026-12-10T10:05:00.000Z' },
      { uuid: 'u-3', text: 'Turn 3', timestamp: '2026-12-10T10:10:00.000Z' },
    ]);
    const { runtime } = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: primaryCwd,
      primary: true,
      trusted: true,
      runtimeBaseDir: runtimeDir,
    });
    const app = makeApp([runtime]);

    const responses = await Promise.all([
      request(app).put(`/session/${sessionId}/bookmarks/u-1`),
      request(app).put(`/session/${sessionId}/bookmarks/u-2`),
      request(app).put(`/session/${sessionId}/bookmarks/u-3`),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(200);
    }
    const finalIndex = await request(app)
      .get(`/session/${sessionId}/turn-index`)
      .query({ includeBookmarks: '1' });
    expect(
      finalIndex.body.bookmarks.map((item: { turnId: string }) => item.turnId),
    ).toEqual(['u-1', 'u-2', 'u-3']);

    // Filling sidecar with MAX_SESSION_BOOKMARKS valid turns makes the next distinct turn return 409.
    const capSessionId = '33333333-3333-4333-8333-333333333334';
    await writeTurns(
      primaryCwd,
      capSessionId,
      Array.from({ length: MAX_SESSION_BOOKMARKS + 1 }, (_, i) => ({
        uuid: `cap-${i}`,
        text: `Cap turn ${i}`,
        timestamp: '2026-12-10T10:00:00.000Z',
      })),
    );
    const reader = new SessionTranscriptReader(primaryCwd);
    const sidecarFor = (id: string) =>
      sessionBookmarksSidecarPath(
        path.dirname(reader.getSessionFilePath(id)),
        id,
      );
    writeSessionBookmarksSidecar(
      sidecarFor(capSessionId),
      Array.from({ length: MAX_SESSION_BOOKMARKS }, (_, i) => ({
        turnId: `cap-${i}`,
        createdAt: '2026-12-10T00:00:00.000Z',
      })),
    );
    const overflow = await request(app).put(
      `/session/${capSessionId}/bookmarks/cap-${MAX_SESSION_BOOKMARKS}`,
    );
    expect(overflow.status).toBe(409);
    expect(overflow.body.code).toBe('session_bookmark_limit_exceeded');

    // Stale orphan sidecar entries are pruned before enforcing the cap on write.
    writeSessionBookmarksSidecar(
      sidecarFor(sessionId),
      Array.from({ length: MAX_SESSION_BOOKMARKS }, (_, i) => ({
        turnId: `stale-${i}`,
        createdAt: '2026-12-10T00:00:00.000Z',
      })),
    );
    const prunedAdd = await request(app).put(
      `/session/${sessionId}/bookmarks/u-1`,
    );
    expect(prunedAdd.status).toBe(200);
    expect(
      prunedAdd.body.bookmarks.map((item: { turnId: string }) => item.turnId),
    ).toEqual(['u-1']);
  });

  it('rejects invalid bookmark turn ids without creating a sidecar', async () => {
    const sessionId = '33333333-3333-4333-8333-333333333335';
    const primaryCwd = path.join(tmpDir, 'invalid-anchor');
    await fs.mkdir(primaryCwd, { recursive: true });
    await writeTurns(primaryCwd, sessionId, [
      { uuid: 'u-1', text: 'Turn 1', timestamp: '2026-12-10T10:00:00.000Z' },
    ]);
    const { runtime } = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: primaryCwd,
      primary: true,
      trusted: true,
      runtimeBaseDir: runtimeDir,
    });
    const app = makeApp([runtime]);
    const longTurnId = 'x'.repeat(201);
    const sidecarPath = sessionBookmarksSidecarPath(
      path.dirname(
        new SessionTranscriptReader(primaryCwd).getSessionFilePath(sessionId),
      ),
      sessionId,
    );

    for (const method of ['put', 'delete'] as const) {
      for (const turnId of ['   ', longTurnId]) {
        const response = await request(app)[method](
          `/session/${sessionId}/bookmarks/${encodeURIComponent(turnId)}`,
        );
        expect(response.status).toBe(400);
        expect(response.body.code).toBe('invalid_turn_anchor');
      }
    }
    await expect(fs.access(sidecarPath)).rejects.toThrow();
  });

  it('holds a second bookmark mutation until the first live flush resolves', async () => {
    const sessionId = '33333333-3333-4333-8333-333333333339';
    const primaryCwd = path.join(tmpDir, 'serialized-live');
    await fs.mkdir(primaryCwd, { recursive: true });
    await writeTurns(primaryCwd, sessionId, [
      { uuid: 'u-1', text: 'Turn 1', timestamp: '2026-12-10T10:00:00.000Z' },
      { uuid: 'u-2', text: 'Turn 2', timestamp: '2026-12-10T10:05:00.000Z' },
    ]);
    const { runtime, flushSessionTranscript } = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: primaryCwd,
      primary: true,
      trusted: true,
      runtimeBaseDir: runtimeDir,
      liveSessionIds: new Set([sessionId]),
    });
    const app = makeApp([runtime]);

    let releaseFlush!: () => void;
    flushSessionTranscript.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseFlush = resolve;
        }),
    );
    const firstPromise = request(app)
      .put(`/session/${sessionId}/bookmarks/u-1`)
      .then((response) => response);
    await vi.waitFor(() =>
      expect(flushSessionTranscript).toHaveBeenCalledTimes(1),
    );
    const secondPromise = request(app)
      .put(`/session/${sessionId}/bookmarks/u-2`)
      .then((response) => response);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(flushSessionTranscript).toHaveBeenCalledTimes(1);
    releaseFlush();

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(flushSessionTranscript).toHaveBeenCalledTimes(2);
    const finalIndex = await request(app)
      .get(`/session/${sessionId}/turn-index`)
      .query({ includeBookmarks: '1' });
    expect(
      finalIndex.body.bookmarks.map((item: { turnId: string }) => item.turnId),
    ).toEqual(['u-1', 'u-2']);
  });

  it('maps archived, missing, and conflicting sessions to lifecycle responses for bookmark mutations', async () => {
    const primaryCwd = path.join(tmpDir, 'lifecycle');
    const secondaryCwd = path.join(tmpDir, 'lifecycle-secondary');
    await fs.mkdir(primaryCwd, { recursive: true });
    await fs.mkdir(secondaryCwd, { recursive: true });
    const { runtime } = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: primaryCwd,
      primary: true,
      trusted: true,
      runtimeBaseDir: runtimeDir,
    });
    // A single ordinary runtime resolves an exact active/archive conflict to
    // the active copy; a second ordinary runtime makes the resolver refuse the
    // conflict instead.
    const secondary = makeRuntime({
      workspaceId: 'ws-secondary',
      workspaceCwd: secondaryCwd,
      primary: false,
      trusted: true,
      runtimeBaseDir: runtimeDir,
    }).runtime;
    const app = makeApp([runtime, secondary]);
    const archivePathFor = (activePath: string) =>
      path.join(path.dirname(activePath), 'archive', path.basename(activePath));

    const archivedId = '33333333-3333-4333-8333-333333333336';
    const archivedActive = await writeTurns(primaryCwd, archivedId, [
      {
        uuid: 'u-1',
        text: 'Archived turn',
        timestamp: '2026-12-10T10:00:00.000Z',
      },
    ]);
    const archivedArchived = archivePathFor(archivedActive);
    await fs.mkdir(path.dirname(archivedArchived), { recursive: true });
    await fs.rename(archivedActive, archivedArchived);

    const missingId = '33333333-3333-4333-8333-333333333337';

    const conflictId = '33333333-3333-4333-8333-333333333338';
    const conflictActive = await writeTurns(primaryCwd, conflictId, [
      {
        uuid: 'u-1',
        text: 'Conflicting turn',
        timestamp: '2026-12-10T10:00:00.000Z',
      },
    ]);
    const conflictArchived = archivePathFor(conflictActive);
    await fs.mkdir(path.dirname(conflictArchived), { recursive: true });
    await fs.copyFile(conflictActive, conflictArchived);

    for (const method of ['put', 'delete'] as const) {
      const archived = await request(app)[method](
        `/session/${archivedId}/bookmarks/u-1`,
      );
      expect(archived.status).toBe(409);
      expect(archived.body).toMatchObject({
        code: 'session_archived',
        sessionId: archivedId,
      });

      const missing = await request(app)[method](
        `/session/${missingId}/bookmarks/u-1`,
      );
      expect(missing.status).toBe(404);
      expect(missing.body).toMatchObject({
        code: 'session_not_found',
        sessionId: missingId,
      });

      const conflict = await request(app)[method](
        `/session/${conflictId}/bookmarks/u-1`,
      );
      expect(conflict.status).toBe(409);
      expect(conflict.body).toMatchObject({
        code: 'session_conflict',
        sessionId: conflictId,
      });
    }
  });

  it('classifies transcripts archived or removed while a live session flushes', async () => {
    const primaryCwd = path.join(tmpDir, 'flush-race');
    await fs.mkdir(primaryCwd, { recursive: true });
    const archivePathFor = (activePath: string) =>
      path.join(path.dirname(activePath), 'archive', path.basename(activePath));
    const archivedPutId = '33333333-3333-4333-8333-333333333340';
    const archivedDeleteId = '33333333-3333-4333-8333-333333333341';
    const missingPutId = '33333333-3333-4333-8333-333333333342';
    const missingDeleteId = '33333333-3333-4333-8333-333333333343';
    const activePaths = new Map<string, string>();
    for (const sessionId of [
      archivedPutId,
      archivedDeleteId,
      missingPutId,
      missingDeleteId,
    ]) {
      activePaths.set(
        sessionId,
        await writeTurns(primaryCwd, sessionId, [
          {
            uuid: 'u-1',
            text: 'Race turn',
            timestamp: '2026-12-10T10:00:00.000Z',
          },
        ]),
      );
    }
    const { runtime, flushSessionTranscript } = makeRuntime({
      workspaceId: 'ws-primary',
      workspaceCwd: primaryCwd,
      primary: true,
      trusted: true,
      runtimeBaseDir: runtimeDir,
      liveSessionIds: new Set(activePaths.keys()),
    });
    const app = makeApp([runtime]);
    const archivedIds = new Set([archivedPutId, archivedDeleteId]);
    flushSessionTranscript.mockImplementation(async (sessionId: string) => {
      const activePath = activePaths.get(sessionId)!;
      if (archivedIds.has(sessionId)) {
        const archivedPath = archivePathFor(activePath);
        await fs.mkdir(path.dirname(archivedPath), { recursive: true });
        await fs.rename(activePath, archivedPath);
      } else {
        await fs.rm(activePath);
      }
    });

    for (const [method, archivedId, missingId] of [
      ['put', archivedPutId, missingPutId],
      ['delete', archivedDeleteId, missingDeleteId],
    ] as const) {
      const archived = await request(app)[method](
        `/session/${archivedId}/bookmarks/u-1`,
      );
      expect(archived.status).toBe(409);
      expect(archived.body).toMatchObject({
        code: 'session_archived',
        sessionId: archivedId,
      });

      const missing = await request(app)[method](
        `/session/${missingId}/bookmarks/u-1`,
      );
      expect(missing.status).toBe(404);
      expect(missing.body).toMatchObject({
        code: 'session_not_found',
        sessionId: missingId,
      });
    }
  });

  it('scopes workspace-qualified bookmark routes strictly to the resolved runtime and rejects untrusted secondary workspaces', async () => {
    const sessionId = '33333333-3333-4333-8333-333333333333';
    const primaryCwd = path.join(tmpDir, 'ws-primary');
    const trustedCwd = path.join(tmpDir, 'ws-trusted');
    const untrustedCwd = path.join(tmpDir, 'ws-untrusted');
    await fs.mkdir(primaryCwd, { recursive: true });
    await fs.mkdir(trustedCwd, { recursive: true });
    await fs.mkdir(untrustedCwd, { recursive: true });

    await writeTurns(trustedCwd, sessionId, [
      {
        uuid: 'u-sec',
        text: 'Secondary prompt',
        timestamp: '2026-12-10T10:00:00.000Z',
      },
    ]);
    await writeTurns(untrustedCwd, sessionId, [
      {
        uuid: 'u-untrusted',
        text: 'Untrusted prompt',
        timestamp: '2026-12-10T10:00:00.000Z',
      },
    ]);

    const primary = makeRuntime({
      workspaceId: 'primary-id',
      workspaceCwd: primaryCwd,
      primary: true,
      trusted: true,
      runtimeBaseDir: runtimeDir,
    }).runtime;
    const trusted = makeRuntime({
      workspaceId: 'trusted-id',
      workspaceCwd: trustedCwd,
      primary: false,
      trusted: true,
      runtimeBaseDir: runtimeDir,
    }).runtime;
    const untrusted = makeRuntime({
      workspaceId: 'untrusted-id',
      workspaceCwd: untrustedCwd,
      primary: false,
      trusted: false,
      runtimeBaseDir: runtimeDir,
    }).runtime;

    const app = makeApp([primary, trusted, untrusted]);

    const trustedPut = await request(app).put(
      `/workspaces/trusted-id/session/${sessionId}/bookmarks/u-sec`,
    );
    expect(trustedPut.status).toBe(200);
    expect(trustedPut.body.bookmarks).toMatchObject([
      { turnId: 'u-sec', ordinal: 0, label: 'Secondary prompt' },
    ]);

    const trustedIndex = await request(app)
      .get(`/workspaces/trusted-id/session/${sessionId}/turn-index`)
      .query({ includeBookmarks: '1' });
    expect(trustedIndex.status).toBe(200);
    expect(trustedIndex.body.bookmarks).toMatchObject([
      { turnId: 'u-sec', ordinal: 0, label: 'Secondary prompt' },
    ]);
    const trustedPlainIndex = await request(app).get(
      `/workspaces/trusted-id/session/${sessionId}/turn-index`,
    );
    expect(trustedPlainIndex.status).toBe(200);
    expect(trustedPlainIndex.body.bookmarks).toBeUndefined();

    // Primary must never have received the secondary workspace's bookmark.
    const primarySidecar = sessionBookmarksSidecarPath(
      path.dirname(
        new SessionTranscriptReader(primaryCwd).getSessionFilePath(sessionId),
      ),
      sessionId,
    );
    await expect(fs.access(primarySidecar)).rejects.toThrow();

    // Untrusted secondary workspace must reject mutations (403), never falling back.
    const untrustedPut = await request(app).put(
      `/workspaces/untrusted-id/session/${sessionId}/bookmarks/u-untrusted`,
    );
    expect(untrustedPut.status).toBe(403);

    const untrustedDelete = await request(app).delete(
      `/workspaces/untrusted-id/session/${sessionId}/bookmarks/u-untrusted`,
    );
    expect(untrustedDelete.status).toBe(403);

    const trustedDelete = await request(app).delete(
      `/workspaces/trusted-id/session/${sessionId}/bookmarks/u-sec`,
    );
    expect(trustedDelete.status).toBe(200);
    expect(trustedDelete.body.bookmarks).toEqual([]);
  });
});
