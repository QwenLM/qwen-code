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
import * as fileDiff from '@qwen-code/qwen-code-core/utils/github-pr-file-diff.js';
import type { SessionPr } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { getAdvertisedServeFeatures } from '../capabilities.js';
import { sendBridgeError } from '../server/error-response.js';
import type { RefreshBoundSessionPrResult } from '../server/session-pr-refresh.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { resolveTrustedRuntime } from '../workspace-route-runtime.js';
import { registerSessionPrRetargetRoutes } from './session-pr-retarget-route.js';
import { registerWorkspaceGitHubPrRoutesBundle } from './workspace-github-pr-bundle.js';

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
      timestamp: '2026-12-31T00:00:00Z',
    })}\n`,
    'utf8',
  );
  const normalizedPrs: SessionPr[] = prs.map((pr) => ({
    ...pr,
    createdAt: pr.createdAt ?? '2026-12-31T00:00:00Z',
  }));
  fs.writeFileSync(prPath, JSON.stringify({ prs: normalizedPrs }), 'utf8');
}

const OPEN_PR = {
  number: 102,
  url: 'https://github.com/QwenLM/qwen-code/pull/102',
  state: 'open' as const,
  headRefName: 'feat/child',
  baseRefName: 'feat/parent',
};

describe('session-pr-retarget-route', () => {
  const sessionId = '11111111-1111-4111-8111-111111111111';
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-pr-retarget-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function createApp(options: {
    runtimes: WorkspaceRuntime[];
    getRetargetInfo?: Parameters<
      typeof registerSessionPrRetargetRoutes
    >[1]['getRetargetInfo'];
    retargetPr?: Parameters<
      typeof registerSessionPrRetargetRoutes
    >[1]['retargetPr'];
    isAllowedHost?: Parameters<
      typeof registerSessionPrRetargetRoutes
    >[1]['isAllowedHost'];
    sessionPrRefreshBound?: (
      selected: WorkspaceRuntime,
      id: string,
      number: number,
    ) => Promise<RefreshBoundSessionPrResult>;
  }) {
    const registry = createWorkspaceRegistry(options.runtimes);
    const app = express();
    app.use(express.json());
    if (options.sessionPrRefreshBound) {
      app.locals['sessionPrRefreshBound'] = options.sessionPrRefreshBound;
    }
    const mutateCalls: Array<{ strict?: boolean }> = [];
    registerSessionPrRetargetRoutes(app, {
      mutate: (opts?: { strict?: boolean }) => {
        mutateCalls.push(opts ?? {});
        return (_req, _res, next) => next();
      },
      requireTrustedRuntimeForWorkspaceRoute: (req, res) =>
        resolveTrustedRuntime(registry, req, res),
      sendBridgeError,
      getRetargetInfo: options.getRetargetInfo,
      retargetPr: options.retargetPr,
      isAllowedHost: options.isAllowedHost ?? (async () => true),
      refreshBootWaitMs: 0,
    });
    return { app, mutateCalls, registry };
  }

  it('advertises session_pr_retarget outside hostedHarness and executionSandbox', () => {
    expect(getAdvertisedServeFeatures()).toContain('session_pr_retarget');
    expect(
      getAdvertisedServeFeatures('v1', { hostedHarness: true }),
    ).not.toContain('session_pr_retarget');
    expect(
      getAdvertisedServeFeatures('v1', { executionSandboxEnabled: true }),
    ).not.toContain('session_pr_retarget');
  });

  it('serves live retarget-info for a bound open PR and rejects untrusted workspaces', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const untrusted = createRuntimeWithDirs(tmpRoot, 'untrusted', false, false);
    seedSessionWithPrs(primary, sessionId, [OPEN_PR]);
    const getRetargetInfo = vi.fn(async () => ({
      kind: 'ok' as const,
      state: 'open' as const,
      isCrossRepository: false,
      title: 'Stacked child PR',
      headRefName: 'feat/child',
      baseRefName: 'feat/parent',
      defaultBranch: 'main',
      branches: ['main', 'feat/parent'],
      viewerLogin: 'wenshao',
      viewerCanUpdate: true,
    }));
    const { app, mutateCalls } = createApp({
      runtimes: [primary, untrusted],
      getRetargetInfo,
    });
    expect(mutateCalls).toEqual([{ strict: true }]);

    const okRes = await request(app).get(
      `/workspaces/${encodeURIComponent(primary.workspaceCwd)}/session/${sessionId}/prs/102/retarget-info`,
    );
    expect(okRes.status).toBe(200);
    expect(okRes.body).toMatchObject({
      state: 'open',
      baseRefName: 'feat/parent',
      defaultBranch: 'main',
      branches: ['main', 'feat/parent'],
    });

    const untrustedRes = await request(app).get(
      `/workspaces/${encodeURIComponent(untrusted.workspaceCwd)}/session/${sessionId}/prs/102/retarget-info`,
    );
    expect(untrustedRes.status).toBe(403);
  });

  it('rejects both actions before reading or retargeting a PR on a disallowed host', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const selected = createRuntimeWithDirs(tmpRoot, 'selected', false, true);
    seedSessionWithPrs(selected, sessionId, [OPEN_PR]);
    const isAllowedHost = vi.fn(async () => false);
    const getRetargetInfo = vi.fn();
    const retargetPr = vi.fn();
    const { app } = createApp({
      runtimes: [primary, selected],
      isAllowedHost,
      getRetargetInfo,
      retargetPr,
    });
    const base = `/workspaces/${selected.workspaceId}/session/${sessionId}/prs/102`;
    const info = await request(app).get(`${base}/retarget-info`).expect(403);
    const update = await request(app)
      .post(`${base}/retarget`)
      .send({ baseBranch: 'main', expectedBaseRefName: 'feat/parent' })
      .expect(403);
    expect(info.body.code).toBe('pr_host_not_allowed');
    expect(update.body.code).toBe('pr_host_not_allowed');
    expect(isAllowedHost).toHaveBeenCalledTimes(2);
    expect(isAllowedHost).toHaveBeenCalledWith(
      'github.com',
      selected.workspaceCwd,
      selected.env.effectiveEnv,
      { allowWorkspaceRemote: false },
    );
    expect(getRetargetInfo).not.toHaveBeenCalled();
    expect(retargetPr).not.toHaveBeenCalled();
  });

  it('retargets a bound PR, refreshes sidecar best-effort, and maps 409 pr_base_mismatch', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    seedSessionWithPrs(primary, sessionId, [OPEN_PR]);
    const refreshedPr: Omit<SessionPr, 'createdAt'> = {
      ...OPEN_PR,
      baseRefName: 'main',
    };
    const retargetPr = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'ok' as const,
        retargeted: true as const,
        previousBaseRefName: 'feat/parent',
        baseRefName: 'main',
        headRefName: 'feat/child',
      })
      .mockResolvedValueOnce({
        kind: 'error' as const,
        reason: 'base_mismatch' as const,
        message: 'Pull request base branch changed on GitHub.',
      });
    const sessionPrRefreshBound = vi.fn(async () => ({
      kind: 'ok' as const,
      pr: refreshedPr,
    }));
    const { app } = createApp({
      runtimes: [primary],
      retargetPr,
      sessionPrRefreshBound,
    });
    const invalidate = vi.fn();
    app.locals['invalidateWorkspacePr'] = invalidate;

    const okRes = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(primary.workspaceCwd)}/session/${sessionId}/prs/102/retarget`,
      )
      .send({ baseBranch: 'main', expectedBaseRefName: 'feat/parent' });
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({
      retargeted: true,
      previousBaseRefName: 'feat/parent',
      baseRefName: 'main',
      headRefName: 'feat/child',
      pr: refreshedPr,
    });
    expect(sessionPrRefreshBound).toHaveBeenCalledWith(primary, sessionId, 102);

    const conflictRes = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(primary.workspaceCwd)}/session/${sessionId}/prs/102/retarget`,
      )
      .send({ baseBranch: 'release/2.0', expectedBaseRefName: 'feat/parent' });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.code).toBe('pr_base_mismatch');
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenLastCalledWith(primary.workspaceCwd, 102);
  });

  it('invalidates the workspace diff for an unchanged head even without a sidecar refresh', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const selected = createRuntimeWithDirs(tmpRoot, 'selected', false, true);
    const url = 'https://github.com/QwenLM/qwen-code/pull/102';
    const headSha = 'a'.repeat(40);
    seedSessionWithPrs(selected, sessionId, [
      { number: 102, url, state: 'open', baseRefName: 'feat/parent' },
    ]);
    const { app, registry } = createApp({
      runtimes: [primary, selected],
      retargetPr: async () => ({
        kind: 'ok',
        retargeted: true,
        previousBaseRefName: 'feat/parent',
        baseRefName: 'main',
      }),
    });
    vi.spyOn(fileDiff, 'resolveWorkspacePullRequestHead').mockResolvedValue({
      kind: 'ok',
      number: 102,
      url,
      host: 'github.com',
      headSha,
    });
    let patch = '+old';
    const fetchFiles = vi
      .spyOn(fileDiff, 'fetchGitHubPullRequestFilesPage')
      .mockImplementation(async () => ({
        kind: 'ok',
        page: {
          page: 1,
          hasMore: false,
          observedBlobHeadSha: headSha,
          files: [
            {
              path: 'app.ts',
              status: 'modified',
              additions: 1,
              deletions: 0,
              changes: 1,
              patch,
            },
          ],
        },
      }));
    registerWorkspaceGitHubPrRoutesBundle(app, {
      workspaceRegistry: registry,
      sendBridgeError,
      mutate: () => (_req, _res, next) => next(),
    });
    const read = (runtime: WorkspaceRuntime) =>
      request(app)
        .get(
          `/workspaces/${runtime.workspaceId}/github/prs/102/files/diff?path=app.ts&headSha=${headSha}`,
        )
        .expect(200);
    expect((await read(selected)).body.file.patch).toBe('+old');
    await read(primary);
    await read(selected);
    expect(fetchFiles).toHaveBeenCalledTimes(2);
    await request(app)
      .post(
        `/workspaces/${selected.workspaceId}/session/${sessionId}/prs/102/retarget`,
      )
      .send({ baseBranch: 'main', expectedBaseRefName: 'feat/parent' })
      .expect(200);
    patch = '+new';
    expect((await read(selected)).body.file.patch).toBe('+new');
    expect((await read(primary)).body.file.patch).toBe('+old');
    expect(fetchFiles).toHaveBeenCalledTimes(3);
  });

  it('rejects unknown fields, identical base, invalid branch names, and merged PRs', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    seedSessionWithPrs(primary, sessionId, [
      OPEN_PR,
      {
        number: 101,
        url: 'https://github.com/QwenLM/qwen-code/pull/101',
        state: 'merged',
      },
    ]);
    const retargetPr = vi.fn();
    const { app } = createApp({ runtimes: [primary], retargetPr });
    const base = `/workspaces/${encodeURIComponent(primary.workspaceCwd)}/session/${sessionId}/prs`;

    const unknownField = await request(app).post(`${base}/102/retarget`).send({
      baseBranch: 'main',
      expectedBaseRefName: 'feat/parent',
      extra: true,
    });
    expect(unknownField.status).toBe(400);

    const sameBase = await request(app)
      .post(`${base}/102/retarget`)
      .send({ baseBranch: 'main', expectedBaseRefName: 'main' });
    expect(sameBase.status).toBe(400);

    const badRef = await request(app)
      .post(`${base}/102/retarget`)
      .send({ baseBranch: '--bad', expectedBaseRefName: 'feat/parent' });
    expect(badRef.status).toBe(400);
    for (const field of ['baseBranch', 'expectedBaseRefName']) {
      for (const ref of [
        '\ufeffrelease',
        'release\ufeff',
        '\u00a0release',
        'release\u3000',
        'release\u3164',
        'release\ufe0f',
        '\ud800release',
      ]) {
        const hiddenRef = await request(app)
          .post(`${base}/102/retarget`)
          .send({
            baseBranch: 'main',
            expectedBaseRefName: 'feat/parent',
            [field]: ref,
          })
          .expect(400);
        expect(hiddenRef.body.code).toBe('invalid_pr_action');
      }
    }

    const merged = await request(app)
      .post(`${base}/101/retarget`)
      .send({ baseBranch: 'main', expectedBaseRefName: 'feat/parent' });
    expect(merged.status).toBe(409);
    expect(merged.body.code).toBe('pr_terminal');
    expect(retargetPr).not.toHaveBeenCalled();
  });

  it('answers 503 when the workspace generation is already closed', async () => {
    const closed = createRuntimeWithDirs(tmpRoot, 'closed', true, true, true);
    seedSessionWithPrs(closed, sessionId, [OPEN_PR]);
    const getRetargetInfo = vi.fn();
    const retargetPr = vi.fn();
    const { app } = createApp({
      runtimes: [closed],
      getRetargetInfo,
      retargetPr,
    });
    const base = `/workspaces/${encodeURIComponent(closed.workspaceCwd)}/session/${sessionId}/prs/102`;

    const infoRes = await request(app).get(`${base}/retarget-info`);
    expect(infoRes.status).toBe(503);
    expect(infoRes.body.code).toBe('workspace_runtime_unavailable');
    expect(getRetargetInfo).not.toHaveBeenCalled();

    const retargetRes = await request(app)
      .post(`${base}/retarget`)
      .send({ baseBranch: 'main', expectedBaseRefName: 'feat/parent' });
    expect(retargetRes.status).toBe(503);
    expect(retargetRes.body.code).toBe('workspace_runtime_unavailable');
    expect(retargetPr).not.toHaveBeenCalled();
  });

  it('answers 503 when the generation closes during a failing GitHub outcome', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    seedSessionWithPrs(primary, sessionId, [OPEN_PR]);
    const getApp = createApp({
      runtimes: [primary],
      getRetargetInfo: vi.fn(async () => {
        primary.generationGuard?.close();
        return {
          kind: 'error' as const,
          reason: 'forbidden' as const,
          message: 'denied',
        };
      }),
    });
    const base = `/workspaces/${encodeURIComponent(primary.workspaceCwd)}/session/${sessionId}/prs/102`;
    const infoRes = await request(getApp.app).get(`${base}/retarget-info`);
    expect(infoRes.status).toBe(503);
    expect(infoRes.body.code).toBe('workspace_runtime_unavailable');

    const postRuntime = createRuntimeWithDirs(
      tmpRoot,
      'post-runtime',
      true,
      true,
    );
    seedSessionWithPrs(postRuntime, sessionId, [OPEN_PR]);
    const retargetPr = vi.fn(async () => {
      postRuntime.generationGuard?.close();
      return {
        kind: 'error' as const,
        reason: 'forbidden' as const,
        message: 'denied',
      };
    });
    const postApp = createApp({ runtimes: [postRuntime], retargetPr });
    const retargetRes = await request(postApp.app)
      .post(
        `/workspaces/${encodeURIComponent(postRuntime.workspaceCwd)}/session/${sessionId}/prs/102/retarget`,
      )
      .send({ baseBranch: 'main', expectedBaseRefName: 'feat/parent' });
    expect(retargetRes.status).toBe(503);
    expect(retargetRes.body.code).toBe('workspace_runtime_unavailable');
    expect(retargetPr).toHaveBeenCalledTimes(1);
  });

  it('stamps no-store and nosniff headers on read errors', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    seedSessionWithPrs(primary, sessionId, []);
    const { app } = createApp({ runtimes: [primary] });
    const res = await request(app).get(
      `/workspaces/${encodeURIComponent(primary.workspaceCwd)}/session/${sessionId}/prs/102/retarget-info`,
    );
    expect(res.status).toBe(404);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});
