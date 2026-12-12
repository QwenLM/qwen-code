/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as autofixPrState from '../../commands/autofix-pr/state.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  WorkspaceGenerationClosedError,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { MAX_SELECTOR_CHARS } from '../workspace-route-runtime.js';
import {
  autofixPrPaths,
  MAX_PUSHES,
  readState,
  writeState,
  type AutofixPrState,
} from '../../commands/autofix-pr/state.js';
import * as autofixPrStatus from '../../commands/autofix-pr/status.js';
import {
  AUTOFIX_PR_WATCHES_CACHE_TTL_MS,
  clearAutofixPrWatchesCacheForTesting,
  listAutofixPrWatches,
  MAX_AUTOFIX_PR_WATCHES_BATCH_WORKSPACES,
  registerAutofixPrWatchesRoutes,
  registerWorkspaceQualifiedAutofixPrWatchesRoutes,
  resolveGitCommonDirAsync,
} from './autofix-pr-watches.js';

// `realpath` is a named import in the route, so only a module mock can observe
// it: record every call and pass through, leaving all other behavior intact.
const realpathProbe = vi.hoisted(() => ({ calls: [] as string[] }));
// Directory enumeration order and transient readdir/lstat disagreements are
// OS/filesystem properties, not something a local fixture can force. These
// seams inject them for one directory so tests can pin that the cache handles
// both without depending on host filesystem quirks.
const readdirOrderProbe = vi.hoisted(() => ({
  reverseFor: new Set<string>(),
  omitOnce: new Map<string, Set<string>>(),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    realpath: async (p: Parameters<typeof actual.realpath>[0]) => {
      realpathProbe.calls.push(String(p));
      return actual.realpath(p);
    },
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      const entries = await actual.readdir(...args);
      if (!Array.isArray(entries)) return entries;
      const key = String(args[0]);
      let next: unknown[] = entries;
      const omit = readdirOrderProbe.omitOnce.get(key);
      if (omit) {
        readdirOrderProbe.omitOnce.delete(key);
        next = next.filter((entry) => {
          const name =
            typeof entry === 'string'
              ? entry
              : typeof entry === 'object' && entry !== null && 'name' in entry
                ? String((entry as { name: unknown }).name)
                : '';
          return !omit.has(name);
        });
      }
      return readdirOrderProbe.reverseFor.has(key) ? [...next].reverse() : next;
    },
  };
});

const HEAD = 'a'.repeat(40);

function runtime(
  workspaceId: string,
  workspaceCwd: string,
  trusted: boolean,
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

describe('autofix-pr watch routes', () => {
  let root: string;
  let paths: ReturnType<typeof autofixPrPaths>;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  const watchState = (patch: Partial<AutofixPrState> = {}): AutofixPrState => ({
    version: 1,
    sessionId: 'session-a',
    host: 'github.com',
    owner: 'o',
    repo: 'r',
    prNumber: 7,
    remote: 'origin',
    pushTarget: 'origin',
    headRefName: 'feat',
    baseRefName: 'main',
    branch: paths.branch,
    worktreePath: paths.worktreePath,
    viewer: 'me',
    prAuthor: 'me',
    lastKnownHeadSha: HEAD,
    pushedShas: [],
    handledCommentIds: [],
    postedCommentIds: [],
    pushCount: 2,
    needsHuman: [
      { sha: HEAD, at: '2026-10-26T10:00:00.000Z', text: 'Pick a name' },
    ],
    watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
    ...patch,
  });

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-watches-')));
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@example.com');
    git(root, 'config', 'user.name', 't');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'base');
    paths = autofixPrPaths(root, 7);
    mkdirSync(dirname(paths.statePath), { recursive: true });
    writeState(paths.statePath, watchState());
  });

  afterEach(() => {
    clearAutofixPrWatchesCacheForTesting();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('projects only bounded activity, even from a tampered state', async () => {
    expect((await listAutofixPrWatches(root)).watches[0]).not.toHaveProperty(
      'activity',
    );
    const at = '2026-12-12T01:02:03.000Z';
    const fix = { kind: 'failed', at };
    const event = { kind: 'review', at };
    writeFileSync(
      paths.statePath,
      JSON.stringify({
        ...watchState(),
        activity: {
          events: [
            ...Array(15).fill({ ...event, body: 'secret' }),
            null,
            { kind: 'secret', at },
            { kind: 'review', at: 'private' },
            { ...fix, report: 'secret' },
          ],
          lastFix: { ...fix, error: 'private' },
        },
      }),
    );
    const view = await listAutofixPrWatches(root);
    expect(view.watches[0].activity).toEqual({
      events: [...Array(8).fill(event), fix],
      lastFix: fix,
    });
  });

  it('lists the watches of the clone from its files, as status does', async () => {
    // Work `status` would report, which the daemon does not look for.
    git(root, 'worktree', 'add', '-q', '-b', paths.branch, paths.worktreePath);
    writeFileSync(join(paths.worktreePath, 'wip.txt'), 'wip');
    writeFileSync(paths.checkedPath, '');
    writeFileSync(
      paths.fixPath,
      JSON.stringify({
        version: 1,
        attempt: '0123456789ab',
        task: 'feedc0ffee12',
        head: HEAD,
        startedAt: new Date().toISOString(),
      }),
    );
    const view = await listAutofixPrWatches(root);
    expect(view).toMatchObject({
      v: 1,
      available: true,
      now: expect.any(String),
      watches: [
        {
          pr: 7,
          repo: 'o/r',
          url: 'https://github.com/o/r/pull/7',
          pushes: 2,
          maxPushes: MAX_PUSHES,
          session: 'session-a',
          lastCheck: expect.any(String),
          needsHuman: [
            { sha: HEAD, at: '2026-10-26T10:00:00.000Z', text: 'Pick a name' },
          ],
          watch: { every: 2, task: 'feedc0ffee12' },
          fix: { attempt: '0123456789ab', fresh: true },
        },
      ],
    });
    expect(view.root).toBe(root);
    // No daemon session is the session it would name, and what only git
    // tells is not asked for.
    for (const key of [
      'thisSession',
      'worktreePath',
      'gitTrusted',
      'worktreeWork',
      'pushTarget',
    ]) {
      expect(view.watches[0]).not.toHaveProperty(key);
    }
    expect(view).not.toHaveProperty('unreadable');
  });

  it('forwards cleanup-saved lastWatch alongside watch: null and ended on ended watches', async () => {
    writeState(paths.statePath, {
      ...readState(paths.statePath)!,
      watch: undefined,
      ended: { at: '2026-12-06T00:00:00.000Z', reason: 'branch held' },
      lastWatch: {
        every: 10,
        reply: false,
        resolve: false,
        instructions: 'keep the API',
      },
    });
    const view = await listAutofixPrWatches(root);
    expect(view.available).toBe(true);
    expect(view.watches[0]).toMatchObject({
      pr: 7,
      watch: null,
      ended: { at: '2026-12-06T00:00:00.000Z', reason: 'branch held' },
      lastWatch: {
        every: 10,
        reply: false,
        resolve: false,
        instructions: 'keep the API',
      },
    });
  });

  it("finds the clone's watches from a linked worktree and a subdirectory, whatever GIT_DIR says", async () => {
    const linked = join(root, '..', `${root.split('/').at(-1)}-linked`);
    git(root, 'worktree', 'add', '-q', '-b', 'other', linked);
    const sub = join(root, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-gd-')));
    git(elsewhere, 'init', '-q');
    vi.stubEnv('GIT_DIR', join(elsewhere, '.git'));
    try {
      for (const cwd of [linked, sub]) {
        const view = await listAutofixPrWatches(cwd);
        expect(view.watches.map((watch) => watch.pr)).toEqual([7]);
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(linked, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('lists a watch rooted in a linked worktree from the main workspace', async () => {
    // A daemon session in a linked worktree roots its watch there; the clone
    // listing scans every worktree, so the main workspace still lists it.
    rmSync(paths.statePath, { force: true });
    const linked = join(root, '..', `${root.split('/').at(-1)}-linked`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    try {
      const linkedPaths = autofixPrPaths(linked, 7);
      mkdirSync(dirname(linkedPaths.statePath), { recursive: true });
      writeState(
        linkedPaths.statePath,
        watchState({
          branch: linkedPaths.branch,
          worktreePath: linkedPaths.worktreePath,
        }),
      );
      const view = await listAutofixPrWatches(root);
      expect(view.available).toBe(true);
      expect(view.root).toBe(root);
      expect(view.watches.map((watch) => watch.pr)).toEqual([7]);
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'runs no git command but the one that finds the clone',
    async () => {
      // Work `status` would look for in the worktree, and a gitfile it would
      // check with git.
      git(
        root,
        'worktree',
        'add',
        '-q',
        '-b',
        paths.branch,
        paths.worktreePath,
      );
      writeFileSync(join(paths.worktreePath, 'wip.txt'), 'wip');
      const shim = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-shim-')));
      const log = join(shim, 'calls.log');
      const real = execFileSync('sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
      }).trim();
      writeFileSync(
        join(shim, 'git'),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`,
        { mode: 0o755 },
      );
      vi.stubEnv('PATH', `${shim}:${process.env['PATH'] ?? ''}`);
      try {
        const view = await listAutofixPrWatches(root);
        expect(view.watches.map((watch) => watch.pr)).toEqual([7]);
        const calls = readFileSync(log, 'utf8').trim().split('\n');
        expect(calls).toEqual([`-C ${root} worktree list --porcelain -z`]);
      } finally {
        vi.unstubAllEnvs();
        rmSync(shim, { recursive: true, force: true });
      }
    },
  );

  it('holds no watch outside a git repository, and changes no file it reads', async () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-plain-')));
    try {
      expect(await listAutofixPrWatches(plain)).toEqual({
        v: 1,
        available: false,
        watches: [],
      });
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
    writeFileSync(paths.checkedPath, '');
    const old = new Date('2026-10-01T00:00:00.000Z');
    utimesSync(paths.checkedPath, old, old);
    await listAutofixPrWatches(root);
    expect(statSync(paths.checkedPath).mtimeMs).toBe(old.getTime());
  });

  it('names a state file it cannot read, beside the watches it can', async () => {
    const other = autofixPrPaths(root, 9);
    writeFileSync(other.statePath, '{');
    const view = await listAutofixPrWatches(root);
    expect(view.watches.map((watch) => watch.pr)).toEqual([7]);
    expect(view.unreadable).toEqual([
      { pr: 9, error: expect.stringMatching(/cleanup 9 --force/) },
    ]);
  });

  it('serves the primary workspace only while it is trusted', async () => {
    let trusted = true;
    const app = express();
    registerAutofixPrWatchesRoutes(app, {
      boundWorkspace: root,
      isWorkspaceTrusted: () => trusted,
    });
    const ok = await request(app).get('/autofix-pr/watches');
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toMatch(/no-store/);
    expect(ok.body.watches.map((watch: { pr: number }) => watch.pr)).toEqual([
      7,
    ]);
    trusted = false;
    const refused = await request(app).get('/autofix-pr/watches');
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('untrusted_workspace');
  });

  it('serves a registered workspace only when it is trusted', async () => {
    const app = express();
    registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        runtime('primary', root, true),
        runtime('second', join(root, 'src'), false),
      ]),
    });
    const ok = await request(app).get('/workspaces/primary/autofix-pr/watches');
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ available: true, watches: [{ pr: 7 }] });
    const refused = await request(app).get(
      '/workspaces/second/autofix-pr/watches',
    );
    expect(refused.status).toBe(403);
    const unknown = await request(app).get(
      '/workspaces/nowhere/autofix-pr/watches',
    );
    // Refused before anything is read, as every qualified route refuses it.
    expect(unknown.status).toBeGreaterThanOrEqual(400);
    expect(unknown.body).not.toHaveProperty('watches');
  });

  it('lists nothing for a workspace removed or replaced while git was asked', async () => {
    // Open as the request starts, closed by the time git answers.
    let calls = 0;
    const closesDuringGit = () => {
      calls += 1;
      if (calls > 1) throw new WorkspaceGenerationClosedError();
    };
    await expect(listAutofixPrWatches(root, closesDuringGit)).rejects.toThrow(
      WorkspaceGenerationClosedError,
    );

    const primary = express();
    calls = 0;
    registerAutofixPrWatchesRoutes(primary, {
      boundWorkspace: root,
      captureGenerationAssertion: () => closesDuringGit,
    });
    const fromPrimary = await request(primary).get('/autofix-pr/watches');
    expect(fromPrimary.status).toBe(503);
    expect(fromPrimary.body.code).toBe('workspace_runtime_unavailable');
    expect(fromPrimary.body).not.toHaveProperty('watches');

    const closed = createWorkspaceGenerationGuard();
    closed.close();
    const qualified = express();
    registerWorkspaceQualifiedAutofixPrWatchesRoutes(qualified, {
      workspaceRegistry: createWorkspaceRegistry([
        { ...runtime('primary', root, true), generationGuard: closed },
      ]),
    });
    const fromQualified = await request(qualified).get(
      '/workspaces/primary/autofix-pr/watches',
    );
    expect(fromQualified.status).toBe(503);
    expect(fromQualified.body).not.toHaveProperty('watches');
  });

  it('redacts sibling worktree paths from the unreadable errors', async () => {
    const linked = join(root, '..', `${root.split('/').at(-1)}-linked`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    try {
      const linkedPaths = autofixPrPaths(linked, 9);
      mkdirSync(dirname(linkedPaths.statePath), { recursive: true });
      // The filename says PR 9 but the state says PR 7: unreadable.
      writeState(linkedPaths.statePath, watchState());
      const view = await listAutofixPrWatches(root);
      expect(view.unreadable?.some((u) => u.pr === 9)).toBe(true);
      const json = JSON.stringify(view);
      expect(json).not.toContain(linked);
      expect(json).not.toContain('autofix-pr-9-state.json');
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it('isolates generation closure across concurrent callers sharing a clone scan', async () => {
    const linked = join(root, '..', `${root.split('/').at(-1)}-linked`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    try {
      let calls = 0;
      const closesAfterScan = () => {
        calls += 1;
        // Open before and after git, closed right after the scan settles.
        if (calls >= 3) throw new WorkspaceGenerationClosedError();
      };
      const [closedResult, healthyResult] = await Promise.allSettled([
        listAutofixPrWatches(root, closesAfterScan),
        listAutofixPrWatches(linked),
      ]);
      expect(closedResult.status).toBe('rejected');
      expect(
        closedResult.status === 'rejected' && closedResult.reason,
      ).toBeInstanceOf(WorkspaceGenerationClosedError);
      expect(healthyResult.status).toBe('fulfilled');
      if (healthyResult.status === 'fulfilled') {
        expect(healthyResult.value.watches.map((w) => w.pr)).toEqual([7]);
      }
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it('coalesces concurrent watch scans for two worktrees of the same clone into one scan', async () => {
    const linked = join(root, '..', `${root.split('/').at(-1)}-coalesce`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    const originalVouch = autofixPrState.vouchedScanRootsAsync;
    const originalParse = autofixPrState.parseWorktreePaths;
    let releaseFirstScan!: () => void;
    let firstScanStarted!: () => void;
    let secondParseReached!: () => void;
    let parseCalls = 0;
    const startedPromise = new Promise<void>((resolve) => {
      firstScanStarted = resolve;
    });
    const gatePromise = new Promise<void>((resolve) => {
      releaseFirstScan = resolve;
    });
    const secondParsedPromise = new Promise<void>((resolve) => {
      secondParseReached = resolve;
    });
    const parseSpy = vi
      .spyOn(autofixPrState, 'parseWorktreePaths')
      .mockImplementation((raw) => {
        const res = originalParse(raw);
        parseCalls += 1;
        if (parseCalls === 2) secondParseReached();
        return res;
      });
    const vouchSpy = vi
      .spyOn(autofixPrState, 'vouchedScanRootsAsync')
      .mockImplementation(async (roots) => {
        firstScanStarted();
        await gatePromise;
        return originalVouch(roots);
      });
    const syncVouchSpy = vi.spyOn(autofixPrState, 'vouchedScanRoots');
    try {
      const firstCall = listAutofixPrWatches(root);
      await startedPromise;
      const secondCall = listAutofixPrWatches(linked);
      // Deterministic barrier: wait until the second caller finishes `git worktree list`
      // and flushes microtasks into `coalesceCloneScan` before releasing the scan.
      await secondParsedPromise;
      await Promise.resolve();
      await Promise.resolve();
      releaseFirstScan();
      const [firstView, secondView] = await Promise.all([
        firstCall,
        secondCall,
      ]);
      expect(vouchSpy).toHaveBeenCalledTimes(1);
      // R2-4: daemon path passes preVouched: true and never re-runs sync vouching.
      expect(syncVouchSpy).not.toHaveBeenCalled();
      expect(firstView.watches.map((w) => w.pr)).toEqual([7]);
      expect(secondView.watches.map((w) => w.pr)).toEqual([7]);

      // Post-settlement eviction: a subsequent call after settlement starts a
      // fresh scan and observes a newly written watch file on disk.
      const linkedTmp = join(linked, '.qwen', 'tmp');
      mkdirSync(linkedTmp, { recursive: true });
      writeFileSync(
        join(linkedTmp, 'autofix-pr-19-state.json'),
        JSON.stringify(
          watchState({
            prNumber: 19,
            worktreePath: linked,
            branch: 'autofix-pr-19',
          }),
        ),
      );
      const thirdView = await listAutofixPrWatches(root);
      expect(vouchSpy).toHaveBeenCalledTimes(2);
      expect(syncVouchSpy).not.toHaveBeenCalled();
      expect(thirdView.watches.map((w) => w.pr)).toEqual([7, 19]);
    } finally {
      parseSpy.mockRestore();
      vouchSpy.mockRestore();
      syncVouchSpy.mockRestore();
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it('evicts a rejected shared scan for retry and enforces post-await generation closure on joiners', async () => {
    const linked = join(root, '..', `${root.split('/').at(-1)}-reject-joiner`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    const originalVouch = autofixPrState.vouchedScanRootsAsync;
    const originalParse = autofixPrState.parseWorktreePaths;

    let parseCalls = 0;
    let notifyParseAt = 0;
    let onParseTarget: (() => void) | null = null;
    const waitForParseCall = (target: number) =>
      new Promise<void>((resolve) => {
        if (parseCalls >= target) {
          resolve();
          return;
        }
        notifyParseAt = target;
        onParseTarget = resolve;
      });
    const parseSpy = vi
      .spyOn(autofixPrState, 'parseWorktreePaths')
      .mockImplementation((raw) => {
        const res = originalParse(raw);
        parseCalls += 1;
        if (onParseTarget && parseCalls >= notifyParseAt) {
          const cb = onParseTarget;
          onParseTarget = null;
          cb();
        }
        return res;
      });

    let vouchCall = 0;
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((r) => {
      firstStarted = r;
    });
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let releaseThird!: () => void;
    let thirdStarted!: () => void;
    const thirdStartedPromise = new Promise<void>((r) => {
      thirdStarted = r;
    });
    const thirdGate = new Promise<void>((r) => {
      releaseThird = r;
    });

    const vouchSpy = vi
      .spyOn(autofixPrState, 'vouchedScanRootsAsync')
      .mockImplementation(async (roots) => {
        vouchCall += 1;
        if (vouchCall === 1) {
          firstStarted();
          await firstGate;
          throw new Error('simulated-shared-scan-failure');
        }
        if (vouchCall === 3) {
          thirdStarted();
          await thirdGate;
        }
        return originalVouch(roots);
      });

    try {
      // (1) Both coalesced callers receive the shared rejection, and `.finally`
      // evicts the failed entry so the next poll retries fresh and succeeds.
      const r1 = listAutofixPrWatches(root);
      await firstStartedPromise;
      const waitSecondParse = waitForParseCall(2);
      const r2 = listAutofixPrWatches(linked);
      await waitSecondParse;
      await Promise.resolve();
      await Promise.resolve();
      releaseFirst();
      const [res1, res2] = await Promise.allSettled([r1, r2]);
      expect(res1.status).toBe('rejected');
      expect(res2.status).toBe('rejected');
      expect(String(res1.status === 'rejected' && res1.reason)).toContain(
        'simulated-shared-scan-failure',
      );
      expect(String(res2.status === 'rejected' && res2.reason)).toContain(
        'simulated-shared-scan-failure',
      );
      expect(vouchSpy).toHaveBeenCalledTimes(1);

      const retried = await listAutofixPrWatches(root);
      expect(vouchSpy).toHaveBeenCalledTimes(2);
      expect(retried.watches.map((w) => w.pr)).toEqual([7]);

      // (2) A joiner whose workspace generation closes during the shared scan
      // rejects via post-await `assertGenerationOpen`, while the owner succeeds.
      clearAutofixPrWatchesCacheForTesting();
      const ownerCall = listAutofixPrWatches(root);
      await thirdStartedPromise;
      let joinerChecks = 0;
      const joinerGuard = () => {
        joinerChecks += 1;
        if (joinerChecks >= 3) throw new WorkspaceGenerationClosedError();
      };
      const waitFifthParse = waitForParseCall(5);
      const joinerCall = listAutofixPrWatches(linked, joinerGuard);
      await waitFifthParse;
      await Promise.resolve();
      await Promise.resolve();
      releaseThird();
      const [ownerRes, joinerRes] = await Promise.allSettled([
        ownerCall,
        joinerCall,
      ]);
      expect(vouchSpy).toHaveBeenCalledTimes(3);
      expect(ownerRes.status).toBe('fulfilled');
      if (ownerRes.status === 'fulfilled') {
        expect(ownerRes.value.watches.map((w) => w.pr)).toEqual([7]);
      }
      expect(joinerRes.status).toBe('rejected');
      expect(
        joinerRes.status === 'rejected' && joinerRes.reason,
      ).toBeInstanceOf(WorkspaceGenerationClosedError);
    } finally {
      parseSpy.mockRestore();
      vouchSpy.mockRestore();
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it('resolves the same git common dir for main checkout, subdirectory, linked worktree, and relative submodule pointer', async () => {
    const linked = join(dirname(root), `${basename(root)}-common-dir`);
    const sub = join(root, 'nested', 'dir');
    const plain = mkdtempSync(join(tmpdir(), 'autofix-nogit-'));
    // Relative gitdir pointer (git submodule shape) with workspace nested one
    // level under the submodule root so resolve(dir, rawGitDir) != resolve(cwd, rawGitDir).
    const submodRoot = join(dirname(root), `${basename(root)}-submod`);
    const submodNested = join(submodRoot, 'pkg');
    mkdirSync(sub, { recursive: true });
    mkdirSync(submodNested, { recursive: true });
    writeFileSync(
      join(submodRoot, '.git'),
      `gitdir: ../${basename(root)}/.git\n`,
    );
    git(root, 'worktree', 'add', '--detach', linked);
    try {
      const [mainRes, subRes, linkedRes, submodRes, plainRes] =
        await Promise.all([
          resolveGitCommonDirAsync(root),
          resolveGitCommonDirAsync(sub),
          resolveGitCommonDirAsync(linked),
          resolveGitCommonDirAsync(submodNested),
          resolveGitCommonDirAsync(plain),
        ]);
      expect(mainRes?.commonDir).toBeDefined();
      expect(subRes?.commonDir).toBe(mainRes?.commonDir);
      expect(linkedRes?.commonDir).toBe(mainRes?.commonDir);
      expect(submodRes?.commonDir).toBe(mainRes?.commonDir);
      expect(plainRes?.commonDir).toBeUndefined();
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
      rmSync(submodRoot, { recursive: true, force: true });
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('POST /autofix-pr/watches merges workspaces sharing a git clone into one git call and one scan', async () => {
    const linked = join(dirname(root), `${basename(root)}-batch-shared`);
    const untrustedLinked = join(
      dirname(root),
      `${basename(root)}-batch-untrusted`,
    );
    const sub = join(root, 'src');
    const secondRepo = mkdtempSync(join(tmpdir(), 'autofix-second-repo-'));
    const plainDir = mkdtempSync(join(tmpdir(), 'autofix-batch-nogit-'));
    mkdirSync(sub, { recursive: true });
    git(root, 'worktree', 'add', '--detach', linked);
    git(root, 'worktree', 'add', '--detach', untrustedLinked);
    git(secondRepo, 'init', '-b', 'main');
    git(secondRepo, 'config', 'user.email', 'test@example.com');
    git(secondRepo, 'config', 'user.name', 'Test');
    git(secondRepo, 'commit', '--allow-empty', '-m', 'init');
    const secondPaths = autofixPrPaths(secondRepo, 42);
    mkdirSync(dirname(secondPaths.statePath), { recursive: true });
    writeState(
      secondPaths.statePath,
      watchState({
        prNumber: 42,
        branch: secondPaths.branch,
        worktreePath: secondPaths.worktreePath,
      }),
    );

    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    const vouchSpy = vi.spyOn(autofixPrState, 'vouchedScanRootsAsync');
    try {
      const app = express();
      app.use(express.json());
      registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
        workspaceRegistry: createWorkspaceRegistry([
          runtime('primary', root, true),
          runtime('linked', linked, true),
          runtime('subdir', sub, true),
          runtime('second', secondRepo, true),
          runtime('nogit', plainDir, true),
          runtime('untrusted', untrustedLinked, false),
        ]),
      });

      const res = await request(app)
        .post('/autofix-pr/watches')
        .send({
          workspaces: [
            'primary',
            'linked',
            'subdir',
            'second',
            'nogit',
            'untrusted',
            'missing',
          ],
        });

      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toMatch(/no-store/);
      expect(res.body.v).toBe(1);

      // Shared clone (primary + linked + subdir) ran git worktree list and
      // vouchedScanRootsAsync only ONCE; secondRepo ran ONCE -> 2 total.
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect(vouchSpy).toHaveBeenCalledTimes(2);

      const cloneKeys = Object.keys(res.body.clones);
      expect(cloneKeys).toHaveLength(2);
      const realRoot = realpathSync(root);
      const realSecond = realpathSync(secondRepo);
      expect(
        res.body.clones[realRoot]?.watches.map((w: { pr: number }) => w.pr),
      ).toEqual([7]);
      expect(
        res.body.clones[realSecond]?.watches.map((w: { pr: number }) => w.pr),
      ).toEqual([42]);

      expect(res.body.workspaces).toEqual([
        {
          workspace: 'primary',
          workspaceId: 'primary',
          cwd: root,
          available: true,
          cloneKey: realRoot,
        },
        {
          workspace: 'linked',
          workspaceId: 'linked',
          cwd: linked,
          available: true,
          cloneKey: realRoot,
        },
        {
          workspace: 'subdir',
          workspaceId: 'subdir',
          cwd: sub,
          available: true,
          cloneKey: realRoot,
        },
        {
          workspace: 'second',
          workspaceId: 'second',
          cwd: secondRepo,
          available: true,
          cloneKey: realSecond,
        },
        {
          workspace: 'nogit',
          workspaceId: 'nogit',
          cwd: plainDir,
          available: false,
        },
        {
          workspace: 'untrusted',
          workspaceId: 'untrusted',
          cwd: untrustedLinked,
          error: {
            code: 'untrusted_workspace',
            message: 'Workspace is not trusted.',
            status: 403,
          },
        },
        {
          workspace: 'missing',
          error: {
            code: 'workspace_not_found',
            message: 'Workspace is not registered with this daemon.',
            status: 404,
          },
        },
      ]);
    } finally {
      parseSpy.mockRestore();
      vouchSpy.mockRestore();
      git(root, 'worktree', 'remove', '--force', linked);
      git(root, 'worktree', 'remove', '--force', untrustedLinked);
      rmSync(linked, { recursive: true, force: true });
      rmSync(untrustedLinked, { recursive: true, force: true });
      rmSync(secondRepo, { recursive: true, force: true });
      rmSync(plainDir, { recursive: true, force: true });
    }
  });

  it('POST /autofix-pr/watches verifies worktree membership before sharing a clone scan across workspaces', async () => {
    const linked = join(dirname(root), `${basename(root)}-real`);
    const spoofed = mkdtempSync(join(tmpdir(), 'autofix-spoofed-'));
    git(root, 'worktree', 'add', '--detach', linked);
    // Point spoofed/.git at root's genuine worktree admin dir so commonDir
    // resolves to root/.git, even though git does not list `spoofed`.
    const realDotGit = readFileSync(join(linked, '.git'), 'utf8');
    writeFileSync(join(spoofed, '.git'), realDotGit);

    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    try {
      const app = express();
      app.use(express.json());
      registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
        workspaceRegistry: createWorkspaceRegistry([
          runtime('primary', root, true),
          runtime('spoofed', spoofed, true),
        ]),
      });

      const res = await request(app)
        .post('/autofix-pr/watches')
        .send({ workspaces: ['primary', 'spoofed'] });
      expect(res.status).toBe(200);
      expect(res.body.workspaces[0]).toMatchObject({
        workspace: 'primary',
        available: true,
        cloneKey: realpathSync(root),
      });
      // `spoofed` is not inside any worktree reported by `git worktree list`,
      // so it must not silently piggyback on primary's grouped scan and must
      // fall back to its own `listAutofixPrWatches` call (2 parse calls total).
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect(res.body.workspaces[1].workspace).toBe('spoofed');
    } finally {
      parseSpy.mockRestore();
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
      rmSync(spoofed, { recursive: true, force: true });
    }
  });

  it('POST /autofix-pr/watches fails closed per member when a runtime closes mid-flight and validates body shape', async () => {
    const linked = join(dirname(root), `${basename(root)}-midflight`);
    git(root, 'worktree', 'add', '--detach', linked);
    const openGuard = createWorkspaceGenerationGuard();
    const closingGuard = createWorkspaceGenerationGuard();
    const originalVouch = autofixPrState.vouchedScanRootsAsync;
    const vouchSpy = vi
      .spyOn(autofixPrState, 'vouchedScanRootsAsync')
      .mockImplementation(async (roots) => {
        closingGuard.close();
        return originalVouch(roots);
      });

    try {
      const app = express();
      app.use(express.json());
      registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
        workspaceRegistry: createWorkspaceRegistry([
          { ...runtime('primary', root, true), generationGuard: openGuard },
          {
            ...runtime('closing', linked, true),
            generationGuard: closingGuard,
          },
        ]),
      });

      // Invalid payloads → 400
      const badEmpty = await request(app)
        .post('/autofix-pr/watches')
        .send({ workspaces: [] });
      expect(badEmpty.status).toBe(400);
      expect(badEmpty.body.code).toBe(
        'invalid_autofix_pr_watches_batch_request',
      );

      expect(MAX_AUTOFIX_PR_WATCHES_BATCH_WORKSPACES).toBe(100);
      const exactLimit = await request(app)
        .post('/autofix-pr/watches')
        .send({
          workspaces: Array.from({ length: 100 }, () => 'primary'),
        });
      expect(exactLimit.status).toBe(200);
      expect(exactLimit.body.workspaces).toHaveLength(100);
      expect(Object.keys(exactLimit.body.clones)).toHaveLength(1);

      const badOverLimit = await request(app)
        .post('/autofix-pr/watches')
        .send({
          workspaces: Array.from({ length: 101 }, (_, i) => `ws-${i}`),
        });
      expect(badOverLimit.status).toBe(400);

      // Unknown top-level field (.strict()) and over-long selector
      // (MAX_SELECTOR_CHARS) are rejected with 400.
      const badExtraField = await request(app)
        .post('/autofix-pr/watches')
        .send({ workspaces: ['primary'], extra: true });
      expect(badExtraField.status).toBe(400);
      expect(badExtraField.body.code).toBe(
        'invalid_autofix_pr_watches_batch_request',
      );

      const badLongSelector = await request(app)
        .post('/autofix-pr/watches')
        .send({ workspaces: ['a'.repeat(MAX_SELECTOR_CHARS + 1)] });
      expect(badLongSelector.status).toBe(400);
      expect(badLongSelector.body.code).toBe(
        'invalid_autofix_pr_watches_batch_request',
      );

      // Closing sibling gets 503 while open sibling still succeeds.
      const res = await request(app)
        .post('/autofix-pr/watches')
        .send({ workspaces: ['primary', 'closing'] });
      expect(res.status).toBe(200);
      expect(res.body.workspaces[0]).toMatchObject({
        workspace: 'primary',
        available: true,
        cloneKey: realpathSync(root),
      });
      expect(res.body.workspaces[1]).toEqual({
        workspace: 'closing',
        workspaceId: 'closing',
        cwd: linked,
        error: {
          code: 'workspace_runtime_unavailable',
          message: 'Workspace runtime is not active.',
          status: 503,
        },
      });

      // If every member of a clone closes mid-flight, the clone is omitted.
      clearAutofixPrWatchesCacheForTesting();
      const allClosingGuard = createWorkspaceGenerationGuard();
      vouchSpy.mockImplementationOnce(async (roots) => {
        allClosingGuard.close();
        return originalVouch(roots);
      });
      const app2 = express();
      app2.use(express.json());
      registerWorkspaceQualifiedAutofixPrWatchesRoutes(app2, {
        workspaceRegistry: createWorkspaceRegistry([
          {
            ...runtime('primary', root, true),
            generationGuard: allClosingGuard,
          },
        ]),
      });
      const res2 = await request(app2)
        .post('/autofix-pr/watches')
        .send({ workspaces: ['primary'] });
      expect(res2.status).toBe(200);
      expect(res2.body.clones).toEqual({});
      expect(res2.body.workspaces[0]).toMatchObject({
        workspace: 'primary',
        error: { code: 'workspace_runtime_unavailable', status: 503 },
      });
    } finally {
      vouchSpy.mockRestore();
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it('rejects symlinked or oversized .git pointers in resolveGitCommonDirAsync and isolates bare repos nested inside an outer worktree', async () => {
    const linked = join(dirname(root), `${basename(root)}-hardening`);
    const symDotGitDir = mkdtempSync(join(tmpdir(), 'autofix-sym-dotgit-'));
    const symCommonDir = mkdtempSync(join(tmpdir(), 'autofix-sym-commondir-'));
    const fakeAdmin = join(symCommonDir, 'admin');
    const oversizedDir = mkdtempSync(join(tmpdir(), 'autofix-oversized-'));
    const outerSubdir = join(root, 'src-outer');
    const nestedBareRepo = join(root, 'mirror.git');
    mkdirSync(fakeAdmin, { recursive: true });
    mkdirSync(outerSubdir, { recursive: true });
    mkdirSync(nestedBareRepo, { recursive: true });
    git(root, 'worktree', 'add', '--detach', linked);
    git(nestedBareRepo, 'init', '--bare');
    const barePaths = autofixPrPaths(nestedBareRepo, 11);
    mkdirSync(dirname(barePaths.statePath), { recursive: true });
    writeState(
      barePaths.statePath,
      watchState({
        prNumber: 11,
        branch: barePaths.branch,
        worktreePath: barePaths.worktreePath,
      }),
    );

    try {
      // Symlinked .git file → refused (commonDir undefined).
      symlinkSync(join(linked, '.git'), join(symDotGitDir, '.git'));
      const symDotGitRes = await resolveGitCommonDirAsync(symDotGitDir);
      expect(symDotGitRes?.commonDir).toBeUndefined();

      // Regular .git pointer targeting an admin dir whose commondir is a
      // symlink → refused by O_NOFOLLOW (commonDir undefined).
      symlinkSync(join(root, '.git'), join(fakeAdmin, 'commondir'));
      writeFileSync(join(symCommonDir, '.git'), `gitdir: ${fakeAdmin}\n`);
      const symCommonRes = await resolveGitCommonDirAsync(symCommonDir);
      expect(symCommonRes?.commonDir).toBeUndefined();

      // Oversized (>4 KiB) .git pointer → refused (commonDir undefined).
      writeFileSync(
        join(oversizedDir, '.git'),
        `gitdir: ${join(root, '.git')}${' '.repeat(4200)}\n`,
      );
      const oversizedRes = await resolveGitCommonDirAsync(oversizedDir);
      expect(oversizedRes?.commonDir).toBeUndefined();

      // Nested bare repo resolves to ITSELF, never walking up into outer `root/.git`.
      const bareRes = await resolveGitCommonDirAsync(nestedBareRepo);
      const realBare = realpathSync(nestedBareRepo);
      const realRoot = realpathSync(root);
      expect(bareRes?.commonDir).toBe(realBare);

      const app = express();
      app.use(express.json());
      registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
        workspaceRegistry: createWorkspaceRegistry([
          runtime('primary', outerSubdir, true),
          runtime('bare', nestedBareRepo, true),
          runtime('oversized', oversizedDir, true),
        ]),
      });

      // Both orders (`primary` first and `bare` first) must keep the nested
      // bare clone separate from the outer repo and return each clone's watches.
      for (const order of [
        ['primary', 'bare', 'oversized'],
        ['bare', 'primary', 'oversized'],
      ]) {
        const res = await request(app)
          .post('/autofix-pr/watches')
          .send({ workspaces: order });
        expect(res.status).toBe(200);
        expect(Object.keys(res.body.clones).sort()).toEqual(
          [realBare, realRoot].sort(),
        );
        expect(
          res.body.clones[realRoot]?.watches.map((w: { pr: number }) => w.pr),
        ).toEqual([7]);
        expect(
          res.body.clones[realBare]?.watches.map((w: { pr: number }) => w.pr),
        ).toEqual([11]);
        const byWs = new Map<string, Record<string, unknown>>(
          res.body.workspaces.map((w: Record<string, unknown>) => [
            String(w['workspace']),
            w,
          ]),
        );
        expect(byWs.get('primary')).toMatchObject({
          available: true,
          cloneKey: realRoot,
        });
        expect(byWs.get('bare')).toMatchObject({
          available: true,
          cloneKey: realBare,
        });
        expect(byWs.get('oversized')).toMatchObject({
          available: false,
        });
      }
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
      rmSync(symDotGitDir, { recursive: true, force: true });
      rmSync(symCommonDir, { recursive: true, force: true });
      rmSync(oversizedDir, { recursive: true, force: true });
      rmSync(nestedBareRepo, { recursive: true, force: true });
      rmSync(outerSubdir, { recursive: true, force: true });
    }
  });

  it('POST /autofix-pr/watches skips git and scan work when members close before or after cloneWorktreesOf, re-validates currency before serialization, and distinguishes 503 vs 500 on scan error', async () => {
    // 1. Pre-cloneWorktreesOf closure: 5 independent repos fill the 4 workers;
    // the 1st repo's parse closes the 5th repo's guard before its worker starts,
    // so git is only invoked 4 times (not 5).
    const extraRepos = Array.from({ length: 4 }, (_, i) => {
      const dir = mkdtempSync(join(tmpdir(), `autofix-preclose-${i}-`));
      git(dir, 'init', '-b', 'main');
      git(dir, 'config', 'user.email', 'test@example.com');
      git(dir, 'config', 'user.name', 'Test');
      git(dir, 'commit', '--allow-empty', '-m', 'init');
      return dir;
    });
    const linked = join(dirname(root), `${basename(root)}-catch-path`);
    git(root, 'worktree', 'add', '--detach', linked);

    try {
      const queuedGuard = createWorkspaceGenerationGuard();
      const origParse = autofixPrState.parseWorktreePaths;
      const parseSpy = vi
        .spyOn(autofixPrState, 'parseWorktreePaths')
        .mockImplementation((raw) => {
          queuedGuard.close();
          return origParse(raw);
        });
      try {
        const app = express();
        app.use(express.json());
        registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
          workspaceRegistry: createWorkspaceRegistry([
            runtime('primary', root, true),
            runtime('r1', extraRepos[0]!, true),
            runtime('r2', extraRepos[1]!, true),
            runtime('r3', extraRepos[2]!, true),
            {
              ...runtime('r4-queued', extraRepos[3]!, true),
              generationGuard: queuedGuard,
            },
          ]),
        });
        const res = await request(app)
          .post('/autofix-pr/watches')
          .send({ workspaces: ['primary', 'r1', 'r2', 'r3', 'r4-queued'] });
        expect(res.status).toBe(200);
        expect(parseSpy).toHaveBeenCalledTimes(4);
        expect(res.body.workspaces[4]).toMatchObject({
          workspace: 'r4-queued',
          error: { code: 'workspace_runtime_unavailable', status: 503 },
        });
      } finally {
        parseSpy.mockRestore();
      }

      // 2. Post-cloneWorktreesOf closure: guard closes while git runs → skips
      // vouchedScanRootsAsync completely (0 scan calls).
      clearAutofixPrWatchesCacheForTesting();
      const postGitGuard = createWorkspaceGenerationGuard();
      const vouchSpy2 = vi.spyOn(autofixPrState, 'vouchedScanRootsAsync');
      const parseSpy2 = vi
        .spyOn(autofixPrState, 'parseWorktreePaths')
        .mockImplementationOnce((raw) => {
          postGitGuard.close();
          return origParse(raw);
        });
      try {
        const app = express();
        app.use(express.json());
        registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
          workspaceRegistry: createWorkspaceRegistry([
            {
              ...runtime('primary', root, true),
              generationGuard: postGitGuard,
            },
          ]),
        });
        const res = await request(app)
          .post('/autofix-pr/watches')
          .send({ workspaces: ['primary'] });
        expect(res.status).toBe(200);
        expect(vouchSpy2).not.toHaveBeenCalled();
        expect(res.body.clones).toEqual({});
        expect(res.body.workspaces[0]).toMatchObject({
          workspace: 'primary',
          error: { code: 'workspace_runtime_unavailable', status: 503 },
        });
      } finally {
        parseSpy2.mockRestore();
        vouchSpy2.mockRestore();
      }

      // 3. Shared scan rejection: closed sibling gets 503 while still-open
      // sibling gets 500 autofix_pr_watches_failed.
      clearAutofixPrWatchesCacheForTesting();
      const openGuard = createWorkspaceGenerationGuard();
      const closedOnErrGuard = createWorkspaceGenerationGuard();
      const vouchSpy3 = vi
        .spyOn(autofixPrState, 'vouchedScanRootsAsync')
        .mockImplementationOnce(async () => {
          closedOnErrGuard.close();
          throw new Error('synthetic scan failure');
        });
      try {
        const app = express();
        app.use(express.json());
        registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
          workspaceRegistry: createWorkspaceRegistry([
            { ...runtime('primary', root, true), generationGuard: openGuard },
            {
              ...runtime('closing', linked, true),
              generationGuard: closedOnErrGuard,
            },
          ]),
        });
        const res = await request(app)
          .post('/autofix-pr/watches')
          .send({ workspaces: ['primary', 'closing'] });
        expect(res.status).toBe(200);
        expect(res.body.workspaces[0]).toMatchObject({
          workspace: 'primary',
          error: { code: 'autofix_pr_watches_failed', status: 500 },
        });
        expect(res.body.workspaces[1]).toMatchObject({
          workspace: 'closing',
          error: { code: 'workspace_runtime_unavailable', status: 503 },
        });
      } finally {
        vouchSpy3.mockRestore();
      }

      // 4. Pre-serialization currency pass (R1-5 / P1-1): Group A finishes and
      // records available:true while Group B is still scanning; Group A then
      // closes before Group B resolves -> Group A is rewritten to 503 and its
      // unreferenced clone is pruned from `clones` while Group B succeeds.
      clearAutofixPrWatchesCacheForTesting();
      const groupAGuard = createWorkspaceGenerationGuard();
      const groupBGuard = createWorkspaceGenerationGuard();
      const origVouch = autofixPrState.vouchedScanRootsAsync;
      let releaseGroupB!: () => void;
      const groupBHeld = new Promise<void>((resolve) => {
        releaseGroupB = resolve;
      });
      let notifyGroupAFinished!: () => void;
      const groupAFinished = new Promise<void>((resolve) => {
        notifyGroupAFinished = resolve;
      });
      const realRoot = realpathSync(root);
      const realRepoB = realpathSync(extraRepos[0]!);
      const vouchSpy4 = vi
        .spyOn(autofixPrState, 'vouchedScanRootsAsync')
        .mockImplementation(async (roots) => {
          const isGroupA = roots.some((r) => realpathSync(r) === realRoot);
          if (isGroupA) {
            const out = await origVouch(roots);
            // Release after returning so Group A's `recordAvailable` completes first.
            queueMicrotask(() => notifyGroupAFinished());
            return out;
          }
          await groupAFinished;
          // Yield a macrotask so Group A's recordAvailable definitely ran.
          await new Promise((r) => setTimeout(r, 15));
          groupAGuard.close();
          releaseGroupB();
          await groupBHeld;
          return origVouch(roots);
        });
      try {
        const app = express();
        app.use(express.json());
        registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
          workspaceRegistry: createWorkspaceRegistry([
            { ...runtime('primary', root, true), generationGuard: groupAGuard },
            {
              ...runtime('groupB', extraRepos[0]!, true),
              generationGuard: groupBGuard,
            },
          ]),
        });
        const res = await request(app)
          .post('/autofix-pr/watches')
          .send({ workspaces: ['primary', 'groupB'] });
        expect(res.status).toBe(200);
        expect(res.body.workspaces[0]).toMatchObject({
          workspace: 'primary',
          error: { code: 'workspace_runtime_unavailable', status: 503 },
        });
        expect(res.body.workspaces[1]).toMatchObject({
          workspace: 'groupB',
          available: true,
          cloneKey: realRepoB,
        });
        expect(Object.keys(res.body.clones)).toEqual([realRepoB]);
        expect(res.body.clones[realRoot]).toBeUndefined();
      } finally {
        vouchSpy4.mockRestore();
      }
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
      for (const dir of extraRepos)
        rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'skips the fallback git worktree retry when git reports not a git repository, pinning LC_ALL=C',
    async () => {
      const shimDir = mkdtempSync(join(tmpdir(), 'autofix-git-shim-'));
      const plainDir = mkdtempSync(join(tmpdir(), 'autofix-plain-count-'));
      const logFile = join(shimDir, 'calls.log');
      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const shimGit = join(shimDir, 'git');
      // Emit a localized non-English error whenever LC_ALL is not pinned to C
      // so removing `LC_ALL: 'C'` from cloneWorktreesOf causes a 2nd spawn.
      writeFileSync(
        shimGit,
        `#!/bin/sh\necho "$*" >> "${logFile}"\nif [ "\${LC_ALL:-}" != "C" ]; then\n  echo "Schwerwiegend: Kein Git-Repository" >&2\n  exit 128\nfi\nexec "${realGit}" "$@"\n`,
      );
      chmodSync(shimGit, 0o755);
      const origPath = process.env['PATH'] ?? '';
      const origLang = process.env['LANG'];
      process.env['PATH'] = `${shimDir}:${origPath}`;
      process.env['LANG'] = 'de_DE.UTF-8';
      try {
        const view = await listAutofixPrWatches(plainDir);
        expect(view).toEqual({ v: 1, available: false, watches: [] });
        const calls = readFileSync(logFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toContain('-z');
      } finally {
        process.env['PATH'] = origPath;
        if (origLang === undefined) delete process.env['LANG'];
        else process.env['LANG'] = origLang;
        rmSync(shimDir, { recursive: true, force: true });
        rmSync(plainDir, { recursive: true, force: true });
      }
    },
  );

  it('caches sequential listAutofixPrWatches and POST /autofix-pr/watches polls without re-running git worktree list, vouching, or sync runStatus', async () => {
    const linked = join(dirname(root), `${basename(root)}-cache-hit`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    const vouchSpy = vi.spyOn(autofixPrState, 'vouchedScanRootsAsync');
    const syncRunStatusSpy = vi.spyOn(autofixPrStatus, 'runStatus');
    try {
      // Cold poll populates cache asynchronously without touching sync runStatus.
      const first = await listAutofixPrWatches(root);
      expect(first.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(vouchSpy).toHaveBeenCalledTimes(1);
      expect(syncRunStatusSpy).not.toHaveBeenCalled();

      // Sequential polls from primary and sibling hit cache with 0 git or scan calls.
      const second = await listAutofixPrWatches(root);
      const fromSibling = await listAutofixPrWatches(linked);
      expect(second.watches.map((w) => w.pr)).toEqual([7]);
      expect(fromSibling.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(vouchSpy).toHaveBeenCalledTimes(1);

      // Batch POST /autofix-pr/watches also hits the shared clone cache.
      const app = express();
      app.use(express.json());
      registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
        workspaceRegistry: createWorkspaceRegistry([
          runtime('primary', root, true),
          runtime('linked', linked, true),
        ]),
      });
      const res = await request(app)
        .post('/autofix-pr/watches')
        .send({ workspaces: ['primary', 'linked'] });
      expect(res.status).toBe(200);
      expect(res.body.workspaces).toMatchObject([
        { workspace: 'primary', available: true, cloneKey: root },
        { workspace: 'linked', available: true, cloneKey: root },
      ]);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(vouchSpy).toHaveBeenCalledTimes(1);
      expect(syncRunStatusSpy).not.toHaveBeenCalled();

      // Even on a cache hit, a closed generation still throws immediately.
      const closedGuard = createWorkspaceGenerationGuard();
      closedGuard.close();
      await expect(
        listAutofixPrWatches(root, () => closedGuard.assertOpen()),
      ).rejects.toBeInstanceOf(WorkspaceGenerationClosedError);
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // Batch-only arm: no single-path call warms the cache here, so the second
  // POST can only hit an entry the batch store guard wrote itself.
  it('caches from the batch route alone, without a prior single-workspace poll', async () => {
    const linked = join(dirname(root), `${basename(root)}-batch-store`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    const vouchSpy = vi.spyOn(autofixPrState, 'vouchedScanRootsAsync');
    try {
      const app = express();
      app.use(express.json());
      registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
        workspaceRegistry: createWorkspaceRegistry([
          runtime('primary', root, true),
          runtime('linked', linked, true),
        ]),
      });
      const send = () =>
        request(app)
          .post('/autofix-pr/watches')
          .send({ workspaces: ['primary', 'linked'] });

      const first = await send();
      expect(first.status).toBe(200);
      expect(first.body.workspaces).toMatchObject([
        { workspace: 'primary', available: true, cloneKey: root },
        { workspace: 'linked', available: true, cloneKey: root },
      ]);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(vouchSpy).toHaveBeenCalledTimes(1);

      const second = await send();
      expect(second.status).toBe(200);
      expect(second.body.workspaces).toMatchObject([
        { workspace: 'primary', available: true, cloneKey: root },
        { workspace: 'linked', available: true, cloneKey: root },
      ]);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(vouchSpy).toHaveBeenCalledTimes(1);
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it('invalidates cached watches immediately on watch-file edits, worktree changes, worktreePath creation/removal, and TTL expiry', async () => {
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    const vouchSpy = vi.spyOn(autofixPrState, 'vouchedScanRootsAsync');

    // Warm cache.
    const initial = await listAutofixPrWatches(root);
    expect(initial.watches[0]).toMatchObject({
      pr: 7,
      pushes: 2,
      worktreeExists: false,
      lastCheck: null,
      fix: null,
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(vouchSpy).toHaveBeenCalledTimes(1);

    // 1. State file edit invalidates immediately.
    writeState(paths.statePath, watchState({ pushCount: 5 }));
    const afterStateEdit = await listAutofixPrWatches(root);
    expect(afterStateEdit.watches[0]?.pushes).toBe(5);
    expect(parseSpy).toHaveBeenCalledTimes(2);

    // 2. Creating checkedPath invalidates immediately.
    writeFileSync(paths.checkedPath, '');
    const tChecked1 = new Date('2026-12-09T01:00:00.000Z');
    utimesSync(paths.checkedPath, tChecked1, tChecked1);
    const afterChecked = await listAutofixPrWatches(root);
    expect(afterChecked.watches[0]?.lastCheck).toBe('2026-12-09T01:00:00.000Z');
    expect(parseSpy).toHaveBeenCalledTimes(3);

    // 2b. In-place mtime update on already-existing checkedPath (without
    // modifying parent `.qwen/tmp` directory mtime) must still invalidate.
    const tChecked2 = new Date('2026-12-09T01:05:00.000Z');
    utimesSync(paths.checkedPath, tChecked2, tChecked2);
    const afterCheckedTouch = await listAutofixPrWatches(root);
    expect(afterCheckedTouch.watches[0]?.lastCheck).toBe(
      '2026-12-09T01:05:00.000Z',
    );
    expect(parseSpy).toHaveBeenCalledTimes(4);

    // 2c. In-place state file overwrite (without temp+rename) and in-place
    // snapshot mtime update must also invalidate independently of `.qwen/tmp`.
    writeFileSync(
      paths.statePath,
      JSON.stringify(watchState({ pushCount: 6 })),
    );
    const afterInPlaceState = await listAutofixPrWatches(root);
    expect(afterInPlaceState.watches[0]?.pushes).toBe(6);
    expect(parseSpy).toHaveBeenCalledTimes(5);

    writeFileSync(paths.snapshotPath, '{}');
    const tSnap1 = new Date('2026-12-09T02:00:00.000Z');
    utimesSync(paths.snapshotPath, tSnap1, tSnap1);
    const afterSnapCreate = await listAutofixPrWatches(root);
    expect(afterSnapCreate.watches[0]?.lastRound).toBe(
      '2026-12-09T02:00:00.000Z',
    );
    expect(parseSpy).toHaveBeenCalledTimes(6);

    const tSnap2 = new Date('2026-12-09T02:10:00.000Z');
    utimesSync(paths.snapshotPath, tSnap2, tSnap2);
    const afterSnapTouch = await listAutofixPrWatches(root);
    expect(afterSnapTouch.watches[0]?.lastRound).toBe(
      '2026-12-09T02:10:00.000Z',
    );
    expect(parseSpy).toHaveBeenCalledTimes(7);

    // 3. Creating watch worktreePath flips worktreeExists immediately.
    mkdirSync(paths.worktreePath, { recursive: true });
    const afterWtCreated = await listAutofixPrWatches(root);
    expect(afterWtCreated.watches[0]?.worktreeExists).toBe(true);
    expect(parseSpy).toHaveBeenCalledTimes(8);

    // Removing watch worktreePath flips worktreeExists back immediately.
    rmSync(paths.worktreePath, { recursive: true, force: true });
    const afterWtRemoved = await listAutofixPrWatches(root);
    expect(afterWtRemoved.watches[0]?.worktreeExists).toBe(false);
    expect(parseSpy).toHaveBeenCalledTimes(9);

    // 4. Adding a linked worktree changes `.git/worktrees` and invalidates immediately.
    const linked = join(dirname(root), `${basename(root)}-wt-inv`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    try {
      await listAutofixPrWatches(root);
      expect(parseSpy).toHaveBeenCalledTimes(10);

      // Creating a watch in the new linked worktree invalidates via `.qwen/tmp`.
      const linkedTmp = join(linked, '.qwen', 'tmp');
      mkdirSync(linkedTmp, { recursive: true });
      writeFileSync(
        join(linkedTmp, 'autofix-pr-42-state.json'),
        JSON.stringify(
          watchState({
            prNumber: 42,
            branch: autofixPrPaths(linked, 42).branch,
            worktreePath: autofixPrPaths(linked, 42).worktreePath,
          }),
        ),
      );
      const afterNewSiblingWatch = await listAutofixPrWatches(root);
      expect(afterNewSiblingWatch.watches.map((w) => w.pr)).toEqual([7, 42]);
      expect(parseSpy).toHaveBeenCalledTimes(11);

      // 5. Fixing an unreadable state file in-place invalidates immediately.
      const brokenPath = join(
        dirname(paths.statePath),
        'autofix-pr-99-state.json',
      );
      writeFileSync(brokenPath, '{not json');
      const withBroken = await listAutofixPrWatches(root);
      expect(withBroken.unreadable?.map((u) => u.pr)).toEqual([99]);
      expect(parseSpy).toHaveBeenCalledTimes(12);

      writeState(
        brokenPath,
        watchState({
          prNumber: 99,
          branch: autofixPrPaths(root, 99).branch,
          worktreePath: autofixPrPaths(root, 99).worktreePath,
        }),
      );
      const afterFixed = await listAutofixPrWatches(root);
      expect(afterFixed.unreadable).toBeUndefined();
      expect(afterFixed.watches.map((w) => w.pr)).toEqual([7, 42, 99]);
      expect(parseSpy).toHaveBeenCalledTimes(13);

      // 6. TTL expiry forces a fresh scan even when nothing on disk changed.
      const realNow = Date.now;
      const baseTime = realNow();
      vi.spyOn(Date, 'now').mockReturnValue(
        baseTime + AUTOFIX_PR_WATCHES_CACHE_TTL_MS + 1,
      );
      await listAutofixPrWatches(root);
      expect(parseSpy).toHaveBeenCalledTimes(14);
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it('recomputes now, checkedRecently, and fix.fresh dynamically on cache hits', async () => {
    const baseMs = Date.parse('2026-12-09T12:00:00.000Z');
    let clock = baseMs;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    // checkedPath was touched almost 2 * every (4 minutes) ago: still recent
    // at baseMs, stale 5 seconds later (within the cache TTL).
    writeFileSync(paths.checkedPath, '');
    const checkedTime = new Date(baseMs - (4 * 60_000 - 2_000));
    utimesSync(paths.checkedPath, checkedTime, checkedTime);

    // fixPath was refreshed 88 seconds ago (FIX_FRESH_MS = 90 s): fresh at
    // baseMs, stale 5 seconds later (still within the cache TTL).
    writeFileSync(
      paths.fixPath,
      JSON.stringify({
        version: 1,
        attempt: '0123456789ab',
        task: 'feedc0ffee12',
        head: HEAD,
        startedAt: new Date(baseMs - 100_000).toISOString(),
      }),
    );
    const fixTime = new Date(baseMs - 88_000);
    utimesSync(paths.fixPath, fixTime, fixTime);

    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    const first = await listAutofixPrWatches(root);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(first.now).toBe('2026-12-09T12:00:00.000Z');
    expect(first.watches[0]?.checkedRecently).toBe(true);
    expect(first.watches[0]?.fix?.fresh).toBe(true);

    // Advance clock by 5 s (still within the cache TTL -> cache hit, 0 git calls).
    clock = baseMs + 5_000;
    const second = await listAutofixPrWatches(root);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(second.now).toBe('2026-12-09T12:00:05.000Z');
    expect(second.watches[0]?.checkedRecently).toBe(false);
    expect(second.watches[0]?.fix?.fresh).toBe(false);
  });

  it('captures pre-scan .qwen/tmp watch-state names before reading watches so mid-scan watch creation cannot poison the cache', async () => {
    const linked = join(dirname(root), `${basename(root)}-mid-scan`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    const origRunStatusAsync = autofixPrStatus.runStatusAsync;
    vi.spyOn(autofixPrStatus, 'runStatusAsync').mockImplementationOnce(
      async (args) => {
        const snapshot = await origRunStatusAsync(args);
        // Create a new watch in the sibling worktree after runStatusAsync read
        // disk (so snapshot only contains PR #7) and before the scan resolves.
        const linkedTmp = join(linked, '.qwen', 'tmp');
        mkdirSync(linkedTmp, { recursive: true });
        writeFileSync(
          join(linkedTmp, 'autofix-pr-19-state.json'),
          JSON.stringify(
            watchState({
              prNumber: 19,
              branch: autofixPrPaths(linked, 19).branch,
              worktreePath: autofixPrPaths(linked, 19).worktreePath,
            }),
          ),
        );
        return snapshot;
      },
    );
    try {
      const first = await listAutofixPrWatches(root);
      expect(first.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // Next poll must see linked/.qwen/tmp gained a name against its pre-scan
      // empty set, bypass the cache, and immediately observe PR #19.
      const second = await listAutofixPrWatches(root);
      expect(second.watches.map((w) => w.pr)).toEqual([7, 19]);
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // A sibling that was listable at pre-scan is selected for reading; if it
  // becomes unlistable exactly while the read runs, `runStatusAsync` skips it
  // and contributes neither a watch nor a file signature. The reader-layer
  // refusal (`cacheable === false`) is asserted directly here: the missing
  // sentinel below covers the same shape on the next poll, so next-poll
  // visibility alone cannot tell the two mechanisms apart.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses to cache a scan whose selected sibling could not be read mid-scan',
    async () => {
      const linked = join(dirname(root), `${basename(root)}-mid-read`);
      git(root, 'worktree', 'add', '-q', '--detach', linked);
      const linkedTmp = join(linked, '.qwen', 'tmp');
      mkdirSync(linkedTmp, { recursive: true });
      writeFileSync(
        join(linkedTmp, 'autofix-pr-42-state.json'),
        JSON.stringify(
          watchState({
            prNumber: 42,
            branch: autofixPrPaths(linked, 42).branch,
            worktreePath: autofixPrPaths(linked, 42).worktreePath,
          }),
        ),
      );
      const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
      const origRunStatusAsync = autofixPrStatus.runStatusAsync;
      let produced: { cacheable: boolean } | undefined;
      vi.spyOn(autofixPrStatus, 'runStatusAsync').mockImplementationOnce(
        async (args) => {
          chmodSync(linkedTmp, 0o300);
          try {
            const snapshot = await origRunStatusAsync(args);
            produced = snapshot;
            return snapshot;
          } finally {
            chmodSync(linkedTmp, 0o700);
          }
        },
      );
      try {
        const first = await listAutofixPrWatches(root);
        expect(first.watches.map((w) => w.pr)).toEqual([7]);
        expect(parseSpy).toHaveBeenCalledTimes(1);
        expect(produced?.cacheable).toBe(false);

        const second = await listAutofixPrWatches(root);
        expect(second.watches.map((w) => w.pr)).toEqual([7, 42]);
        expect(parseSpy).toHaveBeenCalledTimes(2);
      } finally {
        git(root, 'worktree', 'remove', '--force', linked);
        rmSync(linked, { recursive: true, force: true });
      }
    },
  );

  // `git worktree move` rewrites the admin entry's gitdir without touching the
  // admin directory's signature, so the old path's disappearance is the only
  // signal that the cached worktree list went stale. A directory that is gone
  // must not read the same as one that is there and holds no watch.
  it('invalidates when a sibling worktree is moved and a watch starts at its new path', async () => {
    const linked = join(dirname(root), `${basename(root)}-move-src`);
    const moved = join(dirname(root), `${basename(root)}-move-dst`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    const linkedTmp = join(linked, '.qwen', 'tmp');
    mkdirSync(linkedTmp, { recursive: true });
    writeFileSync(join(linkedTmp, 'scratch.log'), 'daemon scratch, no watch');
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    try {
      const first = await listAutofixPrWatches(root);
      expect(first.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      git(root, 'worktree', 'move', linked, moved);
      const movedTmp = join(moved, '.qwen', 'tmp');
      mkdirSync(movedTmp, { recursive: true });
      writeFileSync(
        join(movedTmp, 'autofix-pr-42-state.json'),
        JSON.stringify(
          watchState({
            prNumber: 42,
            branch: autofixPrPaths(moved, 42).branch,
            worktreePath: autofixPrPaths(moved, 42).worktreePath,
          }),
        ),
      );

      const second = await listAutofixPrWatches(root);
      expect(second.watches.map((w) => w.pr)).toEqual([7, 42]);
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      git(root, 'worktree', 'remove', '--force', moved);
      rmSync(moved, { recursive: true, force: true });
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // The ENOENT twin of the unlistable-mid-read arm: the selected sibling's
  // directory is gone while the read runs, so it contributes no watch and no
  // signature. The reader-layer refusal is asserted directly, because the
  // missing sentinel would also surface the watch on the next poll and the two
  // mechanisms cannot be told apart from next-poll visibility alone.
  it('refuses to cache a scan whose selected sibling tmp directory vanished mid-read', async () => {
    const linked = join(dirname(root), `${basename(root)}-vanish`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    const linkedTmp = join(linked, '.qwen', 'tmp');
    mkdirSync(linkedTmp, { recursive: true });
    writeFileSync(
      join(linkedTmp, 'autofix-pr-42-state.json'),
      JSON.stringify(
        watchState({
          prNumber: 42,
          branch: autofixPrPaths(linked, 42).branch,
          worktreePath: autofixPrPaths(linked, 42).worktreePath,
        }),
      ),
    );
    const held = join(dirname(root), `${basename(root)}-held-tmp`);
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    const origRunStatusAsync = autofixPrStatus.runStatusAsync;
    let produced: { cacheable: boolean } | undefined;
    vi.spyOn(autofixPrStatus, 'runStatusAsync').mockImplementationOnce(
      async (args) => {
        renameSync(linkedTmp, held);
        try {
          const snapshot = await origRunStatusAsync(args);
          produced = snapshot;
          return snapshot;
        } finally {
          renameSync(held, linkedTmp);
        }
      },
    );
    try {
      const first = await listAutofixPrWatches(root);
      expect(first.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(produced?.cacheable).toBe(false);

      const second = await listAutofixPrWatches(root);
      expect(second.watches.map((w) => w.pr)).toEqual([7, 42]);
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
      rmSync(held, { recursive: true, force: true });
    }
  });

  // The primary root is handed to the reader unconditionally, so its own
  // directory vanishing mid-read must be caught too. The routine primary
  // ENOENT (no `.qwen/tmp` ever existed) stays cacheable; a primary whose
  // pre-scan names disappeared gets `missing` signatures for them, so the
  // entry is cached but invalidates as soon as the directory is back.
  it('invalidates on the next poll when the primary tmp directory vanished mid-read', async () => {
    const primaryTmp = dirname(paths.statePath);
    const held = join(dirname(root), `${basename(root)}-held-primary-tmp`);
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    const origRunStatusAsync = autofixPrStatus.runStatusAsync;
    vi.spyOn(autofixPrStatus, 'runStatusAsync').mockImplementationOnce(
      async (args) => {
        renameSync(primaryTmp, held);
        try {
          return await origRunStatusAsync(args);
        } finally {
          renameSync(held, primaryTmp);
        }
      },
    );
    try {
      const first = await listAutofixPrWatches(root);
      expect(first.watches.map((w) => w.pr)).toEqual([]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      const second = await listAutofixPrWatches(root);
      expect(second.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(held, { recursive: true, force: true });
    }
  });

  // A single state file vanishing mid-read leaves the directory listable, so
  // neither list-failure arm fires. Its pre-scan name still needs a signature,
  // or recreating it under the same name validates clean and hides the watch.
  it('invalidates on the next poll when a selected state file vanished mid-read', async () => {
    const linked = join(dirname(root), `${basename(root)}-file-vanish`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    const linkedTmp = join(linked, '.qwen', 'tmp');
    mkdirSync(linkedTmp, { recursive: true });
    const statePath = join(linkedTmp, 'autofix-pr-42-state.json');
    writeFileSync(
      statePath,
      JSON.stringify(
        watchState({
          prNumber: 42,
          branch: autofixPrPaths(linked, 42).branch,
          worktreePath: autofixPrPaths(linked, 42).worktreePath,
        }),
      ),
    );
    const held = join(dirname(root), `${basename(root)}-held-state.json`);
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    const origRunStatusAsync = autofixPrStatus.runStatusAsync;
    vi.spyOn(autofixPrStatus, 'runStatusAsync').mockImplementationOnce(
      async (args) => {
        renameSync(statePath, held);
        try {
          return await origRunStatusAsync(args);
        } finally {
          renameSync(held, statePath);
        }
      },
    );
    try {
      const first = await listAutofixPrWatches(root);
      expect(first.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      const second = await listAutofixPrWatches(root);
      expect(second.watches.map((w) => w.pr)).toEqual([7, 42]);
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
      rmSync(held, { force: true });
    }
  });

  // If a pre-scan state file is omitted from the reader's `readdir` (a
  // transient readdir/lstat disagreement or a delete+recreate inside the read
  // window) while it is present on disk by the time signatures are recorded,
  // re-stat'ing it would store the present signature and serve a stale listing
  // hiding the watch until the ceiling. The reader must record the `missing`
  // sentinel directly without re-stat'ing.
  it('invalidates on the next poll when a pre-scan state file is omitted from the read listing while still on disk', async () => {
    const linked = join(dirname(root), `${basename(root)}-readdir-toggle`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    const linkedTmp = join(linked, '.qwen', 'tmp');
    mkdirSync(linkedTmp, { recursive: true });
    writeFileSync(
      join(linkedTmp, 'autofix-pr-42-state.json'),
      JSON.stringify(
        watchState({
          prNumber: 42,
          branch: autofixPrPaths(linked, 42).branch,
          worktreePath: autofixPrPaths(linked, 42).worktreePath,
        }),
      ),
    );
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    const origRunStatusAsync = autofixPrStatus.runStatusAsync;
    vi.spyOn(autofixPrStatus, 'runStatusAsync').mockImplementationOnce(
      async (args) => {
        readdirOrderProbe.omitOnce.set(
          linkedTmp,
          new Set(['autofix-pr-42-state.json']),
        );
        return await origRunStatusAsync(args);
      },
    );
    try {
      const first = await listAutofixPrWatches(root);
      expect(first.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      const second = await listAutofixPrWatches(root);
      expect(second.watches.map((w) => w.pr)).toEqual([7, 42]);
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      readdirOrderProbe.omitOnce.delete(linkedTmp);
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // Partial loss in a multi-watch sibling: the remaining state file keeps the
  // reader's `names` non-empty, so a weakened guard that only signs missing
  // names when the whole listing is empty fails to catch PR #42.
  it('invalidates on the next poll when one of two state files in a sibling vanished mid-read', async () => {
    const linked = join(dirname(root), `${basename(root)}-partial-vanish`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    const linkedTmp = join(linked, '.qwen', 'tmp');
    mkdirSync(linkedTmp, { recursive: true });
    const state42Path = join(linkedTmp, 'autofix-pr-42-state.json');
    for (const pr of [42, 43]) {
      writeFileSync(
        join(linkedTmp, `autofix-pr-${pr}-state.json`),
        JSON.stringify(
          watchState({
            prNumber: pr,
            branch: autofixPrPaths(linked, pr).branch,
            worktreePath: autofixPrPaths(linked, pr).worktreePath,
          }),
        ),
      );
    }
    const held = join(dirname(root), `${basename(root)}-held-42.json`);
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    const origRunStatusAsync = autofixPrStatus.runStatusAsync;
    vi.spyOn(autofixPrStatus, 'runStatusAsync').mockImplementationOnce(
      async (args) => {
        renameSync(state42Path, held);
        try {
          return await origRunStatusAsync(args);
        } finally {
          renameSync(held, state42Path);
        }
      },
    );
    try {
      const first = await listAutofixPrWatches(root);
      expect(first.watches.map((w) => w.pr)).toEqual([7, 43]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      const second = await listAutofixPrWatches(root);
      expect(second.watches.map((w) => w.pr)).toEqual([7, 42, 43]);
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
      rmSync(held, { force: true });
    }
  });

  // A `.qwen/tmp` that is a regular file reads as absent, not as unobservable:
  // treating it as unobservable would disable the clone's cache for good.
  it('keeps caching when a sibling .qwen/tmp is a regular file', async () => {
    const linked = join(dirname(root), `${basename(root)}-tmp-is-file`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    mkdirSync(join(linked, '.qwen'), { recursive: true });
    writeFileSync(join(linked, '.qwen', 'tmp'), 'not a directory');
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    try {
      const first = await listAutofixPrWatches(root);
      expect(first.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      const second = await listAutofixPrWatches(root);
      expect(second.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // Selection matches the file name; the reader additionally requires a safe
  // integer PR number. A sibling holding only a name the reader filters out is
  // read successfully and legitimately contributes no watch — that must not be
  // mistaken for a failed read and disable the clone's cache for good.
  it('keeps caching when a selected sibling holds only a state file the reader filters out', async () => {
    const linked = join(dirname(root), `${basename(root)}-unsafe-pr`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    const linkedTmp = join(linked, '.qwen', 'tmp');
    mkdirSync(linkedTmp, { recursive: true });
    writeFileSync(
      join(linkedTmp, 'autofix-pr-9007199254740992-state.json'),
      JSON.stringify(
        watchState({
          prNumber: 7,
          branch: autofixPrPaths(linked, 7).branch,
          worktreePath: autofixPrPaths(linked, 7).worktreePath,
        }),
      ),
    );
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    try {
      const first = await listAutofixPrWatches(root);
      expect(first.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      const second = await listAutofixPrWatches(root);
      expect(second.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // The joined-name comparison must not depend on enumeration order: some
  // filesystems return a different order after unrelated churn, which is the
  // exact scenario this cache exists to survive.
  it('does not depend on directory enumeration order', async () => {
    const primaryTmp = dirname(paths.statePath);
    const extra = [42, 43, 44];
    for (const pr of extra) {
      writeFileSync(
        join(primaryTmp, `autofix-pr-${pr}-state.json`),
        JSON.stringify(
          watchState({
            prNumber: pr,
            branch: autofixPrPaths(root, pr).branch,
            worktreePath: autofixPrPaths(root, pr).worktreePath,
          }),
        ),
      );
    }
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    const prs = (v: { watches: Array<{ pr: number }> }) =>
      v.watches.map((w) => w.pr).sort((a, b) => a - b);
    try {
      const first = await listAutofixPrWatches(root);
      expect(prs(first)).toEqual([7, 42, 43, 44]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      readdirOrderProbe.reverseFor.add(primaryTmp);
      const second = await listAutofixPrWatches(root);
      expect(prs(second)).toEqual([7, 42, 43, 44]);
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      readdirOrderProbe.reverseFor.delete(primaryTmp);
      for (const pr of extra) {
        rmSync(join(primaryTmp, `autofix-pr-${pr}-state.json`), {
          force: true,
        });
      }
    }
  });

  // The feature is motivated by clones with hundreds of worktrees. Two-worktree
  // fixtures cannot tell "validates every worktree" from "validates the first
  // few", and a fixture below WORKTREE_SCAN_CONCURRENCY cannot tell it from
  // "validates the first batch" either. Names are zero-padded because git lists
  // worktrees lexicographically, so an unpadded "-19" sorts into the first
  // batch; the arm asserts the watch sibling really lands past that batch.
  it('validates every worktree of a many-sibling clone', async () => {
    const siblingCount = 20;
    const scanConcurrency = 16;
    const siblings: string[] = [];
    for (let i = 0; i < siblingCount; i += 1) {
      const wt = join(
        dirname(root),
        `${basename(root)}-scale-${String(i).padStart(2, '0')}`,
      );
      git(root, 'worktree', 'add', '-q', '--detach', wt);
      siblings.push(wt);
    }
    const lastSibling = siblings[siblingCount - 1]!;
    const listedOrder = git(root, 'worktree', 'list', '--porcelain')
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length));
    expect(listedOrder.indexOf(lastSibling)).toBeGreaterThanOrEqual(
      scanConcurrency,
    );
    const midTmp = join(siblings[10]!, '.qwen', 'tmp');
    mkdirSync(midTmp, { recursive: true });
    writeFileSync(join(midTmp, 'scratch.log'), 'noise');
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    try {
      const first = await listAutofixPrWatches(root);
      expect(first.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      writeFileSync(join(midTmp, 'more-scratch.log'), 'noise');
      const second = await listAutofixPrWatches(root);
      expect(second.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      const lastTmp = join(lastSibling, '.qwen', 'tmp');
      mkdirSync(lastTmp, { recursive: true });
      writeFileSync(
        join(lastTmp, 'autofix-pr-42-state.json'),
        JSON.stringify(
          watchState({
            prNumber: 42,
            branch: autofixPrPaths(lastSibling, 42).branch,
            worktreePath: autofixPrPaths(lastSibling, 42).worktreePath,
          }),
        ),
      );
      const third = await listAutofixPrWatches(root);
      expect(third.watches.map((w) => w.pr)).toEqual([7, 42]);
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      for (const wt of siblings) {
        git(root, 'worktree', 'remove', '--force', wt);
        rmSync(wt, { recursive: true, force: true });
      }
    }
  });

  // A shared clone's siblings write unrelated scratch into their own
  // `.qwen/tmp`. Directory-mtime validation treated every such write as a
  // watch change and rescanned the whole clone; name validation must not.
  it('ignores unrelated sibling .qwen/tmp churn but invalidates when watch-state membership changes', async () => {
    const linked = join(dirname(root), `${basename(root)}-tmp-churn`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    const linkedTmp = join(linked, '.qwen', 'tmp');
    mkdirSync(linkedTmp, { recursive: true });
    const siblingStatePath = join(linkedTmp, 'autofix-pr-42-state.json');
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    try {
      const first = await listAutofixPrWatches(root);
      expect(first.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // Unrelated scratch moves the sibling directory's mtime without adding a
      // watch: the cached listing must survive it.
      writeFileSync(join(linkedTmp, 'unrelated-scratch.log'), 'noise');
      const afterChurn = await listAutofixPrWatches(root);
      expect(afterChurn.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // A watch state file appearing in that same directory invalidates at once.
      writeFileSync(
        siblingStatePath,
        JSON.stringify(
          watchState({
            prNumber: 42,
            branch: autofixPrPaths(linked, 42).branch,
            worktreePath: autofixPrPaths(linked, 42).worktreePath,
          }),
        ),
      );
      const afterWatchAdded = await listAutofixPrWatches(root);
      expect(afterWatchAdded.watches.map((w) => w.pr)).toEqual([7, 42]);
      expect(parseSpy).toHaveBeenCalledTimes(2);

      // Removing it invalidates again, even though the directory still holds
      // the unrelated scratch file.
      rmSync(siblingStatePath);
      const afterWatchRemoved = await listAutofixPrWatches(root);
      expect(afterWatchRemoved.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(3);
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // Mirrors AUTOFIX_PR_WATCHES_RELOAD_MS and
  // AUTOFIX_PR_WATCHES_BACKGROUND_RELOAD_MS in
  // packages/web-shell/client/hooks/useAutofixPrWatches.ts. That hook is browser
  // code pulling React and the daemon React SDK, so cli's composite TypeScript
  // program must not list it; the parity arm below reads its exported literals
  // instead, which is what keeps these mirrors honest.
  const WEB_SHELL_ACTIVE_CADENCE_MS = 15_000;
  const WEB_SHELL_AMBIENT_CADENCE_MS = 60_000;

  // The mirrors above are only useful while they equal what the browser client
  // actually polls at. Read the hook's exported literals through anchored,
  // global matches (a commented-out or indented declaration cannot pose as the
  // real one) and require exactly one of each, then pin the ceiling relation
  // against the parsed values rather than against the local copies.
  it('keeps the mirrored Web Shell cadences and the cache ceiling in step with the hook source', () => {
    const hookPath = fileURLToPath(
      new URL(
        '../../../../web-shell/client/hooks/useAutofixPrWatches.ts',
        import.meta.url,
      ),
    );
    const source = readFileSync(hookPath, 'utf8');
    const readCadence = (name: string): number => {
      const matches = [
        ...source.matchAll(
          new RegExp(`^export const ${name} = ([0-9_]+);$`, 'gm'),
        ),
      ];
      expect(matches).toHaveLength(1);
      return Number(matches[0]![1]!.replace(/_/g, ''));
    };
    const active = readCadence('AUTOFIX_PR_WATCHES_RELOAD_MS');
    const ambient = readCadence('AUTOFIX_PR_WATCHES_BACKGROUND_RELOAD_MS');

    expect(active).toBe(WEB_SHELL_ACTIVE_CADENCE_MS);
    expect(ambient).toBe(WEB_SHELL_AMBIENT_CADENCE_MS);
    expect(active).toBeLessThan(ambient);
    expect(AUTOFIX_PR_WATCHES_CACHE_TTL_MS).toBeGreaterThanOrEqual(5 * ambient);
  });

  it.each([WEB_SHELL_ACTIVE_CADENCE_MS, WEB_SHELL_AMBIENT_CADENCE_MS])(
    'serves the %i ms Web Shell cadence from cache for a whole ceiling window, then expires at the absolute ceiling',
    async (cadenceMs) => {
      // The ceiling is justified by the slowest cadence, not by the one this
      // arm replays. Five ambient intervals per window bound that cadence to
      // one cold scan in six; a shorter ceiling raises the cold-scan fraction
      // in proportion, and only a ceiling at or below one interval restores
      // the near-zero hit rate this cache exists to remove.
      expect(AUTOFIX_PR_WATCHES_CACHE_TTL_MS).toBeGreaterThanOrEqual(
        5 * WEB_SHELL_AMBIENT_CADENCE_MS,
      );
      const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
      const t0 = Date.now();
      let clock = t0;
      vi.spyOn(Date, 'now').mockImplementation(() => clock);

      await listAutofixPrWatches(root);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // Steady polling schedules the next poll only after the previous one
      // completes, so every interval is at least the cadence. Replay a whole
      // ceiling window: exactly one cold scan, every later poll a hit.
      for (
        let elapsed = cadenceMs;
        elapsed < AUTOFIX_PR_WATCHES_CACHE_TTL_MS;
        elapsed += cadenceMs
      ) {
        clock = t0 + elapsed;
        const view = await listAutofixPrWatches(root);
        expect(view.watches.map((w) => w.pr)).toEqual([7]);
        expect(parseSpy).toHaveBeenCalledTimes(1);
      }

      // Absolute from the store, not refreshed by the hits above: a sliding
      // window would still hit here, letting a same-inode/same-size/same-mtime
      // edit stay invisible indefinitely instead of for at most one ceiling.
      clock = t0 + AUTOFIX_PR_WATCHES_CACHE_TTL_MS;
      await listAutofixPrWatches(root);
      expect(parseSpy).toHaveBeenCalledTimes(2);
    },
  );

  // Paired arms on one fixture: the cacheable arm is the positive control that
  // the module mock really observes `realpath`, so the refusal arm's empty
  // assertion cannot pass vacuously if the interception ever stops working.
  it.each([
    { unobservable: false, cacheable: true, fanOut: true },
    { unobservable: true, cacheable: false, fanOut: false },
  ])(
    'runs the realpath fan-out only when the scan is cacheable ($cacheable)',
    async ({ unobservable, cacheable, fanOut }) => {
      const linked = join(dirname(root), `${basename(root)}-uncacheable`);
      git(root, 'worktree', 'add', '-q', '--detach', linked);
      if (unobservable) {
        // The refusal is produced by production, not stubbed: snapshotPath is
        // recorded with followSymlinks: true, so a self-referential link makes
        // statSigAsync raise ELOOP and runStatusAsync report cacheable: false.
        // The state file is recorded via lstat, so a link there observes fine.
        symlinkSync(paths.snapshotPath, paths.snapshotPath);
      }
      // Observe only — never rewrite the snapshot the route consumes.
      const scanSpy = vi.spyOn(autofixPrStatus, 'runStatusAsync');
      try {
        realpathProbe.calls.length = 0;
        const view = await listAutofixPrWatches(root);
        expect(view.watches.map((w) => w.pr)).toEqual([7]);
        const produced = await scanSpy.mock.results[0]?.value;
        expect(produced?.cacheable).toBe(cacheable);
        const sawLinked = realpathProbe.calls.some((p) => p === linked);
        expect(sawLinked).toBe(fanOut);
      } finally {
        git(root, 'worktree', 'remove', '--force', linked);
        rmSync(linked, { recursive: true, force: true });
      }
    },
  );

  // A sibling whose `.qwen/tmp` cannot be observed leaves the scan's tmp
  // signatures unavailable; the listing still answers, but must not be cached.
  it('refuses to cache a scan whose sibling tmp directory could not be observed', async () => {
    const linked = join(dirname(root), `${basename(root)}-tmp-unobservable`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    const linkedQwen = join(linked, '.qwen');
    mkdirSync(linkedQwen, { recursive: true });
    const linkedTmp = join(linkedQwen, 'tmp');
    // Both readdir and the stat behind it follow the link, so a self-reference
    // raises ELOOP (a dangling link would only read as missing, which is
    // observable).
    symlinkSync(linkedTmp, linkedTmp);
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    try {
      const first = await listAutofixPrWatches(root);
      expect(first.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      const second = await listAutofixPrWatches(root);
      expect(second.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(linkedTmp, { force: true });
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // A sibling whose `.qwen/tmp` can be stat'ed but not listed (mode 0300, a
  // search-only ACL, a network-backed directory) contributes no readable watch
  // either way — `runStatusAsync` skips a non-primary root it cannot list. It
  // must not disable the whole clone's cache: one such sibling on a shared
  // clone would otherwise make every poll pay the full cold scan.
  // Windows ignores the Unix read bit and root bypasses it, so the fixture
  // only produces an unlistable directory on a non-root POSIX host.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps caching when a sibling .qwen/tmp can be stat ed but not listed',
    async () => {
      const linked = join(dirname(root), `${basename(root)}-tmp-unlistable`);
      git(root, 'worktree', 'add', '-q', '--detach', linked);
      const linkedTmp = join(linked, '.qwen', 'tmp');
      mkdirSync(linkedTmp, { recursive: true });
      writeFileSync(
        join(linkedTmp, 'autofix-pr-42-state.json'),
        JSON.stringify(
          watchState({
            prNumber: 42,
            branch: autofixPrPaths(linked, 42).branch,
            worktreePath: autofixPrPaths(linked, 42).worktreePath,
          }),
        ),
      );
      chmodSync(linkedTmp, 0o300);
      const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
      try {
        const first = await listAutofixPrWatches(root);
        expect(first.watches.map((w) => w.pr)).toEqual([7]);
        expect(parseSpy).toHaveBeenCalledTimes(1);

        const second = await listAutofixPrWatches(root);
        expect(second.watches.map((w) => w.pr)).toEqual([7]);
        expect(parseSpy).toHaveBeenCalledTimes(1);
      } finally {
        chmodSync(linkedTmp, 0o700);
        git(root, 'worktree', 'remove', '--force', linked);
        rmSync(linked, { recursive: true, force: true });
      }
    },
  );

  it('refuses to cache a scan whose primary worktree resolved to another clone mid-scan', async () => {
    const otherClone = realpathSync(
      mkdtempSync(join(tmpdir(), 'autofix-swap-clone-')),
    );
    git(otherClone, 'init', '--quiet');
    const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
    const origRunStatusAsync = autofixPrStatus.runStatusAsync;
    const dotGit = join(root, '.git');
    const held = join(root, '.git-swap-hold');
    let swapped = false;
    const restore = () => {
      if (!swapped) return;
      rmSync(dotGit, { force: true });
      renameSync(held, dotGit);
      swapped = false;
    };
    vi.spyOn(autofixPrStatus, 'runStatusAsync').mockImplementationOnce(
      async (args) => {
        const snapshot = await origRunStatusAsync(args);
        // Swap clone identity while the scan is in flight: the store guard
        // re-resolves the primary worktree after the scan and must refuse.
        renameSync(dotGit, held);
        writeFileSync(dotGit, `gitdir: ${join(otherClone, '.git')}\n`);
        swapped = true;
        return snapshot;
      },
    );
    try {
      const first = await listAutofixPrWatches(root);
      expect(first.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // Restore the original identity: a refused store shows up as a fresh
      // scan here, whereas a wrongly stored entry would serve a cache hit.
      restore();
      const second = await listAutofixPrWatches(root);
      expect(second.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      restore();
      rmSync(otherClone, { recursive: true, force: true });
    }
  });

  // `git worktree list` keeps a worktree whose directory was deleted (marked
  // prunable), so the realpath fan-out meets an ENOENT member as a stable
  // real state rather than a race. Both listing paths must drop it and still
  // serve the clone, not fail the whole request.
  it('tolerates a prunable worktree whose directory is gone on both listing paths', async () => {
    const gone = join(dirname(root), `${basename(root)}-prunable`);
    git(root, 'worktree', 'add', '-q', '--detach', gone);
    rmSync(gone, { recursive: true, force: true });
    try {
      // Git prints worktree paths forward-slashed on Windows; `gone` is a
      // backslash `join` there. Compare slash-normalized (identity on POSIX).
      expect(
        git(root, 'worktree', 'list', '--porcelain').replace(/\\/g, '/'),
      ).toContain(gone.replace(/\\/g, '/'));

      const single = await listAutofixPrWatches(root);
      expect(single.watches.map((w) => w.pr)).toEqual([7]);

      // The batch path must run its own fan-out, not join the entry above.
      clearAutofixPrWatchesCacheForTesting();
      const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
      const app = express();
      app.use(express.json());
      registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
        workspaceRegistry: createWorkspaceRegistry([
          runtime('primary', root, true),
        ]),
      });
      const res = await request(app)
        .post('/autofix-pr/watches')
        .send({ workspaces: ['primary'] });
      expect(res.status).toBe(200);
      expect(res.body.workspaces).toMatchObject([
        { workspace: 'primary', available: true },
      ]);
      // `cloneKey` is the clone root straight from git's listing, so it needs
      // the same slash normalization as the premise above.
      expect(res.body.workspaces[0].cloneKey.replace(/\\/g, '/')).toBe(
        root.replace(/\\/g, '/'),
      );
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // A 200 alone would also be served by the per-member fallback, which
      // stores nothing. Reusing the entry proves the batch kept the resolvable
      // worktrees and served the clone itself.
      const after = await listAutofixPrWatches(root);
      expect(after.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      git(root, 'worktree', 'prune');
    }
  });
});
