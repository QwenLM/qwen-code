/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PersonalWorkerAgent } from './personal-worker-agent.js';
import { workspaceIdentity } from './personal-worker-git-legacy.js';
import { runPersonalWorkerWorkspaceGit } from './personal-worker-git.js';

vi.mock('node:child_process', { spy: true });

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

function initRepo(dir: string, ...initArgs: string[]): void {
  git(dir, 'init', '-q', '-b', 'main', ...initArgs);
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

async function readGit(root: string, operation: string, path = 'README.md') {
  const reply = await runPersonalWorkerWorkspaceGit({
    body: {
      protocolVersion: 1,
      canonicalRoot: root,
      cwdRelative: '.',
      git: {
        protocolVersion: 1,
        operation,
        ...(operation === 'diffFile' ? { path } : {}),
      },
    },
    allowedRoots: [root],
    clientVersion: '0.35.1',
  });
  return reply.body['git'];
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PersonalWorkerWorkspaceGit', () => {
  it.skipIf(process.platform !== 'linux')(
    'keeps non-UTF-8 tracked filenames distinct in v1 status, diff and diffFile',
    async () => {
      const root = createTempDir('pw-git-bytes-');
      initRepo(root);
      const files = [
        Buffer.concat([Buffer.from(root + '/a-'), Buffer.from([0xe9])]),
        Buffer.concat([Buffer.from(root + '/a-'), Buffer.from([0xea])]),
        join(root, 'a-~xe9'),
        join(root, 'a-中文'),
      ];
      for (const file of files) writeFileSync(file, 'before\n');
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'names');
      for (const [i, file] of files.entries())
        writeFileSync(file, 'after-' + i + '\n');
      expect(await readGit(root, 'status')).toMatchObject({
        data: { unstaged: 4 },
      });
      const paths = ['a-~xe9', 'a-~xea', 'a-~x7exe9', 'a-中文'];
      expect(await readGit(root, 'diff')).toMatchObject({
        data: {
          filesCount: 4,
          hiddenCount: 0,
          files: expect.arrayContaining(
            paths.map((path) => expect.objectContaining({ path })),
          ),
        },
      });
      for (const [i, path] of paths.entries()) {
        expect(await readGit(root, 'diffFile', path)).toMatchObject({
          data: { path, hunks: [{ lines: ['-before', '+after-' + i] }] },
        });
      }
      writeFileSync(files[0], Buffer.from([0xe9, 0x0a]));
      expect(await readGit(root, 'diffFile', paths[0])).toMatchObject({
        error: { code: 'workspace_git_unavailable' },
      });
    },
  );

  it('reads a reftable checkout and still validates tables.list', async (ctx) => {
    const help = spawnSync('git', ['init', '-h'], { encoding: 'utf8' });
    if (!(help.stdout + help.stderr).includes('--ref-format'))
      ctx.skip('git init lacks --ref-format');
    const root = createTempDir('pw-git-reftable-');
    initRepo(root, '--ref-format=reftable');
    writeFileSync(join(root, 'README.md'), 'changed\n');
    expect(await readGit(root, 'status')).toMatchObject({
      data: { branch: 'main', unstaged: 1 },
    });
    expect(await readGit(root, 'diff')).toMatchObject({
      data: { filesCount: 1, files: [{ path: 'README.md' }] },
    });
    expect(await readGit(root, 'diffFile')).toMatchObject({
      data: { hunks: [{ lines: ['-hello', '+changed'] }] },
    });
    expect(await readGit(root, 'log')).toMatchObject({
      data: { entries: [{ subject: 'initial commit' }] },
    });
    writeFileSync(join(root, '.git/reftable/tables.list'), 'bad/path.ref\n');
    expect(await readGit(root, 'status')).toMatchObject({
      error: { code: 'workspace_git_scope_invalid' },
    });
  });

  it.each(['index', 'branch tip', 'commit'])(
    'discards status if the %s changes after the index copy',
    async (change) => {
      const root = createTempDir('pw-git-status-');
      initRepo(root);
      writeFileSync(join(root, 'new.txt'), 'new\n');
      const real =
        await vi.importActual<typeof import('node:child_process')>(
          'node:child_process',
        );
      let changed = false;
      vi.mocked(spawn).mockImplementation((cmd, args, opts) => {
        if (!changed && args.includes('status')) {
          if (change === 'branch tip') {
            const oid = git(
              root,
              'commit-tree',
              'HEAD^{tree}',
              '-p',
              'HEAD',
              '-m',
              'next',
            );
            git(root, 'update-ref', 'refs/heads/main', oid.trim());
          } else {
            git(root, 'add', 'new.txt');
            if (change === 'commit') git(root, 'commit', '-qm', 'next');
          }
          changed = true;
        }
        return real.spawn(cmd, args, opts);
      });
      const result = await readGit(root, 'status');
      expect(changed).toBe(true);
      expect(result).toMatchObject({
        error: { code: 'workspace_git_unavailable' },
      });
      expect(await readGit(root, 'status')).toMatchObject({
        data: {
          staged: change === 'index' ? 1 : 0,
          untracked: change === 'branch tip' ? 1 : 0,
        },
      });
    },
  );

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

    const { markerId } = await workspaceIdentity(repoDir);
    const legacy = await noShellAgent.handleRequest({
      requestId: 'req-legacy',
      kind: 'WORKSPACE_GIT',
      method: 'POST',
      path: '/workspace-git',
      headers: {},
      body: JSON.stringify({ path: repoDir, markerId, operation: 'status' }),
    });
    expect(legacy.status).toBe(200);
    expect(JSON.parse(legacy.body ?? '{}')).toEqual({
      branch: 'main',
      changed: 0,
    });
  });
});
