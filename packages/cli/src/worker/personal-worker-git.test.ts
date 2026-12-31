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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PersonalWorkerAgent } from './personal-worker-agent.js';
import { runPersonalWorkerWorkspaceGit } from './personal-worker-git.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function initRepo(dir: string): void {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', '--local', 'user.name', 'Test Author');
  git(dir, 'config', '--local', 'user.email', 'test@example.com');
  mkdirSync(join(dir, 'packages', 'app'), { recursive: true });
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  writeFileSync(
    join(dir, 'packages', 'app', 'index.ts'),
    'export const v = 1;\n',
  );
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'initial commit');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PersonalWorkerWorkspaceGit', () => {
  it('supports capabilities, status, diff, diffFile, and log including subdirectories and Husky/partialClone config', async () => {
    const allowedRoot = createTempDir('pw-git-allowed-');
    const repoDir = join(allowedRoot, 'repo');
    mkdirSync(repoDir, { recursive: true });
    initRepo(repoDir);

    // Developer-standard Husky hooksPath and partial clone config must work safely.
    git(repoDir, 'config', '--local', 'core.hooksPath', '.husky/_');
    git(repoDir, 'config', '--local', 'extensions.partialClone', 'origin');
    git(repoDir, 'config', '--local', 'remote.origin.promisor', 'true');

    writeFileSync(join(repoDir, 'README.md'), 'hello\nworld\n');
    writeFileSync(
      join(repoDir, 'packages', 'app', 'new.ts'),
      'export const n = 2;\n',
    );

    const capReply = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: repoDir,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'capabilities' },
      },
      allowedRoots: [allowedRoot],
      clientVersion: '0.35.1',
    });
    expect(capReply).toEqual({
      status: 200,
      body: { workspaceGit: 1 },
    });

    const statusReply = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: repoDir,
        cwdRelative: 'packages/app',
        git: { protocolVersion: 1, operation: 'status' },
      },
      allowedRoots: [allowedRoot],
      clientVersion: '0.35.1',
    });
    expect(statusReply.status).toBe(200);
    expect(statusReply.body).toMatchObject({
      qwenVersion: '0.35.1',
      git: {
        protocolVersion: 1,
        operation: 'status',
        data: {
          v: 2,
          branch: 'main',
          detached: false,
          hasHead: true,
          unstaged: 1,
          untracked: 1,
        },
      },
    });

    const diffReply = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: repoDir,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'diff' },
      },
      allowedRoots: [allowedRoot],
      clientVersion: '0.35.1',
    });
    expect(diffReply.status).toBe(200);
    expect(diffReply.body).toMatchObject({
      qwenVersion: '0.35.1',
      git: {
        protocolVersion: 1,
        operation: 'diff',
        data: {
          v: 1,
          available: true,
          filesCount: 2,
        },
      },
    });

    const diffFileReply = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: repoDir,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'diffFile', path: 'README.md' },
      },
      allowedRoots: [allowedRoot],
      clientVersion: '0.35.1',
    });
    expect(diffFileReply.status).toBe(200);
    expect(diffFileReply.body).toMatchObject({
      qwenVersion: '0.35.1',
      git: {
        protocolVersion: 1,
        operation: 'diffFile',
        data: {
          v: 1,
          available: true,
          path: 'README.md',
        },
      },
    });

    const logReply = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: repoDir,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'log', skip: 0, limit: 10 },
      },
      allowedRoots: [allowedRoot],
      clientVersion: '0.35.1',
    });
    expect(logReply.status).toBe(200);
    expect(logReply.body).toMatchObject({
      qwenVersion: '0.35.1',
      git: {
        protocolVersion: 1,
        operation: 'log',
        data: {
          v: 1,
          available: true,
          hasMore: false,
          entries: [expect.objectContaining({ subject: 'initial commit' })],
        },
      },
    });
  });

  it('returns workspace_git_not_repository for a non-Git directory and fails closed on security violations', async () => {
    const allowedRoot = createTempDir('pw-git-sec-');
    const outsideRoot = createTempDir('pw-git-outside-');
    const plainDir = join(allowedRoot, 'plain');
    mkdirSync(plainDir, { recursive: true });

    const notRepo = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: plainDir,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'status' },
      },
      allowedRoots: [allowedRoot],
      clientVersion: '0.35.1',
    });
    expect(notRepo).toEqual({
      status: 200,
      body: {
        qwenVersion: '0.35.1',
        git: {
          protocolVersion: 1,
          error: { code: 'workspace_git_not_repository' },
        },
      },
    });

    // Outside allowedRoots is rejected.
    const outsideCap = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: outsideRoot,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'capabilities' },
      },
      allowedRoots: [allowedRoot],
      clientVersion: '0.35.1',
    });
    expect(outsideCap.status).toBe(409);
    expect(outsideCap.errorCode).toBe('workspace_git_scope_invalid');

    // Path traversal is rejected with 400.
    const badCwd = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: plainDir,
        cwdRelative: '../outside',
        git: { protocolVersion: 1, operation: 'status' },
      },
      allowedRoots: [allowedRoot],
      clientVersion: '0.35.1',
    });
    expect(badCwd.status).toBe(400);

    // Unsafe Git config (core.fsmonitor) fails closed.
    const unsafeRepo = join(allowedRoot, 'unsafe-repo');
    mkdirSync(unsafeRepo, { recursive: true });
    initRepo(unsafeRepo);
    git(unsafeRepo, 'config', '--local', 'core.fsmonitor', 'echo pwned');
    const unsafeReply = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: unsafeRepo,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'status' },
      },
      allowedRoots: [allowedRoot],
      clientVersion: '0.35.1',
    });
    expect(unsafeReply).toEqual({
      status: 200,
      body: {
        qwenVersion: '0.35.1',
        git: {
          protocolVersion: 1,
          error: { code: 'workspace_git_unavailable' },
        },
      },
    });

    // Symlinked .git fails closed as workspace_git_scope_invalid.
    const symlinkRepo = join(allowedRoot, 'symlink-repo');
    mkdirSync(symlinkRepo, { recursive: true });
    symlinkSync(join(unsafeRepo, '.git'), join(symlinkRepo, '.git'));
    const symlinkReply = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: symlinkRepo,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'status' },
      },
      allowedRoots: [allowedRoot],
      clientVersion: '0.35.1',
    });
    expect(symlinkReply).toEqual({
      status: 200,
      body: {
        qwenVersion: '0.35.1',
        git: {
          protocolVersion: 1,
          error: { code: 'workspace_git_scope_invalid' },
        },
      },
    });

    // Missing git executable reports 409 workspace_git_unsupported on capabilities.
    const noGit = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: plainDir,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'capabilities' },
      },
      allowedRoots: [allowedRoot],
      clientVersion: '0.35.1',
      probeGit: async () => false,
    });
    expect(noGit.status).toBe(409);
    expect(noGit.errorCode).toBe('workspace_git_unsupported');
  });

  it('advertises workspace/git/1 on PersonalWorkerAgent regardless of allowShell and handles WORKSPACE_GIT relays', async () => {
    const allowedRoot = createTempDir('pw-agent-git-');
    const repoDir = join(allowedRoot, 'repo');
    mkdirSync(repoDir, { recursive: true });
    initRepo(repoDir);

    const noShellAgent = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: 'http://127.0.0.1:8780',
        deviceToken: 'dev-token',
        nodeId: 'pwn_test',
        displayName: 'Test Worker',
        allowedRoots: [allowedRoot],
        allowShell: false,
      },
      clientVersion: '0.35.1',
    });
    expect(noShellAgent.capabilities()).toContain('workspace/git/1');

    const shellAgent = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: 'http://127.0.0.1:8780',
        deviceToken: 'dev-token',
        nodeId: 'pwn_test',
        displayName: 'Test Worker',
        allowedRoots: [allowedRoot],
        allowShell: true,
      },
      clientVersion: '0.35.1',
    });
    expect(shellAgent.capabilities()).toContain('workspace/git/1');

    const capReply = await noShellAgent.handleRequest({
      requestId: 'req-cap',
      kind: 'WORKSPACE_GIT',
      method: 'POST',
      path: '/workspace-git',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        protocolVersion: 1,
        canonicalRoot: repoDir,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'capabilities' },
      }),
    });
    expect(capReply.status).toBe(200);
    expect(JSON.parse(capReply.body ?? '{}')).toEqual({ workspaceGit: 1 });
  });
});
