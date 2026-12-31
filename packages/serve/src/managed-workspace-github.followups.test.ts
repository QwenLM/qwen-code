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

import { runManagedWorkspaceGitHub } from './managed-workspace-github.js';
import { executeSshBootstrap } from './managed-runtime-bootstrap.js';
import { pinHostMachineId } from './managed-runtime-bootstrap.test-helper.js';
import { isValidSessionPrUnresolvedReviewThreadAuthors } from '@qwen-code/qwen-code-core/services/session-pr-service.js';

vi.mock('./routes/workspace-github-prs.js', () => {
  throw new Error('Managed PR operations must not load HTTP routes');
});
vi.mock('./server/pr-watch-observation.js', () => {
  throw new Error('Managed PR operations must not load PR watch observation');
});

async function writeGitRepo(
  dir: string,
  remotes: Record<string, { url?: string; ghResolved?: string }>,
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

describe('managed-workspace-github follow-up fixes', () => {
  let rootDir: string;
  let stateDir: string;
  let rootIdentity: { device: string; inode: string };

  beforeEach(async () => {
    vi.resetAllMocks();
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'managed-gh-fu-'));
    const realTmp = await fs.realpath(tmp);
    rootDir = path.join(realTmp, 'repo');
    stateDir = path.join(realTmp, 'state');
    await fs.mkdir(rootDir, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    await writeGitRepo(rootDir, {
      origin: { url: 'https://github.com/org/repo.git' },
    });
    const stat = await fs.lstat(rootDir, { bigint: true });
    rootIdentity = { device: String(stat.dev), inode: String(stat.ino) };
    pinHostMachineId();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(path.dirname(rootDir), { recursive: true, force: true });
  });

  it('redacts the working directory and Git root in a failed batch item', async () => {
    const cwd = path.join(rootDir, 'sub');
    await fs.mkdir(cwd);
    const url = 'https://github.com/org/repo/pull/91';
    const binary = '/Users/John Smith/.local/bin/gh';
    mocks.fetchGitHubPullRequestViewsBatch.mockResolvedValue(
      new Map([
        [
          url,
          {
            kind: 'failed',
            reason: 'gh_failed',
            message: `failed at ${cwd}/in and ${rootDir}/out using ${binary} with test-token`,
            binary,
          },
        ],
      ]),
    );
    mocks.fetchGitHubPullRequestCommentActivitiesBatch.mockResolvedValue(
      new Map(),
    );
    const result = await runManagedWorkspaceGitHub(
      rootDir,
      'sub',
      {
        protocolVersion: 1,
        operation: 'refresh',
        urls: [url],
        auth: { mode: 'token', token: 'test-token' },
      },
      rootIdentity,
    );
    expect(result['results']).toMatchObject([
      {
        url,
        kind: 'failed',
        message:
          'failed at <workspace>/in and <workspace>/out using <path> with <redacted>',
      },
    ]);
  });

  it('returns a redacted string for a failed files operation', async () => {
    const binary = '/Users/John Smith/.local/bin/gh';
    const gitRoot = '/srv/git-root';
    mocks.fetchGitHubPullRequestFiles.mockResolvedValue({
      kind: 'failed',
      message: `files failed at ${rootDir}/a and ${binary} and ${gitRoot} with test-token`,
      binary,
      gitRoot,
    });
    const result = await runManagedWorkspaceGitHub(
      rootDir,
      '.',
      {
        protocolVersion: 1,
        operation: 'files',
        number: 91,
        auth: { mode: 'token', token: 'test-token' },
      },
      rootIdentity,
    );
    expect(result).toMatchObject({
      kind: 'failed',
      message:
        'files failed at <workspace>/a and <path> and <workspace> with <redacted>',
    });
  });

  it('refuses hostless gh-resolved when the remote URL is absent or unparseable', async () => {
    await writeGitRepo(rootDir, {
      origin: { url: '/local/mirror/repo.git', ghResolved: 'org/repo' },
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
    expect(result).toMatchObject({ protocolVersion: 1, kind: 'failed' });
    expect(mocks.fetchGitHubPullRequests).not.toHaveBeenCalled();
  });

  it.each([
    ['github.com', undefined, 'github.com'],
    ['github.com', 'www.github.com.', 'github.com'],
    ['ghe.example.com', 'ghe.example.com', 'ghe.example.com'],
    ['ghe.example.com', 'ghe.example.com:80', 'ghe.example.com:80'],
    ['ghe', 'ghe:80', 'ghe:80'],
    ['ghe.example.com:8443', 'ghe.example.com:8443', 'ghe.example.com:8443'],
  ])(
    'uses the same gh target for http://%s with host %s across resolve and refresh',
    async (remote, host, expectedHost) => {
      const requestedUrl = `http://${remote}/org/repo/pull/5`;
      const url = `https://${expectedHost}/org/repo/pull/5`;
      const auth = { mode: 'token', token: 'ghp_tok', host };
      await writeGitRepo(rootDir, {
        origin: { url: `http://${remote}/org/repo.git` },
      });
      mocks.fetchPullRequestByReference.mockResolvedValue({
        status: 'pr',
        number: 5,
        url,
        state: 'open',
      });
      for (const ref of ['#5', requestedUrl]) {
        const result = await runManagedWorkspaceGitHub(
          rootDir,
          '.',
          { protocolVersion: 1, operation: 'resolve', ref, auth },
          rootIdentity,
        );
        expect(result).toMatchObject({ kind: 'ok', pr: { number: 5, url } });
      }
      expect(mocks.fetchPullRequestByReference.mock.calls[0]?.[1]).toBe('5');
      expect(
        mocks.fetchPullRequestByReference.mock.calls[0]?.[3],
      ).toMatchObject({
        repo: `${expectedHost}/org/repo`,
      });
      expect(mocks.fetchPullRequestByReference.mock.calls[1]?.[1]).toBe(url);

      const view = { url, state: 'open', checks: 'passing', failingChecks: [] };
      mocks.fetchGitHubPullRequestViewsBatch.mockResolvedValue(
        new Map([[url, { kind: 'ok', view }]]),
      );
      mocks.fetchGitHubPullRequestCommentActivitiesBatch.mockResolvedValue(
        new Map([[url, { kind: 'ok', approvedBy: ['alice'] }]]),
      );
      const refreshed = await runManagedWorkspaceGitHub(
        rootDir,
        '.',
        {
          protocolVersion: 1,
          operation: 'refresh',
          urls: [requestedUrl],
          auth,
        },
        rootIdentity,
      );
      for (const fetchBatch of [
        mocks.fetchGitHubPullRequestViewsBatch,
        mocks.fetchGitHubPullRequestCommentActivitiesBatch,
      ]) {
        expect(fetchBatch.mock.calls[0]?.[0]).toEqual([url]);
      }
      expect(refreshed['results']).toMatchObject([
        { kind: 'ok', requestedUrl, url, activity: { approvedBy: ['alice'] } },
      ]);
    },
  );

  it('caps approvedBy/changesRequestedBy/unresolvedReviewThreadAuthors at 5 and emits totals only on overflow', async () => {
    const url = 'https://github.com/org/repo/pull/91';
    mocks.fetchGitHubPullRequestViewsBatch.mockResolvedValue(
      new Map([
        [
          url,
          {
            kind: 'ok',
            view: {
              url,
              title: 'PR 91',
              state: 'open',
              headRefName: 'feat/91',
              baseRefName: 'main',
              headSha: 'abc1234',
              isDraft: false,
              mergeable: 'mergeable',
              mergeStateStatus: 'clean',
              checks: 'passing',
              failingChecks: [],
              reviewDecision: 'changes_requested',
            },
          },
        ],
      ]),
    );
    const authors = [
      { author: 'u1', count: 4 },
      { author: 'u2', count: 3 },
      { author: 'u3', count: 2 },
      { author: 'u4', count: 2 },
      { author: 'u5', count: 1 },
      { author: 'u6', count: 1 },
    ];
    mocks.fetchGitHubPullRequestCommentActivitiesBatch.mockResolvedValue(
      new Map([
        [
          url,
          {
            kind: 'ok',
            reviewDecision: 'changes_requested',
            approvedBy: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'],
            changesRequestedBy: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'],
            unresolvedReviewThreads: 8,
            unresolvedReviewThreadsTruncated: true,
            unresolvedReviewThreadAuthors: authors,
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
        auth: { mode: 'token', token: 'ghp_tok' },
      },
      rootIdentity,
    );

    expect(result['kind']).toBe('ok');
    const entries = result['results'] as Array<Record<string, unknown>>;
    const activity = entries[0]?.['activity'] as Record<string, unknown>;
    expect(activity).toMatchObject({
      approvedBy: ['a1', 'a2', 'a3', 'a4', 'a5'],
      approvedByTotal: 6,
      changesRequestedBy: ['c1', 'c2', 'c3', 'c4', 'c5'],
      changesRequestedByTotal: 7,
      unresolvedReviewThreads: 8,
      unresolvedReviewThreadsTruncated: true,
      unresolvedReviewThreadAuthorsTotal: 6,
    });
    expect(activity['unresolvedReviewThreadAuthors']).toEqual(
      authors.slice(0, 5),
    );
    expect(
      isValidSessionPrUnresolvedReviewThreadAuthors(
        activity['unresolvedReviewThreadAuthors'],
      ),
    ).toBe(true);
  });

  it('omits unresolved review thread fields when the comment query reports zero unresolved threads', async () => {
    const url = 'https://github.com/org/repo/pull/92';
    mocks.fetchGitHubPullRequestViewsBatch.mockResolvedValue(
      new Map([
        [
          url,
          {
            kind: 'ok',
            view: {
              url,
              title: 'PR 92',
              state: 'open',
              headRefName: 'feat/92',
              baseRefName: 'main',
              headSha: 'abc1234',
              isDraft: false,
              mergeable: 'mergeable',
              mergeStateStatus: 'clean',
              checks: 'passing',
              failingChecks: [],
              reviewDecision: 'approved',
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
            reviewDecision: 'approved',
            unresolvedReviewThreads: 0,
            unresolvedReviewThreadsTruncated: true,
            unresolvedReviewThreadAuthors: [{ author: 'z', count: 1 }],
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
        auth: { mode: 'token', token: 'ghp_tok' },
      },
      rootIdentity,
    );

    expect(result['kind']).toBe('ok');
    const entries = result['results'] as Array<Record<string, unknown>>;
    const activity = entries[0]?.['activity'] as Record<string, unknown>;
    expect(activity).toMatchObject({
      reviewDecision: 'approved',
      unresolvedReviewThreadsTruncated: true,
    });
    expect(activity).not.toHaveProperty('unresolvedReviewThreads');
    expect(activity).not.toHaveProperty('unresolvedReviewThreadAuthors');
    expect(activity).not.toHaveProperty('unresolvedReviewThreadAuthorsTotal');
  });

  it('rejects simultaneous files and github payloads in executeSshBootstrap', async () => {
    await expect(
      executeSshBootstrap({
        protocolVersion: 1,
        nodeId: 'test-node',
        stateDirectory: stateDir,
        operation: 'probe',
        root: rootDir,
        allowedRoots: [path.dirname(rootDir)],
        cwdRelative: '.',
        localRootIdentity: rootIdentity,
        files: { protocolVersion: 1, operation: 'list', path: '' },
        github: {
          protocolVersion: 1,
          operation: 'list',
          auth: { mode: 'token', token: 'ghp_tok' },
        },
      }),
    ).rejects.toMatchObject({
      code: 'ssh_runtime_identity_conflict',
      message: expect.stringMatching(/files or github, not both/i),
    });
  });

  it('rejects mismatched identity.root and propagates managed_github_invalid_auth in executeSshBootstrap', async () => {
    const identity = {
      root: path.join(rootDir, 'other'),
      hostId: 'a'.repeat(64),
      device: '1',
      inode: '2',
      birthTime: '2026-01-01T00:00:00.000Z',
    };
    const marker = {
      version: 2,
      tenantId: 'tenant-1',
      storageId: 'storage-1',
      ...identity,
      registrationId: '11111111-1111-4111-8111-111111111111',
    };
    await expect(
      executeSshBootstrap({
        protocolVersion: 1,
        nodeId: 'test-node',
        stateDirectory: stateDir,
        operation: 'probe',
        root: rootDir,
        allowedRoots: [path.dirname(rootDir)],
        cwdRelative: '.',
        identity,
        marker,
        github: {
          protocolVersion: 1,
          operation: 'list',
          auth: { mode: 'token', token: 'ghp_tok' },
        },
      }),
    ).rejects.toMatchObject({
      code: 'ssh_runtime_identity_conflict',
      message: 'Storage root conflicts.',
    });

    await expect(
      executeSshBootstrap({
        protocolVersion: 1,
        nodeId: 'test-node',
        stateDirectory: stateDir,
        operation: 'probe',
        root: rootDir,
        allowedRoots: [path.dirname(rootDir)],
        cwdRelative: '.',
        localRootIdentity: rootIdentity,
        github: {
          protocolVersion: 1,
          operation: 'list',
          auth: { mode: 'token', token: 'bad\ntoken' },
        },
      }),
    ).rejects.toMatchObject({ code: 'managed_github_invalid_auth' });
  });
});
