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
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
  registerWorkspaceGitHubPrActionsRoutes,
  type WorkspaceGitHubPrActionsRouteDeps,
} from './workspace-github-pr-actions.js';

const HEAD = 'a'.repeat(40);
const MERGE_HEAD = 'b'.repeat(40);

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
    publishWorkspaceEvent: vi.fn(),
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

type RouteOverrides = Partial<
  Omit<
    WorkspaceGitHubPrActionsRouteDeps,
    'workspaceRegistry' | 'sendBridgeError' | 'mutate'
  >
>;

function createApp(
  options: {
    runtimes: WorkspaceRuntime[];
    strictMutateBlocks?: boolean;
  } & RouteOverrides,
) {
  const { runtimes, strictMutateBlocks, ...overrides } = options;
  const registry = createWorkspaceRegistry(runtimes);
  const app = express();
  app.use(express.json());
  const mutateCalls: Array<{ strict?: boolean }> = [];
  const defaultResolve = vi.fn(async (_cwd: string, prNumber: number) => ({
    kind: 'ok' as const,
    number: prNumber,
    url: `https://github.com/o/r/pull/${prNumber}`,
    state: 'open' as const,
    host: 'github.com',
  }));
  const resolvePullRequestUrl =
    overrides.resolvePullRequestUrl ?? defaultResolve;
  registerWorkspaceGitHubPrActionsRoutes(app, {
    workspaceRegistry: registry,
    sendBridgeError,
    mutate: (opts) => {
      mutateCalls.push(opts ?? {});
      return (_req, res, next) => {
        if (strictMutateBlocks) {
          res.status(401).json({ error: 'Unauthorized' });
          return;
        }
        next();
      };
    },
    isAllowedHost: async () => true,
    ...overrides,
    resolvePullRequestUrl,
  });
  return { app, mutateCalls, resolvePullRequestUrl };
}

describe('workspace-github-pr-actions route', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-pr-actions-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('exports the capability name and wraps every mutation route in strict mutate', () => {
    expect(WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY).toBe(
      'workspace_github_pr_actions',
    );
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const { mutateCalls } = createApp({ runtimes: [primary] });
    expect(mutateCalls).toHaveLength(9);
    expect(mutateCalls.every((call) => call.strict === true)).toBe(true);
  });

  it('submits a review in the selected secondary workspace and notifies onPrMutated', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const secondary = createRuntimeWithDirs(tmpRoot, 'secondary', false, true);
    const submitReview = vi.fn(async () => ({
      kind: 'ok' as const,
      reviewId: '987',
      state: 'APPROVED',
      commitSha: HEAD,
      htmlUrl: 'https://github.com/o/r/pull/42#pullrequestreview-987',
    }));
    const onPrMutated = vi.fn();
    const isAllowedHost = vi.fn(async () => true);
    const { app, resolvePullRequestUrl } = createApp({
      runtimes: [primary, secondary],
      submitReview,
      onPrMutated,
      isAllowedHost,
    });

    const res = await request(app)
      .post(`/workspaces/${secondary.workspaceId}/github/prs/42/review`)
      .send({ event: 'APPROVE', expectedHeadSha: HEAD });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      reviewed: true,
      reviewId: '987',
      state: 'APPROVED',
      commitSha: HEAD,
      htmlUrl: 'https://github.com/o/r/pull/42#pullrequestreview-987',
    });
    expect(resolvePullRequestUrl).toHaveBeenCalledWith(
      secondary.workspaceCwd,
      42,
      expect.objectContaining({
        env: secondary.env.effectiveEnv,
        signal: expect.any(AbortSignal),
      }),
    );
    expect(submitReview).toHaveBeenCalledWith(
      'https://github.com/o/r/pull/42',
      secondary.workspaceCwd,
      expect.objectContaining({
        event: 'APPROVE',
        expectedHeadSha: HEAD,
        env: secondary.env.effectiveEnv,
        signal: expect.any(AbortSignal),
      }),
    );
    expect(isAllowedHost).toHaveBeenCalledWith(
      'github.com',
      secondary.workspaceCwd,
      secondary.env.effectiveEnv,
    );
    expect(onPrMutated).toHaveBeenCalledWith(secondary.workspaceCwd, 42);
  });

  it('rejects malformed review bodies with 400 before resolving or calling gh', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const submitReview = vi.fn();
    const { app, resolvePullRequestUrl } = createApp({
      runtimes: [primary],
      submitReview,
    });
    const url = `/workspaces/${primary.workspaceId}/github/prs/42/review`;

    const unknown = await request(app)
      .post(url)
      .send({ event: 'APPROVE', expectedHeadSha: HEAD, extra: true });
    expect(unknown.status).toBe(400);

    const badEvent = await request(app)
      .post(url)
      .send({ event: 'LGTM', expectedHeadSha: HEAD });
    expect(badEvent.status).toBe(400);

    const shortSha = await request(app)
      .post(url)
      .send({ event: 'APPROVE', expectedHeadSha: 'abcdef1' });
    expect(shortSha.status).toBe(400);

    const missingBody = await request(app)
      .post(url)
      .send({ event: 'REQUEST_CHANGES', expectedHeadSha: HEAD });
    expect(missingBody.status).toBe(400);

    const blankBody = await request(app)
      .post(url)
      .send({ event: 'COMMENT', expectedHeadSha: HEAD, body: '   ' });
    expect(blankBody.status).toBe(400);

    const longBody = await request(app)
      .post(url)
      .send({
        event: 'COMMENT',
        expectedHeadSha: HEAD,
        body: 'x'.repeat(8001),
      });
    expect(longBody.status).toBe(400);

    const nonStringBody = await request(app)
      .post(url)
      .send({ event: 'COMMENT', expectedHeadSha: HEAD, body: 12 });
    expect(nonStringBody.status).toBe(400);

    const arrayBody = await request(app)
      .post(url)
      .send([{ event: 'APPROVE' }]);
    expect(arrayBody.status).toBe(400);

    expect(resolvePullRequestUrl).not.toHaveBeenCalled();
    expect(submitReview).not.toHaveBeenCalled();
  });

  it('maps review action failures to HTTP codes and sanitizes workspace paths', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const submitReview = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'error' as const,
        reason: 'head_mismatch' as const,
        message: 'The pull request head commit changed.',
      })
      .mockResolvedValueOnce({
        kind: 'error' as const,
        reason: 'forbidden' as const,
        message: `Denied in ${primary.workspaceCwd}: forbidden`,
      });
    const onPrMutated = vi.fn();
    const { app } = createApp({
      runtimes: [primary],
      submitReview,
      onPrMutated,
    });
    const url = `/workspaces/${primary.workspaceId}/github/prs/42/review`;

    const mismatch = await request(app)
      .post(url)
      .send({ event: 'APPROVE', expectedHeadSha: HEAD });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe('pr_head_mismatch');

    const forbidden = await request(app)
      .post(url)
      .send({ event: 'APPROVE', expectedHeadSha: HEAD });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('pr_action_forbidden');
    expect(forbidden.body.error).not.toContain(primary.workspaceCwd);
    expect(forbidden.body.error).toContain('<workspace>');
    expect(onPrMutated).toHaveBeenCalledTimes(2);
    expect(onPrMutated).toHaveBeenCalledWith(primary.workspaceCwd, 42);
  });

  it('changes pull request state and rejects unknown actions', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const changeState = vi.fn(async () => ({
      kind: 'ok' as const,
      action: 'close' as const,
      state: 'closed' as const,
      isDraft: false,
    }));
    const onPrMutated = vi.fn();
    const { app, resolvePullRequestUrl } = createApp({
      runtimes: [primary],
      changeState,
      onPrMutated,
    });
    const url = `/workspaces/${primary.workspaceId}/github/prs/42/state`;

    const closed = await request(app).post(url).send({ action: 'close' });
    expect(closed.status).toBe(200);
    expect(closed.body).toEqual({
      action: 'close',
      state: 'closed',
      isDraft: false,
    });
    expect(changeState).toHaveBeenCalledWith(
      'https://github.com/o/r/pull/42',
      primary.workspaceCwd,
      expect.objectContaining({ action: 'close' }),
    );
    expect(onPrMutated).toHaveBeenCalledWith(primary.workspaceCwd, 42);

    vi.clearAllMocks();
    const invalid = await request(app).post(url).send({ action: 'archive' });
    expect(invalid.status).toBe(400);
    expect(resolvePullRequestUrl).not.toHaveBeenCalled();
  });

  it('updates labels and validates label body shape', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const updateLabels = vi.fn<
      NonNullable<WorkspaceGitHubPrActionsRouteDeps['updateLabels']>
    >(async () => ({
      kind: 'ok' as const,
      added: ['Bug'],
      removed: ['docs'],
      currentLabels: ['Bug'],
    }));
    const onPrMutated = vi.fn();
    const { app, resolvePullRequestUrl } = createApp({
      runtimes: [primary],
      updateLabels,
      onPrMutated,
    });
    const url = `/workspaces/${primary.workspaceId}/github/prs/42/labels`;

    const updated = await request(app)
      .post(url)
      .send({ add: ['bug'], remove: ['docs'] });
    expect(updated.status).toBe(200);
    expect(updated.body).toEqual({
      added: ['Bug'],
      removed: ['docs'],
      currentLabels: ['Bug'],
    });
    expect(updateLabels).toHaveBeenCalledWith(
      'https://github.com/o/r/pull/42',
      primary.workspaceCwd,
      expect.objectContaining({ add: ['bug'], remove: ['docs'] }),
    );
    expect(onPrMutated).toHaveBeenCalledWith(primary.workspaceCwd, 42);

    vi.clearAllMocks();
    const nonArray = await request(app).post(url).send({ add: 'bug' });
    expect(nonArray.status).toBe(400);
    const empty = await request(app).post(url).send({});
    expect(empty.status).toBe(400);
    const badName = await request(app)
      .post(url)
      .send({ add: ['bad\nname'] });
    expect(badName.status).toBe(400);
    const overlap = await request(app)
      .post(url)
      .send({ add: ['bug'], remove: ['Bug'] });
    expect(overlap.status).toBe(400);
    const tooMany = await request(app)
      .post(url)
      .send({
        add: Array.from({ length: 21 }, (_, i) => `label-${i}`),
      });
    expect(tooMany.status).toBe(400);
    expect(resolvePullRequestUrl).not.toHaveBeenCalled();
    expect(updateLabels).not.toHaveBeenCalled();

    updateLabels.mockResolvedValueOnce({
      kind: 'error',
      reason: 'failed',
      message: 'label update failed midway',
      removed: ['docs'],
      currentLabels: ['Bug'],
    });
    const partial = await request(app)
      .post(url)
      .send({ remove: ['docs'] });
    expect(partial.status).toBe(502);
    expect(partial.body).toMatchObject({
      error: 'label update failed midway',
      removed: ['docs'],
      currentLabels: ['Bug'],
    });
  });

  it('reruns failed checks and sanitizes per-run failure messages', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const rerunFailedChecks = vi.fn(async () => ({
      kind: 'ok' as const,
      headSha: HEAD,
      rerunRunIds: ['111'],
      skippedRunIds: ['999'],
      failedRuns: [
        {
          runId: '333',
          message: `Failed in ${primary.workspaceCwd}: forbidden`,
        },
      ],
    }));
    const onPrMutated = vi.fn();
    const { app, resolvePullRequestUrl } = createApp({
      runtimes: [primary],
      rerunFailedChecks,
      onPrMutated,
    });
    const url = `/workspaces/${primary.workspaceId}/github/prs/42/rerun-failed-checks`;

    const res = await request(app)
      .post(url)
      .send({ expectedHeadSha: HEAD, runIds: ['111', '333'] });
    expect(res.status).toBe(200);
    expect(res.body.rerunRunIds).toEqual(['111']);
    expect(res.body.skippedRunIds).toEqual(['999']);
    expect(res.body.failedRuns).toHaveLength(1);
    expect(res.body.failedRuns[0].message).not.toContain(primary.workspaceCwd);
    expect(res.body.failedRuns[0].message).toContain('<workspace>');
    expect(rerunFailedChecks).toHaveBeenCalledWith(
      'https://github.com/o/r/pull/42',
      primary.workspaceCwd,
      expect.objectContaining({
        expectedHeadSha: HEAD,
        runIds: ['111', '333'],
      }),
    );
    expect(onPrMutated).toHaveBeenCalledWith(primary.workspaceCwd, 42);

    vi.clearAllMocks();
    const badSha = await request(app)
      .post(url)
      .send({ expectedHeadSha: 'short' });
    expect(badSha.status).toBe(400);
    const badRunIds = await request(app)
      .post(url)
      .send({ expectedHeadSha: HEAD, runIds: ['abc'] });
    expect(badRunIds.status).toBe(400);
    const emptyRunIds = await request(app)
      .post(url)
      .send({ expectedHeadSha: HEAD, runIds: [] });
    expect(emptyRunIds.status).toBe(400);
    const tooManyRunIds = await request(app)
      .post(url)
      .send({
        expectedHeadSha: HEAD,
        runIds: Array.from({ length: 11 }, (_, i) => String(200 + i)),
      });
    expect(tooManyRunIds.status).toBe(400);
    expect(resolvePullRequestUrl).not.toHaveBeenCalled();
  });

  it('serves workspace-level merge-info and merge routes without session bindings', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const getMergeInfo = vi.fn(async () => ({
      kind: 'ok' as const,
      state: 'open' as const,
      isDraft: false,
      title: 'Ship maintainer actions',
      headSha: HEAD,
      allowedMergeMethods: ['squash' as const],
      autoMergeAllowed: true,
      autoMergeRequest: null,
    }));
    const mergePr = vi.fn(async () => ({
      kind: 'ok' as const,
      merged: true as const,
      method: 'squash' as const,
      sha: MERGE_HEAD,
      message: 'Pull request successfully merged.',
    }));
    const onPrMutated = vi.fn();
    const { app, resolvePullRequestUrl } = createApp({
      runtimes: [primary],
      getMergeInfo,
      mergePr,
      onPrMutated,
    });

    const info = await request(app).get(
      `/workspaces/${primary.workspaceId}/github/prs/42/merge-info`,
    );
    expect(info.status).toBe(200);
    expect(info.body).toEqual({
      state: 'open',
      isDraft: false,
      title: 'Ship maintainer actions',
      headSha: HEAD,
      allowedMergeMethods: ['squash'],
      autoMergeAllowed: true,
      autoMergeRequest: null,
    });
    expect(getMergeInfo).toHaveBeenCalledWith(
      'https://github.com/o/r/pull/42',
      primary.workspaceCwd,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    const merged = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/merge`)
      .send({
        method: 'squash',
        expectedHeadSha: HEAD,
        commitTitle: 'feat: merge',
      });
    expect(merged.status).toBe(200);
    expect(merged.body).toEqual({
      merged: true,
      method: 'squash',
      sha: MERGE_HEAD,
      message: 'Pull request successfully merged.',
    });
    expect(mergePr).toHaveBeenCalledWith(
      'https://github.com/o/r/pull/42',
      primary.workspaceCwd,
      expect.objectContaining({
        method: 'squash',
        expectedHeadSha: HEAD,
        commitTitle: 'feat: merge',
      }),
    );
    expect(onPrMutated).toHaveBeenCalledWith(primary.workspaceCwd, 42);

    vi.clearAllMocks();
    const mergeUrl = `/workspaces/${primary.workspaceId}/github/prs/42/merge`;
    const unknown = await request(app)
      .post(mergeUrl)
      .send({ method: 'squash', expectedHeadSha: HEAD, pullRequestId: 'x' });
    expect(unknown.status).toBe(400);
    const missingSha = await request(app)
      .post(mergeUrl)
      .send({ method: 'squash' });
    expect(missingSha.status).toBe(400);
    const rebaseTitle = await request(app).post(mergeUrl).send({
      method: 'rebase',
      expectedHeadSha: HEAD,
      commitTitle: 'not allowed',
    });
    expect(rebaseTitle.status).toBe(400);
    expect(resolvePullRequestUrl).not.toHaveBeenCalled();
    expect(mergePr).not.toHaveBeenCalled();
  });

  it('supports auto-merge enable, disable, update-branch, blocking-reviews, and dismiss', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const enableAutoMerge = vi.fn(async () => ({
      kind: 'ok' as const,
      autoMergeEnabled: true as const,
      method: 'squash' as const,
      enabledAt: '2026-12-17T00:00:00Z',
    }));
    const disableAutoMerge = vi.fn(async () => ({
      kind: 'error' as const,
      reason: 'unprocessable' as const,
      message: `Failed in ${primary.workspaceCwd}: Auto-merge is not enabled`,
    }));
    const updateBranch = vi.fn(async () => ({
      kind: 'ok' as const,
      message: 'Updating pull request branch.',
    }));
    const listBlockingReviews = vi.fn(async () => ({
      kind: 'ok' as const,
      state: 'open' as const,
      headSha: HEAD,
      viewerLogin: 'maintainer',
      reviews: [
        {
          id: '123',
          author: 'reviewer',
          submittedAt: '2026-12-17T00:00:00Z',
        },
      ],
    }));
    const dismissReview = vi.fn(async () => ({
      kind: 'ok' as const,
      reviewId: '123',
    }));
    const onPrMutated = vi.fn();
    const { app, resolvePullRequestUrl } = createApp({
      runtimes: [primary],
      enableAutoMerge,
      disableAutoMerge,
      updateBranch,
      listBlockingReviews,
      dismissReview,
      onPrMutated,
    });
    const base = `/workspaces/${primary.workspaceId}/github/prs/42`;

    const enabled = await request(app)
      .post(`${base}/auto-merge`)
      .send({ method: 'squash', expectedHeadSha: HEAD, commitMessage: '' });
    expect(enabled.status).toBe(200);
    expect(enabled.body).toEqual({
      autoMergeEnabled: true,
      method: 'squash',
      enabledAt: '2026-12-17T00:00:00Z',
    });
    expect(enableAutoMerge).toHaveBeenCalledWith(
      'https://github.com/o/r/pull/42',
      primary.workspaceCwd,
      expect.objectContaining({
        method: 'squash',
        expectedHeadSha: HEAD,
        commitMessage: '',
      }),
    );

    const badRebaseMessage = await request(app)
      .post(`${base}/auto-merge`)
      .send({
        method: 'rebase',
        expectedHeadSha: HEAD,
        commitMessage: 'Custom message not allowed on rebase',
      });
    expect(badRebaseMessage.status).toBe(400);
    expect(badRebaseMessage.body.code).toBe('invalid_pr_action');

    const disabled = await request(app)
      .post(`${base}/auto-merge/disable`)
      .send({});
    expect(disabled.status).toBe(422);
    expect(disabled.body.code).toBe('pr_action_unprocessable');
    expect(disabled.body.error).not.toContain(primary.workspaceCwd);

    const badDisable = await request(app)
      .post(`${base}/auto-merge/disable`)
      .send({ pullRequestId: 'forged' });
    expect(badDisable.status).toBe(400);

    const updated = await request(app)
      .post(`${base}/update-branch`)
      .send({ expectedHeadSha: HEAD });
    expect(updated.status).toBe(200);
    expect(updated.body).toEqual({
      updated: true,
      message: 'Updating pull request branch.',
    });
    expect(updateBranch).toHaveBeenCalledWith(
      'https://github.com/o/r/pull/42',
      primary.workspaceCwd,
      expect.objectContaining({ expectedHeadSha: HEAD }),
    );
    const missingBranchSha = await request(app)
      .post(`${base}/update-branch`)
      .send({});
    expect(missingBranchSha.status).toBe(400);
    const shortBranchSha = await request(app)
      .post(`${base}/update-branch`)
      .send({ expectedHeadSha: 'deadbeef' });
    expect(shortBranchSha.status).toBe(400);
    const badBranchSha = await request(app)
      .post(`${base}/update-branch`)
      .send({ expectedHeadSha: 'bad!' });
    expect(badBranchSha.status).toBe(400);

    const reviews = await request(app).get(`${base}/blocking-reviews`);
    expect(reviews.status).toBe(200);
    expect(reviews.body).toEqual({
      state: 'open',
      headSha: HEAD,
      viewerLogin: 'maintainer',
      reviews: [
        {
          id: '123',
          author: 'reviewer',
          submittedAt: '2026-12-17T00:00:00Z',
        },
      ],
    });
    expect(listBlockingReviews).toHaveBeenCalledWith(
      'https://github.com/o/r/pull/42',
      primary.workspaceCwd,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    const dismissed = await request(app)
      .post(`${base}/reviews/123/dismiss`)
      .send({ message: '  Addressed in latest commit  ' });
    expect(dismissed.status).toBe(200);
    expect(dismissed.body).toEqual({ dismissed: true, reviewId: '123' });
    expect(dismissReview).toHaveBeenCalledWith(
      'https://github.com/o/r/pull/42',
      primary.workspaceCwd,
      expect.objectContaining({
        reviewId: '123',
        message: 'Addressed in latest commit',
      }),
    );
    expect(onPrMutated).toHaveBeenCalledWith(primary.workspaceCwd, 42);

    vi.clearAllMocks();
    const badReviewId = await request(app)
      .post(`${base}/reviews/PRR_kwDO123/dismiss`)
      .send({ message: 'fixed' });
    expect(badReviewId.status).toBe(400);
    expect(badReviewId.body.code).toBe('invalid_review_id');
    const missingMessage = await request(app)
      .post(`${base}/reviews/123/dismiss`)
      .send({});
    expect(missingMessage.status).toBe(400);
    const unknownDismissField = await request(app)
      .post(`${base}/reviews/123/dismiss`)
      .send({ message: 'fixed', extra: true });
    expect(unknownDismissField.status).toBe(400);
    expect(resolvePullRequestUrl).not.toHaveBeenCalled();
  });

  it('validates repo hosts and canonicalizes repo selectors before invoking gh', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const getMergeInfo = vi.fn(async () => ({
      kind: 'ok' as const,
      state: 'open' as const,
      isDraft: false,
      allowedMergeMethods: ['squash' as const],
      autoMergeAllowed: false,
      autoMergeRequest: null,
    }));
    const isAllowedHost = vi.fn(async () => true);
    const { app, resolvePullRequestUrl } = createApp({
      runtimes: [primary],
      getMergeInfo,
      isAllowedHost,
    });

    const res = await request(app).get(
      `/workspaces/${primary.workspaceId}/github/prs/42/merge-info?repo=${encodeURIComponent('WWW.GitHub.com/O/R')}`,
    );
    expect(res.status).toBe(200);
    expect(resolvePullRequestUrl).toHaveBeenCalledWith(
      primary.workspaceCwd,
      42,
      expect.objectContaining({ repo: 'github.com/O/R' }),
    );
    expect(isAllowedHost).toHaveBeenCalledWith(
      'github.com',
      primary.workspaceCwd,
      primary.env.effectiveEnv,
    );

    vi.clearAllMocks();
    const deniedApp = createApp({
      runtimes: [primary],
      getMergeInfo,
      isAllowedHost: async () => false,
    });
    const denied = await request(deniedApp.app).get(
      `/workspaces/${primary.workspaceId}/github/prs/42/merge-info?repo=${encodeURIComponent('ghe.example/o/r')}`,
    );
    expect(denied.status).toBe(400);
    expect(denied.body.code).toBe('invalid_pr_reference');
    expect(deniedApp.resolvePullRequestUrl).not.toHaveBeenCalled();
    expect(getMergeInfo).not.toHaveBeenCalled();

    const resolvedHostApp = createApp({
      runtimes: [primary],
      getMergeInfo,
      isAllowedHost: async () => false,
      resolvePullRequestUrl: vi.fn(async (_cwd, prNumber) => ({
        kind: 'ok' as const,
        number: prNumber,
        url: `https://ghe.example/o/r/pull/${prNumber}`,
        state: 'open' as const,
        host: 'ghe.example',
      })),
    });
    const postDenied = await request(resolvedHostApp.app).get(
      `/workspaces/${primary.workspaceId}/github/prs/42/merge-info`,
    );
    expect(postDenied.status).toBe(400);
    expect(postDenied.body.code).toBe('invalid_pr_reference');
    expect(getMergeInfo).not.toHaveBeenCalled();
  });

  it('fails closed on untrusted workspaces, closed generations, strict mutation blocks, bad cwd, and resolve errors', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const untrusted = createRuntimeWithDirs(tmpRoot, 'untrusted', false, false);
    const changeState = vi.fn();
    const { app } = createApp({
      runtimes: [primary, untrusted],
      changeState,
    });

    const untrustedRes = await request(app)
      .post(`/workspaces/${untrusted.workspaceId}/github/prs/42/state`)
      .send({ action: 'close' });
    expect(untrustedRes.status).toBe(403);
    expect(untrustedRes.body.code).toBe('untrusted_workspace');

    const blockedApp = createApp({
      runtimes: [primary],
      changeState,
      strictMutateBlocks: true,
    });
    const blocked = await request(blockedApp.app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/state`)
      .send({ action: 'close' });
    expect(blocked.status).toBe(401);
    expect(blockedApp.resolvePullRequestUrl).not.toHaveBeenCalled();

    const closedRuntime = createRuntimeWithDirs(
      tmpRoot,
      'closed',
      false,
      true,
      true,
    );
    const closedApp = createApp({
      runtimes: [primary, closedRuntime],
      changeState,
    });
    const closed = await request(closedApp.app)
      .post(`/workspaces/${closedRuntime.workspaceId}/github/prs/42/state`)
      .send({ action: 'close' });
    expect(closed.status).toBe(503);
    expect(closed.body.code).toBe('workspace_runtime_unavailable');

    const outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    const badCwd = await request(app).get(
      `/workspaces/${primary.workspaceId}/github/prs/42/merge-info?cwd=${encodeURIComponent(outsideDir)}`,
    );
    expect(badCwd.status).toBe(400);
    expect(badCwd.body.error).toBe('invalid_cwd');

    const resolveErrorApp = createApp({
      runtimes: [primary],
      changeState,
      resolvePullRequestUrl: vi.fn(async () => ({
        kind: 'error' as const,
        reason: 'not_found' as const,
        message: 'Pull request was not found on GitHub.',
      })),
    });
    const notFound = await request(resolveErrorApp.app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/state`)
      .send({ action: 'close' });
    expect(notFound.status).toBe(404);
    expect(notFound.body.code).toBe('pr_not_found');
    expect(changeState).not.toHaveBeenCalled();
  });
});
