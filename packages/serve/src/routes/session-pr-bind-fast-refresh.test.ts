/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  installSessionPrRefreshLocals,
  type startSessionPrRefreshTimer,
} from '../server/session-pr-refresh.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSessionRoutes } from './session.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

async function makeRuntime(
  workspaceName: string,
  primary: boolean,
  options?: { liveSessions?: Set<string> },
): Promise<WorkspaceRuntime> {
  const rootDir = await fsp.mkdtemp(
    path.join(os.tmpdir(), `qwen-pr-bind-fast-refresh-${workspaceName}-`),
  );
  tempDirs.push(rootDir);
  const workspaceCwd = path.join(rootDir, 'workspace');
  const runtimeBaseDir = path.join(rootDir, 'runtime');
  await fsp.mkdir(workspaceCwd, { recursive: true });
  await fsp.mkdir(runtimeBaseDir, { recursive: true });
  const liveSessions = options?.liveSessions ?? new Set<string>();
  const bridge = {
    hasSession: (sessionId: string) => liveSessions.has(sessionId),
    getSessionCatalogVersion: () => ({ revision: 1 }),
    getSessionSummary: (sessionId: string) => {
      if (!liveSessions.has(sessionId)) {
        throw new SessionNotFoundError(sessionId);
      }
      return { sessionId, workspaceCwd };
    },
    listSessions: () =>
      [...liveSessions].map((sessionId) => ({ sessionId, workspaceCwd })),
    listWorkspaceSessions: () =>
      [...liveSessions].map((sessionId) => ({ sessionId, workspaceCwd })),
    markSessionCatalogChanged: vi.fn(),
    seedSessionPrs: vi.fn(),
    setSessionPrs: vi.fn(),
    updateSessionMetadata: vi.fn(
      (
        sessionId: string,
        patch: {
          displayName?: string;
          pr?: { number: number; url: string };
          unbindPr?: { number: number };
        },
      ) => {
        if (!liveSessions.has(sessionId)) {
          throw new SessionNotFoundError(sessionId);
        }
        return {
          ...(patch.displayName ? { displayName: patch.displayName } : {}),
          ...(patch.pr ? { prs: [patch.pr] } : {}),
          ...(patch.unbindPr
            ? {
                unboundPr: {
                  number: patch.unbindPr.number,
                  url: `https://github.com/o/r/pull/${patch.unbindPr.number}`,
                },
              }
            : {}),
        };
      },
    ),
  } as unknown as AcpSessionBridge;
  return {
    workspaceId: randomUUID(),
    workspaceCwd,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary,
    trusted: true,
    routeFileSystemFactory: { sshWorkspace: false },
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: process.env,
    },
    bridge,
  } as unknown as WorkspaceRuntime;
}

async function seedPersistedSession(
  runtime: WorkspaceRuntime,
  sessionId: string,
): Promise<void> {
  const service = createWorkspaceRuntimeSessionService(runtime);
  const prPath = service.getPrSessionPathForArchiveState(sessionId, 'active');
  const transcriptPath = prPath.replace(/\.pr\.json$/, '.jsonl');
  await fsp.mkdir(path.dirname(transcriptPath), { recursive: true });
  await fsp.writeFile(
    transcriptPath,
    `${JSON.stringify({
      type: 'user',
      uuid: randomUUID(),
      sessionId,
      cwd: runtime.workspaceCwd,
      timestamp: '2026-12-22T07:00:00.000Z',
    })}\n`,
    'utf8',
  );
}

async function makeFixture(options?: {
  liveSessionsPrimary?: Set<string>;
  liveSessionsSecondary?: Set<string>;
  scheduleBindRefresh?: ReturnType<typeof vi.fn>;
}) {
  const primaryRuntime = await makeRuntime('primary', true, {
    liveSessions: options?.liveSessionsPrimary,
  });
  const secondaryRuntime = await makeRuntime('second', false, {
    liveSessions: options?.liveSessionsSecondary,
  });
  const app = express();
  app.use(express.json());
  if (options?.scheduleBindRefresh) {
    app.locals['scheduleBoundSessionPrBindRefresh'] =
      options.scheduleBindRefresh;
  }
  const registry = createWorkspaceRegistry([primaryRuntime, secondaryRuntime]);
  registerSessionRoutes(app, {
    boundWorkspace: primaryRuntime.workspaceCwd,
    bridge: primaryRuntime.bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: async (
        _sessionIds: string[],
        fn: () => Promise<unknown>,
      ) => await fn(),
    } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError,
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });
  return { app, primaryRuntime, secondaryRuntime };
}

describe('PR bind metadata routes trigger non-blocking fast refresh', () => {
  const sessionId = '11111111-1111-4111-8111-111111111111';

  it('schedules fast refresh after persisting a PR via PATCH /session/:id/metadata', async () => {
    const scheduleBindRefresh = vi.fn();
    const { app, primaryRuntime } = await makeFixture({
      liveSessionsPrimary: new Set([sessionId]),
      scheduleBindRefresh,
    });

    const res = await request(app)
      .patch(`/session/${sessionId}/metadata`)
      .send({
        pr: {
          number: 21894,
          url: 'https://github.com/QwenLM/qwen-code/pull/21894',
        },
      });

    expect(res.status).toBe(200);
    expect(scheduleBindRefresh).toHaveBeenCalledTimes(1);
    expect(scheduleBindRefresh).toHaveBeenCalledWith(
      primaryRuntime,
      sessionId,
      21894,
    );
  });

  it('schedules fast refresh for both live and persisted sessions via PATCH /workspaces/:workspace/session/:id/metadata', async () => {
    const scheduleBindRefresh = vi.fn();
    const liveSessionId = '22222222-2222-4222-8222-222222222222';
    const persistedSessionId = '33333333-3333-4333-8333-333333333333';
    const { app, secondaryRuntime } = await makeFixture({
      liveSessionsSecondary: new Set([liveSessionId]),
      scheduleBindRefresh,
    });
    await seedPersistedSession(secondaryRuntime, persistedSessionId);

    const liveRes = await request(app)
      .patch(
        `/workspaces/${encodeURIComponent(secondaryRuntime.workspaceCwd)}/session/${liveSessionId}/metadata`,
      )
      .send({
        pr: {
          number: 101,
          url: 'https://github.com/QwenLM/qwen-code/pull/101',
        },
      });
    expect(liveRes.status).toBe(200);
    expect(scheduleBindRefresh).toHaveBeenNthCalledWith(
      1,
      secondaryRuntime,
      liveSessionId,
      101,
    );

    const persistedRes = await request(app)
      .patch(
        `/workspaces/${encodeURIComponent(secondaryRuntime.workspaceCwd)}/session/${persistedSessionId}/metadata`,
      )
      .send({
        pr: {
          number: 102,
          url: 'https://github.com/QwenLM/qwen-code/pull/102',
        },
      });
    expect(persistedRes.status).toBe(200);
    expect(scheduleBindRefresh).toHaveBeenNthCalledWith(
      2,
      secondaryRuntime,
      persistedSessionId,
      102,
    );
  });

  it('does not schedule fast refresh on rename-only, unbindPr, or rejected mutations, and succeeds when local is absent', async () => {
    const scheduleBindRefresh = vi.fn();
    const { app } = await makeFixture({
      liveSessionsPrimary: new Set([sessionId]),
      scheduleBindRefresh,
    });

    const renameRes = await request(app)
      .patch(`/session/${sessionId}/metadata`)
      .send({ displayName: 'Renamed session' });
    expect(renameRes.status).toBe(200);

    const unbindRes = await request(app)
      .patch(`/session/${sessionId}/metadata`)
      .send({ unbindPr: { number: 21894 } });
    expect(unbindRes.status).toBe(200);

    const invalidRes = await request(app)
      .patch(`/session/${sessionId}/metadata`)
      .send({ pr: { number: -1, url: 'not-a-url' } });
    expect(invalidRes.status).toBe(400);

    expect(scheduleBindRefresh).not.toHaveBeenCalled();

    // Absent local (e.g. refresh disabled) remains a clean 200.
    const { app: disabledApp } = await makeFixture({
      liveSessionsPrimary: new Set([sessionId]),
    });
    const okRes = await request(disabledApp)
      .patch(`/session/${sessionId}/metadata`)
      .send({
        pr: {
          number: 21895,
          url: 'https://github.com/QwenLM/qwen-code/pull/21895',
        },
      });
    expect(okRes.status).toBe(200);
  });

  it('installSessionPrRefreshLocals exposes scheduleBoundSessionPrBindRefresh and delegates to the active timer', async () => {
    const scheduleBindRefresh = vi.fn();
    let currentTimer:
      | NonNullable<ReturnType<typeof startSessionPrRefreshTimer>>
      | undefined = {
      isRefreshAvailable: () => true,
      refreshNow: vi.fn(),
      drainNow: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
      stopWatch: vi.fn().mockResolvedValue(undefined),
      whenIdle: vi.fn().mockResolvedValue(undefined),
      scheduleBindRefresh,
    };
    const locals: Record<string, unknown> = {};
    await installSessionPrRefreshLocals(locals, {
      getTimer: () => currentTimer,
      handle: currentTimer,
      depsReady: Promise.resolve(),
      isCurrentGeneration: () => true,
    });

    const schedule = locals['scheduleBoundSessionPrBindRefresh'] as
      | ((r: WorkspaceRuntime, id: string, n: number) => void)
      | undefined;
    expect(typeof schedule).toBe('function');

    const runtime = await makeRuntime('locals', true);
    schedule?.(runtime, sessionId, 77);
    expect(scheduleBindRefresh).toHaveBeenCalledWith(runtime, sessionId, 77);

    // Once timer is cleared on shutdown, the local becomes a safe no-op.
    currentTimer = undefined;
    schedule?.(runtime, sessionId, 78);
    expect(scheduleBindRefresh).toHaveBeenCalledTimes(1);
  });

  it('queues scheduleBoundSessionPrBindRefresh calls made before watch deps are ready', async () => {
    let resolveDeps!: () => void;
    const depsReady = new Promise<void>((resolve) => {
      resolveDeps = resolve;
    });
    const scheduleBindRefresh = vi.fn();
    const timer = {
      isRefreshAvailable: () => true,
      refreshNow: vi.fn(),
      drainNow: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
      stopWatch: vi.fn().mockResolvedValue(undefined),
      whenIdle: vi.fn().mockResolvedValue(undefined),
      scheduleBindRefresh,
    } as unknown as NonNullable<ReturnType<typeof startSessionPrRefreshTimer>>;
    const locals: Record<string, unknown> = {};
    const boot = installSessionPrRefreshLocals(locals, {
      getTimer: () => timer,
      handle: timer,
      depsReady,
      isCurrentGeneration: () => true,
    });

    const schedule = locals['scheduleBoundSessionPrBindRefresh'] as
      | ((r: WorkspaceRuntime, id: string, n: number) => void)
      | undefined;
    expect(typeof schedule).toBe('function');
    const runtime = await makeRuntime('boot', true);
    schedule?.(runtime, sessionId, 77);
    expect(scheduleBindRefresh).not.toHaveBeenCalled();

    resolveDeps();
    await boot;
    await Promise.resolve();
    expect(scheduleBindRefresh).toHaveBeenCalledWith(runtime, sessionId, 77);
  });

  it('drops queued bind refresh and leaves locals unbound when the generation becomes stale before watch deps settle', async () => {
    let resolveDeps!: () => void;
    const depsReady = new Promise<void>((resolve) => {
      resolveDeps = resolve;
    });
    const scheduleBindRefresh = vi.fn();
    const timer = {
      isRefreshAvailable: () => true,
      refreshNow: vi.fn(),
      drainNow: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
      stopWatch: vi.fn().mockResolvedValue(undefined),
      whenIdle: vi.fn().mockResolvedValue(undefined),
      scheduleBindRefresh,
    } as unknown as NonNullable<ReturnType<typeof startSessionPrRefreshTimer>>;
    const locals: Record<string, unknown> = {};
    let current = true;
    const boot = installSessionPrRefreshLocals(locals, {
      getTimer: () => timer,
      handle: timer,
      depsReady,
      isCurrentGeneration: () => current,
    });

    const schedule = locals['scheduleBoundSessionPrBindRefresh'] as
      | ((r: WorkspaceRuntime, id: string, n: number) => void)
      | undefined;
    expect(typeof schedule).toBe('function');
    const runtime = await makeRuntime('stale-boot', true);
    schedule?.(runtime, sessionId, 88);
    expect(scheduleBindRefresh).not.toHaveBeenCalled();

    current = false;
    resolveDeps();
    await boot;
    await Promise.resolve();
    expect(scheduleBindRefresh).not.toHaveBeenCalled();
    expect(locals['sessionPrRefreshBoot']).toBeUndefined();
    expect(locals['sessionPrRefreshBound']).toBeUndefined();
    (locals['scheduleBoundSessionPrBindRefresh'] as typeof schedule)?.(
      runtime,
      sessionId,
      89,
    );
    expect(scheduleBindRefresh).not.toHaveBeenCalled();
  });
});
