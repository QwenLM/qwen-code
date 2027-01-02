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
  rmSync,
  utimesSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  writeState,
  type AutofixPrState,
} from '../support/commands/autofix-pr/state.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { ColdWorktreeWatch } from './autofix-pr-watches-observer.js';
import {
  AUTOFIX_PR_WATCHES_CACHE_TTL_MS,
  clearAutofixPrWatchesCacheForTesting,
  registerWorkspaceQualifiedAutofixPrWatchesRoutes,
} from './autofix-pr-watches.js';

const probes = vi.hoisted(() => ({
  fsPaths: [] as string[],
  watchers: new Map<string, ColdWorktreeWatch>(),
  refused: new Set<string>(),
  afterRead: undefined as ((path: string) => void | Promise<void>) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    stat: (...args: Parameters<typeof fs.stat>) => {
      probes.fsPaths.push(String(args[0]));
      return fs.stat(...args);
    },
    lstat: (...args: Parameters<typeof fs.lstat>) => {
      probes.fsPaths.push(String(args[0]));
      return fs.lstat(...args);
    },
    realpath: (...args: Parameters<typeof fs.realpath>) => {
      probes.fsPaths.push(String(args[0]));
      return fs.realpath(...args);
    },
    readdir: async (...args: Parameters<typeof fs.readdir>) => {
      probes.fsPaths.push(String(args[0]));
      const names = await fs.readdir(...args);
      await probes.afterRead?.(String(args[0]));
      return names;
    },
  };
});

vi.mock('./autofix-pr-watches-observer.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('./autofix-pr-watches-observer.js')
  >()),
  supportsColdWorktreeWatch: async () => true,
  startColdWorktreeWatch: async (path: string) => {
    if (probes.refused.has(path)) return null;
    const watcher = {
      revision: 0,
      verifiedRevision: -1,
      rearm: false,
      membershipChanged: false,
      failed: false,
      coversCurrentDirectories: async () => true,
      close: () => probes.watchers.delete(path),
    };
    probes.watchers.set(path, watcher);
    return watcher;
  },
}));

function writeWatch(worktree: string, prNumber: number): void {
  const tmp = join(worktree, '.qwen', 'tmp');
  mkdirSync(tmp, { recursive: true });
  const state: AutofixPrState = {
    version: 1,
    sessionId: 'watcher-session',
    host: 'github.com',
    owner: 'QwenLM',
    repo: 'qwen-code',
    prNumber,
    remote: 'origin',
    pushTarget: 'origin',
    headRefName: 'feature',
    baseRefName: 'main',
    branch: `autofix-pr-${prNumber}`,
    worktreePath: worktree,
    viewer: 'viewer',
    prAuthor: 'viewer',
    lastKnownHeadSha: 'c'.repeat(40),
    pushedShas: [],
    handledCommentIds: [],
    postedCommentIds: [],
    pushCount: 0,
    needsHuman: [],
    watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
  };
  writeState(join(tmp, `autofix-pr-${prNumber}-state.json`), state);
}

describe.skipIf(process.platform === 'win32')(
  'cold PR Watches directory notification validation',
  () => {
    let fixture: string;
    let primary: string;
    let sibling: string;
    let cold: string[];
    let app: ReturnType<typeof express>;
    let start: number;
    let clock: number;

    function git(...args: string[]): void {
      execFileSync('git', args, {
        cwd: primary,
        env: {
          ...process.env,
          HOME: fixture,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: devNull,
        },
        stdio: 'pipe',
      });
    }

    const runtime = (id: string, cwd: string): WorkspaceRuntime =>
      ({
        workspaceId: id,
        workspaceCwd: cwd,
        trusted: true,
        primary: id === 'primary',
        env: { mode: 'parent-process', overlayKeys: [] },
      }) as unknown as WorkspaceRuntime;

    beforeEach(() => {
      fixture = realpathSync(mkdtempSync(join(tmpdir(), 'pr-watch-observer-')));
      primary = join(fixture, 'primary');
      sibling = join(fixture, 'sibling');
      cold = [
        join(fixture, 'cold-a'),
        join(fixture, 'cold-b'),
        join(fixture, 'cold-c'),
      ];
      mkdirSync(primary);
      git('init', '-q', '-b', 'main');
      git(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.org',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'base',
      );
      const age = new Date(Date.now() - 120_000);
      for (const path of [sibling, ...cold]) {
        git('worktree', 'add', '-q', '--detach', path);
        utimesSync(path, age, age);
      }
      writeWatch(primary, 7);
      writeWatch(sibling, 8);
      const oldTmp = join(cold[1]!, '.qwen', 'tmp');
      mkdirSync(oldTmp, { recursive: true });
      utimesSync(oldTmp, age, age);
      utimesSync(cold[1]!, age, age);
      start = clock = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => clock);
      app = express();
      app.use(express.json());
      registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
        workspaceRegistry: createWorkspaceRegistry([
          runtime('primary', primary),
          runtime('sibling', sibling),
          runtime('cold', cold[0]!),
        ]),
      });
    });

    afterEach(() => {
      probes.afterRead = undefined;
      clearAutofixPrWatchesCacheForTesting();
      probes.watchers.clear();
      probes.refused.clear();
      probes.fsPaths = [];
      vi.restoreAllMocks();
      rmSync(fixture, { recursive: true, force: true });
    });

    const get = (app: ReturnType<typeof express>, workspace = 'primary') =>
      request(app).get(`/workspaces/${workspace}/autofix-pr/watches`);
    const batch = (app: ReturnType<typeof express>) =>
      request(app)
        .post('/autofix-pr/watches')
        .send({ workspaces: ['primary', 'sibling'] });

    async function prime(interval = 15_000): Promise<void> {
      expect((await get(app)).status).toBe(200);
      clock += interval;
      expect((await get(app)).status).toBe(200);
      expect([...probes.watchers.keys()].sort()).toEqual([...cold].sort());
    }

    it.each([
      ['GET', 15_000, get],
      ['batch POST', 60_000, batch],
    ] as const)(
      'skips filesystem validation for unchanged siblings on %s at %ims',
      async (_route, interval, poll) => {
        await prime(interval);
        while (clock + interval < start + AUTOFIX_PR_WATCHES_CACHE_TTL_MS) {
          clock += interval;
          probes.fsPaths = [];
          expect((await poll(app)).status).toBe(200);
          expect(
            probes.fsPaths.filter((p) =>
              cold.some((wt) => p === wt || p.startsWith(wt + '/')),
            ),
          ).toEqual([]);
        }
        clock = start + AUTOFIX_PR_WATCHES_CACHE_TTL_MS;
        probes.fsPaths = [];
        expect((await poll(app)).status).toBe(200);
        expect([...probes.watchers.keys()].sort()).toEqual([...cold].sort());
        expect(probes.fsPaths).toContain(join(cold[0]!, '.qwen', 'tmp'));
        clock += interval;
        probes.fsPaths = [];
        expect((await poll(app)).status).toBe(200);
        expect(
          probes.fsPaths.filter((p) =>
            cold.some((wt) => p === wt || p.startsWith(wt + '/')),
          ),
        ).toEqual([]);
      },
    );

    it('discovers a first watch on the next poll and leaves unchanged watched siblings alone', async () => {
      await prime();
      const published = cold[0]!;
      writeWatch(published, 42);
      const handle = probes.watchers.get(published)!;
      handle.revision++;
      handle.rearm = true;
      clock += 15_000;
      probes.fsPaths = [];
      const next = await batch(app);
      expect(next.status).toBe(200);
      expect(
        next.body.clones[primary].watches.map(
          (watch: { pr: number }) => watch.pr,
        ),
      ).toContain(42);
      expect(probes.fsPaths).not.toContain(join(cold[1]!, '.qwen', 'tmp'));
      expect(probes.watchers.has(published)).toBe(false);
    });

    it('checks a directly requested cold worktree even before notification delivery', async () => {
      await prime();
      writeWatch(cold[0]!, 42);
      const response = await get(app, 'cold');
      expect(response.status).toBe(200);
      expect(
        response.body.watches.map((watch: { pr: number }) => watch.pr),
      ).toContain(42);
    });

    it('forces validation after a watcher error inside the fallback window', async () => {
      await prime();
      const path = cold[1]!;
      writeWatch(path, 42);
      const handle = probes.watchers.get(path)!;
      handle.revision++;
      handle.failed = true;
      const response = await get(app);
      expect(response.status).toBe(200);
      expect(
        response.body.watches.map((watch: { pr: number }) => watch.pr),
      ).toContain(42);
      expect(probes.watchers.has(path)).toBe(false);
    });

    it('continues time-based checks when a cold worktree cannot acquire a watcher', async () => {
      const path = cold[0]!;
      probes.refused.add(path);
      expect((await get(app)).status).toBe(200);
      clock += 15_000;
      expect((await get(app)).status).toBe(200);
      expect(probes.watchers.has(path)).toBe(false);
      writeWatch(path, 42);
      clock += 15_000;
      const response = await get(app);
      expect(response.status).toBe(200);
      expect(
        response.body.watches.map((watch: { pr: number }) => watch.pr),
      ).toContain(42);
    });

    it('reconciles a silently missed notification at the absolute expiry', async () => {
      await prime();
      writeWatch(cold[0]!, 42);
      clock = start + 60_000;
      const before = await get(app);
      expect(
        before.body.watches.map((watch: { pr: number }) => watch.pr),
      ).not.toContain(42);
      clock = start + AUTOFIX_PR_WATCHES_CACHE_TTL_MS;
      const after = await get(app);
      expect(after.status).toBe(200);
      expect(
        after.body.watches.map((watch: { pr: number }) => watch.pr),
      ).toContain(42);
      expect(probes.watchers.has(cold[0]!)).toBe(false);
      expect(probes.watchers.size).toBe(2);
    });

    it('keeps a newer expiry rebuild when a watcher fires during an older scan', async () => {
      await prime();
      clock = start + AUTOFIX_PR_WATCHES_CACHE_TTL_MS;
      const changed = cold[1]!;
      let entered!: () => void;
      let resume!: () => void;
      const reading = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const pause = new Promise<void>((resolve) => {
        resume = resolve;
      });
      probes.afterRead = async (path) => {
        if (path !== join(changed, '.qwen', 'tmp')) return;
        probes.afterRead = undefined;
        entered();
        await pause;
      };
      const older = get(app).then((response) => response);
      try {
        await reading;
        writeWatch(changed, 42);
        probes.watchers.get(changed)!.revision++;
        const newer = await get(app).timeout(3_000);
        expect(newer.status).toBe(200);
        expect(
          newer.body.watches.map((watch: { pr: number }) => watch.pr),
        ).toContain(42);
      } finally {
        resume();
        await older;
      }
      const latest = await get(app);
      expect(latest.status).toBe(200);
      expect(
        latest.body.watches.map((watch: { pr: number }) => watch.pr),
      ).toContain(42);
    });

    it('reinstalls expired coverage when the directory identity changed without an event', async () => {
      await prime();
      const path = cold[1]!;
      const oldHandle = probes.watchers.get(path)!;
      oldHandle.coversCurrentDirectories = async () => false;
      clock = start + AUTOFIX_PR_WATCHES_CACHE_TTL_MS;
      expect((await get(app)).status).toBe(200);
      expect(probes.watchers.has(path)).toBe(false);
      clock += 15_000;
      expect((await get(app)).status).toBe(200);
      const newHandle = probes.watchers.get(path);
      expect(newHandle).toBeDefined();
      expect(newHandle).not.toBe(oldHandle);
    });

    it('rechecks a relevant event delivered while reading the directory', async () => {
      await prime();
      const changed = cold[1]!;
      const handle = probes.watchers.get(changed)!;
      handle.revision++;
      probes.afterRead = (path) => {
        if (path !== join(changed, '.qwen', 'tmp')) return;
        probes.afterRead = undefined;
        writeWatch(changed, 42);
        handle.revision++;
      };
      const response = await get(app);
      expect(response.status).toBe(200);
      expect(
        response.body.watches.map((watch: { pr: number }) => watch.pr),
      ).toContain(42);
    });

    it('re-resolves members when a watched root moves and keeps unrelated watches attached', async () => {
      await prime();
      const path = cold[0]!;
      const moved = join(fixture, 'moved');
      const handle = probes.watchers.get(path)!;
      const untouched = probes.watchers.get(cold[1]!);
      git('worktree', 'move', path, moved);
      writeWatch(moved, 42);
      handle.revision++;
      handle.rearm = true;
      handle.membershipChanged = true;
      const response = await batch(app);
      expect(response.status).toBe(200);
      expect(
        response.body.clones[primary].watches.map(
          (watch: { pr: number }) => watch.pr,
        ),
      ).toContain(42);
      expect(probes.watchers.has(path)).toBe(false);
      expect(probes.watchers.get(cold[1]!)).toBe(untouched);
    });
  },
);
