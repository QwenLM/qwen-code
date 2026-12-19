/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchGitHubPullRequests: vi.fn(),
  fetchPullRequestByReference: vi.fn(),
  fetchGitHubPullRequestFiles: vi.fn(),
  fetchGitHubPullRequestViewsBatch: vi.fn(),
  fetchGitHubPullRequestCommentActivitiesBatch: vi.fn(),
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
    };
  },
);

import {
  buildManagedGitHubEnv,
  runManagedWorkspaceGitHub,
} from './managed-workspace-github.js';

describe('managed-workspace-github', () => {
  let rootDir: string;
  let rootIdentity: { device: string; inode: string };

  beforeEach(async () => {
    vi.clearAllMocks();
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'managed-gh-test-'));
    rootDir = await fs.realpath(tmp);
    const stat = await fs.lstat(rootDir, { bigint: true });
    rootIdentity = {
      device: String(stat.dev),
      inode: String(stat.ino),
    };
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  describe('buildManagedGitHubEnv', () => {
    it('returns undefined in local_gh mode to allow host gh fallback', () => {
      expect(buildManagedGitHubEnv({ mode: 'local_gh' })).toBeUndefined();
    });

    it('isolates GH_CONFIG_DIR and strips ambient tokens in token mode', () => {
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
      expect(env?.['GH_CONFIG_DIR']).toContain(
        'qwen-managed-gh-isolated-config-never-exists',
      );
      expect(env?.['GH_CONFIG_DIR']).not.toBe('/home/operator/.config/gh');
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
      expect(envArg['GH_CONFIG_DIR']).toContain(
        'qwen-managed-gh-isolated-config-never-exists',
      );
      expect(optionsArg).toEqual({ state: 'open', limit: 10 });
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
        undefined,
      );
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
          approvedByTotal: 1,
          unresolvedReviewThreads: 0,
        },
      });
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
      ).rejects.toThrow();
    });
  });
});
