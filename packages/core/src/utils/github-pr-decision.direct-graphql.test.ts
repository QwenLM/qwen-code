/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWorkspaceGitHubPullRequestDecision } from './github-pr-decision.js';
import {
  resetLocalGitHubRepoConfigCacheForTesting,
  resolveLocalGitHubRepoFromConfig,
} from './github-pr-local-repo.js';

const fsMocks = vi.hoisted(() => ({
  openedPaths: [] as string[],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: vi.fn((...args: Parameters<typeof actual.open>) => {
      fsMocks.openedPaths.push(String(args[0]));
      return actual.open(...args);
    }),
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: vi.fn(),
  };
});

type ExecCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;

function mockExecOnce(response: {
  error?: Error | null;
  stdout?: string;
  stderr?: string;
}): void {
  vi.mocked(execFile).mockImplementationOnce(((_f, _a, _o, cb) => {
    const callback = (typeof _o === 'function' ? _o : cb) as ExecCallback;
    queueMicrotask(() =>
      callback(
        response.error ?? null,
        response.stdout ?? '',
        response.stderr ?? '',
      ),
    );
    return {} as ReturnType<typeof execFile>;
  }) as typeof execFile);
}

function decisionPayload(
  overrides: { url?: string; number?: number; isFork?: boolean } = {},
): string {
  const number = overrides.number ?? 42;
  const url =
    overrides.url ?? `https://github.com/QwenLM/qwen-code/pull/${number}`;
  return JSON.stringify({
    data: {
      viewer: { login: 'octocat' },
      repository: {
        isFork: overrides.isFork ?? false,
        viewerPermission: 'WRITE',
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        autoMergeAllowed: false,
        pullRequest: {
          number,
          url,
          title: 'Perf improvement',
          body: 'Body text',
          state: 'OPEN',
          isDraft: false,
          isCrossRepository: false,
          headRefOid: 'a'.repeat(40),
          headRefName: 'perf/s5',
          baseRefName: 'main',
          createdAt: '2026-12-20T00:00:00Z',
          updatedAt: '2026-12-21T00:00:00Z',
          additions: 10,
          deletions: 2,
          changedFiles: 1,
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          reviewDecision: 'APPROVED',
          autoMergeRequest: null,
          author: { login: 'octocat' },
          labels: { nodes: [] },
          commits: { nodes: [] },
          latestOpinionatedReviews: { nodes: [] },
          reviewThreads: { nodes: [] },
          comments: { totalCount: 0, nodes: [] },
          reviews: { nodes: [] },
        },
      },
    },
  });
}

function writeGitConfig(
  repoDir: string,
  configText: string,
  ageSec = 5,
): string {
  const gitDir = path.join(repoDir, '.git');
  fs.mkdirSync(gitDir, { recursive: true });
  const configPath = path.join(gitDir, 'config');
  fs.writeFileSync(configPath, configText, 'utf8');
  const past = new Date(Date.now() - ageSec * 1000);
  fs.utimesSync(configPath, past, past);
  return configPath;
}

describe('fetchWorkspaceGitHubPullRequestDecision direct GraphQL & local git config cache', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    fsMocks.openedPaths.length = 0;
    resetLocalGitHubRepoConfigCacheForTesting();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-pr-decision-direct-'));
  });

  afterEach(() => {
    resetLocalGitHubRepoConfigCacheForTesting();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('resolves local origin remote with a single GraphQL spawn (no gh pr view)', async () => {
    writeGitConfig(
      tmpDir,
      `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:QwenLM/qwen-code.git\n`,
    );
    mockExecOnce({ stdout: decisionPayload() });

    const result = await fetchWorkspaceGitHubPullRequestDecision(tmpDir, 42, {
      env: { PATH: tmpDir, HOME: tmpDir },
    });

    expect(result.kind).toBe('ok');
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
    const args = vi.mocked(execFile).mock.calls[0]![1] as string[];
    expect(args).toContain('graphql');
    expect(args).toContain('owner=QwenLM');
    expect(args).toContain('repo=qwen-code');
    expect(args).toContain('number=42');
  });

  it('prefers upstream over origin and respects gh-resolved=base / explicit owner/repo / other', async () => {
    writeGitConfig(
      tmpDir,
      `[remote "origin"]\n\turl = git@github.com:forkuser/qwen-code.git\n[remote "upstream"]\n\turl = https://github.com/QwenLM/qwen-code.git\n`,
    );
    expect(await resolveLocalGitHubRepoFromConfig(tmpDir, {})).toEqual({
      host: 'github.com',
      owner: 'QwenLM',
      repo: 'qwen-code',
      explicitlyResolved: false,
    });

    // gh-resolved = base pins origin ahead of upstream.
    writeGitConfig(
      tmpDir,
      `[remote "origin"]\n\turl = git@github.com:forkuser/qwen-code.git\n\tgh-resolved = base\n[remote "upstream"]\n\turl = https://github.com/QwenLM/qwen-code.git\n`,
      3,
    );
    expect(await resolveLocalGitHubRepoFromConfig(tmpDir, {})).toEqual({
      host: 'github.com',
      owner: 'forkuser',
      repo: 'qwen-code',
      explicitlyResolved: true,
    });

    // gh-resolved = other excludes upstream so origin wins.
    writeGitConfig(
      tmpDir,
      `[remote "origin"]\n\turl = git@github.com:forkuser/qwen-code.git\n[remote "upstream"]\n\turl = https://github.com/QwenLM/qwen-code.git\n\tgh-resolved = other\n`,
      2,
    );
    expect(await resolveLocalGitHubRepoFromConfig(tmpDir, {})).toEqual({
      host: 'github.com',
      owner: 'forkuser',
      repo: 'qwen-code',
      explicitlyResolved: false,
    });

    // gh-resolved = Owner/Repo overrides remote path while inheriting host.
    writeGitConfig(
      tmpDir,
      `[remote "origin"]\n\turl = git@github.com:forkuser/qwen-code.git\n\tgh-resolved = QwenLM/qwen-code\n`,
      1,
    );
    expect(await resolveLocalGitHubRepoFromConfig(tmpDir, {})).toEqual({
      host: 'github.com',
      owner: 'QwenLM',
      repo: 'qwen-code',
      explicitlyResolved: true,
    });
  });

  it('resolves linked worktree gitdir + commondir and caches by config metadata stamp', async () => {
    const mainGitDir = path.join(tmpDir, 'main', '.git');
    const wtAdmin = path.join(mainGitDir, 'worktrees', 'wt-1');
    const wtRoot = path.join(tmpDir, 'wt-1');
    fs.mkdirSync(wtAdmin, { recursive: true });
    fs.mkdirSync(wtRoot, { recursive: true });
    fs.writeFileSync(path.join(wtAdmin, 'commondir'), '../..\n', 'utf8');
    fs.writeFileSync(path.join(wtRoot, '.git'), `gitdir: ${wtAdmin}\n`, 'utf8');
    const configPath = path.join(mainGitDir, 'config');
    fs.writeFileSync(
      configPath,
      `[remote "origin"]\n\turl = https://github.com/OrgA/RepoA.git\n`,
      'utf8',
    );
    const baseNow = Date.now();
    let fakeNow = baseNow + 10_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    try {
      fsMocks.openedPaths.length = 0;
      const first = await resolveLocalGitHubRepoFromConfig(wtRoot, {});
      const second = await resolveLocalGitHubRepoFromConfig(wtRoot, {});
      expect(first).toEqual({
        host: 'github.com',
        owner: 'OrgA',
        repo: 'RepoA',
        explicitlyResolved: false,
      });
      expect(second).toEqual(first);
      // Config file opened once (for read); second call hits the mtime cache.
      const configOpens = fsMocks.openedPaths.filter((p) => p === configPath);
      expect(configOpens).toHaveLength(1);

      // Update config and advance clock past racy window: cache invalidates automatically.
      fs.writeFileSync(
        configPath,
        `[remote "origin"]\n\turl = https://github.com/OrgB/RepoB.git\n`,
        'utf8',
      );
      fakeNow += 10_000;
      const third = await resolveLocalGitHubRepoFromConfig(wtRoot, {});
      expect(third).toEqual({
        host: 'github.com',
        owner: 'OrgB',
        repo: 'RepoB',
        explicitlyResolved: false,
      });
      expect(fsMocks.openedPaths.filter((p) => p === configPath)).toHaveLength(
        2,
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('defers to gh when a main worktree carries config.worktree overrides', async () => {
    writeGitConfig(
      tmpDir,
      `[remote "origin"]\n\turl = https://github.com/QwenLM/qwen-code.git\n`,
    );
    expect(await resolveLocalGitHubRepoFromConfig(tmpDir, {})).toEqual({
      host: 'github.com',
      owner: 'QwenLM',
      repo: 'qwen-code',
      explicitlyResolved: false,
    });
    fs.writeFileSync(
      path.join(tmpDir, '.git', 'config.worktree'),
      `[remote "origin"]\n\turl = https://github.com/Other/repo.git\n`,
      'utf8',
    );
    expect(await resolveLocalGitHubRepoFromConfig(tmpDir, {})).toBeUndefined();
  });

  it('falls back to gh pr view when config has include/url rewrite or direct GraphQL returns not_found or ambiguous fork', async () => {
    // 1. Config with [include] defers to gh pr view.
    writeGitConfig(
      tmpDir,
      `[include]\n\tpath = extra.gitconfig\n[remote "origin"]\n\turl = https://github.com/QwenLM/qwen-code.git\n`,
    );
    expect(await resolveLocalGitHubRepoFromConfig(tmpDir, {})).toBeUndefined();

    // 2. Direct GraphQL not_found falls back to gh pr view -> resolved parent URL.
    writeGitConfig(
      tmpDir,
      `[remote "origin"]\n\turl = git@github.com:forkuser/qwen-code.git\n`,
      4,
    );
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          viewer: { login: 'octocat' },
          repository: { pullRequest: null },
        },
      }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
      }),
    });
    mockExecOnce({ stdout: decisionPayload() });

    const fallbackRes = await fetchWorkspaceGitHubPullRequestDecision(
      tmpDir,
      42,
      { env: { PATH: tmpDir, HOME: tmpDir } },
    );
    expect(fallbackRes.kind).toBe('ok');
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(3);
    expect(vi.mocked(execFile).mock.calls[0]![1]).toContain('owner=forkuser');
    expect(vi.mocked(execFile).mock.calls[1]![1]).toEqual([
      'pr',
      'view',
      '42',
      '--json',
      'url',
    ]);
    expect(vi.mocked(execFile).mock.calls[2]![1]).toContain('owner=QwenLM');

    // 3. Unpinned fork returning isFork: true falls back to gh pr view to avoid
    //    same-number PR collision between fork and parent.
    vi.clearAllMocks();
    mockExecOnce({
      stdout: decisionPayload({
        url: 'https://github.com/forkuser/qwen-code/pull/42',
        isFork: true,
      }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
      }),
    });
    mockExecOnce({ stdout: decisionPayload() });

    const forkRes = await fetchWorkspaceGitHubPullRequestDecision(tmpDir, 42, {
      env: { PATH: tmpDir, HOME: tmpDir },
    });
    expect(forkRes.kind).toBe('ok');
    if (forkRes.kind === 'ok') {
      expect(forkRes.decision.url).toBe(
        'https://github.com/QwenLM/qwen-code/pull/42',
      );
    }
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(3);

    // 4. Non-not_found errors (e.g. rate_limited) return immediately without
    //    spawning gh pr view.
    vi.clearAllMocks();
    mockExecOnce({
      error: Object.assign(new Error('API rate limit exceeded'), {
        stderr: 'API rate limit exceeded',
      }),
    });
    const rateLimited = await fetchWorkspaceGitHubPullRequestDecision(
      tmpDir,
      42,
      { env: { PATH: tmpDir, HOME: tmpDir } },
    );
    expect(rateLimited).toMatchObject({
      kind: 'error',
      reason: 'rate_limited',
    });
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
  });

  it('enforces enterprise host allowlist before spawning gh and allows vetted GHES direct queries', async () => {
    writeGitConfig(
      tmpDir,
      `[remote "origin"]\n\turl = git@ghe.corp.example:team/app.git\n`,
    );

    // Without allowlist callback or GH_HOST, enterprise host does not direct-query.
    mockExecOnce({
      stdout: JSON.stringify({
        url: 'https://ghe.corp.example/team/app/pull/42',
      }),
    });
    mockExecOnce({
      stdout: decisionPayload({
        url: 'https://ghe.corp.example/team/app/pull/42',
      }),
    });
    const unvetted = await fetchWorkspaceGitHubPullRequestDecision(tmpDir, 42, {
      env: { PATH: tmpDir, HOME: tmpDir },
    });
    expect(unvetted.kind).toBe('ok');
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2);

    // When caller allowlist refuses the host, fail closed with zero gh spawns.
    vi.clearAllMocks();
    const refused = await fetchWorkspaceGitHubPullRequestDecision(tmpDir, 42, {
      env: { PATH: tmpDir, HOME: tmpDir },
      isResolvedHostAllowed: async () => false,
    });
    expect(refused).toMatchObject({ kind: 'error', reason: 'invalid_input' });
    expect(vi.mocked(execFile)).not.toHaveBeenCalled();

    // When caller allowlist approves the enterprise host, take single GraphQL call.
    mockExecOnce({
      stdout: decisionPayload({
        url: 'https://ghe.corp.example/team/app/pull/42',
      }),
    });
    const allowed = await fetchWorkspaceGitHubPullRequestDecision(tmpDir, 42, {
      env: { PATH: tmpDir, HOME: tmpDir },
      isResolvedHostAllowed: async (host) => host === 'ghe.corp.example',
    });
    expect(allowed.kind).toBe('ok');
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
    const args = vi.mocked(execFile).mock.calls[0]![1] as string[];
    expect(args).toContain('--hostname');
    expect(args).toContain('ghe.corp.example');
  });

  it('does not cache config reads whose timestamps are inside the racy window', async () => {
    const repoDir = path.join(tmpDir, 'racy-repo');
    const configPath = path.join(repoDir, '.git', 'config');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(
      configPath,
      `[remote "origin"]\n\turl = https://github.com/QwenLM/qwen-code.git\n`,
      'utf8',
    );
    const stat = fs.statSync(configPath);
    const frozenNow = Math.max(stat.ctimeMs, stat.mtimeMs);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(frozenNow);
    try {
      fsMocks.openedPaths.length = 0;
      await resolveLocalGitHubRepoFromConfig(repoDir, {});
      await resolveLocalGitHubRepoFromConfig(repoDir, {});
      expect(fsMocks.openedPaths.filter((p) => p === configPath)).toHaveLength(
        2,
      );

      nowSpy.mockReturnValue(frozenNow + 10_000);
      await resolveLocalGitHubRepoFromConfig(repoDir, {});
      await resolveLocalGitHubRepoFromConfig(repoDir, {});
      expect(fsMocks.openedPaths.filter((p) => p === configPath)).toHaveLength(
        3,
      );
    } finally {
      nowSpy.mockRestore();
    }
  });
});
