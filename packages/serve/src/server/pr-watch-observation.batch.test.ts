/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchGitHubPullRequestCommentActivity,
  type FetchGitHubPullRequestCommentActivityResult,
  type FetchGitHubPullRequestViewResult,
  type GitHubPullRequestView,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { SessionPrBindingSummary } from '../routes/session-pr-bindings.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';

vi.mock('../routes/session-pr-bindings.js', () => ({
  scanWorkspaceBindings: vi.fn(),
}));

import { scanWorkspaceBindings } from '../routes/session-pr-bindings.js';
import {
  observeWorkspacePrBindings,
  PR_WATCH_RATE_LIMIT_BACKOFF_MS,
  PR_WATCH_TERMINAL_BACKOFF_MS,
  PR_WATCH_VIEW_CAP,
  prWatchIdentityFromUrl,
  runPrWatchObservationTick,
  type PrWatchObservationDeps,
  type PrWatchViewFailureStreak,
} from './pr-watch-observation.js';
import { prWatchFileKey, readPrWatchState } from './pr-watch-store.js';

const T1 = '2026-12-12T10:00:00.000Z';

function prUrl(
  number: number,
  repo = 'owner/repo',
  host = 'github.com',
): string {
  return `https://${host}/${repo}/pull/${number}`;
}

function binding(
  number: number,
  state: 'open' | 'closed' | 'merged' = 'open',
  repo = 'owner/repo',
  host = 'github.com',
): SessionPrBindingSummary {
  return {
    sessionId: `s-${host}-${repo}-${number}`,
    workspaceCwd: '/ws',
    prs: [{ number, url: prUrl(number, repo, host), state }],
  };
}

function okView(
  url: string,
  overrides: Partial<GitHubPullRequestView> = {},
): FetchGitHubPullRequestViewResult {
  return {
    kind: 'ok',
    view: {
      url,
      title: 'Title',
      headSha: 'a'.repeat(40),
      state: 'open',
      checks: 'passing',
      failingChecks: [],
      pendingChecks: [],
      ...overrides,
    },
  };
}

/**
 * Installs a real executable stub `gh` binary in `binDir` so tests exercise
 * the real `observeWorkspacePrBindings` -> `fetchGitHubPullRequestViewsBatch`
 * -> `execTrackedGhSubprocess` path and count exact OS process spawns.
 */
function writeStubGh(
  binDir: string,
  logFile: string,
  options: { missingNumbers?: number[] } = {},
): void {
  const missing = JSON.stringify(options.missingNumbers ?? []);
  const script = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const missing = new Set(${missing});
fs.appendFileSync(logFile, JSON.stringify(args) + '\\n');

function getField(key) {
  for (let i = 0; i < args.length - 1; i++) {
    if ((args[i] === '-f' || args[i] === '-F') && args[i + 1].startsWith(key + '=')) {
      return args[i + 1].slice(key.length + 1);
    }
  }
  return '';
}

if (args[0] === 'api' && args[1] === 'graphql') {
  const query = getField('query');
  const owner = getField('owner');
  const repo = getField('repo');
  const hostIdx = args.indexOf('--hostname');
  const host = hostIdx >= 0 ? args[hostIdx + 1] : (process.env.GH_HOST || 'github.com');
  const isCommentQuery = query.includes('reviewThreads');
  const repoObj = {};
  const errors = [];
  for (const m of query.matchAll(/\\b(pr\\d+):\\s*pullRequest\\(number:\\s*(\\d+)\\)/g)) {
    const alias = m[1];
    const num = Number(m[2]);
    if (missing.has(num)) {
      repoObj[alias] = null;
      errors.push({
        type: 'NOT_FOUND',
        path: ['repository', alias],
        message: 'Could not resolve to a PullRequest with the number of ' + num + '.',
      });
      continue;
    }
    if (isCommentQuery) {
      repoObj[alias] = {
        comments: { nodes: [] },
        reviews: { nodes: [] },
        latestOpinionatedReviews: {
          nodes: [{ state: 'APPROVED', submittedAt: '2026-12-12T09:00:00Z', author: { login: 'alice' } }],
        },
        reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] },
      };
    } else {
      repoObj[alias] = {
        url: 'https://' + host + '/' + owner + '/' + repo + '/pull/' + num,
        title: 'PR #' + num,
        headRefOid: 'a'.repeat(40),
        state: 'OPEN',
        isDraft: false,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        reviewDecision: 'APPROVED',
        commits: {
          nodes: [{
            commit: {
              oid: 'a'.repeat(40),
              statusCheckRollup: {
                contexts: {
                  nodes: [{
                    __typename: 'CheckRun',
                    name: 'unit',
                    checkSuite: { workflowRun: { workflow: { name: 'CI' } } },
                    status: 'COMPLETED',
                    conclusion: 'SUCCESS',
                  }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          }],
        },
      };
    }
  }
  const payload = { data: { repository: repoObj }, ...(errors.length > 0 ? { errors } : {}) };
  process.stdout.write(JSON.stringify(payload));
  if (errors.length > 0) {
    process.stderr.write('gh: ' + errors[0].message + '\\n');
    process.exitCode=1;
  }
} else {
process.stderr.write('unexpected gh invocation: ' + args.join(' ') + '\\n');
process.exit(2);
}
`;
  const ghPath = path.join(binDir, 'gh');
  writeFileSync(ghPath, script, 'utf8');
  chmodSync(ghPath, 0o755);
}

describe('observeWorkspacePrBindings batched GraphQL integration', () => {
  let dir: string;
  let binDir: string;
  let locks: PathMutexRegistry;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'pr-watch-batch-obs-'));
    binDir = mkdtempSync(path.join(os.tmpdir(), 'pr-watch-batch-bin-'));
    locks = new PathMutexRegistry();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // POSIX shebang executable stub `gh` relies on Unix exec semantics.
  it.skipIf(process.platform === 'win32')(
    'spawns gh only once for 20 same-repo PRs (views only) and twice for 15 open PRs with production comment activity',
    async () => {
      const logFile = path.join(binDir, 'spawns.jsonl');
      writeStubGh(binDir, logFile);

      const bindings20 = Array.from({ length: 20 }, (_, i) => binding(i + 1));
      const viewOnlyResult = await observeWorkspacePrBindings(bindings20, {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        env: { PATH: binDir },
        now: () => Date.parse(T1),
      });

      expect(viewOnlyResult).toEqual({ consumed: 20, observed: 20, failed: 0 });
      const spawnsViewOnly = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      expect(spawnsViewOnly).toHaveLength(1);

      const stored1 = await readPrWatchState(
        dir,
        prWatchIdentityFromUrl(prUrl(1))!,
      );
      const stored20 = await readPrWatchState(
        dir,
        prWatchIdentityFromUrl(prUrl(20))!,
      );
      expect(stored1.kind).toBe('state');
      expect(stored20.kind).toBe('state');

      // Now test 15 open PRs with production `fetchGitHubPullRequestCommentActivity`:
      // 1 view batch + 1 comment batch = 2 real gh spawns total.
      writeFileSync(logFile, '');
      const bindings15 = Array.from({ length: 15 }, (_, i) => binding(i + 101));
      const withCommentsResult = await observeWorkspacePrBindings(bindings15, {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        env: { PATH: binDir },
        viewCommentActivity: fetchGitHubPullRequestCommentActivity,
        now: () => Date.parse(T1),
      });

      expect(withCommentsResult).toEqual({
        consumed: 15,
        observed: 15,
        failed: 0,
      });
      const spawnsWithComments = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      expect(spawnsWithComments).toHaveLength(2);
      const stored101 = await readPrWatchState(
        dir,
        prWatchIdentityFromUrl(prUrl(101))!,
      );
      expect(stored101.kind).toBe('state');
      if (stored101.kind === 'state') {
        expect(stored101.state.approvedBy).toEqual(['alice']);
        expect(stored101.state.commentsObservedAt).toBe(T1);
      }
    },
  );

  // POSIX shebang executable stub `gh` relies on Unix exec semantics.
  it.skipIf(process.platform === 'win32')(
    'isolates a partial terminal 404 inside a 20-PR real stub-gh batch without failing sibling PRs',
    async () => {
      const logFile = path.join(binDir, 'spawns.jsonl');
      writeStubGh(binDir, logFile, { missingNumbers: [7] });
      const viewFailures = new Map<string, PrWatchViewFailureStreak>();
      const currentNow = Date.parse(T1);

      const bindings20 = Array.from({ length: 20 }, (_, i) => binding(i + 1));
      const result = await observeWorkspacePrBindings(bindings20, {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        env: { PATH: binDir },
        viewFailures,
        now: () => currentNow,
      });

      expect(result).toEqual({ consumed: 20, observed: 19, failed: 1 });
      const spawns = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      expect(spawns).toHaveLength(1);

      const key7 = prWatchFileKey(prWatchIdentityFromUrl(prUrl(7))!);
      expect(viewFailures.get(key7)?.nextRetryAt).toBe(
        currentNow + PR_WATCH_TERMINAL_BACKOFF_MS,
      );
      expect(
        (await readPrWatchState(dir, prWatchIdentityFromUrl(prUrl(6))!)).kind,
      ).toBe('state');
      expect(
        (await readPrWatchState(dir, prWatchIdentityFromUrl(prUrl(8))!)).kind,
      ).toBe('state');
    },
  );

  it('does not let backed-off or already-viewed PRs consume PR_WATCH_VIEW_CAP in batched mode', async () => {
    const bindings40 = Array.from({ length: 40 }, (_, i) => binding(i + 1));
    const currentNow = Date.parse(T1);
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    const viewedThisTick = new Set<string>();
    for (let n = 1; n <= 5; n += 1) {
      viewFailures.set(prWatchFileKey(prWatchIdentityFromUrl(prUrl(n))!), {
        count: 1,
        warned: false,
        lastSeenAt: currentNow,
        nextRetryAt: currentNow + PR_WATCH_TERMINAL_BACKOFF_MS,
      });
    }
    for (let n = 6; n <= 10; n += 1) {
      viewedThisTick.add(prWatchFileKey(prWatchIdentityFromUrl(prUrl(n))!));
    }
    const seenNumbers: number[] = [];
    const batchView = vi.fn(
      async (
        urls: readonly string[],
      ): Promise<Map<string, FetchGitHubPullRequestViewResult>> => {
        for (const u of urls) seenNumbers.push(Number(u.split('/').pop()));
        return new Map(urls.map((u) => [u, okView(u)]));
      },
    );

    const result = await observeWorkspacePrBindings(
      bindings40,
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequestsBatch: batchView,
        viewFailures,
        now: () => currentNow,
      },
      { sweepStart: 0, viewedThisTick },
    );

    expect(result).toEqual({
      consumed: PR_WATCH_VIEW_CAP,
      observed: PR_WATCH_VIEW_CAP,
      failed: 0,
    });
    expect(batchView).toHaveBeenCalledTimes(2);
    expect(seenNumbers).toEqual(Array.from({ length: 30 }, (_, i) => i + 11));
  });

  it('persists an earlier ok PR in a batch when a later PR hits rate_limited, skipping comments and sibling failures', async () => {
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    const batchComments = vi.fn();
    const batchView = vi.fn(
      async (): Promise<Map<string, FetchGitHubPullRequestViewResult>> =>
        new Map([
          [prUrl(1), okView(prUrl(1))],
          [
            prUrl(2),
            {
              kind: 'failed',
              reason: 'gh_failed',
              message: 'API rate limit exceeded for user ID 99',
            },
          ],
          [
            prUrl(3),
            {
              kind: 'failed',
              reason: 'gh_failed',
              message: 'API rate limit exceeded for user ID 99',
            },
          ],
          [prUrl(4), okView(prUrl(4))],
        ]),
    );

    const result = await observeWorkspacePrBindings(
      [binding(1), binding(2), binding(3), binding(4)],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequestsBatch: batchView,
        viewCommentActivitiesBatch: batchComments,
        viewFailures,
        now: () => Date.parse(T1),
      },
    );

    // #1 persisted (without firing a comment query to the now-rate-limited host),
    // #2 recorded the rate limit, #3 was short-circuited without polluting
    // viewFailures, and #4 (already returned `ok` in the same response) still persisted.
    expect(result).toEqual({ consumed: 3, observed: 2, failed: 1 });
    expect(batchComments).not.toHaveBeenCalled();
    expect(
      (await readPrWatchState(dir, prWatchIdentityFromUrl(prUrl(1))!)).kind,
    ).toBe('state');
    expect(
      (await readPrWatchState(dir, prWatchIdentityFromUrl(prUrl(4))!)).kind,
    ).toBe('state');
    expect(
      viewFailures.has(prWatchFileKey(prWatchIdentityFromUrl(prUrl(2))!)),
    ).toBe(true);
    expect(
      viewFailures.has(prWatchFileKey(prWatchIdentityFromUrl(prUrl(3))!)),
    ).toBe(false);
  });

  it('rotates across 40 multi-repo PRs honoring PR_WATCH_VIEW_CAP and dedup/backoff skipping', async () => {
    const bindings40 = Array.from({ length: 40 }, (_, i) =>
      binding(i + 1, 'open', i % 2 === 0 ? 'owner/repo-a' : 'owner/repo-b'),
    );
    const batchCalls: string[][] = [];
    const batchView = vi.fn(
      async (
        urls: readonly string[],
      ): Promise<Map<string, FetchGitHubPullRequestViewResult>> => {
        batchCalls.push([...urls]);
        return new Map(urls.map((u) => [u, okView(u)]));
      },
    );

    const first = await observeWorkspacePrBindings(
      bindings40,
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequestsBatch: batchView,
        now: () => Date.parse(T1),
      },
      { sweepStart: 0 },
    );

    expect(first).toEqual({
      consumed: PR_WATCH_VIEW_CAP,
      observed: PR_WATCH_VIEW_CAP,
      failed: 0,
    });
    // 15 repo-a + 15 repo-b in the first 30-PR frontier -> 2 batched calls total!
    expect(batchCalls).toHaveLength(2);
    expect(batchCalls[0]).toHaveLength(15);
    expect(batchCalls[1]).toHaveLength(15);

    const second = await observeWorkspacePrBindings(
      bindings40,
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequestsBatch: batchView,
        now: () => Date.parse(T1),
      },
      { sweepStart: first.consumed },
    );
    expect(second.consumed).toBe(PR_WATCH_VIEW_CAP);

    // Every single one of the 40 PRs has a watch file after 2 sweeps.
    let persisted = 0;
    for (const b of bindings40) {
      const id = prWatchIdentityFromUrl(b.prs[0]!.url)!;
      if ((await readPrWatchState(dir, id)).kind === 'state') persisted += 1;
    }
    expect(persisted).toBe(40);
  });

  it('short-circuits same-scope PRs on batch rate limit without polluting sibling viewFailures or starving other hosts', async () => {
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    const currentNow = Date.parse(T1);
    const batchCalls: string[][] = [];
    const batchView = vi.fn(
      async (
        urls: readonly string[],
      ): Promise<Map<string, FetchGitHubPullRequestViewResult>> => {
        batchCalls.push([...urls]);
        if (urls[0]!.includes('github.com')) {
          return new Map(
            urls.map((u) => [
              u,
              {
                kind: 'failed',
                reason: 'gh_failed',
                message: 'API rate limit exceeded for user ID 42',
              },
            ]),
          );
        }
        return new Map(urls.map((u) => [u, okView(u)]));
      },
    );

    const result = await observeWorkspacePrBindings(
      [
        binding(1, 'open', 'owner/repo-a', 'github.com'),
        binding(2, 'open', 'owner/repo-a', 'github.com'),
        binding(3, 'open', 'owner/repo-b', 'github.com'),
        binding(10, 'open', 'team/app', 'ghe.example.com'),
        binding(11, 'open', 'team/app', 'ghe.example.com'),
      ],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com', 'ghe.example.com']),
        viewPullRequestsBatch: batchView,
        viewFailures,
        now: () => currentNow,
      },
    );

    // 2 batch calls: repo-a (rate limited, short-circuits repo-b) + ghe.example.com (succeeds).
    expect(batchCalls).toHaveLength(2);
    expect(result).toEqual({ consumed: 3, observed: 2, failed: 1 });
    const key1 = prWatchFileKey(
      prWatchIdentityFromUrl(prUrl(1, 'owner/repo-a'))!,
    );
    const key2 = prWatchFileKey(
      prWatchIdentityFromUrl(prUrl(2, 'owner/repo-a'))!,
    );
    const key3 = prWatchFileKey(
      prWatchIdentityFromUrl(prUrl(3, 'owner/repo-b'))!,
    );
    expect(viewFailures.get(key1)?.nextRetryAt).toBe(
      currentNow + PR_WATCH_RATE_LIMIT_BACKOFF_MS,
    );
    expect(viewFailures.has(key2)).toBe(false);
    expect(viewFailures.has(key3)).toBe(false);
  });

  it('persists already-fetched views when batched comment activity hits a secondary rate limit and short-circuits next chunk', async () => {
    const batchView = vi.fn(
      async (
        urls: readonly string[],
      ): Promise<Map<string, FetchGitHubPullRequestViewResult>> =>
        new Map(urls.map((u) => [u, okView(u)])),
    );
    const batchComments = vi.fn(
      async (
        urls: readonly string[],
      ): Promise<Map<string, FetchGitHubPullRequestCommentActivityResult>> =>
        new Map(
          urls.map((u) => [
            u,
            {
              kind: 'failed',
              message: 'You have exceeded a secondary rate limit',
            },
          ]),
        ),
    );

    const result = await observeWorkspacePrBindings(
      [
        binding(1, 'open', 'owner/repo-a'),
        binding(2, 'open', 'owner/repo-a'),
        binding(3, 'open', 'owner/repo-b'),
      ],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequestsBatch: batchView,
        viewCommentActivitiesBatch: batchComments,
        now: () => Date.parse(T1),
      },
    );

    // repo-a's 2 PRs were persisted; repo-b was short-circuited by the comment rate limit.
    expect(batchView).toHaveBeenCalledTimes(1);
    expect(batchComments).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ consumed: 2, observed: 2, failed: 0 });
    expect(
      (
        await readPrWatchState(
          dir,
          prWatchIdentityFromUrl(prUrl(1, 'owner/repo-a'))!,
        )
      ).kind,
    ).toBe('state');
    expect(
      (
        await readPrWatchState(
          dir,
          prWatchIdentityFromUrl(prUrl(2, 'owner/repo-a'))!,
        )
      ).kind,
    ).toBe('state');
  });

  it('accepts renamed repos, discards host/number mismatches, and honors assertGenerationOpen, deadline, and AbortSignal', async () => {
    const log = vi.fn();
    const batchView = vi.fn(
      async (): Promise<Map<string, FetchGitHubPullRequestViewResult>> =>
        new Map([
          [prUrl(1), okView(prUrl(1, 'newowner/newrepo'))],
          [prUrl(2), okView(prUrl(999, 'owner/repo'))],
        ]),
    );

    const identityResult = await observeWorkspacePrBindings(
      [binding(1), binding(2)],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequestsBatch: batchView,
        log,
        now: () => Date.parse(T1),
      },
    );
    expect(identityResult).toEqual({ consumed: 2, observed: 1, failed: 1 });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('renamed'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('discarding'));

    // Generation guard throw before chunk: consumed 0, failed 1, no batchView spawn.
    const guardedView = vi.fn();
    const guardResult = await observeWorkspacePrBindings(
      [binding(10), binding(11)],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequestsBatch: guardedView,
        assertGenerationOpen: () => {
          throw new Error('generation retired');
        },
        now: () => Date.parse(T1),
      },
    );
    expect(guardResult).toEqual({ consumed: 0, observed: 0, failed: 1 });
    expect(guardedView).not.toHaveBeenCalled();

    // Deadline expires after first chunk -> second repo chunk never runs.
    let currentNow = Date.parse(T1);
    const deadlineView = vi.fn(async (urls: readonly string[]) => {
      currentNow += 10_000;
      return new Map(urls.map((u) => [u, okView(u)]));
    });
    const deadlineResult = await observeWorkspacePrBindings(
      [
        binding(20, 'open', 'owner/repo-a'),
        binding(21, 'open', 'owner/repo-b'),
      ],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequestsBatch: deadlineView,
        now: () => currentNow,
      },
      { deadline: Date.parse(T1) + 5_000 },
    );
    expect(deadlineView).toHaveBeenCalledTimes(1);
    expect(deadlineResult).toEqual({ consumed: 1, observed: 1, failed: 0 });

    // AbortSignal stops between chunks.
    const controller = new AbortController();
    const abortView = vi.fn(async (urls: readonly string[]) => {
      controller.abort();
      return new Map(urls.map((u) => [u, okView(u)]));
    });
    const abortResult = await observeWorkspacePrBindings(
      [
        binding(30, 'open', 'owner/repo-a'),
        binding(31, 'open', 'owner/repo-b'),
      ],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequestsBatch: abortView,
        now: () => Date.parse(T1),
      },
      { signal: controller.signal },
    );
    expect(abortView).toHaveBeenCalledTimes(1);
    expect(abortResult).toEqual({ consumed: 0, observed: 0, failed: 0 });
  });

  it('forwards batched seams through runPrWatchObservationTick and preserves custom single-PR viewPullRequest compatibility', async () => {
    const scanMock = vi.mocked(scanWorkspaceBindings);
    scanMock.mockReset();
    scanMock.mockImplementation(async (_runtime, out) => {
      out.push(binding(1), binding(2));
      return false;
    });

    const batchView = vi.fn(
      async (
        urls: readonly string[],
      ): Promise<Map<string, FetchGitHubPullRequestViewResult>> =>
        new Map(urls.map((u) => [u, okView(u)])),
    );
    const batchComments = vi.fn(
      async (
        urls: readonly string[],
      ): Promise<Map<string, FetchGitHubPullRequestCommentActivityResult>> =>
        new Map(
          urls.map((u) => [
            u,
            { kind: 'ok', unresolvedReviewThreads: 1, approvedBy: ['carol'] },
          ]),
        ),
    );
    const runtime = {
      workspaceCwd: '/ws-1',
      trusted: true,
      primary: false,
      env: { effectiveEnv: { GH_TOKEN: 't' } },
      generationGuard: { assertOpen: () => {} },
    } as unknown as WorkspaceRuntime;

    const tick = await runPrWatchObservationTick(
      [runtime],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequestsBatch: batchView,
        viewCommentActivitiesBatch: batchComments,
        now: () => Date.parse(T1),
      },
      {
        intervalMs: 60_000,
        sweepOffsets: new Map(),
      },
    );
    expect(tick).toEqual({ claimed: true, observed: 2 });
    expect(batchView).toHaveBeenCalledTimes(1);
    expect(batchComments).toHaveBeenCalledTimes(1);

    // Custom single-PR viewPullRequest continues to run per-PR.
    const singleView = vi.fn(async (url: string) => okView(url));
    const singleDeps: PrWatchObservationDeps = {
      watchDir: dir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequest: singleView,
      now: () => Date.parse(T1),
    };
    const singleRes = await observeWorkspacePrBindings(
      [binding(50), binding(51)],
      singleDeps,
    );
    expect(singleRes).toEqual({ consumed: 2, observed: 2, failed: 0 });
    expect(singleView).toHaveBeenCalledTimes(2);
  });

  // POSIX shebang executable stub `gh` relies on Unix exec semantics.
  it.skipIf(process.platform === 'win32')(
    'spends five gh launches on 30 open PRs: views 20 + 10 and comments 15 + 5 + 10',
    async () => {
      const logFile = path.join(binDir, 'spawns30.jsonl');
      writeStubGh(binDir, logFile);

      const result = await observeWorkspacePrBindings(
        Array.from({ length: 30 }, (_, i) => binding(i + 1)),
        {
          watchDir: dir,
          locks,
          allowedHosts: new Set(['github.com']),
          env: { PATH: binDir },
          viewCommentActivity: fetchGitHubPullRequestCommentActivity,
          now: () => Date.parse(T1),
        },
      );

      expect(result).toEqual({ consumed: 30, observed: 30, failed: 0 });
      const shapes = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const query = (JSON.parse(line) as string[]).find((arg) =>
            arg.startsWith('query='),
          )!;
          return {
            kind: query.includes('reviewThreads') ? 'comments' : 'views',
            size: [...query.matchAll(/\bpr\d+: pullRequest\(number: \d+\)/g)]
              .length,
          };
        });
      // The comment leg runs per view chunk, so hoisting it out of the chunk
      // loop changes this sequence and starves the first chunk's PRs.
      expect(shapes).toEqual([
        { kind: 'views', size: 20 },
        { kind: 'comments', size: 15 },
        { kind: 'comments', size: 5 },
        { kind: 'views', size: 10 },
        { kind: 'comments', size: 10 },
      ]);

      for (const number of [1, 25]) {
        const stored = await readPrWatchState(
          dir,
          prWatchIdentityFromUrl(prUrl(number))!,
        );
        expect(stored.kind).toBe('state');
        if (stored.kind === 'state') {
          expect(stored.state.approvedBy).toEqual(['alice']);
          expect(stored.state.commentsObservedAt).toBe(T1);
        }
      }
    },
  );

  it('does not book un-attempted siblings when the generation retires mid-batch', async () => {
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    const log = vi.fn();
    let guardCalls = 0;
    const batchView = vi.fn(
      async (
        urls: readonly string[],
        _cwd: string,
        _env: unknown,
        options?: { canStart?: () => boolean },
      ): Promise<Map<string, FetchGitHubPullRequestViewResult>> => {
        // The production helper re-checks permission before each dispatch;
        // retirement here leaves the remaining aliases unqueried.
        options?.canStart?.();
        return new Map([[urls[0]!, okView(urls[0]!)]]);
      },
    );

    const result = await observeWorkspacePrBindings(
      [binding(1), binding(2), binding(3)],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequestsBatch: batchView,
        viewFailures,
        log,
        assertGenerationOpen: () => {
          guardCalls += 1;
          if (guardCalls > 1) throw new Error('generation retired');
        },
        now: () => Date.parse(T1),
      },
    );

    expect(result).toEqual({ consumed: 1, observed: 1, failed: 0 });
    expect(viewFailures.size).toBe(0);
    expect(batchView).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('generation retired'),
    );
  });
});
