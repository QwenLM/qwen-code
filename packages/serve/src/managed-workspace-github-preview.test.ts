/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { workspaceFileDirectories } from './managed-workspace-files.js';
import { runManagedWorkspaceGitHub } from './managed-workspace-github.js';
import { runManagedRuntimeBootstrap } from './managed-runtime-bootstrap.js';

const gh = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const execFile = original.execFile.bind(null);
  Object.defineProperty(execFile, promisify.custom, {
    value: (file: string, args: string[], options: object) =>
      file === 'gh'
        ? gh(args, options)
        : promisify(original.execFile)(file, args, options),
  });
  return { ...original, execFile };
});

const preview = {
  operation: 'preview',
  protocolVersion: 1,
  auth: { mode: 'token', token: 'test-only' },
};
const proof = {
  protocolVersion: 1,
  repositoryId: 'R',
  repositoryName: 'Org/Repo',
  visibility: 'PUBLIC',
};
const checks = {
  ...preview,
  operation: 'previewChecks',
  number: 7,
  headSha: 'a'.repeat(40),
  repositoryName: proof.repositoryName,
  repositoryId: proof.repositoryId,
};
const unavailable = { protocolVersion: 1, kind: 'previewUnavailable' };
const scopeChanged = { protocolVersion: 1, kind: 'previewScopeChanged' };
const incomplete = {
  protocolVersion: 1,
  kind: 'previewIncomplete',
  gitIdentity: expect.stringMatching(/^[a-f0-9]{64}$/),
};
const empty = {
  totalCount: 0,
  checkRunCountsByState: [],
  statusContextCountsByState: [],
};
const date = '2026-12-27T00:00:00Z';
function row(contexts: unknown, n = 7) {
  return {
    number: n,
    title: 'Title',
    state: 'OPEN',
    url: `https://github.com/Org/Repo/pull/${n}`,
    author: null,
    isDraft: false,
    updatedAt: date,
    headRefOid: checks.headSha,
    commits: {
      nodes: [
        {
          commit: {
            oid: checks.headSha,
            statusCheckRollup: contexts === null ? null : { contexts },
          },
        },
      ],
    },
  };
}
function response(fields: object, extra: object = {}) {
  return {
    stdout: JSON.stringify({
      data: {
        repository: {
          id: 'R',
          nameWithOwner: 'Org/Repo',
          visibility: 'PUBLIC',
          ...fields,
        },
      },
      ...extra,
    }),
  };
}
function list(nodes: unknown[], totalCount = nodes.length) {
  return response({
    pullRequests: {
      nodes,
      totalCount,
      pageInfo: { hasNextPage: totalCount > 30 },
    },
  });
}
function pages() {
  const run = {
    __typename: 'CheckRun',
    name: 'build',
    status: 'COMPLETED',
    conclusion: 'FAILURE',
    startedAt: date,
    completedAt: null,
    detailsUrl: null,
    checkSuite: { workflowRun: { workflow: { name: 'CI' } } },
  };
  const counts = {
    totalCount: 102,
    checkRunCountsByState: [
      { state: 'FAILURE', count: 100 },
      { state: 'SUCCESS', count: 1 },
    ],
    statusContextCountsByState: [{ state: 'SUCCESS', count: 1 }],
  };
  const first = {
    ...counts,
    pageInfo: { hasNextPage: true, endCursor: 'next' },
    nodes: Array.from({ length: 100 }, (_, i) => ({ ...run, id: String(i) })),
  };
  const last = {
    ...structuredClone(counts),
    pageInfo: { hasNextPage: false, endCursor: null as string | null },
    nodes: [
      {
        ...run,
        id: 'rerun',
        startedAt: '2026-12-27T00:00:01Z',
        conclusion: 'SUCCESS',
      },
      {
        __typename: 'StatusContext',
        id: 'status',
        context: 'lint',
        state: 'SUCCESS',
        createdAt: date,
      },
    ],
  };
  last.checkRunCountsByState.reverse();
  return { first, last };
}

describe('managed GitHub preview v1', () => {
  let root: string;
  let identity: { device: string; inode: string };
  function git(...args: string[]) {
    execFileSync('git', args, { cwd: root });
  }
  function run(input: unknown = preview) {
    return runManagedWorkspaceGitHub(root, '.', input, identity);
  }
  async function expectedKey() {
    const dirs = await workspaceFileDirectories(
      root,
      '.',
      identity,
      undefined,
      false,
    );
    const version = dirs.directoryVersion(root);
    return createHash('sha256')
      .update(
        JSON.stringify([version, version, 'github.com', 'github.com/org/repo']),
      )
      .digest('hex');
  }
  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gh-preview-')));
    git('init', '-q');
    git('remote', 'add', 'origin', 'https://github.com/org/repo.git');
    const stat = statSync(root, { bigint: true });
    identity = { device: String(stat.dev), inode: String(stat.ino) };
  });
  beforeEach(() => {
    gh.mockReset();
  });
  afterAll(() => rmSync(root, { force: true, recursive: true }));

  it('advertises preview separately from legacy github', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      await runManagedRuntimeBootstrap(true);
      expect(
        JSON.parse(String(write.mock.calls[0]![0])).capabilities,
      ).toMatchObject({ workspaceGitHub: 1, workspaceGitHubCiPreview: 1 });
    } finally {
      write.mockRestore();
    }
  });
  it('uses only a fixed summary, preserving nullable authors and milliseconds', async () => {
    const positive = {
      ...empty,
      totalCount: 1,
      checkRunCountsByState: [{ state: 'SUCCESS', count: 1 }],
    };
    const later = {
      ...row(positive, 8),
      updatedAt: '2026-12-27T00:00:01.123Z',
      author: { login: 'alice' },
    };
    gh.mockResolvedValueOnce(list([row(null), later, row(empty, 9)]));
    const result = await run();
    expect(result).toEqual({
      ...proof,
      gitIdentity: await expectedKey(),
      kind: 'preview',
      hasMore: false,
      rows: [
        {
          number: 8,
          title: 'Title',
          url: later.url,
          headSha: checks.headSha,
          author: 'alice',
          isDraft: false,
          updatedAt: Date.parse(later.updatedAt),
          ci: { state: 'unconfirmed' },
        },
        expect.objectContaining({
          number: 7,
          author: null,
          ci: { state: 'unconfirmed' },
        }),
        expect.objectContaining({
          number: 9,
          ci: { state: 'confirmed', value: 'none' },
        }),
      ],
    });
    expect(gh).toHaveBeenCalledTimes(1);
    const [args, options] = gh.mock.calls[0]!;
    expect(args.slice(0, 5)).toEqual([
      'api',
      'graphql',
      '--hostname',
      'github.com',
      '-f',
    ]);
    expect(args[5]).toContain('pullRequests(first:30,states:[OPEN]');
    expect(args[5]).not.toMatch(/CheckRun |StatusContext |test-only/);
    expect(options.env.GH_TOKEN).toBe('test-only');
  });
  it('validates empty and truncated windows', async () => {
    gh.mockResolvedValueOnce(list([])).mockResolvedValueOnce(
      list(
        Array.from({ length: 30 }, (_, i) => row(null, i + 1)),
        31,
      ),
    );
    expect(await run()).toEqual({
      ...proof,
      gitIdentity: await expectedKey(),
      kind: 'preview',
      hasMore: false,
      rows: [],
    });
    expect(await run()).toMatchObject({ kind: 'preview', hasMore: true });
  });
  it.each([
    { ...preview, limit: 30 },
    { ...preview, query: 'x' },
    { ...preview, auth: { mode: 'local_gh' } },
    { ...preview, auth: { ...preview.auth, host: 'example.com' } },
    { ...preview, protocolVersion: 2 },
    { ...checks, number: '7' },
    { ...checks, headSha: 'abc' },
    { ...checks, repositoryName: 'bad name' },
    { ...checks, cursor: 'next' },
  ])('rejects unsupported input before gh %#', async (input) => {
    expect(await run(input)).toEqual(unavailable);
    expect(gh).not.toHaveBeenCalled();
  });
  it('reports a different repository already selected before dispatch', async () => {
    expect(await run({ ...checks, repositoryName: 'other/repo' })).toEqual(
      scopeChanged,
    );
    expect(gh).not.toHaveBeenCalled();
  });
  it.each(['PRIVATE', 'INTERNAL'])(
    'reports a confirmed %s repository without returning its data',
    async (visibility) => {
      gh.mockResolvedValueOnce(
        response({
          visibility,
          pullRequests: {
            totalCount: 0,
            nodes: [],
            pageInfo: { hasNextPage: false },
          },
        }),
      );
      expect(await run()).toEqual(scopeChanged);
    },
  );
  it.each([
    list([row(null)], 2),
    list([row(null), row(null)]),
    list([{ ...row(null), url: 'https://example.com/' }]),
    list([row({ totalCount: 0 })]),
    list([row({ ...empty, totalCount: 1 })]),
    list([null]),
    response({}),
    response({ visibility: 'UNKNOWN' }),
    response({ visibility: 'PRIVATE' }, { errors: [{ message: 'partial' }] }),
    response({ id: '', visibility: 'PRIVATE' }),
    response(
      {
        pullRequests: {
          totalCount: 0,
          nodes: [],
          pageInfo: { hasNextPage: false },
        },
      },
      { errors: [{ message: 'denied' }] },
    ),
  ])(
    'never converts malformed responses to empty or partial rows %#',
    async (reply) => {
      gh.mockResolvedValueOnce(reply);
      expect(await run()).toEqual(unavailable);
    },
  );
  it('aggregates only after all 102 entries, including the later rerun and a status', async () => {
    const { first, last } = pages();
    gh.mockResolvedValueOnce(
      response({ pullRequest: row(first) }),
    ).mockResolvedValueOnce(response({ pullRequest: row(last) }));
    expect(await run(checks)).toEqual({
      ...proof,
      gitIdentity: await expectedKey(),
      kind: 'previewChecks',
      number: 7,
      headSha: checks.headSha,
      ci: { state: 'confirmed', value: 'passing' },
    });
    expect(gh).toHaveBeenCalledTimes(2);
    expect(gh.mock.calls[0]![0][5]).toContain('pullRequest(number:7)');
    expect(gh.mock.calls[1]![0][5]).toContain('after:"next"');
  });
  it.each([
    ['checkRunCountsByState', 'ERROR', 0],
    ['checkRunCountsByState', 'EXPECTED', 1],
    ['checkRunCountsByState', 'REQUESTED', 0],
    ['statusContextCountsByState', 'QUEUED', 0],
    ['statusContextCountsByState', 'SKIPPED', 1],
    ['statusContextCountsByState', 'UNKNOWN', 0],
  ] as const)('rejects %s with %s count %i', async (field, state, count) => {
    const counts = { ...empty, totalCount: count, [field]: [{ state, count }] };
    gh.mockResolvedValueOnce(list([row(counts)]));
    expect(await run()).toEqual(unavailable);
  });
  it('keeps a null statusCheckRollup unconfirmed in summary and incomplete on repeated detail reads', async () => {
    gh.mockResolvedValue(list([row(null)]));
    expect(await run()).toMatchObject({
      rows: [{ ci: { state: 'unconfirmed' } }],
    });
    gh.mockResolvedValue(response({ pullRequest: row(null) }));
    expect(await run(checks)).toEqual(incomplete);
    expect(await run(checks)).toEqual(incomplete);
    expect(gh).toHaveBeenCalledTimes(3);
  });
  it('accepts valid zero counts in both histograms', async () => {
    const counts = {
      totalCount: 0,
      checkRunCountsByState: [{ state: 'COMPLETED', count: 0 }],
      statusContextCountsByState: [{ state: 'EXPECTED', count: 0 }],
    };
    gh.mockResolvedValueOnce(list([row(counts)]));
    expect(await run()).toMatchObject({
      rows: [{ ci: { state: 'confirmed', value: 'none' } }],
    });
  });
  it.each(['total', 'runs', 'statuses', 'rebuild', 'missing'])(
    'returns no verdict for inconsistent %s',
    async (change) => {
      const { first, last } = pages();
      if (change === 'total') {
        last.totalCount++;
        last.checkRunCountsByState[0]!.count++;
        last.nodes.push({ ...last.nodes[0]!, id: 'added' });
      }
      if (change === 'runs') last.checkRunCountsByState[0]!.state = 'SKIPPED';
      if (change === 'statuses')
        last.statusContextCountsByState[0]!.state = 'ERROR';
      if (change === 'rebuild') last.nodes[1]!.state = 'ERROR';
      gh.mockResolvedValueOnce(
        response({ pullRequest: row(first) }),
      ).mockResolvedValueOnce(
        response({ pullRequest: row(change === 'missing' ? null : last) }),
      );
      expect(await run(checks)).toEqual(incomplete);
    },
  );
  it.each([
    'duplicate',
    'short',
    'short-and-drifted',
    'extra',
    'cursor',
    'head',
    'closed',
    'oid',
    'number',
    'malformed',
    'contradictory',
  ])('fails closed on invalid final page: %s', async (change) => {
    const { first, last } = pages();
    if (change === 'duplicate') last.nodes[0]!.id = '0';
    if (change === 'short' || change === 'short-and-drifted') last.nodes.pop();
    if (change === 'short-and-drifted')
      last.checkRunCountsByState[0]!.state = 'SKIPPED';
    if (change === 'extra') last.nodes.push({ ...last.nodes[0]!, id: 'extra' });
    if (change === 'cursor') {
      last.nodes.pop();
      last.pageInfo = { hasNextPage: true, endCursor: 'next' };
    }
    if (change === 'malformed') last.totalCount++;
    if (change === 'contradictory') {
      Object.assign(last.nodes[0]!, { status: 'IN_PROGRESS' });
    }
    const pr = row(last);
    if (change === 'head') pr.headRefOid = 'b'.repeat(40);
    if (change === 'closed') pr.state = 'CLOSED';
    if (change === 'oid') pr.commits.nodes[0]!.commit.oid = 'b'.repeat(40);
    if (change === 'number') pr.number++;
    gh.mockResolvedValueOnce(
      response({ pullRequest: row(first) }),
    ).mockResolvedValueOnce(response({ pullRequest: pr }));
    expect(await run(checks)).toEqual(unavailable);
    expect(gh).toHaveBeenCalledTimes(2);
  });
  it.each([
    { id: 'other' },
    { visibility: 'PRIVATE' },
    { nameWithOwner: 'Org/Other' },
  ])('reports a scope change even on the final page %#', async (change) => {
    const { first, last } = pages();
    gh.mockResolvedValueOnce(
      response({ pullRequest: row(first) }),
    ).mockResolvedValueOnce(response({ pullRequest: row(last), ...change }));
    expect(await run(checks)).toEqual(scopeChanged);
    expect(gh).toHaveBeenCalledTimes(2);
  });
  it.each(['preview', 'previewChecks'])(
    'only retains a timed out detail request: %s',
    async (operation) => {
      const controller = new AbortController();
      const timeout = vi
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(controller.signal);
      try {
        gh.mockImplementationOnce(() => {
          controller.abort();
          throw Object.assign(new Error(), { name: 'AbortError' });
        });
        const detail = operation === 'previewChecks';
        expect(await run(detail ? checks : preview)).toEqual(
          detail ? incomplete : unavailable,
        );
        expect(gh).toHaveBeenCalledTimes(1);
        expect(gh.mock.calls[0]![1].signal).toBe(controller.signal);
      } finally {
        timeout.mockRestore();
      }
    },
  );
  it('does not trust a process error mentioning a timeout', async () => {
    gh.mockRejectedValueOnce(new Error('timeout: test-only'));
    expect(await run(checks)).toEqual(unavailable);
  });
  it('charges all pages to one monotonic deadline', async () => {
    const { first } = pages();
    let t = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => t);
    try {
      gh.mockImplementationOnce(() => {
        t = 10001;
        return response({ pullRequest: row(first) });
      });
      expect(await run(checks)).toEqual({
        ...incomplete,
        gitIdentity: await expectedKey(),
      });
      expect(gh).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });
  it.each(['incomplete', 'failed'])(
    'reports a changed remote even on %s detail',
    async (outcome) => {
      gh.mockImplementationOnce(() => {
        git('remote', 'set-url', 'origin', 'https://github.com/org/else.git');
        if (outcome === 'failed') throw new Error('gh failed');
        return response({ pullRequest: row(null) });
      });
      try {
        expect(await run(checks)).toEqual(scopeChanged);
      } finally {
        git('remote', 'set-url', 'origin', 'https://github.com/org/repo.git');
      }
    },
  );
  it('rechecks the remote before permitting a confirmed detail verdict', async () => {
    const { first, last } = pages();
    gh.mockImplementationOnce(() => {
      git('remote', 'set-url', 'origin', 'https://github.com/org/else.git');
      return response({ pullRequest: row(first) });
    }).mockResolvedValueOnce(response({ pullRequest: row(last) }));
    try {
      expect(await run(checks)).toEqual(scopeChanged);
      expect(gh).toHaveBeenCalledTimes(2);
    } finally {
      git('remote', 'set-url', 'origin', 'https://github.com/org/repo.git');
    }
  });
});
