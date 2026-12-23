import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceGitHubPrRoutesBundle } from './workspace-github-pr-bundle.js';

const mocks = vi.hoisted(() => ({
  fetchDecision: vi.fn(),
  fetchReports: vi.fn(),
}));

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-pr-decision.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/github-pr-decision.js')
      >();
    return {
      ...actual,
      fetchWorkspaceGitHubPullRequestDecision: mocks.fetchDecision,
    };
  },
);

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-pr-automation-reports.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/github-pr-automation-reports.js')
      >();
    return {
      ...actual,
      fetchGitHubPrAutomationReports: mocks.fetchReports,
    };
  },
);

vi.mock('../server/pr-watch-gh-hosts.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../server/pr-watch-gh-hosts.js')>();
  return {
    ...actual,
    isAllowedPrSelectorHost: vi.fn(async () => true),
  };
});

const DECISION = {
  number: 42,
  url: 'https://github.com/org/repo/pull/42',
  headSha: 'a'.repeat(40),
  title: 'Example PR',
  state: 'open',
  checks: { state: 'passing', total: 0, failed: 0, pending: 0 },
  reviewDecision: 'review_required',
};

const passthroughMutate = () =>
  ((_req: unknown, _res: unknown, next: () => void) => next()) as never;

function makeRuntime(workspaceCwd: string, trusted: boolean): WorkspaceRuntime {
  return {
    workspaceId: 'primary',
    workspaceCwd,
    primary: true,
    trusted,
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: {
      publishWorkspaceEvent: vi.fn(),
      listWorkspaceSessions: () => [],
    } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

describe('workspace GitHub PR bundle report cache runtime isolation', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.restoreAllMocks();
    mocks.fetchDecision.mockReset();
    mocks.fetchReports.mockReset();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-bundle-report-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('does not join or serve previous-generation report fetches after runtime replacement', async () => {
    const repo = path.join(tmpDir, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    let now = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    let resolveOldReport!: (value: unknown) => void;
    const oldReportPromise = new Promise((resolve) => {
      resolveOldReport = resolve;
    });
    mocks.fetchDecision.mockResolvedValue({
      kind: 'ok',
      decision: DECISION,
    });
    mocks.fetchReports
      .mockImplementationOnce(() => oldReportPromise)
      .mockResolvedValue({
        kind: 'ok',
        reports: [{ tag: 'reports-gen3' }],
        warnings: [],
      });

    const registry = createWorkspaceRegistry([makeRuntime(repo, true)]);
    const app = express();
    registerWorkspaceGitHubPrRoutesBundle(app, {
      workspaceRegistry: registry,
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const firstPromise = request(app)
      .get('/workspaces/primary/github/prs/42/decision')
      .then((res) => res);
    await vi.waitFor(() => expect(mocks.fetchReports).toHaveBeenCalledTimes(1));

    const entry = registry.getEntryByWorkspaceId('primary')!;
    expect(registry.beginReplacement(entry, 'rev-2')).toBe(true);
    registry.activateReplacement(entry, makeRuntime(repo, false), 'rev-2');
    const blocked = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(blocked.status).toBe(403);

    expect(registry.beginReplacement(entry, 'rev-3')).toBe(true);
    registry.activateReplacement(entry, makeRuntime(repo, true), 'rev-3');
    const third = await Promise.race([
      request(app).get('/workspaces/primary/github/prs/42/decision'),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error('joined previous runtime report fetch')),
          1_000,
        ),
      ),
    ]);
    expect(third.status).toBe(200);
    expect(third.body.decision.headSha).toBe('a'.repeat(40));
    expect(third.body.automationReports).toEqual([{ tag: 'reports-gen3' }]);
    expect(mocks.fetchReports).toHaveBeenCalledTimes(2);

    resolveOldReport({
      kind: 'ok',
      reports: [{ tag: 'reports-gen1' }],
      warnings: [],
    });
    await firstPromise;
    await new Promise((r) => setTimeout(r, 15));

    now += 35_000;
    const stale = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(stale.status).toBe(200);
    expect(stale.body.decision.headSha).toBe('a'.repeat(40));
    expect(stale.body.automationReports).toEqual([{ tag: 'reports-gen3' }]);
    await new Promise((r) => setTimeout(r, 15));
  });

  it('discards reports fetched for a different head and does not cache them', async () => {
    const repo = path.join(tmpDir, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    let now = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    mocks.fetchDecision.mockResolvedValue({
      kind: 'ok',
      decision: DECISION,
    });
    mocks.fetchReports
      .mockResolvedValueOnce({
        kind: 'ok',
        reports: [{ tag: 'reports-c', currentHeadSha: 'c'.repeat(40) }],
        warnings: [],
      })
      .mockResolvedValue({
        kind: 'ok',
        reports: [{ tag: 'reports-a', currentHeadSha: 'a'.repeat(40) }],
        warnings: [],
      });

    const registry = createWorkspaceRegistry([makeRuntime(repo, true)]);
    const app = express();
    registerWorkspaceGitHubPrRoutesBundle(app, {
      workspaceRegistry: registry,
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(first.status).toBe(200);
    expect(first.body.automationReports ?? []).toEqual([]);
    expect(mocks.fetchReports).toHaveBeenCalledTimes(1);

    now += 400_000;
    const second = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(second.status).toBe(200);
    expect(second.body.automationReports).toEqual([
      { tag: 'reports-a', currentHeadSha: 'a'.repeat(40) },
    ]);
    expect(mocks.fetchReports).toHaveBeenCalledTimes(2);
    await new Promise((r) => setTimeout(r, 15));
  });
});
