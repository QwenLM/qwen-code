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
import { createWorktreeSessionMarkerExclusive } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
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
  listWorkspaceSessionsForResponse,
} from './session-list.js';
import { clearSessionListEtagCache } from './session-list-etag.js';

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
    const fsPromisesObj = (await import('node:fs')).promises;
    const realReadFile = fsPromisesObj.readFile.bind(fsPromisesObj);
    let sidecarOrCronReads = 0;
    const readFileSpy = vi
      .spyOn(fsPromisesObj, 'readFile')
      .mockImplementation(async (targetPath, ...rest) => {
        const p = String(targetPath);
        if (
          p === worktreeSidecar ||
          p.endsWith('.qwen-worktree-session') ||
          p === cronFile
        ) {
          sidecarOrCronReads += 1;
        }
        return realReadFile(targetPath, ...rest);
      });

    try {
      // Mutate only volatile live session state (updatedAt + clientCount + active prompt).
      const advancedUpdatedAt = '2027-01-01T00:00:25.000Z';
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
      expect(sidecarOrCronReads).toBe(0);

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
      readFileSpy.mockRestore();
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

    const fsPromisesObj = (await import('node:fs')).promises;
    const realReadFile = fsPromisesObj.readFile.bind(fsPromisesObj);
    let sidecarReads = 0;
    const readFileSpy = vi
      .spyOn(fsPromisesObj, 'readFile')
      .mockImplementation(async (targetPath, ...rest) => {
        const p = String(targetPath);
        if (p === worktreeSidecar || p.endsWith('.qwen-worktree-session')) {
          sidecarReads += 1;
        }
        return realReadFile(targetPath, ...rest);
      });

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
      const second = await request(app)
        .post('/sessions/catalog')
        .send({
          workspaces: [{ workspace: workspaceCwd, etag: etag1 }],
          options: { view: 'organized', size: 20, sortBy: 'lastUserPromptAt' },
        })
        .expect(200);
      expect(second.body.workspaces[0].notModified).toBeUndefined();
      expect(second.body.workspaces[0].etag).not.toBe(etag1);
      expect(sidecarReads).toBe(0);
      expect(
        second.body.workspaces[0].sessions.find(
          (s: { sessionId: string }) => s.sessionId === sidLive,
        )?.clientCount,
      ).toBe(1);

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
      readFileSpy.mockRestore();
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
});
