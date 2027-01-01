/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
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
import {
  parseGhPrList,
  resolveGhBinary,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { workspaceFileDirectories } from './managed-workspace-files.js';
import { runManagedWorkspaceGitHub } from './managed-workspace-github.js';
import { runManagedRuntimeBootstrap } from './managed-runtime-bootstrap.js';
import { fetchManagedGitHubGraphQL } from './managed-workspace-github-preview.js';

vi.mock('./routes/workspace-github-prs.js', () => {
  throw new Error('Verified reads must not load HTTP routes');
});
vi.mock('./server/pr-watch-observation.js', () => {
  throw new Error('Host selection must not load PR watch observation');
});

const ghState = vi.hoisted(() => ({
  fn: vi.fn(),
  realGhPath: null as string | null,
}));
const gh = ghState.fn;
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const nodePath = await import('node:path');
  const { promisify } = await import('node:util');
  const execFile = original.execFile.bind(null);
  Object.defineProperty(execFile, promisify.custom, {
    value: (file: string, args: string[], options: object) => {
      const base = nodePath.basename(file).toLowerCase();
      return file !== ghState.realGhPath &&
        (file === 'gh' || base === 'gh' || base === 'gh.exe')
        ? ghState.fn(args, options)
        : promisify(original.execFile)(file, args, options);
    },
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
    ghState.realGhPath = null;
  });
  afterAll(() => rmSync(root, { force: true, recursive: true }));

  describe('listVerified', () => {
    const request = { ...preview, operation: 'listVerified' };

    it.skipIf(process.platform === 'win32')(
      'resolves gh from HOME/.local/bin when PATH lacks gh',
      async () => {
        const sandbox = mkdtempSync(path.join(os.tmpdir(), 'gh-fallback-'));
        const shQuote = (value: string) =>
          "'" + value.replaceAll("'", "'\\''") + "'";
        try {
          const emptyBin = path.join(sandbox, 'empty-bin');
          const home = path.join(sandbox, 'home');
          const localBin = path.join(home, '.local', 'bin');
          mkdirSync(emptyBin);
          mkdirSync(localBin, { recursive: true });
          const payload = path.join(sandbox, 'payload.json');
          writeFileSync(payload, list([]).stdout, 'utf8');
          const script = path.join(localBin, 'gh');
          writeFileSync(
            script,
            `#!/bin/sh\n[ "$GH_TOKEN" = "fallback-token" ] || exit 3\n[ "$GH_PROMPT_DISABLED" = "1" ] || exit 4\nexec ${shQuote(process.execPath)} -e 'process.stdout.write(require("node:fs").readFileSync(process.argv[1],"utf8"))' ${shQuote(payload)}\n`,
          );
          chmodSync(script, 0o755);
          const env = {
            PATH: emptyBin,
            HOME: home,
            GH_TOKEN: 'fallback-token',
          } as NodeJS.ProcessEnv;
          ghState.realGhPath = script;
          const result = await fetchManagedGitHubGraphQL(
            request,
            'github.com/org/repo',
            root,
            env,
          );
          expect(result).toMatchObject({
            kind: 'ok',
            repositoryId: 'R',
            repositoryName: 'Org/Repo',
            pullRequests: [],
            limit: 30,
            truncated: false,
          });

          expect(resolveGhBinary(env, root)).toBe(script);
          writeFileSync(script, '#!/bin/sh\nexit 9\n');
          chmodSync(script, 0o755);
          await expect(
            fetchManagedGitHubGraphQL(
              request,
              'github.com/org/repo',
              root,
              env,
            ),
          ).rejects.toMatchObject({ code: 9 });

          ghState.realGhPath = null;
          gh.mockResolvedValueOnce(list([]));
          expect(
            await fetchManagedGitHubGraphQL(
              request,
              'github.com/org/repo',
              root,
              env,
            ),
          ).toMatchObject({ kind: 'ok', pullRequests: [] });
          expect(gh).toHaveBeenCalledTimes(1);
        } finally {
          ghState.realGhPath = null;
          rmSync(sandbox, { recursive: true, force: true });
        }
      },
    );
    const failed = { protocolVersion: 1, kind: 'listUnavailable' };
    const page = {
      ...empty,
      nodes: [],
      pageInfo: { hasNextPage: false, endCursor: null },
    };
    function full(contexts: unknown = page, n = 7) {
      return {
        ...row(contexts, n),
        headRefName: 'feature',
        baseRefName: 'main',
        mergeable: 'UNKNOWN',
        reviewDecision: null,
      };
    }
    it.each([true, false])(
      'advertises cache only with packaged identity: %s',
      async (enabled) => {
        vi.stubGlobal('__QWEN_GITHUB_IDENTITY_WORKER__', enabled);
        const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        try {
          await runManagedRuntimeBootstrap(true);
          const { capabilities } = JSON.parse(String(write.mock.calls[0]![0]));
          expect(capabilities.workspaceGitHubListIdentity).toBe(
            enabled ? 1 : undefined,
          );
          expect(capabilities.workspaceGitHubListCache).toBe(
            enabled ? 1 : undefined,
          );
        } finally {
          write.mockRestore();
          vi.unstubAllGlobals();
        }
      },
    );
    it.each(['PUBLIC', 'PRIVATE', 'INTERNAL'])(
      'proves even empty %s lists in one call',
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
        expect(await run(request)).toEqual({
          ...proof,
          visibility,
          kind: 'ok',
          gitIdentity: await expectedKey(),
          pullRequests: [],
          limit: 30,
          truncated: false,
        });
        expect(gh).toHaveBeenCalledTimes(1);
        const query = gh.mock.calls[0]![0][5];
        expect(query).toContain(
          'id nameWithOwner visibility pullRequests(first:30,states:[OPEN],orderBy:{field:CREATED_AT,direction:DESC})',
        );
        expect(query).toContain(
          'headRefName baseRefName mergeable reviewDecision',
        );
        expect(query).toContain('contexts(first:100, after:null)');
      },
    );
    it('retains legacy truncation at exactly 30', async () => {
      gh.mockResolvedValueOnce(
        list(Array.from({ length: 30 }, (_, i) => full(page, i + 1))),
      );
      expect(await run(request)).toMatchObject({
        kind: 'ok',
        limit: 30,
        truncated: true,
      });
    });
    it.each(['SUCCESS', 'CANCELLED'])(
      'maps all columns through core after %s rerun',
      async (conclusion) => {
        const { first, last } = pages();
        first.checkRunCountsByState[1]!.state = conclusion;
        last.checkRunCountsByState[0]!.state = conclusion;
        Object.assign(last.nodes[0]!, { conclusion });
        const a = full(first);
        const b = {
          ...full(page, 8),
          author: { login: 'alice' },
          updatedAt: '2026-12-27T00:00:01.999Z',
          mergeable: 'CONFLICTING',
          reviewDecision: 'CHANGES_REQUESTED',
          isDraft: true,
        };
        gh.mockResolvedValueOnce(list([a, b])).mockResolvedValueOnce(
          response({ pullRequest: row(last) }),
        );
        const expected = parseGhPrList(
          JSON.stringify([
            {
              ...a,
              statusCheckRollup: [...first.nodes, ...last.nodes].map(
                (item) => ({ ...item, workflowName: 'CI' }),
              ),
            },
            { ...b, statusCheckRollup: [] },
          ]),
        );
        expect(expected.map((p) => p.checks)).toEqual([
          'none',
          conclusion === 'SUCCESS' ? 'passing' : 'failing',
        ]);
        expect(await run(request)).toEqual({
          ...proof,
          kind: 'ok',
          gitIdentity: await expectedKey(),
          pullRequests: expected,
          limit: 30,
          truncated: false,
        });
        expect(gh).toHaveBeenCalledTimes(2);
        expect(gh.mock.calls[1]![0][5]).toContain('after:"next"');
      },
    );
    it.each([
      { limit: 30 },
      { state: 'open' },
      { auth: { mode: 'local_gh' } },
      { auth: { ...preview.auth, host: 'enterprise.example' } },
      { auth: { ...preview.auth, other: true } },
      { protocolVersion: 2 },
    ])('rejects unsupported request %#', async (override) => {
      expect(await run({ ...request, ...override })).toEqual(failed);
      expect(gh).not.toHaveBeenCalled();
    });
    async function provenFailure() {
      return { ...proof, ...failed, gitIdentity: await expectedKey() };
    }
    it('maps explicit null to none but requires the rollup field and matching commit', async () => {
      const absent = full(null);
      Reflect.deleteProperty(
        absent.commits.nodes[0]!.commit,
        'statusCheckRollup',
      );
      const mismatch = full(null);
      mismatch.commits.nodes[0]!.commit.oid = 'b'.repeat(40);
      gh.mockResolvedValueOnce(list([full(null)]))
        .mockResolvedValueOnce(list([absent]))
        .mockResolvedValueOnce(list([mismatch]));
      expect(await run(request)).toMatchObject({
        kind: 'ok',
        pullRequests: [{ checks: 'none' }],
      });
      expect(await run(request)).toEqual(await provenFailure());
      expect(await run(request)).toEqual(await provenFailure());
    });
    it.each(['PUBLIC', 'PRIVATE', 'INTERNAL'])(
      'preserves %s proof on continuation timeout or error',
      async (visibility) => {
        const { first } = pages();
        const initial = response({
          visibility,
          id: 'R2',
          pullRequests: {
            nodes: [full(first)],
            totalCount: 1,
            pageInfo: { hasNextPage: false },
          },
        });
        const controller = new AbortController();
        const timeout = vi
          .spyOn(AbortSignal, 'timeout')
          .mockReturnValue(controller.signal);
        try {
          gh.mockResolvedValueOnce(initial)
            .mockRejectedValueOnce(new Error('denied'))
            .mockResolvedValueOnce(initial)
            .mockImplementationOnce(() => {
              controller.abort(new DOMException('deadline', 'TimeoutError'));
              throw Object.assign(new Error(), { name: 'AbortError' });
            });
          const expected = {
            ...(await provenFailure()),
            visibility,
            repositoryId: 'R2',
          };
          expect(await run(request)).toEqual(expected);
          expect(await run(request)).toEqual({
            ...expected,
            kind: visibility === 'PUBLIC' ? 'listTimeout' : 'listUnavailable',
          });
          expect(gh).toHaveBeenCalledTimes(4);
        } finally {
          timeout.mockRestore();
        }
      },
    );
    it.each([
      response({}),
      list([full(), null]),
      list([full(), full()]),
      list([full(empty)]),
      list([row(page)]),
      list([{ ...full(), mergeable: 'YES' }]),
      list([{ ...full(), url: 'https://github.com/org/else/pull/7' }]),
      list([full()], 2),
    ])(
      'never drops malformed rows or admits summary data %#',
      async (reply) => {
        gh.mockResolvedValueOnce(reply);
        expect(await run(request)).toEqual(await provenFailure());
      },
    );
    it('rejects a malformed later row before requesting any continuation', async () => {
      gh.mockResolvedValueOnce(list([full(pages().first), full(empty, 8)]));
      expect(await run(request)).toEqual(await provenFailure());
      expect(gh).toHaveBeenCalledTimes(1);
    });
    it('rejects session scope before gh', async () => {
      expect(
        await runManagedWorkspaceGitHub(root, '.', request, identity, {
          sessionId: 'session',
          contextDigest: 'a'.repeat(64),
          worktreeId: 'tree',
          worktreeRevision: 1,
          cwdRelative: '.',
          worktreeRootIdentity: identity,
        }),
      ).toEqual(failed);
      expect(gh).not.toHaveBeenCalled();
    });
    it.each(['id', 'visibility', 'commit', 'duplicate', 'missing'])(
      'rejects changed page %s',
      async (change) => {
        const { first, last } = pages();
        if (change === 'duplicate') last.nodes[0]!.id = '0';
        const pr = row(change === 'missing' ? null : last);
        if (change === 'commit')
          pr.headRefOid = pr.commits.nodes[0]!.commit.oid = 'b'.repeat(40);
        gh.mockResolvedValueOnce(list([full(first)])).mockResolvedValueOnce(
          response({
            pullRequest: pr,
            ...(change === 'id'
              ? { id: 'R2' }
              : change === 'visibility'
                ? { visibility: 'PRIVATE' }
                : {}),
          }),
        );
        expect(await run(request)).toEqual({
          ...(await provenFailure()),
          repositoryId: change === 'id' ? 'R2' : 'R',
          visibility: change === 'visibility' ? 'PRIVATE' : 'PUBLIC',
        });
      },
    );
    it('does not misclassify subprocess failure, cancellation or exhausted budget as query timeout', async () => {
      gh.mockRejectedValueOnce(new Error('timeout')).mockRejectedValueOnce(
        Object.assign(new Error(), { name: 'AbortError' }),
      );
      expect(await run(request)).toEqual(failed);
      expect(await run(request)).toEqual(failed);
      let t = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => t);
      try {
        gh.mockImplementationOnce(() => {
          t = 10001;
          return list([full(pages().first)]);
        });
        expect(await run(request)).toEqual(await provenFailure());
        expect(gh).toHaveBeenCalledTimes(3);
      } finally {
        clock.mockRestore();
      }
    });
    it.each(['ok', 'timeout', 'changed', 'changedTimeout'])(
      'rechecks identity on %s',
      async (mode) => {
        const controller = new AbortController();
        const timeout = vi
          .spyOn(AbortSignal, 'timeout')
          .mockReturnValue(controller.signal);
        const gitIdentity = await expectedKey();
        try {
          gh.mockImplementationOnce(() => {
            if (mode.startsWith('changed'))
              git(
                'remote',
                'set-url',
                'origin',
                'https://github.com/org/else.git',
              );
            if (mode.toLowerCase().includes('timeout')) {
              controller.abort(new DOMException('deadline', 'TimeoutError'));
              throw Object.assign(new Error(), { name: 'AbortError' });
            }
            return list([]);
          });
          const result = await run(request);
          if (mode === 'ok')
            expect(result).toMatchObject({ kind: 'ok', gitIdentity });
          else
            expect(result).toEqual(
              mode === 'timeout'
                ? { protocolVersion: 1, kind: 'listTimeout', gitIdentity }
                : failed,
            );
        } finally {
          timeout.mockRestore();
          git('remote', 'set-url', 'origin', 'https://github.com/org/repo.git');
        }
      },
    );
  });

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
  it('reports a scope change when summary repository name differs from the remote', async () => {
    gh.mockResolvedValueOnce(
      response({
        nameWithOwner: 'Org/Other',
        pullRequests: {
          totalCount: 0,
          nodes: [],
          pageInfo: { hasNextPage: false },
        },
      }),
    );
    expect(await run()).toEqual(scopeChanged);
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
  it('reports a scope change when first-page nameWithOwner differs from request repositoryName only in case', async () => {
    const { first } = pages();
    gh.mockResolvedValueOnce(response({ pullRequest: row(first) }));
    expect(await run({ ...checks, repositoryName: 'org/repo' })).toEqual(
      scopeChanged,
    );
    expect(gh).toHaveBeenCalledTimes(1);
  });
  it.each([
    { id: 'other' },
    { visibility: 'PRIVATE' },
    { nameWithOwner: 'Org/Other' },
    { nameWithOwner: 'org/repo' },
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
