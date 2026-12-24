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
import type {
  FetchGitHubPullRequestDecisionResult,
  GitHubPullRequestDecision,
} from '@qwen-code/qwen-code-core/utils/github-pr-decision.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  type createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  createWorkspacePrDecisionCache,
  registerWorkspaceGitHubPrDecisionRoutes,
} from './workspace-github-pr-decision.js';
function sampleDecision(
  overrides: Partial<GitHubPullRequestDecision> = {},
): GitHubPullRequestDecision {
  return {
    number: 42,
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    title: 'Initial title',
    bodyExcerpt: 'Body',
    bodyTruncated: false,
    state: 'open',
    isDraft: false,
    isCrossRepository: false,
    author: 'octocat',
    headRefName: 'feat/swr',
    headSha: 'a'.repeat(40),
    baseRefName: 'main',
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-21T00:00:00Z',
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    labels: [],
    mergeable: 'mergeable',
    mergeStateStatus: 'clean',
    reviewDecision: 'approved',
    viewerPermission: 'write',
    allowedMergeMethods: ['merge', 'squash', 'rebase'],
    autoMergeAllowed: false,
    autoMergeRequest: null,
    checks: {
      overall: 'passing',
      totalCount: 1,
      passingCount: 1,
      failingCount: 0,
      pendingCount: 0,
      skippedCount: 0,
      truncated: false,
      items: [],
    },
    approvedBy: ['reviewer'],
    approvedByTotal: 1,
    blockingReviews: [],
    unresolvedReviewThreads: 0,
    recentComments: [],
    ...overrides,
  };
}
function makeRuntime(
  workspaceCwd: string,
  options: {
    generationGuard?: ReturnType<typeof createWorkspaceGenerationGuard>;
    workspaceId?: string;
    primary?: boolean;
    trusted?: boolean;
  } = {},
): WorkspaceRuntime {
  return {
    workspaceId: options.workspaceId ?? 'primary',
    workspaceCwd,
    primary: options.primary ?? true,
    trusted: options.trusted ?? true,
    generationGuard: options.generationGuard,
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}
const okDecision = (overrides: Partial<GitHubPullRequestDecision> = {}) => ({
  kind: 'ok' as const,
  decision: sampleDecision(overrides),
});
const getDecision = (app: express.Express, workspace = 'primary') =>
  request(app)
    .get(`/workspaces/${workspace}/github/prs/42/decision`)
    .then((response) => response);
describe('workspace GitHub PR decision snapshot and runtime guards', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-pr-snapshot-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  it('does not resolve hidden decision targets after runtime trust is revoked during decision or report waits', async () => {
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/org/a.git\n[include]\n\tpath = extra.inc\n',
    );
    let resolveDecision!: (value: FetchGitHubPullRequestDecisionResult) => void;
    let decisionResolved = false;
    const fetchWorkspaceDecision = vi.fn(() =>
      decisionResolved
        ? Promise.resolve(
            okDecision({ url: 'https://github.com/org/a/pull/42' }),
          )
        : new Promise<FetchGitHubPullRequestDecisionResult>((resolve) => {
            resolveDecision = resolve;
          }),
    );
    let resolveReports!: (value: unknown) => void;
    const fetchAutomationReports = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          resolveReports = resolve;
        }),
    );
    const resolvePullRequestUrl = vi.fn();
    const registry = createWorkspaceRegistry([makeRuntime(tmpDir)]);
    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: registry,
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      resolvePullRequestUrl: resolvePullRequestUrl as never,
    });
    const revokeTrust = (revision: string) => {
      const entry = registry.getEntryByWorkspaceId('primary')!;
      expect(registry.beginReplacement(entry, revision)).toBe(true);
      registry.activateReplacement(
        entry,
        makeRuntime(tmpDir, { trusted: false }),
        revision,
      );
    };
    const restoreTrust = (revision: string) => {
      const entry = registry.getEntryByWorkspaceId('primary')!;
      expect(registry.beginReplacement(entry, revision)).toBe(true);
      registry.activateReplacement(entry, makeRuntime(tmpDir), revision);
    };
    const firstPromise = request(app)
      .get('/workspaces/primary/github/prs/42/decision')
      .then((response) => response);
    await vi.waitFor(() =>
      expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(1),
    );
    revokeTrust('rev-2');
    expect((await getDecision(app)).status).toBe(403);
    resolveDecision(okDecision({ headSha: 'a'.repeat(40) }));
    expect((await firstPromise).status).toBe(503);
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchAutomationReports).not.toHaveBeenCalled();
    expect(resolvePullRequestUrl).not.toHaveBeenCalled();
    decisionResolved = true;
    restoreTrust('rev-3');
    const reportPromise = request(app)
      .get('/workspaces/primary/github/prs/42/decision')
      .then((response) => response);
    await vi.waitFor(() =>
      expect(fetchAutomationReports).toHaveBeenCalledTimes(1),
    );
    revokeTrust('rev-4');
    expect((await getDecision(app)).status).toBe(403);
    resolveReports({ reports: [] });
    expect((await reportPromise).status).toBe(503);
    expect(resolvePullRequestUrl).not.toHaveBeenCalled();
  });
  it('does not start background automation report queries after runtime trust is revoked', async () => {
    let now = 1_000;
    let resolveBg!: (value: FetchGitHubPullRequestDecisionResult) => void;
    const decisionA = sampleDecision({ headSha: 'a'.repeat(40) });
    const fetchWorkspaceDecision = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'ok' as const, decision: decisionA })
      .mockImplementationOnce(
        () =>
          new Promise<FetchGitHubPullRequestDecisionResult>((resolve) => {
            resolveBg = resolve;
          }),
      );
    const fetchAutomationReports = vi.fn(async () => ({
      reports: [{ tag: 'reports-a' }],
    }));
    const registry = createWorkspaceRegistry([makeRuntime(tmpDir)]);
    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: registry,
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      now: () => now,
    });
    const first = await getDecision(app);
    expect(first.status).toBe(200);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);
    now = 40_000;
    const stale = await getDecision(app);
    expect(stale.status).toBe(200);
    await vi.waitFor(() =>
      expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(2),
    );
    const entry = registry.getEntryByWorkspaceId('primary')!;
    expect(registry.beginReplacement(entry, 'rev-2')).toBe(true);
    registry.activateReplacement(
      entry,
      makeRuntime(tmpDir, { trusted: false }),
      'rev-2',
    );
    resolveBg(okDecision({ headSha: 'b'.repeat(40) }));
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);
  });
  it('discards reports fetched for a different head and keeps stale reads clean', async () => {
    let now = 1_000;
    const decisionA = sampleDecision({ headSha: 'a'.repeat(40) });
    const decisionB = sampleDecision({
      headSha: 'b'.repeat(40),
      title: 'B',
    });
    const fetchWorkspaceDecision = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'ok' as const, decision: decisionA })
      .mockResolvedValue({ kind: 'ok' as const, decision: decisionB });
    const fetchAutomationReports = vi
      .fn()
      .mockResolvedValueOnce({
        reports: [{ tag: 'reports-a', currentHeadSha: 'a'.repeat(40) }],
      })
      .mockResolvedValue({
        reports: [{ tag: 'reports-c', currentHeadSha: 'c'.repeat(40) }],
      });
    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([makeRuntime(tmpDir)]),
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      now: () => now,
    });
    const first = await getDecision(app);
    expect(first.body.automationReports).toEqual([
      { tag: 'reports-a', currentHeadSha: 'a'.repeat(40) },
    ]);
    now = 33_000;
    const staleA = await getDecision(app);
    expect(staleA.status).toBe(200);
    await vi.waitFor(() =>
      expect(fetchAutomationReports).toHaveBeenCalledTimes(2),
    );
    await new Promise((r) => setTimeout(r, 15));
    const freshB = await getDecision(app);
    expect(freshB.status).toBe(200);
    expect(freshB.body.decision.headSha).toBe('b'.repeat(40));
    expect(freshB.body.automationReports).toBeUndefined();
    expect(fetchAutomationReports).toHaveBeenCalledTimes(2);
    now = 313_000;
    const staleB = await getDecision(app);
    expect(staleB.status).toBe(200);
    expect(staleB.body.decision.headSha).toBe('b'.repeat(40));
    expect(staleB.body.automationReports).toBeUndefined();
    await new Promise((r) => setTimeout(r, 15));
  });
  it('does not let an invalidated report query overwrite a refreshed snapshot', async () => {
    const now = 10_000;
    const decisionV1 = sampleDecision({
      headSha: 'a'.repeat(40),
      title: 'V1',
    });
    const decisionV2 = sampleDecision({
      headSha: 'a'.repeat(40),
      title: 'V2',
    });
    let resolveOld!: (value: unknown) => void;
    const oldReport = new Promise((resolve) => {
      resolveOld = resolve;
    });
    const fetchWorkspaceDecision = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'ok' as const, decision: decisionV1 })
      .mockResolvedValue({ kind: 'ok' as const, decision: decisionV2 });
    const fetchAutomationReports = vi
      .fn()
      .mockImplementationOnce(() => oldReport)
      .mockResolvedValue({ reports: [{ tag: 'reports-v2' }] });
    const cache = createWorkspacePrDecisionCache({ now: () => now });
    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([makeRuntime(tmpDir)]),
      sendBridgeError,
      isAllowedHost: async () => true,
      cache,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
    });
    const firstPromise = request(app)
      .get('/workspaces/primary/github/prs/42/decision')
      .then((response) => response);
    await vi.waitFor(() =>
      expect(fetchAutomationReports).toHaveBeenCalledTimes(1),
    );
    cache.invalidate(tmpDir, 42);
    const refreshed = await request(app).get(
      '/workspaces/primary/github/prs/42/decision?refresh=1',
    );
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.decision.title).toBe('V2');
    expect(refreshed.body.automationReports).toEqual([{ tag: 'reports-v2' }]);
    resolveOld({ reports: [{ tag: 'reports-v1' }] });
    await firstPromise;
    await new Promise((r) => setTimeout(r, 15));
    const next = await getDecision(app);
    expect(next.status).toBe(200);
    expect(next.body.decision.title).toBe('V2');
    expect(next.body.automationReports).toEqual([{ tag: 'reports-v2' }]);
  });
  it('fetches workspace reports for each accepted decision load at the same SHA', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    const subA = path.join(repoRoot, 'a');
    const subB = path.join(repoRoot, 'b');
    fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
    fs.mkdirSync(subA, { recursive: true });
    fs.mkdirSync(subB, { recursive: true });
    let now = 5_000;
    let rule = 'v1';
    const fetchWorkspaceDecision = vi.fn(async () =>
      okDecision({ headSha: 'a'.repeat(40) }),
    );
    const fetchAutomationReports = vi.fn(
      async (_decision: unknown, runtime: WorkspaceRuntime) => ({
        reports: [{ tag: `${rule}-${runtime.workspaceId}` }],
      }),
    );
    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime(subA, { workspaceId: 'primary' }),
        makeRuntime(subB, { workspaceId: 'secondary', primary: false }),
      ]),
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      now: () => now,
    });
    const primary1 = await getDecision(app);
    expect(primary1.body.automationReports).toEqual([{ tag: 'v1-primary' }]);
    const secondary1 = await getDecision(app, 'secondary');
    expect(secondary1.body.automationReports).toEqual([
      { tag: 'v1-secondary' },
    ]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(2);
    now += 24 * 60 * 60 * 1000;
    rule = 'v2';
    const primary2 = await getDecision(app);
    expect(primary2.body.automationReports).toEqual([{ tag: 'v2-primary' }]);
    const secondary2 = await getDecision(app, 'secondary');
    expect(secondary2.body.decision.headSha).toBe('a'.repeat(40));
    expect(secondary2.body.automationReports).toEqual([
      { tag: 'v2-secondary' },
    ]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(4);
  });
  it('uses a fresh report scope after a workspace is removed and re-added', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    const subB = path.join(repoRoot, 'b');
    fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
    fs.mkdirSync(subB, { recursive: true });
    const now = 5_000;
    let rule = 'v1';
    const fetchWorkspaceDecision = vi.fn(async () =>
      okDecision({ headSha: 'a'.repeat(40) }),
    );
    const fetchAutomationReports = vi.fn(
      async (_decision: unknown, runtime: WorkspaceRuntime) => ({
        reports: [{ tag: `${rule}-${runtime.workspaceId}` }],
      }),
    );
    const secondary1 = makeRuntime(subB, {
      workspaceId: 'secondary',
      primary: false,
    });
    const registry = createWorkspaceRegistry([
      makeRuntime(repoRoot, { workspaceId: 'primary' }),
      secondary1,
    ]);
    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: registry,
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      now: () => now,
    });
    const primary = await getDecision(app);
    expect(primary.body.automationReports).toEqual([{ tag: 'v1-primary' }]);
    const before = await getDecision(app, 'secondary');
    expect(before.body.automationReports).toEqual([{ tag: 'v1-secondary' }]);
    expect(registry.beginDrain(secondary1)).toBe(true);
    registry.commitDrain(secondary1);
    registry.completeDrain(secondary1);
    rule = 'v2';
    expect(
      registry.add(
        makeRuntime(subB, { workspaceId: 'secondary', primary: false }),
      ),
    ).toBeUndefined();
    const after = await getDecision(app, 'secondary');
    expect(after.status).toBe(200);
    expect(after.body.decision.headSha).toBe('a'.repeat(40));
    expect(after.body.automationReports).toEqual([{ tag: 'v2-secondary' }]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(3);
  });
});
