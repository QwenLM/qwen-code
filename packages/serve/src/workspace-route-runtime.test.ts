/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initializeLazyCheckout,
  isLazyWorktree,
} from '@qwen-code/qwen-code-core/services/lazy-worktree.js';
import {
  createSingleWorkspaceRegistry,
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import {
  canonicalizeWorkspace,
  canonicalizeWorkspaceAsync,
} from './acp-session-bridge.js';

vi.mock('./acp-session-bridge.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./acp-session-bridge.js')>();
  return {
    ...actual,
    canonicalizeWorkspace: vi.fn(actual.canonicalizeWorkspace),
    canonicalizeWorkspaceAsync: vi.fn(actual.canonicalizeWorkspaceAsync),
  };
});
import {
  captureWorkspaceEntryCurrency,
  createDaemonTelemetryWorkspaceResolver,
  resolveContainedCwd,
  resolveContainedCwdOrFail,
  resolveSessionManagedGitCwd,
  resolveSessionManagedGitCwdForRoute,
  resolveRegisteredWorkspaceRuntimeByPathSelector,
  resolveTrustedRuntime,
  resolveWorkspaceEntryBySelector,
  resolveWorkspaceEntryBySelectorAsync,
  resolveWorkspaceEntryForDiagnostics,
  resolveWorkspaceEntryFromParam,
  resolveWorkspaceRuntimeFromParam,
  resolveWorkspaceRuntimeFromParamAsync,
  resolveWorkspaceRuntimeWithLiveCompatibilityFromParam,
} from './workspace-route-runtime.js';
import { createWorkspaceRuntimeSessionService } from './workspace-runtime-storage.js';
import { arePermissionBitsEnforced } from './support/test-utils/permission-bits.js';

function fakeReq(cwd?: unknown): Request {
  return { query: cwd !== undefined ? { cwd } : {} } as Request;
}

describe('resolveContainedCwd', () => {
  let workspace: string;
  let outside: string;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-'));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('returns workspaceCwd when cwd is absent', () => {
    expect(resolveContainedCwd(fakeReq(), workspace)).toBe(workspace);
  });

  it('returns workspaceCwd when cwd is an empty string', () => {
    expect(resolveContainedCwd(fakeReq(''), workspace)).toBe(workspace);
  });

  it('returns workspaceCwd when cwd is not a string (array)', () => {
    expect(resolveContainedCwd(fakeReq(['a', 'b']), workspace)).toBe(workspace);
  });

  it('returns the resolved path for a valid subdirectory', () => {
    const sub = path.join(workspace, 'sub');
    fs.mkdirSync(sub);
    expect(resolveContainedCwd(fakeReq(sub), workspace)).toBe(
      fs.realpathSync(sub),
    );
  });

  it('returns the resolved path for a contained directory starting with dotdot', () => {
    const sub = path.join(workspace, '..build');
    fs.mkdirSync(sub);
    expect(resolveContainedCwd(fakeReq(sub), workspace)).toBe(
      fs.realpathSync(sub),
    );
  });

  it('accepts the workspace root itself', () => {
    expect(resolveContainedCwd(fakeReq(workspace), workspace)).toBe(
      fs.realpathSync(workspace),
    );
  });

  it('returns workspaceCwd for a path outside the workspace', () => {
    expect(resolveContainedCwd(fakeReq(outside), workspace)).toBe(workspace);
  });

  it('returns workspaceCwd for a symlink escaping the workspace', () => {
    const link = path.join(workspace, 'link');
    fs.symlinkSync(outside, link);
    expect(resolveContainedCwd(fakeReq(link), workspace)).toBe(workspace);
  });

  it('returns workspaceCwd when the path does not exist', () => {
    const missing = path.join(workspace, 'missing');
    expect(resolveContainedCwd(fakeReq(missing), workspace)).toBe(workspace);
  });
});

describe('resolveContainedCwdOrFail', () => {
  let workspace: string;
  let outside: string;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-'));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('returns workspaceCwd when cwd is genuinely absent', () => {
    expect(resolveContainedCwdOrFail(fakeReq(), workspace)).toBe(workspace);
  });

  it('fails closed when cwd is an array (a duplicated ?cwd= param)', () => {
    expect(
      resolveContainedCwdOrFail(fakeReq(['/a', '/b']), workspace),
    ).toBeNull();
  });

  it('fails closed when cwd is an empty string', () => {
    expect(resolveContainedCwdOrFail(fakeReq(''), workspace)).toBeNull();
  });

  it('fails closed when cwd is an object', () => {
    expect(resolveContainedCwdOrFail(fakeReq({}), workspace)).toBeNull();
  });

  it('returns the resolved path for a valid contained cwd', () => {
    const sub = path.join(workspace, 'sub');
    fs.mkdirSync(sub);
    expect(resolveContainedCwdOrFail(fakeReq(sub), workspace)).toBe(
      fs.realpathSync(sub),
    );
  });

  it('returns the resolved path for a contained cwd starting with dotdot', () => {
    const sub = path.join(workspace, '..build');
    fs.mkdirSync(sub);
    expect(resolveContainedCwdOrFail(fakeReq(sub), workspace)).toBe(
      fs.realpathSync(sub),
    );
  });

  it('fails closed for a cwd that escapes the workspace', () => {
    expect(resolveContainedCwdOrFail(fakeReq(outside), workspace)).toBeNull();
  });

  it('fails closed for a symlink escaping the workspace', () => {
    const link = path.join(workspace, 'link');
    fs.symlinkSync(outside, link);
    expect(resolveContainedCwdOrFail(fakeReq(link), workspace)).toBeNull();
  });

  it('fails closed when the path does not exist', () => {
    const missing = path.join(workspace, 'missing');
    expect(resolveContainedCwdOrFail(fakeReq(missing), workspace)).toBeNull();
  });
});

describe('resolveSessionManagedGitCwd', () => {
  let repo: string;
  let runtimeBase: string;
  const sessionId = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-git-cwd-'));
    runtimeBase = fs.mkdtempSync(
      path.join(os.tmpdir(), 'managed-git-runtime-'),
    );
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repo,
    });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
    execFileSync(
      'git',
      ['config', 'core.hooksPath', path.join(runtimeBase, 'empty-hooks')],
      { cwd: repo },
    );
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: repo });
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(runtimeBase, { recursive: true, force: true });
  });

  function bindWorktree(worktree: string, branch: string) {
    fs.writeFileSync(path.join(worktree, '.qwen-session'), sessionId);
    const runtime = {
      workspaceId: 'primary',
      workspaceCwd: repo,
      sessionRuntimeBaseDir: runtimeBase,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionExecutionSnapshot: () => ({
          workspaceCwd: repo,
          effectiveCwd: worktree,
          worktree: {
            slug: 'branch-a',
            path: worktree,
            branch,
          },
        }),
      },
    } as unknown as WorkspaceRuntime;
    const sidecarPath =
      createWorkspaceRuntimeSessionService(runtime).getWorktreeSessionPath(
        sessionId,
      );
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({
        slug: 'branch-a',
        worktreePath: worktree,
        worktreeBranch: branch,
        originalCwd: repo,
        originalBranch: 'main',
        originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: repo,
          encoding: 'utf8',
        }).trim(),
      }),
    );

    return { runtime, sidecarPath };
  }

  it.skipIf(process.platform === 'win32')(
    'resolves a deferred Git subdirectory only for its owner and checks it out on mutation',
    async () => {
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
      fs.mkdirSync(path.join(repo, 'src', 'lib'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src/lib/a.ts'), 'export {};\n');
      git('add', 'src');
      git('commit', '-qm', 'source');
      const worktree = path.join(
        fs.realpathSync(repo),
        '.qwen/worktrees/branch-a',
      );
      fs.mkdirSync(path.dirname(worktree), { recursive: true });
      git('worktree', 'add', '-q', '--detach', '--no-checkout', worktree);
      await initializeLazyCheckout(worktree, git('rev-parse', 'HEAD'), {
        deferred: ['base.txt', 'src/lib/a.ts'],
      });
      const { runtime } = bindWorktree(worktree, '');
      const cwd = path.join(worktree, 'src/lib');
      const request = (method: string, dir = cwd, owner = sessionId) =>
        ({
          method,
          query: { cwd: dir, sessionId: owner },
        }) as unknown as Request;
      const resolve = (req: Request) =>
        resolveSessionManagedGitCwd(req, runtime);
      expect(fs.existsSync(cwd)).toBe(false);
      expect(
        await resolve(
          request('POST', cwd, '22222222-2222-4222-8222-222222222222'),
        ),
      ).toBeNull();
      expect(
        await resolve(request('POST', path.join(cwd, 'missing'))),
      ).toBeNull();
      expect(await resolve(request('GET', path.join(cwd, 'a.ts')))).toBeNull();
      expect(
        await resolveSessionManagedGitCwd(request('GET'), runtime, true),
      ).toBeNull();
      expect(await resolve(request('GET'))).toBe(worktree);
      expect(await isLazyWorktree(worktree)).toBe(true);
      expect(fs.existsSync(cwd)).toBe(false);
      expect(await resolve(request('POST'))).toBe(cwd);
      expect(fs.readFileSync(path.join(cwd, 'a.ts'), 'utf8')).toBe(
        'export {};\n',
      );
      expect(await isLazyWorktree(worktree)).toBe(false);
    },
  );

  it('authorizes only the live session that owns the managed worktree', async () => {
    const worktree = path.join(repo, '.qwen', 'worktrees', 'branch-a');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    execFileSync(
      'git',
      ['worktree', 'add', '-q', '-b', 'worktree-branch-a', worktree, 'HEAD'],
      { cwd: repo },
    );
    const { runtime, sidecarPath } = bindWorktree(
      worktree,
      'worktree-branch-a',
    );
    const owned = {
      query: { cwd: worktree, sessionId },
    } as unknown as Request;
    expect(await resolveSessionManagedGitCwd(owned, runtime)).toBe(
      fs.realpathSync(worktree),
    );
    const legacy = fakeReq(worktree);
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBe(
      fs.realpathSync(worktree),
    );

    const getSnapshot = vi.spyOn(runtime.bridge, 'getSessionExecutionSnapshot');
    for (const invalidSessionId of [
      '',
      'not-a-session',
      [sessionId, sessionId],
      '22222222-2222-4222-8222-222222222222',
    ]) {
      expect(
        await resolveSessionManagedGitCwd(
          {
            query: { cwd: worktree, sessionId: invalidSessionId },
          } as unknown as Request,
          runtime,
        ),
      ).toBeNull();
    }
    getSnapshot.mockImplementationOnce(() => {
      throw new Error('Session not live');
    });
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();
    const snapshot = runtime.bridge.getSessionExecutionSnapshot(sessionId);
    getSnapshot.mockReturnValueOnce({
      ...snapshot,
      workspaceCwd: runtimeBase,
    });
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();

    const nested = path.join(worktree, 'packages', 'app');
    fs.mkdirSync(nested, { recursive: true });
    const nestedOwned = {
      query: { cwd: nested, sessionId },
    } as unknown as Request;
    expect(await resolveSessionManagedGitCwd(nestedOwned, runtime)).toBe(
      fs.realpathSync(nested),
    );
    expect(await resolveSessionManagedGitCwd(fakeReq(nested), runtime)).toBe(
      fs.realpathSync(nested),
    );

    const decoy = fs.mkdtempSync(path.join(os.tmpdir(), 'git-env-decoy-'));
    execFileSync('git', ['init', '-q'], { cwd: decoy });
    const previousGitDir = process.env['GIT_DIR'];
    const previousGitWorkTree = process.env['GIT_WORK_TREE'];
    process.env['GIT_DIR'] = path.join(decoy, '.git');
    process.env['GIT_WORK_TREE'] = decoy;
    try {
      expect(await resolveSessionManagedGitCwd(owned, runtime)).toBe(
        fs.realpathSync(worktree),
      );
      expect(
        await resolveSessionManagedGitCwd(
          { query: { cwd: worktree } } as unknown as Request,
          runtime,
        ),
      ).toBe(fs.realpathSync(worktree));
    } finally {
      if (previousGitDir === undefined) delete process.env['GIT_DIR'];
      else process.env['GIT_DIR'] = previousGitDir;
      if (previousGitWorkTree === undefined) {
        delete process.env['GIT_WORK_TREE'];
      } else {
        process.env['GIT_WORK_TREE'] = previousGitWorkTree;
      }
      fs.rmSync(decoy, { recursive: true, force: true });
    }

    fs.writeFileSync(path.join(worktree, '.qwen-session'), 'x'.repeat(257));
    expect(await resolveSessionManagedGitCwd(owned, runtime)).toBeNull();
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();
    fs.writeFileSync(path.join(worktree, '.qwen-session'), sessionId);

    const validSidecar = fs.readFileSync(sidecarPath, 'utf8');
    fs.writeFileSync(sidecarPath, '{ malformed');
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();
    const response = makeResponse();
    const sendBridgeError = vi.fn();
    expect(
      await resolveSessionManagedGitCwdForRoute(
        owned,
        response,
        runtime,
        'GET /workspaces/:workspace/git',
        sendBridgeError,
      ),
    ).toBeUndefined();
    expect(sendBridgeError).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'invalid_cwd' }),
    );
    fs.writeFileSync(sidecarPath, validSidecar);

    fs.writeFileSync(path.join(worktree, '.qwen-session'), 'another-session');
    expect(await resolveSessionManagedGitCwd(owned, runtime)).toBeNull();
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();
    fs.rmSync(path.join(worktree, '.qwen-session'));
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();
    fs.writeFileSync(
      path.join(worktree, '.qwen-session'),
      '22222222-2222-4222-8222-222222222222',
    );
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();

    if (process.platform !== 'win32') {
      const target = path.join(worktree, 'marker-target');
      fs.writeFileSync(target, sessionId);
      fs.rmSync(path.join(worktree, '.qwen-session'));
      fs.symlinkSync(target, path.join(worktree, '.qwen-session'));
      expect(await resolveSessionManagedGitCwd(owned, runtime)).toBeNull();
      expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();
    }

    fs.rmSync(path.join(worktree, '.qwen-session'));
    fs.writeFileSync(path.join(worktree, '.qwen-session'), sessionId);
    const otherWorktree = path.join(repo, '.qwen', 'worktrees', 'branch-other');
    execFileSync(
      'git',
      [
        'worktree',
        'add',
        '-q',
        '-b',
        'worktree-branch-other',
        otherWorktree,
        'HEAD',
      ],
      { cwd: repo },
    );
    fs.writeFileSync(
      path.join(worktree, '.git'),
      fs.readFileSync(path.join(otherWorktree, '.git'), 'utf8'),
    );
    expect(await resolveSessionManagedGitCwd(owned, runtime)).toBeNull();
    expect(await resolveSessionManagedGitCwd(legacy, runtime)).toBeNull();
  });

  it('accepts an existing sidecar whose original cwd is a repo subdirectory', async () => {
    const workspace = path.join(repo, 'packages', 'app');
    fs.mkdirSync(workspace, { recursive: true });
    const worktree = path.join(repo, '.qwen', 'worktrees', 'branch-b');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    execFileSync(
      'git',
      ['worktree', 'add', '-q', '-b', 'worktree-branch-b', worktree, 'HEAD'],
      { cwd: repo },
    );
    fs.writeFileSync(path.join(worktree, '.qwen-session'), sessionId);
    const runtime = {
      workspaceId: 'primary',
      workspaceCwd: workspace,
      sessionRuntimeBaseDir: runtimeBase,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionExecutionSnapshot: () => ({
          workspaceCwd: workspace,
          effectiveCwd: worktree,
          worktree: {
            slug: 'branch-b',
            path: worktree,
            branch: 'worktree-branch-b',
          },
        }),
      },
    } as unknown as WorkspaceRuntime;
    const sidecarPath =
      createWorkspaceRuntimeSessionService(runtime).getWorktreeSessionPath(
        sessionId,
      );
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({
        slug: 'branch-b',
        worktreePath: worktree,
        worktreeBranch: 'worktree-branch-b',
        originalCwd: workspace,
        originalBranch: 'main',
        originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: repo,
          encoding: 'utf8',
        }).trim(),
      }),
    );

    const request = {
      query: { cwd: worktree, sessionId },
    } as unknown as Request;
    expect(await resolveSessionManagedGitCwd(request, runtime)).toBe(
      fs.realpathSync(worktree),
    );
  });

  it('accepts a publish-window sidecar and reads it to EOF under short reads', async () => {
    const worktree = path.join(repo, '.qwen', 'worktrees', 'branch-residue');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    execFileSync(
      'git',
      [
        'worktree',
        'add',
        '-q',
        '-b',
        'worktree-branch-residue',
        worktree,
        'HEAD',
      ],
      { cwd: repo },
    );
    fs.writeFileSync(path.join(worktree, '.qwen-session'), sessionId);
    const runtime = {
      workspaceId: 'primary',
      workspaceCwd: repo,
      sessionRuntimeBaseDir: runtimeBase,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionExecutionSnapshot: () => ({
          workspaceCwd: repo,
          effectiveCwd: worktree,
          worktree: {
            slug: 'branch-residue',
            path: worktree,
            branch: 'worktree-branch-residue',
          },
        }),
      },
    } as unknown as WorkspaceRuntime;
    const sidecarPath =
      createWorkspaceRuntimeSessionService(runtime).getWorktreeSessionPath(
        sessionId,
      );
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    // Publish-window residue: createWorktreeSession links the staged
    // sibling onto the sidecar path and only then unlinks the sibling, so
    // a crash leaves a complete, fsync'd sidecar at nlink 2.
    const stagedPath = `${sidecarPath}.deadbeef.tmp`;
    fs.writeFileSync(
      stagedPath,
      JSON.stringify({
        slug: 'branch-residue',
        worktreePath: worktree,
        worktreeBranch: 'worktree-branch-residue',
        originalCwd: repo,
        originalBranch: 'main',
        originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: repo,
          encoding: 'utf8',
        }).trim(),
      }),
    );
    fs.linkSync(stagedPath, sidecarPath);

    // POSIX permits short reads on regular files (FUSE/NFS); the resolver
    // must read to EOF rather than mistake a truncated document for the
    // whole sidecar.
    const probe = await fsPromises.open(sidecarPath, 'r');
    const prototype = Object.getPrototypeOf(probe) as typeof probe;
    const originalRead = prototype.read;
    await probe.close();
    const shortRead = function (
      this: typeof probe,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) {
      return originalRead.call(this, {
        buffer,
        offset,
        length: Math.min(length, 16),
        position,
      });
    };
    const readSpy = vi
      .spyOn(prototype, 'read')
      .mockImplementation(shortRead as typeof prototype.read);
    try {
      const request = {
        query: { cwd: worktree, sessionId },
      } as unknown as Request;
      expect(await resolveSessionManagedGitCwd(request, runtime)).toBe(
        fs.realpathSync(worktree),
      );
      expect(readSpy.mock.calls.length).toBeGreaterThan(1);

      const markerPath = path.join(worktree, '.qwen-session');
      const markerHardlink = `${markerPath}.tmp`;
      fs.linkSync(markerPath, markerHardlink);
      try {
        const legacyRequest = {
          query: { cwd: worktree },
        } as unknown as Request;
        expect(await resolveSessionManagedGitCwd(legacyRequest, runtime)).toBe(
          fs.realpathSync(worktree),
        );
      } finally {
        fs.rmSync(markerHardlink, { force: true });
      }
    } finally {
      readSpy.mockRestore();
    }
  });

  it('rejects a standalone repository under the managed worktree root', async () => {
    const worktree = path.join(repo, '.qwen', 'worktrees', 'standalone');
    fs.mkdirSync(worktree, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: worktree });
    fs.writeFileSync(path.join(worktree, '.qwen-session'), sessionId);
    const runtime = {
      workspaceId: 'primary',
      workspaceCwd: repo,
      sessionRuntimeBaseDir: runtimeBase,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: {
        getSessionExecutionSnapshot: () => ({
          workspaceCwd: repo,
          effectiveCwd: worktree,
          worktree: {
            slug: 'standalone',
            path: worktree,
            branch: 'worktree-standalone',
          },
        }),
      },
    } as unknown as WorkspaceRuntime;
    const sidecarPath =
      createWorkspaceRuntimeSessionService(runtime).getWorktreeSessionPath(
        sessionId,
      );
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({
        slug: 'standalone',
        worktreePath: worktree,
        worktreeBranch: 'worktree-standalone',
        originalCwd: repo,
        originalBranch: 'main',
        originalHeadCommit: '0'.repeat(40),
      }),
    );

    const request = {
      query: { cwd: worktree, sessionId },
    } as unknown as Request;
    expect(await resolveSessionManagedGitCwd(request, runtime)).toBeNull();
  });

  it('reports a missing git executable as an infrastructure error', async () => {
    const subdirectory = path.join(repo, 'packages', 'app');
    fs.mkdirSync(subdirectory, { recursive: true });
    const runtime = {
      workspaceCwd: repo,
    } as unknown as WorkspaceRuntime;
    const originalPath = process.env['PATH'];
    process.env['PATH'] = '';
    try {
      const response = makeResponse();
      const sendBridgeError = vi.fn();
      expect(
        await resolveSessionManagedGitCwdForRoute(
          fakeReq(subdirectory),
          response,
          runtime,
          'GET /workspaces/:workspace/git',
          sendBridgeError,
        ),
      ).toBeUndefined();
      expect(sendBridgeError).toHaveBeenCalledWith(
        response,
        expect.objectContaining({ code: 'ENOENT' }),
        { route: 'GET /workspaces/:workspace/git' },
      );
      expect(response.status).not.toHaveBeenCalled();
    } finally {
      process.env['PATH'] = originalPath;
    }
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'reports an unsearchable client cwd as invalid_cwd, not a daemon error',
    async () => {
      // realpath needs +x only on the parents, so the path resolves and the
      // failure surfaces one step later: git cannot spawn with a mode-000
      // cwd. That is a property of the client-supplied path, not of the
      // daemon's git installation, so it must answer 400, never 500.
      const locked = path.join(repo, 'locked');
      fs.mkdirSync(locked, { mode: 0o000 });
      const runtime = { workspaceCwd: repo } as unknown as WorkspaceRuntime;
      try {
        expect(
          await resolveSessionManagedGitCwd(fakeReq(locked), runtime),
        ).toBeNull();

        const response = makeResponse();
        const sendBridgeError = vi.fn();
        expect(
          await resolveSessionManagedGitCwdForRoute(
            fakeReq(locked),
            response,
            runtime,
            'GET /workspaces/:workspace/git',
            sendBridgeError,
          ),
        ).toBeUndefined();
        expect(response.status).toHaveBeenCalledWith(400);
        expect(sendBridgeError).not.toHaveBeenCalled();
      } finally {
        fs.chmodSync(locked, 0o755);
      }
    },
  );

  it('rejects a runtime that drains during cwd resolution', async () => {
    const error = new Error('runtime draining');
    const response = makeResponse();
    const sendBridgeError = vi.fn();
    const runtime = {
      workspaceCwd: repo,
      generationGuard: {
        assertOpen: () => {
          throw error;
        },
      },
    } as unknown as WorkspaceRuntime;

    expect(
      await resolveSessionManagedGitCwdForRoute(
        fakeReq(repo),
        response,
        runtime,
        'GET /workspaces/:workspace/git',
        sendBridgeError,
      ),
    ).toBeUndefined();
    expect(sendBridgeError).toHaveBeenCalledWith(response, error, {
      route: 'GET /workspaces/:workspace/git',
    });
  });

  it.skipIf(process.platform === 'win32')(
    'keeps the event loop responsive during slow git probes',
    async () => {
      const realGit = execFileSync('sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
      }).trim();
      const bin = path.join(runtimeBase, 'bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(
        path.join(bin, 'git'),
        `#!/bin/sh\nsleep 0.05\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
      );
      const oldPath = process.env['PATH'];
      let ticks = 0;
      const timer = setInterval(() => ticks++, 5);
      try {
        process.env['PATH'] = `${bin}:${oldPath ?? ''}`;
        expect(
          await resolveSessionManagedGitCwd(fakeReq(repo), {
            workspaceCwd: repo,
          } as unknown as WorkspaceRuntime),
        ).toBe(fs.realpathSync(repo));
      } finally {
        clearInterval(timer);
        process.env['PATH'] = oldPath;
      }
      expect(ticks).toBeGreaterThan(3);
    },
  );

  it('allows a contained cwd when the workspace is deterministically non-git', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'non-git-'));
    const subdirectory = path.join(workspace, 'packages', 'app');
    const nestedRepo = path.join(workspace, 'inner');
    const worktree = path.join(nestedRepo, '.qwen', 'worktrees', 'task');
    fs.mkdirSync(subdirectory, { recursive: true });
    fs.mkdirSync(nestedRepo);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: nestedRepo });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], {
      cwd: nestedRepo,
    });
    execFileSync(
      'git',
      ['config', 'core.hooksPath', path.join(runtimeBase, 'empty-hooks')],
      { cwd: nestedRepo },
    );
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: nestedRepo,
    });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: nestedRepo });
    fs.writeFileSync(path.join(nestedRepo, 'base.txt'), 'base\n');
    execFileSync('git', ['add', '.'], { cwd: nestedRepo });
    execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: nestedRepo });
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    execFileSync(
      'git',
      ['worktree', 'add', '-q', '-b', 'worktree-task', worktree, 'HEAD'],
      { cwd: nestedRepo },
    );
    try {
      expect(
        await resolveSessionManagedGitCwd(fakeReq(subdirectory), {
          workspaceCwd: workspace,
        } as unknown as WorkspaceRuntime),
      ).toBe(fs.realpathSync(subdirectory));
      expect(
        await resolveSessionManagedGitCwd(fakeReq(worktree), {
          workspaceCwd: workspace,
        } as unknown as WorkspaceRuntime),
      ).toBeNull();
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('rejects a nested repository worktree inside a git workspace', async () => {
    const workspace = path.join(repo, 'packages', 'app');
    const nestedRepo = path.join(workspace, 'inner');
    const worktree = path.join(nestedRepo, '.qwen', 'worktrees', 'task');
    fs.mkdirSync(nestedRepo, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: nestedRepo });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], {
      cwd: nestedRepo,
    });
    execFileSync(
      'git',
      ['config', 'core.hooksPath', path.join(runtimeBase, 'empty-hooks')],
      { cwd: nestedRepo },
    );
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: nestedRepo,
    });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: nestedRepo });
    fs.writeFileSync(path.join(nestedRepo, 'base.txt'), 'base\n');
    execFileSync('git', ['add', '.'], { cwd: nestedRepo });
    execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: nestedRepo });
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    execFileSync(
      'git',
      ['worktree', 'add', '-q', '-b', 'worktree-task', worktree, 'HEAD'],
      { cwd: nestedRepo },
    );

    expect(
      await resolveSessionManagedGitCwd(fakeReq(worktree), {
        workspaceCwd: workspace,
      } as unknown as WorkspaceRuntime),
    ).toBeNull();
  });

  it.each(['non-git', 'git'] as const)(
    'rejects an external-gitdir worktree nested in a %s workspace',
    async (kind) => {
      const workspace =
        kind === 'git'
          ? repo
          : fs.mkdtempSync(path.join(os.tmpdir(), 'non-git-workspace-'));
      const nestedRepo = path.join(workspace, 'inner');
      const metadata = path.join(runtimeBase, `metadata-${kind}`);
      const worktree = path.join(nestedRepo, '.qwen', 'worktrees', 'task');
      fs.mkdirSync(nestedRepo, { recursive: true });
      try {
        execFileSync(
          'git',
          ['init', '-q', '-b', 'main', `--separate-git-dir=${metadata}`],
          { cwd: nestedRepo },
        );
        execFileSync('git', ['config', 'commit.gpgsign', 'false'], {
          cwd: nestedRepo,
        });
        execFileSync(
          'git',
          ['config', 'core.hooksPath', path.join(runtimeBase, 'empty-hooks')],
          { cwd: nestedRepo },
        );
        fs.writeFileSync(path.join(nestedRepo, 'base.txt'), 'base\n');
        execFileSync('git', ['add', '.'], { cwd: nestedRepo });
        execFileSync(
          'git',
          [
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            'commit',
            '-q',
            '-m',
            'base',
          ],
          { cwd: nestedRepo },
        );
        fs.mkdirSync(path.dirname(worktree), { recursive: true });
        execFileSync(
          'git',
          ['worktree', 'add', '-q', '-b', 'worktree-task', worktree, 'HEAD'],
          { cwd: nestedRepo },
        );

        expect(
          await resolveSessionManagedGitCwd(fakeReq(worktree), {
            workspaceCwd: workspace,
          } as unknown as WorkspaceRuntime),
        ).toBeNull();
      } finally {
        if (kind === 'non-git') {
          fs.rmSync(workspace, { recursive: true, force: true });
        }
      }
    },
  );

  it('accepts a linked worktree that is itself the registered workspace', async () => {
    const worktree = path.join(repo, '.qwen', 'worktrees', 'registered');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    execFileSync(
      'git',
      ['worktree', 'add', '-q', '-b', 'worktree-registered', worktree, 'HEAD'],
      { cwd: repo },
    );
    const runtime = { workspaceCwd: worktree } as unknown as WorkspaceRuntime;

    expect(await resolveSessionManagedGitCwd(fakeReq(), runtime)).toBe(
      worktree,
    );
    expect(await resolveSessionManagedGitCwd(fakeReq(worktree), runtime)).toBe(
      fs.realpathSync(worktree),
    );

    // A contained subdirectory is the same checkout as the workspace even
    // though it also reports as a linked worktree.
    const subdirectory = path.join(worktree, 'src');
    fs.mkdirSync(subdirectory);
    expect(
      await resolveSessionManagedGitCwd(fakeReq(subdirectory), runtime),
    ).toBe(fs.realpathSync(subdirectory));
  });

  it.each(['...', '..cache'])(
    'accepts a contained cwd under a %s directory',
    async (segment) => {
      const nested = path.join(repo, segment, 'sub');
      fs.mkdirSync(nested, { recursive: true });

      expect(
        await resolveSessionManagedGitCwd(fakeReq(nested), {
          workspaceCwd: repo,
        } as unknown as WorkspaceRuntime),
      ).toBe(fs.realpathSync(nested));
    },
  );
});

function makeRuntime(): WorkspaceRuntime {
  return {
    workspaceId: 'ws-primary',
    workspaceCwd: '/work/primary',
    primary: true,
    trusted: true,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: {},
    workspaceService: {},
    routeFileSystemFactory: {},
    clientMcpSenderRegistry: {},
  } as unknown as WorkspaceRuntime;
}

function makeResponse(): Response {
  const response = {
    set: vi.fn(),
    status: vi.fn(),
    json: vi.fn(),
  };
  response.status.mockReturnValue(response);
  response.json.mockReturnValue(response);
  return response as unknown as Response;
}

describe('resolveWorkspaceEntryBySelector', () => {
  it('rejects relative selectors even when cwd is a registered workspace', () => {
    const runtime = { ...makeRuntime(), workspaceCwd: process.cwd() };
    const registry = createWorkspaceRegistry([runtime]);
    for (const selector of ['.', 'sub/..', '']) {
      expect(
        resolveWorkspaceEntryBySelector(registry, selector),
      ).toBeUndefined();
    }
    expect(resolveWorkspaceEntryBySelector(registry, runtime.workspaceId)).toBe(
      registry.primaryEntry,
    );
  });

  it('resolves a workspace id before another workspace with the same cwd selector', () => {
    const primary = { ...makeRuntime(), workspaceId: '/work/secondary' };
    const secondary = {
      ...makeRuntime(),
      workspaceId: 'ws-secondary',
      workspaceCwd: '/work/secondary',
      primary: false,
    };
    const registry = createWorkspaceRegistry([primary, secondary]);

    expect(resolveWorkspaceEntryBySelector(registry, '/work/secondary')).toBe(
      registry.primaryEntry,
    );
  });

  it('resolves canonical and symlink aliases to the registered entry', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'selector-'));
    try {
      const workspace = path.join(directory, 'workspace');
      const alias = path.join(directory, 'alias');
      fs.mkdirSync(workspace);
      fs.symlinkSync(workspace, alias, 'junction');
      const registry = createSingleWorkspaceRegistry({
        ...makeRuntime(),
        workspaceCwd: fs.realpathSync(workspace),
      });

      expect(resolveWorkspaceEntryBySelector(registry, alias)).toBe(
        registry.primaryEntry,
      );
      expect(resolveWorkspaceEntryBySelector(registry, `${workspace}/.`)).toBe(
        registry.primaryEntry,
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['C:\\Work\\Repo', 'c:/work/repo'],
    ['\\\\server\\share\\Repo', '\\\\SERVER\\share\\repo'],
  ])(
    'matches portable path %s without requiring it to exist',
    (cwd, selector) => {
      const registry = createSingleWorkspaceRegistry({
        ...makeRuntime(),
        workspaceCwd: cwd,
      });

      expect(resolveWorkspaceEntryBySelector(registry, selector)).toBe(
        registry.primaryEntry,
      );
    },
  );

  it('does not canonicalize UNC selectors during diagnostics resolution', () => {
    const registry = createSingleWorkspaceRegistry({
      ...makeRuntime(),
      workspaceCwd: 'C:\\Work\\Repo',
    });
    vi.mocked(canonicalizeWorkspace).mockClear();

    expect(
      resolveWorkspaceEntryForDiagnostics(
        registry,
        '\\\\attacker.example\\share',
      ),
    ).toEqual({ ok: false, reason: 'not_found' });
    expect(canonicalizeWorkspace).not.toHaveBeenCalled();
  });

  it('retains registered unavailable entries and excludes removed entries', () => {
    const secondary = {
      ...makeRuntime(),
      workspaceId: 'ws-secondary',
      workspaceCwd: '/work/secondary',
      primary: false,
    };
    const registry = createWorkspaceRegistry([makeRuntime(), secondary]);
    const entry = registry.getEntryByWorkspaceId(secondary.workspaceId);
    registry.beginDrain(secondary);

    expect(
      resolveWorkspaceEntryBySelector(registry, secondary.workspaceId),
    ).toBe(entry);
    expect(entry?.state).toBe('draining');
    registry.commitDrain(secondary);
    registry.completeDrain(secondary);

    expect(
      resolveWorkspaceEntryBySelector(registry, secondary.workspaceId),
    ).toBeUndefined();
    expect(
      resolveWorkspaceEntryBySelector(registry, secondary.workspaceCwd),
    ).toBeUndefined();
  });

  it('excludes internal, unknown, and nested workspace selectors', () => {
    const registry = createWorkspaceRegistry([
      makeRuntime(),
      {
        ...makeRuntime(),
        workspaceId: 'ws-live',
        workspaceCwd: '/work/conversations',
        primary: false,
        provenance: 'live-conversation',
      },
    ]);

    for (const selector of [
      'ws-live',
      '/work/conversations',
      'missing',
      '/work/primary/nested',
    ]) {
      expect(
        resolveWorkspaceEntryBySelector(registry, selector),
      ).toBeUndefined();
    }
  });

  it('preserves the route response for an unknown absolute selector', () => {
    const registry = createSingleWorkspaceRegistry(makeRuntime());
    const response = makeResponse();

    expect(
      resolveWorkspaceEntryFromParam(
        registry,
        { params: { workspace: '/work/missing' } } as unknown as Request,
        response,
      ),
    ).toBeNull();
    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith({
      error:
        'Workspace mismatch: the requested workspace is not registered with this daemon.',
      code: 'workspace_mismatch',
      workspaceCount: 1,
    });
  });
});

describe('resolveWorkspaceRuntimeFromParam', () => {
  it.each(['ws-live', '/work/conversations'])(
    'treats internal selector %s as an ordinary workspace mismatch',
    (selector) => {
      const primary = makeRuntime();
      const internal = {
        ...makeRuntime(),
        workspaceId: 'ws-live',
        workspaceCwd: '/work/conversations',
        primary: false,
        provenance: 'live-conversation' as const,
        removable: false,
      };
      const registry = createWorkspaceRegistry([primary, internal]);
      const response = makeResponse();
      const json = vi.mocked(response.json);

      expect(
        resolveWorkspaceRuntimeFromParam(
          registry,
          { params: { workspace: selector } } as unknown as Request,
          response,
        ),
      ).toBeNull();
      expect(
        resolveRegisteredWorkspaceRuntimeByPathSelector(
          registry,
          internal.workspaceCwd,
        ),
      ).toBeUndefined();
      expect(response.status).toHaveBeenCalledWith(400);
      expect(JSON.stringify(json.mock.calls)).not.toContain(
        internal.workspaceCwd,
      );
      expect(JSON.stringify(json.mock.calls)).not.toContain(
        internal.workspaceId,
      );
    },
  );

  it('returns retryable unavailable for a registered transitioning workspace', () => {
    const registry = createSingleWorkspaceRegistry(makeRuntime());
    registry.beginReplacement(registry.primaryEntry, 'policy-2');
    const response = makeResponse();

    expect(
      resolveWorkspaceRuntimeFromParam(
        registry,
        { params: { workspace: 'ws-primary' } } as unknown as Request,
        response,
      ),
    ).toBeNull();
    expect(response.set).toHaveBeenCalledWith('Retry-After', '1');
    expect(response.status).toHaveBeenCalledWith(503);
    expect(response.json).toHaveBeenCalledWith({
      error: 'Workspace runtime is not active.',
      code: 'workspace_runtime_unavailable',
      workspaceCwd: '/work/primary',
      workspaceId: 'ws-primary',
    });
  });

  it('keeps unknown workspaces distinct from unavailable registrations', () => {
    const registry = createSingleWorkspaceRegistry(makeRuntime());
    const response = makeResponse();

    expect(
      resolveWorkspaceRuntimeFromParam(
        registry,
        { params: { workspace: 'missing' } } as unknown as Request,
        response,
      ),
    ).toBeNull();
    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith({
      error: '`:workspace` must decode to a workspace id or absolute path',
      code: 'workspace_mismatch',
    });
  });
});

describe('resolveTrustedRuntime', () => {
  it('returns an active trusted runtime', () => {
    const runtime = makeRuntime();
    const registry = createSingleWorkspaceRegistry(runtime);

    expect(
      resolveTrustedRuntime(
        registry,
        {
          params: { workspace: runtime.workspaceId },
        } as unknown as Request,
        makeResponse(),
      ),
    ).toBe(runtime);
  });

  it('rejects an active untrusted runtime', () => {
    const runtime = { ...makeRuntime(), trusted: false };
    const registry = createSingleWorkspaceRegistry(runtime);
    const response = makeResponse();

    expect(
      resolveTrustedRuntime(
        registry,
        {
          params: { workspace: runtime.workspaceId },
        } as unknown as Request,
        response,
      ),
    ).toBeNull();
    expect(response.status).toHaveBeenCalledWith(403);
    expect(response.json).toHaveBeenCalledWith({
      error: 'Workspace is not trusted.',
      code: 'untrusted_workspace',
    });
  });
});

describe('resolveWorkspaceRuntimeWithLiveCompatibilityFromParam', () => {
  function setup() {
    const primary = makeRuntime();
    const internal = {
      ...makeRuntime(),
      workspaceId: 'ws-live',
      workspaceCwd: '/work/conversations',
      primary: false,
      provenance: 'live-conversation' as const,
      removable: false,
    };
    return {
      internal,
      registry: createWorkspaceRegistry([primary, internal]),
    };
  }

  it.each(['ws-live', '/work/conversations'])(
    'allows the exact internal selector %s only through the explicit seam',
    (selector) => {
      const { internal, registry } = setup();

      expect(
        resolveWorkspaceRuntimeWithLiveCompatibilityFromParam(
          registry,
          { params: { workspace: selector } } as unknown as Request,
          makeResponse(),
        ),
      ).toBe(internal);
    },
  );

  it('does not allow a path alias for the internal runtime', () => {
    const { registry } = setup();
    const response = makeResponse();

    expect(
      resolveWorkspaceRuntimeWithLiveCompatibilityFromParam(
        registry,
        {
          params: { workspace: '/work/conversations/.' },
        } as unknown as Request,
        response,
      ),
    ).toBeNull();
    expect(response.status).toHaveBeenCalledWith(400);
  });

  it('returns a sanitized unavailable response for inactive internal state', () => {
    const { internal, registry } = setup();
    registry.beginDrain(internal);
    const response = makeResponse();

    expect(
      resolveWorkspaceRuntimeWithLiveCompatibilityFromParam(
        registry,
        { params: { workspace: internal.workspaceId } } as unknown as Request,
        response,
      ),
    ).toBeNull();
    expect(response.status).toHaveBeenCalledWith(503);
    expect(response.json).toHaveBeenCalledWith({
      error: 'The Conversations runtime is temporarily unavailable.',
      code: 'conversation_runtime_unavailable',
      retryable: true,
    });
  });

  it('resolves a non-exact trailing-slash selector asynchronously without sync realpath', async () => {
    const dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-async-selector-')),
    );
    try {
      const rt = {
        workspaceId: 'ws-async',
        workspaceCwd: dir,
        primary: true,
        trusted: true,
      } as unknown as WorkspaceRuntime;
      const registry = createSingleWorkspaceRegistry(rt);
      const response = makeResponse();
      const syncNativeSpy = vi
        .spyOn(fs.realpathSync, 'native')
        .mockImplementation(() => {
          throw new Error('sync realpathSync.native must not be called');
        });
      try {
        const resolved = await resolveWorkspaceRuntimeFromParamAsync(
          registry,
          { params: { workspace: `${dir}${path.sep}` } } as unknown as Request,
          response,
        );
        expect(resolved).toBe(rt);
        expect(syncNativeSpy).not.toHaveBeenCalled();
      } finally {
        syncNativeSpy.mockRestore();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('matches a symlinked selector against normalized canonical entries without scanning candidates, and tolerates a broken candidate in fallback', async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-async-symlink-')),
    );
    try {
      const ws1 = path.join(root, 'ws-1');
      const ws2 = path.join(root, 'ws-2');
      const linkToWs2 = path.join(root, 'link-ws-2');
      const loopA = path.join(root, 'loop-a');
      const loopB = path.join(root, 'loop-b');
      fs.mkdirSync(ws1);
      fs.mkdirSync(ws2);
      fs.symlinkSync(ws2, linkToWs2, 'dir');
      fs.symlinkSync(loopB, loopA);
      fs.symlinkSync(loopA, loopB);

      const rt1 = {
        workspaceId: 'ws-1',
        workspaceCwd: ws1,
        primary: true,
        trusted: true,
      } as unknown as WorkspaceRuntime;
      const rt2 = {
        workspaceId: 'ws-2',
        workspaceCwd: ws2,
        primary: false,
        trusted: true,
      } as unknown as WorkspaceRuntime;
      const rtLoop = {
        workspaceId: 'ws-loop',
        workspaceCwd: loopA,
        primary: false,
        trusted: true,
      } as unknown as WorkspaceRuntime;

      // 1. Canonical match via normalizedCanonicalMatch (even when exact cwd
      //    lookup misses due to trailing separator in stored cwd): must invoke
      //    canonicalizeWorkspaceAsync ONLY once (for the selector), never for
      //    the 20 registered candidates.
      const extraEntries = Array.from({ length: 18 }, (_, i) => ({
        workspaceId: `ws-extra-${i}`,
        workspaceCwd: path.join(root, `extra-${i}`),
        state: 'active' as const,
        current: {
          runtime: {
            workspaceId: `ws-extra-${i}`,
            workspaceCwd: path.join(root, `extra-${i}`),
            primary: false,
            trusted: true,
          } as unknown as WorkspaceRuntime,
        },
      }));
      const registry = {
        getEntryByWorkspaceId: () => undefined,
        getEntryByWorkspaceCwd: () => undefined,
        listEntries: () => [
          {
            workspaceId: 'ws-loop',
            workspaceCwd: loopA,
            state: 'active',
            current: { runtime: rtLoop },
          },
          ...extraEntries,
          {
            workspaceId: 'ws-2',
            workspaceCwd: `${ws2}${path.sep}`,
            state: 'active',
            current: { runtime: rt2 },
          },
        ],
      } as unknown as WorkspaceRegistry;

      const canonicalizeSpy = vi.mocked(canonicalizeWorkspaceAsync);
      canonicalizeSpy.mockClear();
      const resolvedNormalized = await resolveWorkspaceRuntimeFromParamAsync(
        registry,
        { params: { workspace: linkToWs2 } } as unknown as Request,
        makeResponse(),
      );
      expect(resolvedNormalized).toBe(rt2);
      expect(canonicalizeSpy).toHaveBeenCalledTimes(1);
      expect(canonicalizeSpy).toHaveBeenCalledWith(linkToWs2);

      // 2. Fallback parallel canonicalization when a registered entry itself
      //    stores a symlink: an ELOOP sibling entry must not abort the match.
      const linkToWs1 = path.join(root, 'link-ws-1');
      fs.symlinkSync(ws1, linkToWs1, 'dir');
      const fallbackRegistry = {
        getEntryByWorkspaceId: () => undefined,
        getEntryByWorkspaceCwd: () => undefined,
        listEntries: () => [
          {
            workspaceId: 'ws-loop',
            workspaceCwd: loopA,
            state: 'active',
            current: { runtime: rtLoop },
          },
          {
            workspaceId: 'ws-1',
            workspaceCwd: linkToWs1,
            state: 'active',
            current: { runtime: rt1 },
          },
        ],
      } as unknown as WorkspaceRegistry;

      const resolvedFallback = await resolveWorkspaceRuntimeFromParamAsync(
        fallbackRegistry,
        { params: { workspace: ws1 } } as unknown as Request,
        makeResponse(),
      );
      expect(resolvedFallback).toBe(rt1);

      // Sync twin (R1-2): resolveWorkspaceEntryBySelector must also isolate
      // per-candidate ELOOP errors and keep returning undefined for an
      // unresolvable selector outside the registry.
      const resolvedFallbackSync = resolveWorkspaceEntryBySelector(
        fallbackRegistry,
        ws1,
      );
      expect(resolvedFallbackSync?.current?.runtime).toBe(rt1);
      const missingLoopA = path.join(root, 'missing-loop-a');
      const missingLoopB = path.join(root, 'missing-loop-b');
      fs.symlinkSync(missingLoopB, missingLoopA);
      fs.symlinkSync(missingLoopA, missingLoopB);
      expect(
        resolveWorkspaceEntryBySelector(fallbackRegistry, missingLoopA),
      ).toBeUndefined();
      expect(
        await resolveWorkspaceEntryBySelectorAsync(
          fallbackRegistry,
          missingLoopA,
        ),
      ).toBeUndefined();

      // Parity & canonical-first order pin (kills M8-lexical-first-order): on
      // a synthetic registry holding both a symlink spelling and the canonical
      // spelling of one directory, trailing/redundant-slash selectors resolve
      // to the canonical entry in BOTH sync and async resolvers.
      const collisionRegistry = {
        getEntryByWorkspaceId: () => undefined,
        getEntryByWorkspaceCwd: () => undefined,
        listEntries: () => [
          {
            workspaceId: 'via-link',
            workspaceCwd: linkToWs1,
            state: 'active',
            current: { runtime: rtLoop },
          },
          {
            workspaceId: 'via-real',
            workspaceCwd: ws1,
            state: 'active',
            current: { runtime: rt1 },
          },
        ],
      } as unknown as WorkspaceRegistry;
      for (const selector of [
        `${ws1}${path.sep}${path.sep}`,
        `${ws1}${path.sep}`,
        `${linkToWs1}${path.sep}${path.sep}`,
        `${linkToWs1}${path.sep}`,
      ]) {
        expect(
          resolveWorkspaceEntryBySelector(collisionRegistry, selector)
            ?.workspaceId,
        ).toBe('via-real');
        expect(
          (
            await resolveWorkspaceEntryBySelectorAsync(
              collisionRegistry,
              selector,
            )
          )?.workspaceId,
        ).toBe('via-real');
      }

      // 3. When canonicalizing the selector itself fails (e.g. ELOOP), fall
      //    through to lexical normalized matching just like the sync resolver.
      const resolvedLexicalAfterError =
        await resolveWorkspaceRuntimeFromParamAsync(
          registry,
          {
            params: { workspace: `${loopA}${path.sep}` },
          } as unknown as Request,
          makeResponse(),
        );
      expect(resolvedLexicalAfterError).toBe(rtLoop);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('createDaemonTelemetryWorkspaceResolver', () => {
  it('resolves plural workspace prefixes case-insensitively', () => {
    const runtime = makeRuntime();
    const registry = createSingleWorkspaceRegistry(runtime);
    const resolve = createDaemonTelemetryWorkspaceResolver(
      registry,
      '/work/primary',
    );
    expect(
      resolve({
        path: `/WORKSPACES/${runtime.workspaceId}/generated-ui/EVENTS`,
      } as unknown as Request),
    ).toBe(runtime.workspaceCwd);
    expect(
      resolve({
        path: `/WORKSPACE/${runtime.workspaceId}/SESSIONS`,
      } as unknown as Request),
    ).toBe(runtime.workspaceCwd);
  });
});

describe('captureWorkspaceEntryCurrency', () => {
  it('treats an active internal managed entry as current and a replaced generation as stale', () => {
    const internal = {
      ...makeRuntime(),
      workspaceId: 'ws-live',
      workspaceCwd: '/work/conversations',
      primary: false,
      provenance: 'live-conversation' as const,
      removable: false,
    };
    const registry = createWorkspaceRegistry([makeRuntime(), internal]);
    const entry = registry.getManagedEntryByWorkspaceId('ws-live');
    expect(entry).toBeDefined();
    expect(captureWorkspaceEntryCurrency(registry, entry!).isCurrent()).toBe(
      true,
    );
    registry.beginReplacement(entry!, 'policy-2');
    expect(captureWorkspaceEntryCurrency(registry, entry!).isCurrent()).toBe(
      false,
    );
  });

  it('tolerates minimal registry doubles without managed-entry lookups', () => {
    const registry = createWorkspaceRegistry([makeRuntime()]);
    const entry = registry.getEntryByWorkspaceId('ws-primary');
    expect(entry).toBeDefined();
    const minimal = {
      getEntryByWorkspaceId: (id: string) =>
        id === entry!.workspaceId ? entry : undefined,
    } as unknown as WorkspaceRegistry;
    expect(captureWorkspaceEntryCurrency(minimal, entry!).isCurrent()).toBe(
      true,
    );
  });
});
