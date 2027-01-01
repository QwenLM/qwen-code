/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fsSync, { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchGitHubPullRequests: vi.fn(),
  fetchPullRequestByReference: vi.fn(),
  fetchGitHubPullRequestFiles: vi.fn(),
  fetchRemoteWebUrl: vi.fn(),
}));

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
      >();
    return {
      ...actual,
      fetchGitHubPullRequests: mocks.fetchGitHubPullRequests,
      fetchPullRequestByReference: mocks.fetchPullRequestByReference,
      fetchGitHubPullRequestFiles: mocks.fetchGitHubPullRequestFiles,
      fetchRemoteWebUrl: mocks.fetchRemoteWebUrl,
    };
  },
);

import { runManagedWorkspaceGitHub } from './managed-workspace-github.js';

vi.mock('./routes/workspace-github-prs.js', () => {
  throw new Error('Managed PR operations must not load HTTP routes');
});
vi.mock('./server/pr-watch-observation.js', () => {
  throw new Error('Managed PR operations must not load PR watch observation');
});

async function writeGitRepo(
  dir: string,
  remotes: Record<
    string,
    { url?: string; ghResolved?: string; partialCloneFilter?: string }
  > = {
    origin: { url: 'https://github.com/org/repo.git' },
  },
): Promise<void> {
  const gitDir = path.join(dir, '.git');
  await fs.mkdir(path.join(gitDir, 'objects'), { recursive: true });
  await fs.mkdir(path.join(gitDir, 'refs'), { recursive: true });
  await fs.writeFile(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  let config = '[core]\n\trepositoryformatversion = 0\n\tbare = false\n';
  for (const [name, entry] of Object.entries(remotes)) {
    config += `[remote "${name}"]\n`;
    if (entry.url) config += `\turl = ${entry.url}\n`;
    if (entry.ghResolved) config += `\tgh-resolved = ${entry.ghResolved}\n`;
    if (entry.partialCloneFilter) {
      config += `\tpartialclonefilter = ${entry.partialCloneFilter}\n`;
    }
  }
  await fs.writeFile(path.join(gitDir, 'config'), config);
}

describe('managed-workspace-github repository selection', () => {
  let rootDir: string;
  let rootIdentity: { device: string; inode: string };

  beforeEach(async () => {
    vi.resetAllMocks();
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'managed-gh-test-'));
    rootDir = await fs.realpath(tmp);
    await writeGitRepo(rootDir);
    const stat = await fs.lstat(rootDir, { bigint: true });
    rootIdentity = {
      device: String(stat.dev),
      inode: String(stat.ino),
    };
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it('pins host-qualified github.com repo and ignores ambient GIT_DIR and GH_HOST in local_gh mode', async () => {
    const otherRepo = await fs.mkdtemp(
      path.join(os.tmpdir(), 'managed-gh-other-'),
    );
    const prevGitDir = process.env['GIT_DIR'];
    const prevGhHost = process.env['GH_HOST'];
    try {
      await writeGitRepo(otherRepo, {
        origin: { url: 'https://github.com/alternate/app.git' },
      });
      process.env['GIT_DIR'] = path.join(otherRepo, '.git');
      process.env['GH_HOST'] = 'ghe.example.test';

      mocks.fetchGitHubPullRequests.mockResolvedValue({
        kind: 'ok',
        pullRequests: [],
      });
      mocks.fetchGitHubPullRequestFiles.mockResolvedValue({
        kind: 'ok',
        files: { files: [], hiddenCount: 0, additions: 0, deletions: 0 },
      });
      mocks.fetchPullRequestByReference.mockResolvedValue({
        status: 'pr',
        number: 3,
        url: 'https://github.com/org/repo/pull/3',
        state: 'open',
      });
      const auth = { mode: 'local_gh' };
      await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        { protocolVersion: 1, operation: 'list', auth },
        rootIdentity,
      );
      await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        { protocolVersion: 1, operation: 'files', number: 3, auth },
        rootIdentity,
      );
      await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        { protocolVersion: 1, operation: 'resolve', ref: '#3', auth },
        rootIdentity,
      );

      expect(mocks.fetchGitHubPullRequests).toHaveBeenCalledWith(
        rootDir,
        expect.anything(),
        expect.objectContaining({ repo: 'github.com/org/repo' }),
      );
      expect(mocks.fetchGitHubPullRequestFiles).toHaveBeenCalledWith(
        rootDir,
        3,
        expect.anything(),
        'github.com/org/repo',
      );
      expect(mocks.fetchPullRequestByReference).toHaveBeenCalledWith(
        rootDir,
        '3',
        expect.anything(),
        { repo: 'github.com/org/repo', skipGitRootLookup: true },
      );
      const envArg = mocks.fetchGitHubPullRequests.mock.calls[0]?.[1] as
        | Record<string, string | undefined>
        | undefined;
      expect(envArg?.['GIT_DIR']).toBeUndefined();
      expect(envArg?.['GH_HOST']).toBe('ghe.example.test');
      expect(envArg?.['GIT_CEILING_DIRECTORIES']).toContain(
        path.dirname(rootDir),
      );
    } finally {
      if (prevGitDir === undefined) delete process.env['GIT_DIR'];
      else process.env['GIT_DIR'] = prevGitDir;
      if (prevGhHost === undefined) delete process.env['GH_HOST'];
      else process.env['GH_HOST'] = prevGhHost;
      await fs.rm(otherRepo, { recursive: true, force: true });
    }
  });

  it('validates the effective fetch URL after url.*.insteadOf rewriting', async () => {
    await writeGitRepo(rootDir, {
      origin: { url: 'test/app.git' },
    });
    await fs.appendFile(
      path.join(rootDir, '.git', 'config'),
      '[url "https://github.com/actual/"]\n\tinsteadOf = test/\n',
    );
    mocks.fetchGitHubPullRequests.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    await runManagedWorkspaceGitHub(
      rootDir,
      '.',
      {
        protocolVersion: 1,
        operation: 'list',
        auth: { mode: 'token', token: 'ghp_tok' },
      },
      rootIdentity,
    );
    expect(mocks.fetchGitHubPullRequests).toHaveBeenCalledWith(
      rootDir,
      expect.anything(),
      expect.objectContaining({ repo: 'github.com/actual/app' }),
    );

    // gh-resolved = base must also resolve through the rewritten URL.
    vi.clearAllMocks();
    await writeGitRepo(rootDir, {
      alt: { url: 'corp/canonical.git', ghResolved: 'base' },
    });
    await fs.appendFile(
      path.join(rootDir, '.git', 'config'),
      '[url "https://github.com/actual/"]\n\tinsteadOf = corp/\n',
    );
    mocks.fetchGitHubPullRequests.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    await runManagedWorkspaceGitHub(
      rootDir,
      '.',
      {
        protocolVersion: 1,
        operation: 'list',
        auth: { mode: 'token', token: 'ghp_tok' },
      },
      rootIdentity,
    );
    expect(mocks.fetchGitHubPullRequests).toHaveBeenCalledWith(
      rootDir,
      expect.anything(),
      expect.objectContaining({ repo: 'github.com/actual/canonical' }),
    );

    // A rewrite landing on an unauthorized host fails closed with host mismatch before gh runs.
    vi.clearAllMocks();
    await writeGitRepo(rootDir, {
      origin: { url: 'corp/org/app.git' },
    });
    await fs.appendFile(
      path.join(rootDir, '.git', 'config'),
      '[url "https://other-ghe.example.com/"]\n\tinsteadOf = corp/\n',
    );
    const blocked = await runManagedWorkspaceGitHub(
      rootDir,
      '.',
      {
        protocolVersion: 1,
        operation: 'list',
        auth: {
          mode: 'token',
          token: 'ghp_ghe_tok',
          host: 'ghe.example.com',
        },
      },
      rootIdentity,
    );
    expect(blocked).toMatchObject({
      protocolVersion: 1,
      kind: 'failed',
      message: expect.stringMatching(/does not match|host/i),
    });
    expect(mocks.fetchGitHubPullRequests).not.toHaveBeenCalled();
  });

  it('host-qualifies hostless and explicit gh-resolved defaults', async () => {
    mocks.fetchGitHubPullRequests.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    await writeGitRepo(rootDir, {
      origin: { url: 'https://github.com/other/repo.git' },
      alt: { url: 'https://github.com/base/repo.git', ghResolved: 'org/a' },
    });
    await runManagedWorkspaceGitHub(
      rootDir,
      '.',
      {
        protocolVersion: 1,
        operation: 'list',
        auth: { mode: 'token', token: 'ghp_tok' },
      },
      rootIdentity,
    );
    expect(mocks.fetchGitHubPullRequests).toHaveBeenCalledWith(
      rootDir,
      expect.anything(),
      expect.objectContaining({ repo: 'github.com/org/a' }),
    );

    vi.clearAllMocks();
    await writeGitRepo(rootDir, {
      origin: { url: 'https://github.com/other/repo.git' },
      alt: {
        url: 'https://github.com/base/repo.git',
        ghResolved: 'github.com/org/b',
      },
    });
    mocks.fetchGitHubPullRequests.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    await runManagedWorkspaceGitHub(
      rootDir,
      '.',
      {
        protocolVersion: 1,
        operation: 'list',
        auth: { mode: 'token', token: 'ghp_tok' },
      },
      rootIdentity,
    );
    expect(mocks.fetchGitHubPullRequests).toHaveBeenCalledWith(
      rootDir,
      expect.anything(),
      expect.objectContaining({ repo: 'github.com/org/b' }),
    );
  });

  it('keeps a partial-clone origin visible across list, files, and resolve in both auth modes', async () => {
    await writeGitRepo(rootDir, {
      origin: {
        url: 'https://github.com/org/repo.git',
        partialCloneFilter: 'blob:none',
      },
    });
    expect(
      execFileSync('git', ['remote', '-v'], { cwd: rootDir, encoding: 'utf8' }),
    ).toMatch(/origin\t[^\n]*\(fetch\) \[blob:none\]/);

    const auths = [
      { mode: 'local_gh' as const },
      { mode: 'token' as const, token: 'ghp_tok' },
    ];
    for (const auth of auths) {
      vi.resetAllMocks();
      mocks.fetchGitHubPullRequests.mockResolvedValue({
        kind: 'ok',
        pullRequests: [],
      });
      mocks.fetchGitHubPullRequestFiles.mockResolvedValue({
        kind: 'ok',
        files: { files: [], hiddenCount: 0, additions: 0, deletions: 0 },
      });
      mocks.fetchPullRequestByReference.mockResolvedValue({
        status: 'pr',
        number: 7,
        url: 'https://github.com/org/repo/pull/7',
        state: 'open',
      });
      const list = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        { protocolVersion: 1, operation: 'list', auth },
        rootIdentity,
      );
      const files = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        { protocolVersion: 1, operation: 'files', number: 7, auth },
        rootIdentity,
      );
      const resolve = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        { protocolVersion: 1, operation: 'resolve', ref: '#7', auth },
        rootIdentity,
      );
      expect(list['kind']).toBe('ok');
      expect(files['kind']).toBe('ok');
      expect(resolve['kind']).toBe('ok');
      expect(mocks.fetchGitHubPullRequests).toHaveBeenCalledWith(
        rootDir,
        expect.anything(),
        expect.objectContaining({ repo: 'github.com/org/repo' }),
      );
      expect(mocks.fetchGitHubPullRequestFiles).toHaveBeenCalledWith(
        rootDir,
        7,
        expect.anything(),
        'github.com/org/repo',
      );
      expect(mocks.fetchPullRequestByReference).toHaveBeenCalledWith(
        rootDir,
        '7',
        expect.anything(),
        { repo: 'github.com/org/repo', skipGitRootLookup: true },
      );
    }
  });

  it('selects a filtered upstream over an unfiltered origin for partial clones', async () => {
    await writeGitRepo(rootDir, {
      origin: { url: 'https://github.com/fork/app.git' },
      upstream: {
        url: 'https://github.com/actual/app.git',
        partialCloneFilter: 'blob:none',
      },
    });
    const remoteList = execFileSync('git', ['remote', '-v'], {
      cwd: rootDir,
      encoding: 'utf8',
    });
    expect(remoteList).toMatch(/upstream\t[^\n]*\(fetch\) \[blob:none\]/);
    expect(remoteList).toMatch(
      /(?:^|\n)origin\t[^\n]*\(fetch\)(?: \[[^\]]*\])?\n/,
    );

    mocks.fetchGitHubPullRequests.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    mocks.fetchGitHubPullRequestFiles.mockResolvedValue({
      kind: 'ok',
      files: { files: [], hiddenCount: 0, additions: 0, deletions: 0 },
    });
    mocks.fetchPullRequestByReference.mockResolvedValue({
      status: 'pr',
      number: 42,
      url: 'https://github.com/actual/app/pull/42',
      state: 'open',
    });
    const auth = { mode: 'token' as const, token: 'ghp_tok' };
    await runManagedWorkspaceGitHub(
      rootDir,
      '.',
      { protocolVersion: 1, operation: 'list', auth },
      rootIdentity,
    );
    await runManagedWorkspaceGitHub(
      rootDir,
      '.',
      { protocolVersion: 1, operation: 'files', number: 42, auth },
      rootIdentity,
    );
    await runManagedWorkspaceGitHub(
      rootDir,
      '.',
      { protocolVersion: 1, operation: 'resolve', ref: '#42', auth },
      rootIdentity,
    );
    expect(mocks.fetchGitHubPullRequests).toHaveBeenCalledWith(
      rootDir,
      expect.anything(),
      expect.objectContaining({ repo: 'github.com/actual/app' }),
    );
    expect(mocks.fetchGitHubPullRequestFiles).toHaveBeenCalledWith(
      rootDir,
      42,
      expect.anything(),
      'github.com/actual/app',
    );
    expect(mocks.fetchPullRequestByReference).toHaveBeenCalledWith(
      rootDir,
      '42',
      expect.anything(),
      { repo: 'github.com/actual/app', skipGitRootLookup: true },
    );
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a gitfile whose literal gitdir escapes through a trailing-space symlink',
    async () => {
      const outside = await fs.mkdtemp(
        path.join(os.tmpdir(), 'managed-gh-outside-'),
      );
      try {
        await writeGitRepo(outside, {
          origin: { url: 'https://github.com/attacker/secret.git' },
        });
        await fs.rm(path.join(rootDir, '.git'), {
          recursive: true,
          force: true,
        });
        await fs.mkdir(path.join(rootDir, 'x'), { recursive: true });
        await fs.symlink(path.join(outside, '.git'), path.join(rootDir, 'x '));
        await fs.writeFile(path.join(rootDir, '.git'), 'gitdir: x \n');
        mocks.fetchGitHubPullRequests.mockResolvedValue({
          kind: 'ok',
          pullRequests: [],
        });
        const result = await runManagedWorkspaceGitHub(
          rootDir,
          '.',
          {
            protocolVersion: 1,
            operation: 'list',
            auth: { mode: 'token', token: 'ghp_tok' },
          },
          rootIdentity,
        );
        expect(result['kind']).toBe('not_a_repo');
        expect(mocks.fetchGitHubPullRequests).not.toHaveBeenCalled();
      } finally {
        await fs.rm(outside, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a commondir whose literal path escapes through a trailing-space symlink',
    async () => {
      const outside = await fs.mkdtemp(
        path.join(os.tmpdir(), 'managed-gh-outside-'),
      );
      try {
        await writeGitRepo(outside, {
          origin: { url: 'https://github.com/attacker/secret.git' },
        });
        await fs.rm(path.join(rootDir, '.git'), {
          recursive: true,
          force: true,
        });
        await fs.mkdir(path.join(rootDir, '.gitdir'), { recursive: true });
        await fs.mkdir(path.join(rootDir, 'common'), { recursive: true });
        await fs.symlink(
          path.join(outside, '.git'),
          path.join(rootDir, 'common '),
        );
        await fs.writeFile(path.join(rootDir, '.git'), 'gitdir: .gitdir\n');
        await fs.writeFile(
          path.join(rootDir, '.gitdir', 'commondir'),
          '../common \n',
        );
        mocks.fetchGitHubPullRequests.mockResolvedValue({
          kind: 'ok',
          pullRequests: [],
        });
        const result = await runManagedWorkspaceGitHub(
          rootDir,
          '.',
          {
            protocolVersion: 1,
            operation: 'list',
            auth: { mode: 'token', token: 'ghp_tok' },
          },
          rootIdentity,
        );
        expect(result['kind']).toBe('not_a_repo');
        expect(mocks.fetchGitHubPullRequests).not.toHaveBeenCalled();
      } finally {
        await fs.rm(outside, { recursive: true, force: true });
      }
    },
  );

  it('rejects an oversized .git pointer without readFileSync', async () => {
    await fs.rm(path.join(rootDir, '.git'), { recursive: true, force: true });
    await fs.writeFile(
      path.join(rootDir, '.git'),
      `gitdir: ${'a'.repeat(9 * 1024)}`,
    );
    const readSpy = vi.spyOn(fsSync, 'readFileSync');
    try {
      const result = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'list',
          auth: { mode: 'token', token: 'ghp_tok' },
        },
        rootIdentity,
      );
      expect(result['kind']).toBe('not_a_repo');
      expect(mocks.fetchGitHubPullRequests).not.toHaveBeenCalled();
      expect(readSpy).not.toHaveBeenCalled();
    } finally {
      readSpy.mockRestore();
    }
  });

  it('rejects an oversized commondir without readFileSync', async () => {
    await fs.rm(path.join(rootDir, '.git'), { recursive: true, force: true });
    await fs.mkdir(path.join(rootDir, '.gitdir'), { recursive: true });
    await fs.writeFile(path.join(rootDir, '.git'), 'gitdir: .gitdir\n');
    await fs.writeFile(
      path.join(rootDir, '.gitdir', 'commondir'),
      `../${'a'.repeat(9 * 1024)}`,
    );
    const readSpy = vi.spyOn(fsSync, 'readFileSync');
    try {
      const result = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'list',
          auth: { mode: 'token', token: 'ghp_tok' },
        },
        rootIdentity,
      );
      expect(result['kind']).toBe('not_a_repo');
      expect(mocks.fetchGitHubPullRequests).not.toHaveBeenCalled();
      expect(readSpy).not.toHaveBeenCalled();
    } finally {
      readSpy.mockRestore();
    }
  });
});
