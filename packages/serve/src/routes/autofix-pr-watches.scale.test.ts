/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as autofixPrState from '../support/commands/autofix-pr/state.js';
import {
  autofixPrPaths,
  writeState,
  type AutofixPrState,
} from '../support/commands/autofix-pr/state.js';
import * as autofixPrStatus from '../support/commands/autofix-pr/status.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  AUTOFIX_PR_WATCHES_CACHE_TTL_MS,
  clearAutofixPrWatchesCacheForTesting,
  createRequestedCwdMatcher,
  COLD_WORKTREE_REVALIDATE_INTERVAL_MS,
  HOT_WORKTREE_GRACE_MS,
  listAutofixPrWatches,
  RACY_TMP_DIR_WINDOW_MS,
  registerAutofixPrWatchesRoutes,
  registerWorkspaceQualifiedAutofixPrWatchesRoutes,
} from './autofix-pr-watches.js';

const fsProbe = vi.hoisted(() => ({
  realpathCalls: [] as string[],
  readdirCalls: [] as string[],
  statCalls: [] as string[],
  statOverrides: new Map<
    string,
    { ino: number; size: number; mtimeMs: number; ctimeMs: number }
  >(),
}));

const pathProbe = vi.hoisted(() => ({
  relativeCalls: [] as Array<[string, string]>,
}));

vi.mock('./autofix-pr-watches-observer.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('./autofix-pr-watches-observer.js')
  >()),
  supportsColdWorktreeWatch: async () => false,
  startColdWorktreeWatch: async () => null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      fsProbe.realpathCalls.push(String(args[0]));
      return actual.realpath(...args);
    },
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      fsProbe.readdirCalls.push(String(args[0]));
      return actual.readdir(...args);
    },
    stat: async (...args: Parameters<typeof actual.stat>) => {
      fsProbe.statCalls.push(String(args[0]));
      const override = fsProbe.statOverrides.get(String(args[0]));
      if (override) return { isDirectory: () => true, ...override };
      return actual.stat(...args);
    },
  };
});

vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:path')>();
  return {
    ...actual,
    relative: (...args: Parameters<typeof actual.relative>) => {
      pathProbe.relativeCalls.push([String(args[0]), String(args[1])]);
      return actual.relative(...args);
    },
  };
});

const HEAD = 'c'.repeat(40);

let testHome = '';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: testHome,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull,
    },
  }).trim();
}

function watchState(patch: Partial<AutofixPrState> = {}): AutofixPrState {
  return {
    version: 1,
    sessionId: 'session-scale',
    host: 'github.com',
    owner: 'QwenLM',
    repo: 'qwen-code',
    prNumber: 7,
    remote: 'origin',
    pushTarget: 'origin',
    headRefName: 'feat/scale',
    baseRefName: 'main',
    branch: 'autofix-pr-7',
    worktreePath: '/tmp/wt',
    viewer: 'me',
    prAuthor: 'me',
    lastKnownHeadSha: HEAD,
    pushedShas: [],
    handledCommentIds: [],
    postedCommentIds: [],
    pushCount: 1,
    needsHuman: [],
    watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
    ...patch,
  };
}

function makeRuntime(
  id: string,
  cwd: string,
  trusted = true,
  generationGuard?: ReturnType<typeof createWorkspaceGenerationGuard>,
): WorkspaceRuntime {
  return {
    workspaceId: id,
    workspaceCwd: cwd,
    primary: id === 'primary',
    trusted,
    generationGuard,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: { publishWorkspaceEvent: vi.fn() },
  } as unknown as WorkspaceRuntime;
}

describe('autofix-pr watches scale optimizations (incremental refresh, hot/cold tiers, ETag 304)', () => {
  let root: string;
  let extraDirs: string[];

  const addLinkedWorktree = (
    suffix: string,
    options?: { ageMs?: number; withTmp?: boolean },
  ): string => {
    const wt = join(dirname(root), `${basename(root)}-${suffix}`);
    extraDirs.push(wt);
    git(root, 'worktree', 'add', '-q', '--detach', wt);
    const oldDate =
      options?.ageMs !== undefined
        ? new Date(Date.now() - options.ageMs)
        : undefined;
    if (options?.withTmp) {
      const tmpDir = join(wt, '.qwen', 'tmp');
      mkdirSync(tmpDir, { recursive: true });
      if (oldDate) {
        utimesSync(tmpDir, oldDate, oldDate);
      }
    }
    if (oldDate) {
      utimesSync(wt, oldDate, oldDate);
    }
    return wt;
  };

  beforeEach(() => {
    clearAutofixPrWatchesCacheForTesting();
    fsProbe.realpathCalls = [];
    fsProbe.readdirCalls = [];
    fsProbe.statCalls = [];
    fsProbe.statOverrides.clear();
    pathProbe.relativeCalls = [];
    extraDirs = [];
    root = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-scale-')));
    testHome = mkdtempSync(join(tmpdir(), 'autofix-scale-home-'));
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@example.com');
    git(root, 'config', 'user.name', 't');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'base');
  });

  afterEach(() => {
    clearAutofixPrWatchesCacheForTesting();
    vi.restoreAllMocks();
    for (const dir of extraDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(testHome, { recursive: true, force: true });
  });

  it('incrementally updates cache on worktree add/remove without re-realpathing or rescanning untouched cold worktrees', async () => {
    const primaryPaths = autofixPrPaths(root, 7);
    mkdirSync(dirname(primaryPaths.statePath), { recursive: true });
    writeState(
      primaryPaths.statePath,
      watchState({ prNumber: 7, worktreePath: root }),
    );

    const dormantAgeMs = HOT_WORKTREE_GRACE_MS + 60_000;
    const coldWorktrees = Array.from({ length: 6 }, (_, i) =>
      addLinkedWorktree(`cold-${i}`, {
        ageMs: dormantAgeMs,
        withTmp: i % 2 === 0,
      }),
    );

    const vouchSpy = vi.spyOn(autofixPrState, 'vouchedScanRootsAsync');
    const statusSpy = vi.spyOn(autofixPrStatus, 'runStatusAsync');

    // Cold scan warms the clone cache.
    const initial = await listAutofixPrWatches(root);
    expect(initial.watches.map((w) => w.pr)).toEqual([7]);
    expect(vouchSpy).toHaveBeenCalledTimes(1);
    expect(statusSpy).toHaveBeenCalledTimes(1);

    // Add one new watch-less worktree -> changes `<commonDir>/worktrees`.
    const addedWt = addLinkedWorktree('added-empty');
    fsProbe.realpathCalls = [];
    fsProbe.statCalls = [];
    fsProbe.readdirCalls = [];

    const afterAdd = await listAutofixPrWatches(root);
    expect(afterAdd.watches.map((w) => w.pr)).toEqual([7]);
    // Zero vouch / status re-runs because neither added nor kept worktrees changed watches.
    expect(vouchSpy).toHaveBeenCalledTimes(1);
    expect(statusSpy).toHaveBeenCalledTimes(1);
    // Only the newly added worktree was realpath'd; none of the 6 dormant siblings were.
    expect(fsProbe.realpathCalls.filter((p) => p === addedWt)).toHaveLength(1);
    for (const wt of coldWorktrees) {
      expect(fsProbe.realpathCalls.filter((p) => p === wt)).toEqual([]);
      expect(
        fsProbe.statCalls.filter((p) => p === join(wt, '.qwen', 'tmp')),
      ).toEqual([]);
      expect(
        fsProbe.readdirCalls.filter((p) => p === join(wt, '.qwen', 'tmp')),
      ).toEqual([]);
    }

    // The newly added worktree is hot: writing a watch inside it is detected immediately.
    const addedTmp = join(addedWt, '.qwen', 'tmp');
    mkdirSync(addedTmp, { recursive: true });
    writeState(
      join(addedTmp, 'autofix-pr-42-state.json'),
      watchState({
        prNumber: 42,
        branch: 'autofix-pr-42',
        worktreePath: addedWt,
      }),
    );
    fsProbe.realpathCalls = [];
    const afterAddedWatch = await listAutofixPrWatches(root);
    expect(afterAddedWatch.watches.map((w) => w.pr)).toEqual([7, 42]);
    expect(statusSpy).toHaveBeenCalledTimes(2);
    // Even on watch rescan, untouched siblings are not re-realpath'd.
    for (const wt of coldWorktrees) {
      expect(fsProbe.realpathCalls.filter((p) => p === wt)).toEqual([]);
    }

    // Removing a watch-less cold worktree reuses the cached watches without rescanning.
    const removedCold = coldWorktrees.pop()!;
    git(root, 'worktree', 'remove', '--force', removedCold);
    fsProbe.realpathCalls = [];
    const afterRemoveCold = await listAutofixPrWatches(root);
    expect(afterRemoveCold.watches.map((w) => w.pr)).toEqual([7, 42]);
    expect(statusSpy).toHaveBeenCalledTimes(2);
    for (const wt of coldWorktrees) {
      expect(fsProbe.realpathCalls.filter((p) => p === wt)).toEqual([]);
    }

    // Removing a watch-holding worktree immediately rescans and drops its watch.
    git(root, 'worktree', 'remove', '--force', addedWt);
    fsProbe.realpathCalls = [];
    const afterRemoveWatched = await listAutofixPrWatches(root);
    expect(afterRemoveWatched.watches.map((w) => w.pr)).toEqual([7]);
    expect(statusSpy).toHaveBeenCalledTimes(3);
    for (const wt of coldWorktrees) {
      expect(fsProbe.realpathCalls.filter((p) => p === wt)).toEqual([]);
    }
  });

  it('batch POST /autofix-pr/watches reuses cached realpaths incrementally when a new worktree is added', async () => {
    const dormantAgeMs = HOT_WORKTREE_GRACE_MS + 60_000;
    const coldWorktrees = Array.from({ length: 4 }, (_, i) =>
      addLinkedWorktree(`batch-cold-${i}`, { ageMs: dormantAgeMs }),
    );
    const app = express();
    app.use(express.json());
    const registry = createWorkspaceRegistry([
      makeRuntime('primary', root),
      makeRuntime('cold-0', coldWorktrees[0]!),
    ]);
    registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
      workspaceRegistry: registry,
    });

    const first = await request(app)
      .post('/autofix-pr/watches')
      .send({ workspaces: ['primary', 'cold-0'] });
    expect(first.status).toBe(200);
    expect(first.body.clones[root].watches).toEqual([]);

    const addedWt = addLinkedWorktree('batch-added');
    const addedTmp = join(addedWt, '.qwen', 'tmp');
    mkdirSync(addedTmp, { recursive: true });
    writeState(
      join(addedTmp, 'autofix-pr-55-state.json'),
      watchState({
        prNumber: 55,
        branch: 'autofix-pr-55',
        worktreePath: addedWt,
      }),
    );

    fsProbe.realpathCalls = [];
    const second = await request(app)
      .post('/autofix-pr/watches')
      .send({ workspaces: ['primary', 'cold-0'] });
    expect(second.status).toBe(200);
    expect(
      second.body.clones[root].watches.map((w: { pr: number }) => w.pr),
    ).toEqual([55]);
    // Only the newly added worktree required realpath resolution.
    expect(fsProbe.realpathCalls.filter((p) => p === addedWt)).toHaveLength(1);
    for (const wt of coldWorktrees.slice(1)) {
      expect(fsProbe.realpathCalls.filter((p) => p === wt)).toEqual([]);
    }
  });

  it('skips cold worktree stats inside the reuse window while validating hot worktrees immediately and rediscovering cold writes on window expiry or direct query', async () => {
    const t0 = Date.now();
    let clock = t0;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    const hotWt = addLinkedWorktree('hot-wt');
    const hotPaths = autofixPrPaths(hotWt, 11);
    mkdirSync(dirname(hotPaths.statePath), { recursive: true });
    writeState(
      hotPaths.statePath,
      watchState({
        prNumber: 11,
        branch: 'autofix-pr-11',
        worktreePath: hotWt,
      }),
    );

    const dormantAgeMs = HOT_WORKTREE_GRACE_MS + 60_000;
    const coldA = addLinkedWorktree('tier-cold-a', { ageMs: dormantAgeMs });
    const coldB = addLinkedWorktree('tier-cold-b', {
      ageMs: dormantAgeMs,
      withTmp: true,
    });

    const initial = await listAutofixPrWatches(root);
    expect(initial.watches.map((w) => w.pr)).toEqual([11]);

    // Inside the cold reuse window: hot worktree is validated; coldA/coldB are skipped.
    clock = t0 + 4_000;
    fsProbe.statCalls = [];
    const warm1 = await listAutofixPrWatches(root);
    expect(warm1.watches.map((w) => w.pr)).toEqual([11]);
    expect(
      fsProbe.statCalls.filter((p) => p === join(hotWt, '.qwen', 'tmp')),
    ).toHaveLength(1);
    expect(
      fsProbe.statCalls.filter((p) => p === join(coldA, '.qwen', 'tmp')),
    ).toEqual([]);
    expect(
      fsProbe.statCalls.filter((p) => p === join(coldB, '.qwen', 'tmp')),
    ).toEqual([]);

    // Editing the hot worktree's watch is observed immediately even inside the cold window.
    clock = t0 + 6_000;
    writeState(
      hotPaths.statePath,
      watchState({
        prNumber: 11,
        branch: 'autofix-pr-11',
        worktreePath: hotWt,
        pushCount: 4,
      }),
    );
    const afterHotEdit = await listAutofixPrWatches(root);
    expect(afterHotEdit.watches[0]?.pushes).toBe(4);

    // Write a new watch into coldA at the exact same timestamp as the initial scan
    // (0ms elapsed): querying from coldA itself must still validate coldA immediately
    // rather than relying on timestamp inequality.
    const coldATmp = join(coldA, '.qwen', 'tmp');
    mkdirSync(coldATmp, { recursive: true });
    writeState(
      join(coldATmp, 'autofix-pr-22-state.json'),
      watchState({
        prNumber: 22,
        branch: 'autofix-pr-22',
        worktreePath: coldA,
      }),
    );

    // Querying from coldA itself validates coldA immediately even with 0ms clock delta.
    clock = t0;
    const fromColdA = await listAutofixPrWatches(coldA);
    expect(fromColdA.watches.map((w) => w.pr)).toEqual([11, 22]);

    // Write a new watch into coldB (whose lastValidatedAtMs is still t0 — not extended by hits).
    const coldBTmp = join(coldB, '.qwen', 'tmp');
    writeState(
      join(coldBTmp, 'autofix-pr-33-state.json'),
      watchState({
        prNumber: 33,
        branch: 'autofix-pr-33',
        worktreePath: coldB,
      }),
    );

    // Still before t0 + COLD_WORKTREE_REVALIDATE_INTERVAL_MS: coldB is skipped from root.
    clock = t0 + COLD_WORKTREE_REVALIDATE_INTERVAL_MS - 1;
    const beforeExpiry = await listAutofixPrWatches(root);
    expect(beforeExpiry.watches.map((w) => w.pr)).toEqual([11, 22]);

    // Exactly at t0 + COLD_WORKTREE_REVALIDATE_INTERVAL_MS: coldB revalidates and surfaces PR #33.
    clock = t0 + COLD_WORKTREE_REVALIDATE_INTERVAL_MS;
    const atExpiry = await listAutofixPrWatches(root);
    expect(atExpiry.watches.map((w) => w.pr)).toEqual([11, 22, 33]);
  });

  it('keeps >2s-old worktrees hot throughout HOT_WORKTREE_GRACE_MS, settles them into the cold tier after grace, and fails closed on clock regression', async () => {
    const t0 = Date.now();
    let clock = t0;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    // 1. A worktree aged past RACY_TMP_DIR_WINDOW_MS (5s old) but still inside
    // HOT_WORKTREE_GRACE_MS (60s) must stay in the hot tier and surface a new
    // watch immediately from root (pins HOT_WORKTREE_GRACE_MS against zeroing).
    const recentWt = addLinkedWorktree('hot-grace-5s', {
      ageMs: RACY_TMP_DIR_WINDOW_MS + 3_000,
    });
    const recentTmp = join(recentWt, '.qwen', 'tmp');

    await listAutofixPrWatches(root);

    clock = t0 + 1_000;
    mkdirSync(recentTmp, { recursive: true });
    writeState(
      join(recentTmp, 'autofix-pr-77-state.json'),
      watchState({
        prNumber: 77,
        branch: 'autofix-pr-77',
        worktreePath: recentWt,
      }),
    );
    const duringGrace = await listAutofixPrWatches(root);
    expect(duringGrace.watches.map((w) => w.pr)).toEqual([77]);

    // 2. A fresh watch-less worktree stays hot during grace, requires a
    // revalidation once grace elapses, then skips redundant stats inside the
    // cold reuse window — unless the clock regresses (fail-closed).
    const freshWt = addLinkedWorktree('grace-to-cold');
    const freshTmp = join(freshWt, '.qwen', 'tmp');
    await listAutofixPrWatches(root);

    // Past HOT_WORKTREE_GRACE_MS and COLD_WORKTREE_REVALIDATE_INTERVAL_MS:
    // the poll revalidates freshWt and settles its observation timestamp.
    clock = t0 + HOT_WORKTREE_GRACE_MS + 5_000;
    fsProbe.statCalls = [];
    await listAutofixPrWatches(root);
    expect(fsProbe.statCalls.filter((p) => p === freshTmp)).toHaveLength(1);

    // Inside COLD_WORKTREE_REVALIDATE_INTERVAL_MS after that revalidation: skipped.
    const settledAt = clock;
    clock = settledAt + RACY_TMP_DIR_WINDOW_MS;
    fsProbe.statCalls = [];
    await listAutofixPrWatches(root);
    expect(fsProbe.statCalls.filter((p) => p === freshTmp)).toEqual([]);

    // Clock regression behind `lastValidatedAtMs` must fail closed and catch a
    // brand-new watch written to the settled cold worktree.
    mkdirSync(freshTmp, { recursive: true });
    writeState(
      join(freshTmp, 'autofix-pr-88-state.json'),
      watchState({
        prNumber: 88,
        branch: 'autofix-pr-88',
        worktreePath: freshWt,
      }),
    );
    clock = settledAt - 1_000;
    fsProbe.statCalls = [];
    const onRegression = await listAutofixPrWatches(root);
    expect(
      fsProbe.statCalls.filter((p) => p === freshTmp).length,
    ).toBeGreaterThanOrEqual(1);
    expect(onRegression.watches.map((w) => w.pr)).toEqual([77, 88]);
  });

  it('re-populates realWorktrees in cache when a previously missing (prunable) worktree reappears with a watch', async () => {
    const t0 = Date.now();
    let clock = t0;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    const prunableWt = addLinkedWorktree('prunable-revive');
    // Remove directory on disk without `git worktree remove` so git still lists
    // it as prunable (`realpath` initially fails -> undefined).
    rmSync(prunableWt, { recursive: true, force: true });

    const initial = await listAutofixPrWatches(root);
    expect(initial.watches).toEqual([]);

    // Recreate the directory with a valid `.git` link and a watch, then expire
    // the cold window so incremental refresh observes it and re-resolves realPath.
    const wtGitDir = join(root, '.git', 'worktrees', basename(prunableWt));
    mkdirSync(join(prunableWt, '.qwen', 'tmp'), { recursive: true });
    writeFileSync(join(prunableWt, '.git'), `gitdir: ${wtGitDir}\n`);
    writeState(
      join(prunableWt, '.qwen', 'tmp', 'autofix-pr-91-state.json'),
      watchState({
        prNumber: 91,
        branch: 'autofix-pr-91',
        worktreePath: prunableWt,
      }),
    );

    clock = t0 + COLD_WORKTREE_REVALIDATE_INTERVAL_MS;
    const afterRevive = await listAutofixPrWatches(root);
    expect(afterRevive.watches.map((w) => w.pr)).toEqual([91]);

    // Subsequent poll directly from the revived worktree must hit the clone
    // cache (proving `entry.realWorktrees` was synced from `recordsWithRealPaths`).
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    const directHit = await listAutofixPrWatches(prunableWt);
    expect(directHit.watches.map((w) => w.pr)).toEqual([91]);
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it('discovers a revived prunable worktree watch on a direct query inside the cold window', async () => {
    const t0 = Date.now();
    let clock = t0;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    const prunableWt = addLinkedWorktree('prunable-direct');
    // Record the worktree while prunable so its cached record has no realPath.
    rmSync(prunableWt, { recursive: true, force: true });
    expect((await listAutofixPrWatches(root)).watches).toEqual([]);

    // Past the hot grace window, a root poll revalidates the prunable record
    // while its realPath remains undefined.
    clock = t0 + HOT_WORKTREE_GRACE_MS + 1_000;
    expect((await listAutofixPrWatches(root)).watches).toEqual([]);

    // Recreate it with a watch and query directly from it inside the cold
    // window (< COLD_WORKTREE_REVALIDATE_INTERVAL_MS since that validation).
    const wtGitDir = join(root, '.git', 'worktrees', basename(prunableWt));
    mkdirSync(join(prunableWt, '.qwen', 'tmp'), { recursive: true });
    writeFileSync(join(prunableWt, '.git'), `gitdir: ${wtGitDir}\n`);
    writeState(
      join(prunableWt, '.qwen', 'tmp', 'autofix-pr-95-state.json'),
      watchState({
        prNumber: 95,
        branch: 'autofix-pr-95',
        worktreePath: prunableWt,
      }),
    );

    clock += 1_000;
    const direct = await listAutofixPrWatches(prunableWt);
    expect(direct.watches.map((w) => w.pr)).toEqual([95]);

    // The revived realPath is also stored, so repeat direct polls hit the cache.
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    const repeat = await listAutofixPrWatches(prunableWt);
    expect(repeat.watches.map((w) => w.pr)).toEqual([95]);
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it('resolves a revived watchless worktree realPath so repeat direct polls hit the clone cache', async () => {
    const t0 = Date.now();
    let clock = t0;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    const prunableWt = addLinkedWorktree('prunable-watchless');
    rmSync(prunableWt, { recursive: true, force: true });
    expect((await listAutofixPrWatches(root)).watches).toEqual([]);

    clock = t0 + HOT_WORKTREE_GRACE_MS + 1_000;
    expect((await listAutofixPrWatches(root)).watches).toEqual([]);

    const wtGitDir = join(root, '.git', 'worktrees', basename(prunableWt));
    mkdirSync(join(prunableWt, '.qwen', 'tmp'), { recursive: true });
    writeFileSync(join(prunableWt, '.git'), `gitdir: ${wtGitDir}\n`);

    clock += 1_000;
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    expect((await listAutofixPrWatches(prunableWt)).watches).toEqual([]);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    parseSpy.mockClear();
    expect((await listAutofixPrWatches(prunableWt)).watches).toEqual([]);
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it('batch POST keeps the freshest clone view when a revived prunable worktree gains a watch, in either batch order', async () => {
    const t0 = Date.now();
    let clock = t0;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    mkdirSync(join(root, '.qwen', 'tmp'), { recursive: true });
    writeState(
      join(root, '.qwen', 'tmp', 'autofix-pr-7-state.json'),
      watchState({ prNumber: 7, branch: 'autofix-pr-7', worktreePath: root }),
    );
    const prunableWt = addLinkedWorktree('prunable-batch');

    const app = express();
    app.use(express.json());
    const registry = createWorkspaceRegistry([
      makeRuntime('primary', root),
      makeRuntime('revived', prunableWt),
    ]);
    registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
      workspaceRegistry: registry,
    });

    for (const workspaces of [
      ['primary', 'revived'],
      ['revived', 'primary'],
    ]) {
      clearAutofixPrWatchesCacheForTesting();
      rmSync(prunableWt, { recursive: true, force: true });
      clock += HOT_WORKTREE_GRACE_MS + 1_000;
      expect(
        (await listAutofixPrWatches(root)).watches.map((w) => w.pr),
      ).toEqual([7]);
      clock += HOT_WORKTREE_GRACE_MS + 1_000;
      expect(
        (await listAutofixPrWatches(root)).watches.map((w) => w.pr),
      ).toEqual([7]);

      const wtGitDir = join(root, '.git', 'worktrees', basename(prunableWt));
      mkdirSync(join(prunableWt, '.qwen', 'tmp'), { recursive: true });
      writeFileSync(join(prunableWt, '.git'), `gitdir: ${wtGitDir}\n`);
      writeState(
        join(prunableWt, '.qwen', 'tmp', 'autofix-pr-95-state.json'),
        watchState({
          prNumber: 95,
          branch: 'autofix-pr-95',
          worktreePath: prunableWt,
        }),
      );
      clock += 1_000;

      const res = await request(app)
        .post('/autofix-pr/watches')
        .send({ workspaces });
      expect(res.status).toBe(200);
      expect(
        res.body.clones[root].watches.map((w: { pr: number }) => w.pr),
      ).toEqual([7, 95]);
    }
  });

  it('preserves the original absolute TTL ceiling across incremental worktree updates', async () => {
    const t0 = Date.now();
    let clock = t0;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    const dormantAgeMs = HOT_WORKTREE_GRACE_MS + 60_000;
    const coldWt = addLinkedWorktree('ttl-cold', { ageMs: dormantAgeMs });

    await listAutofixPrWatches(root);

    // Trigger an incremental refresh near the end of the 300s TTL ceiling.
    clock = t0 + AUTOFIX_PR_WATCHES_CACHE_TTL_MS - 5_000;
    addLinkedWorktree('ttl-added');
    fsProbe.realpathCalls = [];
    await listAutofixPrWatches(root);
    expect(fsProbe.realpathCalls.filter((p) => p === coldWt)).toEqual([]);

    // Passing the original absolute ceiling forces a full cold scan (not a sliding TTL).
    clock = t0 + AUTOFIX_PR_WATCHES_CACHE_TTL_MS;
    fsProbe.realpathCalls = [];
    await listAutofixPrWatches(root);
    expect(fsProbe.realpathCalls.filter((p) => p === coldWt)).toHaveLength(1);
  });

  it('evicts the cached clone and refuses reuse if an added worktree is unobservable or primary swaps clones mid-refresh', async () => {
    const primaryPaths = autofixPrPaths(root, 7);
    mkdirSync(dirname(primaryPaths.statePath), { recursive: true });
    writeState(
      primaryPaths.statePath,
      watchState({ prNumber: 7, worktreePath: root }),
    );
    await listAutofixPrWatches(root);

    // 1. Added worktree with self-referential `.qwen/tmp` symlink (ELOOP) -> uncacheable & evicts stale entry.
    const badWt = addLinkedWorktree('bad-symlink');
    mkdirSync(join(badWt, '.qwen'), { recursive: true });
    const badTmp = join(badWt, '.qwen', 'tmp');
    symlinkSync(badTmp, badTmp);

    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    try {
      const firstAfterBad = await listAutofixPrWatches(root);
      expect(firstAfterBad.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // Next poll must NOT hit any stale cache entry.
      const secondAfterBad = await listAutofixPrWatches(root);
      expect(secondAfterBad.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(badTmp, { force: true });
      git(root, 'worktree', 'remove', '--force', badWt);
    }

    // 2. Re-warm cache, then swap primary's `.git` to another clone before incremental refresh.
    await listAutofixPrWatches(root);
    const otherClone = realpathSync(
      mkdtempSync(join(tmpdir(), 'autofix-scale-other-')),
    );
    extraDirs.push(otherClone);
    git(otherClone, 'init', '-q', '-b', 'main');
    git(otherClone, 'config', 'user.email', 't@example.com');
    git(otherClone, 'config', 'user.name', 't');
    git(otherClone, 'commit', '-q', '--allow-empty', '-m', 'other');

    const addedForSwap = addLinkedWorktree('swap-trigger');
    const dotGit = join(root, '.git');
    const heldGit = join(root, '.git-held-swap');
    const origParse = autofixPrState.parseWorktreePaths;
    let swapped = false;
    const restoreGit = () => {
      if (!swapped) return;
      rmSync(dotGit, { force: true });
      renameSync(heldGit, dotGit);
      swapped = false;
    };
    const swapSpy = vi
      .spyOn(autofixPrState, 'parseWorktreePaths')
      .mockImplementationOnce((raw) => {
        const parsed = origParse(raw);
        renameSync(dotGit, heldGit);
        writeFileSync(dotGit, `gitdir: ${join(otherClone, '.git')}\n`);
        swapped = true;
        return parsed;
      });
    const statusSpy = vi.spyOn(autofixPrStatus, 'runStatusAsync');
    try {
      await listAutofixPrWatches(root);
      // Must NOT silently reuse prevEntry when primary changed clone identity.
      expect(statusSpy).toHaveBeenCalledTimes(1);
    } finally {
      swapSpy.mockRestore();
      restoreGit();
      git(root, 'worktree', 'remove', '--force', addedForSwap);
    }
  });

  it('serves weak ETags and 304 Not Modified on GET routes while busting on watch edits, time-flag flips, and preserving trust/generation guards', async () => {
    const baseMs = Date.parse('2026-12-18T10:00:00.000Z');
    let clock = baseMs;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    const primaryPaths = autofixPrPaths(root, 7);
    mkdirSync(dirname(primaryPaths.statePath), { recursive: true });
    writeState(
      primaryPaths.statePath,
      watchState({ prNumber: 7, worktreePath: root }),
    );
    writeFileSync(primaryPaths.checkedPath, '');
    const checkedAt = new Date(baseMs - (4 * 60_000 - 3_000));
    utimesSync(primaryPaths.checkedPath, checkedAt, checkedAt);

    let trusted = true;
    const guard = createWorkspaceGenerationGuard();
    const app = express();
    registerAutofixPrWatchesRoutes(app, {
      boundWorkspace: root,
      isWorkspaceTrusted: () => trusted,
      captureGenerationAssertion: () => () => guard.assertOpen(),
    });
    registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', root, true, guard),
      ]),
    });

    // 1. Initial GET returns 200 with weak ETag and privacy read headers.
    const first = await request(app).get('/autofix-pr/watches');
    expect(first.status).toBe(200);
    const etag = first.headers['etag'] as string;
    expect(etag).toMatch(/^W\/"apw-[A-Za-z0-9_-]{27}"$/);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.headers['x-content-type-options']).toBe('nosniff');
    expect(first.body.watches[0]?.checkedRecently).toBe(true);

    // 2. Advancing `now` alone (no boolean flip) keeps the weak ETag stable and yields 304 on both GET routes.
    clock = baseMs + 1_000;
    const notModPrimary = await request(app)
      .get('/autofix-pr/watches')
      .set('If-None-Match', etag);
    expect(notModPrimary.status).toBe(304);
    expect(notModPrimary.headers['etag']).toBe(etag);
    expect(notModPrimary.text).toBe('');

    const notModQualified = await request(app)
      .get('/workspaces/primary/autofix-pr/watches')
      .set('If-None-Match', etag);
    expect(notModQualified.status).toBe(304);
    expect(notModQualified.headers['etag']).toBe(etag);

    // 3. When `checkedRecently` flips from true -> false, the weak ETag changes and returns 200.
    clock = baseMs + 5_000;
    const afterFlip = await request(app)
      .get('/workspaces/primary/autofix-pr/watches')
      .set('If-None-Match', etag);
    expect(afterFlip.status).toBe(200);
    expect(afterFlip.body.watches[0]?.checkedRecently).toBe(false);
    const flippedEtag = afterFlip.headers['etag'] as string;
    expect(flippedEtag).toMatch(/^W\/"apw-[A-Za-z0-9_-]{27}"$/);
    expect(flippedEtag).not.toBe(etag);

    // 4. Editing the watch file busts the new ETag immediately.
    writeState(
      primaryPaths.statePath,
      watchState({ prNumber: 7, worktreePath: root, pushCount: 9 }),
    );
    const afterEdit = await request(app)
      .get('/autofix-pr/watches')
      .set('If-None-Match', flippedEtag);
    expect(afterEdit.status).toBe(200);
    expect(afterEdit.body.watches[0]?.pushes).toBe(9);
    expect(afterEdit.headers['etag']).not.toBe(flippedEtag);

    // 5. Untrusted workspace and closed generation still fail closed even with `If-None-Match: *`.
    trusted = false;
    const untrustedRes = await request(app)
      .get('/autofix-pr/watches')
      .set('If-None-Match', '*');
    expect(untrustedRes.status).toBe(403);
    expect(String(untrustedRes.headers['etag'] ?? '')).not.toMatch(/^W\/"apw-/);

    trusted = true;
    guard.close();
    const closedRes = await request(app)
      .get('/workspaces/primary/autofix-pr/watches')
      .set('If-None-Match', '*');
    expect(closedRes.status).toBe(503);
    expect(String(closedRes.headers['etag'] ?? '')).not.toMatch(/^W\/"apw-/);
  });

  it('falls back to readdir when a watch lands in the racy tmp window with an unchanged coarse dir signature', async () => {
    const t0 = Date.now();
    let clock = t0;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    const wt = addLinkedWorktree('racy-sig', {
      ageMs: HOT_WORKTREE_GRACE_MS + 60_000,
      withTmp: true,
    });
    const tmp = join(wt, '.qwen', 'tmp');
    const racy = new Date(t0 - (RACY_TMP_DIR_WINDOW_MS - 1_000));
    utimesSync(tmp, racy, racy);

    expect((await listAutofixPrWatches(root)).watches).toEqual([]);

    // Coarse-granularity filesystem: adding a watch file bumps no stat field,
    // so only the racy-settling barrier can reject the signature fast path.
    const st = statSync(tmp);
    fsProbe.statOverrides.set(tmp, {
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
    });
    writeState(
      join(tmp, 'autofix-pr-63-state.json'),
      watchState({ prNumber: 63, branch: 'autofix-pr-63', worktreePath: wt }),
    );

    clock = t0 + 1_000;
    fsProbe.readdirCalls = [];
    const refreshed = await listAutofixPrWatches(root);
    expect(refreshed.watches.map((w) => w.pr)).toEqual([63]);
    expect(fsProbe.readdirCalls).toContain(tmp);
  });

  it('requested-cwd matcher keeps the isPathWithinOrEqual direction without per-pair relative', () => {
    const record = '/clone/wt-a';
    // (a) equal and (b) requested cwd nested inside the record root match.
    expect(createRequestedCwdMatcher([record])(record)).toBe(true);
    expect(createRequestedCwdMatcher(['/clone/wt-a/sub'])(record)).toBe(true);
    // (c) record root nested inside the requested cwd does NOT match (the
    // shipped direction is cwd-inside-record only); (d) unrelated and
    // prefix-sharing sibling cwds do not match either.
    expect(createRequestedCwdMatcher(['/clone'])(record)).toBe(false);
    expect(createRequestedCwdMatcher(['/elsewhere'])(record)).toBe(false);
    expect(createRequestedCwdMatcher(['/clone/wt-a2'])(record)).toBe(false);
    // Root ancestor, multi-cwd batches and the empty batch.
    expect(createRequestedCwdMatcher(['/clone/wt-a/sub'])('/')).toBe(true);
    expect(createRequestedCwdMatcher(['/x', '/clone/wt-a/sub'])(record)).toBe(
      true,
    );
    expect(createRequestedCwdMatcher([])(record)).toBe(false);
  });

  it('warm batch serves every member from the shared clone view without per-pair path.relative', async () => {
    const t0 = Date.now();
    let clock = t0;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    mkdirSync(join(root, '.qwen', 'tmp'), { recursive: true });
    writeState(
      join(root, '.qwen', 'tmp', 'autofix-pr-7-state.json'),
      watchState({ prNumber: 7, worktreePath: root }),
    );
    const dormantAgeMs = HOT_WORKTREE_GRACE_MS + 60_000;
    const coldWts = Array.from({ length: 12 }, (_, i) =>
      addLinkedWorktree(`warm-${i}`, { ageMs: dormantAgeMs }),
    );
    const app = express();
    app.use(express.json());
    const registry = createWorkspaceRegistry([
      makeRuntime('primary', root),
      ...coldWts.map((wt, i) => makeRuntime(`warm-${i}`, wt)),
    ]);
    registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
      workspaceRegistry: registry,
    });
    const members = ['primary', ...coldWts.map((_, i) => `warm-${i}`)];

    const first = await request(app)
      .post('/autofix-pr/watches')
      .send({ workspaces: members });
    expect(first.status).toBe(200);
    const firstPrs = first.body.clones[root].watches.map(
      (w: { pr: number }) => w.pr,
    );
    expect(firstPrs).toEqual([7]);

    // Warm poll inside the cold window with no filesystem change: every member
    // is served from the cached clone view, and containment is resolved via the
    // ancestor set rather than a path.relative per record x requested cwd.
    clock = t0 + 1_000;
    pathProbe.relativeCalls = [];
    const second = await request(app)
      .post('/autofix-pr/watches')
      .send({ workspaces: members });
    expect(second.status).toBe(200);
    expect(
      second.body.clones[root].watches.map((w: { pr: number }) => w.pr),
    ).toEqual(firstPrs);
    for (const ws of second.body.workspaces) {
      expect(ws.available).toBe(true);
      expect(ws.cloneKey).toBe(root);
    }
    const perPair = pathProbe.relativeCalls.filter(
      ([a, b]) => a.startsWith(root) && b.startsWith(root),
    );
    // O(N+R) ceiling, far below the O(N*R) per-pair fan-out it replaces.
    expect(perPair.length).toBeLessThanOrEqual(
      members.length + coldWts.length + 1,
    );
  });
});
