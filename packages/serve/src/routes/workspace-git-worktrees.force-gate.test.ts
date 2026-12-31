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
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './workspace-git-worktrees.js';

// Spread over the real module rather than replacing it: `realpathOrSelf` is
// a pure path helper the route compares paths with, and a stub for it would
// make every comparison here agree with itself for the wrong reason.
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

// The route asks the filesystem whether a listed worktree still has a
// `.git` to read before probing its state, so the fixture paths have to be
// real even though every git command is mocked.
const ROOT = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-force-gate-')),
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
    // Session state under this suite's own temp root: the removal gate reads
    // session sidecars, and without this it would read the real home's.
    sessionRuntimeBaseDir: path.join(ROOT, '.session-runtime'),
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: {
      publishWorkspaceEvent: vi.fn(),
      // The real bridge is bound to one workspace and answers `[]` for any
      // other cwd, so the fake has to honour its argument — otherwise a
      // caller that asks the wrong bridge the wrong question still gets
      // sessions back here while getting nothing in production.
      listWorkspaceSessions: (cwd: string) =>
        cwd === workspaceCwd ? liveSessions : [],
    } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

function mount(runtimes: WorkspaceRuntime[]) {
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry(runtimes),
    sendBridgeError,
    mutate:
      () =>
      (_req: unknown, _res: unknown, next: () => void): void =>
        next(),
  });
  return app;
}

describe('workspace git worktree force gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Rebuilt rather than topped up: a test that leaves a `.git` *directory*
    // behind would make every later one fail writing the gitfile.
    fs.rmSync(LINKED_PATH, { recursive: true, force: true });
    fs.mkdirSync(LINKED_PATH, { recursive: true });
    fs.writeFileSync(path.join(LINKED_PATH, '.git'), 'gitdir: /somewhere\n');
    listMock.mockResolvedValue([MAIN, LINKED]);
    statusMock.mockResolvedValue(CLEAN);
    // git deletes the checkout as part of a successful removal, so the fake
    // has to as well: the route reports whether the directory outlived the
    // registration, and a fake that never deletes would make every success
    // look like a removal git could not finish.
    removeMock.mockImplementation(async (_cwd, target) => {
      fs.rmSync(target, { recursive: true, force: true });
    });
    adminModulesMock.mockResolvedValue('absent');
    submodulesMock.mockResolvedValue('absent');
  });

  it('refuses a worktree with live sessions at every force level', async () => {
    const app = mount([
      runtime('primary', ROOT, true, [
        { sessionId: 's1', worktree: { path: LINKED.path } },
        {
          sessionId: 's2',
          worktree: { path: '/work/main/.qwen/worktrees/other' },
        },
        { sessionId: 's3' },
      ]),
    ]);
    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_in_use',
      sessions: 1,
    });
    // Clean, so there is nothing else to warn about.
    expect(refused.body.changes).toBeUndefined();

    // A live session is a hard protection, not a refusal the second click
    // overrides: force must strand nothing.
    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path, force: true });
    expect(forced.status).toBe(409);
    expect(forced.body).toMatchObject({
      code: 'worktree_in_use',
      sessions: 1,
    });
    expect(removeMock).not.toHaveBeenCalled();
    expect(fs.existsSync(LINKED_PATH)).toBe(true);
  });

  it('refuses force for a live session that belongs to a sibling workspace', async () => {
    // The tab's own session list cannot see this session, so the client may
    // offer force on a false premise; the server is the gate that holds.
    const app = mount([
      runtime('primary', ROOT, true, []),
      runtime('secondary', '/work/other', true, [
        { sessionId: 'elsewhere', worktree: { path: LINKED.path } },
      ]),
    ]);
    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path, force: true });
    expect(forced.status).toBe(409);
    expect(forced.body).toMatchObject({
      code: 'worktree_in_use',
      sessions: 1,
    });
    expect(removeMock).not.toHaveBeenCalled();
    expect(fs.existsSync(LINKED_PATH)).toBe(true);
  });
});
