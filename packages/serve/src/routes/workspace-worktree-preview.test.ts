/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseGitWorktreeList } from '@qwen-code/qwen-code-core/utils/git-worktrees.js';
import {
  artifactPathKey,
  InventoryBudget,
  isReclaimableWorktreeDirName,
  previewFileBytes,
} from '../daemon-storage-inventory.js';
import {
  matchesWorktreePath,
  worktreePathKey,
} from './workspace-worktree-preview.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { workspaceChatsDirs } from '../workspace-runtime-storage.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './workspace-git-worktrees.js';

let root: string;
let target: string;
let runtime: WorkspaceRuntime;
const url = '/workspaces/selected/git/worktrees/storage-preview';
const sessions = vi.fn(
  (): Array<{ sessionId: string; worktree: { path: string } }> => [],
);

function mount(...siblings: WorkspaceRuntime[]) {
  return request(createApp(createWorkspaceRegistry([runtime, ...siblings])));
}

function createApp(registry: ReturnType<typeof createWorkspaceRegistry>) {
  const app = express();
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry: registry,
    sendBridgeError,
    mutate: () => (_req, _res, next) => next(),
  });
  return app;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'c1-preview-')));
  const env = {
    ...process.env,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(root, 'empty-config'),
  };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, stdio: 'pipe', env });
  git('init');
  fs.writeFileSync(path.join(root, '.gitignore'), 'dist/\n');
  git('add', '.gitignore');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=c1@example.invalid',
    'commit',
    '-m',
    'base',
  );
  target = path.join(root, '.qwen', 'worktrees', 'check');
  git('worktree', 'add', '--detach', target);
  fs.mkdirSync(path.join(target, 'dist'));
  fs.writeFileSync(path.join(target, 'dist', 'data'), 'a'.repeat(4096));
  runtime = {
    workspaceCwd: root,
    workspaceId: 'selected',
    trusted: true,
    primary: true,
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: env },
    sessionRuntimeBaseDir: path.join(root, 'runtime'),
    bridge: { listWorkspaceSessions: sessions, publishWorkspaceEvent: vi.fn() },
  } as unknown as WorkspaceRuntime;
});

afterEach(() => {
  vi.restoreAllMocks();
  sessions.mockReset();
  fs.rmSync(root, { recursive: true, force: true });
});

function record(name: string, archived = false, removed = false) {
  const dir = workspaceChatsDirs(runtime)[archived ? 1 : 0];
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, name + '.worktree.json'),
    JSON.stringify({
      slug: 'check',
      worktreePath: target,
      worktreeBranch: 'check',
      originalCwd: root,
      originalBranch: 'main',
      originalHeadCommit: 'a'.repeat(40),
      ...(removed
        ? { worktreeRemoved: { archiveKey: 'a.worktree-snapshot.tar.gz' } }
        : {}),
    }),
  );
}

function gitInTarget(...args: string[]) {
  return execFileSync('git', args, {
    cwd: target,
    env: runtime.env.effectiveEnv,
    encoding: 'utf8',
  });
}

function commitTarget() {
  gitInTarget(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=c1@example.invalid',
    'commit',
    '-m',
    'tracked',
  );
}

function stageGitlink(link: string) {
  const head = gitInTarget('rev-parse', 'HEAD').trim();
  gitInTarget('update-index', '--add', '--cacheinfo', `160000,${head},${link}`);
}

describe('workspace storage preview', () => {
  it('selects only the subdirectory workspace even when a repo-top name matches', async () => {
    const cwd = path.join(root, 'packages/app');
    fs.mkdirSync(cwd, { recursive: true });
    runtime = { ...runtime, workspaceCwd: cwd };
    const app = mount();
    const missing = await app.get(url + '?name=check').expect(200);
    expect(missing.body).toMatchObject({
      directory: 'missing',
      bytes: null,
      reviewBytes: null,
      reasons: [],
    });
    target = path.join(cwd, '.qwen/worktrees/check');
    execFileSync('git', ['worktree', 'add', '--detach', target], {
      cwd,
      env: runtime.env.effectiveEnv,
      stdio: 'pipe',
    });
    fs.mkdirSync(path.join(target, 'dist'));
    fs.writeFileSync(path.join(target, 'dist/data'), 'b'.repeat(8192));
    const selected = await app.get(url + '?name=check').expect(200);
    expect(selected.body).toMatchObject({
      directory: 'present',
      reviewBytes: 8192,
      reasons: [],
    });
  });

  it('matches only separator variants of Windows porcelain paths', () => {
    const [entry] = parseGitWorktreeList(
      'worktree C:/Repo/app/check\0detached\0\0',
    );
    const native = path.win32.join('C:/Repo/app', 'check');
    expect(matchesWorktreePath(entry.path, native, path.win32.sep)).toBe(true);
    for (const candidate of [
      'D:/Repo/app/check',
      'C:/Repo/app/Check',
      'C:/Repo/app/check2',
      'C:/Repo/app/other/../check',
    ]) {
      expect(matchesWorktreePath(candidate, native, path.win32.sep)).toBe(
        false,
      );
    }
    expect(matchesWorktreePath('/repo/a\\b', '/repo/a/b', path.posix.sep)).toBe(
      false,
    );
  });

  it('normalizes platform path identity without conflating distinct paths', () => {
    expect(worktreePathKey('C:/Repo/File', 'win32')).toBe(
      worktreePathKey('c:\\repo\\file', 'win32'),
    );
    expect(worktreePathKey('C:/Repo/Cafe\u0301', 'win32')).not.toBe(
      worktreePathKey('c:\\repo\\café', 'win32'),
    );
    expect(worktreePathKey('/repo/é', 'darwin')).toBe(
      worktreePathKey('/repo/e\u0301', 'darwin'),
    );
    expect(worktreePathKey('/repo/é', 'linux')).not.toBe(
      worktreePathKey('/repo/e\u0301', 'linux'),
    );
    expect(artifactPathKey('Cafe\u0301', 'win32')).toBe('cafe\u0301');
    expect(artifactPathKey('Cafe\u0301', 'darwin')).toBe('café');
    expect(artifactPathKey('Cafe\u0301', 'linux')).toBe('Cafe\u0301');
  });

  it('treats artifact directory names and unavailable allocation conservatively', () => {
    expect(isReclaimableWorktreeDirName('Dist', 'win32')).toBe(true);
    expect(isReclaimableWorktreeDirName('Dist', 'darwin')).toBe(true);
    expect(isReclaimableWorktreeDirName('Dist', 'linux')).toBe(false);
    expect(previewFileBytes({ size: 4096, blocks: 0 })).toBe(4096);
    expect(previewFileBytes({ size: 4096, blocks: 8 })).toBe(4096);
    expect(previewFileBytes({ size: 8192, blocks: 8 })).toBe(4096);
  });

  it('canonicalizes a contained default prefix and counts lexical history', async () => {
    const parent = path.dirname(target);
    const moved = path.join(root, 'inside');
    fs.renameSync(parent, moved);
    fs.symlinkSync(moved, parent, 'junction');
    target += path.sep;
    record('active');
    const app = mount();
    const response = await app.get(url + '?name=check').expect(200);
    expect(response.body).toMatchObject({
      directory: 'present',
      history: { active: 1 },
      reasons: ['active-binding'],
      reviewBytes: null,
    });
    expect(response.body.bytes).toBeGreaterThan(4096);
    fs.writeFileSync(
      path.join(root, '.qwen/settings.json'),
      JSON.stringify({ worktree: { root: 'inside' } }),
    );
    const configured = await app.get(url + '?name=check').expect(200);
    expect(configured.body).toEqual(response.body);
  });

  it('keeps default-root bindings only when the configured root names the same directory', async () => {
    record('active');
    const inside = path.join(root, 'inside');
    const other = path.join(inside, 'check');
    execFileSync('git', ['worktree', 'add', '--detach', other], {
      cwd: root,
      env: runtime.env.effectiveEnv,
      stdio: 'pipe',
    });
    fs.mkdirSync(path.join(other, 'dist'));
    fs.writeFileSync(path.join(other, 'dist/data'), 'abc');
    fs.writeFileSync(
      path.join(root, '.qwen/settings.json'),
      JSON.stringify({ worktree: { root: 'inside' } }),
    );
    const app = mount();
    const distinct = await app.get(url + '?name=check').expect(200);
    expect(distinct.body).toMatchObject({
      history: { active: 0 },
      reviewBytes: 3,
    });

    const parent = path.dirname(target);
    fs.renameSync(parent, path.join(root, 'previous'));
    fs.symlinkSync(inside, parent, 'junction');
    const same = await app.get(url + '?name=check').expect(200);
    expect(same.body).toMatchObject({
      history: { active: 1 },
      reasons: ['active-binding', 'unknown'],
      reviewBytes: null,
    });
  });

  it('rejects invalid roots and custom symlink prefixes without falling back', async () => {
    fs.symlinkSync(path.dirname(target), path.join(root, 'custom'), 'junction');
    for (const value of ['../escape', 'custom']) {
      fs.writeFileSync(
        path.join(root, '.qwen/settings.json'),
        JSON.stringify({ worktree: { root: value } }),
      );
      const response = await mount()
        .get(url + '?name=check')
        .expect(400);
      expect(response.body).toEqual({ code: 'invalid_worktree_root' });
    }
  });

  it('does not treat an ordinary HEAD file as a bare repository', async () => {
    fs.writeFileSync(path.join(target, 'dist/HEAD'), 'ordinary');
    const response = await mount()
      .get(url + '?name=check')
      .expect(200);
    expect(response.body.reviewBytes).toBe(4104);
  });

  it('does not treat root files named HEAD, objects and refs as a bare repository', async () => {
    fs.mkdirSync(path.join(target, 'objects'));
    fs.mkdirSync(path.join(target, 'refs'));
    fs.writeFileSync(path.join(target, 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(target, 'objects/data'), 'object');
    fs.writeFileSync(path.join(target, 'refs/data'), 'ref');
    gitInTarget('add', 'HEAD', 'objects/data', 'refs/data');
    commitTarget();
    const response = await mount()
      .get(url + '?name=check')
      .expect(200);
    expect(response.body).toMatchObject({
      dirty: false,
      reasons: [],
      reviewBytes: 4096,
    });
  });

  it('does not follow a default root redirected to the parent workspace', async () => {
    const cwd = path.join(root, 'app');
    fs.mkdirSync(path.join(cwd, '.qwen'), { recursive: true });
    fs.symlinkSync(
      path.dirname(target),
      path.join(cwd, '.qwen/worktrees'),
      'junction',
    );
    runtime = { ...runtime, workspaceCwd: cwd };
    const response = await mount()
      .get(url + '?name=check')
      .expect(200);
    expect(response.body).toMatchObject({
      directory: 'unknown',
      dirty: null,
      bytes: null,
      reviewBytes: null,
    });
  });

  it.each(['BISECT_LOG', 'modules'])(
    'protects clean checkout with admin marker %s',
    async (marker) => {
      const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
        cwd: target,
        encoding: 'utf8',
        env: runtime.env.effectiveEnv,
      }).trim();
      if (marker === 'modules')
        fs.mkdirSync(path.join(gitDir, 'modules', 'retained'), {
          recursive: true,
        });
      else fs.writeFileSync(path.join(gitDir, marker), '# bisect');
      const response = await mount()
        .get(url + '?name=check')
        .expect(200);
      expect(response.body).toMatchObject({
        dirty: false,
        reasons: [
          marker === 'modules' ? 'nested-repository' : 'operation-in-progress',
        ],
        reviewBytes: null,
      });
    },
  );

  it('stops before listing another runtime or inspecting a session when budget expires', async () => {
    const registry = createWorkspaceRegistry([runtime]);
    const app = request(createApp(registry));
    const managed = registry.listManaged();
    const stop = () =>
      vi.spyOn(InventoryBudget.prototype, 'consume').mockReturnValue(false);
    vi.spyOn(registry, 'listManaged').mockImplementationOnce(() => {
      stop();
      return managed;
    });
    const stopped = await app.get(url + '?name=check').expect(200);
    expect(sessions).not.toHaveBeenCalled();
    expect(stopped.body.reviewBytes).toBeNull();
    vi.restoreAllMocks();
    const read = vi.fn(() => ({ path: target }));
    sessions.mockImplementationOnce(() => {
      stop();
      return [
        {
          sessionId: 'live',
          get worktree() {
            return read();
          },
        },
      ];
    });
    const held = await app.get(url + '?name=check').expect(200);
    expect(sessions).toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(held.body.reviewBytes).toBeNull();
  });

  it('stops the live scan on a response close', async () => {
    const app = express();
    const read = vi.fn(() => ({ path: target }));
    app.use((_req, res, next) => {
      sessions.mockImplementationOnce(() => {
        res.status(204).end();
        res.emit('close');
        return [
          {
            sessionId: 'live',
            get worktree() {
              return read();
            },
          },
        ];
      });
      next();
    });
    app.use(createApp(createWorkspaceRegistry([runtime])));
    await request(app)
      .get(url + '?name=check')
      .expect(204);
    expect(sessions).toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('measures only exclusive artifacts and suppresses the preview for hidden untracked changes', async () => {
    const dist = path.join(target, 'dist');
    fs.linkSync(path.join(target, '.gitignore'), path.join(dist, 'linked'));
    fs.symlinkSync(root, path.join(dist, 'alias'), 'junction');
    const app = mount();
    const clean = await app.get(url + '?name=check').expect(200);
    expect(clean.body).toMatchObject({
      directory: 'present',
      history: { active: 0, archived: 0, removed: 0 },
      dirty: false,
      reasons: [],
      reviewBytes: 4096,
    });
    expect(clean.body.bytes).toBeGreaterThan(clean.body.reviewBytes);
    execFileSync('git', ['config', 'status.showUntrackedFiles', 'no'], {
      cwd: root,
    });
    fs.writeFileSync(path.join(target, 'new'), 'dirty');
    const dirty = await app.get(url + '?name=check').expect(200);
    expect(dirty.body.bytes).toBe(clean.body.bytes + 5);
    expect(dirty.body).toMatchObject({
      dirty: true,
      reasons: ['dirty'],
      reviewBytes: null,
    });
    expect(fs.readFileSync(path.join(dist, 'data'), 'utf8')).toBe(
      'a'.repeat(4096),
    );
  });

  it('withholds the estimate when assume-unchanged hides work from status', async () => {
    fs.appendFileSync(path.join(target, '.gitignore'), 'changed\n');
    gitInTarget('update-index', '--assume-unchanged', '.gitignore');
    const response = await mount()
      .get(url + '?name=check')
      .expect(200);
    expect(response.body).toMatchObject({
      dirty: false,
      reasons: ['unknown'],
      reviewBytes: null,
    });
  });

  it('ignores a redirected core.worktree when checking status', async () => {
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.copyFileSync(
      path.join(target, '.gitignore'),
      path.join(elsewhere, '.gitignore'),
    );
    gitInTarget('config', 'extensions.worktreeConfig', 'true');
    gitInTarget('config', '--worktree', 'core.worktree', elsewhere);
    fs.appendFileSync(path.join(target, '.gitignore'), 'changed\n');
    const response = await mount()
      .get(url + '?name=check')
      .expect(200);
    expect(response.body).toMatchObject({
      dirty: true,
      reasons: ['dirty'],
      reviewBytes: null,
    });
  });

  it('treats mixed-case Git metadata as a blocker without folding checkout identity', async () => {
    fs.mkdirSync(path.join(target, 'dist/.GIT'));
    const response = await mount()
      .get(url + '?name=check')
      .expect(200);
    expect(response.body).toMatchObject({
      reasons: ['unknown'],
      bytes: null,
      reviewBytes: null,
    });
  });

  it('withholds the estimate for a bare repository in ignored output', async () => {
    execFileSync('git', ['init', '--bare', '-q', 'dist/archive'], {
      cwd: target,
      env: runtime.env.effectiveEnv,
    });
    const response = await mount()
      .get(url + '?name=check')
      .expect(200);
    expect(response.body).toMatchObject({
      dirty: false,
      reasons: ['unknown'],
      bytes: null,
      reviewBytes: null,
    });
  });

  it.each(['dist', 'vendor'])(
    'withholds artifacts at or inside an uninitialized gitlink at %s',
    async (link) => {
      if (link === 'vendor') {
        fs.mkdirSync(path.join(target, link));
        fs.renameSync(
          path.join(target, 'dist'),
          path.join(target, link, 'dist'),
        );
      }
      stageGitlink(link);
      commitTarget();
      const response = await mount()
        .get(url + '?name=check')
        .expect(200);
      expect(response.body).toMatchObject({
        dirty: false,
        reasons: ['tracked-artifacts'],
        reviewBytes: null,
      });
    },
  );

  it('ignores an unrelated gitlink and a tracked file named dist', async () => {
    fs.mkdirSync(path.join(target, 'bin'));
    fs.writeFileSync(path.join(target, 'bin/dist'), 'script');
    gitInTarget('add', 'bin/dist');
    fs.mkdirSync(path.join(target, 'vendor'));
    stageGitlink('vendor');
    commitTarget();
    const response = await mount()
      .get(url + '?name=check')
      .expect(200);
    expect(response.body).toMatchObject({ reasons: [], reviewBytes: 4096 });
  });

  it.each([
    [0, 'dist'],
    [4096, 'dist'],
  ] as const)(
    'does not count committed build outputs (%i bytes under %s) as disposable',
    async (size, dir) => {
      fs.truncateSync(path.join(target, 'dist/data'), size);
      gitInTarget('add', '-f', `${dir}/data`);
      commitTarget();
      const response = await mount()
        .get(url + '?name=check')
        .expect(200);
      expect(response.body).toMatchObject({
        dirty: false,
        reasons: ['tracked-artifacts'],
        reviewBytes: null,
      });
    },
  );

  it('blocks registered descendants and never scans unregistered directories', async () => {
    const sibling = {
      ...runtime,
      workspaceId: 'sibling',
      workspaceCwd: path.join(target, 'dist'),
      primary: false,
    };
    const app = mount(sibling);
    const held = await app.get(url + '?name=check').expect(200);
    expect(held.body).toMatchObject({
      reasons: ['registered-workspace'],
      reviewBytes: null,
    });
    expect(held.text).not.toContain(sibling.workspaceCwd);
    fs.mkdirSync(path.join(path.dirname(target), 'unlisted'));
    const other = await app.get(url + '?name=unlisted').expect(200);
    expect(other.body).toMatchObject({
      directory: 'present',
      dirty: null,
      reasons: ['unknown'],
      bytes: null,
      reviewBytes: null,
    });
  });

  it('keeps removed history distinct from missing disk', async () => {
    target = path.join(path.dirname(target), 'gone');
    record('old', true, true);
    const response = await mount()
      .get(url + '?name=gone')
      .expect(200);
    expect(response.body).toMatchObject({
      history: { removed: 1, active: 0, archived: 0 },
      directory: 'missing',
      reasons: [],
      bytes: null,
      reviewBytes: null,
    });
  });

  it('reports shared and live bindings without session identities', async () => {
    record('a');
    record('b', true);
    sessions.mockReturnValue([
      { sessionId: 'private', worktree: { path: target } },
    ]);
    const response = await mount()
      .get(url + '?name=check')
      .expect(200);
    expect(response.body).toMatchObject({
      history: { active: 1, archived: 1 },
      reasons: expect.arrayContaining(['shared', 'in-use']),
      reviewBytes: null,
    });
    expect(response.text).not.toContain('private');
  });

  it('withholds estimates for incomplete history and depth exhaustion', async () => {
    const dir = workspaceChatsDirs(runtime)[0];
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'bad.worktree.json'), '{');
    const app = mount();
    const invalid = await app.get(url + '?name=check').expect(200);
    expect(invalid.body).toMatchObject({
      history: null,
      reviewBytes: null,
      reasons: ['unknown'],
    });
    fs.mkdirSync(path.join(target, 'dist/a/b/c/d/e/f/g/h/i'), {
      recursive: true,
    });
    const deep = await app.get(url + '?name=check').expect(200);
    expect(deep.body.bytes).toBeNull();
  });

  it('rejects traversal, unknown selectors, untrusted runtimes and linked directories', async () => {
    const app = mount();
    await app.get(url + '?name=..%2Foutside').expect(400);
    await app.get(url + '?name=a&name=b').expect(400);
    await app.get(url.replace('selected', 'other') + '?name=check').expect(400);
    target = path.join(path.dirname(target), 'other');
    record('linked');
    fs.symlinkSync(root, target, 'junction');
    const linked = await app.get(url + '?name=other').expect(200);
    expect(linked.body).toMatchObject({
      history: { active: 1 },
      reasons: ['active-binding', 'unknown'],
      directory: 'unknown',
      bytes: null,
      reviewBytes: null,
    });
    runtime = { ...runtime, trusted: false };
    await mount()
      .get(url + '?name=check')
      .expect(403);
  });
});
