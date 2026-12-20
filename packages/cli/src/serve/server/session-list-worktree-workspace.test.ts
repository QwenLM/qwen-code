/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorktreeSessionMarkerExclusive } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  writeWorktreeSession,
  type WorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { registerSessionRoutes } from '../routes/session.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { sendBridgeError } from './error-response.js';
import {
  archiveDaemonSessions,
  SessionArchiveCoordinator,
  unarchiveDaemonSessions,
} from './session-archive.js';
import {
  clearPersistedSessionListCacheForTest,
  listWorkspaceSessionsForResponse,
  searchWorkspaceSessionsForResponse,
} from './session-list.js';

let root: string;
let runtimeBaseDir: string;
let workspaceCwd: string;

function makeIdleBridge(): AcpSessionBridge {
  return {
    listWorkspaceSessions: vi.fn(() => []),
    closeSession: vi.fn(async () => true),
  } as unknown as AcpSessionBridge;
}

async function seedWorktreeTranscript(options: {
  ownerCwd: string;
  baseDir: string;
  sessionId?: string;
  slug?: string;
  prompt?: string;
  withSidecar?: boolean;
  createCheckoutDir?: boolean;
}): Promise<{
  sessionId: string;
  worktreePath: string;
  transcriptPath: string;
  service: SessionService;
}> {
  const sessionId = options.sessionId ?? randomUUID();
  const slug = options.slug ?? 'swift-owl-cae28f';
  const worktreePath = path.join(options.ownerCwd, '.qwen', 'worktrees', slug);
  const service = new SessionService(options.ownerCwd, {
    runtimeBaseDir: options.baseDir,
  });
  const transcriptPath = service.getSessionTranscriptPath(sessionId);
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  await fs.writeFile(
    transcriptPath,
    `${JSON.stringify({
      uuid: `${sessionId}-u1`,
      parentUuid: null,
      sessionId,
      timestamp: '2026-06-01T00:00:00.000Z',
      type: 'user',
      provenance: 'real_user',
      cwd: worktreePath,
      version: '1.0.0',
      message: {
        role: 'user',
        parts: [{ text: options.prompt ?? 'deploy managed agent locally' }],
      },
    })}\n`,
  );

  if (options.createCheckoutDir !== false) {
    await fs.mkdir(worktreePath, { recursive: true });
    await createWorktreeSessionMarkerExclusive(worktreePath, sessionId);
  }

  if (options.withSidecar !== false) {
    const sidecar: WorktreeSession = {
      slug,
      worktreePath,
      worktreeBranch: `worktree-${slug}`,
      originalCwd: options.ownerCwd,
      workspaceCwd: options.ownerCwd,
      originalBranch: 'main',
      originalHeadCommit: 'a'.repeat(40),
    };
    await writeWorktreeSession(
      service.getWorktreeSessionPath(sessionId),
      sidecar,
    );
  }

  return { sessionId, worktreePath, transcriptPath, service };
}

beforeEach(async () => {
  clearPersistedSessionListCacheForTest();
  const rawRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-session-list-wt-ws-'),
  );
  root = fsSync.realpathSync(rawRoot);
  runtimeBaseDir = path.join(root, 'runtime');
  workspaceCwd = path.join(root, 'repo');
  await fs.mkdir(workspaceCwd, { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  clearPersistedSessionListCacheForTest();
  await fs.rm(root, { recursive: true, force: true });
});

describe('persisted worktree session summaries report owning workspaceCwd', () => {
  it.each([
    ['default', {}],
    ['organized', { view: 'organized' as const }],
    ['metadata', { sortBy: 'lastUserPromptAt' as const }],
  ] as const)(
    'reports owning workspace across archive/unarchive in the %s catalog while preserving worktree path',
    async (_mode, options) => {
      const seeded = await seedWorktreeTranscript({
        ownerCwd: workspaceCwd,
        baseDir: runtimeBaseDir,
      });
      const firstLine = (
        await fs.readFile(seeded.transcriptPath, 'utf8')
      ).split('\n')[0]!;
      expect(JSON.parse(firstLine).cwd).toBe(seeded.worktreePath);

      const bridge = makeIdleBridge();
      const coordinator = new SessionArchiveCoordinator();
      const expectOwner = async (archiveState: 'active' | 'archived') => {
        const page = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { ...options, archiveState },
          { runtimeBaseDir },
        );
        expect(page.sessions).toContainEqual(
          expect.objectContaining({
            sessionId: seeded.sessionId,
            workspaceCwd,
            worktree: expect.objectContaining({
              path: seeded.worktreePath,
            }),
          }),
        );
      };

      await expectOwner('active');

      const archiveParams = {
        sessionIds: [seeded.sessionId],
        service: seeded.service,
        coordinator,
      };
      expect(
        await archiveDaemonSessions({ ...archiveParams, bridge }),
      ).toMatchObject({ archived: [seeded.sessionId] });
      await expectOwner('archived');

      expect(await unarchiveDaemonSessions(archiveParams)).toMatchObject({
        unarchived: [seeded.sessionId],
      });
      await expectOwner('active');
    },
  );

  it('reports owning workspace even when the worktree sidecar is absent', async () => {
    const seeded = await seedWorktreeTranscript({
      ownerCwd: workspaceCwd,
      baseDir: runtimeBaseDir,
      withSidecar: false,
      createCheckoutDir: false,
    });
    const page = await listWorkspaceSessionsForResponse(
      makeIdleBridge(),
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );
    expect(page.sessions).toContainEqual(
      expect.objectContaining({
        sessionId: seeded.sessionId,
        workspaceCwd,
      }),
    );
  });

  it('keeps owning workspace after incremental catalog file refresh', async () => {
    const seeded = await seedWorktreeTranscript({
      ownerCwd: workspaceCwd,
      baseDir: runtimeBaseDir,
    });
    const bridge = makeIdleBridge();
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    const readItemSpy = vi.spyOn(
      SessionService.prototype,
      'readCatalogSessionItem',
    );

    const initial = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized', size: 20 },
      { runtimeBaseDir },
    );
    expect(initial.sessions).toContainEqual(
      expect.objectContaining({
        sessionId: seeded.sessionId,
        workspaceCwd,
      }),
    );
    expect(listSpy).toHaveBeenCalledTimes(1);

    await fs.appendFile(
      seeded.transcriptPath,
      `${JSON.stringify({
        uuid: `${seeded.sessionId}-t1`,
        parentUuid: `${seeded.sessionId}-u1`,
        sessionId: seeded.sessionId,
        timestamp: '2026-06-01T00:05:00.000Z',
        type: 'system',
        subtype: 'custom_title',
        customTitle: 'Refreshed Worktree Title',
        titleSource: 'manual',
        cwd: seeded.worktreePath,
      })}\n`,
    );

    await vi.waitFor(
      async () => {
        const refreshed = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { view: 'organized', size: 20 },
          { runtimeBaseDir },
        );
        const row = refreshed.sessions.find(
          (s) => s.sessionId === seeded.sessionId,
        );
        expect(row?.displayName).toBe('Refreshed Worktree Title');
        expect(row?.workspaceCwd).toBe(workspaceCwd);
        expect(row?.worktree?.path).toBe(seeded.worktreePath);
      },
      { timeout: 5_000 },
    );

    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(readItemSpy).toHaveBeenCalled();
  });

  it('reports owning workspace on the truncated-catalog direct pagination fallback', async () => {
    const seeded = await seedWorktreeTranscript({
      ownerCwd: workspaceCwd,
      baseDir: runtimeBaseDir,
    });
    const originalListSessions = SessionService.prototype.listSessions;
    const fillerItem = {
      sessionId: '00000000-0000-4000-8000-000000000001',
      cwd: seeded.worktreePath,
      startTime: '2026-06-01T00:00:00.000Z',
      mtime: Date.UTC(2026, 5, 1),
      prompt: 'filler',
      filePath: path.join(path.dirname(seeded.transcriptPath), 'filler.jsonl'),
    };
    const listSpy = vi
      .spyOn(SessionService.prototype, 'listSessions')
      .mockImplementationOnce(async () => ({
        items: Array.from({ length: 50_001 }, () => fillerItem),
        hasMore: true,
        nextCursor: undefined,
      }))
      .mockImplementation(function (this: SessionService, opts) {
        return originalListSessions.call(this, opts);
      });

    const page = await listWorkspaceSessionsForResponse(
      makeIdleBridge(),
      workspaceCwd,
      { size: 20 },
      { runtimeBaseDir },
    );

    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(page.sessions).toContainEqual(
      expect.objectContaining({
        sessionId: seeded.sessionId,
        workspaceCwd,
        worktree: expect.objectContaining({ path: seeded.worktreePath }),
      }),
    );
  });

  it('reports owning workspace on content search hits for cold worktree sessions', async () => {
    const seeded = await seedWorktreeTranscript({
      ownerCwd: workspaceCwd,
      baseDir: runtimeBaseDir,
      prompt: 'unique-worktree-needle-token',
    });

    const result = await searchWorkspaceSessionsForResponse(
      workspaceCwd,
      'unique-worktree-needle-token',
      {},
      { runtimeBaseDir },
    );

    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.session).toMatchObject({
      sessionId: seeded.sessionId,
      workspaceCwd,
      worktree: expect.objectContaining({ path: seeded.worktreePath }),
    });
  });

  it('routes listed and searched cold worktree sessions through POST /session/:id/load while still rejecting raw worktree cwd', async () => {
    const primaryCwd = path.join(root, 'primary-repo');
    const secondaryCwd = path.join(root, 'secondary-repo');
    await fs.mkdir(primaryCwd, { recursive: true });
    await fs.mkdir(secondaryCwd, { recursive: true });

    const primaryRuntimeBaseDir = path.join(root, 'runtime-primary');
    const secondaryRuntimeBaseDir = path.join(root, 'runtime-secondary');
    const seeded = await seedWorktreeTranscript({
      ownerCwd: secondaryCwd,
      baseDir: secondaryRuntimeBaseDir,
      prompt: 'needle-for-route-roundtrip',
    });

    const makeBridge = (ownerCwd: string, baseDir: string) => {
      const bridgeService = new SessionService(ownerCwd, {
        runtimeBaseDir: baseDir,
      });
      const loadSession = vi.fn(
        async (req: { sessionId: string; workspaceCwd: string }) => {
          if (!(await bridgeService.sessionExists(req.sessionId))) {
            throw new SessionNotFoundError(req.sessionId);
          }
          return {
            sessionId: req.sessionId,
            clientId: 'client-roundtrip',
            workspaceCwd: req.workspaceCwd,
            currentCwd: seeded.worktreePath,
            attached: false,
            hasActivePrompt: false,
            compactedReplay: [],
            liveJournal: [],
          };
        },
      );
      const changeSessionCwd = vi.fn(
        async (sessionId: string, req: { path: string }) => ({
          sessionId,
          previousCwd: ownerCwd,
          newCwd: fsSync.realpathSync(req.path),
          warnings: [],
        }),
      );
      const setSessionWorktree = vi.fn();
      const bridge = {
        listWorkspaceSessions: vi.fn(() => []),
        getSessionSummary: vi.fn(() => {
          throw new SessionNotFoundError('cold');
        }),
        loadSession,
        changeSessionCwd,
        setSessionWorktree,
        detachClient: vi.fn(async () => {}),
      } as unknown as AcpSessionBridge;
      return {
        bridge,
        loadSession,
        changeSessionCwd,
        setSessionWorktree,
      };
    };

    const primaryBridge = makeBridge(primaryCwd, primaryRuntimeBaseDir);
    const secondaryBridge = makeBridge(secondaryCwd, secondaryRuntimeBaseDir);
    const makeRuntime = (
      cwd: string,
      baseDir: string,
      bridge: AcpSessionBridge,
      primary: boolean,
    ): WorkspaceRuntime =>
      ({
        workspaceId: randomUUID(),
        workspaceCwd: cwd,
        sessionRuntimeBaseDir: baseDir,
        primary,
        trusted: true,
        env: {
          mode: 'parent-process',
          overlayKeys: [],
          effectiveEnv: process.env,
        },
        bridge,
        routeFileSystemFactory: {},
      }) as unknown as WorkspaceRuntime;

    const app = express();
    app.use(express.json());
    registerSessionRoutes(app, {
      boundWorkspace: primaryCwd,
      bridge: primaryBridge.bridge,
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime(
          primaryCwd,
          primaryRuntimeBaseDir,
          primaryBridge.bridge,
          true,
        ),
        makeRuntime(
          secondaryCwd,
          secondaryRuntimeBaseDir,
          secondaryBridge.bridge,
          false,
        ),
      ]),
      archiveCoordinator: new SessionArchiveCoordinator(),
      mutate: () => (_req, _res, next) => next(),
      sendBridgeError,
      sessionShellCommandEnabled: true,
      languageCodes: ['en'],
    });

    const encodedSecondary = encodeURIComponent(secondaryCwd);
    const listRes = await request(app).get(
      `/workspaces/${encodedSecondary}/sessions`,
    );
    expect(listRes.status).toBe(200);
    const listed = listRes.body.sessions.find(
      (s: { sessionId: string }) => s.sessionId === seeded.sessionId,
    );
    expect(listed).toMatchObject({
      sessionId: seeded.sessionId,
      workspaceCwd: secondaryCwd,
      worktree: expect.objectContaining({ path: seeded.worktreePath }),
    });

    const legacyListRes = await request(app).get(
      `/workspace/${encodedSecondary}/sessions`,
    );
    expect(legacyListRes.status).toBe(200);
    const legacyListed = legacyListRes.body.sessions.find(
      (s: { sessionId: string }) => s.sessionId === seeded.sessionId,
    );
    expect(legacyListed?.workspaceCwd).toBe(secondaryCwd);

    const searchRes = await request(app)
      .get(`/workspaces/${encodedSecondary}/sessions/search`)
      .query({ q: 'needle-for-route-roundtrip' });
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.results[0]?.session?.workspaceCwd).toBe(secondaryCwd);

    // Loading with the workspaceCwd advertised by the catalog succeeds on the owning runtime.
    const loadRes = await request(app)
      .post(`/session/${seeded.sessionId}/load`)
      .send({ cwd: listed.workspaceCwd });
    expect(loadRes.status).toBe(200);
    expect(secondaryBridge.loadSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: seeded.sessionId,
        workspaceCwd: secondaryCwd,
        initialCwd: expect.objectContaining({ path: seeded.worktreePath }),
      }),
    );
    expect(secondaryBridge.changeSessionCwd).not.toHaveBeenCalled();
    expect(secondaryBridge.setSessionWorktree).toHaveBeenCalledWith(
      seeded.sessionId,
      expect.objectContaining({ path: seeded.worktreePath }),
    );
    expect(loadRes.body).toMatchObject({
      currentCwd: seeded.worktreePath,
      worktree: expect.objectContaining({ path: seeded.worktreePath }),
    });
    expect(primaryBridge.loadSession).not.toHaveBeenCalled();

    // Direct load with the raw worktree path or an unrelated registered workspace must still fail closed.
    const rawWorktreeLoad = await request(app)
      .post(`/session/${seeded.sessionId}/load`)
      .send({ cwd: seeded.worktreePath });
    expect(rawWorktreeLoad.status).toBe(404);
    expect(rawWorktreeLoad.body.code).toBe('workspace_not_found');
    expect(secondaryBridge.loadSession).toHaveBeenCalledTimes(1);
    expect(primaryBridge.loadSession).not.toHaveBeenCalled();

    const wrongWorkspaceLoad = await request(app)
      .post(`/session/${seeded.sessionId}/load`)
      .send({ cwd: primaryCwd });
    expect(wrongWorkspaceLoad.status).toBe(404);
    expect(wrongWorkspaceLoad.body.code).toBe('session_not_found');
    expect(secondaryBridge.loadSession).toHaveBeenCalledTimes(1);
  });
});
