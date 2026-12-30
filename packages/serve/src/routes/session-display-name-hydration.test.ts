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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  SESSION_TITLE_SIDECAR_SUFFIX,
  writeSessionTitleSidecar,
} from '@qwen-code/qwen-code-core/services/session-title-sidecar.js';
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

describe('Session /load and /status persisted displayName hydration', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  async function createFixture() {
    const baseDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'session-route-title-hydrate-'),
    );
    tempDirs.push(baseDir);
    const workspaceCwd = path.join(baseDir, 'project');
    const runtimeBaseDir = path.join(baseDir, 'runtime');
    await fs.mkdir(workspaceCwd, { recursive: true });

    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const chatsDir = service.getChatsDirForArchiveState('active');
    await fs.mkdir(chatsDir, { recursive: true });

    const liveNames = new Map<string, string | undefined>();
    const bridge = {
      getSessionSummary: vi.fn((sessionId: string) => {
        if (!liveNames.has(sessionId)) {
          throw new SessionNotFoundError(sessionId);
        }
        const displayName = liveNames.get(sessionId);
        return {
          sessionId,
          workspaceCwd,
          ...(displayName !== undefined ? { displayName } : {}),
        };
      }),
      loadSession: vi.fn(
        async (req: { sessionId: string; clientId?: string }) => {
          const live = liveNames.get(req.sessionId);
          liveNames.set(req.sessionId, live);
          return {
            sessionId: req.sessionId,
            workspaceCwd,
            attached: live !== undefined,
            clientId: req.clientId ?? 'client-1',
            createdAt: '2026-12-13T00:00:00.000Z',
            ...(live !== undefined ? { displayName: live } : {}),
            state: {},
            replayEvents: [],
            nextReplaySeq: 1,
          };
        },
      ),
      seedSessionPrs: vi.fn(),
    } as unknown as AcpSessionBridge;

    const rt = {
      workspaceId: 'primary',
      workspaceCwd,
      primary: true,
      bridge,
      sessionRuntimeBaseDir: runtimeBaseDir,
      trusted: true,
      routeFileSystemFactory: {
        forRequest: vi.fn(),
        assertCanWrite: vi.fn(),
      } as WorkspaceFileSystemFactory,
    } as WorkspaceRuntime;

    const app = express();
    app.use(express.json());
    const registry = createWorkspaceRegistry([rt]);
    registerSessionRoutes(app, {
      boundWorkspace: workspaceCwd,
      bridge,
      workspaceRegistry: registry,
      archiveCoordinator: {
        runSharedMany: async (_sessionIds, fn) => await fn(),
      } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
      mutate: () => (_req, _res, next) => next(),
      sendBridgeError: (res: Response, err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ error: message });
      },
      sessionShellCommandEnabled: true,
      languageCodes: ['en'],
    });

    async function seedTranscript(
      sessionId: string,
      prompt: string,
      customTitle?: string,
    ) {
      const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
      await fs.writeFile(
        filePath,
        `${JSON.stringify({
          uuid: `u-${sessionId}`,
          parentUuid: null,
          sessionId,
          timestamp: '2026-12-13T00:00:00.000Z',
          type: 'user',
          cwd: workspaceCwd,
          version: '0.29.10',
          message: { role: 'user', parts: [{ text: prompt }] },
        })}\n`,
        'utf8',
      );
      if (customTitle) {
        writeSessionTitleSidecar(
          path.join(chatsDir, `${sessionId}${SESSION_TITLE_SIDECAR_SUFFIX}`),
          customTitle,
          'manual',
        );
      }
    }

    return { app, liveNames, seedTranscript };
  }

  it('hydrates persisted displayName on cold POST /session/:id/load and GET /session/:id/status without shadowing live renames', async () => {
    const { app, liveNames, seedTranscript } = await createFixture();

    const coldCustomId = '33333333-3333-4333-8333-333333333333';
    await seedTranscript(
      coldCustomId,
      'First prompt',
      'Persisted custom title',
    );

    const loadRes = await request(app)
      .post(`/session/${coldCustomId}/load`)
      .send({ clientId: 'client-1' });
    expect(loadRes.status).toBe(200);
    expect(loadRes.body.displayName).toBe('Persisted custom title');

    // Bridge live map was NOT mutated with a disk prompt/title; GET /status still hydrates it.
    expect(liveNames.get(coldCustomId)).toBeUndefined();
    const statusRes = await request(app).get(`/session/${coldCustomId}/status`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.displayName).toBe('Persisted custom title');

    // Prompt-only session hydrates from the first prompt.
    const promptOnlyId = '44444444-4444-4444-8444-444444444444';
    await seedTranscript(promptOnlyId, 'Investigate slow switch');
    const promptLoadRes = await request(app)
      .post(`/session/${promptOnlyId}/load`)
      .send({ clientId: 'client-1' });
    expect(promptLoadRes.status).toBe(200);
    expect(promptLoadRes.body.displayName).toBe('Investigate slow switch');

    // Live in-memory rename takes precedence over stale disk title on both /load and /status.
    liveNames.set(coldCustomId, 'Live renamed title');
    const warmLoadRes = await request(app)
      .post(`/session/${coldCustomId}/load`)
      .send({ clientId: 'client-2' });
    expect(warmLoadRes.status).toBe(200);
    expect(warmLoadRes.body.displayName).toBe('Live renamed title');

    const warmStatusRes = await request(app).get(
      `/session/${coldCustomId}/status`,
    );
    expect(warmStatusRes.status).toBe(200);
    expect(warmStatusRes.body.displayName).toBe('Live renamed title');
  });
});
