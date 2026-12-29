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
  const app = express();
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([runtime, ...siblings]),
    sendBridgeError,
    mutate: () => (_req, _res, next) => next(),
  });
  return request(app);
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

describe('workspace storage preview', () => {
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
    execFileSync('git', ['config', 'status.showUntrackedFiles', 'no'], {
      cwd: root,
    });
    fs.writeFileSync(path.join(target, 'new'), 'dirty');
    const dirty = await app.get(url + '?name=check').expect(200);
    expect(dirty.body).toMatchObject({
      dirty: true,
      reasons: ['dirty'],
      reviewBytes: null,
    });
    expect(fs.readFileSync(path.join(dist, 'data'), 'utf8')).toBe(
      'a'.repeat(4096),
    );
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

  it('does not count committed build outputs as disposable', async () => {
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: target, env: runtime.env.effectiveEnv });
    git('add', '-f', 'dist/data');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=c1@example.invalid',
      'commit',
      '-m',
      'tracked',
    );
    const response = await mount()
      .get(url + '?name=check')
      .expect(200);
    expect(response.body).toMatchObject({
      dirty: false,
      reasons: ['tracked-artifacts'],
      reviewBytes: null,
    });
  });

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
    fs.symlinkSync(root, path.join(path.dirname(target), 'other'), 'junction');
    const linked = await app.get(url + '?name=other').expect(200);
    expect(linked.body).toMatchObject({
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
