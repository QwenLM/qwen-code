/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  installSessionPrRefreshLocals,
  type RefreshBoundSessionPrResult,
  type startSessionPrRefreshTimer,
} from '../server/session-pr-refresh.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSessionRoutes } from './session.js';

function makeRuntime(workspaceCwd: string, primary: boolean, trusted: boolean) {
  const bridge = {
    markSessionCatalogChanged: () => {},
  } as unknown as AcpSessionBridge;
  return {
    workspaceId: randomUUID(),
    workspaceCwd,
    sessionRuntimeBaseDir: `${workspaceCwd}/.runtime`,
    primary,
    trusted,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: process.env,
    },
    bridge,
  } as unknown as WorkspaceRuntime;
}

function makeFixture(options?: {
  refresh?: (
    runtime: WorkspaceRuntime,
    sessionId: string,
    prNumber: number,
  ) => Promise<RefreshBoundSessionPrResult>;
  onRequest?: () => void;
}) {
  const primaryRuntime = makeRuntime('/repo/primary', true, true);
  const secondaryRuntime = makeRuntime('/repo/second', false, true);
  const untrustedRuntime = makeRuntime('/repo/untrusted', false, false);
  const mutateStrictCalls: Array<boolean | undefined> = [];
  const app = express();
  app.use(express.json());
  if (options?.onRequest) {
    app.use((_req, _res, next) => {
      options.onRequest?.();
      next();
    });
  }
  if (options?.refresh) {
    (
      app.locals as {
        sessionPrRefreshBound?: typeof options.refresh;
      }
    ).sessionPrRefreshBound = options.refresh;
  }
  const registry = createWorkspaceRegistry([
    primaryRuntime,
    secondaryRuntime,
    untrustedRuntime,
  ]);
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
    mutate: (opts?: { strict?: boolean }) => {
      mutateStrictCalls.push(opts?.strict);
      return (_req, _res, next) => next();
    },
    sendBridgeError,
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });
  return {
    app,
    primaryRuntime,
    secondaryRuntime,
    untrustedRuntime,
    mutateStrictCalls,
  };
}

describe('POST /workspaces/:workspace/session/:id/prs/:number/refresh (via registerSessionRoutes)', () => {
  const sessionId = '11111111-1111-4111-8111-111111111111';

  it('forwards the selected trusted runtime, sessionId, and PR number and returns 200 { pr }', async () => {
    const refresh = vi.fn(
      async (
        _runtime: WorkspaceRuntime,
        _id: string,
        number: number,
      ): Promise<RefreshBoundSessionPrResult> => ({
        kind: 'ok',
        pr: {
          number,
          url: `https://github.com/o/r/pull/${number}`,
          state: 'open',
          activity: {
            observedAt: '2026-12-10T10:00:00Z',
            headSha: 'a'.repeat(40),
            checks: 'failing',
            failingChecks: ['CI / unit'],
            pendingChecks: ['CI / e2e'],
            pendingChecksTotal: 2,
          },
        },
      }),
    );
    const { app, secondaryRuntime } = makeFixture({ refresh });

    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent('/repo/second')}/session/${sessionId}/prs/42/refresh`,
      )
      .send();

    expect(res.status).toBe(200);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith(secondaryRuntime, sessionId, 42);
    expect(res.body).toEqual({
      pr: {
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        state: 'open',
        activity: {
          observedAt: '2026-12-10T10:00:00Z',
          headSha: 'a'.repeat(40),
          checks: 'failing',
          failingChecks: ['CI / unit'],
          pendingChecks: ['CI / e2e'],
          pendingChecksTotal: 2,
        },
      },
    });
  });

  it('rejects untrusted, unknown workspaces, malformed params, and non-empty bodies without calling refresh', async () => {
    const refresh = vi.fn();
    const { app } = makeFixture({ refresh });

    const untrusted = await request(app).post(
      `/workspaces/${encodeURIComponent('/repo/untrusted')}/session/${sessionId}/prs/42/refresh`,
    );
    expect(untrusted.status).toBe(403);

    const unknownWs = await request(app).post(
      `/workspaces/${encodeURIComponent('/repo/missing')}/session/${sessionId}/prs/42/refresh`,
    );
    expect(unknownWs.status).toBe(400);

    const badSession = await request(app).post(
      `/workspaces/${encodeURIComponent('/repo/primary')}/session/not-a-uuid/prs/42/refresh`,
    );
    expect(badSession.status).toBe(400);
    expect(badSession.body.code).toBe('invalid_session_id');

    for (const badNum of ['0', '-5', 'abc', '1.5', '042']) {
      const res = await request(app).post(
        `/workspaces/${encodeURIComponent('/repo/primary')}/session/${sessionId}/prs/${badNum}/refresh`,
      );
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_pr_number');
    }

    const withBody = await request(app)
      .post(
        `/workspaces/${encodeURIComponent('/repo/primary')}/session/${sessionId}/prs/42/refresh`,
      )
      .send({ url: 'https://evil.example/a/b/pull/42' });
    expect(withBody.status).toBe(400);
    expect(withBody.body.code).toBe('invalid_pr_refresh');

    expect(refresh).not.toHaveBeenCalled();
  });

  it('returns retryable 503 when sessionPrRefreshBound is absent and propagates typed coordinator errors', async () => {
    const { app: disabledApp } = makeFixture();
    const disabledRes = await request(disabledApp).post(
      `/workspaces/${encodeURIComponent('/repo/primary')}/session/${sessionId}/prs/42/refresh`,
    );
    expect(disabledRes.status).toBe(503);
    expect(disabledRes.body).toMatchObject({
      code: 'pr_refresh_disabled',
      retryable: true,
    });

    // During boot, wait for the real installSessionPrRefreshLocals boot promise
    // after the HTTP request has entered the route handler instead of returning
    // premature 503 while prWatchDeps are still loading.
    let resolveDeps!: () => void;
    const depsReady = new Promise<void>((resolve) => {
      resolveDeps = resolve;
    });
    let notifyRequestArrived!: () => void;
    const requestArrived = new Promise<void>((resolve) => {
      notifyRequestArrived = resolve;
    });
    const refreshBoot = vi.fn(
      async (): Promise<RefreshBoundSessionPrResult> => ({
        kind: 'ok',
        pr: {
          number: 42,
          url: 'https://github.com/o/r/pull/42',
          state: 'open',
        },
      }),
    );
    const fakeHandle = {
      refreshNow: refreshBoot,
      isRefreshAvailable: () => true,
      drainNow: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
      stopWatch: vi.fn().mockResolvedValue(undefined),
      whenIdle: vi.fn().mockResolvedValue(undefined),
    } as unknown as NonNullable<ReturnType<typeof startSessionPrRefreshTimer>>;
    const { app: bootingApp } = makeFixture({
      onRequest: () => notifyRequestArrived(),
    });
    (bootingApp.locals as Record<string, unknown>)['sessionPrRefreshBoot'] =
      installSessionPrRefreshLocals(bootingApp.locals, {
        getTimer: () => fakeHandle,
        handle: fakeHandle,
        depsReady,
        isCurrentGeneration: () => true,
      });
    const bootReq = request(bootingApp)
      .post(
        `/workspaces/${encodeURIComponent('/repo/primary')}/session/${sessionId}/prs/42/refresh`,
      )
      .then((res) => res);
    await requestArrived;
    await new Promise((resolve) => setTimeout(resolve, 25));
    resolveDeps();
    const bootRes = await bootReq;
    expect(bootRes.status).toBe(200);
    expect(refreshBoot).toHaveBeenCalledTimes(1);

    const refresh = vi.fn(
      async (): Promise<RefreshBoundSessionPrResult> => ({
        kind: 'error',
        status: 409,
        code: 'pr_terminal',
        message: 'Merged pull requests cannot be refreshed.',
        retryable: false,
      }),
    );
    const { app: errApp } = makeFixture({ refresh });
    const errRes = await request(errApp).post(
      `/workspaces/${encodeURIComponent('/repo/primary')}/session/${sessionId}/prs/42/refresh`,
    );
    expect(errRes.status).toBe(409);
    expect(errRes.body).toEqual({
      error: 'Merged pull requests cannot be refreshed.',
      code: 'pr_terminal',
      retryable: false,
    });
  });
});
