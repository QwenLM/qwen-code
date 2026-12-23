/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { upsertSessionPr } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { GitHubPullRequest } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { PR_WATCH_NO_CHECKS_MS } from './pr-watch-evaluator.js';
import { detectPrTransitions } from './pr-watch-observation.js';
import * as prWatchStore from './pr-watch-store.js';
import {
  PR_WATCH_SUPPRESS_ALL,
  prWatchFilePath,
  readPrWatchState,
  writePrWatchState,
  type PrWatchIdentity,
} from './pr-watch-store.js';
import { refreshWorkspaceSessionPrStates } from './session-pr-refresh.js';

const githubMocks = vi.hoisted(() => ({
  fetchGitHubPullRequests: vi.fn(),
  fetchGitHubPullRequestIssues: vi.fn(),
  fetchRemoteWebUrl: vi.fn(),
}));

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
    >()),
    fetchGitHubPullRequests: githubMocks.fetchGitHubPullRequests,
    fetchRemoteWebUrl: githubMocks.fetchRemoteWebUrl,
  }),
);

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-pr-issues.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-pr-issues.js')
    >()),
    fetchGitHubPullRequestIssues: githubMocks.fetchGitHubPullRequestIssues,
  }),
);

const SESSION_ID = '00000000-0000-4000-8000-000000000901';
const ALLOWED_HOSTS = new Set(['github.com']);
const T0 = '2026-12-12T00:00:00.000Z';
const T1 = '2026-12-14T12:00:00.000Z';
const T2 = '2026-12-14T12:05:00.000Z';

function prIdentity(number: number): PrWatchIdentity {
  return { host: 'github.com', repo: 'o/r', number };
}

function listedPr(
  number: number,
  state: 'open' | 'merged' | 'closed',
): GitHubPullRequest {
  return {
    number,
    url: `https://github.com/o/r/pull/${number}`,
    state,
    title: `PR #${number}`,
    headRefName: `branch-${number}`,
    baseRefName: 'main',
    reviewDecision: null,
    checks: 'passing',
    updatedAt: Math.floor(Date.parse(T1) / 1000),
    author: 'octocat',
  };
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createFixture(
  numbers: Array<{ number: number; state?: 'open' | 'merged' | 'closed' }>,
): Promise<{
  runtime: WorkspaceRuntime;
  watchDir: string;
}> {
  const workspaceCwd = await makeTempDir('qwen-ws-term-');
  const runtimeBaseDir = await makeTempDir('qwen-rt-term-');
  const watchDir = await makeTempDir('qwen-watch-term-');
  const runtime = {
    workspaceId: 'ws-term',
    workspaceCwd,
    primary: true,
    trusted: true,
    sessionRuntimeBaseDir: runtimeBaseDir,
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: {
      markSessionCatalogChanged: vi.fn(),
      listWorkspaceSessions: vi.fn(() => []),
    },
  } as unknown as WorkspaceRuntime;

  const service = createWorkspaceRuntimeSessionService(runtime);
  const prPath = service.getPrSessionPathForArchiveState(SESSION_ID, 'active');
  const chatsDir = path.dirname(prPath);
  await fsp.mkdir(chatsDir, { recursive: true });
  await fsp.writeFile(
    path.join(chatsDir, `${SESSION_ID}.jsonl`),
    `${JSON.stringify({
      uuid: `${SESSION_ID}-u1`,
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: T0,
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hi' }] },
      cwd: workspaceCwd,
    })}\n`,
    'utf8',
  );
  for (const item of numbers) {
    await upsertSessionPr(prPath, {
      number: item.number,
      url: `https://github.com/o/r/pull/${item.number}`,
      state: item.state ?? 'open',
    });
  }
  return { runtime, watchDir };
}

beforeEach(() => {
  githubMocks.fetchGitHubPullRequests.mockReset();
  githubMocks.fetchGitHubPullRequestIssues.mockReset();
  githubMocks.fetchRemoteWebUrl.mockReset();
  githubMocks.fetchRemoteWebUrl.mockResolvedValue('https://github.com/o/r');
  githubMocks.fetchGitHubPullRequestIssues.mockResolvedValue({
    kind: 'ok',
    pullRequests: new Map(),
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) =>
        fsp.rm(dir, { recursive: true, force: true, maxRetries: 5 }),
      ),
  );
});

describe('recordListedPrStates terminal write skipping', () => {
  it('feeds the checked active sidecar and committed change without another listing', async () => {
    const { runtime } = await createFixture([{ number: 42 }]);
    githubMocks.fetchGitHubPullRequests.mockResolvedValue({
      kind: 'ok',
      pullRequests: [listedPr(42, 'merged')],
    });
    const observePrs = vi.fn();
    await refreshWorkspaceSessionPrStates(runtime, undefined, { observePrs });
    expect(observePrs).toHaveBeenNthCalledWith(1, runtime, SESSION_ID, [
      expect.objectContaining({ state: 'open' }),
    ]);
    expect(observePrs).toHaveBeenNthCalledWith(2, runtime, SESSION_ID, [
      expect.objectContaining({ state: 'merged' }),
    ]);
    expect(githubMocks.fetchGitHubPullRequests).toHaveBeenCalledTimes(1);
  });
  it('skips rewrites for already-merged and already-closed PRs while still writing open PRs and reporting listedKeys', async () => {
    const { runtime, watchDir } = await createFixture([
      { number: 42, state: 'merged' },
      { number: 43, state: 'closed' },
      { number: 44, state: 'open' },
    ]);
    for (const [number, state] of [
      [42, 'merged'],
      [43, 'closed'],
      [44, 'open'],
    ] as const) {
      await writePrWatchState(watchDir, prIdentity(number), {
        pr: prIdentity(number),
        state,
        observedAt: T0,
        detailObservedAt: T0,
        headSha: 'a'.repeat(40),
        checks: 'passing',
      });
    }

    const writeSpy = vi.spyOn(prWatchStore, 'writePrWatchState');
    githubMocks.fetchGitHubPullRequests.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        listedPr(42, 'merged'),
        listedPr(43, 'closed'),
        listedPr(44, 'open'),
      ],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      prWatch: {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: ALLOWED_HOSTS,
      },
      now: () => Date.parse(T1),
    });

    // All three PRs remain reported in listedKeys so observation keeps skipping closed PR #43.
    expect(result.listedKeys).toEqual(
      new Set(['github.com/o/r#42', 'github.com/o/r#43', 'github.com/o/r#44']),
    );
    // Only the open PR (#44) is written to preserve its slow-view guard baseline.
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls[0]?.[1]).toEqual(prIdentity(44));

    const mergedAfter = await readPrWatchState(watchDir, prIdentity(42));
    const closedAfter = await readPrWatchState(watchDir, prIdentity(43));
    const openAfter = await readPrWatchState(watchDir, prIdentity(44));
    expect(mergedAfter.kind === 'state' && mergedAfter.state.observedAt).toBe(
      T0,
    );
    expect(closedAfter.kind === 'state' && closedAfter.state.observedAt).toBe(
      T0,
    );
    expect(openAfter.kind === 'state' && openAfter.state.observedAt).toBe(T1);
  });

  it('still writes when a closed PR reopens or an open PR merges', async () => {
    const { runtime, watchDir } = await createFixture([
      { number: 42, state: 'closed' },
      { number: 43, state: 'open' },
    ]);
    await writePrWatchState(watchDir, prIdentity(42), {
      pr: prIdentity(42),
      state: 'closed',
      observedAt: T0,
      headSha: 'a'.repeat(40),
      checks: 'passing',
    });
    await writePrWatchState(watchDir, prIdentity(43), {
      pr: prIdentity(43),
      state: 'open',
      observedAt: T0,
      headSha: 'b'.repeat(40),
      checks: 'passing',
    });

    const writeSpy = vi.spyOn(prWatchStore, 'writePrWatchState');
    githubMocks.fetchGitHubPullRequests.mockResolvedValue({
      kind: 'ok',
      pullRequests: [listedPr(42, 'open'), listedPr(43, 'merged')],
    });

    await refreshWorkspaceSessionPrStates(runtime, undefined, {
      prWatch: {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: ALLOWED_HOSTS,
      },
      now: () => Date.parse(T1),
    });

    expect(writeSpy).toHaveBeenCalledTimes(2);
    const reopened = await readPrWatchState(watchDir, prIdentity(42));
    const merged = await readPrWatchState(watchDir, prIdentity(43));
    expect(reopened.kind === 'state' && reopened.state.state).toBe('open');
    expect(reopened.kind === 'state' && reopened.state.observedAt).toBe(T1);
    expect(merged.kind === 'state' && merged.state.state).toBe('merged');
    expect(merged.kind === 'state' && merged.state.observedAt).toBe(T1);
    expect(merged.kind === 'state' && merged.state.pending?.[0]?.type).toBe(
      'state_change',
    );
  });

  it('re-seeds the reopened watch clock when the listing sees a closed PR reopen before a full view', async () => {
    const { runtime, watchDir } = await createFixture([
      { number: 42, state: 'closed' },
    ]);
    const headSha = 'a'.repeat(40);
    const endedWatch = {
      startedAt: T0,
      headSha,
      failedChecks: [],
      passed: true,
      passedChecks: ['checks'],
      checksPending: false,
      checksAwaitedSince: null,
      conflicting: false,
    };
    await writePrWatchState(watchDir, prIdentity(42), {
      pr: prIdentity(42),
      state: 'closed',
      observedAt: T0,
      headSha,
      checks: 'none',
      evalState: endedWatch,
      endedWatch,
    });
    githubMocks.fetchGitHubPullRequests.mockResolvedValue({
      kind: 'ok',
      pullRequests: [listedPr(42, 'open')],
    });
    await refreshWorkspaceSessionPrStates(runtime, undefined, {
      prWatch: {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: ALLOWED_HOSTS,
      },
      now: () => Date.parse(T1),
    });
    const reopened = await readPrWatchState(watchDir, prIdentity(42));
    expect(reopened.kind).toBe('state');
    if (reopened.kind === 'state') {
      expect(reopened.state.state).toBe('open');
      expect(reopened.state.evalState?.checksAwaitedSince).toBe(T1);
      expect(reopened.state.evalState?.headSha).toBe(headSha);
      expect(reopened.state.evalState?.passed).toBe(true);
    }
  });

  it('re-seeds the reopened watch clock from evalState when a listing-observed close carries no endedWatch', async () => {
    const { runtime, watchDir } = await createFixture([
      { number: 42, state: 'open' },
    ]);
    const headSha = 'b'.repeat(40);
    const id = prIdentity(42);
    const openView = detectPrTransitions(
      id,
      undefined,
      {
        state: 'open',
        headSha,
        checks: 'passing',
        checkEntries: [{ name: 'checks', status: 'success' }],
      },
      T0,
    );
    expect(openView.state.endedWatch).toBeUndefined();
    expect(openView.state.evalState?.checksAwaitedSince).toBeNull();
    expect(openView.state.evalState?.passed).toBe(true);
    await writePrWatchState(watchDir, id, openView.state);

    // Tick 1: slim listing observes the close — preserves evalState with no endedWatch.
    githubMocks.fetchGitHubPullRequests.mockResolvedValue({
      kind: 'ok',
      pullRequests: [listedPr(42, 'closed')],
    });
    await refreshWorkspaceSessionPrStates(runtime, undefined, {
      prWatch: {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: ALLOWED_HOSTS,
      },
      now: () => Date.parse(T1),
    });
    const closed = await readPrWatchState(watchDir, id);
    expect(closed.kind).toBe('state');
    if (closed.kind !== 'state') throw new Error('unreachable');
    expect(closed.state.state).toBe('closed');
    expect(closed.state.endedWatch).toBeUndefined();
    expect(closed.state.evalState?.checksAwaitedSince).toBeNull();
    expect(closed.state.evalState?.passed).toBe(true);

    // Tick 2: slim listing observes the reopen — falls back to evalState and re-seeds the clock.
    githubMocks.fetchGitHubPullRequests.mockResolvedValue({
      kind: 'ok',
      pullRequests: [listedPr(42, 'open')],
    });
    await refreshWorkspaceSessionPrStates(runtime, undefined, {
      prWatch: {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: ALLOWED_HOSTS,
      },
      now: () => Date.parse(T2),
    });
    const reopened = await readPrWatchState(watchDir, id);
    expect(reopened.kind).toBe('state');
    if (reopened.kind !== 'state') throw new Error('unreachable');
    expect(reopened.state.state).toBe('open');
    expect(reopened.state.evalState?.checksAwaitedSince).toBe(T2);
    expect(reopened.state.evalState?.headSha).toBe(headSha);
    expect(reopened.state.evalState?.passed).toBe(true);
    expect(reopened.state.evalState?.passedChecks).toEqual(['checks']);
    expect(reopened.state.evalState?.awaitingBaseline).toBeUndefined();

    // Subsequent full view 16m later sees no checks and fires `no_checks`.
    const afterTimeout = detectPrTransitions(
      id,
      reopened.state,
      {
        state: 'open',
        headSha,
        checks: 'none',
        checkEntries: [],
        checksAlwaysReport: true,
      },
      new Date(Date.parse(T2) + PR_WATCH_NO_CHECKS_MS + 60_000).toISOString(),
      new Set(['no_checks']),
    );
    expect(afterTimeout.transitions.map((t) => t.type)).toEqual(['no_checks']);
  });

  it('writes once to backfill missing observedAt on a terminal file, then skips subsequent ticks', async () => {
    const { runtime, watchDir } = await createFixture([
      { number: 42, state: 'open' },
      { number: 43, state: 'merged' },
    ]);
    await writePrWatchState(watchDir, prIdentity(43), {
      pr: prIdentity(43),
      state: 'merged',
    });

    const writeSpy = vi.spyOn(prWatchStore, 'writePrWatchState');
    githubMocks.fetchGitHubPullRequests.mockResolvedValue({
      kind: 'ok',
      pullRequests: [listedPr(43, 'merged')],
    });

    await refreshWorkspaceSessionPrStates(runtime, undefined, {
      prWatch: {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: ALLOWED_HOSTS,
      },
      now: () => Date.parse(T1),
    });
    expect(writeSpy).toHaveBeenCalledTimes(1);
    const afterFirst = await readPrWatchState(watchDir, prIdentity(43));
    expect(afterFirst.kind === 'state' && afterFirst.state.observedAt).toBe(T1);

    writeSpy.mockClear();
    await refreshWorkspaceSessionPrStates(runtime, undefined, {
      prWatch: {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: ALLOWED_HOSTS,
      },
      now: () => Date.parse(T2),
    });
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('does not queue evaluator events from an open-PR listing refresh', async () => {
    const { runtime, watchDir } = await createFixture([
      { number: 42, state: 'open' },
    ]);
    const sha = 'a'.repeat(40);
    await writePrWatchState(watchDir, prIdentity(42), {
      pr: prIdentity(42),
      state: 'open',
      observedAt: T0,
      headSha: sha,
      checks: 'none',
      evalState: {
        startedAt: T0,
        headSha: sha,
        failedChecks: [],
        passed: false,
        passedChecks: [],
        checksPending: true,
        checksAwaitedSince: T0,
        conflicting: false,
      },
    });
    githubMocks.fetchGitHubPullRequests.mockResolvedValue({
      kind: 'ok',
      pullRequests: [listedPr(42, 'open')],
    });

    await refreshWorkspaceSessionPrStates(runtime, undefined, {
      prWatch: {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: ALLOWED_HOSTS,
        events: new Set(['no_checks', 'checks_passed']),
      },
      now: () => Date.parse(T2),
    });
    const after = await readPrWatchState(watchDir, prIdentity(42));
    expect(after.kind).toBe('state');
    if (after.kind !== 'state') throw new Error('unreachable');
    expect(after.state.pending).toBeUndefined();
    expect(after.state.evalState?.checksAwaitedSince).toBe(T0);
  });

  it('retires an explicit slim-only suppression stem once, but ignores wildcard suppression on unchanged terminal files', async () => {
    const { runtime, watchDir } = await createFixture([
      { number: 42, state: 'open' },
      { number: 43, state: 'merged' },
      { number: 44, state: 'merged' },
    ]);
    await writePrWatchState(watchDir, prIdentity(43), {
      pr: prIdentity(43),
      state: 'merged',
      observedAt: T0,
    });
    await writePrWatchState(watchDir, prIdentity(44), {
      pr: prIdentity(44),
      state: 'merged',
      observedAt: T0,
      headSha: 'c'.repeat(40),
      checks: 'passing',
    });

    const stem43 = path.basename(
      prWatchFilePath(watchDir, prIdentity(43)),
      '.json',
    );
    const stem44 = path.basename(
      prWatchFilePath(watchDir, prIdentity(44)),
      '.json',
    );
    const suppress = new Set([stem43, stem44]);
    const writeSpy = vi.spyOn(prWatchStore, 'writePrWatchState');
    githubMocks.fetchGitHubPullRequests.mockResolvedValue({
      kind: 'ok',
      pullRequests: [listedPr(43, 'merged'), listedPr(44, 'merged')],
    });

    // Tick 1: #43 (slim-only, explicit stem) writes once and retires stem43;
    // #44 (has headSha) skips writing and leaves stem44 for the view path.
    await refreshWorkspaceSessionPrStates(runtime, undefined, {
      prWatch: {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: ALLOWED_HOSTS,
        suppressTransitionFiles: suppress,
      },
      now: () => Date.parse(T1),
    });
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.calls[0]?.[1]).toEqual(prIdentity(43));
    expect(suppress.has(stem43)).toBe(false);
    expect(suppress.has(stem44)).toBe(true);

    // Tick 2 with wildcard suppression: neither unchanged terminal file writes.
    writeSpy.mockClear();
    await refreshWorkspaceSessionPrStates(runtime, undefined, {
      prWatch: {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: ALLOWED_HOSTS,
        suppressTransitionFiles: new Set([PR_WATCH_SUPPRESS_ALL]),
      },
      now: () => Date.parse(T2),
    });
    expect(writeSpy).not.toHaveBeenCalled();
  });
});
