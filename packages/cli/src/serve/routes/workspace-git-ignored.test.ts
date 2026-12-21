/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, execFileSync } from 'node:child_process';
import nodeFs from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as gitIgnored from '../server/git-ignored.js';
import * as routeRuntime from '../workspace-route-runtime.js';
import {
  clearGitIgnoredCacheForTesting,
  collectGitIgnoredPaths,
  getGitIgnoredPaths,
  GIT_IGNORED_CACHE_TTL_MS,
} from '../server/git-ignored.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceGitState } from '../workspace-git-state.js';
import { registerWorkspaceQualifiedGitRoutes } from './workspace-git.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

let directory: string;
let repo: string;

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}

beforeEach(async () => {
  directory = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ignore-')),
  );
  repo = path.join(directory, 'repo');
  await fs.mkdir(repo);
  git('init', '--quiet');
});

afterEach(async () => {
  clearGitIgnoredCacheForTesting();
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

function mount(
  trusted = true,
  env: WorkspaceRuntime['env'] = {
    mode: 'parent-process',
    overlayKeys: [],
    effectiveEnv: process.env,
  },
  daemonEnv: NodeJS.ProcessEnv = process.env,
) {
  const generationGuard = createWorkspaceGenerationGuard();
  const runtime = {
    workspaceId: 'selected',
    workspaceCwd: repo,
    primary: false,
    trusted,
    generationGuard,
    env,
  } as WorkspaceRuntime;
  const primary = {
    ...runtime,
    workspaceId: 'primary',
    workspaceCwd: directory,
    primary: true,
    env: {
      mode: 'parent-process' as const,
      overlayKeys: [],
      effectiveEnv: process.env,
    },
  };
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedGitRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([primary, runtime]),
    gitState: {} as WorkspaceGitState,
    sendBridgeError,
    daemonEnv,
  });
  return { app, generationGuard };
}

describe('workspace Git ignore query', () => {
  it('aborts an active Git probe when the client disconnects', async () => {
    let started!: () => void;
    let cancelled!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const stopped = new Promise<void>((resolve) => {
      cancelled = resolve;
    });
    const query = vi
      .spyOn(gitIgnored, 'getGitIgnoredPaths')
      .mockImplementationOnce(
        async (_cwd, _paths, _env, signal) =>
          new Promise((_resolve, reject) => {
            signal!.addEventListener(
              'abort',
              () => {
                cancelled();
                reject(signal!.reason);
              },
              { once: true },
            );
            started();
          }),
      );
    const { app } = mount();
    const server = app.listen(0, '127.0.0.1');
    const abort = new AbortController();
    try {
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('No HTTP address');
      const response = fetch(
        `http://127.0.0.1:${address.port}/workspaces/selected/git/check-ignore`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths: ['file.ts'] }),
          signal: abort.signal,
        },
      ).catch((error: unknown) => error);
      await ready;
      abort.abort();
      await response;
      await stopped;
      expect(query).toHaveBeenCalledOnce();
    } finally {
      abort.abort();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('passes the request abort signal to the Git child process', async () => {
    const actualCp =
      await vi.importActual<typeof import('node:child_process')>(
        'node:child_process',
      );
    const exec = vi.mocked(execFile);
    exec.mockClear();
    const controller = new AbortController();
    let observedOptions: { signal?: AbortSignal; timeout?: number } | undefined;
    exec.mockImplementationOnce(((
      file: string,
      args: readonly string[] | undefined,
      options: { signal?: AbortSignal; timeout?: number } | undefined,
      callback: Parameters<typeof execFile>[3],
    ) => {
      observedOptions = options;
      expect(options?.timeout).toBe(5_000);
      expect(options?.signal?.aborted).toBe(false);
      const child = actualCp.execFile(file, args, options, callback);
      controller.abort();
      expect(options?.signal?.aborted).toBe(true);
      return child;
    }) as typeof execFile);
    const pending = getGitIgnoredPaths(
      repo,
      ['file.ts'],
      process.env,
      controller.signal,
    );
    await expect(pending).resolves.toEqual([]);
    expect(observedOptions).toBeDefined();
  });

  it('inherits daemon global excludes only for a parent-process runtime without a snapshot', async () => {
    const home = path.join(directory, 'daemon-home');
    await fs.mkdir(home);
    const excludes = path.join(home, 'excludes');
    await fs.writeFile(excludes, '*.daemon-global\n');
    await fs.writeFile(
      path.join(home, '.gitconfig'),
      `[core]\nexcludesFile = ${excludes}\n`,
    );
    const { app } = mount(
      true,
      { mode: 'parent-process', overlayKeys: [] },
      { ...process.env, HOME: home },
    );
    const response = await request(app)
      .post('/workspaces/selected/git/check-ignore')
      .send({ paths: ['ignored.daemon-global', 'source.ts'] });
    expect(response.status).toBe(200);
    expect(response.body.ignoredPaths).toEqual(['ignored.daemon-global']);
  });

  it('skips Git probes when the client disconnects during cwd resolution', async () => {
    let started!: () => void;
    let closed!: () => void;
    let finish: (cwd: string) => void = () => {};
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const disconnected = new Promise<void>((resolve) => {
      closed = resolve;
    });
    vi.spyOn(
      routeRuntime,
      'resolveSessionManagedGitCwdForRoute',
    ).mockImplementationOnce(async (_req, res) => {
      res.once('close', closed);
      started();
      return new Promise<string>((resolve) => {
        finish = resolve;
      });
    });
    const query = vi
      .spyOn(gitIgnored, 'getGitIgnoredPaths')
      .mockResolvedValueOnce([]);
    const { app } = mount();
    const server = app.listen(0, '127.0.0.1');
    const abort = new AbortController();
    try {
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('No HTTP address');
      const response = fetch(
        `http://127.0.0.1:${address.port}/workspaces/selected/git/check-ignore`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths: ['file.ts'] }),
          signal: abort.signal,
        },
      ).catch((error: unknown) => error);
      await ready;
      abort.abort();
      await response;
      await disconnected;
      finish(repo);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(query).not.toHaveBeenCalled();
    } finally {
      finish(repo);
      abort.abort();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([{ HOME: '/selected-workspace-home' }, undefined])(
    'uses only the selected runtime environment snapshot (%j)',
    async (env) => {
      const query = vi
        .spyOn(gitIgnored, 'getGitIgnoredPaths')
        .mockResolvedValueOnce([]);
      const { app } = mount(true, {
        mode: 'runtime-overlay',
        overlayKeys: [],
        effectiveEnv: env,
      });
      const response = await request(app)
        .post('/workspaces/selected/git/check-ignore')
        .send({ paths: ['file.ts'] });
      expect(response.status).toBe(200);
      expect(query).toHaveBeenCalledWith(
        repo,
        ['file.ts'],
        env ?? {},
        expect.any(AbortSignal),
      );
    },
  );

  it('reports an unavailable Git query as a service failure', async () => {
    vi.spyOn(gitIgnored, 'getGitIgnoredPaths').mockRejectedValueOnce(
      new Error('Git output exceeded its limit'),
    );
    const { app } = mount();
    const response = await request(app)
      .post('/workspaces/selected/git/check-ignore')
      .send({ paths: ['file.ts'] });
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      code: 'git_ignore_unavailable',
      error: 'Git ignore status is unavailable',
    });
  });

  it('accepts exactly 256 paths', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
    const { app } = mount();
    const paths = Array.from(
      { length: 256 },
      (_, index) => `file-${index}.log`,
    );
    const response = await request(app)
      .post('/workspaces/selected/git/check-ignore')
      .send({ paths });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ v: 1, ignoredPaths: paths });
  });

  it('retains parent ignore verdicts around a submodule path', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
    const vendor = path.join(repo, 'vendor');
    await fs.mkdir(vendor);
    execFileSync('git', ['init', '--quiet'], { cwd: vendor });
    await fs.writeFile(path.join(vendor, 'module.ts'), 'module');
    execFileSync('git', ['add', 'module.ts'], { cwd: vendor });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--quiet',
        '-m',
        'module',
      ],
      { cwd: vendor },
    );
    git('add', 'vendor');
    expect(
      await getGitIgnoredPaths(
        repo,
        ['ignored.log', 'vendor/module.ts', 'another.log'],
        process.env,
      ),
    ).toEqual(['ignored.log', 'another.log']);
  });

  it('bounds recursive isolation and retains known results', async () => {
    const query = vi.fn(async () => ({
      exitCode: 128,
      stdout: './ignored.log\0',
      stderr: 'beyond a symbolic link',
    }));
    const paths = [
      'ignored.log',
      ...Array.from({ length: 255 }, (_, index) => `link/file-${index}.ts`),
    ];
    expect(
      await collectGitIgnoredPaths(paths, query, AbortSignal.timeout(1_000)),
    ).toEqual(['ignored.log']);
    expect(query.mock.calls.length).toBeLessThanOrEqual(32);
  });

  it('stops on its shared deadline without losing earlier results', async () => {
    const signal = AbortSignal.timeout(25);
    const query = vi.fn(async (paths: readonly string[]) => {
      if (paths[0] === 'known.log')
        return { exitCode: 0, stdout: './known.log\0', stderr: '' };
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      throw signal.reason;
    });
    expect(
      await collectGitIgnoredPaths(
        ['known.log', 'unknown.ts', 'unqueried.ts'],
        query,
        signal,
        1,
      ),
    ).toEqual(['known.log']);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('rejects generation closure after an in-flight probe', async () => {
    let finish: (paths: string[]) => void = () => {};
    let started: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.spyOn(gitIgnored, 'getGitIgnoredPaths').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
          started();
        }),
    );
    const { app, generationGuard } = mount();
    const response = request(app)
      .post('/workspaces/selected/git/check-ignore')
      .send({ paths: ['file.ts'] })
      .then((result) => result);
    await ready;
    generationGuard.close();
    finish([]);
    const result = await response;
    expect(result.status).toBe(503);
    expect(result.body.code).toBe('workspace_runtime_unavailable');
    expect(result.headers['retry-after']).toBe('1');
  });
  it('uses real Git rules and preserves tracked and explicitly included paths', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\ncache/\n');
    await fs.writeFile(path.join(repo, 'tracked.log'), 'tracked');
    git('add', '-f', 'tracked.log');
    await fs.mkdir(path.join(repo, 'nested'));
    await fs.writeFile(
      path.join(repo, 'nested/.gitignore'),
      '*.tmp\n!keep.tmp\n',
    );
    await fs.writeFile(path.join(repo, '.qwenignore'), 'source.ts\n');
    const paths = [
      'tracked.log',
      'ignored.log',
      'cache/script.py',
      'source.ts',
      'nested/drop.tmp',
      'nested/keep.tmp',
      'space and\nnewline.log',
    ];
    const { app } = mount();
    const response = await request(app)
      .post('/workspaces/selected/git/check-ignore')
      .send({ paths });
    expect(response.status).toBe(200);
    expect(response.body.ignoredPaths).toEqual([
      'ignored.log',
      'cache/script.py',
      'nested/drop.tmp',
      'space and\nnewline.log',
    ]);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('honors global excludes and ignores inherited Git repository redirects', async () => {
    const home = path.join(directory, 'home');
    await fs.mkdir(home);
    const excludes = path.join(home, 'excludes');
    await fs.writeFile(excludes, '*.global\n');
    await fs.writeFile(
      path.join(home, '.gitconfig'),
      `[core]\nexcludesFile = ${excludes}\n`,
    );
    const env = {
      ...process.env,
      HOME: home,
      GIT_DIR: '/does-not-exist',
      GIT_INDEX_FILE: '/does-not-exist',
    };
    expect(
      await getGitIgnoredPaths(repo, ['file.global', 'normal.ts'], env),
    ).toEqual(['file.global']);
  });

  it('retains contained files outside a Git repository', async () => {
    expect(
      await getGitIgnoredPaths(directory, ['normal.ts'], process.env),
    ).toEqual([]);
  });

  it('keeps ignore verdicts when another path crosses a symbolic link', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
    await fs.mkdir(path.join(repo, 'source'));
    await fs.symlink('source', path.join(repo, 'link'), 'dir');
    expect(
      await getGitIgnoredPaths(
        repo,
        ['first.log', 'link/file.ts', 'last.log'],
        process.env,
      ),
    ).toEqual(['first.log', 'last.log']);
  });

  it('uses a linked worktree index and ignore rules', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
    await fs.writeFile(path.join(repo, 'tracked.log'), 'tracked');
    git('add', '-f', '.gitignore', 'tracked.log');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '-m',
      'fixture',
    );
    const worktree = path.join(directory, 'worktree');
    git(
      '-c',
      'core.hooksPath=/dev/null',
      'worktree',
      'add',
      '--quiet',
      '--detach',
      worktree,
    );
    expect(
      await getGitIgnoredPaths(
        worktree,
        ['tracked.log', 'new.log'],
        process.env,
      ),
    ).toEqual(['new.log']);
  });

  it.each([
    ['/outside/file'],
    ['../outside'],
    ['nested/../../outside'],
    ['C:/outside'],
    ['a\\b'],
    ['nul\0file'],
    ['.'],
    [42],
    Array.from({ length: 257 }, () => 'file'),
  ])('rejects invalid path batches: %j', async (...paths) => {
    const { app } = mount();
    expect(
      (
        await request(app)
          .post('/workspaces/selected/git/check-ignore')
          .send({ paths })
      ).status,
    ).toBe(400);
  });

  it('rejects an untrusted, unknown or closed runtime', async () => {
    const { app } = mount(false);
    expect(
      (
        await request(app)
          .post('/workspaces/selected/git/check-ignore')
          .send({ paths: [] })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/workspaces/missing/git/check-ignore')
          .send({ paths: [] })
      ).status,
    ).toBe(400);
    const closed = mount();
    closed.generationGuard.close();
    const response = await request(closed.app)
      .post('/workspaces/selected/git/check-ignore')
      .send({ paths: [] });
    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
    expect(response.headers['retry-after']).toBe('1');
  });

  it('validates the requested cwd instead of falling back to the primary', async () => {
    const { app } = mount();
    expect(
      (
        await request(app)
          .post('/workspaces/selected/git/check-ignore')
          .query({ cwd: directory })
          .send({ paths: [] })
      ).status,
    ).toBe(400);
    await fs.mkdir(path.join(repo, 'nested'));
    await fs.writeFile(path.join(repo, 'nested/.gitignore'), '*.tmp\n');
    const response = await request(app)
      .post('/workspaces/selected/git/check-ignore')
      .query({ cwd: path.join(repo, 'nested') })
      .send({ paths: ['file.tmp'] });
    expect(response.status).toBe(200);
    expect(response.body.ignoredPaths).toEqual(['file.tmp']);
  });
});

describe('getGitIgnoredPaths caching and invalidation', () => {
  it('serves repeated queries from cache and only queries newly unseen paths on partial overlap', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
    const exec = vi.mocked(execFile);
    exec.mockClear();

    const first = await getGitIgnoredPaths(
      repo,
      ['a.log', 'keep.ts'],
      process.env,
    );
    expect(first).toEqual(['a.log']);
    expect(exec).toHaveBeenCalledTimes(1);

    // Exact repeat hits cache with zero git spawns.
    const second = await getGitIgnoredPaths(
      repo,
      ['a.log', 'keep.ts'],
      process.env,
    );
    expect(second).toEqual(['a.log']);
    expect(exec).toHaveBeenCalledTimes(1);

    // Overlapping batch hits cached paths and spawns git only for the miss.
    const third = await getGitIgnoredPaths(
      repo,
      ['a.log', 'keep.ts', 'b.log'],
      process.env,
    );
    expect(third).toEqual(['a.log', 'b.log']);
    expect(exec).toHaveBeenCalledTimes(2);

    // Subsequent repeat of the expanded batch hits cache cleanly.
    const fourth = await getGitIgnoredPaths(
      repo,
      ['a.log', 'keep.ts', 'b.log'],
      process.env,
    );
    expect(fourth).toEqual(['a.log', 'b.log']);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('invalidates immediately when root .gitignore, nested .gitignore, .git/index, info/exclude, or info/sparse-checkout changes', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
    await fs.mkdir(path.join(repo, 'nested'));
    const exec = vi.mocked(execFile);
    exec.mockClear();

    // 1. Root .gitignore edit
    expect(
      await getGitIgnoredPaths(repo, ['a.log', 'a.tmp'], process.env),
    ).toEqual(['a.log']);
    expect(exec).toHaveBeenCalledTimes(1);

    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n*.tmp\n');
    expect(
      await getGitIgnoredPaths(repo, ['a.log', 'a.tmp'], process.env),
    ).toEqual(['a.log', 'a.tmp']);
    expect(exec).toHaveBeenCalledTimes(2);

    // 2. Nested .gitignore creation invalidates only nested paths
    expect(
      await getGitIgnoredPaths(
        repo,
        ['a.log', 'nested/secret.dat'],
        process.env,
      ),
    ).toEqual(['a.log']);
    expect(exec).toHaveBeenCalledTimes(3);

    await fs.writeFile(path.join(repo, 'nested/.gitignore'), '*.dat\n');
    expect(
      await getGitIgnoredPaths(
        repo,
        ['a.log', 'nested/secret.dat'],
        process.env,
      ),
    ).toEqual(['a.log', 'nested/secret.dat']);
    expect(exec).toHaveBeenCalledTimes(4);

    // 3. Staging an ignored file updates .git/index and invalidates immediately
    await fs.writeFile(path.join(repo, 'tracked.log'), 'hello\n');
    expect(
      await getGitIgnoredPaths(repo, ['tracked.log'], process.env),
    ).toEqual(['tracked.log']);
    git('add', '-f', 'tracked.log');
    expect(
      await getGitIgnoredPaths(repo, ['tracked.log'], process.env),
    ).toEqual([]);

    // 4. .git/info/exclude edit invalidates immediately
    const excludePath = path.join(repo, '.git', 'info', 'exclude');
    expect(
      await getGitIgnoredPaths(repo, ['local.exclude'], process.env),
    ).toEqual([]);
    await fs.appendFile(excludePath, '\n*.exclude\n');
    expect(
      await getGitIgnoredPaths(repo, ['local.exclude'], process.env),
    ).toEqual(['local.exclude']);

    // 5. .git/info/sparse-checkout edit invalidates the repo bucket immediately
    const callsBeforeSparse = exec.mock.calls.length;
    expect(
      await getGitIgnoredPaths(repo, ['local.exclude'], process.env),
    ).toEqual(['local.exclude']);
    expect(exec.mock.calls.length).toBe(callsBeforeSparse);

    await fs.writeFile(
      path.join(repo, '.git', 'info', 'sparse-checkout'),
      '/*\n',
    );
    expect(
      await getGitIgnoredPaths(repo, ['local.exclude'], process.env),
    ).toEqual(['local.exclude']);
    expect(exec.mock.calls.length).toBe(callsBeforeSparse + 1);
  });

  it('invalidates on core.excludesFile edits, [include] config edits, worktree config.worktree edits, and isolates HOME envs', async () => {
    const homeA = path.join(directory, 'home-a');
    const homeB = path.join(directory, 'home-b');
    await fs.mkdir(homeA);
    await fs.mkdir(homeB);
    const includedCfg = path.join(homeA, 'extra.gitconfig');
    const excludesA = path.join(homeA, 'global-excludes');
    await fs.writeFile(excludesA, '*.alpha\n');
    await fs.writeFile(includedCfg, `[core]\nexcludesFile = ${excludesA}\n`);
    await fs.writeFile(
      path.join(homeA, '.gitconfig'),
      `[include]\npath = ${includedCfg}\n`,
    );

    const envA = { ...process.env, HOME: homeA };
    const envB = { ...process.env, HOME: homeB };
    const exec = vi.mocked(execFile);
    exec.mockClear();

    expect(await getGitIgnoredPaths(repo, ['x.alpha', 'x.beta'], envA)).toEqual(
      ['x.alpha'],
    );
    expect(exec).toHaveBeenCalledTimes(1);

    // Different HOME does not share cache with envA.
    expect(await getGitIgnoredPaths(repo, ['x.alpha', 'x.beta'], envB)).toEqual(
      [],
    );
    expect(exec).toHaveBeenCalledTimes(2);

    // Cache hit for envA before editing excludesA.
    expect(await getGitIgnoredPaths(repo, ['x.alpha', 'x.beta'], envA)).toEqual(
      ['x.alpha'],
    );
    expect(exec).toHaveBeenCalledTimes(2);

    // Editing the [include]-referenced core.excludesFile invalidates immediately.
    await fs.writeFile(excludesA, '*.alpha\n*.beta\n');
    expect(await getGitIgnoredPaths(repo, ['x.alpha', 'x.beta'], envA)).toEqual(
      ['x.alpha', 'x.beta'],
    );
    expect(exec).toHaveBeenCalledTimes(3);

    // Linked worktree with its own config.worktree and index invalidates cleanly.
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('config', 'extensions.worktreeConfig', 'true');
    await fs.writeFile(path.join(repo, 'base.txt'), 'ok\n');
    git('add', 'base.txt');
    git('commit', '--quiet', '-m', 'init');
    const wt = path.join(directory, 'wt');
    git('worktree', 'add', '--quiet', '--detach', wt);
    const wtExcludes = path.join(directory, 'wt-excludes');
    await fs.writeFile(wtExcludes, '*.wt\n');

    expect(await getGitIgnoredPaths(wt, ['item.wt'], envB)).toEqual([]);
    execFileSync(
      'git',
      ['config', '--worktree', 'core.excludesFile', wtExcludes],
      { cwd: wt },
    );
    expect(await getGitIgnoredPaths(wt, ['item.wt'], envB)).toEqual([
      'item.wt',
    ]);

    // Main worktree `.git/config.worktree` and its `core.excludesFile` also
    // invalidate immediately (both creating config.worktree and editing its
    // target excludes file).
    const mainExcludes = path.join(directory, 'main-wt-excludes');
    await fs.writeFile(mainExcludes, '*.mainwt\n');
    expect(await getGitIgnoredPaths(repo, ['m.mainwt', 'm.foo'], envB)).toEqual(
      [],
    );
    execFileSync(
      'git',
      ['config', '--worktree', 'core.excludesFile', mainExcludes],
      { cwd: repo },
    );
    expect(await getGitIgnoredPaths(repo, ['m.mainwt', 'm.foo'], envB)).toEqual(
      ['m.mainwt'],
    );
    await fs.writeFile(mainExcludes, '*.mainwt\n*.foo\n');
    expect(await getGitIgnoredPaths(repo, ['m.mainwt', 'm.foo'], envB)).toEqual(
      ['m.mainwt', 'm.foo'],
    );
  });

  it('reuses parsed config graph without re-opening unchanged gitconfigs, supports symlinked dotfiles, and fails open on symlinked .git pointers', async () => {
    const homeSym = path.join(directory, 'home-sym');
    const dotfiles = path.join(directory, 'dotfiles');
    await fs.mkdir(homeSym);
    await fs.mkdir(dotfiles);
    const symExcludes = path.join(dotfiles, 'global-ignore');
    await fs.writeFile(symExcludes, '*.dot\n');
    const realGitconfig = path.join(dotfiles, 'gitconfig');
    await fs.writeFile(
      realGitconfig,
      `[core]\nexcludesFile = ${symExcludes}\n`,
    );
    await fs.symlink(realGitconfig, path.join(homeSym, '.gitconfig'));
    const envSym = { ...process.env, HOME: homeSym };

    const exec = vi.mocked(execFile);
    exec.mockClear();
    const openSpy = vi.spyOn(nodeFs.promises, 'open');

    // Cold call parses symlinked ~/.gitconfig and caches both graph and verdict.
    expect(await getGitIgnoredPaths(repo, ['a.dot', 'b.dot2'], envSym)).toEqual(
      ['a.dot'],
    );
    expect(exec).toHaveBeenCalledTimes(1);
    const opensAfterCold = openSpy.mock.calls.length;
    expect(opensAfterCold).toBeGreaterThan(0);

    // Warm hit must not spawn git OR re-open/re-parse unchanged gitconfigs.
    expect(await getGitIgnoredPaths(repo, ['a.dot', 'b.dot2'], envSym)).toEqual(
      ['a.dot'],
    );
    expect(exec).toHaveBeenCalledTimes(1);
    expect(openSpy.mock.calls.length).toBe(opensAfterCold);

    // Editing the symlinked dotfiles excludes target invalidates immediately.
    await fs.writeFile(symExcludes, '*.dot\n*.dot2\n');
    expect(await getGitIgnoredPaths(repo, ['a.dot', 'b.dot2'], envSym)).toEqual(
      ['a.dot', 'b.dot2'],
    );
    expect(exec).toHaveBeenCalledTimes(2);

    // A symlinked `.git` pointer fails open (bypasses cache rather than caching
    // through an unverified symlink pointer).
    const symCheckout = path.join(directory, 'sym-checkout');
    await fs.mkdir(symCheckout);
    const realPtr = path.join(directory, 'dotgit-ptr');
    await fs.writeFile(realPtr, `gitdir: ${path.join(repo, '.git')}\n`);
    await fs.symlink(realPtr, path.join(symCheckout, '.git'));
    const callsBeforeSym = exec.mock.calls.length;
    await getGitIgnoredPaths(symCheckout, ['a.dot'], envSym);
    await getGitIgnoredPaths(symCheckout, ['a.dot'], envSym);
    expect(exec.mock.calls.length).toBe(callsBeforeSym + 2);
  });

  it('invalidates on HEAD-only branch changes (includeIf onbranch) and fails open on %(prefix)/ config paths', async () => {
    const branchHome = path.join(directory, 'home-branch');
    await fs.mkdir(branchHome);
    const branchExcludes = path.join(branchHome, 'branch-excludes');
    const branchCfg = path.join(branchHome, 'branch.gitconfig');
    await fs.writeFile(branchExcludes, '*.br\n');
    await fs.writeFile(branchCfg, `[core]\nexcludesFile = ${branchExcludes}\n`);
    const currentBranch = execFileSync(
      'git',
      ['symbolic-ref', '--short', 'HEAD'],
      { cwd: repo, encoding: 'utf8' },
    ).trim();
    await fs.writeFile(
      path.join(branchHome, '.gitconfig'),
      `[includeIf "onbranch:${currentBranch}"]\npath = ${branchCfg}\n`,
    );
    const envBranch = { ...process.env, HOME: branchHome };
    const exec = vi.mocked(execFile);
    exec.mockClear();

    expect(await getGitIgnoredPaths(repo, ['f.br'], envBranch)).toEqual([
      'f.br',
    ]);
    expect(exec).toHaveBeenCalledTimes(1);

    // HEAD-only branch switch (index untouched) must invalidate immediately.
    git('symbolic-ref', 'HEAD', 'refs/heads/other-branch');
    expect(await getGitIgnoredPaths(repo, ['f.br'], envBranch)).toEqual([]);
    expect(exec).toHaveBeenCalledTimes(2);

    // Switching back restores the ignore verdict immediately.
    git('symbolic-ref', 'HEAD', `refs/heads/${currentBranch}`);
    expect(await getGitIgnoredPaths(repo, ['f.br'], envBranch)).toEqual([
      'f.br',
    ]);
    expect(exec).toHaveBeenCalledTimes(3);

    // `%(prefix)/` include/excludes paths depend on Git's install prefix and
    // must fail open (never serve a cached verdict).
    const prefixHome = path.join(directory, 'home-prefix');
    await fs.mkdir(prefixHome);
    await fs.writeFile(
      path.join(prefixHome, '.gitconfig'),
      '[include]\npath = %(prefix)/etc/extra.gitconfig\n',
    );
    const envPrefix = { ...process.env, HOME: prefixHome };
    const callsBeforePrefix = exec.mock.calls.length;
    await getGitIgnoredPaths(repo, ['keep.ts'], envPrefix);
    await getGitIgnoredPaths(repo, ['keep.ts'], envPrefix);
    expect(exec.mock.calls.length).toBe(callsBeforePrefix + 2);

    // Same-line quoted subsection containing `]` (`[includeIf "onbranch:br]"]
    // path = <cfg>`) must not truncate at the quoted `]`.
    const bracketBranch = 'feat-br]';
    git('symbolic-ref', 'HEAD', `refs/heads/${bracketBranch}`);
    const bracketHome = path.join(directory, 'home-bracket');
    await fs.mkdir(bracketHome);
    const bracketExcludes = path.join(bracketHome, 'bracket-excludes');
    const bracketCfg = path.join(bracketHome, 'bracket.gitconfig');
    await fs.writeFile(bracketExcludes, '*.x\n');
    await fs.writeFile(
      bracketCfg,
      `[core]\nexcludesFile = ${bracketExcludes}\n`,
    );
    await fs.writeFile(
      path.join(bracketHome, '.gitconfig'),
      `[includeIf "onbranch:${bracketBranch}"] path = ${bracketCfg}\n`,
    );
    const envBracket = { ...process.env, HOME: bracketHome };
    const callsBeforeBracket = exec.mock.calls.length;
    expect(await getGitIgnoredPaths(repo, ['a.x', 'b.y'], envBracket)).toEqual([
      'a.x',
    ]);
    expect(exec.mock.calls.length).toBe(callsBeforeBracket + 1);

    await fs.writeFile(bracketExcludes, '*.x\n*.y\n');
    expect(await getGitIgnoredPaths(repo, ['a.x', 'b.y'], envBracket)).toEqual([
      'a.x',
      'b.y',
    ]);
    expect(exec.mock.calls.length).toBe(callsBeforeBracket + 2);
  });

  it('does not cache aborted queries and re-queries after TTL expiration', async () => {
    const actualCp =
      await vi.importActual<typeof import('node:child_process')>(
        'node:child_process',
      );
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
    const exec = vi.mocked(execFile);
    exec.mockClear();

    const controller = new AbortController();
    exec.mockImplementationOnce(((
      file: string,
      args: readonly string[] | undefined,
      options: { signal?: AbortSignal; timeout?: number } | undefined,
      callback: Parameters<typeof execFile>[3],
    ) => {
      const child = actualCp.execFile(file, args, options, callback);
      controller.abort();
      return child;
    }) as typeof execFile);
    expect(
      await getGitIgnoredPaths(repo, ['a.log'], process.env, controller.signal),
    ).toEqual([]);

    // Next non-aborted query must NOT observe a cached empty verdict.
    expect(await getGitIgnoredPaths(repo, ['a.log'], process.env)).toEqual([
      'a.log',
    ]);

    const callsAfterWarm = exec.mock.calls.length;
    const realNow = Date.now;
    const baseTime = realNow();
    vi.spyOn(Date, 'now').mockReturnValue(
      baseTime + GIT_IGNORED_CACHE_TTL_MS + 1,
    );
    expect(await getGitIgnoredPaths(repo, ['a.log'], process.env)).toEqual([
      'a.log',
    ]);
    expect(exec.mock.calls.length).toBe(callsAfterWarm + 1);
  });

  it('captures fingerprints before spawning git so mid-flight .gitignore edits cannot poison the cache', async () => {
    const actualCp =
      await vi.importActual<typeof import('node:child_process')>(
        'node:child_process',
      );
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
    const exec = vi.mocked(execFile);
    exec.mockClear();

    // Let git check-ignore finish reading the pre-edit .gitignore, then mutate
    // .gitignore before settling the probe callback so a post-query fingerprint
    // capture would falsely stamp pre-edit verdicts under the post-edit sig.
    exec.mockImplementationOnce(((
      file: string,
      args: readonly string[] | undefined,
      options: Parameters<typeof execFile>[2],
      callback: (
        error: Parameters<NonNullable<Parameters<typeof execFile>[3]>>[0],
        stdout: string,
        stderr: string,
      ) => void,
    ) =>
      actualCp.execFile(file, args, options, (error, stdout, stderr) => {
        void fs
          .writeFile(path.join(repo, '.gitignore'), '*.log\n*.tmp\n')
          .then(() => callback(error, String(stdout), String(stderr)));
      })) as typeof execFile);

    const first = await getGitIgnoredPaths(
      repo,
      ['a.log', 'a.tmp'],
      process.env,
    );
    expect(first).toEqual(['a.log']);
    expect(exec).toHaveBeenCalledTimes(1);

    // Next poll must observe the post-edit .gitignore signature mismatch,
    // re-spawn git, and return the updated verdict.
    const second = await getGitIgnoredPaths(
      repo,
      ['a.log', 'a.tmp'],
      process.env,
    );
    expect(second).toEqual(['a.log', 'a.tmp']);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('caches >64 KiB .git/config repos and isolates >1 MiB fallback probes across .gitignore edits', async () => {
    const cfgPath = path.join(repo, '.git', 'config');
    const query = (paths: string[]) =>
      getGitIgnoredPaths(repo, paths, process.env);
    const stanzas = (prefix: string, n: number) =>
      Array.from(
        { length: n },
        (_, i) =>
          `[branch "${prefix}-${i}"]\n\tremote = origin\n\tmerge = refs/heads/${prefix}-${i}\n`,
      ).join('');
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
    await fs.appendFile(cfgPath, stanzas('p', 1200));
    expect((await fs.stat(cfgPath)).size).toBeGreaterThan(64 * 1024);

    const exec = vi.mocked(execFile);
    exec.mockClear();
    expect(await query(['a.log', 'a.ts'])).toEqual(['a.log']);
    expect(await query(['a.log', 'a.ts'])).toEqual(['a.log']);
    expect(exec).toHaveBeenCalledTimes(1);

    await fs.appendFile(cfgPath, stanzas('big', 15000));
    expect((await fs.stat(cfgPath)).size).toBeGreaterThan(1024 * 1024);

    exec.mockClear();
    const actualCp =
      await vi.importActual<typeof import('node:child_process')>(
        'node:child_process',
      );
    type ExecCb = (
      error: Parameters<NonNullable<Parameters<typeof execFile>[3]>>[0],
      stdout: string,
      stderr: string,
    ) => void;
    const interceptOnce = (wrap: (done: () => void) => void) => {
      exec.mockImplementationOnce(((
        file: string,
        args: readonly string[] | undefined,
        options: Parameters<typeof execFile>[2],
        callback: ExecCb,
      ) =>
        actualCp.execFile(file, args, options, (error, stdout, stderr) =>
          wrap(() => callback(error, String(stdout), String(stderr))),
        )) as typeof execFile);
    };
    const defer = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const firstReady = defer();
    const firstGate = defer();
    interceptOnce((done) => {
      firstReady.resolve();
      void firstGate.promise.then(done);
    });

    const p1 = query(['a.log', 'a.tmp']);
    await firstReady.promise;
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n*.tmp\n');
    interceptOnce((done) => setTimeout(done, 25));
    const [pAfter1, pAfter2] = await Promise.all([
      query(['a.log', 'a.tmp']),
      query(['a.tmp', 'a.log']),
    ]);
    firstGate.resolve();
    expect(await p1).toEqual(['a.log']);
    expect(pAfter1).toEqual(['a.log', 'a.tmp']);
    expect(pAfter2).toEqual(['a.tmp', 'a.log']);
    expect(exec).toHaveBeenCalledTimes(2);
  });
});
