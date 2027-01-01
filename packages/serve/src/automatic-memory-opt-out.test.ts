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
  SESSION_AUTOMATIC_MEMORY_META_KEY,
  SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY,
} from '@qwen-code/qwen-code-core/memory/automatic-memory-policy.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
  type BridgeSpawnRequest,
} from './acp-session-bridge.js';
import { getAdvertisedServeFeatures } from './capabilities.js';
import { registerSessionRoutes } from './routes/session.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import type { WorkspaceFileSystemFactory } from './fs/index.js';
import { AcpDispatcher } from './acp-http/dispatch.js';
import { AcpConnection } from './acp-http/connection-registry.js';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';

describe('serve + HTTP-ACP + sub-session automatic memory opt-out', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  async function createRouteFixture() {
    const baseDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-serve-auto-mem-'),
    );
    tempDirs.push(baseDir);
    const workspaceCwd = path.join(baseDir, 'project');
    const runtimeBaseDir = path.join(baseDir, 'runtime');
    await fs.mkdir(workspaceCwd, { recursive: true });
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const chatsDir = service.getChatsDirForArchiveState('active');
    await fs.mkdir(chatsDir, { recursive: true });

    const spawnCalls: BridgeSpawnRequest[] = [];
    const bridge = {
      spawnOrAttach: vi.fn(async (req: BridgeSpawnRequest) => {
        spawnCalls.push(req);
        const optedOut = req.automaticMemory === 'off';
        return {
          sessionId: req.sessionId ?? `sess-${spawnCalls.length}`,
          workspaceCwd: req.workspaceCwd,
          attached: false,
          clientId: 'client-1',
          createdAt: '2026-12-15T00:00:00.000Z',
          automaticMemory: optedOut ? 'off' : 'on',
        };
      }),
      loadSession: vi.fn(async (req: { sessionId: string }) => ({
        sessionId: req.sessionId,
        workspaceCwd,
        attached: false,
        clientId: 'client-1',
        createdAt: '2026-12-15T00:00:00.000Z',
        automaticMemory: 'off' as const,
        state: {
          _meta: {
            [SESSION_AUTOMATIC_MEMORY_META_KEY]: 'off',
            [SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY]: true,
          },
        },
        replayEvents: [],
        nextReplaySeq: 1,
      })),
      resumeSession: vi.fn(async (req: { sessionId: string }) => ({
        sessionId: req.sessionId,
        workspaceCwd,
        attached: false,
        clientId: 'client-1',
        createdAt: '2026-12-15T00:00:00.000Z',
        automaticMemory: 'off' as const,
        state: {
          _meta: {
            [SESSION_AUTOMATIC_MEMORY_META_KEY]: 'off',
            [SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY]: true,
          },
        },
      })),
      getSessionSummary: vi.fn((sessionId: string) => {
        throw new SessionNotFoundError(sessionId);
      }),
      getSessionConfigOptions: vi.fn(async () => ({ configOptions: [] })),
      getSessionContextStatus: vi.fn(async () => undefined),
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
    registerSessionRoutes(app, {
      boundWorkspace: workspaceCwd,
      bridge,
      workspaceRegistry: createWorkspaceRegistry([rt]),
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

    const seedTranscript = async (sessionId: string) => {
      await fs.writeFile(
        path.join(chatsDir, `${sessionId}.jsonl`),
        `${JSON.stringify({
          uuid: `m-${sessionId}`,
          parentUuid: null,
          sessionId,
          timestamp: '2026-12-15T00:00:00.000Z',
          type: 'system',
          subtype: 'session_automatic_memory',
          cwd: workspaceCwd,
          version: '0.29.10',
          systemPayload: { policy: 'off' },
        })}\n`,
        'utf8',
      );
    };

    return {
      app,
      bridge,
      spawnCalls,
      workspaceCwd,
      runtimeBaseDir,
      seedTranscript,
    };
  }

  it('advertises session_automatic_memory_opt_out and handles POST /session, /load, /resume', async () => {
    expect(getAdvertisedServeFeatures()).toContain(
      'session_automatic_memory_opt_out',
    );

    const { app, spawnCalls, seedTranscript } = await createRouteFixture();

    const invalidRes = await request(app)
      .post('/session')
      .send({ automaticMemory: 'on' });
    expect(invalidRes.status).toBe(400);
    expect(invalidRes.body.code).toBe('invalid_automatic_memory');

    const singleConflict = await request(app)
      .post('/session')
      .send({ automaticMemory: 'off', sessionScope: 'single' });
    expect(singleConflict.status).toBe(400);
    expect(singleConflict.body.code).toBe('invalid_automatic_memory');

    const optedOutRes = await request(app)
      .post('/session')
      .send({ automaticMemory: 'off' });
    expect(optedOutRes.status).toBe(200);
    expect(optedOutRes.body.automaticMemory).toBe('off');
    expect(spawnCalls[0]).toMatchObject({
      automaticMemory: 'off',
      sessionScope: 'thread',
    });

    const ordinaryRes = await request(app).post('/session').send({});
    expect(ordinaryRes.status).toBe(200);
    expect(ordinaryRes.body.automaticMemory).toBe('on');
    expect(spawnCalls[1]?.automaticMemory).toBeUndefined();

    const persistedId = '550e8400-e29b-41d4-a716-446655440001';
    await seedTranscript(persistedId);

    const loaded = await request(app)
      .post(`/session/${persistedId}/load`)
      .send({});
    expect(loaded.status).toBe(200);
    expect(loaded.body.automaticMemory).toBe('off');

    const resumed = await request(app)
      .post(`/session/${persistedId}/resume`)
      .send({});
    expect(resumed.status).toBe(200);
    expect(resumed.body.automaticMemory).toBe('off');
  });

  it('advertises and acknowledges automaticMemory over HTTP-ACP (/acp)', async () => {
    const { bridge, spawnCalls, workspaceCwd, runtimeBaseDir, seedTranscript } =
      await createRouteFixture();

    type DispatcherArgs = ConstructorParameters<typeof AcpDispatcher>;
    const dispatcher = new AcpDispatcher(
      bridge,
      workspaceCwd,
      () => ({}),
      {} as DispatcherArgs[3],
      {} as DispatcherArgs[4],
      {
        reserveCreate: async () => ({ release: () => {} }),
        reserveRestore: () => ({ release: () => {} }),
      } as unknown as DispatcherArgs[5],
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      () => true,
      undefined,
      undefined,
      runtimeBaseDir,
    );

    const init = dispatcher.buildInitializeResult('conn-1', 1) as {
      agentCapabilities: { _meta: { automaticMemory?: { optOut?: boolean } } };
    };
    expect(init.agentCapabilities._meta.automaticMemory).toEqual({
      optOut: true,
    });

    const sent: Array<Record<string, unknown>> = [];
    const conn = new AcpConnection('conn-1', true);
    vi.spyOn(conn, 'sendConn').mockImplementation((frame) => {
      sent.push(frame as unknown as Record<string, unknown>);
      return Promise.resolve('delivered' as const);
    });
    vi.spyOn(conn, 'sendSession').mockImplementation((_sid, frame) => {
      sent.push(frame as unknown as Record<string, unknown>);
      return Promise.resolve('delivered' as const);
    });

    // Reject invalid automaticMemory value
    await dispatcher.handle(conn, {
      jsonrpc: '2.0',
      id: 1,
      method: 'session/new',
      params: { _meta: { automaticMemory: 'on' } },
    });
    expect(sent.at(-1)).toMatchObject({
      id: 1,
      error: {
        code: -32602,
        data: { errorKind: 'invalid_automatic_memory' },
      },
    });

    // Reject conflicting top-level and _meta values
    await dispatcher.handle(conn, {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: {
        automaticMemory: 'default',
        _meta: { automaticMemory: 'off' },
      },
    });
    expect(sent.at(-1)).toMatchObject({
      id: 2,
      error: {
        code: -32602,
        data: { errorKind: 'invalid_automatic_memory' },
      },
    });

    // Accept _meta.automaticMemory: 'off' and acknowledge both top-level and _meta
    await dispatcher.handle(conn, {
      jsonrpc: '2.0',
      id: 3,
      method: 'session/new',
      params: { _meta: { automaticMemory: 'off' } },
    });
    expect(spawnCalls.at(-1)).toMatchObject({ automaticMemory: 'off' });
    expect(sent.at(-1)).toMatchObject({
      id: 3,
      result: {
        automaticMemory: 'off',
        _meta: { automaticMemory: 'off' },
      },
    });

    // session/resume strips internal qwen.automaticMemoryOptOut and acknowledges 'off'
    const persistedId = '550e8400-e29b-41d4-a716-446655440002';
    await seedTranscript(persistedId);
    await dispatcher.handle(conn, {
      jsonrpc: '2.0',
      id: 4,
      method: 'session/resume',
      params: { sessionId: persistedId },
    });
    const resumeResult = (sent.at(-1) as { result?: Record<string, unknown> })
      ?.result;
    expect(resumeResult).toMatchObject({
      automaticMemory: 'off',
      _meta: { automaticMemory: 'off' },
    });
    expect(resumeResult?.['_meta']).not.toHaveProperty(
      SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY,
    );
  });

  it('propagates automaticMemory opt-out to delegated child sub-sessions and recovers an evicted parent on completion', async () => {
    const WS = '/tmp/ws-parent';
    const WS_OTHER = '/tmp/ws-child';

    // 1. Same-workspace child inherits opt-out, while ordinary parent does not.
    const fake = makeFakeBridge({
      events: (pid) => [chunk('child result'), turnComplete(pid)],
      sessionExecution: {
        'parent-opted-out': {
          workspaceCwd: WS,
          effectiveCwd: WS,
          automaticMemoryOptOut: true,
        },
        'parent-ordinary': {
          workspaceCwd: WS,
          effectiveCwd: WS,
        },
      },
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    try {
      await launcher.launch({
        prompt: 'delegated task',
        completion: 'first-turn',
        callerSessionId: 'parent-opted-out',
      });
      expect(fake.spawns[0]).toMatchObject({
        parentSessionId: 'parent-opted-out',
        automaticMemory: 'off',
      });

      await launcher.launch({
        prompt: 'ordinary task',
        completion: 'first-turn',
        callerSessionId: 'parent-ordinary',
      });
      expect(fake.spawns[1]?.automaticMemory).toBeUndefined();
    } finally {
      launcher.stop();
    }

    // 2. Cross-workspace delegated child inherits automaticMemory: 'off'.
    const targetFake = makeFakeBridge({
      events: (pid) => [chunk('remote result'), turnComplete(pid)],
      defaultMode: ApprovalMode.YOLO,
    });
    const targetLauncher = createSubSessionLauncher({
      getBridge: () => targetFake.bridge,
      boundWorkspace: WS_OTHER,
    });
    try {
      await targetLauncher.launchForRemoteCaller(
        {
          prompt: 'cross-workspace task',
          completion: 'first-turn',
          callerSessionId: 'parent-opted-out',
        },
        {
          approvalMode: ApprovalMode.YOLO,
          automaticMemory: 'off',
          assertCurrent: () => {},
          deliverCompletion: async () => {},
        },
      );
      expect(targetFake.spawns[0]).toMatchObject({
        parentSessionId: 'parent-opted-out',
        automaticMemory: 'off',
      });
    } finally {
      targetLauncher.stop();
    }

    // 3. Evicted parent recovery: child inherits opt-out and finishes after
    // parent is evicted; launcher calls resumeSession on the parent before
    // delivering completion so persisted opt-out is re-applied.
    const evictedFake = makeFakeBridge({
      events: (pid) => [chunk('after eviction'), turnComplete(pid)],
      reapedParentSessionId: 'parent-evicted',
      sessionExecution: {
        'parent-evicted': {
          workspaceCwd: WS,
          effectiveCwd: WS,
          automaticMemoryOptOut: true,
        },
      },
    });
    const evictedLauncher = createSubSessionLauncher({
      getBridge: () => evictedFake.bridge,
      boundWorkspace: WS,
      notifySentCompletion: true,
    });
    try {
      await evictedLauncher.launch({
        prompt: 'async child task',
        completion: 'sent',
        callerSessionId: 'parent-evicted',
      });
      await vi.waitFor(() =>
        expect(evictedFake.resumes).toEqual([
          expect.objectContaining({
            sessionId: 'parent-evicted',
            workspaceCwd: WS,
          }),
        ]),
      );
      expect(evictedFake.spawns[0]).toMatchObject({
        parentSessionId: 'parent-evicted',
        automaticMemory: 'off',
      });
      expect(evictedFake.notifications).toHaveLength(1);
    } finally {
      evictedLauncher.stop();
    }
  });
});
