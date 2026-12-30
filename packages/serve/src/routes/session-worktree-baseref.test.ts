/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { type AcpSessionBridge } from '../acp-session-bridge.js';
import { getServeHost, resetServeHost, setServeHost } from '../host.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSessionRoutes } from './session.js';
import type { WorktreeStandbyPoolManager } from '../worktree-standby-pool.js';

const tmpRoot = realpathSync(
  mkdtempSync(path.join(tmpdir(), 'session-worktree-baseref-')),
);
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'],
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  }).trim();
}

function makeFixture(
  worktreeStandbyPools?: WorktreeStandbyPoolManager,
  supportsLazyWorktree = true,
) {
  if (supportsLazyWorktree)
    setServeHost({ ...getServeHost(), supportsLazyWorktree });
  const dir = mkdtempSync(path.join(tmpRoot, 'case-'));
  const home = path.join(dir, 'home');
  const repoRoot = path.join(dir, 'repo');
  const runtimeBaseDir = path.join(dir, 'storage');
  mkdirSync(home, { recursive: true });
  mkdirSync(repoRoot, { recursive: true });
  git(repoRoot, 'init', '-q', '-b', 'main');
  git(repoRoot, 'config', 'user.email', 't@e.com');
  git(repoRoot, 'config', 'user.name', 't');
  git(repoRoot, 'config', 'core.hooksPath', path.join(repoRoot, '.git/hooks'));
  git(repoRoot, 'config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(repoRoot, 'README.md'), 'base\n');
  git(repoRoot, 'add', 'README.md');
  git(repoRoot, 'commit', '-q', '-m', 'init', '--no-verify');
  const baseCommit = git(repoRoot, 'rev-parse', 'HEAD');
  git(repoRoot, 'branch', 'base-branch');
  git(repoRoot, 'tag', 'base-tag');
  writeFileSync(path.join(repoRoot, 'README.md'), 'head\n');
  git(repoRoot, 'add', 'README.md');
  git(repoRoot, 'commit', '-q', '-m', 'second', '--no-verify');
  const headCommit = git(repoRoot, 'rev-parse', 'HEAD');

  const sessionService = new SessionService(repoRoot, { runtimeBaseDir });
  const sessions = new Map<
    string,
    {
      sessionId: string;
      effectiveCwd: string;
      worktree?: { slug: string; path: string; branch: string };
      clientCount: number;
    }
  >();

  const bridge = {
    spawnOrAttach: async () => {
      const sessionId = randomUUID();
      sessions.set(sessionId, {
        sessionId,
        effectiveCwd: repoRoot,
        clientCount: 1,
      });
      return {
        sessionId,
        clientId: randomUUID(),
        attached: false,
        currentCwd: repoRoot,
        workspaceCwd: repoRoot,
      };
    },
    getSessionSummary: (id: string) => {
      const s = sessions.get(id);
      if (!s) throw new Error(`Session not found: ${id}`);
      return {
        sessionId: s.sessionId,
        workspaceCwd: repoRoot,
        hasActivePrompt: false,
        activePromptId: undefined,
        worktree: s.worktree,
      };
    },
    getSessionExecutionSnapshot: (id: string) => {
      const s = sessions.get(id);
      if (!s) throw new Error(`Session not found: ${id}`);
      return {
        sessionId: s.sessionId,
        workspaceCwd: repoRoot,
        effectiveCwd: s.effectiveCwd,
        worktree: s.worktree,
      };
    },
    listWorkspaceSessions: () => [...sessions.values()],
    hasAdmittedPrompt: () => false,
    changeSessionCwd: async (id: string, req: { path: string }) => {
      const s = sessions.get(id)!;
      const previousCwd = s.effectiveCwd;
      const landed = realpathSync(req.path);
      s.effectiveCwd = landed;
      return { previousCwd, newCwd: landed, warnings: [] };
    },
    setSessionWorktree: (
      id: string,
      wt: { slug: string; path: string; branch: string },
    ) => {
      const s = sessions.get(id);
      if (s) s.worktree = wt;
    },
    clearSessionWorktree: (id: string) => {
      const s = sessions.get(id);
      if (s) s.worktree = undefined;
    },
    setSessionBaseCommit: () => {},
    setSessionResetPending: () => true,
    clearSessionResetPending: () => {},
    isWorktreePathLive: () => false,
  } as unknown as AcpSessionBridge;

  const runtime = {
    workspaceId: 'primary',
    workspaceCwd: repoRoot,
    primary: true,
    trusted: true,
    removable: false,
    sessionRuntimeBaseDir: runtimeBaseDir,
    generationGuard: createWorkspaceGenerationGuard(),
    routeFileSystemFactory: { sshWorkspace: false },
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: {
        PATH: process.env['PATH'],
        HOME: home,
        USERPROFILE: home,
        QWEN_HOME: path.join(home, '.qwen'),
        QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(
          dir,
          'missing-system-settings.json',
        ),
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(
          dir,
          'missing-system-defaults.json',
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      },
    },
    bridge,
  } as unknown as WorkspaceRuntime;

  const app = express();
  app.use(express.json());
  const registry = createWorkspaceRegistry([runtime]);
  registerSessionRoutes(app, {
    boundWorkspace: repoRoot,
    bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: async (_ids: string[], fn: () => Promise<unknown>) =>
        await fn(),
      assertNotTransitioning: () => {},
    } as unknown as Parameters<
      typeof registerSessionRoutes
    >[1]['archiveCoordinator'],
    mutate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
    sendBridgeError,
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
    ...(worktreeStandbyPools !== undefined ? { worktreeStandbyPools } : {}),
  });

  return { repoRoot, app, sessions, sessionService, baseCommit, headCommit };
}

afterEach(() => {
  resetServeHost();
  vi.restoreAllMocks();
});

describe('POST /session worktree baseRef and branch selection', () => {
  it.runIf(process.platform === 'linux')(
    'defers only the automatic request and leaves standby untouched',
    async () => {
      const fixture = makeFixture({
        size: 1,
        claimForWorkspace: async () => {
          throw new Error('unexpected claim');
        },
      } as unknown as WorktreeStandbyPoolManager);
      const created = await request(fixture.app)
        .post('/session')
        .send({ sourceType: 'default', worktree: { lazy: true } });
      expect(created.status).toBe(200);
      const cwd = created.body.worktree.path as string;
      expect(existsSync(path.join(cwd, 'README.md'))).toBe(false);
      expect(git(cwd, 'rev-parse', 'HEAD')).toBe(fixture.headCommit);
      expect(git(cwd, 'status', '--porcelain')).toBe('');
    },
  );

  it.each([
    {},
    { slug: 'named', lazy: true },
    { baseRef: 'HEAD', lazy: true },
    { branch: 'explicit', lazy: true },
  ])('keeps explicit creation eager: %j', async (worktree) => {
    const fixture = makeFixture();
    const created = await request(fixture.app)
      .post('/session')
      .send({ sourceType: 'default', worktree });
    expect(created.status).toBe(200);
    expect(
      readFileSync(
        path.join(created.body.worktree.path as string, 'README.md'),
        'utf8',
      ),
    ).toBe('head\n');
  });

  it('creates a detached worktree at an explicit baseRef without carrying dirty state', async () => {
    const fixture = makeFixture();
    writeFileSync(path.join(fixture.repoRoot, 'README.md'), 'dirty\n');
    writeFileSync(path.join(fixture.repoRoot, 'dirty.txt'), 'untracked\n');

    const created = await request(fixture.app)
      .post('/session')
      .send({
        worktree: { slug: 'from-branch', baseRef: 'base-branch' },
      });
    expect(created.status).toBe(200);
    const worktreePath = created.body.worktree.path as string;
    expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(fixture.baseCommit);
    expect(git(worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
    expect(existsSync(path.join(worktreePath, 'dirty.txt'))).toBe(false);
    expect(readFileSync(path.join(worktreePath, 'README.md'), 'utf8')).toBe(
      'base\n',
    );

    const sidecar = await readWorktreeSessionStrict(
      fixture.sessionService.getWorktreeSessionPath(
        created.body.sessionId as string,
      ),
    );
    expect(sidecar.state).toBe('valid');
    if (sidecar.state === 'valid') {
      expect(sidecar.session.worktreeBase).toBe(fixture.baseCommit);
      expect(sidecar.session.worktreeBranch).toBe('');
      expect(sidecar.session.originalBranch).toBe('main');
    }
  });

  it('resolves a tag baseRef to its commit', async () => {
    const fixture = makeFixture();

    const created = await request(fixture.app)
      .post('/session')
      .send({
        worktree: { slug: 'from-tag', baseRef: 'base-tag' },
      });
    expect(created.status).toBe(200);
    const worktreePath = created.body.worktree.path as string;
    expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(fixture.baseCommit);
  });

  it('creates a named branch worktree and records it in the sidecar', async () => {
    const fixture = makeFixture();

    const created = await request(fixture.app)
      .post('/session')
      .send({
        worktree: { slug: 'named-branch', branch: 'feat/named-worktree' },
      });
    expect(created.status).toBe(200);
    const worktreePath = created.body.worktree.path as string;
    expect(git(worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'feat/named-worktree',
    );
    expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(fixture.headCommit);
    expect(created.body.worktree.branch).toBe('feat/named-worktree');

    const sidecar = await readWorktreeSessionStrict(
      fixture.sessionService.getWorktreeSessionPath(
        created.body.sessionId as string,
      ),
    );
    expect(sidecar.state).toBe('valid');
    if (sidecar.state === 'valid') {
      expect(sidecar.session.worktreeBranch).toBe('feat/named-worktree');
    }
  });

  it('combines an explicit baseRef with a named branch and skips dirty carry', async () => {
    const fixture = makeFixture();
    writeFileSync(path.join(fixture.repoRoot, 'dirty.txt'), 'untracked\n');

    const created = await request(fixture.app)
      .post('/session')
      .send({
        worktree: {
          slug: 'both',
          baseRef: 'base-branch',
          branch: 'feat/from-base',
        },
      });
    expect(created.status).toBe(200);
    const worktreePath = created.body.worktree.path as string;
    expect(git(worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'feat/from-base',
    );
    expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(fixture.baseCommit);
    expect(existsSync(path.join(worktreePath, 'dirty.txt'))).toBe(false);
  });

  it('keeps the default detached worktree behavior and dirty carry without options', async () => {
    const fixture = makeFixture();
    writeFileSync(path.join(fixture.repoRoot, 'dirty.txt'), 'untracked\n');

    const created = await request(fixture.app)
      .post('/session')
      .send({
        worktree: { slug: 'default-mode' },
      });
    expect(created.status).toBe(200);
    const worktreePath = created.body.worktree.path as string;
    expect(git(worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
    expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(fixture.headCommit);
    expect(existsSync(path.join(worktreePath, 'dirty.txt'))).toBe(true);
  });

  it('rejects malformed and unresolvable baseRef values with 400 worktree_invalid_base_ref', async () => {
    const fixture = makeFixture();
    for (const baseRef of ['origin/../main', 'does-not-exist', 123, '']) {
      const response = await request(fixture.app)
        .post('/session')
        .send({ worktree: { baseRef } });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('worktree_invalid_base_ref');
    }
    expect(fixture.sessions.size).toBe(0);
  });

  it('rejects invalid and already-existing branch names cleanly without creating a session', async () => {
    const fixture = makeFixture();

    const invalid = await request(fixture.app)
      .post('/session')
      .send({ worktree: { branch: 'bad branch' } });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('worktree_invalid_branch');

    const empty = await request(fixture.app)
      .post('/session')
      .send({ worktree: { branch: '' } });
    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe('worktree_invalid_branch');

    const existing = await request(fixture.app)
      .post('/session')
      .send({ worktree: { branch: 'base-branch' } });
    expect(existing.status).toBe(409);
    expect(existing.body.code).toBe('worktree_branch_exists');

    expect(fixture.sessions.size).toBe(0);
  });
});

describe('POST /session worktree creation with a standby pool', () => {
  function makeStubPools() {
    const claimCalls: Array<Record<string, unknown>> = [];
    const warmCalls: string[] = [];
    const pools = {
      size: 1,
      claimForWorkspace: async (
        _workspaceCwd: string,
        options: Record<string, unknown>,
      ) => {
        claimCalls.push(options);
        return null;
      },
      warmForWorkspace: async (workspaceCwd: string) => {
        warmCalls.push(workspaceCwd);
      },
    } as unknown as WorktreeStandbyPoolManager;
    return { pools, claimCalls, warmCalls };
  }

  it('claims a standby worktree for the default flow and warms the pool on a miss', async () => {
    const { pools, claimCalls, warmCalls } = makeStubPools();
    const fixture = makeFixture(pools);
    writeFileSync(path.join(fixture.repoRoot, 'dirty.txt'), 'untracked\n');

    const created = await request(fixture.app)
      .post('/session')
      .send({ worktree: { slug: 'pool-default' } });
    expect(created.status).toBe(200);
    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]).toMatchObject({
      slug: 'pool-default',
      baseCommit: fixture.headCommit,
      detached: true,
      carryDirtyState: true,
    });
    expect(warmCalls).toEqual([fixture.repoRoot]);
    const worktreePath = created.body.worktree.path as string;
    expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(fixture.headCommit);
    expect(existsSync(path.join(worktreePath, 'dirty.txt'))).toBe(true);
  });

  it.each([
    ['darwin', true],
    ['linux', false],
  ] as const)(
    'keeps standby reuse on %s when the platform or ACP host lacks support',
    async (platform, supportsLazyWorktree) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      const { pools, claimCalls, warmCalls } = makeStubPools();
      const fixture = makeFixture(pools, supportsLazyWorktree);
      const created = await request(fixture.app)
        .post('/session')
        .send({ sourceType: 'default', worktree: { lazy: true } });
      expect(created.status).toBe(200);
      expect(claimCalls).toHaveLength(1);
      expect(warmCalls).toEqual([fixture.repoRoot]);
      const file = path.join(created.body.worktree.path as string, 'README.md');
      expect(readFileSync(file, 'utf8')).toBe('head\n');
    },
  );

  it('bypasses the standby claim for an explicit baseRef', async () => {
    const { pools, claimCalls, warmCalls } = makeStubPools();
    const fixture = makeFixture(pools);
    writeFileSync(path.join(fixture.repoRoot, 'dirty.txt'), 'untracked\n');

    const created = await request(fixture.app)
      .post('/session')
      .send({ worktree: { slug: 'pool-baseref', baseRef: 'base-branch' } });
    expect(created.status).toBe(200);
    expect(claimCalls).toHaveLength(0);
    expect(warmCalls).toHaveLength(0);
    const worktreePath = created.body.worktree.path as string;
    expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(fixture.baseCommit);
    expect(existsSync(path.join(worktreePath, 'dirty.txt'))).toBe(false);
  });

  it('bypasses the standby claim for an explicit branch name', async () => {
    const { pools, claimCalls, warmCalls } = makeStubPools();
    const fixture = makeFixture(pools);

    const created = await request(fixture.app)
      .post('/session')
      .send({ worktree: { slug: 'pool-branch', branch: 'feat/pooled' } });
    expect(created.status).toBe(200);
    expect(claimCalls).toHaveLength(0);
    expect(warmCalls).toHaveLength(0);
    const worktreePath = created.body.worktree.path as string;
    expect(git(worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'feat/pooled',
    );
  });
});
