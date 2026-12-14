/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionPr } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { currentServeFeaturesForRunQwenServe } from '../run-qwen-serve.js';
import { sendBridgeError } from '../server/error-response.js';
import type { RefreshBoundSessionPrResult } from '../server/session-pr-refresh.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { resolveTrustedRuntime } from '../workspace-route-runtime.js';
import { registerSessionPrActionsRoutes } from './session-pr-actions-route.js';

function createRuntimeWithDirs(
  rootDir: string,
  name: string,
  primary: boolean,
  trusted: boolean,
): WorkspaceRuntime {
  const workspaceCwd = path.join(rootDir, name, 'repo');
  const runtimeBaseDir = path.join(rootDir, name, 'runtime');
  fs.mkdirSync(workspaceCwd, { recursive: true });
  fs.mkdirSync(runtimeBaseDir, { recursive: true });
  const bridge = {
    markSessionCatalogChanged: vi.fn(),
  } as unknown as AcpSessionBridge;
  return {
    workspaceId: randomUUID(),
    workspaceCwd,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary,
    trusted,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: { PATH: process.env['PATH'], CUSTOM_WS: name },
    },
    bridge,
    generationGuard: createWorkspaceGenerationGuard(),
  } as unknown as WorkspaceRuntime;
}

function seedSessionWithPrs(
  runtime: WorkspaceRuntime,
  sessionId: string,
  prs: Array<Omit<SessionPr, 'createdAt'> & { createdAt?: string }>,
): void {
  const service = createWorkspaceRuntimeSessionService(runtime);
  const prPath = service.getPrSessionPathForArchiveState(sessionId, 'active');
  const chatsDir = path.dirname(prPath);
  fs.mkdirSync(chatsDir, { recursive: true });
  fs.writeFileSync(
    path.join(chatsDir, `${sessionId}.jsonl`),
    `${JSON.stringify({
      uuid: '00000000-0000-4000-8000-000000000001',
      parentUuid: null,
      sessionId,
      cwd: runtime.workspaceCwd,
      type: 'user',
      timestamp: '2026-12-13T00:00:00Z',
    })}\n`,
    'utf8',
  );
  const normalizedPrs: SessionPr[] = prs.map((pr) => ({
    ...pr,
    createdAt: pr.createdAt ?? '2026-12-13T00:00:00Z',
  }));
  fs.writeFileSync(prPath, JSON.stringify({ prs: normalizedPrs }), 'utf8');
}

describe('session-pr-actions-route guards and bootstrap capabilities', () => {
  const sessionId = '11111111-1111-4111-8111-111111111111';
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-pr-guards-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function makeApp(options?: {
    updateBranch?: Parameters<
      typeof registerSessionPrActionsRoutes
    >[1]['updateBranch'];
    listBlockingReviews?: Parameters<
      typeof registerSessionPrActionsRoutes
    >[1]['listBlockingReviews'];
    dismissReview?: Parameters<
      typeof registerSessionPrActionsRoutes
    >[1]['dismissReview'];
    isAllowedHost?: Parameters<
      typeof registerSessionPrActionsRoutes
    >[1]['isAllowedHost'];
    refresh?: (
      runtime: WorkspaceRuntime,
      id: string,
      number: number,
    ) => Promise<RefreshBoundSessionPrResult>;
    refreshBoot?: Promise<unknown>;
    refreshBootWaitMs?: number;
  }) {
    const primaryRuntime = createRuntimeWithDirs(
      tmpRoot,
      'primary',
      true,
      true,
    );
    const secondaryRuntime = createRuntimeWithDirs(
      tmpRoot,
      'secondary',
      false,
      true,
    );
    const untrustedRuntime = createRuntimeWithDirs(
      tmpRoot,
      'untrusted',
      false,
      false,
    );
    const registry = createWorkspaceRegistry([
      primaryRuntime,
      secondaryRuntime,
      untrustedRuntime,
    ]);
    const app = express();
    app.use(express.json());
    if (options?.refresh) {
      (
        app.locals as { sessionPrRefreshBound?: typeof options.refresh }
      ).sessionPrRefreshBound = options.refresh;
    }
    if (options?.refreshBoot) {
      (
        app.locals as { sessionPrRefreshBoot?: Promise<unknown> }
      ).sessionPrRefreshBoot = options.refreshBoot;
    }
    registerSessionPrActionsRoutes(app, {
      mutate: () => (_req, _res, next) => next(),
      requireTrustedRuntimeForWorkspaceRoute: (req, res) =>
        resolveTrustedRuntime(registry, req, res),
      sendBridgeError,
      updateBranch: options?.updateBranch,
      listBlockingReviews: options?.listBlockingReviews,
      dismissReview: options?.dismissReview,
      isAllowedHost: options?.isAllowedHost ?? (async () => true),
      ...(options?.refreshBootWaitMs !== undefined
        ? { refreshBootWaitMs: options.refreshBootWaitMs }
        : {}),
    });
    return { app, primaryRuntime, secondaryRuntime, untrustedRuntime };
  }

  it('omits session_pr_actions from bootstrap features on hosted-harness profile and includes it otherwise', () => {
    const baseOpts: Parameters<typeof currentServeFeaturesForRunQwenServe>[0] =
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpRoot,
      };
    const hostCaps = {
      nativeDirectoryPickerAvailable: false,
      localPathOpenAvailable: false,
      localTerminalOpenAvailable: false,
    };

    const hostedFeatures = currentServeFeaturesForRunQwenServe(
      { ...baseOpts, profile: 'hosted-harness' },
      false,
      true,
      true,
      false,
      false,
      {},
      hostCaps,
      false,
    );
    expect(hostedFeatures).not.toContain('session_pr_actions');
    expect(hostedFeatures).not.toContain('session_message_deletion');

    const standardFeatures = currentServeFeaturesForRunQwenServe(
      baseOpts,
      false,
      true,
      true,
      false,
      false,
      {},
      hostCaps,
      false,
    );
    expect(standardFeatures).toContain('session_pr_actions');
  });

  it('passes allowWorkspaceRemote: false to isAllowedHost so workspace remotes cannot widen the host allowlist', async () => {
    const updateBranch = vi.fn();
    const isAllowedHost = vi.fn(
      async (
        _host: string,
        _cwd: string,
        _env: Readonly<Record<string, string | undefined>> | undefined,
        opts?: { allowWorkspaceRemote?: boolean },
      ) => opts?.allowWorkspaceRemote !== false,
    );
    const { app, primaryRuntime } = makeApp({ updateBranch, isAllowedHost });
    seedSessionWithPrs(primaryRuntime, sessionId, [
      {
        number: 42,
        url: 'https://ghe.internal/org/repo/pull/42',
        state: 'open',
      },
    ]);

    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(primaryRuntime.workspaceCwd)}/session/${sessionId}/prs/42/update-branch`,
      )
      .send({});

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('pr_host_not_allowed');
    expect(isAllowedHost).toHaveBeenCalledWith(
      'ghe.internal',
      primaryRuntime.workspaceCwd,
      primaryRuntime.env.effectiveEnv,
      { allowWorkspaceRemote: false },
    );
    expect(updateBranch).not.toHaveBeenCalled();
  });

  it('rejects a persisted binding whose URL number disagrees with its bound number before any gh call', async () => {
    const updateBranch = vi.fn();
    const listBlockingReviews = vi.fn();
    const isAllowedHost = vi.fn(async () => true);
    const { app, primaryRuntime } = makeApp({
      updateBranch,
      listBlockingReviews,
      isAllowedHost,
    });
    seedSessionWithPrs(primaryRuntime, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/43',
        state: 'open',
      },
    ]);
    const base = `/workspaces/${encodeURIComponent(primaryRuntime.workspaceCwd)}/session/${sessionId}/prs/42`;

    const readRes = await request(app).get(`${base}/blocking-reviews`);
    expect(readRes.status).toBe(404);
    expect(readRes.body.code).toBe('pr_not_bound');
    expect(readRes.body.error).toMatch(/does not match/i);

    const writeRes = await request(app).post(`${base}/update-branch`).send({});
    expect(writeRes.status).toBe(404);
    expect(writeRes.body.code).toBe('pr_not_bound');
    expect(isAllowedHost).not.toHaveBeenCalled();
    expect(updateBranch).not.toHaveBeenCalled();
    expect(listBlockingReviews).not.toHaveBeenCalled();
  });

  it('rejects untrusted workspaces with 403 across all three PR action routes without invoking gh deps', async () => {
    const updateBranch = vi.fn();
    const listBlockingReviews = vi.fn();
    const dismissReview = vi.fn();
    const { app, untrustedRuntime } = makeApp({
      updateBranch,
      listBlockingReviews,
      dismissReview,
    });
    const ws = encodeURIComponent(untrustedRuntime.workspaceCwd);

    const updateRes = await request(app)
      .post(`/workspaces/${ws}/session/${sessionId}/prs/42/update-branch`)
      .send({});
    const listRes = await request(app).get(
      `/workspaces/${ws}/session/${sessionId}/prs/42/blocking-reviews`,
    );
    const dismissRes = await request(app)
      .post(
        `/workspaces/${ws}/session/${sessionId}/prs/42/reviews/6311345541/dismiss`,
      )
      .send({ message: 'Fixed' });

    expect(updateRes.status).toBe(403);
    expect(listRes.status).toBe(403);
    expect(dismissRes.status).toBe(403);
    expect(updateBranch).not.toHaveBeenCalled();
    expect(listBlockingReviews).not.toHaveBeenCalled();
    expect(dismissReview).not.toHaveBeenCalled();
  });

  it('rejects malformed expectedHeadSha and non-decimal prNumber before invoking gh', async () => {
    const updateBranch = vi.fn();
    const { app, primaryRuntime } = makeApp({ updateBranch });
    const ws = encodeURIComponent(primaryRuntime.workspaceCwd);

    for (const badBody of [
      { expectedHeadSha: 123 },
      { expectedHeadSha: 'not-a-sha!' },
    ]) {
      const res = await request(app)
        .post(`/workspaces/${ws}/session/${sessionId}/prs/42/update-branch`)
        .send(badBody);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_pr_action');
    }

    for (const badNum of ['0x2A', 'abc']) {
      const res = await request(app)
        .post(
          `/workspaces/${ws}/session/${sessionId}/prs/${badNum}/update-branch`,
        )
        .send({});
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_pr_number');
    }

    expect(updateBranch).not.toHaveBeenCalled();
  });

  it('covers dismiss timeout/failed mapping, dismiss refresh failure fallback, and truncated blocking reviews', async () => {
    let dismissMode: 'timed_out' | 'failed' | 'ok' = 'timed_out';
    const { app, primaryRuntime } = makeApp({
      dismissReview: async () => {
        if (dismissMode === 'ok') {
          return { kind: 'ok', reviewId: '6311345541' };
        }
        return {
          kind: 'error',
          reason: dismissMode,
          message: `dismiss failed in ${primaryRuntime.workspaceCwd} via /opt/custom/gh`,
          binary: '/opt/custom/gh',
        };
      },
      listBlockingReviews: async () => ({
        kind: 'ok',
        state: 'open',
        truncated: true,
        reviews: [],
      }),
      refresh: async () => ({
        kind: 'error',
        status: 503,
        code: 'pr_refresh_failed',
        message: 'refresh failed',
        retryable: true,
      }),
    });
    seedSessionWithPrs(primaryRuntime, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);
    const ws = encodeURIComponent(primaryRuntime.workspaceCwd);

    const timeoutRes = await request(app)
      .post(
        `/workspaces/${ws}/session/${sessionId}/prs/42/reviews/6311345541/dismiss`,
      )
      .send({ message: 'Resolved' });
    expect(timeoutRes.status).toBe(503);
    expect(timeoutRes.body).toMatchObject({
      code: 'github_timeout',
      retryable: false,
    });
    expect(timeoutRes.body.error).not.toContain(primaryRuntime.workspaceCwd);
    expect(timeoutRes.body.error).not.toContain('/opt/custom/gh');

    dismissMode = 'failed';
    const failedRes = await request(app)
      .post(
        `/workspaces/${ws}/session/${sessionId}/prs/42/reviews/6311345541/dismiss`,
      )
      .send({ message: 'Resolved' });
    expect(failedRes.status).toBe(502);
    expect(failedRes.body).toMatchObject({
      code: 'github_action_failed',
      retryable: false,
    });

    dismissMode = 'ok';
    const okRes = await request(app)
      .post(
        `/workspaces/${ws}/session/${sessionId}/prs/42/reviews/6311345541/dismiss`,
      )
      .send({ message: 'Resolved' });
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({ dismissed: true, reviewId: '6311345541' });

    const truncatedRes = await request(app).get(
      `/workspaces/${ws}/session/${sessionId}/prs/42/blocking-reviews`,
    );
    expect(truncatedRes.status).toBe(200);
    expect(truncatedRes.body).toEqual({
      state: 'open',
      reviews: [],
      truncated: true,
    });
  });

  it('aborts with 503 when workspace generation closes during the isAllowedHost await', async () => {
    const updateBranch = vi.fn();
    const { app, secondaryRuntime } = makeApp({
      updateBranch,
      isAllowedHost: async () => {
        secondaryRuntime.generationGuard?.close();
        return true;
      },
    });
    seedSessionWithPrs(secondaryRuntime, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);

    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(secondaryRuntime.workspaceCwd)}/session/${sessionId}/prs/42/update-branch`,
      )
      .send({});

    expect(res.status).toBe(503);
    expect(updateBranch).not.toHaveBeenCalled();
  });

  it('waits for sessionPrRefreshBoot to install sessionPrRefreshBound and returns the refreshed PR', async () => {
    const refreshedPr: Omit<SessionPr, 'createdAt'> = {
      number: 42,
      url: 'https://github.com/QwenLM/qwen-code/pull/42',
      state: 'open',
      activity: {
        observedAt: '2026-12-14T02:00:00Z',
        mergeStateStatus: 'clean',
      },
    };
    const refresh = vi.fn(async () => ({
      kind: 'ok' as const,
      pr: refreshedPr,
    }));
    let resolveBoot!: () => void;
    const refreshBoot = new Promise<void>((resolve) => {
      resolveBoot = resolve;
    });
    const { app, primaryRuntime } = makeApp({
      updateBranch: async () => ({
        kind: 'ok',
        message: 'Updating pull request branch.',
      }),
      refreshBoot,
      refreshBootWaitMs: 500,
    });
    seedSessionWithPrs(primaryRuntime, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);

    setTimeout(() => {
      (
        app.locals as { sessionPrRefreshBound?: typeof refresh }
      ).sessionPrRefreshBound = refresh;
      resolveBoot();
    }, 10);

    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(primaryRuntime.workspaceCwd)}/session/${sessionId}/prs/42/update-branch`,
      )
      .send({});

    expect(res.status).toBe(200);
    expect(refresh).toHaveBeenCalledWith(primaryRuntime, sessionId, 42);
    expect(res.body).toEqual({
      updated: true,
      message: 'Updating pull request branch.',
      pr: refreshedPr,
    });
  });

  it('routes secondary-workspace GET blocking-reviews through the secondary runtime cwd and env', async () => {
    const listBlockingReviews = vi.fn(async () => ({
      kind: 'ok' as const,
      state: 'open' as const,
      reviews: [],
    }));
    const { app, primaryRuntime, secondaryRuntime } = makeApp({
      listBlockingReviews,
    });
    seedSessionWithPrs(secondaryRuntime, sessionId, [
      {
        number: 77,
        url: 'https://github.com/QwenLM/qwen-code/pull/77',
        state: 'open',
      },
    ]);

    const res = await request(app).get(
      `/workspaces/${encodeURIComponent(secondaryRuntime.workspaceCwd)}/session/${sessionId}/prs/77/blocking-reviews`,
    );

    expect(res.status).toBe(200);
    expect(listBlockingReviews).toHaveBeenCalledWith(
      'https://github.com/QwenLM/qwen-code/pull/77',
      secondaryRuntime.workspaceCwd,
      {
        env: secondaryRuntime.env.effectiveEnv,
        signal: expect.any(AbortSignal),
      },
    );
    expect(listBlockingReviews).not.toHaveBeenCalledWith(
      expect.anything(),
      primaryRuntime.workspaceCwd,
      expect.anything(),
    );
  });

  it('aborts the gh AbortSignal when the HTTP client disconnects mid-request', async () => {
    let observedSignal: AbortSignal | undefined;
    let notifyEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      notifyEntered = resolve;
    });
    const listBlockingReviews = vi.fn(
      (
        _url: string,
        _cwd: string,
        opts?: { signal?: AbortSignal },
      ): Promise<
        Awaited<
          ReturnType<
            NonNullable<
              Parameters<
                typeof registerSessionPrActionsRoutes
              >[1]['listBlockingReviews']
            >
          >
        >
      > => {
        observedSignal = opts?.signal;
        notifyEntered();
        return new Promise((resolve) => {
          opts?.signal?.addEventListener('abort', () => {
            resolve({
              kind: 'error',
              reason: 'failed',
              message: 'The GitHub request was aborted.',
            });
          });
        });
      },
    );
    const { app, primaryRuntime } = makeApp({ listBlockingReviews });
    seedSessionWithPrs(primaryRuntime, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);

    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Expected numeric server port');
      }
      const req = http.get({
        host: '127.0.0.1',
        port: addr.port,
        path: `/workspaces/${encodeURIComponent(primaryRuntime.workspaceCwd)}/session/${sessionId}/prs/42/blocking-reviews`,
      });
      req.on('error', () => {
        // Expected ECONNRESET on client abort.
      });
      await entered;
      expect(observedSignal?.aborted).toBe(false);
      req.destroy();
      await vi.waitFor(() => {
        expect(observedSignal?.aborted).toBe(true);
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('skips invoking gh when the HTTP client disconnects while isAllowedHost is awaiting', async () => {
    let notifyHostCheck!: () => void;
    const hostCheckEntered = new Promise<void>((resolve) => {
      notifyHostCheck = resolve;
    });
    let releaseHostCheck!: (allowed: boolean) => void;
    const hostCheckGate = new Promise<boolean>((resolve) => {
      releaseHostCheck = resolve;
    });
    const updateBranch = vi.fn();
    const { app, primaryRuntime } = makeApp({
      updateBranch,
      isAllowedHost: async () => {
        notifyHostCheck();
        return hostCheckGate;
      },
    });
    seedSessionWithPrs(primaryRuntime, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);

    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Expected numeric server port');
      }
      const req = http.request({
        host: '127.0.0.1',
        port: addr.port,
        method: 'POST',
        path: `/workspaces/${encodeURIComponent(primaryRuntime.workspaceCwd)}/session/${sessionId}/prs/42/update-branch`,
        headers: { 'content-type': 'application/json' },
      });
      req.on('error', () => {
        // Expected on abrupt disconnect.
      });
      req.end('{}');
      await hostCheckEntered;
      req.destroy();
      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseHostCheck(true);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(updateBranch).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
