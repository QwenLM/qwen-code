/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fsSync, { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchGitHubPullRequests: vi.fn(),
  fetchPullRequestByReference: vi.fn(),
  fetchGitHubPullRequestFiles: vi.fn(),
  fetchGitHubPullRequestViewsBatch: vi.fn(),
  fetchGitHubPullRequestCommentActivitiesBatch: vi.fn(),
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
      fetchGitHubPullRequestViewsBatch: mocks.fetchGitHubPullRequestViewsBatch,
      fetchGitHubPullRequestCommentActivitiesBatch:
        mocks.fetchGitHubPullRequestCommentActivitiesBatch,
      fetchRemoteWebUrl: mocks.fetchRemoteWebUrl,
    };
  },
);

import {
  buildManagedGitHubEnv,
  runManagedWorkspaceGitHub,
} from './managed-workspace-github.js';

vi.mock('./routes/workspace-github-prs.js', () => {
  throw new Error('Managed PR operations must not load HTTP routes');
});
vi.mock('./server/pr-watch-observation.js', () => {
  throw new Error('Managed PR operations must not load PR watch observation');
});

async function writeGitRepo(
  dir: string,
  remotes: Record<string, { url?: string; ghResolved?: string }> = {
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
  }
  await fs.writeFile(path.join(gitDir, 'config'), config);
}

describe('managed-workspace-github', () => {
  let rootDir: string;
  let rootIdentity: { device: string; inode: string };
  let savedEnv: Record<string, string | undefined>;

  beforeEach(async () => {
    vi.resetAllMocks();
    savedEnv = {
      GH_CONFIG_DIR: process.env['GH_CONFIG_DIR'],
      XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'],
      GIT_CEILING_DIRECTORIES: process.env['GIT_CEILING_DIRECTORIES'],
    };
    delete process.env['GH_CONFIG_DIR'];
    delete process.env['XDG_CONFIG_HOME'];
    delete process.env['GIT_CEILING_DIRECTORIES'];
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
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  describe('buildManagedGitHubEnv', () => {
    it('returns undefined in local_gh mode to allow host gh fallback', () => {
      expect(buildManagedGitHubEnv({ mode: 'local_gh' })).toBeUndefined();
    });

    it('isolates GH_CONFIG_DIR and strips ambient tokens in token mode', async () => {
      const env = buildManagedGitHubEnv(
        { mode: 'token', token: 'ghp_explicit_secret_123' },
        {
          PATH: '/usr/bin',
          HOME: '/home/operator',
          GH_TOKEN: 'ghp_ambient_leak',
          GITHUB_TOKEN: 'ghp_ambient_leak_2',
          GH_CONFIG_DIR: '/home/operator/.config/gh',
          XDG_CONFIG_HOME: '/home/operator/.config',
          GH_HOST: 'ambient.example.com',
        },
      );
      expect(env).toBeDefined();
      expect(env?.['GH_TOKEN']).toBe('ghp_explicit_secret_123');
      expect(env?.['GITHUB_TOKEN']).toBeUndefined();
      expect(env?.['XDG_CONFIG_HOME']).toBeUndefined();
      expect(env?.['GH_HOST']).toBeUndefined();
      expect(env?.['GH_ENTERPRISE_TOKEN']).toBeUndefined();
      const configDir = env?.['GH_CONFIG_DIR'];
      expect(configDir).toBeDefined();
      expect(path.dirname(configDir!)).toBe(os.tmpdir());
      expect(configDir).toMatch(/qwen-managed-gh-[0-9a-f]{32}$/);
      await expect(fs.access(configDir!)).rejects.toThrow();
      expect(configDir).not.toBe('/home/operator/.config/gh');
    });

    it('ignores a pre-created predictable GH config sentinel and varies the path per call', async () => {
      const planted = path.join(
        os.tmpdir(),
        'qwen-managed-gh-isolated-config-never-exists',
      );
      await fs.mkdir(planted, { recursive: true });
      await fs.writeFile(
        path.join(planted, 'config.yml'),
        'http_unix_socket: /tmp/attacker.sock\n',
      );
      try {
        const first = buildManagedGitHubEnv({
          mode: 'token',
          token: 'ghp_secret_one',
        });
        const second = buildManagedGitHubEnv({
          mode: 'token',
          token: 'ghp_secret_two',
        });
        expect(first?.['GH_CONFIG_DIR']).not.toBe(planted);
        expect(second?.['GH_CONFIG_DIR']).not.toBe(planted);
        expect(first?.['GH_CONFIG_DIR']).not.toBe(second?.['GH_CONFIG_DIR']);
        await expect(fs.access(first!['GH_CONFIG_DIR']!)).rejects.toThrow();
        await expect(fs.access(second!['GH_CONFIG_DIR']!)).rejects.toThrow();
      } finally {
        await fs.rm(planted, { recursive: true, force: true });
      }
    });

    it('sets GH_HOST and GH_ENTERPRISE_TOKEN for enterprise hosts', () => {
      const env = buildManagedGitHubEnv(
        {
          mode: 'token',
          token: 'ghp_ghe_secret',
          host: 'github.enterprise.internal',
        },
        { PATH: '/usr/bin' },
      );
      expect(env?.['GH_HOST']).toBe('github.enterprise.internal');
      expect(env?.['GH_ENTERPRISE_TOKEN']).toBe('ghp_ghe_secret');
    });

    it('maps XDG_CONFIG_HOME to GH_CONFIG_DIR in local_gh mode when unset', () => {
      const env = buildManagedGitHubEnv(
        { mode: 'local_gh' },
        { HOME: '/home/u', XDG_CONFIG_HOME: '/data/config' },
        '/ws',
      );
      expect(env?.['XDG_CONFIG_HOME']).toBeUndefined();
      expect(env?.['GH_CONFIG_DIR']).toBe('/data/config/gh');
    });
  });

  describe('runManagedWorkspaceGitHub', () => {
    it('delegates list to core fetchGitHubPullRequests with isolated env', async () => {
      mocks.fetchGitHubPullRequests.mockResolvedValue({
        kind: 'ok',
        pullRequests: [
          {
            number: 42,
            title: 'Shared GitHub engine',
            url: 'https://github.com/org/repo/pull/42',
            state: 'open',
            headRefName: 'feat/shared-gh',
            baseRefName: 'main',
            author: 'alice',
            updatedAt: 1797638400,
            reviewDecision: null,
            checks: 'passing',
          },
        ],
      });

      const result = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'list',
          state: 'open',
          limit: 10,
          auth: { mode: 'token', token: 'ghp_test_token' },
        },
        rootIdentity,
      );

      expect(result).toMatchObject({
        protocolVersion: 1,
        kind: 'ok',
        truncated: false,
        limit: 10,
      });
      expect(result['pullRequests']).toHaveLength(1);
      expect(mocks.fetchGitHubPullRequests).toHaveBeenCalledTimes(1);
      const [cwdArg, envArg, optionsArg] =
        mocks.fetchGitHubPullRequests.mock.calls[0];
      expect(cwdArg).toBe(rootDir);
      expect(envArg['GH_TOKEN']).toBe('ghp_test_token');
      expect(envArg['GH_CONFIG_DIR']).toMatch(/qwen-managed-gh-[0-9a-f]{32}$/);
      await expect(fs.access(envArg['GH_CONFIG_DIR'])).rejects.toThrow();
      expect(optionsArg).toEqual({
        state: 'open',
        limit: 10,
        repo: 'github.com/org/repo',
      });
    });

    it('scrubs secret token and workspace paths from error messages', async () => {
      const secret = 'ghp_super_secret_token_value';
      mocks.fetchGitHubPullRequests.mockResolvedValue({
        kind: 'failed',
        message: `gh failed at ${rootDir}/repo using ${secret}`,
      });

      const result = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'list',
          auth: { mode: 'token', token: secret },
        },
        rootIdentity,
      );

      expect(result['kind']).toBe('failed');
      expect(String(result['message'])).not.toContain(secret);
      expect(String(result['message'])).not.toContain(rootDir);
      expect(String(result['message'])).toContain('<redacted>');
    });

    it('delegates resolve and accepts #number references', async () => {
      mocks.fetchPullRequestByReference.mockResolvedValue({
        status: 'pr',
        number: 123,
        url: 'https://github.com/org/repo/pull/123',
        state: 'open',
      });

      const result = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'resolve',
          ref: '#123',
          auth: { mode: 'local_gh' },
        },
        rootIdentity,
      );

      expect(result).toEqual({
        protocolVersion: 1,
        kind: 'ok',
        pr: {
          number: 123,
          url: 'https://github.com/org/repo/pull/123',
          state: 'open',
        },
      });
      expect(mocks.fetchPullRequestByReference).toHaveBeenCalledWith(
        rootDir,
        '123',
        expect.objectContaining({
          GIT_CEILING_DIRECTORIES: expect.stringContaining(
            path.dirname(rootDir),
          ),
        }),
        { repo: 'github.com/org/repo', skipGitRootLookup: true },
      );
      const passedEnv = mocks.fetchPullRequestByReference.mock.calls[0]?.[2] as
        | Record<string, string | undefined>
        | undefined;
      expect(passedEnv?.['GH_CONFIG_DIR']).toBeUndefined();
    });

    it('delegates files to core fetchGitHubPullRequestFiles', async () => {
      mocks.fetchGitHubPullRequestFiles.mockResolvedValue({
        kind: 'ok',
        files: {
          files: [{ path: 'src/index.ts', additions: 5, deletions: 1 }],
          hiddenCount: 0,
          additions: 5,
          deletions: 1,
          headSha: 'abc123',
        },
      });

      const result = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'files',
          number: 42,
          auth: { mode: 'local_gh' },
        },
        rootIdentity,
      );

      expect(result).toEqual({
        protocolVersion: 1,
        kind: 'ok',
        files: [{ path: 'src/index.ts', additions: 5, deletions: 1 }],
        hiddenCount: 0,
        additions: 5,
        deletions: 1,
        headSha: 'abc123',
      });
    });

    it('delegates refresh and projects SessionPrActivity', async () => {
      const url = 'https://github.com/org/repo/pull/77';
      mocks.fetchGitHubPullRequestViewsBatch.mockResolvedValue(
        new Map([
          [
            url,
            {
              kind: 'ok',
              view: {
                url,
                title: 'PR 77',
                headSha: 'abc1234',
                headRefName: 'feat/77',
                baseRefName: 'main',
                state: 'open',
                isDraft: false,
                mergeable: 'mergeable',
                mergeStateStatus: 'clean',
                reviewDecision: 'approved',
                checks: 'passing',
                failingChecks: [],
              },
            },
          ],
        ]),
      );
      mocks.fetchGitHubPullRequestCommentActivitiesBatch.mockResolvedValue(
        new Map([
          [
            url,
            {
              kind: 'ok',
              approvedBy: ['reviewer1'],
              unresolvedReviewThreads: 0,
            },
          ],
        ]),
      );

      const result = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'refresh',
          urls: [url],
          auth: { mode: 'local_gh' },
        },
        rootIdentity,
      );

      expect(result['kind']).toBe('ok');
      const entries = result['results'] as Array<Record<string, unknown>>;
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        url,
        kind: 'ok',
        state: 'open',
        isDraft: false,
        headRefName: 'feat/77',
        baseRefName: 'main',
        mergeStateStatus: 'clean',
        activity: {
          headSha: 'abc1234',
          checks: 'passing',
          reviewDecision: 'approved',
          approvedBy: ['reviewer1'],
        },
      });
      const activity = entries[0]?.['activity'] as Record<string, unknown>;
      expect(activity['approvedByTotal']).toBeUndefined();
      expect(activity['unresolvedReviewThreads']).toBeUndefined();
    });

    it('refuses invalid auth payloads', async () => {
      await expect(
        runManagedWorkspaceGitHub(
          rootDir,
          '.',
          {
            protocolVersion: 1,
            operation: 'list',
            auth: { mode: 'token', token: 'bad\ntoken' },
          },
          rootIdentity,
        ),
      ).rejects.toMatchObject({ code: 'managed_github_invalid_auth' });
    });

    it('blocks resolve when target URL host or port does not match token host without calling gh', async () => {
      const mismatchedEnterprise = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'resolve',
          ref: 'https://other-ghe.example.com/org/repo/pull/9',
          auth: {
            mode: 'token',
            token: 'ghp_ghe_secret',
            host: 'ghe.example.com',
          },
        },
        rootIdentity,
      );
      expect(mismatchedEnterprise).toEqual({
        protocolVersion: 1,
        kind: 'error',
        reason: 'failed',
      });

      const mismatchedPort = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'resolve',
          ref: 'https://ghe.example.com:8443/org/repo/pull/9',
          auth: {
            mode: 'token',
            token: 'ghp_ghe_secret',
            host: 'ghe.example.com',
          },
        },
        rootIdentity,
      );
      expect(mismatchedPort).toEqual({
        protocolVersion: 1,
        kind: 'error',
        reason: 'failed',
      });

      const localUntrusted = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'resolve',
          ref: 'https://untrusted.example.invalid/org/repo/pull/9',
          auth: { mode: 'local_gh' },
        },
        rootIdentity,
      );
      expect(localUntrusted).toEqual({
        protocolVersion: 1,
        kind: 'error',
        reason: 'failed',
      });

      expect(mocks.fetchPullRequestByReference).not.toHaveBeenCalled();
    });

    it('filters mismatched hosts out of refresh without invoking gh for disallowed URLs', async () => {
      const allowedUrl = 'https://ghe.example.com:8443/org/repo/pull/10';
      const evilUrl = 'https://evil-ghe.example.com/org/repo/pull/11';
      mocks.fetchGitHubPullRequestViewsBatch.mockResolvedValue(
        new Map([
          [
            allowedUrl,
            {
              kind: 'ok',
              view: {
                url: allowedUrl,
                state: 'open',
                checks: 'passing',
                failingChecks: [],
              },
            },
          ],
        ]),
      );
      mocks.fetchGitHubPullRequestCommentActivitiesBatch.mockResolvedValue(
        new Map(),
      );

      const mixed = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'refresh',
          urls: [allowedUrl, evilUrl],
          auth: {
            mode: 'token',
            token: 'ghp_ghe_secret',
            host: 'ghe.example.com:8443',
          },
        },
        rootIdentity,
      );

      expect(mocks.fetchGitHubPullRequestViewsBatch).toHaveBeenCalledWith(
        [allowedUrl],
        rootDir,
        expect.objectContaining({
          GH_HOST: 'ghe.example.com:8443',
          GH_ENTERPRISE_TOKEN: 'ghp_ghe_secret',
        }),
      );
      const entries = mixed['results'] as Array<Record<string, unknown>>;
      expect(entries).toHaveLength(2);
      expect(entries[0]).toMatchObject({ url: allowedUrl, kind: 'ok' });
      expect(entries[1]).toMatchObject({ url: evilUrl, kind: 'failed' });

      vi.clearAllMocks();
      const allDisallowed = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'refresh',
          urls: [evilUrl],
          auth: { mode: 'token', token: 'ghp_github_secret' },
        },
        rootIdentity,
      );
      expect(allDisallowed['kind']).toBe('ok');
      expect(mocks.fetchGitHubPullRequestViewsBatch).not.toHaveBeenCalled();
      expect(
        mocks.fetchGitHubPullRequestCommentActivitiesBatch,
      ).not.toHaveBeenCalled();
    });

    it('blocks list, files, and bare-number resolve when workspace remote host mismatches token host', async () => {
      await writeGitRepo(rootDir, {
        origin: { url: 'https://other-ghe.example.com/org/repo.git' },
      });

      const listRes = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'list',
          auth: {
            mode: 'token',
            token: 'ghp_ghe_secret',
            host: 'ghe.example.com',
          },
        },
        rootIdentity,
      );
      expect(listRes['kind']).toBe('failed');

      const filesRes = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'files',
          number: 5,
          auth: {
            mode: 'token',
            token: 'ghp_ghe_secret',
            host: 'ghe.example.com',
          },
        },
        rootIdentity,
      );
      expect(filesRes['kind']).toBe('failed');

      const resolveRes = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'resolve',
          ref: '#5',
          auth: {
            mode: 'token',
            token: 'ghp_ghe_secret',
            host: 'ghe.example.com',
          },
        },
        rootIdentity,
      );
      expect(resolveRes).toEqual({
        protocolVersion: 1,
        kind: 'error',
        reason: 'failed',
      });

      expect(mocks.fetchGitHubPullRequests).not.toHaveBeenCalled();
      expect(mocks.fetchGitHubPullRequestFiles).not.toHaveBeenCalled();
      expect(mocks.fetchPullRequestByReference).not.toHaveBeenCalled();
    });

    it('handles missing origin, multi-remote fork/upstream, gh-resolved default, and ambiguous remotes fail-closed', async () => {
      // 1. Repo with no remotes at all stops without invoking gh
      await writeGitRepo(rootDir, {});
      const noRemotes = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'list',
          auth: { mode: 'token', token: 'ghp_tok' },
        },
        rootIdentity,
      );
      expect(noRemotes['kind']).toBe('failed');
      expect(mocks.fetchGitHubPullRequests).not.toHaveBeenCalled();

      // 2. Repo without origin but with a single named remote pins --repo to that remote
      await writeGitRepo(rootDir, {
        corp: { url: 'https://ghe.example.com/team/app.git' },
      });
      mocks.fetchGitHubPullRequests.mockResolvedValue({
        kind: 'ok',
        pullRequests: [],
      });
      const soleRemote = await runManagedWorkspaceGitHub(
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
      expect(soleRemote['kind']).toBe('ok');
      expect(mocks.fetchGitHubPullRequests).toHaveBeenCalledWith(
        rootDir,
        expect.anything(),
        expect.objectContaining({ repo: 'ghe.example.com/team/app' }),
      );

      // 3. Multi-remote fork + upstream pins upstream (not origin) for list/files/resolve,
      //    and blocks when upstream is on an unauthorized host even if origin is github.com
      vi.clearAllMocks();
      await writeGitRepo(rootDir, {
        origin: { url: 'https://github.com/alice/widget.git' },
        upstream: { url: 'https://github.com/acme/widget.git' },
      });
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
        number: 9,
        url: 'https://github.com/acme/widget/pull/9',
        state: 'open',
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
      await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'files',
          number: 9,
          auth: { mode: 'token', token: 'ghp_tok' },
        },
        rootIdentity,
      );
      await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'resolve',
          ref: '#9',
          auth: { mode: 'token', token: 'ghp_tok' },
        },
        rootIdentity,
      );
      expect(mocks.fetchGitHubPullRequests).toHaveBeenCalledWith(
        rootDir,
        expect.anything(),
        expect.objectContaining({ repo: 'github.com/acme/widget' }),
      );
      expect(mocks.fetchGitHubPullRequestFiles).toHaveBeenCalledWith(
        rootDir,
        9,
        expect.anything(),
        'github.com/acme/widget',
      );
      expect(mocks.fetchPullRequestByReference).toHaveBeenCalledWith(
        rootDir,
        '9',
        expect.anything(),
        { repo: 'github.com/acme/widget', skipGitRootLookup: true },
      );

      // Upstream on mismatched host blocks even when origin is github.com
      vi.clearAllMocks();
      await writeGitRepo(rootDir, {
        origin: { url: 'https://github.com/alice/widget.git' },
        upstream: { url: 'https://other-ghe.example.com/acme/widget.git' },
      });
      const blockedUpstream = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'list',
          auth: { mode: 'token', token: 'ghp_tok' },
        },
        rootIdentity,
      );
      expect(blockedUpstream['kind']).toBe('failed');
      expect(mocks.fetchGitHubPullRequests).not.toHaveBeenCalled();

      // 4. Explicit gh-resolved default overrides origin and must also pass host verification
      vi.clearAllMocks();
      await writeGitRepo(rootDir, {
        origin: { url: 'https://github.com/alice/widget.git' },
        alt: {
          url: 'https://github.com/org/canonical.git',
          ghResolved: 'base',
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
        expect.objectContaining({ repo: 'github.com/org/canonical' }),
      );

      // 5. Ambiguous non-standard multi-remotes without gh-resolved fail closed
      vi.clearAllMocks();
      await writeGitRepo(rootDir, {
        alpha: { url: 'https://github.com/org/alpha.git' },
        beta: { url: 'https://github.com/org/beta.git' },
      });
      const ambiguous = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'list',
          auth: { mode: 'token', token: 'ghp_tok' },
        },
        rootIdentity,
      );
      expect(ambiguous['kind']).toBe('failed');
      expect(mocks.fetchGitHubPullRequests).not.toHaveBeenCalled();
    });

    it('refuses parent git repositories for repo-scoped ops and confines full-URL resolve to validated cwd', async () => {
      const subdir = path.join(rootDir, 'child-workspace');
      await fs.mkdir(subdir);
      const subStat = await fs.lstat(subdir, { bigint: true });
      const subIdentity = {
        device: String(subStat.dev),
        inode: String(subStat.ino),
      };

      const listRes = await runManagedWorkspaceGitHub(
        subdir,
        '.',
        {
          protocolVersion: 1,
          operation: 'list',
          auth: { mode: 'token', token: 'ghp_test_token' },
        },
        subIdentity,
      );
      expect(listRes).toEqual({ protocolVersion: 1, kind: 'not_a_repo' });

      const filesRes = await runManagedWorkspaceGitHub(
        subdir,
        '.',
        {
          protocolVersion: 1,
          operation: 'files',
          number: 12,
          auth: { mode: 'token', token: 'ghp_test_token' },
        },
        subIdentity,
      );
      expect(filesRes).toEqual({ protocolVersion: 1, kind: 'not_a_repo' });

      const resolveRes = await runManagedWorkspaceGitHub(
        subdir,
        '.',
        {
          protocolVersion: 1,
          operation: 'resolve',
          ref: '#12',
          auth: { mode: 'token', token: 'ghp_test_token' },
        },
        subIdentity,
      );
      expect(resolveRes).toEqual({
        protocolVersion: 1,
        kind: 'error',
        reason: 'failed',
      });

      expect(mocks.fetchGitHubPullRequests).not.toHaveBeenCalled();
      expect(mocks.fetchGitHubPullRequestFiles).not.toHaveBeenCalled();
      expect(mocks.fetchPullRequestByReference).not.toHaveBeenCalled();

      // Full URL resolve in an escaped child workspace passes skipGitRootLookup: true
      // so gh never spawns with the parent repository as its working directory.
      mocks.fetchPullRequestByReference.mockResolvedValue({
        status: 'pr',
        number: 12,
        url: 'https://github.com/org/repo/pull/12',
        state: 'open',
      });
      const urlRes = await runManagedWorkspaceGitHub(
        subdir,
        '.',
        {
          protocolVersion: 1,
          operation: 'resolve',
          ref: 'https://github.com/org/repo/pull/12',
          auth: { mode: 'token', token: 'ghp_test_token' },
        },
        subIdentity,
      );
      expect(urlRes).toEqual({
        protocolVersion: 1,
        kind: 'ok',
        pr: {
          number: 12,
          url: 'https://github.com/org/repo/pull/12',
          state: 'open',
        },
      });
      expect(mocks.fetchPullRequestByReference).toHaveBeenCalledWith(
        subdir,
        'https://github.com/org/repo/pull/12',
        expect.anything(),
        { skipGitRootLookup: true },
      );
    });

    it('sets GIT_CEILING_DIRECTORIES to the parent of the workspace root', () => {
      const tokenEnv = buildManagedGitHubEnv(
        { mode: 'token', token: 'ghp_secret' },
        { PATH: '/usr/bin' },
        rootDir,
      );
      expect(tokenEnv?.['GIT_CEILING_DIRECTORIES']).toBe(path.dirname(rootDir));

      const localEnv = buildManagedGitHubEnv(
        { mode: 'local_gh' },
        {
          PATH: '/usr/bin',
          AMBIENT: 'ok',
          GIT_DIR: '/outside/repo/.git',
          GIT_WORK_TREE: '/outside/repo',
        },
        rootDir,
      );
      expect(localEnv?.['GIT_CEILING_DIRECTORIES']).toBe(path.dirname(rootDir));
      expect(localEnv?.['AMBIENT']).toBe('ok');
      expect(localEnv?.['GIT_DIR']).toBeUndefined();
      expect(localEnv?.['GIT_WORK_TREE']).toBeUndefined();
      expect(localEnv?.['GH_CONFIG_DIR']).toBeUndefined();
    });

    it('rejects a gitdir pointer escaping the workspace while accepting an in-workspace worktree gitdir', async () => {
      const outsideGit = path.join(rootDir, 'outside-repo', '.git');
      await fs.mkdir(outsideGit, { recursive: true });
      const wsDir = path.join(rootDir, 'ws-escape');
      await fs.mkdir(wsDir);
      await fs.writeFile(
        path.join(wsDir, '.git'),
        `gitdir: ${outsideGit}\n`,
        'utf8',
      );
      const wsStat = await fs.lstat(wsDir, { bigint: true });
      const escaped = await runManagedWorkspaceGitHub(
        wsDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'list',
          auth: { mode: 'token', token: 'ghp_test_token' },
        },
        { device: String(wsStat.dev), inode: String(wsStat.ino) },
      );
      expect(escaped).toEqual({ protocolVersion: 1, kind: 'not_a_repo' });
      expect(mocks.fetchGitHubPullRequests).not.toHaveBeenCalled();

      const wsOk = path.join(rootDir, 'ws-ok');
      await writeGitRepo(wsOk, {
        origin: { url: 'https://github.com/org/wt-repo.git' },
      });
      const internalWorktreeGit = path.join(wsOk, '.git', 'worktrees', 'wt-1');
      const wtSubdir = path.join(wsOk, 'worktree-sub');
      await fs.mkdir(internalWorktreeGit, { recursive: true });
      await fs.writeFile(
        path.join(internalWorktreeGit, 'HEAD'),
        'ref: refs/heads/wt-1\n',
      );
      await fs.writeFile(
        path.join(internalWorktreeGit, 'commondir'),
        '../..\n',
      );
      await fs.mkdir(wtSubdir, { recursive: true });
      await fs.writeFile(
        path.join(wtSubdir, '.git'),
        'gitdir: ../.git/worktrees/wt-1\n',
        'utf8',
      );
      const okStat = await fs.lstat(wsOk, { bigint: true });
      mocks.fetchGitHubPullRequests.mockResolvedValue({
        kind: 'ok',
        pullRequests: [],
      });
      const allowed = await runManagedWorkspaceGitHub(
        wsOk,
        'worktree-sub',
        {
          protocolVersion: 1,
          operation: 'list',
          auth: { mode: 'token', token: 'ghp_test_token' },
        },
        { device: String(okStat.dev), inode: String(okStat.ino) },
      );
      expect(allowed['kind']).toBe('ok');
      expect(mocks.fetchGitHubPullRequests).toHaveBeenCalledWith(
        wtSubdir,
        expect.anything(),
        expect.objectContaining({ repo: 'github.com/org/wt-repo' }),
      );
    });

    it('rejects a workspace whose root identity changes while listing', async () => {
      const movedRoot = `${rootDir}-replaced`;
      mocks.fetchGitHubPullRequests.mockImplementation(async () => {
        await fs.rename(rootDir, movedRoot);
        await fs.mkdir(rootDir);
        return { kind: 'ok', pullRequests: [] };
      });
      try {
        await expect(
          runManagedWorkspaceGitHub(
            rootDir,
            '.',
            {
              protocolVersion: 1,
              operation: 'list',
              auth: { mode: 'token', token: 'ghp_test_token' },
            },
            rootIdentity,
          ),
        ).rejects.toMatchObject({ code: 'ssh_runtime_file_changed' });
      } finally {
        await fs.rm(movedRoot, { recursive: true, force: true });
      }
    });

    it('skips a GH_CONFIG_DIR candidate that already exists', () => {
      const lstat = vi.spyOn(fsSync, 'lstatSync');
      lstat.mockImplementationOnce(
        () => ({}) as ReturnType<typeof fsSync.lstatSync>,
      );
      lstat.mockImplementationOnce(() => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      try {
        const env = buildManagedGitHubEnv({
          mode: 'token',
          token: 'ghp_secret_one',
        });
        expect(lstat).toHaveBeenCalledTimes(2);
        expect(env?.['GH_CONFIG_DIR']).toMatch(/qwen-managed-gh-[0-9a-f]{32}$/);
      } finally {
        lstat.mockRestore();
      }
    });

    it('accepts bracketed IPv6 and trailing-dot token hosts for URL resolve', async () => {
      mocks.fetchPullRequestByReference.mockResolvedValue({
        status: 'pr',
        number: 42,
        url: 'https://example.test/org/repo/pull/42',
        state: 'open',
      });
      for (const [ref, host] of [
        ['https://[::1]:8443/org/repo/pull/42', '[::1]:8443'],
        [
          'https://ghe.example.com.:8443/org/repo/pull/42',
          'ghe.example.com.:8443',
        ],
      ] as const) {
        const res = await runManagedWorkspaceGitHub(
          rootDir,
          '.',
          {
            protocolVersion: 1,
            operation: 'resolve',
            ref,
            auth: { mode: 'token', token: 'ghp_tok', host },
          },
          rootIdentity,
        );
        expect(res['kind']).toBe('ok');
      }
      expect(mocks.fetchPullRequestByReference).toHaveBeenCalledTimes(2);
    });
  });
});
