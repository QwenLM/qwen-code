/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listGitWorktrees,
  removeGitWorktree,
  worktreeAdminHoldsModules,
  worktreeHoldsSubmodules,
} from '@qwen-code/qwen-code-core/utils/git-worktrees.js';
import { getGitWorkingTreeStatus } from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './workspace-git-worktrees.js';

vi.mock('@qwen-code/qwen-code-core/utils/git-worktrees.js', async (real) => ({
  ...(await real<
    typeof import('@qwen-code/qwen-code-core/utils/git-worktrees.js')
  >()),
  commitIsReachable: vi.fn(),
  listGitWorktrees: vi.fn(),
  lockGitWorktree: vi.fn(),
  pruneGitWorktrees: vi.fn(),
  dryRunGitWorktreePrune: vi.fn(),
  removeGitWorktree: vi.fn(),
  unlockGitWorktree: vi.fn(),
  worktreeAdminHoldsModules: vi.fn(),
  worktreeHoldsSubmodules: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/utils/gitDiff.js', () => ({
  getGitWorkingTreeStatus: vi.fn(),
}));

const listMock = vi.mocked(listGitWorktrees);
const removeMock = vi.mocked(removeGitWorktree);
const adminModulesMock = vi.mocked(worktreeAdminHoldsModules);
const submodulesMock = vi.mocked(worktreeHoldsSubmodules);
const statusMock = vi.mocked(getGitWorkingTreeStatus);

const ROOT = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-concurrency-')),
);
const LINKED_PATH = path.join(ROOT, '.qwen', 'worktrees', 'swift-fox');

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const MAIN = {
  path: ROOT,
  head: 'a'.repeat(40),
  branch: 'main',
  detached: false,
  bare: false,
  isMain: true,
};
const LINKED = {
  path: LINKED_PATH,
  head: 'b'.repeat(40),
  branch: 'qwen/swift-fox',
  detached: false,
  bare: false,
  isMain: false,
};
const CLEAN = {
  branch: 'qwen/swift-fox',
  detached: false,
  hasHead: true,
  hasUpstream: false,
  ahead: 0,
  behind: 0,
  staged: 0,
  unstaged: 0,
  untracked: 0,
  conflicted: 0,
  stashCount: 0,
};

function runtime(
  workspaceId: string,
  workspaceCwd: string,
  trusted: boolean,
  liveSessions: Array<{
    sessionId: string;
    worktree?: { path: string };
  }> = [],
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted,
    sessionRuntimeBaseDir: path.join(ROOT, '.session-runtime'),
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: {
      publishWorkspaceEvent: vi.fn(),
      listWorkspaceSessions: (cwd: string) =>
        cwd === workspaceCwd ? liveSessions : [],
    } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

function mountWithRegistry(runtimes: WorkspaceRuntime[]) {
  const workspaceRegistry = createWorkspaceRegistry(runtimes);
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
    mutate:
      () =>
      (_req: unknown, _res: unknown, next: () => void): void =>
        next(),
  });
  return { app, workspaceRegistry };
}

function mount(runtimes: WorkspaceRuntime[]) {
  return mountWithRegistry(runtimes).app;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !predicate(); tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(predicate()).toBe(true);
}

function createCheckoutFixture(targetPath: string): void {
  fs.rmSync(targetPath, { recursive: true, force: true });
  fs.mkdirSync(targetPath, { recursive: true });
  fs.writeFileSync(path.join(targetPath, '.git'), 'gitdir: /somewhere\n');
}

describe('workspace git worktree queued removal concurrency', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    createCheckoutFixture(LINKED_PATH);
    listMock.mockResolvedValue([MAIN, LINKED]);
    statusMock.mockResolvedValue(CLEAN);
    removeMock.mockImplementation(async (_cwd, target) => {
      fs.rmSync(target, { recursive: true, force: true });
    });
    adminModulesMock.mockResolvedValue('absent');
    submodulesMock.mockResolvedValue('absent');
  });

  it.each([false, true])(
    'rechecks active sessions after a queued removal waits (force=%s) (R1)',
    async (force) => {
      const SECOND = path.join(ROOT, 'second-workspace');
      const firstPath = path.join(ROOT, 'queued-first');
      const secondPath = path.join(ROOT, 'queued-second');
      createCheckoutFixture(secondPath);
      const liveSessions: Array<{
        sessionId: string;
        worktree: { path: string };
      }> = [];
      const release = deferred();
      listMock.mockImplementation(async (cwd: string) => [
        MAIN,
        { ...LINKED, path: cwd === ROOT ? firstPath : secondPath },
      ]);
      removeMock.mockImplementation(async (_cwd, target) => {
        if (target === firstPath) await release.promise;
      });
      const secondary = runtime('secondary', SECOND, true, liveSessions);
      const app = mount([runtime('primary', ROOT, true), secondary]);
      const first = request(app)
        .post('/workspaces/primary/git/worktrees/remove')
        .send({ path: firstPath, force: true })
        .then((response) => response);
      await waitUntil(() => removeMock.mock.calls.length === 1);
      const second = request(app)
        .post('/workspaces/secondary/git/worktrees/remove')
        .send({ path: secondPath, force })
        .then((response) => response);
      await waitUntil(() =>
        listMock.mock.calls.some((call) => call[0] === SECOND),
      );
      liveSessions.push({
        sessionId: 'queued-live',
        worktree: { path: secondPath },
      });
      release.resolve();
      expect((await first).status).toBe(200);
      expect((await second).status).toBe(409);
      expect((await second).body.code).toBe('worktree_in_use');
      expect(removeMock).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(secondPath)).toBe(true);
    },
  );

  it.each([false, true])(
    'rechecks workspace registration after a queued removal waits (force=%s) (R1)',
    async (force) => {
      const SECOND = path.join(ROOT, 'second-workspace');
      const target = path.join(ROOT, 'queued-registration');
      createCheckoutFixture(target);
      const release = deferred();
      listMock.mockImplementation(async (cwd: string) => [
        MAIN,
        {
          ...LINKED,
          path: cwd === ROOT ? path.join(ROOT, 'queued-first') : target,
        },
      ]);
      removeMock.mockImplementation(async (_cwd, targetPath) => {
        if (targetPath !== target) await release.promise;
      });
      const { app, workspaceRegistry } = mountWithRegistry([
        runtime('primary', ROOT, true),
        runtime('secondary', SECOND, true),
      ]);
      const first = request(app)
        .post('/workspaces/primary/git/worktrees/remove')
        .send({ path: path.join(ROOT, 'queued-first'), force: true })
        .then((response) => response);
      await waitUntil(() => removeMock.mock.calls.length === 1);
      const second = request(app)
        .post('/workspaces/secondary/git/worktrees/remove')
        .send({ path: target, force })
        .then((response) => response);
      await waitUntil(() =>
        listMock.mock.calls.some((call) => call[0] === SECOND),
      );
      const late = {
        ...runtime('late', target, true),
        sessionRuntimeBaseDir: path.join(ROOT, '.late-session-runtime'),
      };
      workspaceRegistry.add(late);
      release.resolve();
      expect((await first).status).toBe(200);
      expect((await second).status).toBe(409);
      expect((await second).body.code).toBe('worktree_is_workspace');
      expect(removeMock).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(target)).toBe(true);
    },
  );

  it.each([false, true])(
    'rejects a replaced checkout after a queued removal waits (force=%s) (R1)',
    async (force) => {
      const SECOND = path.join(ROOT, 'second-workspace');
      const target = path.join(ROOT, 'queued-replaced');
      createCheckoutFixture(target);
      const firstEntry = { ...LINKED, path: target, head: 'b'.repeat(40) };
      const replacement = {
        ...firstEntry,
        head: 'c'.repeat(40),
        branch: 'qwen/replacement',
      };
      let secondLists = 0;
      const release = deferred();
      listMock.mockImplementation(async (cwd: string) => {
        if (cwd === ROOT)
          return [MAIN, { ...LINKED, path: path.join(ROOT, 'queued-first') }];
        secondLists += 1;
        return [MAIN, secondLists < 3 ? firstEntry : replacement];
      });
      removeMock.mockImplementation(async (_cwd, targetPath) => {
        if (targetPath !== target) await release.promise;
      });
      const app = mount([
        runtime('primary', ROOT, true),
        runtime('secondary', SECOND, true),
      ]);
      const first = request(app)
        .post('/workspaces/primary/git/worktrees/remove')
        .send({ path: path.join(ROOT, 'queued-first'), force: true })
        .then((response) => response);
      await waitUntil(() => removeMock.mock.calls.length === 1);
      const second = request(app)
        .post('/workspaces/secondary/git/worktrees/remove')
        .send({ path: target, force })
        .then((response) => response);
      await waitUntil(() => secondLists >= 2);
      release.resolve();
      expect((await first).status).toBe(200);
      expect((await second).status).toBe(409);
      expect((await second).body.code).toBe('worktree_changed');
      expect(removeMock).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(target)).toBe(true);
    },
  );

  it('counts hidden untracked files created during the wait for removal', async () => {
    const firstPath = path.join(ROOT, 'queued-first');
    const lateFile = path.join(LINKED_PATH, 'unsaved.txt');
    const release = deferred();
    listMock.mockResolvedValue([MAIN, { ...LINKED, path: firstPath }, LINKED]);
    removeMock.mockImplementationOnce(() => release.promise);
    statusMock.mockImplementation(async (_, options) => ({
      ...CLEAN,
      untracked:
        options?.countHiddenUntracked && fs.existsSync(lateFile) ? 1 : 0,
    }));
    const app = mount([runtime('primary', ROOT, true)]);
    const remove = (target: string, force: boolean) =>
      request(app)
        .post('/workspaces/primary/git/worktrees/remove')
        .send({ path: target, force })
        .then((response) => response);
    const first = remove(firstPath, true);
    await waitUntil(() => removeMock.mock.calls.length === 1);
    const before = listMock.mock.calls.length;
    const second = remove(LINKED_PATH, false);
    try {
      await waitUntil(() => listMock.mock.calls.length >= before + 2);
      fs.writeFileSync(lateFile, 'keep me');
    } finally {
      release.resolve();
    }
    expect((await first).status).toBe(200);
    const result = await second;
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'worktree_dirty', changes: 1 });
    expect(removeMock).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(lateFile, 'utf8')).toBe('keep me');
  });

  it('rechecks generation after queued async target lookup (R1)', async () => {
    const SECOND = path.join(ROOT, 'second-workspace');
    const target = path.join(ROOT, 'queued-generation');
    createCheckoutFixture(target);
    const guard = createWorkspaceGenerationGuard();
    const lookupEntered = deferred();
    const releaseLookup = deferred();
    let secondLists = 0;
    listMock.mockImplementation(async (cwd: string) => {
      if (cwd === ROOT)
        return [MAIN, { ...LINKED, path: path.join(ROOT, 'queued-first') }];
      secondLists += 1;
      if (secondLists === 3) {
        lookupEntered.resolve();
        await releaseLookup.promise;
      }
      return [MAIN, { ...LINKED, path: target }];
    });
    const secondary = {
      ...runtime('secondary', SECOND, true),
      generationGuard: guard,
    };
    const app = mount([runtime('primary', ROOT, true), secondary]);
    const second = request(app)
      .post('/workspaces/secondary/git/worktrees/remove')
      .send({ path: target, force: true })
      .then((response) => response);
    await lookupEntered.promise;
    guard.close();
    releaseLookup.resolve();
    expect((await second).status).toBe(503);
    expect((await second).body.code).toBe('workspace_runtime_unavailable');
    expect(removeMock).not.toHaveBeenCalled();
    expect(fs.existsSync(target)).toBe(true);
  });
});
