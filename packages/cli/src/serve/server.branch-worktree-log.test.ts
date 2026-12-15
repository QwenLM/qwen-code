/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Sibling topic suite for the branch route's failure-log payload (review R1-2
// on #20380: the 58k-line server.test.ts sits at the size gate's net-growth
// ceiling). Drives the two failure shapes production can actually produce:
// the service's `{ success: false, error }` return, and an errno-shaped throw
// from the post-creation journal persist.

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { isSlowTestHost } from '@qwen-code/serve/support/test-utils/slow-test-host.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Storage } from '@qwen-code/qwen-code-core';
import { SessionNotFoundError } from './acp-session-bridge.js';
import { createServeApp } from './server.js';
import type { ServeOptions } from './types.js';
import type { DaemonLogger } from './daemon-logger.js';
import type { WorkspaceFileSystemFactory } from './fs/index.js';
import type { DaemonWorkspaceService } from './workspace-service/types.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import { ClientMcpSenderRegistry } from './acp-http/client-mcp-sender-registry.js';
import type {
  BranchWorktreePreparationJournal,
  BranchWorktreePreparationPhase,
} from './branch-worktree-preparation.js';
import { makeBridge } from './server-default-bridge-wiring.test-helpers.js';

const execFileAsync = promisify(execFile);

// These arms run real git worktree add/remove against temporary repositories;
// under runner contention the default 5s ceiling flakes without any real hang.
const timeoutMs = isSlowTestHost() ? 60_000 : 30_000;
vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

const mockWt = vi.hoisted(() => ({
  impl: undefined as ((cwd?: string) => Record<string, unknown>) | undefined,
}));
const mockBranchOps = vi.hoisted(() => ({
  getHeadCommit: undefined as (() => Promise<string | undefined>) | undefined,
}));
const mockJournal = vi.hoisted(() => ({
  failPhase: undefined as string | undefined,
  errShape: {} as Record<string, string>,
  onFail: undefined as ((journalPath: string) => Promise<void>) | undefined,
}));

vi.mock(
  '@qwen-code/qwen-code-core/services/gitWorktreeService.js',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/gitWorktreeService.js')
      >();
    return {
      ...original,
      createWorktreeSessionMarkerExclusive: () => Promise.resolve(),
      readWorktreeSessionMarkerStrict: () =>
        Promise.resolve({ state: 'missing' }),
      readWorktreeSessionMarker: () => Promise.resolve({ state: 'missing' }),
      GitWorktreeService: class MockGitWorktreeService {
        static validateUserWorktreeSlug =
          original.GitWorktreeService.validateUserWorktreeSlug;
        static generateAutoSlug = original.GitWorktreeService.generateAutoSlug;
        constructor(cwd?: string) {
          if (mockWt.impl) Object.assign(this, mockWt.impl(cwd));
        }
      },
    };
  },
);
vi.mock(
  '@qwen-code/qwen-code-core/services/worktreeSessionService.js',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/worktreeSessionService.js')
      >();
    return {
      ...original,
      readWorktreeSession: () => Promise.resolve(null),
      readWorktreeSessionStrict: () => Promise.resolve({ state: 'missing' }),
      writeWorktreeSession: () => Promise.resolve(),
    };
  },
);
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  const gitWorktree = await import(
    '@qwen-code/qwen-code-core/services/gitWorktreeService.js'
  );
  const worktreeSession = await import(
    '@qwen-code/qwen-code-core/services/worktreeSessionService.js'
  );
  return {
    ...original,
    createWorktreeSessionMarkerExclusive:
      gitWorktree.createWorktreeSessionMarkerExclusive,
    readWorktreeSessionMarkerStrict:
      gitWorktree.readWorktreeSessionMarkerStrict,
    readWorktreeSessionMarker: gitWorktree.readWorktreeSessionMarker,
    GitWorktreeService: gitWorktree.GitWorktreeService,
    readWorktreeSession: worktreeSession.readWorktreeSession,
    readWorktreeSessionStrict: worktreeSession.readWorktreeSessionStrict,
    writeWorktreeSession: worktreeSession.writeWorktreeSession,
  };
});
vi.mock('./server/git-branch-ops.js', () => ({
  branchExists: () => Promise.resolve(false),
  isDirtyTree: () => Promise.resolve(false),
  getHeadCommit: () =>
    mockBranchOps.getHeadCommit
      ? mockBranchOps.getHeadCommit()
      : Promise.resolve('a'.repeat(40)),
  createBranch: () => Promise.resolve(),
  checkoutRef: () => Promise.resolve(),
  deleteBranch: () => Promise.resolve(),
}));
vi.mock('./branch-worktree-preparation.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('./branch-worktree-preparation.js')>();
  return {
    ...original,
    updateBranchWorktreeJournal: async (
      journalPath: string,
      current: BranchWorktreePreparationJournal,
      phase: BranchWorktreePreparationPhase,
    ) => {
      if (mockJournal.failPhase === phase) {
        if (mockJournal.onFail) await mockJournal.onFail(journalPath);
        throw Object.assign(new Error('boom'), mockJournal.errShape);
      }
      return original.updateBranchWorktreeJournal(journalPath, current, phase);
    },
  };
});

const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4170,
  mode: 'http-bridge',
};

function fakeDaemonLog(): DaemonLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    raw: vi.fn(),
    setPort: vi.fn(),
    getLogPath: () => '',
    getDaemonId: () => 'test-daemon',
    getStatus: () => ({
      runId: '0'.repeat(32),
      mode: 'stderr-only',
      health: 'ok',
      issues: [],
      droppedRecords: 0,
    }),
  } as unknown as DaemonLogger;
}

describe('POST /session/:id/branch failure-log payload', () => {
  let repo: string;
  let runtimeDir: string;
  let baseCommit: string;
  let daemonLog: DaemonLogger;
  let journalAtFailure: boolean;
  let createMode: 'return-failure' | 'create';

  beforeEach(async () => {
    repo = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-branch-log-repo-'));
    runtimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-branch-log-rt-'),
    );
    await execFileAsync('git', ['init', '-q', '-b', 'main', repo]);
    await execFileAsync('git', ['-C', repo, 'config', 'user.email', 'p@p']);
    await execFileAsync('git', ['-C', repo, 'config', 'user.name', 'probe']);
    await fsp.writeFile(path.join(repo, 'README.md'), 'base\n');
    await execFileAsync('git', ['-C', repo, 'add', '.']);
    await execFileAsync('git', ['-C', repo, 'commit', '-q', '-m', 'base']);
    baseCommit = (
      await execFileAsync('git', ['-C', repo, 'rev-parse', 'HEAD'])
    ).stdout.trim();
    mockBranchOps.getHeadCommit = async () => baseCommit;
    daemonLog = fakeDaemonLog();
    journalAtFailure = false;
    createMode = 'create';
    mockJournal.failPhase = undefined;
    mockJournal.errShape = {};
    mockJournal.onFail = undefined;
    vi.spyOn(Storage, 'getRuntimeBaseDir').mockReturnValue(runtimeDir);
  });

  afterEach(async () => {
    mockWt.impl = undefined;
    mockBranchOps.getHeadCommit = undefined;
    vi.restoreAllMocks();
    await fsp.rm(repo, { recursive: true, force: true });
    await fsp.rm(runtimeDir, { recursive: true, force: true });
  });

  // The preparation journal lives under the runtime dir, not necessarily in a
  // chats/ directory that exists yet on a failure path; scan recursively so a
  // missing directory reads as "no journal" instead of throwing.
  async function journalEntries(): Promise<string[]> {
    try {
      const entries = await fsp.readdir(runtimeDir, { recursive: true });
      return entries.map(String).filter((e) => e.includes('.branch-worktree-'));
    } catch {
      return [];
    }
  }

  function arm(slug: string) {
    const worktreePath = path.join(repo, '.qwen', 'worktrees', slug);
    mockWt.impl = () => ({
      isGitRepository: async () => true,
      getRepoTopLevel: async () => repo,
      getCurrentBranch: async () => 'main',
      getUserWorktreePath: () => worktreePath,
      removePreparedUserWorktree: async () => {
        await execFileAsync(
          'git',
          ['worktree', 'remove', '--force', worktreePath],
          { cwd: repo },
        );
        return { success: true, branchPreserved: false };
      },
      createUserWorktree: async () => {
        journalAtFailure = (await journalEntries()).length > 0;
        if (createMode === 'return-failure') {
          return { success: false, error: 'boom' };
        }
        await fsp.mkdir(path.dirname(worktreePath), { recursive: true });
        await execFileAsync(
          'git',
          ['worktree', 'add', '--detach', worktreePath, baseCommit],
          { cwd: repo },
        );
        return {
          success: true,
          worktree: { slug, path: worktreePath, branch: '' },
          carriedPaths: [],
        };
      },
    });
    const bridge = makeBridge(1, new Set(['source-session']));
    bridge.getSessionSummary = (sessionId: string) => {
      if (sessionId !== 'source-session') {
        throw new SessionNotFoundError(sessionId);
      }
      return {
        sessionId,
        workspaceCwd: repo,
        createdAt: '2026-08-16T00:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      };
    };
    bridge.getSessionExecutionSnapshot = () => ({
      workspaceCwd: repo,
      effectiveCwd: repo,
    });
    const runtime: WorkspaceRuntime = {
      workspaceId: 'branch-log-primary',
      workspaceCwd: repo,
      sessionRuntimeBaseDir: runtimeDir,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge,
      workspaceService: {} as DaemonWorkspaceService,
      routeFileSystemFactory: {} as WorkspaceFileSystemFactory,
      clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
    };
    const app = createServeApp({ ...baseOpts, workspace: repo }, undefined, {
      workspaceRegistry: createWorkspaceRegistry([runtime]),
      daemonLog,
    });
    return { app, worktreePath };
  }

  it('logs the four-field payload when the service reports creation failure', async () => {
    createMode = 'return-failure';
    const { app } = arm('real-fail');
    const res = await request(app)
      .post('/session/source-session/branch')
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ worktree: { slug: 'real-fail' } });
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('worktree_create_failed');
    expect(daemonLog.warn).toHaveBeenCalledWith('worktree creation failed', {
      route: 'POST /session/:id/branch',
      workspaceCwd: repo,
      slug: 'real-fail',
      error: 'boom',
    });
    expect(journalAtFailure).toBe(true);
    expect(await journalEntries()).toEqual([]);
  });

  const errnoShapes: Array<Record<string, string>> = [
    { syscall: 'mkdir' },
    { path: '/nonexistent/x' },
  ];
  it.each(errnoShapes)(
    'normalizes an errno cause from the journal persist (%j)',
    async (shape) => {
      createMode = 'create';
      mockJournal.failPhase = 'worktree-created';
      mockJournal.errShape = shape;
      mockJournal.onFail = async () => {
        journalAtFailure = (await journalEntries()).length > 0;
      };
      const { app, worktreePath } = arm('errno-fail');
      const res = await request(app)
        .post('/session/source-session/branch')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ worktree: { slug: 'errno-fail' } });
      expect(res.status).toBe(500);
      expect(res.body.code).toBe('worktree_create_failed');
      expect(daemonLog.warn).toHaveBeenCalledWith('worktree creation failed', {
        route: 'POST /session/:id/branch',
        workspaceCwd: repo,
        slug: 'errno-fail',
        error: 'Failed to prepare worktree branch',
        cause: 'boom',
      });
      expect(journalAtFailure).toBe(true);
      expect(await journalEntries()).toEqual([]);
      await expect(fsp.lstat(worktreePath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );
});
