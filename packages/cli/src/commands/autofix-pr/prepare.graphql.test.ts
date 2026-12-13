/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The batched prepare query: one GraphQL call instead of three sequential
// `gh` reads, the fields it must select, and how a GraphQL failure reaches
// the user. Split out of `prepare.test.ts` so neither crosses the size gate.

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll,
  vi,
} from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  gh: vi.fn((..._args: string[]): string => ''),
  matched: vi.fn((_owner: string, _remoteV: string): string[] | null => [
    'origin',
  ]),
  stdout: vi.fn((_line: string) => {}),
}));

vi.mock('../review/lib/gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review/lib/gh.js')>()),
  gh: mocks.gh,
  ensureLocalAuth: () => {},
}));

vi.mock(
  '@qwen-code/serve/support/commands/review/lib/remote-match.js',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('@qwen-code/serve/support/commands/review/lib/remote-match.js')
      >();
    return {
      ...original,
      matchRemotes: (
        remoteV: string,
        input: Parameters<typeof original.matchRemotes>[1],
      ) => {
        const steered = mocks.matched(input.owner, remoteV);
        return steered === null
          ? original.matchRemotes(remoteV, input)
          : { matched: steered };
      },
    };
  },
);

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLineSafe: () => {},
}));

import { REVIEW_IDENTITY_ENV } from '../review/lib/gh.js';
import { eligibilityError, runPrepare, type PrView } from './prepare.js';
import { autofixPrPaths } from './state.js';

function prView(overrides: Partial<PrView> = {}): PrView {
  return {
    number: 7,
    state: 'OPEN',
    url: 'https://github.com/o/r/pull/7',
    isDraft: false,
    headRefName: 'feat',
    headRefOid: 'x',
    baseRefName: 'main',
    isCrossRepository: false,
    maintainerCanModify: false,
    headRepository: { name: 'r' },
    headRepositoryOwner: { login: 'o' },
    author: { login: 'me' },
    ...overrides,
  };
}

const writable = {
  viewerPermission: 'WRITE',
  defaultBranchRef: { name: 'main' },
};

const isGraphql = (args: string[]) =>
  args[0] === 'api' && args[1] === 'graphql';

const graphqlPrepare = (
  pr: PrView | null,
  repo: {
    viewerPermission: string | null;
    defaultBranchRef: { name: string } | null;
  } = writable,
  viewer = 'me',
) =>
  JSON.stringify({
    data: {
      viewer: { login: viewer },
      repository: {
        viewerPermission: repo.viewerPermission,
        defaultBranchRef: repo.defaultBranchRef,
        pullRequest: pr,
      },
    },
  });

/** The `query=` argument of the last GraphQL call. */
const lastQuery = () =>
  mocks.gh.mock.calls
    .filter((c) => isGraphql(c))
    .at(-1)!
    .find((a) => a.startsWith('query=')) ?? '';

describe('batched GraphQL prepare queries (real git)', () => {
  let dir: string;
  let clone: string;
  let headSha: string;
  let savedCwd: string;
  let savedSession: string | undefined;
  let savedHost: string | undefined;
  let savedServe: string | undefined;
  let savedIdentity: string | undefined;

  const gitHome = mkdtempSync(join(tmpdir(), 'autofix-gql-git-'));
  const gitConfig = join(gitHome, 'config');
  writeFileSync(gitConfig, '[user]\n\tname = t\n\temail = t@example.com\n');
  afterAll(() => rmSync(gitHome, { recursive: true, force: true }));
  const run = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfig },
    }).trim();
  const lastReport = () =>
    JSON.parse(mocks.stdout.mock.calls.at(-1)![0]) as Record<string, unknown>;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-graphql-')));
    const src = join(dir, 'src');
    run(dir, 'init', '-q', '-b', 'main', src);
    run(src, 'config', 'user.email', 't@example.com');
    run(src, 'config', 'user.name', 't');
    run(src, 'commit', '-q', '--allow-empty', '-m', 'base');
    run(src, 'checkout', '-q', '-b', 'feat');
    run(src, 'commit', '-q', '--allow-empty', '-m', 'feature');
    headSha = run(src, 'rev-parse', 'HEAD');
    const bare = join(dir, 'bare.git');
    run(dir, 'clone', '-q', '--bare', src, bare);
    run(bare, 'update-ref', 'refs/pull/7/head', headSha);
    clone = join(dir, 'clone');
    run(dir, 'clone', '-q', bare, clone);

    mocks.gh.mockReset();
    mocks.gh.mockImplementation((...args: string[]) => {
      if (isGraphql(args))
        return graphqlPrepare(prView({ headRefOid: headSha }));
      if (args[0] === 'config') return 'https';
      throw new Error(`unexpected gh ${args.join(' ')}`);
    });
    mocks.matched.mockImplementation((_owner, remoteV) =>
      !remoteV.includes('\n') && remoteV.includes('github.com')
        ? null
        : ['origin'],
    );
    mocks.stdout.mockClear();
    savedCwd = process.cwd();
    savedSession = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_SESSION_ID'] = 'session-a';
    savedHost = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    savedServe = process.env['QWEN_CODE_SERVE'];
    delete process.env['QWEN_CODE_SERVE'];
    savedIdentity = process.env[REVIEW_IDENTITY_ENV];
    delete process.env[REVIEW_IDENTITY_ENV];
    process.chdir(clone);
  });

  afterEach(() => {
    process.chdir(savedCwd);
    if (savedSession === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
    else process.env['QWEN_CODE_SESSION_ID'] = savedSession;
    if (savedHost === undefined) delete process.env['GH_HOST'];
    else process.env['GH_HOST'] = savedHost;
    if (savedServe === undefined) delete process.env['QWEN_CODE_SERVE'];
    else process.env['QWEN_CODE_SERVE'] = savedServe;
    if (savedIdentity === undefined) delete process.env[REVIEW_IDENTITY_ENV];
    else process.env[REVIEW_IDENTITY_ENV] = savedIdentity;
    rmSync(dir, { recursive: true, force: true });
  });

  it('completes fresh worktree prepare for the viewer own PR with a single gh GraphQL call', () => {
    mocks.gh.mockClear();
    runPrepare({ pr: 7, repo: 'o/r' });
    expect(mocks.gh).toHaveBeenCalledTimes(1);
    expect(mocks.gh.mock.calls[0]?.slice(0, 2)).toEqual(['api', 'graphql']);
    expect(lastReport()).toMatchObject({
      viewer: 'me',
      prAuthor: 'me',
      authorCanPush: true,
    });
  });

  it('completes in-place prepare for the viewer own PR with a single gh GraphQL call', () => {
    mocks.gh.mockClear();
    runPrepare({ pr: 7, repo: 'o/r', inPlace: true });
    expect(mocks.gh).toHaveBeenCalledTimes(1);
    expect(mocks.gh.mock.calls[0]?.slice(0, 2)).toEqual(['api', 'graphql']);
    expect(lastReport()).toMatchObject({
      inPlace: true,
      viewer: 'me',
      authorCanPush: true,
    });
  });

  it('skips REST collaborator permission lookup when author matches viewer case-insensitively', () => {
    mocks.gh.mockClear();
    mocks.gh.mockImplementation((...args: string[]) => {
      if (isGraphql(args)) {
        return graphqlPrepare(
          prView({ headRefOid: headSha, author: { login: 'ME' } }),
          writable,
          'me',
        );
      }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    });
    runPrepare({ pr: 7, repo: 'o/r' });
    expect(mocks.gh).toHaveBeenCalledTimes(1);
    expect(lastReport()).toMatchObject({ authorCanPush: true });
  });

  it('honors REVIEW_IDENTITY_ENV and omits viewer from the GraphQL query', () => {
    process.env[REVIEW_IDENTITY_ENV] = 'ci-reviewer';
    mocks.gh.mockClear();
    mocks.gh.mockImplementation((...args: string[]) => {
      if (isGraphql(args)) {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        expect(query).not.toContain('viewer {');
        return JSON.stringify({
          data: {
            repository: {
              viewerPermission: writable.viewerPermission,
              defaultBranchRef: writable.defaultBranchRef,
              pullRequest: prView({
                headRefOid: headSha,
                author: { login: 'ci-reviewer' },
              }),
            },
          },
        });
      }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    });
    runPrepare({ pr: 7, repo: 'o/r' });
    expect(mocks.gh).toHaveBeenCalledTimes(1);
    expect(lastReport()).toMatchObject({
      viewer: 'ci-reviewer',
      authorCanPush: true,
    });
  });

  it('fails closed on GraphQL errors or missing pullRequest without writing state', () => {
    mocks.gh.mockImplementation(() =>
      JSON.stringify({
        data: { repository: null },
        errors: [{ message: 'Could not resolve to a Repository' }],
      }),
    );
    expect(() => runPrepare({ pr: 7, repo: 'o/r' })).toThrow(
      /Could not resolve to a Repository/,
    );
    expect(existsSync(autofixPrPaths(clone, 7).statePath)).toBe(false);

    mocks.gh.mockImplementation(() => graphqlPrepare(null));
    expect(() => runPrepare({ pr: 7, repo: 'o/r' })).toThrow(
      /PR #7 was not found/,
    );
    expect(existsSync(autofixPrPaths(clone, 7).statePath)).toBe(false);
  });

  it('selects every field the full prepare reads, and the head fields a resume reads', () => {
    runPrepare({ pr: 7, repo: 'o/r' });
    const full = lastQuery();
    for (const field of [
      'viewer { login }',
      'viewerPermission',
      'defaultBranchRef',
      'number',
      'state',
      'url',
      'isDraft',
      'headRefName',
      'headRefOid',
      'baseRefName',
      'isCrossRepository',
      'maintainerCanModify',
      'author',
    ]) {
      expect(full).toContain(field);
    }
    // `headRepository` is a prefix of `headRepositoryOwner`, so a substring
    // loop cannot see the first one being dropped. Match the selections.
    expect(full).toMatch(/headRepository\s*\{/);
    expect(full).toMatch(/headRepositoryOwner\s*\{/);

    // A resume of the same watch asks only for what it re-checks.
    mocks.gh.mockClear();
    runPrepare({ pr: 7, repo: 'o/r' });
    const narrow = lastQuery();
    for (const field of ['headRefOid', 'author']) {
      expect(narrow).toContain(field);
    }
    expect(narrow).toMatch(/headRepository\s*\{/);
    expect(narrow).toMatch(/headRepositoryOwner\s*\{/);
    expect(narrow).not.toContain('viewerPermission');
    expect(narrow).not.toContain('defaultBranchRef');
  });

  it('reports the GitHub reason when gh prints the errors envelope and exits non-zero', () => {
    // Real `gh api graphql` prints the envelope on stdout and exits 1, so
    // execFileSync throws before any JSON.parse of a successful result.
    mocks.gh.mockImplementation(() => {
      throw Object.assign(new Error('Command failed: gh api graphql'), {
        stdout: JSON.stringify({
          errors: [
            { message: "Field 'nope' doesn't exist on type 'Repository'" },
          ],
        }),
        stderr: "gh: Field 'nope' doesn't exist on type 'Repository'",
      });
    });
    expect(() => runPrepare({ pr: 7, repo: 'o/r' })).toThrow(
      /GitHub GraphQL error for o\/r#7: Field 'nope' doesn't exist on type 'Repository'/,
    );
    expect(existsSync(autofixPrPaths(clone, 7).statePath)).toBe(false);
  });

  it('keeps the original failure when a non-zero exit carries no errors envelope', () => {
    mocks.gh.mockImplementation(() => {
      throw Object.assign(new Error('Command failed: gh api graphql'), {
        stdout: '',
        stderr: 'gh: API rate limit exceeded (HTTP 403)',
      });
    });
    expect(() => runPrepare({ pr: 7, repo: 'o/r' })).toThrow(
      /Command failed: gh api graphql/,
    );
  });
});

describe('eligibilityError identity casing', () => {
  it('accepts the viewer own fork when GitHub reports the login in another case', () => {
    // `authorCanPush` folds case; the check that runs first must fold it too,
    // or a READ-only token refuses the viewer's own fork as "no maintainer edits".
    expect(
      eligibilityError(
        prView({
          isCrossRepository: true,
          maintainerCanModify: false,
          headRepositoryOwner: { login: 'ME' },
        }),
        { viewerPermission: 'READ', defaultBranchRef: { name: 'main' } },
        'me',
      ),
    ).toBeNull();
  });
});
