/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAdvertisedServeFeatures } from '../capabilities.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  registerWorkspaceGitHubPrRetargetRoutes,
  WORKSPACE_GITHUB_PR_RETARGET_CAPABILITY,
  type WorkspaceGitHubPrRetargetRouteDeps,
} from './workspace-github-pr-retarget.js';
import { createRuntimeWithDirs } from './workspace-github-pr-decision.test-helper.js';

type RouteOverrides = Partial<
  Omit<
    WorkspaceGitHubPrRetargetRouteDeps,
    'workspaceRegistry' | 'sendBridgeError' | 'mutate'
  >
>;

function createApp(options: { runtimes: WorkspaceRuntime[] } & RouteOverrides) {
  const { runtimes, ...overrides } = options;
  const registry = createWorkspaceRegistry(runtimes);
  const app = express();
  app.use(express.json());
  const mutateCalls: Array<{ strict?: boolean }> = [];
  const resolvePullRequestUrl =
    overrides.resolvePullRequestUrl ??
    vi.fn(async (_cwd: string, prNumber: number) => ({
      kind: 'ok' as const,
      number: prNumber,
      url: `https://github.com/QwenLM/qwen-code/pull/${prNumber}`,
      state: 'open' as const,
      host: 'github.com',
    }));
  registerWorkspaceGitHubPrRetargetRoutes(app, {
    workspaceRegistry: registry,
    sendBridgeError,
    mutate: (opts) => {
      mutateCalls.push(opts ?? {});
      return (_req, _res, next) => next();
    },
    isAllowedHost: async () => true,
    ...overrides,
    resolvePullRequestUrl,
  });
  return { app, mutateCalls };
}

describe('workspace-github-pr-retarget route', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-pr-retarget-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('advertises workspace_github_pr_retarget outside hostedHarness and executionSandbox', () => {
    expect(WORKSPACE_GITHUB_PR_RETARGET_CAPABILITY).toBe(
      'workspace_github_pr_retarget',
    );
    expect(getAdvertisedServeFeatures()).toContain(
      'workspace_github_pr_retarget',
    );
    expect(
      getAdvertisedServeFeatures('v1', { hostedHarness: true }),
    ).not.toContain('workspace_github_pr_retarget');
    expect(
      getAdvertisedServeFeatures('v1', { executionSandboxEnabled: true }),
    ).not.toContain('workspace_github_pr_retarget');
  });

  it('serves retarget-info and executes retarget with cache invalidation and 409 conflict mapping', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const onPrMutated = vi.fn();
    const getRetargetInfo = vi.fn(async () => ({
      kind: 'ok' as const,
      state: 'open' as const,
      baseRefName: 'feat/parent',
      headRefName: 'feat/child',
      defaultBranch: 'main',
      branches: ['main', 'feat/parent'],
      viewerCanUpdate: true,
    }));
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
        message: 'Base changed concurrently.',
      });

    const { app, mutateCalls } = createApp({
      runtimes: [primary],
      getRetargetInfo,
      retargetPr,
      onPrMutated,
    });
    expect(mutateCalls).toEqual([{ strict: true }]);

    const infoRes = await request(app).get(
      `/workspaces/${encodeURIComponent(primary.workspaceCwd)}/github/prs/102/retarget-info`,
    );
    expect(infoRes.status).toBe(200);
    expect(infoRes.body.defaultBranch).toBe('main');

    const okRes = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(primary.workspaceCwd)}/github/prs/102/retarget`,
      )
      .send({ baseBranch: 'main', expectedBaseRefName: 'feat/parent' });
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({
      retargeted: true,
      previousBaseRefName: 'feat/parent',
      baseRefName: 'main',
      headRefName: 'feat/child',
    });
    expect(onPrMutated).toHaveBeenCalledTimes(1);
    expect(onPrMutated).toHaveBeenCalledWith(primary.workspaceCwd, 102);

    const conflictRes = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(primary.workspaceCwd)}/github/prs/102/retarget`,
      )
      .send({ baseBranch: 'release/2.0', expectedBaseRefName: 'feat/parent' });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.code).toBe('pr_base_mismatch');
    expect(onPrMutated).toHaveBeenCalledTimes(2);
    expect(onPrMutated).toHaveBeenLastCalledWith(primary.workspaceCwd, 102);
  });

  it('rejects both actions before reading or retargeting a PR on a disallowed host', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const selected = createRuntimeWithDirs(tmpRoot, 'selected', false, true);
    const isAllowedHost = vi.fn(async () => false);
    const getRetargetInfo = vi.fn();
    const retargetPr = vi.fn();
    const { app } = createApp({
      runtimes: [primary, selected],
      isAllowedHost,
      getRetargetInfo,
      retargetPr,
    });
    const base = `/workspaces/${selected.workspaceId}/github/prs/102`;
    const info = await request(app).get(`${base}/retarget-info`).expect(400);
    const update = await request(app)
      .post(`${base}/retarget`)
      .send({ baseBranch: 'main', expectedBaseRefName: 'feat/parent' })
      .expect(400);
    expect(info.body.code).toBe('invalid_pr_reference');
    expect(update.body.code).toBe('invalid_pr_reference');
    expect(isAllowedHost).toHaveBeenCalledTimes(2);
    expect(isAllowedHost).toHaveBeenCalledWith(
      'github.com',
      selected.workspaceCwd,
      selected.env.effectiveEnv,
    );
    expect(getRetargetInfo).not.toHaveBeenCalled();
    expect(retargetPr).not.toHaveBeenCalled();
  });

  it('rejects untrusted workspaces and invalid bodies', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const untrusted = createRuntimeWithDirs(tmpRoot, 'untrusted', false, false);
    const retargetPr = vi.fn();
    const { app } = createApp({
      runtimes: [primary, untrusted],
      retargetPr,
    });

    const untrustedRes = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(untrusted.workspaceCwd)}/github/prs/102/retarget`,
      )
      .send({ baseBranch: 'main', expectedBaseRefName: 'feat/parent' });
    expect(untrustedRes.status).toBe(403);

    const badBody = await request(app)
      .post(
        `/workspaces/${encodeURIComponent(primary.workspaceCwd)}/github/prs/102/retarget`,
      )
      .send({
        baseBranch: 'main',
        expectedBaseRefName: 'feat/parent',
        unexpected: 1,
      });
    expect(badBody.status).toBe(400);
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
          .post(`/workspaces/${primary.workspaceId}/github/prs/102/retarget`)
          .send({
            baseBranch: 'main',
            expectedBaseRefName: 'feat/parent',
            [field]: ref,
          })
          .expect(400);
        expect(hiddenRef.body.code).toBe('invalid_pr_action');
      }
    }
    expect(retargetPr).not.toHaveBeenCalled();
  });

  it('answers 503 for closed generations without invoking GitHub work', async () => {
    const closed = createRuntimeWithDirs(tmpRoot, 'closed', true, true, true);
    const getRetargetInfo = vi.fn();
    const retargetPr = vi.fn();
    const { app } = createApp({
      runtimes: [closed],
      getRetargetInfo,
      retargetPr,
    });
    const base = `/workspaces/${encodeURIComponent(closed.workspaceCwd)}/github/prs/102`;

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
    const infoRes = await request(getApp.app).get(
      `/workspaces/${encodeURIComponent(primary.workspaceCwd)}/github/prs/102/retarget-info`,
    );
    expect(infoRes.status).toBe(503);
    expect(infoRes.body.code).toBe('workspace_runtime_unavailable');

    const postRuntime = createRuntimeWithDirs(
      tmpRoot,
      'post-runtime',
      true,
      true,
    );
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
        `/workspaces/${encodeURIComponent(postRuntime.workspaceCwd)}/github/prs/102/retarget`,
      )
      .send({ baseBranch: 'main', expectedBaseRefName: 'feat/parent' });
    expect(retargetRes.status).toBe(503);
    expect(retargetRes.body.code).toBe('workspace_runtime_unavailable');
    expect(retargetPr).toHaveBeenCalledTimes(1);
  });

  it('stamps read headers on non-200 retarget-info responses', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const { app } = createApp({ runtimes: [primary] });
    const res = await request(app).get(
      `/workspaces/${encodeURIComponent(primary.workspaceCwd)}/github/prs/not-a-number/retarget-info`,
    );
    expect(res.status).toBe(400);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});
