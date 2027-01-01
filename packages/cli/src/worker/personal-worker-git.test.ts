/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fsp,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { PersonalWorkerAgent } from './personal-worker-agent.js';
import {
  handleWorkspaceGit,
  workspaceIdentity,
} from './personal-worker-git-legacy.js';
import { runPersonalWorkerWorkspaceGit } from './personal-worker-git.js';

vi.mock('node:child_process', { spy: true });

const tempDirs: string[] = [];
const deferredCleanupDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  while (deferredCleanupDirs.length > 0) {
    rmSync(deferredCleanupDirs.pop()!, { recursive: true, force: true });
  }
});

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

  it('supports linked worktrees across status, diff, diffFile, log, subdirectories, Husky, benign config.worktree, and concurrent sibling commits', async () => {
    const rootA = createTempDir('pw-git-wt-a-');
    const rootB = createTempDir('pw-git-wt-b-');
    const mainRepo = join(rootA, 'main');
    mkdirSync(mainRepo, { recursive: true });
    initRepo(mainRepo);
    git(mainRepo, 'config', '--local', 'core.hooksPath', '.husky/_');
    git(mainRepo, 'config', '--local', 'extensions.worktreeConfig', 'true');

    const wt1 = join(rootA, '.qwen-worker-worktrees', 'main', 'wt-1');
    const wt2 = join(rootB, 'wt-2');
    mkdirSync(join(wt1, '..'), { recursive: true });
    git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat-wt-1', wt1, 'HEAD');
    git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat-wt-2', wt2, 'HEAD');
    const wt1GitDir = join(mainRepo, '.git', 'worktrees', 'wt-1');
    writeFileSync(
      join(wt1GitDir, 'config.worktree'),
      '[core]\n\tautocrlf = false\n',
    );
    writeFileSync(join(wt1, 'README.md'), 'hello\nfrom-wt-1\n');
    writeFileSync(
      join(wt1, 'packages', 'app', 'extra.ts'),
      'export const wt = 1;\n',
    );

    const runWt = (
      canonicalRoot: string,
      gitReq: Record<string, unknown>,
      allowedRoots: string[],
      cwdRelative = '.',
    ) =>
      runPersonalWorkerWorkspaceGit({
        body: {
          protocolVersion: 1,
          canonicalRoot,
          cwdRelative,
          git: { protocolVersion: 1, ...gitReq },
        },
        allowedRoots,
        clientVersion: '0.35.1',
      });

    expect(await runWt(wt1, { operation: 'capabilities' }, [rootA])).toEqual({
      status: 200,
      body: { workspaceGit: 1 },
    });
    expect(
      (await runWt(wt1, { operation: 'status' }, [rootA], 'packages/app')).body[
        'git'
      ],
    ).toMatchObject({
      operation: 'status',
      data: { branch: 'feat-wt-1', unstaged: 1, untracked: 1 },
    });
    expect(
      (await runWt(wt1, { operation: 'diff' }, [rootA])).body['git'],
    ).toMatchObject({
      operation: 'diff',
      data: { available: true, filesCount: 2 },
    });
    expect(
      (await runWt(wt1, { operation: 'diffFile', path: 'README.md' }, [rootA]))
        .body['git'],
    ).toMatchObject({
      operation: 'diffFile',
      data: {
        path: 'README.md',
        hunks: [{ lines: expect.arrayContaining(['+from-wt-1']) }],
      },
    });
    expect(
      (await runWt(wt1, { operation: 'log', skip: 0, limit: 10 }, [rootA]))
        .body['git'],
    ).toMatchObject({
      operation: 'log',
      data: {
        entries: [expect.objectContaining({ subject: 'initial commit' })],
      },
    });

    // Cross-allowedRoots linked worktree passes when both roots are authorized.
    expect(
      (await runWt(wt2, { operation: 'status' }, [rootA, rootB])).body['git'],
    ).toMatchObject({
      operation: 'status',
      data: { branch: 'feat-wt-2' },
    });

    // Concurrent commit in sibling worktree wt2 during wt1 read must not cause spurious 409/scope errors.
    const real =
      await vi.importActual<typeof import('node:child_process')>(
        'node:child_process',
      );
    let siblingCommitted = false;
    vi.mocked(spawn).mockImplementation((cmd, args, opts) => {
      if (!siblingCommitted && args.includes('status')) {
        siblingCommitted = true;
        writeFileSync(join(wt2, 'sibling.txt'), 'sibling-change\n');
        git(wt2, 'add', 'sibling.txt');
        git(wt2, 'commit', '-qm', 'sibling concurrent commit');
      }
      return real.spawn(cmd, args, opts);
    });
    const concurrentStatus = await runWt(wt1, { operation: 'status' }, [
      rootA,
      rootB,
    ]);
    expect(siblingCommitted).toBe(true);
    expect(concurrentStatus.body['git']).toMatchObject({
      operation: 'status',
      data: { branch: 'feat-wt-1', unstaged: 1, untracked: 1 },
    });
  });

  it('blocks linked worktree escapes, malicious config.worktree execution, and mid-read TOCTOU swaps', async () => {
    const allowed = createTempDir('pw-git-wt-sec-allow-');
    const outside = createTempDir('pw-git-wt-sec-out-');
    const mainRepo = join(allowed, 'main');
    mkdirSync(mainRepo, { recursive: true });
    initRepo(mainRepo);
    const wt = join(allowed, 'wt-1');
    git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat-sec', wt, 'HEAD');
    const wtGitDir = join(mainRepo, '.git', 'worktrees', 'wt-1');

    const statusOf = (root: string, roots: string[]) =>
      runPersonalWorkerWorkspaceGit({
        body: {
          protocolVersion: 1,
          canonicalRoot: root,
          cwdRelative: '.',
          git: { protocolVersion: 1, operation: 'status' },
        },
        allowedRoots: roots,
        clientVersion: '0.35.1',
      });

    // Only worktree root authorized (mainRepo outside allowedRoots) -> scope invalid.
    expect((await statusOf(wt, [wt])).body['git']).toMatchObject({
      error: { code: 'workspace_git_scope_invalid' },
    });

    // Back-pointer spoofing, submodule (.git/modules/*), and bare repo -> scope invalid.
    const spoofed = join(allowed, 'spoofed');
    mkdirSync(spoofed, { recursive: true });
    writeFileSync(join(spoofed, '.git'), `gitdir: ${wtGitDir}\n`);
    expect((await statusOf(spoofed, [allowed])).body['git']).toMatchObject({
      error: { code: 'workspace_git_scope_invalid' },
    });

    const subModDir = join(mainRepo, '.git', 'modules', 'sub');
    mkdirSync(join(subModDir, 'objects'), { recursive: true });
    mkdirSync(join(subModDir, 'refs'), { recursive: true });
    writeFileSync(join(subModDir, 'HEAD'), 'ref: refs/heads/main\n');
    const subCheckout = join(allowed, 'sub-mod');
    mkdirSync(subCheckout, { recursive: true });
    writeFileSync(join(subCheckout, '.git'), `gitdir: ${subModDir}\n`);
    expect((await statusOf(subCheckout, [allowed])).body['git']).toMatchObject({
      error: { code: 'workspace_git_scope_invalid' },
    });

    const bare = join(allowed, 'bare.git');
    git(allowed, 'init', '-q', '--bare', bare);
    git(mainRepo, 'push', '-q', bare, 'HEAD:refs/heads/main');
    const bareWt = join(allowed, 'bare-wt');
    git(bare, 'worktree', 'add', '-q', bareWt, 'main');
    expect((await statusOf(bareWt, [allowed])).body['git']).toMatchObject({
      error: { code: 'workspace_git_scope_invalid' },
    });

    // commonDir/commondir chaining and alternates -> scope invalid.
    writeFileSync(join(mainRepo, '.git', 'commondir'), `${outside}\n`);
    expect((await statusOf(wt, [allowed])).body['git']).toMatchObject({
      error: { code: 'workspace_git_scope_invalid' },
    });
    rmSync(join(mainRepo, '.git', 'commondir'));

    const wtAlt = join(wtGitDir, 'objects', 'info', 'alternates');
    mkdirSync(join(wtGitDir, 'objects', 'info'), { recursive: true });
    writeFileSync(wtAlt, `${outside}\n`);
    expect((await statusOf(wt, [allowed])).body['git']).toMatchObject({
      error: { code: 'workspace_git_scope_invalid' },
    });
    rmSync(join(wtGitDir, 'objects'), { recursive: true, force: true });

    // Symlink escapes inside worktree config.worktree and commonDir/refs -> scope invalid.
    if (process.platform !== 'win32') {
      const outsideFile = join(outside, 'outside-secret.txt');
      writeFileSync(outsideFile, '[core]\n\tautocrlf = false\n');
      symlinkSync(outsideFile, join(wtGitDir, 'config.worktree'));
      expect((await statusOf(wt, [allowed])).body['git']).toMatchObject({
        error: { code: 'workspace_git_scope_invalid' },
      });
      rmSync(join(wtGitDir, 'config.worktree'));

      symlinkSync(outsideFile, join(mainRepo, '.git', 'refs', 'heads', 'evil'));
      expect((await statusOf(wt, [allowed])).body['git']).toMatchObject({
        error: { code: 'workspace_git_scope_invalid' },
      });
      rmSync(join(mainRepo, '.git', 'refs', 'heads', 'evil'));
    }

    // Malicious config.worktree must be rejected without executing any external binary.
    git(mainRepo, 'config', '--local', 'extensions.worktreeConfig', 'true');
    const sentinel = join(outside, 'pwned-marker');
    const script = join(outside, 'evil.sh');
    writeFileSync(script, `#!/bin/sh\necho pwned > "${sentinel}"\n`);
    if (process.platform !== 'win32') chmodSync(script, 0o755);
    for (const cfg of [
      `[core]\n\tfsmonitor = "${script}"\n`,
      `[core]\n\tsshCommand = "${script}"\n`,
      `[core]\n\thooksPath = "${outside}"\n`,
    ]) {
      writeFileSync(join(wtGitDir, 'config.worktree'), cfg);
      expect((await statusOf(wt, [allowed])).body['git']).toMatchObject({
        error: { code: 'workspace_git_unavailable' },
      });
    }
    expect(existsSync(sentinel)).toBe(false);
    rmSync(join(wtGitDir, 'config.worktree'));

    // Mid-read TOCTOU swaps of commonDir/config, .git, and gitDir/commondir caught post-read.
    const dummyStatus = {
      operation: 'status' as const,
      data: {
        v: 2 as const,
        branch: 'feat-sec',
        detached: false,
        hasHead: true,
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicted: 0,
      },
    };
    const origMainConfig = readFileSync(join(mainRepo, '.git', 'config'));
    for (const [idx, kind] of (
      ['config', 'marker', 'commondir'] as const
    ).entries()) {
      const freshWt = join(allowed, `toctou-${idx}`);
      git(
        mainRepo,
        'worktree',
        'add',
        '-q',
        '-b',
        `feat-toctou-${idx}`,
        freshWt,
        'HEAD',
      );
      const freshGitDir = join(mainRepo, '.git', 'worktrees', `toctou-${idx}`);
      const reply = await runPersonalWorkerWorkspaceGit({
        body: {
          protocolVersion: 1,
          canonicalRoot: freshWt,
          cwdRelative: '.',
          git: { protocolVersion: 1, operation: 'status' },
        },
        allowedRoots: [allowed],
        clientVersion: '0.35.1',
        read: async () => {
          if (kind === 'config') {
            writeFileSync(
              join(mainRepo, '.git', 'config'),
              Buffer.concat([origMainConfig, Buffer.from('\n# mutated\n')]),
            );
          } else if (kind === 'marker') {
            writeFileSync(join(freshWt, '.git'), `gitdir: ${outside}\n`);
          } else {
            writeFileSync(join(freshGitDir, 'commondir'), `${outside}\n`);
          }
          return dummyStatus;
        },
      });
      if (kind === 'config') {
        writeFileSync(join(mainRepo, '.git', 'config'), origMainConfig);
      }
      expect(reply.body['git']).toMatchObject({
        error: { code: 'workspace_git_scope_invalid' },
      });
    }
  });

  it('preserves base main-repo compatibility for >20,000 refs on both paths and neutralized local config keys on Path A', async () => {
    const allowed = realpathSync(mkdtempSync(join(tmpdir(), 'pw-git-compat-')));
    deferredCleanupDirs.push(allowed);
    const mainRepo = join(allowed, 'main');
    mkdirSync(mainRepo, { recursive: true });
    initRepo(mainRepo);
    git(mainRepo, 'config', '--local', 'core.sshCommand', 'ssh -i ~/.ssh/id');
    git(mainRepo, 'config', '--local', 'core.pager', 'cat');
    git(mainRepo, 'config', '--local', 'core.askPass', '/bin/false');

    const headSha = git(mainRepo, 'rev-parse', 'HEAD').trim();
    const refsDir = join(mainRepo, '.git', 'refs', 'heads');
    const logsDir = join(mainRepo, '.git', 'logs', 'refs', 'heads');
    mkdirSync(logsDir, { recursive: true });
    const refLine = `${headSha}\n`;
    const logLine = `${'0'.repeat(40)} ${headSha} Test <t@e.com> 1700000000 +0000\tbranch: Created\n`;
    for (let i = 0; i < 10_050; i += 250) {
      const batch: Array<Promise<void>> = [];
      for (let j = i; j < Math.min(i + 250, 10_050); j += 1) {
        batch.push(fsp.writeFile(join(refsDir, `b-${j}`), refLine));
        batch.push(fsp.writeFile(join(logsDir, `b-${j}`), logLine));
      }
      await Promise.all(batch);
    }

    const pathA = await runPersonalWorkerWorkspaceGit({
      body: {
        protocolVersion: 1,
        canonicalRoot: mainRepo,
        cwdRelative: '.',
        git: { protocolVersion: 1, operation: 'status' },
      },
      allowedRoots: [allowed],
      clientVersion: '0.35.1',
    });
    expect(pathA.body['git']).toMatchObject({
      operation: 'status',
      data: { branch: 'main' },
    });

    // Clear legacy-disallowed keys before verifying Path B serves the >20,000-ref main repo.
    git(mainRepo, 'config', '--local', '--unset', 'core.sshCommand');
    git(mainRepo, 'config', '--local', '--unset', 'core.pager');
    git(mainRepo, 'config', '--local', '--unset', 'core.askPass');
    const id = await workspaceIdentity(mainRepo);
    const pathB = await handleWorkspaceGit(
      {
        requestId: 'req-many-refs',
        kind: 'WORKSPACE_GIT',
        method: 'POST',
        path: '/workspace-git',
        headers: {},
        body: JSON.stringify({
          path: mainRepo,
          operation: 'status',
          markerId: id.markerId,
        }),
      },
      [allowed],
    );
    expect(pathB.status).toBe(200);
    expect(pathB.body).toMatchObject({ branch: 'main' });

    if (process.platform !== 'win32') {
      const outside = createTempDir('pw-git-ref-sym-');
      const target = join(outside, 'secret.txt');
      writeFileSync(target, 'secret\n');
      for (const link of [
        join(refsDir, 'evil-link'),
        join(logsDir, 'evil-link'),
      ]) {
        symlinkSync(target, link);
        const denied = await runPersonalWorkerWorkspaceGit({
          body: {
            protocolVersion: 1,
            canonicalRoot: mainRepo,
            cwdRelative: '.',
            git: { protocolVersion: 1, operation: 'status' },
          },
          allowedRoots: [allowed],
          clientVersion: '0.35.1',
        });
        expect(denied.body['git']).toMatchObject({
          error: { code: 'workspace_git_scope_invalid' },
        });
        rmSync(link);
      }
    }
  });
});
