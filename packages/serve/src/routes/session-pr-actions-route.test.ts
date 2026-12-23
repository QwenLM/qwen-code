/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionPr } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import type { RefreshBoundSessionPrResult } from '../server/session-pr-refresh.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { resolveTrustedRuntime } from '../workspace-route-runtime.js';
import { registerSessionRoutes } from './session.js';
import { registerSessionPrActionsRoutes } from './session-pr-actions-route.js';

function createRuntimeWithDirs(
  rootDir: string,
  name: string,
  primary: boolean,
  trusted: boolean,
  generationClosed = false,
): WorkspaceRuntime {
  const workspaceCwd = path.join(rootDir, name, 'repo');
  const runtimeBaseDir = path.join(rootDir, name, 'runtime');
  fs.mkdirSync(workspaceCwd, { recursive: true });
  fs.mkdirSync(runtimeBaseDir, { recursive: true });
  const bridge = {
    markSessionCatalogChanged: vi.fn(),
  } as unknown as AcpSessionBridge;
  const generationGuard = createWorkspaceGenerationGuard();
  if (generationClosed) {
    generationGuard.close();
  }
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
    generationGuard,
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

describe('session-pr-actions-route', () => {
  const sessionId = '11111111-1111-4111-8111-111111111111';
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-pr-actions-'));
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
    secondaryGenerationClosed?: boolean;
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
      options?.secondaryGenerationClosed ?? false,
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
    const mutateStrictCalls: Array<boolean | undefined> = [];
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
      mutate: (opts?: { strict?: boolean }) => {
        mutateStrictCalls.push(opts?.strict);
        return (_req, _res, next) => next();
      },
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
    return {
      app,
      primaryRuntime,
      secondaryRuntime,
      untrustedRuntime,
      mutateStrictCalls,
    };
  }

  it('registers PR action routes through registerSessionRoutes and enforces strict mutation', async () => {
    const primaryRuntime = createRuntimeWithDirs(
      tmpRoot,
      'primary',
      true,
      true,
    );
    const registry = createWorkspaceRegistry([primaryRuntime]);
    const app = express();
    app.use(express.json());
    registerSessionRoutes(app, {
      boundWorkspace: primaryRuntime.workspaceCwd,
      bridge: primaryRuntime.bridge,
      workspaceRegistry: registry,
      archiveCoordinator: {
        runSharedMany: async (_ids: string[], fn: () => Promise<unknown>) =>
          await fn(),
      } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
      mutate: () => (_req, _res, next) => next(),
      sendBridgeError,
      sessionShellCommandEnabled: true,
      languageCodes: ['en'],
    });
    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(primaryRuntime.workspaceCwd)}/session/not-a-uuid/prs/42/update-branch`,
      )
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_session_id');
  });

  it('updates branch for selected trusted runtime using runtime env and returns refreshed PR', async () => {
    const updateBranch = vi.fn(async () => ({
      kind: 'ok' as const,
      message: 'Updating pull request branch.',
    }));
    const refreshedPr: Omit<SessionPr, 'createdAt'> = {
      number: 42,
      url: 'https://github.com/QwenLM/qwen-code/pull/42',
      state: 'open',
      activity: {
        observedAt: '2026-12-13T11:00:00Z',
        headSha: 'c'.repeat(40),
        mergeStateStatus: 'clean',
      },
    };
    const refresh = vi.fn(async () => ({
      kind: 'ok' as const,
      pr: refreshedPr,
    }));
    const { app, secondaryRuntime, mutateStrictCalls } = makeApp({
      updateBranch,
      refresh,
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
      .send({ expectedHeadSha: 'a'.repeat(40) });

    expect(res.status).toBe(200);
    expect(mutateStrictCalls).toEqual([true, true]);
    expect(updateBranch).toHaveBeenCalledWith(
      'https://github.com/QwenLM/qwen-code/pull/42',
      secondaryRuntime.workspaceCwd,
      {
        expectedHeadSha: 'a'.repeat(40),
        env: secondaryRuntime.env.effectiveEnv,
        signal: expect.any(AbortSignal),
      },
    );
    expect(refresh).toHaveBeenCalledWith(secondaryRuntime, sessionId, 42);
    expect(res.body).toEqual({
      updated: true,
      message: 'Updating pull request branch.',
      pr: refreshedPr,
    });
  });

  it('still returns 200 when post-update refresh is absent or fails', async () => {
    const updateBranch = vi.fn(async () => ({
      kind: 'ok' as const,
      message: 'Updating pull request branch.',
    }));
    const refresh = vi.fn(async () => ({
      kind: 'error' as const,
      status: 503 as const,
      code: 'pr_refresh_disabled',
      message: 'disabled',
      retryable: true,
    }));
    const { app, primaryRuntime } = makeApp({ updateBranch, refresh });
    seedSessionWithPrs(primaryRuntime, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);

    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(primaryRuntime.workspaceCwd)}/session/${sessionId}/prs/42/update-branch`,
      )
      .send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      updated: true,
      message: 'Updating pull request branch.',
    });
  });

  it('rejects untrusted runtime, unknown fields, terminal PRs, disallowed hosts, and closed generation', async () => {
    const updateBranch = vi.fn();
    const { app, primaryRuntime, untrustedRuntime, secondaryRuntime } = makeApp(
      {
        updateBranch,
        isAllowedHost: async (host) => host === 'github.com',
        secondaryGenerationClosed: true,
      },
    );

    // Untrusted workspace fails closed without falling back to primary.
    const untrustedRes = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(untrustedRuntime.workspaceCwd)}/session/${sessionId}/prs/42/update-branch`,
      )
      .send({});
    expect(untrustedRes.status).toBe(403);

    // Unknown body field rejected.
    const unknownFieldRes = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(primaryRuntime.workspaceCwd)}/session/${sessionId}/prs/42/update-branch`,
      )
      .send({ url: 'https://github.com/evil/repo/pull/99' });
    expect(unknownFieldRes.status).toBe(400);
    expect(unknownFieldRes.body.code).toBe('invalid_pr_action');

    // Terminal PR rejected.
    seedSessionWithPrs(primaryRuntime, sessionId, [
      {
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        state: 'merged',
      },
      {
        number: 43,
        url: 'https://evil.example/o/r/pull/43',
        state: 'open',
      },
    ]);
    const terminalRes = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(primaryRuntime.workspaceCwd)}/session/${sessionId}/prs/42/update-branch`,
      )
      .send({});
    expect(terminalRes.status).toBe(409);
    expect(terminalRes.body.code).toBe('pr_terminal');

    // Disallowed host rejected fail-closed.
    const badHostRes = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(primaryRuntime.workspaceCwd)}/session/${sessionId}/prs/43/update-branch`,
      )
      .send({});
    expect(badHostRes.status).toBe(403);
    expect(badHostRes.body.code).toBe('pr_host_not_allowed');

    // Closed workspace generation fails closed with 503.
    seedSessionWithPrs(secondaryRuntime, sessionId, [
      {
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        state: 'open',
      },
    ]);
    const closedGenRes = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(secondaryRuntime.workspaceCwd)}/session/${sessionId}/prs/42/update-branch`,
      )
      .send({});
    expect(closedGenRes.status).toBe(503);
    expect(updateBranch).not.toHaveBeenCalled();
  });

  it('sanitizes workspace and binary paths and maps every failure reason including head_mismatch and mutation vs read timeouts', async () => {
    type MappedReason =
      | 'merge_conflict'
      | 'head_mismatch'
      | 'forbidden'
      | 'not_found'
      | 'unprocessable'
      | 'rate_limited'
      | 'timed_out'
      | 'cli_unavailable';
    let nextReason: MappedReason = 'merge_conflict';
    const { app, primaryRuntime } = makeApp({
      updateBranch: async () => ({
        kind: 'error',
        reason: nextReason,
        message: `${nextReason} in ${primaryRuntime.workspaceCwd} via /opt/homebrew/bin/gh`,
        binary: '/opt/homebrew/bin/gh',
      }),
      listBlockingReviews: async () => ({
        kind: 'error',
        reason: 'timed_out',
        message: 'gh api graphql timed out after 15000ms',
      }),
    });
    seedSessionWithPrs(primaryRuntime, sessionId, [
      {
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        state: 'open',
      },
    ]);
    const ws = encodeURIComponent(primaryRuntime.workspaceCwd);
    const url = `/workspaces/${ws}/session/${sessionId}/prs/42/update-branch`;

    const cases: Array<{
      reason: MappedReason;
      status: number;
      code: string;
      retryable: boolean;
    }> = [
      {
        reason: 'merge_conflict',
        status: 409,
        code: 'pr_merge_conflict',
        retryable: false,
      },
      {
        reason: 'head_mismatch',
        status: 409,
        code: 'pr_head_mismatch',
        retryable: false,
      },
      {
        reason: 'forbidden',
        status: 403,
        code: 'pr_action_forbidden',
        retryable: false,
      },
      {
        reason: 'not_found',
        status: 404,
        code: 'pr_not_found',
        retryable: false,
      },
      {
        reason: 'unprocessable',
        status: 422,
        code: 'pr_action_unprocessable',
        retryable: false,
      },
      {
        reason: 'rate_limited',
        status: 503,
        code: 'github_rate_limited',
        retryable: true,
      },
      {
        reason: 'timed_out',
        status: 503,
        code: 'github_timeout',
        retryable: false,
      },
      {
        reason: 'cli_unavailable',
        status: 502,
        code: 'github_cli_unavailable',
        retryable: false,
      },
    ];
    for (const c of cases) {
      nextReason = c.reason;
      const res = await request(app).post(url).send({});
      expect(res.status).toBe(c.status);
      expect(res.body.code).toBe(c.code);
      expect(res.body.retryable).toBe(c.retryable);
      expect(res.body.error).toContain('<workspace>');
      expect(res.body.error).not.toContain(primaryRuntime.workspaceCwd);
      expect(res.body.error).not.toContain('/opt/homebrew/bin/gh');
    }

    // Read-only GET blocking-reviews keeps retryable=true on timeout.
    const getTimeout = await request(app).get(
      `/workspaces/${ws}/session/${sessionId}/prs/42/blocking-reviews`,
    );
    expect(getTimeout.status).toBe(503);
    expect(getTimeout.body.code).toBe('github_timeout');
    expect(getTimeout.body.retryable).toBe(true);
  });

  it('enforces session-binding authorization: unknown session, unbound/duplicate number, corrupt sidecar, and non-GitHub binding', async () => {
    const updateBranch = vi.fn();
    const { app, primaryRuntime } = makeApp({ updateBranch });
    const ws = encodeURIComponent(primaryRuntime.workspaceCwd);

    // Unknown session -> 404 session_not_found
    const unknownRes = await request(app)
      .post(
        `/workspaces/${ws}/session/22222222-2222-4222-8222-222222222222/prs/42/update-branch`,
      )
      .send({});
    expect(unknownRes.status).toBe(404);
    expect(unknownRes.body.code).toBe('session_not_found');

    // Seed session with duplicate #42 bindings and a GitLab #44 binding
    seedSessionWithPrs(primaryRuntime, sessionId, [
      { number: 42, url: 'https://github.com/org-a/r/pull/42', state: 'open' },
      { number: 42, url: 'https://github.com/org-b/r/pull/42', state: 'open' },
      {
        number: 44,
        url: 'https://gitlab.com/org/repo/-/merge_requests/44',
        state: 'open',
      },
    ]);

    // Unbound PR #99 -> 404 pr_not_bound
    const unboundRes = await request(app)
      .post(`/workspaces/${ws}/session/${sessionId}/prs/99/update-branch`)
      .send({});
    expect(unboundRes.status).toBe(404);
    expect(unboundRes.body.code).toBe('pr_not_bound');

    // Duplicate #42 -> 404 pr_not_bound
    const dupRes = await request(app)
      .post(`/workspaces/${ws}/session/${sessionId}/prs/42/update-branch`)
      .send({});
    expect(dupRes.status).toBe(404);
    expect(dupRes.body.code).toBe('pr_not_bound');

    // Non-GitHub binding #44 -> 400 pr_action_unsupported
    const gitlabRes = await request(app)
      .post(`/workspaces/${ws}/session/${sessionId}/prs/44/update-branch`)
      .send({});
    expect(gitlabRes.status).toBe(400);
    expect(gitlabRes.body.code).toBe('pr_action_unsupported');

    // Corrupt sidecar -> 503 session_pr_sidecar_unavailable
    const service = createWorkspaceRuntimeSessionService(primaryRuntime);
    const prPath = service.getPrSessionPathForArchiveState(sessionId, 'active');
    fs.writeFileSync(prPath, '{not valid json', 'utf8');
    const corruptRes = await request(app)
      .post(`/workspaces/${ws}/session/${sessionId}/prs/42/update-branch`)
      .send({});
    expect(corruptRes.status).toBe(503);
    expect(corruptRes.body.code).toBe('session_pr_sidecar_unavailable');
    expect(updateBranch).not.toHaveBeenCalled();
  });

  it('lists live blocking reviews for a bound PR and sets read cache headers', async () => {
    const listBlockingReviews = vi.fn(async () => ({
      kind: 'ok' as const,
      state: 'open' as const,
      headSha: 'd'.repeat(40),
      viewerLogin: 'wenshao',
      reviews: [
        {
          id: '6311345541',
          author: 'bot',
          submittedAt: '2026-12-13T09:00:00Z',
          commitSha: 'a'.repeat(40),
          bodyExcerpt: 'Fix lint',
        },
      ],
    }));
    const { app, primaryRuntime } = makeApp({ listBlockingReviews });
    seedSessionWithPrs(primaryRuntime, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);

    const res = await request(app).get(
      `/workspaces/${encodeURIComponent(primaryRuntime.workspaceCwd)}/session/${sessionId}/prs/42/blocking-reviews`,
    );
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(listBlockingReviews).toHaveBeenCalledWith(
      'https://github.com/QwenLM/qwen-code/pull/42',
      primaryRuntime.workspaceCwd,
      {
        env: primaryRuntime.env.effectiveEnv,
        signal: expect.any(AbortSignal),
      },
    );
    expect('truncated' in res.body).toBe(false);
    expect(res.body).toEqual({
      state: 'open',
      headSha: 'd'.repeat(40),
      viewerLogin: 'wenshao',
      reviews: [
        {
          id: '6311345541',
          author: 'bot',
          submittedAt: '2026-12-13T09:00:00Z',
          commitSha: 'a'.repeat(40),
          bodyExcerpt: 'Fix lint',
        },
      ],
    });
  });

  it('dismisses a review with validated message and returns refreshed PR', async () => {
    const dismissReview = vi.fn(async () => ({
      kind: 'ok' as const,
      reviewId: '6311345541',
    }));
    const refreshedPr: Omit<SessionPr, 'createdAt'> = {
      number: 42,
      url: 'https://github.com/QwenLM/qwen-code/pull/42',
      state: 'open',
      activity: {
        observedAt: '2026-12-13T11:10:00Z',
        reviewDecision: 'approved',
      },
    };
    const refresh = vi.fn(async () => ({
      kind: 'ok' as const,
      pr: refreshedPr,
    }));
    const { app, primaryRuntime } = makeApp({ dismissReview, refresh });
    seedSessionWithPrs(primaryRuntime, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);

    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(primaryRuntime.workspaceCwd)}/session/${sessionId}/prs/42/reviews/6311345541/dismiss`,
      )
      .send({ message: '  Addressed in latest commit  ' });

    expect(res.status).toBe(200);
    expect(dismissReview).toHaveBeenCalledWith(
      'https://github.com/QwenLM/qwen-code/pull/42',
      primaryRuntime.workspaceCwd,
      {
        reviewId: '6311345541',
        message: 'Addressed in latest commit',
        env: primaryRuntime.env.effectiveEnv,
        signal: expect.any(AbortSignal),
      },
    );
    expect(res.body).toEqual({
      dismissed: true,
      reviewId: '6311345541',
      pr: refreshedPr,
    });
  });

  it('rejects non-numeric reviewId, blank message, or unknown dismiss fields', async () => {
    const dismissReview = vi.fn();
    const { app, primaryRuntime } = makeApp({ dismissReview });
    seedSessionWithPrs(primaryRuntime, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);
    const ws = encodeURIComponent(primaryRuntime.workspaceCwd);

    const badId = await request(app)
      .post(
        `/workspaces/${ws}/session/${sessionId}/prs/42/reviews/PRR_abc/dismiss`,
      )
      .send({ message: 'Stale' });
    expect(badId.status).toBe(400);
    expect(badId.body.code).toBe('invalid_review_id');

    const emptyMsg = await request(app)
      .post(
        `/workspaces/${ws}/session/${sessionId}/prs/42/reviews/6311345541/dismiss`,
      )
      .send({ message: '   ' });
    expect(emptyMsg.status).toBe(400);

    const extraKey = await request(app)
      .post(
        `/workspaces/${ws}/session/${sessionId}/prs/42/reviews/6311345541/dismiss`,
      )
      .send({ message: 'Stale', repo: 'other/repo' });
    expect(extraKey.status).toBe(400);

    const arrayBody = await request(app)
      .post(`/workspaces/${ws}/session/${sessionId}/prs/42/update-branch`)
      .send([]);
    expect(arrayBody.status).toBe(400);
    expect(arrayBody.body.code).toBe('invalid_pr_action');
    expect(dismissReview).not.toHaveBeenCalled();
  });

  it('bounds waiting on sessionPrRefreshBoot so a stalled boot never hangs a succeeded action', async () => {
    const neverSettles = new Promise<void>(() => {});
    const { app, primaryRuntime } = makeApp({
      updateBranch: async () => ({
        kind: 'ok',
        message: 'Updating pull request branch.',
      }),
      refreshBoot: neverSettles,
      refreshBootWaitMs: 30,
    });
    seedSessionWithPrs(primaryRuntime, sessionId, [
      {
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
        state: 'open',
      },
    ]);
    const startedAt = Date.now();
    const res = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(primaryRuntime.workspaceCwd)}/session/${sessionId}/prs/42/update-branch`,
      )
      .send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      updated: true,
      message: 'Updating pull request branch.',
    });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });
});
