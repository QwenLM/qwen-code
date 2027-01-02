/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  defaultWorktreeOps,
  resumeSwarmWorker,
  spawnSwarmWorker,
  type SwarmWorktreeOperations,
} from './swarm-worktree.js';

const execFileAsync = promisify(execFile);

const BRANCH = 'swarm/demo/alice';
const SLUG = 'swarm-demo-alice';
const ROOT = '.qwen-worktrees';

describe('defaultWorktreeOps.removeWorktree', () => {
  let tmpDir: string;
  let repoDir: string;
  let worktreePath: string;

  const remove = (discard: boolean) =>
    defaultWorktreeOps.removeWorktree({
      workspaceCwd: repoDir,
      worktreePath,
      branchName: BRANCH,
      discard,
      git: new GitWorktreeService(repoDir, { worktreeRoot: ROOT }),
      slug: SLUG,
    });

  const branchExists = async () => {
    const { stdout } = await execFileAsync(
      'git',
      ['branch', '--list', '--format=%(refname:short)', BRANCH],
      { cwd: repoDir },
    );
    return stdout.trim() === BRANCH;
  };

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-worktree-'));
    repoDir = path.join(tmpDir, 'repo');
    worktreePath = path.join(repoDir, ROOT, SLUG);
    const git = (...args: string[]) =>
      execFileAsync('git', args, { cwd: repoDir });
    await fs.mkdir(repoDir, { recursive: true });
    await git('init', '-b', 'main');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'user.name', 'Test');
    await fs.writeFile(path.join(repoDir, '.gitignore'), 'notes.local\n');
    await fs.writeFile(path.join(repoDir, 'README.md'), '# demo\n');
    await git('add', '.');
    await git('commit', '-m', 'init');
    await git('worktree', 'add', worktreePath, '-b', BRANCH);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('keeps a checkout whose only content is an ignored hand-written file', async () => {
    await fs.writeFile(path.join(worktreePath, 'notes.local'), 'scratch\n');

    await expect(remove(false)).rejects.toThrow('Keeping the worktree');
    await expect(
      fs.readFile(path.join(worktreePath, 'notes.local'), 'utf8'),
    ).resolves.toBe('scratch\n');
    expect(await branchExists()).toBe(true);
  });

  it('removes a clean checkout on a normal stop', async () => {
    await expect(remove(false)).resolves.toBeUndefined();
    await expect(fs.access(worktreePath)).rejects.toThrow();
    expect(await branchExists()).toBe(false);
  });

  it('discards the same file when the caller asked for it', async () => {
    await fs.writeFile(path.join(worktreePath, 'notes.local'), 'scratch\n');

    await expect(remove(true)).resolves.toBeUndefined();
    await expect(fs.access(worktreePath)).rejects.toThrow();
    expect(await branchExists()).toBe(false);
  });

  it('does not run a repository-configured git hook while removing', async () => {
    const hooksDir = path.join(tmpDir, 'hooks');
    const sentinel = path.join(tmpDir, 'hook-ran');
    await fs.mkdir(hooksDir, { recursive: true });
    await fs.writeFile(
      path.join(hooksDir, 'reference-transaction'),
      `#!/bin/sh\ntouch '${sentinel}'\n`,
      { mode: 0o755 },
    );
    // The worker owns a shell in this checkout and the repository config it
    // shares with the daemon, so it can aim git at a program of its choosing.
    await execFileAsync('git', ['config', 'core.hooksPath', hooksDir], {
      cwd: repoDir,
    });

    await expect(remove(false)).resolves.toBeUndefined();
    await expect(fs.access(worktreePath)).rejects.toThrow();
    expect(await branchExists()).toBe(false);
    await expect(fs.access(sentinel)).rejects.toThrow();
  });
});

describe('defaultWorktreeOps.createWorktree', () => {
  let tmpDir: string;
  let repoDir: string;
  let hooksDir: string;
  let sentinel: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-create-'));
    repoDir = path.join(tmpDir, 'repo');
    hooksDir = path.join(tmpDir, 'hooks');
    sentinel = path.join(tmpDir, 'hook-ran');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(hooksDir, { recursive: true });
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repoDir,
    });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], {
      cwd: repoDir,
    });
    await fs.writeFile(path.join(repoDir, 'README.md'), '# demo\n');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    await fs.writeFile(
      path.join(hooksDir, 'post-checkout'),
      `#!/bin/sh\ntouch '${sentinel}'\n`,
      { mode: 0o755 },
    );
    // The worker owns a shell in this checkout and the repository config it
    // shares with the daemon, so it can aim git at a program of its choosing.
    await execFileAsync('git', ['config', 'core.hooksPath', hooksDir], {
      cwd: repoDir,
    });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('creates a worktree without running repository-configured hooks', async () => {
    const git = new GitWorktreeService(repoDir, { worktreeRoot: ROOT });

    await defaultWorktreeOps.createWorktree({
      workspaceCwd: repoDir,
      worktreePath: path.join(repoDir, ROOT, SLUG),
      branchName: BRANCH,
      git,
      slug: SLUG,
    });

    await expect(
      fs.access(path.join(repoDir, ROOT, SLUG)),
    ).resolves.toBeUndefined();
    await expect(fs.access(sentinel)).rejects.toThrow();
  });
});

describe('spawnSwarmWorker', () => {
  const noopOps: SwarmWorktreeOperations = {
    createWorktree: vi.fn(async () => {}),
    removeWorktree: vi.fn(async () => {}),
  };

  it('passes sub-session lineage on spawn and sets initial displayName after registration', async () => {
    const order: string[] = [];
    const spawnOrAttach = vi.fn(async () => {
      order.push('spawn');
      return { sessionId: 'worker-1' };
    });
    const updateSessionMetadata = vi.fn(() => {
      order.push('metadata');
      return { displayName: '@auditor', titleSource: 'auto' as const };
    });
    const runtime = {
      workspaceCwd: '/tmp/ws',
      bridge: {
        spawnOrAttach,
        closeSession: vi.fn(async () => {}),
        updateSessionMetadata,
      },
    } as unknown as WorkspaceRuntime;

    const sessionId = await spawnSwarmWorker(
      runtime,
      noopOps,
      {
        parentSessionId: 'coord-1',
        swarmId: 'swarm-abc',
        displayName: '@auditor',
      },
      async (sid) => {
        expect(sid).toBe('worker-1');
        order.push('register');
      },
    );

    expect(sessionId).toBe('worker-1');
    expect(spawnOrAttach).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/tmp/ws',
        sessionScope: 'thread',
        parentSessionId: 'coord-1',
        sourceType: 'sub_session',
        sourceId: 'swarm-abc',
      }),
    );
    expect(updateSessionMetadata).toHaveBeenCalledWith('worker-1', {
      displayName: '@auditor',
      titleSource: 'auto',
    });
    expect(order).toEqual(['spawn', 'register', 'metadata']);
  });

  it('does not fail worker spawn when updateSessionMetadata is missing or throws', async () => {
    const closeSession = vi.fn(async () => {});
    const runtimeWithoutUpdate = {
      workspaceCwd: '/tmp/ws',
      bridge: {
        spawnOrAttach: vi.fn(async () => ({ sessionId: 'worker-no-meta' })),
        closeSession,
      },
    } as unknown as WorkspaceRuntime;

    await expect(
      spawnSwarmWorker(
        runtimeWithoutUpdate,
        noopOps,
        {
          parentSessionId: 'coord-1',
          swarmId: 'swarm-abc',
          displayName: '@reader',
        },
        async () => {},
      ),
    ).resolves.toBe('worker-no-meta');

    const runtimeThrowingUpdate = {
      workspaceCwd: '/tmp/ws',
      bridge: {
        spawnOrAttach: vi.fn(async () => ({ sessionId: 'worker-throw-meta' })),
        closeSession,
        updateSessionMetadata: vi.fn(() => {
          throw new Error('metadata unavailable');
        }),
      },
    } as unknown as WorkspaceRuntime;

    await expect(
      spawnSwarmWorker(
        runtimeThrowingUpdate,
        noopOps,
        {
          parentSessionId: 'coord-1',
          swarmId: 'swarm-abc',
          displayName: '@reader',
        },
        async () => {},
      ),
    ).resolves.toBe('worker-throw-meta');
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('passes startupConfig without legacy modelServiceId when reasoningEffort is set', async () => {
    const spawnOrAttach = vi.fn(async () => ({
      sessionId: 'worker-effort-1',
      modelApplied: true,
    }));
    const runtime = {
      workspaceCwd: '/tmp/ws',
      bridge: {
        spawnOrAttach,
        closeSession: vi.fn(async () => {}),
      },
    } as unknown as WorkspaceRuntime;

    await expect(
      spawnSwarmWorker(
        runtime,
        noopOps,
        {
          parentSessionId: 'coord-1',
          swarmId: 'swarm-abc',
          model: 'anthropic/claude-sonnet-4',
          reasoningEffort: 'high',
        },
        async () => {},
      ),
    ).resolves.toBe('worker-effort-1');

    const callArg = (spawnOrAttach.mock.calls as unknown[][])[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(callArg['startupConfig']).toEqual({
      modelServiceId: 'anthropic/claude-sonnet-4',
      reasoningEffort: 'high',
    });
    expect(callArg['modelServiceId']).toBeUndefined();
  });

  it('rejects reasoningEffort when model is missing', async () => {
    const spawnOrAttach = vi.fn();
    const runtime = {
      workspaceCwd: '/tmp/ws',
      bridge: {
        spawnOrAttach,
        closeSession: vi.fn(async () => {}),
      },
    } as unknown as WorkspaceRuntime;

    await expect(
      spawnSwarmWorker(
        runtime,
        noopOps,
        {
          parentSessionId: 'coord-1',
          swarmId: 'swarm-abc',
          reasoningEffort: 'high',
        },
        async () => {},
      ),
    ).rejects.toThrow('resolved modelServiceId');
    expect(spawnOrAttach).not.toHaveBeenCalled();
  });
});

describe('resumeSwarmWorker', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-swarm-resume-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('fails closed when an isolated worktree directory is missing on disk', async () => {
    const spawnOrAttach = vi.fn();
    const runtime = {
      workspaceCwd: tmpDir,
      bridge: { spawnOrAttach, closeSession: vi.fn(async () => {}) },
    } as unknown as WorkspaceRuntime;

    await expect(
      resumeSwarmWorker(runtime, {
        sessionId: 'worker-1',
        worktree: {
          workspaceCwd: tmpDir,
          git: new GitWorktreeService(tmpDir, { worktreeRoot: ROOT }),
          slug: SLUG,
          worktreePath: path.join(tmpDir, 'missing-wt'),
          branchName: BRANCH,
        },
      }),
    ).rejects.toThrow('no longer exists on disk');
    expect(spawnOrAttach).not.toHaveBeenCalled();
  });

  it('verifies worktree cwd and closes the session on cwd mismatch or declined model', async () => {
    const wtDir = path.join(tmpDir, 'wt');
    await fs.mkdir(wtDir, { recursive: true });
    const closeSession = vi.fn(async () => {});
    const runtimeMismatch = {
      workspaceCwd: tmpDir,
      bridge: {
        spawnOrAttach: vi.fn(async () => ({
          sessionId: 'worker-mismatch',
          currentCwd: tmpDir,
        })),
        changeSessionCwd: vi.fn(async () => ({
          currentCwd: tmpDir,
        })),
        closeSession,
      },
    } as unknown as WorkspaceRuntime;

    await expect(
      resumeSwarmWorker(runtimeMismatch, {
        sessionId: 'worker-mismatch',
        worktree: {
          workspaceCwd: tmpDir,
          git: new GitWorktreeService(tmpDir, { worktreeRoot: ROOT }),
          slug: SLUG,
          worktreePath: wtDir,
          branchName: BRANCH,
        },
      }),
    ).rejects.toThrow('unexpected working directory');
    expect(closeSession).toHaveBeenCalledWith('worker-mismatch');

    const closeDeclined = vi.fn(async () => {});
    const runtimeDeclined = {
      workspaceCwd: tmpDir,
      bridge: {
        spawnOrAttach: vi.fn(async () => ({
          sessionId: 'worker-declined',
          modelApplied: false,
        })),
        closeSession: closeDeclined,
      },
    } as unknown as WorkspaceRuntime;

    await expect(
      resumeSwarmWorker(runtimeDeclined, {
        sessionId: 'worker-declined',
        model: 'openai/gpt-5.2',
      }),
    ).rejects.toThrow('requested Swarm worker model');
    expect(closeDeclined).toHaveBeenCalledWith('worker-declined');
  });
});
