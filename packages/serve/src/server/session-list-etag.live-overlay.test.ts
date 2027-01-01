/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getCronFilePath } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  createWorktreeSessionMarkerExclusive,
  WORKTREE_SESSION_FILE,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { resetSessionScannerCacheForTesting } from '@qwen-code/qwen-code-core/services/session-scanner.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import { registerSessionCatalogRoutes } from '../routes/session-catalog.js';
import { createServeApp } from '../server.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  clearPersistedSessionListCacheForTest,
  invalidateWorkspaceSessionListCache,
  listWorkspaceSessionsForResponse,
} from './session-list.js';
import { clearSessionListEtagCache } from './session-list-etag.js';
import { clearOrganizationSnapshotCache } from './session-list-persisted-baseline.js';

const fsReadTracker = vi.hoisted(() => ({ paths: [] as string[] }));
const cronReadTracker = vi.hoisted(() => ({ reads: 0 }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const wrapped = {
    ...actual,
    readFile: ((...args: unknown[]) => {
      fsReadTracker.paths.push(String(args[0]));
      return (
        actual.readFile as (
          ...a: unknown[]
        ) => ReturnType<typeof actual.readFile>
      )(...args);
    }) as typeof actual.readFile,
    open: ((...args: unknown[]) => {
      const flags = args[1];
      const isRead =
        typeof flags === 'number'
          ? (flags & 3) === 0
          : typeof flags === 'string'
            ? flags === 'r' || flags === 'sr'
            : flags === undefined;
      if (isRead) fsReadTracker.paths.push(String(args[0]));
      return (
        actual.open as (...a: unknown[]) => ReturnType<typeof actual.open>
      )(...args);
    }) as typeof actual.open,
  };
  return { ...wrapped, default: wrapped };
});

vi.mock(
  '@qwen-code/qwen-code-core/services/cronTasksFile.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/cronTasksFile.js')
      >();
    return {
      ...actual,
      readCronTasks: (async (...args: unknown[]) => {
        cronReadTracker.reads += 1;
        return (
          actual.readCronTasks as (
            ...a: unknown[]
          ) => ReturnType<typeof actual.readCronTasks>
        )(...args);
      }) as typeof actual.readCronTasks,
    };
  },
);

async function writeTranscript(
  chatsDir: string,
  workspaceCwd: string,
  sessionId: string,
  options: {
    text?: string;
    timestamp?: string;
    sourceType?: string;
    sourceId?: string;
    includeUserPrompt?: boolean;
  } = {},
): Promise<void> {
  const {
    text = `prompt-${sessionId}`,
    timestamp = '2026-06-01T00:00:00.000Z',
    sourceType,
    sourceId,
    includeUserPrompt = true,
  } = options;
  await fs.mkdir(chatsDir, { recursive: true });
  const lines: string[] = [];
  if (includeUserPrompt) {
    lines.push(
      JSON.stringify({
        uuid: `${sessionId}-u1`,
        parentUuid: null,
        sessionId,
        timestamp,
        type: 'user',
        message: { role: 'user', parts: [{ text }] },
        cwd: workspaceCwd,
      }),
    );
  }
  if (sourceType !== undefined) {
    lines.push(
      JSON.stringify({
        uuid: `${sessionId}-src`,
        parentUuid: includeUserPrompt ? `${sessionId}-u1` : null,
        sessionId,
        timestamp,
        type: 'system',
        subtype: 'session_source',
        systemPayload: {
          sourceType,
          ...(sourceId !== undefined ? { sourceId } : {}),
        },
        cwd: workspaceCwd,
      }),
    );
  }
  await fs.writeFile(
    path.join(chatsDir, `${sessionId}.jsonl`),
    `${lines.join('\n')}\n`,
  );
}

describe('session-list stable persisted page & O(live) overlay', () => {
  let tmpRoot: string;
  let workspaceCwd: string;
  let workspaceB: string;
  let runtimeBaseDir: string;
  let chatsDir: string;
  let chatsDirB: string;
  let liveSessions: BridgeSessionSummary[];
  let liveSessionsB: BridgeSessionSummary[];
  let bridge: AcpSessionBridge;
  let prevRuntimeDir: string | undefined;

  beforeEach(async () => {
    clearPersistedSessionListCacheForTest();
    clearSessionListEtagCache();
    resetSessionScannerCacheForTesting();
    fsReadTracker.paths.length = 0;
    cronReadTracker.reads = 0;
    prevRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'session-list-overlay-'));
    workspaceCwd = await fs.realpath(
      await fs
        .mkdir(path.join(tmpRoot, 'workspace-a'), { recursive: true })
        .then(() => path.join(tmpRoot, 'workspace-a')),
    );
    workspaceB = await fs.realpath(
      await fs
        .mkdir(path.join(tmpRoot, 'workspace-b'), { recursive: true })
        .then(() => path.join(tmpRoot, 'workspace-b')),
    );
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    await fs.mkdir(runtimeBaseDir, { recursive: true });
    process.env['QWEN_RUNTIME_DIR'] = runtimeBaseDir;
    chatsDir = Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      new SessionService(workspaceCwd).getChatsDirForArchiveState('active'),
    );
    chatsDirB = Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      new SessionService(workspaceB).getChatsDirForArchiveState('active'),
    );
    liveSessions = [];
    liveSessionsB = [];
    bridge = {
      listWorkspaceSessions: (cwd: string) =>
        cwd === workspaceB ? [...liveSessionsB] : [...liveSessions],
      isSessionRetirementFenced: () => false,
    } as unknown as AcpSessionBridge;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearPersistedSessionListCacheForTest();
    clearSessionListEtagCache();
    resetSessionScannerCacheForTesting();
    if (prevRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = prevRuntimeDir;
    }
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  function makeApp() {
    const port = 43225;
    const token = 'test-token';
    const app = createServeApp(
      {
        port,
        hostname: '127.0.0.1',
        workspace: workspaceCwd,
        token,
        mode: 'http-bridge',
      },
      undefined,
      {
        bridge,
        boundWorkspace: workspaceCwd,
        primaryWorkspaceTrusted: true,
      },
    );
    return (url: string) =>
      request(app)
        .get(url)
        .set('Host', `127.0.0.1:${port}`)
        .set('Authorization', `Bearer ${token}`);
  }

  it('reuses persisted baseline, org snapshot, sidecars, and cron state on live-only misses without re-reading disk', async () => {
    const sidWorktree = '550e8400-e29b-41d4-a716-446655441001';
    const sidLive = '550e8400-e29b-41d4-a716-446655441002';
    const sidCron = '550e8400-e29b-41d4-a716-446655441003';
    await writeTranscript(chatsDir, workspaceCwd, sidWorktree, {
      text: 'worktree row',
      timestamp: '2026-06-01T00:02:00.000Z',
    });
    await writeTranscript(chatsDir, workspaceCwd, sidLive, {
      text: 'live row',
      timestamp: '2026-06-01T00:03:00.000Z',
    });
    await writeTranscript(chatsDir, workspaceCwd, sidCron, {
      text: '',
      timestamp: '2026-06-01T00:01:00.000Z',
      sourceType: 'scheduled_task',
      sourceId: 'task-1',
      includeUserPrompt: false,
    });

    const wtPath = path.join(workspaceCwd, '.qwen', 'worktrees', 'wt-overlay');
    await fs.mkdir(wtPath, { recursive: true });
    await createWorktreeSessionMarkerExclusive(wtPath, sidWorktree);
    const worktreeMarker = path.join(wtPath, WORKTREE_SESSION_FILE);
    const worktreeSidecar = path.join(chatsDir, `${sidWorktree}.worktree.json`);
    await writeWorktreeSession(worktreeSidecar, {
      slug: 'wt-overlay',
      worktreePath: wtPath,
      worktreeBranch: 'worktree/wt-overlay',
      originalCwd: workspaceCwd,
      originalBranch: 'main',
      worktreeBase: '0'.repeat(40),
      originalHeadCommit: '0'.repeat(40),
    });

    const cronFile = Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      getCronFilePath(workspaceCwd),
    );
    await fs.mkdir(path.dirname(cronFile), { recursive: true });
    await fs.writeFile(
      cronFile,
      JSON.stringify([
        {
          id: 'task-1',
          sessionId: sidCron,
          cron: '0 0 * * *',
          prompt: 'run',
          recurring: true,
          createdAt: 61_000,
          lastFiredAt: 60_000,
        },
      ]),
    );

    await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, async () => {
      const org = new SessionOrganizationService(workspaceCwd);
      await org.updateSessionOrganization(sidWorktree, { isPinned: true });
    });

    liveSessions = [
      {
        sessionId: sidLive,
        cwd: workspaceCwd,
        title: 'live row',
        createdAt: '2026-06-01T00:03:00.000Z',
        updatedAt: '2026-06-01T00:03:00.000Z',
        lastUserPromptAt: '2026-06-01T00:03:00.000Z',
        clientCount: 0,
        hasActivePrompt: false,
      } as unknown as BridgeSessionSummary,
    ];

    // Wait past coarse filesystem mtime tick so org/cron/worktree stamps settle.
    await new Promise((r) => setTimeout(r, 80));

    const get = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=50&sortBy=lastUserPromptAt`;
    // First request populates prompt-time sidecars; settle and prime the fast ETag cache.
    await get(url).expect(200);
    await new Promise((r) => setTimeout(r, 80));
    const first = await get(url).expect(200);
    const etag1 = first.headers['etag'] as string;
    expect(etag1).toBeTruthy();
    expect(
      first.body.sessions.find(
        (s: { sessionId: string }) => s.sessionId === sidWorktree,
      )?.worktree?.branch,
    ).toBe('worktree/wt-overlay');
    expect(
      first.body.sessions.find(
        (s: { sessionId: string }) => s.sessionId === sidCron,
      )?.scheduledTaskPending,
    ).toBe(true);

    const orgReadSpy = vi.spyOn(
      SessionOrganizationService.prototype,
      'readSnapshot',
    );
    expect(cronReadTracker.reads).toBeGreaterThan(0);
    expect(fsReadTracker.paths).toContain(worktreeSidecar);
    expect(fsReadTracker.paths).toContain(worktreeMarker);
    cronReadTracker.reads = 0;
    fsReadTracker.paths.length = 0;

    try {
      // Mutate only volatile live session state (updatedAt + clientCount + active prompt).
      // Advance past the persisted transcript's mtime so laterActivityTimestamp picks it.
      const initialLiveUpdatedAt = first.body.sessions.find(
        (s: { sessionId: string }) => s.sessionId === sidLive,
      )?.updatedAt as string | undefined;
      const baseUpdatedAtMs = Date.parse(initialLiveUpdatedAt ?? '');
      expect(Number.isFinite(baseUpdatedAtMs)).toBe(true);
      const advancedUpdatedAt = new Date(
        Math.max(baseUpdatedAtMs, Date.now()) + 60_000,
      ).toISOString();
      liveSessions = [
        {
          sessionId: sidLive,
          cwd: workspaceCwd,
          title: 'live row',
          createdAt: '2026-06-01T00:03:00.000Z',
          updatedAt: advancedUpdatedAt,
          lastUserPromptAt: '2026-06-01T00:03:00.000Z',
          clientCount: 1,
          hasActivePrompt: true,
        } as unknown as BridgeSessionSummary,
      ];

      const second = await get(url).set('If-None-Match', etag1).expect(200);
      const etag2 = second.headers['etag'] as string;
      expect(etag2).toBeTruthy();
      expect(etag2).not.toBe(etag1);
      expect(orgReadSpy).not.toHaveBeenCalled();
      expect(cronReadTracker.reads).toBe(0);
      expect(fsReadTracker.paths).not.toContain(worktreeSidecar);
      expect(fsReadTracker.paths).not.toContain(worktreeMarker);
      expect(fsReadTracker.paths).not.toContain(cronFile);

      const liveRow = second.body.sessions.find(
        (s: { sessionId: string }) => s.sessionId === sidLive,
      );
      expect(liveRow?.clientCount).toBe(1);
      expect(liveRow?.hasActivePrompt).toBe(true);
      expect(liveRow?.updatedAt).toBe(advancedUpdatedAt);
      expect(
        second.body.sessions.find(
          (s: { sessionId: string }) => s.sessionId === sidWorktree,
        )?.worktree?.branch,
      ).toBe('worktree/wt-overlay');
      expect(
        second.body.sessions.find(
          (s: { sessionId: string }) => s.sessionId === sidCron,
        )?.scheduledTaskPending,
      ).toBe(true);

      // Re-recorded ETag immediately serves fast 304.
      await get(url).set('If-None-Match', etag2).expect(304);
    } finally {
      orgReadSpy.mockRestore();
    }
  });

  it('invalidates cached persisted overlay on worktree removal, org mutation, archive/delete, and preserves exact live promotion/demotion order', async () => {
    const sid1 = '550e8400-e29b-41d4-a716-446655442001';
    const sid2 = '550e8400-e29b-41d4-a716-446655442002';
    const sid3 = '550e8400-e29b-41d4-a716-446655442003';
    const sidOtherWs = '550e8400-e29b-41d4-a716-446655442099';
    await writeTranscript(chatsDir, workspaceCwd, sid1, {
      timestamp: '2026-06-01T00:03:00.000Z',
    });
    await writeTranscript(chatsDir, workspaceCwd, sid2, {
      timestamp: '2026-06-01T00:02:00.000Z',
    });
    await writeTranscript(chatsDir, workspaceCwd, sid3, {
      timestamp: '2026-06-01T00:01:00.000Z',
    });
    await writeTranscript(chatsDirB, workspaceB, sidOtherWs, {
      timestamp: '2026-06-01T00:05:00.000Z',
    });

    const wtPath = path.join(workspaceCwd, '.qwen', 'worktrees', 'wt-inval');
    await fs.mkdir(wtPath, { recursive: true });
    await createWorktreeSessionMarkerExclusive(wtPath, sid1);
    await writeWorktreeSession(path.join(chatsDir, `${sid1}.worktree.json`), {
      slug: 'wt-inval',
      worktreePath: wtPath,
      worktreeBranch: 'worktree/wt-inval',
      originalCwd: workspaceCwd,
      originalBranch: 'main',
      worktreeBase: '0'.repeat(40),
      originalHeadCommit: '0'.repeat(40),
    });

    await new Promise((r) => setTimeout(r, 80));

    const get = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=2&sortBy=lastUserPromptAt`;
    const initial = await get(url).expect(200);
    expect(
      initial.body.sessions.map((s: { sessionId: string }) => s.sessionId),
    ).toEqual([sid1, sid2]);
    expect(initial.body.sessions[0].worktree?.branch).toBe('worktree/wt-inval');
    expect(initial.body.nextCursor).toBeTruthy();

    // Workspace isolation: workspace B returns only its own session.
    const wsB = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceB,
      { view: 'organized', size: 10, sortBy: 'lastUserPromptAt' },
      { runtimeBaseDir },
    );
    expect(wsB.sessions.map((s) => s.sessionId)).toEqual([sidOtherWs]);

    // 1. Live promotion: sid3 (off-page) gets a newer live prompt -> moves to top, sid2 drops to page 2.
    liveSessions = [
      {
        sessionId: sid3,
        cwd: workspaceCwd,
        title: 'promoted',
        createdAt: '2026-06-01T00:01:00.000Z',
        updatedAt: '2026-06-01T00:10:00.000Z',
        lastUserPromptAt: '2026-06-01T00:10:00.000Z',
        clientCount: 1,
        hasActivePrompt: true,
      } as unknown as BridgeSessionSummary,
    ];
    const promoted = await get(url).expect(200);
    expect(
      promoted.body.sessions.map((s: { sessionId: string }) => s.sessionId),
    ).toEqual([sid3, sid1]);
    const page2 = await get(
      `${url}&cursor=${encodeURIComponent(promoted.body.nextCursor)}`,
    ).expect(200);
    expect(
      page2.body.sessions.map((s: { sessionId: string }) => s.sessionId),
    ).toEqual([sid2]);

    // 2. Live demotion: sid3 leaves live -> sid2 returns to page 1.
    liveSessions = [];
    const demoted = await get(url).expect(200);
    expect(
      demoted.body.sessions.map((s: { sessionId: string }) => s.sessionId),
    ).toEqual([sid1, sid2]);

    // 3. External worktree removal invalidates reusable sidecar cache.
    await fs.rm(wtPath, { recursive: true, force: true });
    await new Promise((r) => setTimeout(r, 80));
    const afterWtRemoval = await get(url).expect(200);
    expect(afterWtRemoval.body.sessions[0].worktree).toBeUndefined();

    // 4. Org mutation (pin sid2) invalidates org snapshot & baseline ordering.
    await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, async () => {
      const org = new SessionOrganizationService(workspaceCwd);
      await org.updateSessionOrganization(sid2, { isPinned: true });
    });
    const afterPin = await get(url).expect(200);
    expect(
      afterPin.body.sessions.map((s: { sessionId: string }) => s.sessionId),
    ).toEqual([sid2, sid1]);

    // 5. Archiving sid2 removes it from active list and exposes it in archived list.
    await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, async () => {
      await new SessionService(workspaceCwd).archiveSessions([sid2]);
    });
    await new Promise((r) => setTimeout(r, 80));
    const afterArchive = await get(url).expect(200);
    expect(
      afterArchive.body.sessions.map((s: { sessionId: string }) => s.sessionId),
    ).toEqual([sid1, sid3]);
    const archivedList = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&archiveState=archived&size=10&sortBy=lastUserPromptAt`,
    ).expect(200);
    expect(
      archivedList.body.sessions.map((s: { sessionId: string }) => s.sessionId),
    ).toEqual([sid2]);
  });

  it('reuses persisted sidecars on POST /sessions/catalog live-only misses', async () => {
    const sidWorktree = '550e8400-e29b-41d4-a716-446655443001';
    const sidLive = '550e8400-e29b-41d4-a716-446655443002';
    await writeTranscript(chatsDir, workspaceCwd, sidWorktree, {
      timestamp: '2026-06-01T00:02:00.000Z',
    });
    await writeTranscript(chatsDir, workspaceCwd, sidLive, {
      timestamp: '2026-06-01T00:03:00.000Z',
    });
    const wtPath = path.join(workspaceCwd, '.qwen', 'worktrees', 'wt-cat');
    await fs.mkdir(wtPath, { recursive: true });
    await createWorktreeSessionMarkerExclusive(wtPath, sidWorktree);
    const worktreeMarker = path.join(wtPath, WORKTREE_SESSION_FILE);
    const worktreeSidecar = path.join(chatsDir, `${sidWorktree}.worktree.json`);
    await writeWorktreeSession(worktreeSidecar, {
      slug: 'wt-cat',
      worktreePath: wtPath,
      worktreeBranch: 'worktree/wt-cat',
      originalCwd: workspaceCwd,
      originalBranch: 'main',
      worktreeBase: '0'.repeat(40),
      originalHeadCommit: '0'.repeat(40),
    });
    liveSessions = [
      {
        sessionId: sidLive,
        cwd: workspaceCwd,
        title: 'cat live',
        createdAt: '2026-06-01T00:03:00.000Z',
        updatedAt: '2026-06-01T00:03:00.000Z',
        lastUserPromptAt: '2026-06-01T00:03:00.000Z',
        clientCount: 0,
        hasActivePrompt: false,
      } as unknown as BridgeSessionSummary,
    ];
    await new Promise((r) => setTimeout(r, 80));

    const runtime = {
      workspaceId: 'ws-a',
      workspaceCwd,
      sessionRuntimeBaseDir: runtimeBaseDir,
      primary: true,
      trusted: true,
      bridge,
      env: { effectiveEnv: process.env },
    } as unknown as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([runtime]);
    const app = express();
    app.use(express.json());
    registerSessionCatalogRoutes(app, registry);

    const body = {
      workspaces: [{ workspace: workspaceCwd }],
      options: { view: 'organized', size: 20, sortBy: 'lastUserPromptAt' },
    };
    await request(app).post('/sessions/catalog').send(body).expect(200);
    await new Promise((r) => setTimeout(r, 80));
    const first = await request(app)
      .post('/sessions/catalog')
      .send(body)
      .expect(200);
    const etag1 = first.body.workspaces[0].etag as string;
    expect(etag1).toBeTruthy();
    expect(
      first.body.workspaces[0].sessions.find(
        (s: { sessionId: string }) => s.sessionId === sidWorktree,
      )?.worktree?.branch,
    ).toBe('worktree/wt-cat');

    expect(fsReadTracker.paths).toContain(worktreeSidecar);
    expect(fsReadTracker.paths).toContain(worktreeMarker);
    fsReadTracker.paths.length = 0;
    const realDateNow = Date.now.bind(Date);
    let clockOffsetMs = 0;
    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => realDateNow() + clockOffsetMs);

    try {
      liveSessions = [
        {
          sessionId: sidLive,
          cwd: workspaceCwd,
          title: 'cat live',
          createdAt: '2026-06-01T00:03:00.000Z',
          updatedAt: '2026-06-01T00:03:30.000Z',
          lastUserPromptAt: '2026-06-01T00:03:00.000Z',
          clientCount: 1,
          hasActivePrompt: true,
        } as unknown as BridgeSessionSummary,
      ];
      // Expire the in-memory 15s persistedSidecarLoads cache so only the
      // verified ETag sidecar snapshot can avoid re-reading disk.
      clockOffsetMs = 16_000;
      const second = await request(app)
        .post('/sessions/catalog')
        .send({
          workspaces: [{ workspace: workspaceCwd, etag: etag1 }],
          options: { view: 'organized', size: 20, sortBy: 'lastUserPromptAt' },
        })
        .expect(200);
      expect(second.body.workspaces[0].notModified).toBeUndefined();
      expect(second.body.workspaces[0].etag).not.toBe(etag1);
      expect(fsReadTracker.paths).not.toContain(worktreeSidecar);
      expect(fsReadTracker.paths).not.toContain(worktreeMarker);
      expect(
        second.body.workspaces[0].sessions.find(
          (s: { sessionId: string }) => s.sessionId === sidLive,
        )?.clientCount,
      ).toBe(1);

      clockOffsetMs = 0;
      const third = await request(app)
        .post('/sessions/catalog')
        .send({
          workspaces: [
            {
              workspace: workspaceCwd,
              etag: second.body.workspaces[0].etag,
            },
          ],
          options: { view: 'organized', size: 20, sortBy: 'lastUserPromptAt' },
        })
        .expect(200);
      expect(third.body.workspaces[0].notModified).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('bypasses metadata baseline for referenceSearch to populate all lowercase owner sessionIds, filter by needle across persisted/live/live-only rows, paginate cleanly, and leave baseline intact', async () => {
    const sidPersistedMatch = '550e8400-e29b-41d4-a716-446655444001';
    const sidPersistedUnmatched = '550e8400-e29b-41d4-a716-446655444002';
    const sidLiveRenamed = '550e8400-e29b-41d4-a716-446655444003';
    const sidLiveOnly = '550E8400-E29B-41D4-A716-4466554440AA';

    await writeTranscript(chatsDir, workspaceCwd, sidPersistedMatch, {
      text: 'AlphaTarget persisted prompt',
      timestamp: '2026-06-01T00:01:00.000Z',
    });
    await writeTranscript(chatsDir, workspaceCwd, sidPersistedUnmatched, {
      text: 'unrelated work item',
      timestamp: '2026-06-01T00:02:00.000Z',
    });
    await writeTranscript(chatsDir, workspaceCwd, sidLiveRenamed, {
      text: 'original persisted title',
      timestamp: '2026-06-01T00:03:00.000Z',
    });

    liveSessions = [
      {
        sessionId: sidLiveRenamed,
        cwd: workspaceCwd,
        title: 'original persisted title',
        displayName: 'Renamed AlphaTarget Live',
        createdAt: '2026-06-01T00:03:00.000Z',
        updatedAt: '2026-06-01T00:05:00.000Z',
        recencyAt: '2026-06-01T00:05:00.000Z',
        clientCount: 1,
        hasActivePrompt: true,
      } as unknown as BridgeSessionSummary,
      {
        sessionId: sidLiveOnly,
        cwd: workspaceCwd,
        title: 'ephemeral live session',
        displayName: 'AlphaTarget LiveOnly',
        createdAt: '2026-06-01T00:04:00.000Z',
        updatedAt: '2026-06-01T00:06:00.000Z',
        recencyAt: '2026-06-01T00:06:00.000Z',
        clientCount: 1,
        hasActivePrompt: true,
      } as unknown as BridgeSessionSummary,
    ];
    await new Promise((r) => setTimeout(r, 80));

    // Prime persisted metadata baseline cache with a normal recencyAt query first.
    const primed = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 50, archiveState: 'active', sortBy: 'recencyAt' },
      { runtimeBaseDir },
    );
    expect(primed.sessions).toHaveLength(4);

    // Page 1 of referenceSearch: must bypass metadata baseline, collect ALL 4 lowercase
    // owner sessionIds (including unmatched and live-only), and return only needle hits.
    const ownerIds = new Set<string>();
    const page1 = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 2, archiveState: 'active', sortBy: 'recencyAt' },
      {
        runtimeBaseDir,
        referenceSearch: { needle: 'alphatarget', sessionIds: ownerIds },
      },
    );
    expect(ownerIds).toEqual(
      new Set([
        sidPersistedMatch.toLowerCase(),
        sidPersistedUnmatched.toLowerCase(),
        sidLiveRenamed.toLowerCase(),
        sidLiveOnly.toLowerCase(),
      ]),
    );
    expect(page1.sessions.map((s) => s.sessionId)).toEqual([
      sidLiveOnly,
      sidLiveRenamed,
    ]);
    expect(page1.nextCursor).toBeTruthy();

    // Page 2 with cursor must not re-populate sessionIds and must return the remaining match.
    const page2OwnerIds = new Set<string>();
    const page2 = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {
        size: 2,
        archiveState: 'active',
        sortBy: 'recencyAt',
        cursor: page1.nextCursor,
      },
      {
        runtimeBaseDir,
        referenceSearch: { needle: 'alphatarget', sessionIds: page2OwnerIds },
      },
    );
    expect(page2OwnerIds.size).toBe(0);
    expect(page2.sessions.map((s) => s.sessionId)).toEqual([sidPersistedMatch]);
    expect(page2.nextCursor).toBeUndefined();

    // Default sortBy (omitted) with referenceSearch still routes through referenceSearch filtering.
    const defaultSortOwnerIds = new Set<string>();
    const byIdMatch = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 10, archiveState: 'active' },
      {
        runtimeBaseDir,
        referenceSearch: {
          needle: '4466554440aa',
          sessionIds: defaultSortOwnerIds,
        },
      },
    );
    expect(defaultSortOwnerIds).toEqual(ownerIds);
    expect(byIdMatch.sessions.map((s) => s.sessionId)).toEqual([sidLiveOnly]);

    // Subsequent normal listing still hits baseline and returns all 4 unfiltered rows.
    const afterRef = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 50, archiveState: 'active', sortBy: 'recencyAt' },
      { runtimeBaseDir },
    );
    expect(afterRef.sessions).toHaveLength(4);
  });

  it.each([
    {
      sortBy: 'lastUserPromptAt' as const,
      view: 'organized' as const,
      groupByParent: false,
    },
    {
      sortBy: 'lastUserPromptAt' as const,
      view: 'organized' as const,
      groupByParent: true,
    },
    {
      sortBy: 'lastUserPromptAt' as const,
      view: undefined,
      groupByParent: false,
    },
    {
      sortBy: 'lastUserPromptAt' as const,
      view: undefined,
      groupByParent: true,
    },
    {
      sortBy: 'recencyAt' as const,
      view: 'organized' as const,
      groupByParent: false,
    },
    {
      sortBy: 'recencyAt' as const,
      view: 'organized' as const,
      groupByParent: true,
    },
    {
      sortBy: 'recencyAt' as const,
      view: undefined,
      groupByParent: false,
    },
    {
      sortBy: 'recencyAt' as const,
      view: undefined,
      groupByParent: true,
    },
  ])(
    'excludes a live-only row from later timeline pages after it persists behind the cursor ($sortBy, $view, groupByParent=$groupByParent)',
    async ({ sortBy, view, groupByParent }) => {
      const persistedHigh = '550e8400-e29b-41d4-a716-446655475001';
      const persistedMid = '550e8400-e29b-41d4-a716-446655475002';
      const persistedLow = '550e8400-e29b-41d4-a716-446655475003';
      const liveOnly = '550e8400-e29b-41d4-a716-446655475099';
      const sidecarTimes: Array<[string, string]> = [
        [persistedHigh, '2026-06-01T00:04:00.000Z'],
        [persistedMid, '2026-06-01T00:02:00.000Z'],
        [persistedLow, '2026-06-01T00:01:00.000Z'],
      ];
      for (const [sessionId, timestamp] of sidecarTimes) {
        await writeTranscript(chatsDir, workspaceCwd, sessionId, { timestamp });
        if (sortBy === 'recencyAt') {
          await fs.writeFile(
            path.join(chatsDir, `${sessionId}.recency.json`),
            JSON.stringify({ version: 1, recencyAt: timestamp }),
          );
        }
      }
      const get = makeApp();
      const buildListUrl = (size: number, cursor?: string): string => {
        const params = new URLSearchParams({
          size: String(size),
          archiveState: 'active',
          sortBy,
        });
        if (view) params.set('view', view);
        if (groupByParent) params.set('groupByParent', 'true');
        if (cursor) params.set('cursor', cursor);
        return `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?${params.toString()}`;
      };
      // Warm the persisted snapshot/cache and timeline sidecars so pagination
      // exercises the cached path through the real route.
      await get(buildListUrl(50)).expect(200);

      // createdAt sits past the page boundary so the persisted recency floor
      // (createdAt for a live-only row) would drop the id from the cursor if
      // the live-only guard were removed.
      liveSessions = [
        {
          sessionId: liveOnly,
          cwd: workspaceCwd,
          title: 'live-only timeline row',
          createdAt: '2026-06-01T00:03:30.000Z',
          updatedAt: '2026-06-01T00:03:00.000Z',
          lastUserPromptAt: '2026-06-01T00:03:00.000Z',
          recencyAt: '2026-06-01T00:03:00.000Z',
          clientCount: 1,
          hasActivePrompt: true,
        } as unknown as BridgeSessionSummary,
      ];
      const page1Res = await get(buildListUrl(2)).expect(200);
      const page1 = page1Res.body as {
        sessions: Array<{ sessionId: string }>;
        nextCursor?: string;
      };
      expect(page1.sessions.map((s) => s.sessionId)).toEqual([
        persistedHigh,
        liveOnly,
      ]);
      expect(page1.nextCursor).toBeTruthy();

      // Live row retires and its transcript lands behind the page-1 boundary.
      liveSessions = [];
      const persistedTimestamp = '2026-06-01T00:01:30.000Z';
      await writeTranscript(chatsDir, workspaceCwd, liveOnly, {
        timestamp: persistedTimestamp,
      });
      if (sortBy === 'recencyAt') {
        await fs.writeFile(
          path.join(chatsDir, `${liveOnly}.recency.json`),
          JSON.stringify({ version: 1, recencyAt: persistedTimestamp }),
        );
      }
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir,
        workspaceCwd,
        archiveStates: ['active'],
      });

      const page2Res = await get(buildListUrl(2, page1.nextCursor)).expect(200);
      const page2 = page2Res.body as {
        sessions: Array<{ sessionId: string }>;
        nextCursor?: string;
      };
      expect(page2.sessions.map((s) => s.sessionId)).toEqual([
        persistedMid,
        persistedLow,
      ]);
      expect(page2.nextCursor).toBeUndefined();
    },
  );

  it('does not cache a transient organization read failure across snapshot, baseline, and ETag reuse', async () => {
    const sidPinned = '550e8400-e29b-41d4-a716-446655445001';
    const sidOther = '550e8400-e29b-41d4-a716-446655445002';
    await writeTranscript(chatsDir, workspaceCwd, sidPinned, {
      timestamp: '2026-06-01T00:01:00.000Z',
    });
    await writeTranscript(chatsDir, workspaceCwd, sidOther, {
      timestamp: '2026-06-01T00:02:00.000Z',
    });
    await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, async () => {
      const org = new SessionOrganizationService(workspaceCwd);
      await org.updateSessionOrganization(sidPinned, { isPinned: true });
    });
    await new Promise((r) => setTimeout(r, 80));

    const get = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=10&sortBy=lastUserPromptAt`;
    // Warm up prompt-time sidecars so the failing request's catalog versions
    // are stable enough for an ETag record to be written without the guard.
    await get(url).expect(200);
    await new Promise((r) => setTimeout(r, 80));
    clearOrganizationSnapshotCache();

    const readSnapshotSpy = vi
      .spyOn(SessionOrganizationService.prototype, 'readSnapshot')
      .mockResolvedValueOnce({ groups: [], sessions: new Map() });
    const readFailedSpy = vi
      .spyOn(SessionOrganizationService.prototype, 'storeReadFailed', 'get')
      .mockReturnValueOnce(true);

    const degraded = await get(url).expect(200);
    expect(readSnapshotSpy).toHaveBeenCalledTimes(1);
    expect(readFailedSpy).toHaveBeenCalled();
    expect(
      degraded.body.sessions.map((s: { sessionId: string }) => s.sessionId),
    ).toEqual([sidOther, sidPinned]);

    // The degraded body must not be memoized behind its ETag: a conditional
    // retry recomputes, reads the store again, and recovers the pinned order.
    const degradedEtag = degraded.headers['etag'] as string | undefined;
    expect(degradedEtag).toBeTruthy();
    // Let the unwatched fingerprint settle so a wrongly memoized record would
    // actually answer this conditional request with 304.
    await new Promise((r) => setTimeout(r, 150));
    const recovered = await get(url)
      .set('If-None-Match', degradedEtag!)
      .expect(200);
    expect(readSnapshotSpy).toHaveBeenCalledTimes(2);
    expect(
      recovered.body.sessions.map((s: { sessionId: string }) => s.sessionId),
    ).toEqual([sidPinned, sidOther]);
    expect(recovered.headers['etag']).toBeTruthy();
  });

  it.each([{ view: 'organized' as const }, { view: undefined }])(
    'revalidates a missing worktree marker before reusing sidecars ($view)',
    async ({ view }) => {
      const sidWt = '550e8400-e29b-41d4-a716-446655446001';
      await writeTranscript(chatsDir, workspaceCwd, sidWt, {
        timestamp: '2026-06-01T00:02:00.000Z',
      });
      const wtPath = path.join(
        workspaceCwd,
        '.qwen',
        'worktrees',
        'wt-restore',
      );
      await fs.mkdir(wtPath, { recursive: true });
      const sidecar = path.join(chatsDir, `${sidWt}.worktree.json`);
      await writeWorktreeSession(sidecar, {
        slug: 'wt-restore',
        worktreePath: wtPath,
        worktreeBranch: 'worktree/wt-restore',
        originalCwd: workspaceCwd,
        originalBranch: 'main',
        worktreeBase: '0'.repeat(40),
        originalHeadCommit: '0'.repeat(40),
      });
      await new Promise((r) => setTimeout(r, 80));

      const get = makeApp();
      const params = new URLSearchParams({
        size: '10',
        archiveState: 'active',
      });
      if (view) params.set('view', view);
      const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?${params.toString()}`;

      const warm = await get(url).expect(200);
      expect(
        warm.body.sessions.find(
          (s: { sessionId: string }) => s.sessionId === sidWt,
        )?.worktree,
      ).toBeUndefined();
      const etag = warm.headers['etag'] as string;
      expect(etag).toBeTruthy();
      await get(url).set('If-None-Match', etag).expect(304);

      await createWorktreeSessionMarkerExclusive(wtPath, sidWt);
      await new Promise((r) => setTimeout(r, 80));

      const restored = await get(url).set('If-None-Match', etag).expect(200);
      expect(
        restored.body.sessions.find(
          (s: { sessionId: string }) => s.sessionId === sidWt,
        )?.worktree?.branch,
      ).toBe('worktree/wt-restore');
      expect(restored.headers['etag']).not.toBe(etag);
    },
  );
});
