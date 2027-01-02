/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ciFailureKey } from '@qwen-code/channel-github/pr-ci-failure';
import {
  parseGhPrView,
  type FetchGitHubActionsJobFailureResult,
  type FetchGitHubPullRequestViewResult,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import { lifecyclePrKey } from '../routes/pr-link-lifecycle.js';
import {
  scanWorkspaceBindings,
  type SessionPrBindingSummary,
} from '../routes/session-pr-bindings.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  detectPrTransitions,
  observeWorkspacePrBindings,
  runPrWatchObservationTick,
  type PrWatchObservationDeps,
  type PrWatchViewFailureStreak,
} from './pr-watch-observation.js';
import {
  readPrWatchState,
  writePrWatchState,
  type PrWatchState,
} from './pr-watch-store.js';

vi.mock('../routes/session-pr-bindings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../routes/session-pr-bindings.js')>();
  return { ...actual, scanWorkspaceBindings: vi.fn() };
});

const T0 = '2026-11-08T00:00:00.000Z';
const T1 = '2026-11-08T00:05:00.000Z';
const T2 = '2026-11-08T00:10:00.000Z';
const headSha = 'a'.repeat(40);
const identity = (number: number) => ({
  host: 'github.com',
  repo: 'o/r',
  number,
});
const prUrl = (number: number) => `https://github.com/o/r/pull/${number}`;

function binding(number: number, url = prUrl(number)): SessionPrBindingSummary {
  return { sessionId: 's1', workspaceCwd: '/ws', prs: [{ number, url }] };
}

function runtime(workspaceCwd: string): WorkspaceRuntime {
  return {
    workspaceCwd,
    trusted: true,
    primary: false,
    env: { effectiveEnv: {} },
  } as unknown as WorkspaceRuntime;
}

function viewResult(
  url: string,
  conclusion: 'SUCCESS' | 'FAILURE' = 'SUCCESS',
  names = ['Unit'],
  state = 'OPEN',
): FetchGitHubPullRequestViewResult {
  return {
    kind: 'ok',
    view: parseGhPrView(
      JSON.stringify({
        url,
        title: 'PR',
        headRefOid: headSha,
        mergeable: 'MERGEABLE',
        state,
        statusCheckRollup: names.map((name, i) => ({
          __typename: 'CheckRun',
          workflowName: 'CI',
          name,
          status: 'COMPLETED',
          conclusion,
          detailsUrl: url.replace(
            /\/pull\/\d+$/,
            `/actions/runs/9001/job/${conclusion === 'SUCCESS' ? 101 : 202 + i}`,
          ),
        })),
      }),
    ),
  };
}

describe('linked PR watch observation', () => {
  let dir: string;
  let deps: PrWatchObservationDeps;
  const scanMock = vi.mocked(scanWorkspaceBindings);
  const apply = vi.fn(async () => {});
  const linked = {
    urls: new Set([prUrl(42)]),
    keys: new Set([lifecyclePrKey(prUrl(42))!]),
    apply,
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'pr-watch-linked-'));
    deps = {
      watchDir: dir,
      locks: new PathMutexRegistry(),
      allowedHosts: new Set(['github.com']),
      events: new Set(['ci_failure']),
      viewPullRequest: async (url) => viewResult(url),
      now: () => Date.parse(T1),
    };
    scanMock.mockReset();
    apply.mockClear();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function stored(number: number) {
    const result = await readPrWatchState(dir, identity(number));
    expect(result.kind).toBe('state');
    if (result.kind !== 'state') throw new Error('expected state');
    return result.state;
  }

  async function seed(number: number) {
    await writePrWatchState(dir, identity(number), {
      pr: identity(number),
      observedAt: T0,
      state: 'open',
      headSha,
      checks: 'passing',
    });
  }

  it('uses fresh exact views even after a terminal listing, never a failed or transferred view', async () => {
    const merged = binding(42);
    merged.prs[0]!.state = 'merged';
    const run = (viewPullRequest: PrWatchObservationDeps['viewPullRequest']) =>
      observeWorkspacePrBindings([merged], {
        ...deps,
        events: undefined,
        viewPullRequest,
        linked,
      });
    await run(async () => {
      throw new Error('offline');
    });
    await run(async () => viewResult('https://github.com/other/repo/pull/42'));
    expect(apply).not.toHaveBeenCalled();
    await run(async (url) => viewResult(url, 'SUCCESS', [], 'CLOSED'));
    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'closed', url: prUrl(42) }),
      Date.parse(T1),
      false,
      true,
      undefined,
    );
    await run(async (url) => viewResult(url, 'SUCCESS', [], 'CLOSED'));
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenLastCalledWith(
      expect.anything(),
      Date.parse(T1),
      false,
      true,
      undefined,
    );
  });

  it('keeps the first view active and treats an omitted persisted zero as stable on the next view', async () => {
    const run = (time: string) =>
      observeWorkspacePrBindings([binding(42)], {
        ...deps,
        linked,
        viewCommentActivity: async () => ({
          kind: 'ok',
          unresolvedReviewThreads: 0,
        }),
        now: () => Date.parse(time),
      });
    await run(T0);
    const first = await stored(42);
    expect(first.commentsObservedAt).toBe(T0);
    expect(first).not.toHaveProperty('unresolvedReviewThreads');
    expect(first.pending?.length ?? 0).toBe(0);
    expect(apply).toHaveBeenCalledWith(
      expect.anything(),
      Date.parse(T0),
      false,
      true,
      Date.parse(T0),
    );
    await run(T1);
    expect(apply).toHaveBeenLastCalledWith(
      expect.anything(),
      Date.parse(T1),
      true,
      false,
      Date.parse(T0),
    );
  });

  it.each(['manual', 'failed lifecycle'])(
    'retains a comment change across a %s refresh and restart',
    async (mode) => {
      const run = (time: string, hooks?: typeof linked) =>
        observeWorkspacePrBindings([binding(42)], {
          ...deps,
          locks: new PathMutexRegistry(),
          events: new Set(),
          linked: hooks,
          viewCommentActivity: async () => ({
            kind: 'ok',
            unresolvedReviewThreads: 0,
            latestComment:
              time === T0 ? undefined : { id: 'PRRC_1', createdAt: T1 },
          }),
          now: () => Date.parse(time),
        });
      await run(T0);
      if (mode === 'failed lifecycle') {
        apply.mockRejectedValueOnce(new Error('offline'));
      }
      await run(T1, mode === 'manual' ? undefined : linked);
      expect(apply).toHaveBeenCalledTimes(mode === 'manual' ? 0 : 1);
      await run(T2, linked);
      expect(apply).toHaveBeenLastCalledWith(
        expect.anything(),
        Date.parse(T2),
        true,
        false,
        Date.parse(T1),
      );
      expect(await stored(42)).toMatchObject({
        commentsChangedAt: T1,
        commentsObservedAt: T2,
      });
    },
  );

  it('clears a stale positive count and advances commentsObservedAt while refusing Autofix coverage on a truncated zero window', async () => {
    const observedKeys: string[] = [];
    for (const time of [T0, T1]) {
      await observeWorkspacePrBindings(
        [binding(42)],
        {
          ...deps,
          linked,
          viewCommentActivity: async () => ({
            kind: 'ok',
            unresolvedReviewThreads: time === T0 ? 2 : 0,
            unresolvedReviewThreadsTruncated: true,
          }),
          now: () => Date.parse(time),
        },
        {
          onCommentsObserved: (key) => observedKeys.push(key),
        },
      );
      const state = await stored(42);
      if (time === T0) {
        expect(state.unresolvedReviewThreads).toBe(2);
        expect(state.commentsObservedAt).toBe(T0);
      } else {
        expect(state.unresolvedReviewThreads).toBeUndefined();
        expect(state.unresolvedReviewThreadsTruncated).toBe(true);
        expect(state.commentsObservedAt).toBe(T1);
      }
    }
    // Manual refresh relies on onCommentsObserved to clear stale counts.
    expect(observedKeys).toHaveLength(2);
    expect(apply).toHaveBeenLastCalledWith(
      expect.anything(),
      Date.parse(T1),
      false,
      false,
      Date.parse(T1),
    );
  });

  it('clears a stale positive count through the batched comment path too', async () => {
    // Since #20219 production observes comments in batches; pinning only the
    // single-PR seam would leave the batched arm of this fix unexercised.
    const observedKeys: string[] = [];
    for (const time of [T0, T1]) {
      await observeWorkspacePrBindings(
        [binding(42)],
        {
          ...deps,
          linked,
          viewCommentActivity: undefined,
          viewCommentActivitiesBatch: async (urls) =>
            new Map(
              urls.map((url) => [
                url,
                {
                  kind: 'ok' as const,
                  unresolvedReviewThreads: time === T0 ? 2 : 0,
                  unresolvedReviewThreadsTruncated: true as const,
                },
              ]),
            ),
          now: () => Date.parse(time),
        },
        { onCommentsObserved: (key) => observedKeys.push(key) },
      );
      const state = await stored(42);
      if (time === T0) {
        expect(state.unresolvedReviewThreads).toBe(2);
      } else {
        expect(state.unresolvedReviewThreads).toBeUndefined();
        expect(state.commentsObservedAt).toBe(T1);
      }
    }
    expect(observedKeys).toHaveLength(2);
    // A truncated window still must not buy a coverage lease.
    expect(apply).toHaveBeenLastCalledWith(
      expect.anything(),
      Date.parse(T1),
      false,
      false,
      Date.parse(T1),
    );
  });

  it('does not grant coverage for a resolved window with older threads', async () => {
    const observedKeys: string[] = [];
    for (const time of [T0, T1]) {
      await observeWorkspacePrBindings(
        [binding(42)],
        {
          ...deps,
          linked,
          viewCommentActivity: async () => ({
            kind: 'ok',
            unresolvedReviewThreads: 0,
            reviewThreadsHasPreviousPage: true,
          }),
          now: () => Date.parse(time),
        },
        {
          onCommentsObserved: (key) => observedKeys.push(key),
        },
      );
      expect((await stored(42)).commentsObservedAt).toBe(time);
      expect((await stored(42)).unresolvedReviewThreadsTruncated).toBe(true);
    }
    expect(observedKeys).toHaveLength(2);
    expect(apply).toHaveBeenLastCalledWith(
      expect.anything(),
      Date.parse(T1),
      false,
      false,
      Date.parse(T1),
    );
  });

  it('applies a linked workspace lifecycle even after another workspace viewed the same PR this tick', async () => {
    scanMock.mockImplementation(async (ws, out) => {
      out.push({ ...binding(42), workspaceCwd: ws.workspaceCwd });
      return false;
    });
    const view = vi.fn(async (url: string) => viewResult(url));
    const result = await runPrWatchObservationTick(
      [runtime('/first'), runtime('/linked')],
      {
        ...deps,
        viewPullRequest: view,
        lifecycle: async (ws) =>
          ws.workspaceCwd === '/linked' ? linked : undefined,
      },
      { intervalMs: 300_000, sweepOffsets: new Map() },
    );
    expect(result).toEqual({ claimed: true, observed: 2 });
    expect(view).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({ url: prUrl(42) }),
      Date.parse(T1),
      false,
      false,
      undefined,
    );
  });

  it('recognises a linked task whose binding kept an accepted alternate host spelling', async () => {
    // The link is stored canonically; the binding sidecar keeps what the user
    // bound. Matching raw strings would leave this watch active forever.
    scanMock.mockImplementation(async (_, out) => {
      out.push(binding(42, 'https://www.github.com/o/r/pull/42'));
      return false;
    });
    const merged = viewResult(prUrl(42), 'SUCCESS', ['Unit'], 'MERGED');
    const tick = { intervalMs: 300_000, sweepOffsets: new Map() };
    const result = await runPrWatchObservationTick(
      [runtime('/linked')],
      {
        ...deps,
        viewPullRequest: async () => merged,
        lifecycle: async () => linked,
      },
      tick,
    );
    expect(result.observed).toBe(1);
    expect(apply).toHaveBeenCalledTimes(1);

    // A different enterprise port is a different PR and must not match.
    apply.mockClear();
    const otherPortUrl = 'https://ghe.example:8443/o/r/pull/42';
    const otherPort = {
      urls: new Set([otherPortUrl]),
      keys: new Set([lifecyclePrKey(otherPortUrl)!]),
      apply,
    };
    scanMock.mockImplementation(async (_, out) => {
      out.push(binding(42, 'https://ghe.example/o/r/pull/42'));
      return false;
    });
    await runPrWatchObservationTick(
      [runtime('/linked')],
      {
        ...deps,
        allowedHosts: new Set(['ghe.example']),
        viewPullRequest: async (url) => viewResult(url),
        lifecycle: async () => otherPort,
      },
      tick,
    );
    expect(apply).not.toHaveBeenCalled();
  });

  it('still applies terminal views when another workspace is unavailable', async () => {
    scanMock.mockImplementation(async (_, out) => {
      out.push(binding(42));
      return false;
    });
    const lifecycle = vi.fn(async () => linked);
    await runPrWatchObservationTick(
      [runtime('/ws')],
      {
        ...deps,
        lifecycle,
        viewPullRequest: async (url) =>
          viewResult(url, 'SUCCESS', [], 'MERGED'),
      },
      { intervalMs: 300_000, sweepOffsets: new Map(), coveragePartial: true },
    );
    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'merged' }),
      Date.parse(T1),
      false,
      true,
      undefined,
    );
    expect(lifecycle).toHaveBeenCalledWith(
      expect.anything(),
      [binding(42)],
      true,
    );
  });

  it('prefers the linked URL over an earlier variant with the same watch key', async () => {
    const view = vi.fn(async (url: string) => viewResult(url));
    await observeWorkspacePrBindings(
      [binding(42, 'https://www.github.com/o/r/pull/42'), binding(42)],
      { ...deps, linked, viewPullRequest: view },
    );
    expect(view).toHaveBeenCalledTimes(1);
    expect(view.mock.calls[0]?.[0]).toBe(prUrl(42));
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('produces verified pending.ciFailure with real runAttempt only on a single new subscribed Actions failure and preserves lifecycle', async () => {
    const row = binding(42);
    row.prs[0]!.role = 'fix';
    const failure = {
      headSha,
      runId: 9001,
      runAttempt: 2,
      workflowName: 'CI',
      checkName: 'Unit',
    };
    const actionsLookup = vi.fn(
      async (): Promise<FetchGitHubActionsJobFailureResult> => ({
        kind: 'ok',
        failure,
      }),
    );
    deps.viewActionsJobFailure = actionsLookup;
    await observeWorkspacePrBindings([row], {
      ...deps,
      linked,
      now: () => Date.parse(T0),
    });
    expect(actionsLookup).not.toHaveBeenCalled();

    const controller = new AbortController();
    deps.viewPullRequest = async (url) => viewResult(url, 'FAILURE');
    await observeWorkspacePrBindings(
      [row],
      { ...deps, env: { GH_TOKEN: 'tok' }, linked },
      { signal: controller.signal },
    );
    expect(actionsLookup).toHaveBeenCalledTimes(1);
    expect(actionsLookup).toHaveBeenCalledWith(
      {
        headSha,
        host: 'github.com',
        repo: 'o/r',
        runId: 9001,
        jobId: 202,
        workflowName: 'CI',
        checkName: 'Unit',
        conclusion: 'FAILURE',
      },
      dir,
      { GH_TOKEN: 'tok' },
      { signal: controller.signal },
    );
    const afterFail = await stored(42);
    expect(afterFail.pending).toHaveLength(1);
    expect(afterFail.pending?.[0]?.ciFailure).toEqual({
      ...failure,
      endpoint: 'github.com',
    });
    expect(
      ciFailureKey(identity(42), afterFail.pending![0]!.ciFailure!, 'fix'),
    ).toBe(ciFailureKey(identity(42), failure, 'fix'));
    expect(apply).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: prUrl(42) }),
      Date.parse(T1),
      false,
      true,
      undefined,
    );
    await observeWorkspacePrBindings([row], {
      ...deps,
      now: () => Date.parse(T2),
    });
    expect(actionsLookup).toHaveBeenCalledTimes(1);
  });

  it('persists the verified port even though the watch file key omits it', async () => {
    const rows = [binding(42, 'https://github.com:8443/o/r/pull/42')];
    await observeWorkspacePrBindings(rows, deps);
    deps.viewPullRequest = async (url) => viewResult(url, 'FAILURE');
    deps.viewActionsJobFailure = async () => ({
      kind: 'ok',
      failure: {
        headSha,
        runId: 9001,
        runAttempt: 2,
        workflowName: 'CI',
        checkName: 'Unit',
      },
    });
    await observeWorkspacePrBindings(rows, {
      ...deps,
      now: () => Date.parse(T2),
    });
    expect((await stored(42)).pending?.[0]?.ciFailure?.endpoint).toBe(
      'github.com:8443',
    );
  });

  it('skips Actions job lookup on initial failing baseline, unsubscribed or renamed PRs, and multi-failure views', async () => {
    const actionsLookup = vi.fn();
    deps.viewActionsJobFailure = actionsLookup;
    deps.viewPullRequest = async (url) => viewResult(url, 'FAILURE');
    await observeWorkspacePrBindings([binding(50)], {
      ...deps,
      now: () => Date.parse(T0),
    });
    expect(actionsLookup).not.toHaveBeenCalled();
    for (const num of [51, 52, 53]) await seed(num);
    await observeWorkspacePrBindings([binding(51)], {
      ...deps,
      events: new Set(['head_change']),
    });
    await observeWorkspacePrBindings([binding(52)], {
      ...deps,
      viewPullRequest: async () =>
        viewResult('https://github.com/new-o/new-r/pull/52', 'FAILURE'),
    });
    await observeWorkspacePrBindings([binding(53)], {
      ...deps,
      viewPullRequest: async (url) =>
        viewResult(url, 'FAILURE', ['Unit', 'Lint']),
    });
    expect(actionsLookup).not.toHaveBeenCalled();
    for (const num of [52, 53]) {
      const state = await stored(num);
      expect(state.pending).toHaveLength(1);
      expect(state.pending?.[0]?.type).toBe('ci_failure');
      expect(state.pending?.[0]?.ciFailure).toBeUndefined();
    }
  });

  it('omits ciFailure when Actions job lookup is ambiguous or fails, and short-circuits same-scope rate limits via tick seam', async () => {
    for (const num of [61, 62]) await seed(num);
    scanMock.mockImplementation(async (_ws, out) => {
      out.push({
        ...binding(61),
        prs: [...binding(61).prs, ...binding(62).prs],
      });
      return false;
    });
    const view = vi.fn(async (url: string) => viewResult(url, 'FAILURE'));
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    const actionsLookup = vi.fn(
      async (): Promise<FetchGitHubActionsJobFailureResult> => ({
        kind: 'failed',
        message: 'gh: HTTP 429 Too Many Requests',
      }),
    );
    const tickResult = await runPrWatchObservationTick(
      [runtime('/ws')],
      {
        ...deps,
        eventsForHost: () => new Set(['ci_failure']),
        viewPullRequest: view,
        viewActionsJobFailure: actionsLookup,
      },
      { intervalMs: 300_000, sweepOffsets: new Map(), viewFailures },
    );
    expect(tickResult).toEqual({ claimed: true, observed: 1 });
    expect(view).toHaveBeenCalledTimes(1);
    expect(actionsLookup).toHaveBeenCalledTimes(1);
    expect(viewFailures.size).toBe(0);
    const stored61 = await stored(61);
    expect(stored61.pending?.[0]?.type).toBe('ci_failure');
    expect(stored61.pending?.[0]?.ciFailure).toBeUndefined();

    await seed(63);
    await observeWorkspacePrBindings([binding(63)], {
      ...deps,
      viewPullRequest: view,
      viewActionsJobFailure: async () => ({
        kind: 'ambiguous',
        reason: 'missing or invalid Actions run_attempt',
      }),
    });
    const stored63 = await stored(63);
    expect(stored63.pending?.[0]?.type).toBe('ci_failure');
    expect(stored63.pending?.[0]?.ciFailure).toBeUndefined();
  });

  it('detectPrTransitions keeps valid ciFailure language-independent and drops mismatched headSha', () => {
    const prev: PrWatchState = {
      pr: identity(42),
      observedAt: T0,
      state: 'open',
      headSha,
      checks: 'passing',
    };
    const validFailure = {
      headSha,
      runId: 9001,
      runAttempt: 3,
      workflowName: 'CI',
      checkName: 'Unit',
    };
    const observation = {
      state: 'open' as const,
      headSha,
      checks: 'failing' as const,
      failingChecks: ['CI / Unit'],
      ciFailure: validFailure,
    };
    const en = detectPrTransitions(
      identity(42),
      prev,
      observation,
      T1,
      undefined,
      'en',
    );
    const zh = detectPrTransitions(
      identity(42),
      prev,
      observation,
      T1,
      undefined,
      'zh',
    );
    expect(en.transitions[0]?.ciFailure).toEqual(validFailure);
    expect(en.state.pending?.[0]?.ciFailure).toEqual(validFailure);
    expect(zh.state.pending?.[0]?.ciFailure).toEqual(validFailure);
    const mismatched = detectPrTransitions(
      identity(42),
      prev,
      { ...observation, headSha: 'b'.repeat(40) },
      T1,
    );
    const ciTransition = mismatched.transitions.find(
      (t) => t.type === 'ci_failure',
    );
    expect(ciTransition).toBeDefined();
    expect(ciTransition?.ciFailure).toBeUndefined();
    expect(
      mismatched.state.pending?.find((p) => p.type === 'ci_failure')?.ciFailure,
    ).toBeUndefined();
  });
});
