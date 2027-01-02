/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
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
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  clearAutofixPrWatchesCacheForTesting,
  listAutofixPrWatches,
  RACY_TMP_DIR_WINDOW_MS,
  registerWorkspaceQualifiedAutofixPrWatchesRoutes,
} from './autofix-pr-watches.js';

const fsProbe = vi.hoisted(() => ({
  readdirCalls: [] as string[],
  statCalls: [] as string[],
  realpathCalls: [] as string[],
  holdStatForPath: null as string | null,
  statEntered: null as (() => void) | null,
  statGate: null as Promise<void> | null,
  fakeStatFor: null as {
    path: string;
    ino: number;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
  } | null,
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
      const target = String(args[0]);
      fsProbe.statCalls.push(target);
      if (fsProbe.holdStatForPath === target && fsProbe.statGate) {
        fsProbe.statEntered?.();
        await fsProbe.statGate;
      }
      if (fsProbe.fakeStatFor && fsProbe.fakeStatFor.path === target) {
        const fake = fsProbe.fakeStatFor;
        return {
          ino: fake.ino,
          size: fake.size,
          mtimeMs: fake.mtimeMs,
          ctimeMs: fake.ctimeMs,
          isDirectory: () => true,
        } as unknown as Awaited<ReturnType<typeof actual.stat>>;
      }
      return actual.stat(...args);
    },
  };
});

const HEAD = 'b'.repeat(40);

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
    sessionId: 'session-a',
    host: 'github.com',
    owner: 'QwenLM',
    repo: 'qwen-code',
    prNumber: 7,
    remote: 'origin',
    pushTarget: 'origin',
    headRefName: 'feat/test',
    baseRefName: 'main',
    branch: 'autofix-pr-7',
    worktreePath: '/tmp/wt',
    viewer: 'me',
    prAuthor: 'me',
    lastKnownHeadSha: HEAD,
    pushedShas: [],
    handledCommentIds: [],
    postedCommentIds: [],
    pushCount: 0,
    needsHuman: [],
    watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
    ...patch,
  };
}

describe('autofix-pr watches validation optimizations', () => {
  let root: string;
  let extraDirs: string[];

  beforeEach(() => {
    clearAutofixPrWatchesCacheForTesting();
    fsProbe.readdirCalls = [];
    fsProbe.statCalls = [];
    fsProbe.realpathCalls = [];
    fsProbe.holdStatForPath = null;
    fsProbe.statEntered = null;
    fsProbe.statGate = null;
    fsProbe.fakeStatFor = null;
    extraDirs = [];
    root = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-watches-perf-')));
    testHome = mkdtempSync(join(tmpdir(), 'autofix-watches-perf-home-'));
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

  it('skips readdir on settled .qwen/tmp dirs via stat-first, yet invalidates immediately on watch writes', async () => {
    const linked = join(root, '..', `${basename(root)}-settled`);
    extraDirs.push(linked);
    git(root, 'worktree', 'add', '-q', '--detach', linked);

    const primaryPaths = autofixPrPaths(root, 7);
    mkdirSync(dirname(primaryPaths.statePath), { recursive: true });
    writeState(
      primaryPaths.statePath,
      watchState({ prNumber: 7, worktreePath: root }),
    );
    const linkedTmp = join(linked, '.qwen', 'tmp');
    mkdirSync(linkedTmp, { recursive: true });
    writeFileSync(join(linkedTmp, 'scratch.log'), 'noise');

    // Backdate both `.qwen/tmp` directories past the racy-mtime window.
    const oldTime = new Date(Date.now() - RACY_TMP_DIR_WINDOW_MS - 10_000);
    utimesSync(dirname(primaryPaths.statePath), oldTime, oldTime);
    utimesSync(linkedTmp, oldTime, oldTime);

    try {
      const cold = await listAutofixPrWatches(root);
      expect(cold.watches.map((w) => w.pr)).toEqual([7]);

      // Warm cache hit on settled dirs: zero readdir calls on `.qwen/tmp`.
      fsProbe.readdirCalls = [];
      const warm = await listAutofixPrWatches(root);
      expect(warm.watches.map((w) => w.pr)).toEqual([7]);
      expect(
        fsProbe.readdirCalls.filter((p) => p.endsWith(join('.qwen', 'tmp'))),
      ).toEqual([]);

      // Unrelated scratch write changes dirSig -> falls back to readdir,
      // keeps cache hit without rescanning git worktree list.
      const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
      writeFileSync(join(linkedTmp, 'more-noise.log'), 'noise-2');
      const afterNoise = await listAutofixPrWatches(root);
      expect(afterNoise.watches.map((w) => w.pr)).toEqual([7]);
      expect(parseSpy).not.toHaveBeenCalled();

      // Adding a real watch file invalidates immediately on the next call.
      writeState(
        join(linkedTmp, 'autofix-pr-19-state.json'),
        watchState({
          prNumber: 19,
          branch: 'autofix-pr-19',
          worktreePath: linked,
        }),
      );
      const afterWatch = await listAutofixPrWatches(root);
      expect(afterWatch.watches.map((w) => w.pr)).toEqual([7, 19]);
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
    }
  });

  it('passes only watch-holding roots to vouchedScanRootsAsync while preserving vouching', async () => {
    const wtWatch = join(root, '..', `${basename(root)}-with-watch`);
    const wtEmpty1 = join(root, '..', `${basename(root)}-empty-1`);
    const wtEmpty2 = join(root, '..', `${basename(root)}-empty-2`);
    extraDirs.push(wtWatch, wtEmpty1, wtEmpty2);
    git(root, 'worktree', 'add', '-q', '--detach', wtWatch);
    git(root, 'worktree', 'add', '-q', '--detach', wtEmpty1);
    git(root, 'worktree', 'add', '-q', '--detach', wtEmpty2);

    const watchPath = autofixPrPaths(wtWatch, 42).statePath;
    mkdirSync(dirname(watchPath), { recursive: true });
    writeState(
      watchPath,
      watchState({
        prNumber: 42,
        branch: 'autofix-pr-42',
        worktreePath: wtWatch,
      }),
    );

    const vouchSpy = vi.spyOn(autofixPrState, 'vouchedScanRootsAsync');
    try {
      const view = await listAutofixPrWatches(root);
      expect(view.watches.map((w) => w.pr)).toEqual([42]);
      expect(vouchSpy).toHaveBeenCalledTimes(1);
      const [, opts] = vouchSpy.mock.calls[0]!;
      expect(opts?.onlyRoots?.size).toBe(1);
      expect([...(opts?.onlyRoots ?? [])][0]).toContain('-with-watch');
    } finally {
      git(root, 'worktree', 'remove', '--force', wtWatch);
      git(root, 'worktree', 'remove', '--force', wtEmpty1);
      git(root, 'worktree', 'remove', '--force', wtEmpty2);
    }
  });

  it('coalesces concurrent warm-hit cache validations for the same clone', async () => {
    const linked = join(root, '..', `${basename(root)}-coal-val`);
    extraDirs.push(linked);
    git(root, 'worktree', 'add', '-q', '--detach', linked);

    const linkedTmp = join(linked, '.qwen', 'tmp');
    mkdirSync(linkedTmp, { recursive: true });
    const oldTime = new Date(Date.now() - RACY_TMP_DIR_WINDOW_MS - 10_000);
    utimesSync(linkedTmp, oldTime, oldTime);

    try {
      await listAutofixPrWatches(root);
      fsProbe.statCalls = [];

      let releaseStat!: () => void;
      let statHit!: () => void;
      const entered = new Promise<void>((r) => {
        statHit = r;
      });
      fsProbe.statGate = new Promise<void>((r) => {
        releaseStat = r;
      });
      fsProbe.statEntered = statHit;
      fsProbe.holdStatForPath = linkedTmp;

      const p1 = listAutofixPrWatches(root);
      await entered;
      fsProbe.realpathCalls = [];
      const p2 = listAutofixPrWatches(linked);
      // Wait until p2 finishes resolveGitCommonDirAsync (realpath on linked +
      // gitdir + commondir) and enters coalesceCloneValidation.
      await vi.waitFor(() =>
        expect(fsProbe.realpathCalls.some((p) => p.endsWith('.git'))).toBe(
          true,
        ),
      );
      await new Promise((r) => setTimeout(r, 15));
      releaseStat();

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.watches).toEqual([]);
      expect(r2.watches).toEqual([]);
      expect(fsProbe.statCalls.filter((p) => p === linkedTmp)).toHaveLength(1);
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
    }
  });

  it('forces readdir for a fresh tmp dir whose stat signature is unchanged (racy-window guard is the sole barrier)', async () => {
    const paths = autofixPrPaths(root, 7);
    const tmpPath = dirname(paths.statePath);
    mkdirSync(tmpPath, { recursive: true });
    writeState(
      paths.statePath,
      watchState({ prNumber: 7, worktreePath: root }),
    );

    const first = await listAutofixPrWatches(root);
    expect(first.watches.map((w) => w.pr)).toEqual([7]);

    // Simulate a coarse-timestamp filesystem: the directory was just observed
    // (inside the 2s racy window) and its stat signature does not change even
    // though a new watch file was added. Only the age guard can force readdir.
    const st = statSync(tmpPath);
    fsProbe.fakeStatFor = {
      path: tmpPath,
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
    };
    writeState(
      join(tmpPath, 'autofix-pr-19-state.json'),
      watchState({ prNumber: 19, branch: 'autofix-pr-19', worktreePath: root }),
    );

    const second = await listAutofixPrWatches(root);
    expect(second.watches.map((w) => w.pr)).toEqual([7, 19]);
  });

  it('invalidates via dirSig equality alone when contents change but directory mtime is backdated (age guard passes)', async () => {
    const paths = autofixPrPaths(root, 7);
    const tmpPath = dirname(paths.statePath);
    mkdirSync(tmpPath, { recursive: true });
    writeState(
      paths.statePath,
      watchState({ prNumber: 7, worktreePath: root }),
    );
    const oldTime = new Date(Date.now() - RACY_TMP_DIR_WINDOW_MS - 10_000);
    utimesSync(tmpPath, oldTime, oldTime);

    const first = await listAutofixPrWatches(root);
    expect(first.watches.map((w) => w.pr)).toEqual([7]);

    // Change directory contents, then backdate mtime to the same old value so
    // both age guards pass; only the dirSig equality check forces readdir.
    writeState(
      join(tmpPath, 'autofix-pr-19-state.json'),
      watchState({ prNumber: 19, branch: 'autofix-pr-19', worktreePath: root }),
    );
    utimesSync(tmpPath, oldTime, oldTime);

    const second = await listAutofixPrWatches(root);
    expect(second.watches.map((w) => w.pr)).toEqual([7, 19]);
  });

  it.skipIf(process.platform === 'win32')(
    'memoizes confirmed non-git workspaces without re-spawning git, and recovers immediately after git init',
    async () => {
      const plain = mkdtempSync(join(tmpdir(), 'autofix-non-git-cache-'));
      extraDirs.push(plain);
      const origPath = process.env['PATH'] ?? '';
      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const shimDir = mkdtempSync(join(tmpdir(), 'autofix-git-shim-'));
      extraDirs.push(shimDir);
      const logFile = join(shimDir, 'spawns.log');
      writeFileSync(
        join(shimDir, 'git'),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
      );
      process.env['PATH'] = `${shimDir}:${origPath}`;
      const readSpawnCount = () =>
        readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).length;
      try {
        const parseSpy = vi.spyOn(autofixPrState, 'parseWorktreePaths');
        const first = await listAutofixPrWatches(plain);
        expect(first).toEqual({
          v: 1,
          available: false,
          watches: [],
          reason: 'not-a-repository',
        });
        const spawnsAfterFirst = readSpawnCount();
        expect(spawnsAfterFirst).toBeGreaterThan(0);

        const second = await listAutofixPrWatches(plain);
        expect(second).toEqual({
          v: 1,
          available: false,
          watches: [],
          reason: 'not-a-repository',
        });
        expect(parseSpy).not.toHaveBeenCalled();
        expect(readSpawnCount()).toBe(spawnsAfterFirst);
      } finally {
        process.env['PATH'] = origPath;
      }

      // `git init` invalidates immediately with zero staleness.
      git(plain, 'init', '-q', '-b', 'main');
      git(plain, 'config', 'user.email', 't@example.com');
      git(plain, 'config', 'user.name', 't');
      git(plain, 'commit', '-q', '--allow-empty', '-m', 'init');
      const afterInit = await listAutofixPrWatches(plain);
      expect(afterInit.available).toBe(true);
    },
  );

  it('batch route reuses the confirmed non-git memo without repeating up-front resolution', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'autofix-batch-nongit-'));
    extraDirs.push(plain);
    const makeRuntime = (id: string, cwd: string): WorkspaceRuntime =>
      ({
        workspaceId: id,
        workspaceCwd: cwd,
        primary: id === 'primary',
        trusted: true,
        env: { mode: 'parent-process', overlayKeys: [] },
        bridge: { publishWorkspaceEvent: vi.fn() },
      }) as unknown as WorkspaceRuntime;
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', root),
        makeRuntime('plain', plain),
      ]),
    });
    const body = { workspaces: ['primary', 'plain'] };
    const first = await request(app).post('/autofix-pr/watches').send(body);
    expect(first.status).toBe(200);
    const firstPlain = first.body.workspaces.find(
      (member: { workspace: string }) => member.workspace === 'plain',
    );
    expect(firstPlain).toEqual({
      workspace: 'plain',
      workspaceId: 'plain',
      cwd: plain,
      available: false,
      reason: 'not-a-repository',
    });

    fsProbe.realpathCalls = [];
    const second = await request(app).post('/autofix-pr/watches').send(body);
    expect(second.status).toBe(200);
    const plainRealpaths = fsProbe.realpathCalls.filter((p) => p === plain);
    expect(plainRealpaths).toHaveLength(1);
    const secondPlain = second.body.workspaces.find(
      (member: { workspace: string }) => member.workspace === 'plain',
    );
    expect(secondPlain).toEqual({
      workspace: 'plain',
      workspaceId: 'plain',
      cwd: plain,
      available: false,
      reason: 'not-a-repository',
    });
  });
});
