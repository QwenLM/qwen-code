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
  const flushSessionTranscript = vi.fn(async () => {});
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
      const status =
        err instanceof SessionNotFoundError
          ? 404
          : err && typeof err === 'object' && 'statusCode' in err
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
