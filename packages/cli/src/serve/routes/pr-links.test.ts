/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { cloneWorktreesOf } from './autofix-pr-watches.js';
import { readVerifyLinks, safePrLink } from './pr-links.js';

const { listing, tasks, cursor, fetchRemoteWebUrl } = vi.hoisted(() => ({
  listing: vi.fn(),
  tasks: vi.fn(),
  cursor: vi.fn(),
  fetchRemoteWebUrl: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/services/cronTasksFile.js', () => ({
  readCronTasks: tasks,
}));
vi.mock('@qwen-code/qwen-code-core/utils/github-prs.js', () => ({
  fetchRemoteWebUrl,
}));
vi.mock('./autofix-pr-watches.js', () => ({
  listAutofixPrWatches: listing,
  cloneWorktreesOf: vi.fn().mockResolvedValue([]),
}));
vi.mock('@qwen-code/serve/support/commands/autofix-pr/state.js', () => ({
  autofixPrPaths: (root: string) => ({ gatePath: root }),
  readGateCursorAsync: cursor,
}));

const runtime = (host?: string) =>
  ({
    workspaceCwd: '/selected',
    sessionRuntimeBaseDir: '/selected-runtime',
    env: { effectiveEnv: { GH_HOST: host } },
  }) as unknown as WorkspaceRuntime;
const task = {
  sessionId: '00000000-0000-4000-8000-000000000001',
  recurring: true,
  gate: 'node /private/verify-pr-watch-gate.mjs 12 --repo O/R',
};

it.each(['.diff', '.patch'])('canonicalizes a PR %s binding', (suffix) => {
  const url = 'https://github.com/o/r/pull/42';
  expect(
    safePrLink(task.sessionId, { number: 42, url: url + suffix })?.url,
  ).toBe(url);
});

it('restores an omitted zero only for a current thread sample', () => {
  const observedAt = '2026-12-01T00:00:00.000Z';
  const count = (
    commentsObservedAt?: string,
    unresolvedReviewThreads?: number,
  ) =>
    safePrLink(task.sessionId, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      activity: { observedAt, commentsObservedAt, unresolvedReviewThreads },
    })?.activity?.unresolvedReviewThreads;
  expect(count(observedAt)).toBe(0);
  expect(count()).toBeUndefined();
  expect(count('2026-11-30T00:00:00.000Z')).toBeUndefined();
  expect(count(observedAt, 3)).toBe(3);
  expect(count('2026-11-30T00:00:00.000Z', 3)).toBeUndefined();
  expect(count(undefined, 3)).toBeUndefined();
  const truncated = safePrLink(task.sessionId, {
    number: 42,
    url: 'https://github.com/o/r/pull/42',
    activity: {
      observedAt,
      commentsObservedAt: observedAt,
      isDraft: false,
      unresolvedReviewThreadsTruncated: true,
    },
  });
  expect(truncated?.activity).toMatchObject({
    isDraft: false,
    unresolvedReviewThreads: 0,
    unresolvedReviewThreadsTruncated: true,
  });
});

it('forwards headSha, verification, and cleared review decisions in safePrLink activity', () => {
  const headSha = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
  const at = '2026-12-19T00:05:00.000Z';
  const verification = {
    status: 'failed' as const,
    reason: 'findings' as const,
    headSha: 'a1b2c3d',
    updatedAt: at,
  };
  const link = safePrLink(task.sessionId, {
    number: 42,
    url: 'https://github.com/o/r/pull/42',
    activity: {
      observedAt: at,
      commentsObservedAt: at,
      headSha,
      isDraft: false,
      mergeStateStatus: 'clean',
      reviewDecision: 'approved',
      checks: 'passing',
      mergeable: 'mergeable',
      verification,
    },
  });
  expect(link?.activity).toMatchObject({
    headSha,
    isDraft: false,
    mergeStateStatus: 'clean',
    reviewDecision: 'approved',
    commentsObservedAt: at,
    checks: 'passing',
    mergeable: 'mergeable',
    unresolvedReviewThreads: 0,
    unresolvedReviewThreadsTruncated: false,
    verification,
  });
  const cleared = safePrLink(task.sessionId, {
    number: 42,
    url: 'https://github.com/o/r/pull/42',
    activity: { observedAt: at, checks: 'passing' },
  });
  expect(cleared?.activity?.reviewDecision).toBeNull();
});

it('forwards comment-derived reviewer attribution and latest comment only when comments are current', () => {
  const observedAt = '2026-12-21T00:00:00.000Z';
  const stale = '2026-12-20T23:00:00.000Z';
  const latestComment = {
    id: 'IC_1',
    createdAt: observedAt,
    author: 'alice',
  };
  const attribution = {
    latestComment,
    unresolvedReviewThreads: 13,
    unresolvedReviewThreadsTruncated: true as const,
    unresolvedReviewThreadAuthors: [
      { author: 'qwen-code-review-bot', count: 11 },
      { author: 'alice', count: 2 },
    ],
    unresolvedReviewThreadAuthorsTotal: 6,
    approvedBy: ['reviewer'],
    approvedByTotal: 2,
    changesRequestedBy: ['qwen-code-review-bot', 'alice'],
    changesRequestedByTotal: 6,
  };
  const current = safePrLink(task.sessionId, {
    number: 42,
    url: 'https://github.com/o/r/pull/42',
    activity: {
      observedAt,
      commentsObservedAt: observedAt,
      checks: 'passing',
      ...attribution,
    },
  });
  expect(current?.activity).toMatchObject({
    commentsObservedAt: observedAt,
    ...attribution,
  });
  const staleLink = safePrLink(task.sessionId, {
    number: 42,
    url: 'https://github.com/o/r/pull/42',
    activity: {
      observedAt,
      commentsObservedAt: stale,
      checks: 'passing',
      ...attribution,
    },
  });
  expect(staleLink?.activity).not.toHaveProperty('commentsObservedAt');
  expect(staleLink?.activity).not.toHaveProperty(
    'unresolvedReviewThreadAuthors',
  );
  expect(staleLink?.activity).not.toHaveProperty('changesRequestedBy');
  expect(staleLink?.activity).not.toHaveProperty('approvedBy');
  expect(staleLink?.activity).not.toHaveProperty('latestComment');
});

describe('Verify-only links', () => {
  let root: string;
  beforeEach(async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), 'pr-links-'));
    root = join(dir, 'clone');
    await mkdir(join(root, '.qwen', 'tmp'), { recursive: true });
    const script = join(root, 'scripts', 'verify-pr-watch-gate.mjs');
    await mkdir(join(root, 'scripts'));
    await writeFile(script, '');
    task.gate = `node '${script}' 12 --repo O/R`;
    listing.mockResolvedValue({ root, available: true, watches: [] });
    tasks.mockResolvedValue([task]);
    cursor.mockClear().mockResolvedValue(null);
    return () => rm(dir, { recursive: true, force: true });
  });

  it('reads cron tasks in the selected runtime base directory', async () => {
    tasks.mockImplementationOnce(async () => {
      expect(Storage.getRuntimeBaseDir()).toBe('/selected-runtime');
      return [];
    });
    await readVerifyLinks(runtime());
    expect(tasks).toHaveBeenCalledWith('/selected');
  });

  it('does not infer a foreign script’s host from the local cursor', async () => {
    const dir = join(root, '..', 'other', 'scripts');
    await mkdir(dir, { recursive: true });
    const script = join(dir, 'verify-pr-watch-gate.mjs');
    await writeFile(script, '');
    const gate = `node '${script}' 12 --repo O/R`;
    tasks.mockResolvedValue([{ ...task, gate }]);
    cursor.mockResolvedValue({
      prNumber: 12,
      owner: 'o',
      repo: 'r',
      host: 'enterprise.test',
    });
    expect(await readVerifyLinks(runtime())).toEqual({
      links: [],
      partial: true,
    });
    expect(cursor).not.toHaveBeenCalled();
    vi.mocked(cloneWorktreesOf).mockResolvedValueOnce([
      root,
      join(root, '..', 'other'),
    ]);
    expect((await readVerifyLinks(runtime())).links[0]?.url).toBe(
      'https://enterprise.test/O/R/pull/12',
    );
    tasks.mockResolvedValue([
      { ...task, gate: `${gate} --state-root '${root}'` },
    ]);
    expect((await readVerifyLinks(runtime())).links[0]?.url).toBe(
      'https://enterprise.test/O/R/pull/12',
    );
  });

  it('rejects a cursor for another PR in the same repository', async () => {
    cursor.mockResolvedValue({
      prNumber: 13,
      owner: 'o',
      repo: 'r',
      host: 'github.com',
    });
    expect(await readVerifyLinks(runtime())).toEqual({
      links: [],
      partial: true,
    });
  });

  it.each(['missing', 'symlink'])('skips a %s tmp directory', async (kind) => {
    const tmp = join(root, '.qwen', 'tmp');
    await rm(tmp, { recursive: true });
    if (kind === 'symlink') {
      const foreign = join(root, '..', 'foreign');
      await mkdir(foreign);
      await symlink(foreign, tmp, 'junction');
    }
    expect(await readVerifyLinks(runtime())).toEqual({
      links: [],
      partial: true,
    });
    expect(cursor).not.toHaveBeenCalled();
  });

  it('matches a gate script in a sibling worktree reported through a symlink', async () => {
    const other = join(root, '..', 'other');
    const scripts = join(other, 'scripts');
    await mkdir(scripts, { recursive: true });
    const script = join(scripts, 'verify-pr-watch-gate.mjs');
    await writeFile(script, '');
    tasks.mockResolvedValue([
      { ...task, gate: `node '${script}' 12 --repo O/R` },
    ]);
    cursor.mockResolvedValue({
      prNumber: 12,
      owner: 'o',
      repo: 'r',
      host: 'enterprise.test',
    });
    const alias = join(root, '..', 'other-alias');
    await symlink(other, alias, 'junction');
    vi.mocked(cloneWorktreesOf).mockResolvedValueOnce([root, alias]);
    expect((await readVerifyLinks(runtime())).links[0]?.url).toBe(
      'https://enterprise.test/O/R/pull/12',
    );
  });

  it('accepts a worktree root whose reported spelling differs from its resolved path', async () => {
    const alias = join(root, '..', 'alias');
    await symlink(root, alias, 'junction');
    listing.mockResolvedValue({ root: alias, available: true, watches: [] });
    expect(await readVerifyLinks(runtime('github.com'))).toEqual({
      links: [
        {
          sessionId: task.sessionId,
          url: 'https://github.com/O/R/pull/12',
          kind: 'verify',
        },
      ],
      partial: false,
    });
  });

  it('uses the selected environment and omits commands and disabled tasks', async () => {
    tasks.mockResolvedValue([
      task,
      { ...task, enabled: false },
      { ...task, recurring: false },
      { ...task, sessionId: undefined },
    ]);
    expect(await readVerifyLinks(runtime('ghe.example:8443'))).toEqual({
      links: [
        {
          sessionId: task.sessionId,
          url: 'https://ghe.example:8443/O/R/pull/12',
          kind: 'verify',
        },
      ],
      partial: false,
    });
    expect(tasks).toHaveBeenCalledWith('/selected');
  });
  it('rejects host conflicts, repeated foreign state-roots, and accepts equivalent ported hosts', async () => {
    listing.mockResolvedValue({
      root,
      available: true,
      watches: [{ repo: 'o/r', pr: 12, host: 'www.github.com.' }],
    });
    cursor.mockResolvedValue({
      prNumber: 12,
      owner: 'o',
      repo: 'r',
      host: 'GitHub.com:443',
    });
    expect(await readVerifyLinks(runtime('ghe.example'))).toEqual({
      links: [],
      partial: true,
    });
    expect((await readVerifyLinks(runtime('github.com'))).links[0]?.url).toBe(
      'https://github.com/O/R/pull/12',
    );
    listing.mockResolvedValue({
      root,
      available: true,
      watches: [
        { repo: 'o/r', pr: 12, host: 'ghe.example:8443' },
        { repo: 'o/r', pr: 12, host: 'other.example:8443' },
      ],
    });
    cursor.mockResolvedValue(null);
    expect(await readVerifyLinks(runtime('ghe.example:8443'))).toEqual({
      links: [],
      partial: true,
    });
    listing.mockResolvedValue({
      root,
      available: true,
      watches: [{ repo: 'o/r', pr: 12, host: 'GHE.EXAMPLE.:8443' }],
    });
    expect(
      (await readVerifyLinks(runtime('ghe.example:8443'))).links[0]?.url,
    ).toBe('https://ghe.example:8443/O/R/pull/12');
    tasks.mockResolvedValue([
      {
        ...task,
        gate: `${task.gate} --state-root '${root}' --state-root /foreign`,
      },
    ]);
    expect(await readVerifyLinks(runtime('ghe.example:8443'))).toEqual({
      links: [],
      partial: true,
    });
  });
  it('uses a matching gate cursor but never follows a foreign state root or leaks credentials', async () => {
    tasks.mockResolvedValue([
      task,
      { ...task, gate: task.gate + ' --state-root /foreign' },
      { ...task, gate: 'GH_HOST=user:secret@host ' + task.gate },
    ]);
    cursor.mockResolvedValue({
      prNumber: 12,
      owner: 'o',
      repo: 'r',
      host: 'enterprise.test',
    });
    expect(await readVerifyLinks(runtime())).toEqual({
      links: [
        {
          sessionId: task.sessionId,
          url: 'https://enterprise.test/O/R/pull/12',
          kind: 'verify',
        },
      ],
      partial: true,
    });
    expect(cursor.mock.calls).toEqual([[root]]);
  });

  it('resolves verify-only host from workspace remote (GHE) and fails partial instead of guessing github.com', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pr-links-remote-'));
    try {
      const real = await realpath(dir);
      await mkdir(join(real, 'scripts'), { recursive: true });
      await mkdir(join(real, '.qwen', 'tmp'), { recursive: true });
      const gate = join(real, 'scripts', 'verify-pr-watch-gate.mjs');
      await writeFile(gate, '');
      tasks.mockResolvedValue([
        {
          id: 'verify-ghe',
          sessionId: task.sessionId,
          recurring: true,
          gate: `node '${gate}' 12 --repo O/R`,
        },
      ]);
      listing.mockResolvedValue({
        available: true,
        root: real,
        watches: [],
      });
      cursor.mockResolvedValue(null);

      // GHE remote resolves the GHE origin instead of fabricating github.com.
      fetchRemoteWebUrl.mockResolvedValueOnce('https://ghe.example.com/O/R');
      const ghe = await readVerifyLinks({
        workspaceCwd: real,
        sessionRuntimeBaseDir: real,
        env: { mode: 'isolated' },
      } as unknown as WorkspaceRuntime);
      expect(ghe).toEqual({
        links: [
          {
            kind: 'verify',
            sessionId: task.sessionId,
            url: 'https://ghe.example.com/O/R/pull/12',
          },
        ],
        partial: false,
      });

      // Unresolvable remote fails partial instead of guessing github.com.
      fetchRemoteWebUrl.mockResolvedValueOnce(undefined);
      const missing = await readVerifyLinks({
        workspaceCwd: real,
        sessionRuntimeBaseDir: real,
        env: { mode: 'isolated' },
      } as unknown as WorkspaceRuntime);
      expect(missing).toEqual({ links: [], partial: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
