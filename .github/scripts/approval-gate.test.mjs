import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CONTEXT,
  MAX_COMPARE_DIFF_FILES,
  SIGNAL_WORKFLOW,
  approvers,
  canonicalDiffHash,
  changesSignal,
  defaultGh,
  evaluate,
  isExcludedBot,
  needsMaintainer,
  needsManagedSchemaOwner,
  parseSignalTitle,
  preservedApprovalReviews,
  readPermission,
  resolvePrNumber,
  runGate,
  runMergeGroup,
  staleApprovalReviews,
} from './approval-gate.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HEAD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OLD = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const QUEUE_SHA = 'cccccccccccccccccccccccccccccccccccccccc';

const review = (login, state, commitId = HEAD, type = 'User') => ({
  user: { login, type },
  state,
  commit_id: commitId,
});

function extractFoldedScalar(yaml, keyRegex) {
  const lines = yaml.split('\n');
  const matches = lines
    .map((line, index) => (keyRegex.test(line) ? index : -1))
    .filter((index) => index !== -1);
  assert.equal(
    matches.length,
    1,
    `expected unique folded scalar matching ${keyRegex}, found ${matches.length}`,
  );
  const start = matches[0];
  const keyIndent = lines[start].match(/^ */)[0].length;
  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') break;
    const indent = line.match(/^ */)[0].length;
    if (indent <= keyIndent) break;
    body.push(line.trim());
  }
  return body.join(' ').replace(/\s+/g, ' ').trim();
}

function extractIndentedMap(yaml, keyRegex) {
  const lines = yaml.split('\n');
  const matches = lines
    .map((line, index) => (keyRegex.test(line) ? index : -1))
    .filter((index) => index !== -1);
  assert.equal(
    matches.length,
    1,
    `expected unique map matching ${keyRegex}, found ${matches.length}`,
  );
  const start = matches[0];
  const keyIndent = lines[start].match(/^ */)[0].length;
  const entries = {};
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const indent = line.match(/^ */)[0].length;
    if (indent <= keyIndent) break;
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
    if (match) entries[match[1]] = match[2];
  }
  return entries;
}

function extractStepEnv(yaml, stepName) {
  const lines = yaml.split('\n');
  const nameIdx = lines.findIndex((line) =>
    line.includes(`name: '${stepName}'`),
  );
  assert.notEqual(nameIdx, -1, `missing step '${stepName}'`);
  let endIdx = lines.length;
  for (let i = nameIdx + 1; i < lines.length; i += 1) {
    if (/^ {6}- /.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  return extractIndentedMap(
    lines.slice(nameIdx, endIdx).join('\n'),
    /^ {8}env:\s*$/,
  );
}

describe('isExcludedBot', () => {
  it('excludes qwen-*-bot accounts and GitHub Bots', () => {
    for (const user of [
      { login: 'qwen-code-review-bot', type: 'User' },
      { login: 'qwen-code-dev-bot', type: 'User' },
      { login: 'qwen-code-ci-bot', type: 'User' },
      { login: 'qwen-bot', type: 'User' },
      { login: 'Qwen-Release-Bot', type: 'User' },
      { login: 'dependabot[bot]', type: 'Bot' },
      { login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' },
      { login: 'some-github-app', type: 'Bot' },
      { login: 'custom-app[bot]' },
    ]) {
      assert.equal(isExcludedBot(user), true, JSON.stringify(user));
    }
  });

  it('keeps humans and non-qwen User accounts', () => {
    for (const user of [
      { login: 'wenshao', type: 'User' },
      { login: 'yiliang114', type: 'User' },
      { login: 'rockybot2026', type: 'User' },
      { login: 'qwen-developer', type: 'User' },
      { login: 'my-qwen-code-bot', type: 'User' },
      null,
      {},
    ]) {
      assert.equal(isExcludedBot(user), false, JSON.stringify(user));
    }
  });
});

describe('resolvePrNumber & parseSignalTitle', () => {
  it('parses exact signal titles and rejects malformed ones', () => {
    assert.equal(parseSignalTitle('Approval gate #18864'), '18864');
    assert.equal(parseSignalTitle('Approval gate #1'), '1');
    for (const bad of [
      '',
      'Approval gate #0',
      'Approval gate #01',
      'Approval gate #18864 extra',
      'prefix Approval gate #18864',
      'Approval gate #18864\n',
    ]) {
      assert.equal(parseSignalTitle(bad), null, bad);
    }
  });

  it('resolves PR numbers from CLI arg, workflow events, and legacy workflow_run fallback', () => {
    assert.equal(resolvePrNumber({ argPr: '42' }), '42');
    assert.equal(
      resolvePrNumber({ eventName: 'pull_request_target', eventPr: '101' }),
      '101',
    );
    assert.equal(
      resolvePrNumber({ eventName: 'workflow_dispatch', dispatchPr: '202' }),
      '202',
    );
    assert.equal(
      resolvePrNumber({ eventName: 'schedule', dispatchPr: '19891' }),
      '19891',
    );
    assert.equal(
      resolvePrNumber({
        eventName: 'workflow_run',
        signalTitle: 'Approval gate #303',
      }),
      '303',
    );
    assert.equal(
      resolvePrNumber({
        eventName: 'workflow_run',
        signalTitle: 'feat: legacy signal branch commit subject',
        workflowRunPr: '404',
      }),
      '404',
    );
    assert.throws(() => resolvePrNumber({ argPr: '0' }), /Invalid PR number/);
    assert.throws(
      () => resolvePrNumber({ eventName: 'workflow_dispatch', dispatchPr: '' }),
      /Invalid PR number/,
    );
    assert.throws(
      () =>
        resolvePrNumber({
          eventName: 'workflow_run',
          signalTitle: 'wrong title',
        }),
      /Unexpected signal title/,
    );
    assert.throws(
      () => resolvePrNumber({ eventName: 'push' }),
      /Unsupported event/,
    );
  });
});

describe('approvers', () => {
  it('uses each reviewer latest decisive review on the current head', () => {
    const reviews = [
      review('alice', 'APPROVED', OLD),
      review('bob', 'CHANGES_REQUESTED', HEAD),
      review('bob', 'APPROVED', HEAD),
      review('bob', 'COMMENTED', HEAD),
      review('bob', 'PENDING', HEAD),
      review('carol', 'APPROVED', HEAD),
      review('carol', 'CHANGES_REQUESTED', HEAD),
      review('dave', 'APPROVED', HEAD),
      review('dave', 'DISMISSED', HEAD),
      review('Eve', 'APPROVED', HEAD),
      review('eve', 'CHANGES_REQUESTED', HEAD),
      { user: null, state: 'APPROVED', commit_id: HEAD },
    ];
    assert.deepEqual(approvers(reviews, HEAD, 'author'), ['bob']);
    assert.deepEqual(approvers([review('bob', 'APPROVED', '')], ''), []);
  });

  it('orders decisive reviews by submitted_at when a pending draft finishes after a quick review', () => {
    const crAfterApprove = [
      {
        ...review('alice', 'CHANGES_REQUESTED', HEAD),
        id: 10,
        submitted_at: '2026-12-01T10:02:00Z',
      },
      {
        ...review('alice', 'APPROVED', HEAD),
        id: 20,
        submitted_at: '2026-12-01T10:01:00Z',
      },
    ];
    assert.deepEqual(approvers(crAfterApprove, HEAD, 'author'), []);

    const approveAfterCr = [
      {
        ...review('bob', 'APPROVED', HEAD),
        id: 10,
        submitted_at: '2026-12-01T10:02:00Z',
      },
      {
        ...review('bob', 'CHANGES_REQUESTED', HEAD),
        id: 20,
        submitted_at: '2026-12-01T10:01:00Z',
      },
    ];
    assert.deepEqual(approvers(approveAfterCr, HEAD, 'author'), ['bob']);

    const dismissedAfterApprove = [
      {
        ...review('carol', 'DISMISSED', HEAD),
        id: 10,
        submitted_at: '2026-12-01T10:02:00Z',
      },
      {
        ...review('carol', 'APPROVED', HEAD),
        id: 20,
        submitted_at: '2026-12-01T10:01:00Z',
      },
    ];
    assert.deepEqual(approvers(dismissedAfterApprove, HEAD, 'author'), []);
  });

  it('excludes PR author and bots while keeping non-qwen User accounts', () => {
    const reviews = [
      review('author', 'APPROVED', HEAD),
      review('Author', 'APPROVED', HEAD),
      review('qwen-code-review-bot', 'APPROVED', HEAD),
      review('qwen-code-dev-bot', 'APPROVED', HEAD),
      review('qwen-code-ci-bot', 'APPROVED', HEAD),
      review('dependabot[bot]', 'APPROVED', HEAD, 'Bot'),
      review('rockybot2026', 'APPROVED', HEAD),
      review('wenshao', 'APPROVED', HEAD),
    ];
    assert.deepEqual(approvers(reviews, HEAD, 'author'), [
      'rockybot2026',
      'wenshao',
    ]);
  });
});

describe('evaluate & changesSignal', () => {
  it('requires at least one non-bot approval', () => {
    assert.deepEqual(evaluate([]), {
      ok: false,
      summary: '0/1 non-bot approvals',
    });
    assert.deepEqual(evaluate(['wenshao']), {
      ok: true,
      summary: '1/1 non-bot approvals',
    });
    assert.deepEqual(evaluate(['wenshao', 'yiliang114']), {
      ok: true,
      summary: '2/1 non-bot approvals',
    });
  });

  it('flags additions, edits, deletions and renames of the signal workflow only', () => {
    assert.equal(
      changesSignal([{ filename: '.github/workflows/ci.yml' }]),
      false,
    );
    assert.equal(
      changesSignal([
        { filename: 'packages/qwen/src/main.ts' },
        { filename: '.github/workflows/approval-gate.yml' },
      ]),
      false,
    );
    assert.equal(changesSignal([{ filename: SIGNAL_WORKFLOW }]), true);
    assert.equal(
      changesSignal([
        {
          filename: '.github/workflows/other.yml',
          previous_filename: SIGNAL_WORKFLOW,
        },
      ]),
      true,
    );
  });
});

describe('readPermission', () => {
  it('returns none without retrying on HTTP 404', () => {
    let calls = 0;
    const perm = readPermission({
      repo: 'QwenLM/qwen-code',
      login: 'ghost',
      permissionToken: 'pat',
      sleep: () => {
        throw new Error('must not retry 404');
      },
      gh: () => {
        calls += 1;
        const err = new Error('Command failed');
        err.stderr = 'gh: ghost is not a user (HTTP 404)';
        throw err;
      },
    });
    assert.equal(perm, 'none');
    assert.equal(calls, 1);
  });

  it('retries transient failures up to three attempts', () => {
    let calls = 0;
    const sleeps = [];
    const perm = readPermission({
      repo: 'QwenLM/qwen-code',
      login: 'wenshao',
      permissionToken: 'pat',
      sleep: (ms) => sleeps.push(ms),
      gh: () => {
        calls += 1;
        if (calls < 3) throw new Error('HTTP 502 Bad Gateway');
        return 'admin';
      },
    });
    assert.equal(perm, 'admin');
    assert.equal(calls, 3);
    assert.deepEqual(sleeps, [2000, 2000]);
  });

  it('throws after three consecutive transient failures', () => {
    let calls = 0;
    assert.throws(
      () =>
        readPermission({
          repo: 'QwenLM/qwen-code',
          login: 'wenshao',
          permissionToken: 'pat',
          sleep: () => {},
          gh: () => {
            calls += 1;
            throw new Error('HTTP 503 Service Unavailable');
          },
        }),
      /503/,
    );
    assert.equal(calls, 3);
  });
});

describe('runMergeGroup', () => {
  it('posts success on a valid merge_group head SHA, retries transient status errors, and rejects malformed inputs', () => {
    const calls = [];
    let attempts = 0;
    const res = runMergeGroup({
      repo: 'QwenLM/qwen-code',
      headSha: HEAD,
      sleep: () => {},
      gh: (args, token) => {
        attempts += 1;
        if (attempts === 1) throw new Error('HTTP 502 Bad Gateway');
        calls.push({ args, token });
        return '{}';
      },
      log: () => {},
    });
    assert.equal(attempts, 2);
    assert.equal(res.state, 'success');
    assert.equal(res.description, 'Approved before entering merge queue');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].token, undefined);
    assert.ok(
      calls[0].args.includes(`repos/QwenLM/qwen-code/statuses/${HEAD}`),
    );
    assert.ok(calls[0].args.includes('state=success'));

    assert.throws(
      () => runMergeGroup({ repo: 'bad', headSha: HEAD, gh: () => '{}' }),
      /usage:/,
    );
    assert.throws(
      () =>
        runMergeGroup({
          repo: 'QwenLM/qwen-code',
          headSha: 'short',
          gh: () => '{}',
        }),
      /Invalid merge_group head SHA/,
    );
  });
});

const reconcileWorkflow = readFileSync(
  join(repoRoot, '.github/workflows/approval-gate-reconcile.yml'),
  'utf8',
);
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const discover = new AsyncFunction(
  'github',
  'context',
  'process = { env: {} }',
  reconcileWorkflow.split('script: |\n')[1].split('\n\n  reconcile:')[0],
);

function openHeads(...numbers) {
  return JSON.stringify(
    numbers.map((number) => ({
      data: {
        repository: {
          pullRequests: { nodes: [{ number, headRefOid: HEAD }] },
        },
      },
    })),
  );
}

function withTeams(
  fixture,
  {
    teamConfig = '{"reviewers":"reviewers","maintainers":"owners"}',
    threads = [],
    threadCount = threads.length,
    failTeams = false,
  } = {},
) {
  return runGate({
    repo: 'QwenLM/qwen-code',
    pr: '123',
    permissionToken: 'pat',
    teamConfig,
    reviewBot: 'automation',
    sleep: () => {},
    log: () => {},
    gh(args, token) {
      const path = args.find((arg) => arg.startsWith('orgs/QwenLM/teams/'));
      if (path) {
        assert.equal(token, 'pat');
        assert.ok(args.includes('--paginate'));
        if (failTeams) throw new Error('HTTP 403');
        const users = path.includes('/owners/')
          ? ['bob']
          : ['automation', 'ALICE'];
        return JSON.stringify(users.map((login) => [{ login, type: 'User' }]));
      }
      if (args.some((arg) => arg.includes('reviewThreads('))) {
        assert.equal(token, undefined);
        assert.ok(args.includes('--paginate'));
        const pages = threads.length ? threads.map((thread) => [thread]) : [[]];
        return JSON.stringify(
          pages.map((nodes) => ({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: HEAD,
                  reviewThreads: { totalCount: threadCount, nodes },
                },
              },
            },
          })),
        );
      }
      return fixture.gh(args, token);
    },
  });
}

describe('runGate', () => {
  function makeFixture({
    pullState = 'open',
    author = 'contributor',
    changedFiles,
    files = [{ filename: 'packages/core/src/index.ts' }],
    filePages,
    reviews = [],
    reviewPages,
    siblingReviews,
    permissions = {},
    failOn = null,
    failPullTimes = 0,
    failPullStatus = 502,
    failFilesTimes = 0,
    failReviewsTimes = 0,
  } = {}) {
    const effectiveFilePages = filePages ?? [files];
    const effectiveReviewPages = reviewPages ?? [reviews];
    const effectiveChangedFiles =
      changedFiles ?? effectiveFilePages.flat().length;
    const statuses = [];
    const permissionCalls = [];
    const statusTokens = [];
    let pullCalls = 0;
    let filesCalls = 0;
    let reviewsCalls = 0;
    const gh = (args, token) => {
      const endpoint = args.find((a) => a.startsWith('repos/'));
      if (args[1] === 'graphql') {
        assert.ok(args.includes('--paginate'));
        return siblingReviews ? openHeads(123, 124) : openHeads(123);
      }
      if (
        endpoint === 'repos/QwenLM/qwen-code/pulls/124/reviews?per_page=100'
      ) {
        return JSON.stringify([siblingReviews]);
      }
      if (/^repos\/QwenLM\/qwen-code\/pulls\/12[34]$/.test(endpoint)) {
        pullCalls += 1;
        if (pullCalls <= failPullTimes) {
          const err = new Error(
            `HTTP ${failPullStatus} on pull attempt ${pullCalls}`,
          );
          err.stderr = `gh: pull error (HTTP ${failPullStatus})`;
          throw err;
        }
        return JSON.stringify({
          state: pullState,
          head: { sha: HEAD },
          user: { login: author },
          changed_files: effectiveChangedFiles,
        });
      }
      if (failOn && endpoint?.includes(failOn)) {
        throw new Error(`boom on ${endpoint}`);
      }
      const statusMatch =
        /^repos\/QwenLM\/qwen-code\/statuses\/([0-9a-f]{40})$/.exec(
          endpoint ?? '',
        );
      if (statusMatch) {
        const state = args
          .find((a) => a.startsWith('state='))
          .slice('state='.length);
        const context = args
          .find((a) => a.startsWith('context='))
          .slice('context='.length);
        const description = args
          .find((a) => a.startsWith('description='))
          .slice('description='.length);
        statuses.push({ sha: statusMatch[1], state, context, description });
        statusTokens.push(token);
        return '{}';
      }
      if (
        /^repos\/QwenLM\/qwen-code\/pulls\/12[34]\/files\?per_page=100$/.test(
          endpoint,
        )
      ) {
        filesCalls += 1;
        if (filesCalls <= failFilesTimes) {
          throw new Error(`HTTP 502 on files attempt ${filesCalls}`);
        }
        return JSON.stringify(effectiveFilePages);
      }
      if (
        endpoint === 'repos/QwenLM/qwen-code/pulls/123/reviews?per_page=100'
      ) {
        reviewsCalls += 1;
        if (reviewsCalls <= failReviewsTimes) {
          throw new Error(`HTTP 502 on reviews attempt ${reviewsCalls}`);
        }
        return JSON.stringify(effectiveReviewPages);
      }
      const permMatch =
        /^repos\/QwenLM\/qwen-code\/collaborators\/([^/]+)\/permission$/.exec(
          endpoint ?? '',
        );
      if (permMatch) {
        const login = decodeURIComponent(permMatch[1]);
        permissionCalls.push({ login, token, args });
        const value = permissions[login];
        if (value === 404) {
          const err = new Error('not found');
          err.stderr = `gh: ${login} is not a user (HTTP 404)`;
          throw err;
        }
        const role = value ?? 'read';
        const jqIdx = args.indexOf('--jq');
        if (jqIdx !== -1 && args[jqIdx + 1] === '.permission') {
          return role;
        }
        return JSON.stringify({ permission: role });
      }
      throw new Error(`Unexpected gh call: ${args.join(' ')}`);
    };
    return {
      gh,
      statuses,
      run: (pr) =>
        runGate({
          repo: 'QwenLM/qwen-code',
          pr,
          permissionToken: 'pat',
          gh,
          log: () => {},
          sleep: () => {},
        }),
      permissionCalls,
      statusTokens,
      getPullCalls: () => pullCalls,
      getFilesCalls: () => filesCalls,
      getReviewsCalls: () => reviewsCalls,
    };
  }

  it('escalates sensitive renames and more than 500 production lines', () => {
    const files = [
      { filename: 'src/feature.ts', changes: 500 },
      { filename: 'src/feature.test.ts', changes: 600 },
    ];
    assert.equal(needsMaintainer(files), false);
    assert.equal(
      needsMaintainer([...files, { filename: 'src/a.ts', changes: 1 }]),
      true,
    );
    assert.equal(needsMaintainer([{ filename: 'src/a.ts' }]), true);
    assert.equal(
      needsMaintainer([
        {
          filename: 'docs/example.md',
          previous_filename: '.github/workflows/release.yml',
          changes: 0,
        },
      ]),
      true,
    );
    assert.equal(
      needsMaintainer([
        {
          filename:
            'packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V8__example.sql',
          changes: 3,
        },
      ]),
      true,
    );
    assert.equal(
      needsMaintainer([
        { filename: 'scripts/check-immutable-managed-schema.js', changes: 2 },
      ]),
      true,
    );
    assert.equal(
      needsMaintainer([
        { filename: 'scripts/recheck-managed-schema-reset.js', changes: 2 },
      ]),
      true,
    );
    assert.equal(
      needsMaintainer([
        { filename: 'scripts/check-flyway-migrations.js', changes: 2 },
      ]),
      true,
    );
    assert.equal(
      needsMaintainer([
        { filename: 'scripts/flyway-migration-utils.js', changes: 2 },
      ]),
      true,
    );
    assert.equal(
      needsMaintainer([
        {
          filename:
            'packages/managed-agent-server/server/src/main/java/Example.java',
          changes: 10,
        },
      ]),
      false,
    );
    assert.equal(
      needsManagedSchemaOwner([
        {
          filename:
            'packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V8__example.sql',
          changes: 3,
        },
      ]),
      true,
    );
    assert.equal(
      needsManagedSchemaOwner([
        {
          filename: '.github/workflows/managed-schema-reset-recheck.yml',
          changes: 2,
        },
      ]),
      true,
    );
    assert.equal(
      needsManagedSchemaOwner([
        {
          filename:
            'packages/managed-agent-server/server/src/main/java/Example.java',
          changes: 10,
        },
      ]),
      false,
    );
  });

  it('requires @doudouOUC approval for Managed schema and schema-guard PRs', () => {
    const schemaFile =
      'packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V8__example.sql';
    const guardFile = 'scripts/check-immutable-managed-schema.js';
    const withSchemaTeams = (fixture, { jinyeInMaintainers = true } = {}) =>
      runGate({
        repo: 'QwenLM/qwen-code',
        pr: '123',
        teamConfig: '{"reviewers":"reviewers","maintainers":"maintainers"}',
        permissionToken: 'perm-token',
        log: () => {},
        gh: (args, token) => {
          if (args[0] === 'api' && args[3]?.includes('/teams/maintainers/')) {
            return JSON.stringify([
              jinyeInMaintainers
                ? [
                    { login: 'bob', type: 'User' },
                    { login: 'doudouOUC', type: 'User' },
                  ]
                : [{ login: 'bob', type: 'User' }],
            ]);
          }
          if (args[0] === 'api' && args[3]?.includes('/teams/reviewers/')) {
            return JSON.stringify([[{ login: 'alice', type: 'User' }]]);
          }
          return fixture.gh(args, token);
        },
        sleep: () => {},
      });

    // Another maintainer alone cannot approve a schema PR without @doudouOUC.
    const bobOnly = withSchemaTeams(
      makeFixture({
        files: [{ filename: schemaFile, changes: 4 }],
        reviews: [review('bob', 'APPROVED')],
        permissions: { bob: 'write' },
      }),
    );
    assert.equal(bobOnly.state, 'pending');
    assert.equal(
      bobOnly.description,
      'Waiting for Managed schema approval from @doudouOUC',
    );

    // Editing the immutability guard script also requires @doudouOUC.
    const guardBobOnly = withSchemaTeams(
      makeFixture({
        files: [{ filename: guardFile, changes: 2 }],
        reviews: [review('bob', 'APPROVED')],
        permissions: { bob: 'write' },
      }),
    );
    assert.equal(guardBobOnly.state, 'pending');
    assert.equal(
      guardBobOnly.description,
      'Waiting for Managed schema approval from @doudouOUC',
    );

    // Approval from @doudouOUC satisfies the gate in one approval when in maintainers.
    const jinyeApproved = withSchemaTeams(
      makeFixture({
        files: [{ filename: schemaFile, changes: 4 }],
        reviews: [review('doudouOUC', 'APPROVED')],
        permissions: { doudouOUC: 'admin' },
      }),
    );
    assert.equal(jinyeApproved.state, 'success');

    // Even if @doudouOUC is outside the maintainers roster, pairing with a maintainer passes.
    const jinyePlusMaintainer = withSchemaTeams(
      makeFixture({
        files: [{ filename: schemaFile, changes: 4 }],
        reviews: [review('bob', 'APPROVED'), review('doudouOUC', 'APPROVED')],
        permissions: { bob: 'write', doudouOUC: 'admin' },
      }),
      { jinyeInMaintainers: false },
    );
    assert.equal(jinyePlusMaintainer.state, 'success');

    // When @doudouOUC authors a schema PR, a peer maintainer approval suffices.
    const jinyeAuthored = withSchemaTeams(
      makeFixture({
        author: 'doudouOUC',
        files: [{ filename: schemaFile, changes: 4 }],
        reviews: [review('bob', 'APPROVED')],
        permissions: { bob: 'write' },
      }),
    );
    assert.equal(jinyeAuthored.state, 'success');
  });

  it('restricts both tiers to human writers on the configured teams', () => {
    const gate = (login, filename, permission = 'write') =>
      withTeams(
        makeFixture({
          files: [{ filename, changes: 1 }],
          reviews: [review(login, 'APPROVED')],
          permissions: { [login]: permission },
        }),
      );
    assert.equal(gate('alice', 'src/helper.ts').state, 'success');
    assert.equal(gate('alice', 'packages/core/src/helper.ts').state, 'pending');
    assert.equal(
      gate('bob', '.github/workflows/security-checks.yml').state,
      'success',
    );
    assert.equal(gate('bob', 'src/helper.ts', 'read').state, 'pending');
    assert.equal(gate('automation', 'src/helper.ts').state, 'pending');
    assert.equal(gate('other-writer', 'src/helper.ts').state, 'pending');
  });

  it('escalates only open review bot Critical roots, including on later pages', () => {
    const fx = makeFixture({
      files: [{ filename: 'src/helper.ts', changes: 1 }],
      reviews: [review('alice', 'APPROVED')],
      permissions: { alice: 'write' },
    });
    const thread = (login, isResolved) => ({
      isResolved,
      comments: { nodes: [{ author: { login }, body: '**[Critical]** R1' }] },
    });
    const threads = [thread('someone', false), thread('automation', true)];
    assert.equal(withTeams(fx, { threads }).state, 'success');
    threads[1].isResolved = false;
    assert.equal(
      withTeams(fx, { threads }).description,
      '0/1 maintainer team approvals',
    );
    const root = threads[1].comments.nodes[0];
    root.body = 'Finding\n\n<!-- qwen-review critical -->\n';
    assert.equal(withTeams(fx, { threads }).state, 'pending');
    root.body = 'Quoted <!-- qwen-review critical --> in a suggestion';
    assert.equal(withTeams(fx, { threads }).state, 'success');
    assert.throws(
      () => withTeams(fx, { threads: [], threadCount: 1 }),
      /Incomplete/,
    );
    assert.equal(fx.statuses.at(-1).state, 'pending');
  });

  it('rechecks a green fork against the latest current-head bot ledger for body-only Criticals', () => {
    const reviews = [review('alice', 'APPROVED')];
    const fx = makeFixture({
      files: [{ filename: 'src/helper.ts', changes: 1 }],
      reviews,
      permissions: { alice: 'write' },
    });
    const blocker = {
      ...review('automation', 'COMMENTED'),
      body: '<!-- qwen-review-ledger {"v":1,"findings":[{"sev":"C","file":"(body)"}]} -->',
      submitted_at: '2026-12-12T01:00:00Z',
    };
    reviews.push({ ...blocker, user: { login: 'someone' } });
    assert.equal(withTeams(fx).state, 'success');
    // Without a base SHA we cannot rule out an equivalent older diff.
    reviews.push({ ...blocker, commit_id: OLD });
    assert.equal(withTeams(fx).description, '0/1 maintainer team approvals');
    reviews.push(blocker);
    assert.equal(withTeams(fx).description, '0/1 maintainer team approvals');
    // Dismissing the bot's ledger review must not erase its body-only Critical.
    blocker.state = 'DISMISSED';
    assert.equal(withTeams(fx).description, '0/1 maintainer team approvals');
    // A later round can clear body findings. A literal path named (body)
    // carries k=1 and still relies on thread resolution.
    reviews.unshift({
      ...blocker,
      state: 'COMMENTED',
      body: '<!-- qwen-review-ledger {"v":1,"findings":[{"sev":"C","file":"(body)","k":1}]} -->',
      submitted_at: '2026-12-12T02:00:00Z',
    });
    assert.equal(withTeams(fx).state, 'success');
  });

  it('treats a structurally incomplete ledger finding as requiring a maintainer', () => {
    const reviews = [review('alice', 'APPROVED')];
    const fx = makeFixture({
      files: [{ filename: 'src/helper.ts', changes: 1 }],
      reviews,
      permissions: { alice: 'write' },
    });
    const ledger = {
      ...review('automation', 'COMMENTED'),
      submitted_at: '2026-12-12T01:00:00Z',
      body: '',
    };
    reviews.push(ledger);
    // A complete anchored Critical relies on thread resolution, so its ledger
    // clears the body-only path instead of escalating.
    ledger.body =
      '<!-- qwen-review-ledger {"v":1,"findings":[{"sev":"C","file":"src/helper.ts","line":3}]} -->';
    assert.equal(withTeams(fx).state, 'success');
    ledger.body =
      '<!-- qwen-review-ledger {"v":1,"findings":[{"sev":"C","file":"(unknown)","k":1}]} -->';
    assert.equal(withTeams(fx).state, 'success');
    for (const findings of [
      '[{"sev":"C","file":"(unknown)"}]',
      '[{"sev":"C"}]',
      '[{"file":"(body)"}]',
      '[{"sev":"C","file":"(body)","k":"yes"}]',
      '[{"sev":"X","file":"(body)"}]',
    ]) {
      ledger.body = `<!-- qwen-review-ledger {"v":1,"findings":${findings}} -->`;
      assert.equal(
        withTeams(fx).description,
        '0/1 maintainer team approvals',
        findings,
      );
    }
  });

  it('clears a prior approval before rejecting bad policy or unreadable rosters', () => {
    const fx = makeFixture({
      reviews: [review('bob', 'APPROVED')],
      permissions: { bob: 'write' },
    });
    assert.equal(withTeams(fx).state, 'success');
    assert.throws(() => withTeams(fx, { teamConfig: '{}' }), /team slugs/);
    assert.equal(fx.statuses.at(-1).state, 'pending');
    assert.throws(() => withTeams(fx, { failTeams: true }), /403/);
    assert.equal(fx.statuses.at(-1).state, 'pending');
  });

  it('posts one verdict for a shared head regardless of which PR triggers the gate', () => {
    const siblingReviews = [review('bob', 'DISMISSED')];
    const { run, statuses } = makeFixture({
      reviews: [review('alice', 'APPROVED')],
      siblingReviews,
      permissions: { alice: 'write', bob: 'write' },
    });
    run('124');
    assert.equal(statuses.at(-1).state, 'pending');
    run('123');
    assert.equal(statuses.at(-1).state, 'pending');
    assert.equal(statuses.at(-1).description, '#124: 0/1 non-bot approvals');
    assert.ok(statuses.every((s) => s.state !== 'success'));
    siblingReviews.push(review('bob', 'APPROVED'));
    run('123');
    assert.equal(statuses.at(-1).state, 'success');
  });

  it('recovers a held dismissal after a missed scan window and clears the prior success', async () => {
    const reviews = [review('alice', 'APPROVED')];
    const { run, statuses } = makeFixture({
      reviews,
      permissions: { alice: 'write' },
    });
    run('123');
    assert.equal(statuses.at(-1).state, 'success');
    const ago = (hours) => new Date(Date.now() - hours * 3600000).toISOString();
    statuses[0].created_at = ago(6);
    statuses[1].created_at = ago(5);
    reviews[0].state = 'DISMISSED';
    const dismissed = ago(3);
    const github = {
      rest: {
        actions: {
          listWorkflowRuns: async ({ workflow_id, status }) => {
            assert.equal(workflow_id, 'approval-gate-reconcile.yml');
            assert.equal(status, 'success');
            return { data: { workflow_runs: [{ created_at: ago(4) }] } };
          },
        },
        repos: {
          listCommitStatusesForRef: async () => ({
            data: [...statuses].reverse(),
          }),
        },
      },
      paginate: async (_, { created }) =>
        created.slice(2) <= dismissed
          ? [{ head_branch: 'fork', head_sha: HEAD, created_at: dismissed }]
          : [],
      graphql: async () => {
        const pr = {
          number: 123,
          isCrossRepository: true,
          headRefOid: HEAD,
          reviews: { nodes: [] },
          timelineItems: { nodes: [{ createdAt: dismissed }] },
        };
        return { repository: { pullRequests: { nodes: [pr] } } };
      },
    };
    for (const { pr } of await discover(github, { repo: {} })) run(pr);
    assert.equal(statuses.at(-1).state, 'pending');
    assert.equal(statuses.at(-1).description, '0/1 non-bot approvals');
  });

  it('rejects malformed repo arguments and invalid head SHAs', () => {
    assert.throws(
      () =>
        runGate({
          repo: 'not-a-repo',
          pr: '123',
          permissionToken: 'pat',
          gh: () => {
            throw new Error('should not call gh');
          },
          log: () => {},
        }),
      /usage:/,
    );
    assert.throws(
      () =>
        runGate({
          repo: 'QwenLM/qwen-code',
          pr: '123',
          permissionToken: 'pat',
          gh: () =>
            JSON.stringify({
              state: 'open',
              head: { sha: 'not-a-sha' },
              user: { login: 'author' },
              changed_files: 1,
            }),
          log: () => {},
        }),
      /Invalid PR head SHA/,
    );
  });

  it('skips closed PRs without posting a status', () => {
    const { gh, statuses } = makeFixture({ pullState: 'closed' });
    const res = runGate({
      repo: 'QwenLM/qwen-code',
      pr: '123',
      eventHeadSha: HEAD,
      permissionToken: 'pat',
      gh,
      sleep: () => {},
      log: () => {},
    });
    assert.equal(res.skipped, true);
    assert.deepEqual(statuses, []);
  });

  it('retries transient pull, files, and reviews lookup failures and recovers automatically', () => {
    const { gh, statuses, getPullCalls, getFilesCalls, getReviewsCalls } =
      makeFixture({
        failPullTimes: 2,
        failFilesTimes: 2,
        failReviewsTimes: 2,
        reviews: [review('maintainer', 'APPROVED')],
        permissions: { maintainer: 'write' },
      });
    const res = runGate({
      repo: 'QwenLM/qwen-code',
      pr: '123',
      eventHeadSha: OLD,
      permissionToken: 'pat',
      gh,
      sleep: () => {},
      log: () => {},
    });
    assert.equal(getPullCalls(), 3);
    assert.equal(getFilesCalls(), 3);
    assert.equal(getReviewsCalls(), 3);
    assert.equal(res.state, 'success');
    assert.deepEqual(statuses, [
      {
        sha: HEAD,
        state: 'pending',
        context: CONTEXT,
        description: 'Evaluating approvals for all PRs on this commit',
      },
      {
        sha: HEAD,
        state: 'success',
        context: CONTEXT,
        description: '1/1 non-bot approvals',
      },
    ]);
  });

  it('clears stale success on eventHeadSha when the first PR lookup fails all retries, but not on HTTP 404', () => {
    const serverErr = makeFixture({ failPullTimes: 3, failPullStatus: 502 });
    assert.throws(
      () =>
        runGate({
          repo: 'QwenLM/qwen-code',
          pr: '123',
          eventHeadSha: OLD,
          permissionToken: 'pat',
          gh: serverErr.gh,
          sleep: () => {},
          log: () => {},
        }),
      /HTTP 502 on pull attempt 3/,
    );
    assert.equal(serverErr.getPullCalls(), 3);
    assert.deepEqual(serverErr.statuses, [
      {
        sha: OLD,
        state: 'pending',
        context: CONTEXT,
        description: 'Evaluating approvals (PR lookup failed)',
      },
    ]);

    const notFound = makeFixture({ failPullTimes: 3, failPullStatus: 404 });
    assert.throws(
      () =>
        runGate({
          repo: 'QwenLM/qwen-code',
          pr: '123',
          eventHeadSha: HEAD,
          permissionToken: 'pat',
          gh: notFound.gh,
          sleep: () => {},
          log: () => {},
        }),
      /HTTP 404 on pull attempt 1/,
    );
    assert.equal(notFound.getPullCalls(), 1);
    assert.deepEqual(notFound.statuses, []);
  });

  it('posts pending first so a later lookup failure never preserves a stale success', () => {
    const { gh, statuses } = makeFixture({ failOn: '/reviews' });
    assert.throws(
      () =>
        runGate({
          repo: 'QwenLM/qwen-code',
          pr: '123',
          permissionToken: 'pat',
          gh,
          sleep: () => {},
          log: () => {},
        }),
      /boom on/,
    );
    assert.deepEqual(statuses, [
      {
        sha: HEAD,
        state: 'pending',
        context: CONTEXT,
        description: 'Evaluating approvals for all PRs on this commit',
      },
    ]);
  });

  it('fails closed after posting pending when PERMISSION_TOKEN is empty', () => {
    const { gh, statuses } = makeFixture();
    assert.throws(
      () =>
        runGate({
          repo: 'QwenLM/qwen-code',
          pr: '123',
          permissionToken: '',
          gh,
          sleep: () => {},
          log: () => {},
        }),
      /PERMISSION_TOKEN/,
    );
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0].state, 'pending');
  });

  it('passes PR author into approvers so a write-access author cannot self-approve', () => {
    const { gh, statuses, permissionCalls } = makeFixture({
      author: 'maintainer',
      reviews: [review('maintainer', 'APPROVED')],
      permissions: { maintainer: 'admin' },
    });
    const res = runGate({
      repo: 'QwenLM/qwen-code',
      pr: '123',
      permissionToken: 'pat-secret',
      gh,
      sleep: () => {},
      log: () => {},
    });
    assert.equal(res.state, 'pending');
    assert.equal(res.description, '0/1 non-bot approvals');
    assert.deepEqual(permissionCalls, []);
    assert.equal(statuses.at(-1).state, 'pending');
  });

  it('rejects bot-only and read-only approvals without querying bot permissions', () => {
    const { gh, statuses, permissionCalls } = makeFixture({
      reviews: [
        review('qwen-code-review-bot', 'APPROVED'),
        review('qwen-code-dev-bot', 'APPROVED'),
        review('qwen-code-ci-bot', 'APPROVED'),
        review('dependabot[bot]', 'APPROVED', HEAD, 'Bot'),
        review('external-reader', 'APPROVED'),
      ],
      permissions: { 'external-reader': 'read' },
    });
    const res = runGate({
      repo: 'QwenLM/qwen-code',
      pr: '123',
      permissionToken: 'pat-secret',
      gh,
      sleep: () => {},
      log: () => {},
    });
    assert.equal(res.state, 'pending');
    assert.equal(res.description, '0/1 non-bot approvals');
    assert.equal(permissionCalls.length, 1);
    assert.equal(permissionCalls[0].login, 'external-reader');
    assert.equal(permissionCalls[0].token, 'pat-secret');
    assert.ok(permissionCalls[0].args.includes('--jq'));
    assert.ok(permissionCalls[0].args.includes('.permission'));
    assert.equal(statuses.at(-1).state, 'pending');
  });

  it('accepts write, maintain, and admin non-bot approvals on PR head even when eventHeadSha differs', () => {
    for (const perm of ['write', 'maintain', 'admin']) {
      const { gh, statuses, permissionCalls, statusTokens } = makeFixture({
        reviews: [
          review('ghost', 'APPROVED'),
          review('qwen-code-review-bot', 'APPROVED'),
          review('reviewer', 'APPROVED'),
        ],
        permissions: { ghost: 404, reviewer: perm },
      });
      const res = runGate({
        repo: 'QwenLM/qwen-code',
        pr: '123',
        eventHeadSha: OLD,
        permissionToken: 'pat-secret',
        gh,
        sleep: () => {},
        log: () => {},
      });
      assert.equal(res.state, 'success', perm);
      assert.equal(res.description, '1/1 non-bot approvals', perm);
      assert.deepEqual(res.counted, ['reviewer'], perm);
      assert.deepEqual(
        permissionCalls.map((c) => c.login),
        ['ghost', 'reviewer'],
        perm,
      );
      // Status calls use default token (GH_TOKEN), never PERMISSION_TOKEN.
      assert.deepEqual(statusTokens, [undefined, undefined], perm);
      assert.deepEqual(statuses, [
        {
          sha: HEAD,
          state: 'pending',
          context: CONTEXT,
          description: 'Evaluating approvals for all PRs on this commit',
        },
        {
          sha: HEAD,
          state: 'success',
          context: CONTEXT,
          description: '1/1 non-bot approvals',
        },
      ]);
    }
  });

  it('flattens multi-page files and reviews responses from --paginate --slurp', () => {
    // Page 2 revokes Page 1's approval -> must end pending, not success.
    const revokedOnPage2 = makeFixture({
      filePages: [[{ filename: 'a.ts' }], [{ filename: 'b.ts' }]],
      reviewPages: [
        [review('wenshao', 'APPROVED')],
        [review('wenshao', 'CHANGES_REQUESTED')],
      ],
      permissions: { wenshao: 'admin' },
    });
    const revokedRes = runGate({
      repo: 'QwenLM/qwen-code',
      pr: '123',
      permissionToken: 'pat',
      gh: revokedOnPage2.gh,
      sleep: () => {},
      log: () => {},
    });
    assert.equal(revokedRes.state, 'pending');
    assert.equal(revokedRes.description, '0/1 non-bot approvals');

    // Page 2 carries the signal workflow edit -> must block even with approval on Page 2.
    const signalOnPage2 = makeFixture({
      filePages: [[{ filename: 'a.ts' }], [{ filename: SIGNAL_WORKFLOW }]],
      reviewPages: [
        [review('qwen-code-review-bot', 'APPROVED')],
        [review('wenshao', 'APPROVED')],
      ],
      permissions: { wenshao: 'admin' },
    });
    const signalRes = runGate({
      repo: 'QwenLM/qwen-code',
      pr: '123',
      permissionToken: 'pat',
      gh: signalOnPage2.gh,
      sleep: () => {},
      log: () => {},
    });
    assert.equal(signalRes.state, 'pending');
    assert.equal(
      signalRes.description,
      'PR changes the approval-gate signal; needs an admin merge',
    );

    // Clean 2-page files and 2-page reviews with valid approval on Page 2 -> success.
    const cleanMultiPage = makeFixture({
      filePages: [[{ filename: 'a.ts' }], [{ filename: 'b.ts' }]],
      reviewPages: [
        [review('qwen-code-review-bot', 'APPROVED')],
        [review('wenshao', 'APPROVED')],
      ],
      permissions: { wenshao: 'admin' },
    });
    const cleanRes = runGate({
      repo: 'QwenLM/qwen-code',
      pr: '123',
      permissionToken: 'pat',
      gh: cleanMultiPage.gh,
      sleep: () => {},
      log: () => {},
    });
    assert.equal(cleanRes.state, 'success');
    assert.equal(cleanRes.description, '1/1 non-bot approvals');
  });

  it('reports distinct pending reasons for signal-workflow edits vs truncated file listings', () => {
    const signalFixture = makeFixture({
      files: [{ filename: SIGNAL_WORKFLOW }],
      changedFiles: 1,
      reviews: [review('wenshao', 'APPROVED')],
      permissions: { wenshao: 'admin' },
    });
    const signalRes = runGate({
      repo: 'QwenLM/qwen-code',
      pr: '123',
      permissionToken: 'pat',
      gh: signalFixture.gh,
      sleep: () => {},
      log: () => {},
    });
    assert.equal(signalRes.state, 'pending');
    assert.equal(
      signalRes.description,
      'PR changes the approval-gate signal; needs an admin merge',
    );

    const truncatedFixture = makeFixture({
      files: [{ filename: 'a.ts' }],
      changedFiles: 3001,
      reviews: [review('wenshao', 'APPROVED')],
      permissions: { wenshao: 'admin' },
    });
    const truncatedRes = runGate({
      repo: 'QwenLM/qwen-code',
      pr: '123',
      permissionToken: 'pat',
      gh: truncatedFixture.gh,
      sleep: () => {},
      log: () => {},
    });
    assert.equal(truncatedRes.state, 'pending');
    assert.equal(
      truncatedRes.description,
      'File listing incomplete (1/3001); needs an admin merge',
    );
  });
});

describe('CLI main() entrypoint', () => {
  it('executes main() via subprocess for workflow_run and merge_group using workflow env vars', () => {
    const dir = mkdtempSync(join(tmpdir(), 'approval-gate-cli-'));
    const logPath = join(dir, 'gh-calls.jsonl');
    const stubScript = join(dir, 'gh-stub.mjs');
    const scriptPath = join(repoRoot, '.github/scripts/approval-gate.mjs');
    writeFileSync(
      stubScript,
      `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, token: process.env.GH_TOKEN }) + '\\n');
const endpoint = args.find((a) => a.startsWith('repos/')) ?? '';
if (args[1] === 'graphql') {
  console.log(${JSON.stringify(openHeads(18877))});
} else if (endpoint === 'repos/QwenLM/qwen-code/pulls/18877') {
  console.log(JSON.stringify({ state: 'open', head: { sha: ${JSON.stringify(HEAD)} }, user: { login: 'author' }, changed_files: 1 }));
} else if (endpoint === 'repos/QwenLM/qwen-code/pulls/18877/files?per_page=100') {
  console.log(JSON.stringify([[{ filename: 'a.ts' }]]));
} else if (endpoint === 'repos/QwenLM/qwen-code/pulls/18877/reviews?per_page=100') {
  console.log(JSON.stringify([[{ user: { login: 'wenshao', type: 'User' }, state: 'APPROVED', commit_id: ${JSON.stringify(HEAD)} }]]));
} else if (endpoint === 'repos/QwenLM/qwen-code/collaborators/wenshao/permission') {
  const jqIdx = args.indexOf('--jq');
  console.log(jqIdx !== -1 && args[jqIdx + 1] === '.permission' ? 'admin' : JSON.stringify({ permission: 'admin' }));
} else if (/^repos\\/QwenLM\\/qwen-code\\/statuses\\/[0-9a-f]{40}$/.test(endpoint)) {
  console.log('{}');
} else {
  console.error('unexpected endpoint: ' + endpoint);
  process.exit(1);
}
`,
    );
    const shQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
    const ghBin = join(dir, 'gh');
    writeFileSync(
      ghBin,
      `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(stubScript)} "$@"\n`,
    );
    chmodSync(ghBin, 0o755);
    writeFileSync(
      join(dir, 'gh.cmd'),
      `@"${process.execPath}" "${stubScript}" %*\r\n`,
    );

    const runCli = (extraEnv) => {
      writeFileSync(logPath, '');
      execFileSync(process.execPath, [scriptPath, 'QwenLM/qwen-code'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`,
          GH_TOKEN: 'wf-token',
          PERMISSION_TOKEN: 'pat-token',
          EVENT_NAME: '',
          EVENT_PR: '',
          EVENT_HEAD_SHA: '',
          EVENT_WORKFLOW_RUN_PR: '',
          DISPATCH_PR: '',
          SIGNAL_TITLE: '',
          ...extraEnv,
        },
      });
      return readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    };

    try {
      const wfCalls = runCli({
        EVENT_NAME: 'workflow_run',
        SIGNAL_TITLE: 'Approval gate #18877',
        EVENT_HEAD_SHA: OLD,
      });
      const statusCalls = wfCalls.filter((c) =>
        c.args.some((a) => a.startsWith('repos/QwenLM/qwen-code/statuses/')),
      );
      assert.equal(statusCalls.length, 2);
      assert.ok(
        statusCalls[0].args.includes(`repos/QwenLM/qwen-code/statuses/${HEAD}`),
      );
      assert.ok(statusCalls[0].args.includes('state=pending'));
      assert.equal(statusCalls[0].token, 'wf-token');
      assert.ok(
        statusCalls[1].args.includes(`repos/QwenLM/qwen-code/statuses/${HEAD}`),
      );
      assert.ok(statusCalls[1].args.includes('state=success'));
      assert.equal(statusCalls[1].token, 'wf-token');
      const permCalls = wfCalls.filter((c) =>
        c.args.some((a) => a.includes('/collaborators/wenshao/permission')),
      );
      assert.equal(permCalls.length, 1);
      assert.equal(permCalls[0].token, 'pat-token');

      const prTargetCalls = runCli({
        EVENT_NAME: 'pull_request_target',
        EVENT_PR: '18877',
        EVENT_HEAD_SHA: HEAD,
      });
      const prStatusCalls = prTargetCalls.filter((c) =>
        c.args.some((a) => a.startsWith('repos/QwenLM/qwen-code/statuses/')),
      );
      assert.equal(prStatusCalls.length, 2);
      assert.ok(prStatusCalls[1].args.includes('state=success'));

      const mgCalls = runCli({
        EVENT_NAME: 'merge_group',
        EVENT_HEAD_SHA: QUEUE_SHA,
      });
      assert.equal(mgCalls.length, 1);
      assert.equal(mgCalls[0].token, 'wf-token');
      assert.ok(
        mgCalls[0].args.includes(
          `repos/QwenLM/qwen-code/statuses/${QUEUE_SHA}`,
        ),
      );
      assert.ok(mgCalls[0].args.includes('state=success'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('workflow wiring', () => {
  const scriptSrc = readFileSync(
    join(repoRoot, '.github/scripts/approval-gate.mjs'),
    'utf8',
  );
  const signalYml = readFileSync(
    join(repoRoot, '.github/workflows/approval-gate-signal.yml'),
    'utf8',
  );
  const gateYml = readFileSync(
    join(repoRoot, '.github/workflows/approval-gate.yml'),
    'utf8',
  );
  const ciYml = readFileSync(
    join(repoRoot, '.github/workflows/ci.yml'),
    'utf8',
  );
  const runsOnExpression = (yml) => /^\s*runs-on:\s*'(.*)'$/m.exec(yml)?.[1];

  it('recovers held fork approvals and revocations once per stale head', async () => {
    const workflow = reconcileWorkflow;
    assert.match(
      workflow,
      /uses: '\.\/\.github\/workflows\/approval-gate\.yml'/,
    );
    assert.match(workflow, /pr: '\$\{\{ matrix\.pr \}\}'/);
    assert.match(workflow, /head_sha: '\$\{\{ matrix\.sha \}\}'/);
    const scanStepStart = workflow.indexOf("      - id: 'scan'\n");
    assert.notEqual(
      scanStepStart,
      -1,
      'missing scan step in reconcile workflow',
    );
    const scanEnv = extractIndentedMap(
      workflow.slice(scanStepStart),
      /^ {8}env:\s*$/,
    );
    assert.deepEqual(scanEnv, {
      REVIEW_BOT_LOGIN:
        "\"${{ vars.APPROVAL_GATE_TEAMS != '' && (vars.REVIEW_BOT_LOGIN || 'qwen-code-review-bot') || '' }}\"",
    });
    const run = {
      head_branch: 'fix/omni',
      head_sha: HEAD,
      created_at: '2026-12-12T05:38:33Z',
      pull_requests: [],
      display_title: 'Approval gate #999',
    };
    const review = {
      submittedAt: '2026-12-12T05:38:30Z',
      author: { login: 'maintainer', __typename: 'User' },
      authorAssociation: 'COLLABORATOR',
    };
    const start = {
      context: CONTEXT,
      description: 'Evaluating approvals for all PRs on this commit',
      created_at: '2026-12-11T06:38:55Z',
    };
    const gate = {
      context: CONTEXT,
      description: '0/1 non-bot approvals',
      created_at: '2026-12-11T06:38:58Z',
    };
    const pr = {
      number: 19891,
      isCrossRepository: true,
      headRefOid: HEAD,
      reviews: { nodes: [review] },
      timelineItems: { nodes: [] },
    };
    const github = {
      rest: {
        actions: {
          listWorkflowRuns: async () => ({ data: { workflow_runs: [] } }),
          getWorkflow: async () => ({ data: { created_at: run.created_at } }),
        },
        repos: {
          listCommitStatusesForRef: async ({ ref }) => {
            assert.equal(ref, HEAD);
            return { data: [gate, start] };
          },
        },
      },
      paginate: async (_, options) => {
        assert.equal(options.workflow_id, 'approval-gate-signal.yml');
        assert.equal(options.status, 'action_required');
        return [run, run];
      },
      graphql: async (query, { branch, bot, checkBot }) => {
        assert.equal(branch, run.head_branch);
        assert.match(
          query,
          /botReviews:\s*reviews\(author:\s*\$bot,\s*states:\s*\[COMMENTED,\s*CHANGES_REQUESTED,\s*APPROVED\],\s*last:\s*1\)\s*@include\(if:\s*\$checkBot\)/,
        );
        assert.equal(checkBot, Boolean(bot));
        const node = checkBot ? pr : { ...pr, botReviews: undefined };
        const nodes = [node, { ...node, number: 20090 }];
        return { repository: { pullRequests: { nodes } } };
      },
    };
    const scan = (bot = '') =>
      discover(github, { repo: {} }, { env: { REVIEW_BOT_LOGIN: bot } });
    const expected = [{ pr: '19891', sha: HEAD }];
    assert.deepEqual(await scan(), expected);
    review.author.login = 'qwen-code-review-bot';
    assert.deepEqual(await scan(), []);
    // A held comment-only review must also recheck an already green fork.
    gate.description = '1/1 review team approvals';
    pr.botReviews = { nodes: [{ ...review, author: { login: 'Automation' } }] };
    assert.deepEqual(await scan(), []);
    assert.deepEqual(await scan('other'), []);
    assert.deepEqual(await scan('automation'), expected);
    pr.timelineItems.nodes.push({ createdAt: review.submittedAt });
    assert.deepEqual(await scan(), expected);
    run.head_sha = OLD;
    assert.deepEqual(await scan(), []);
    run.head_sha = HEAD;
    // A dismissal raced the previous evaluation's final success write.
    start.created_at = '2026-12-12T05:38:25Z';
    gate.created_at = '2026-12-12T05:38:36Z';
    gate.description = '1/1 non-bot approvals';
    assert.deepEqual(await scan(), expected);
    start.created_at = '2026-12-12T05:38:50Z';
    gate.created_at = '2026-12-12T05:39:00Z';
    assert.deepEqual(await scan(), []);
    start.description = 'Evaluating approvals';
    assert.deepEqual(await scan(), expected);
    start.description = 'Evaluating approvals for all PRs on this commit';
    gate.description = 'Evaluating approvals';
    assert.deepEqual(await scan(), expected);
  });

  it('pins the signal run-name, permissions, and whole job if expression', () => {
    const runName = /^run-name:\s*'([^']+)'$/m.exec(signalYml)?.[1];
    assert.equal(
      runName,
      'Approval gate #${{ github.event.pull_request.number }}',
    );
    assert.equal(
      parseSignalTitle(
        runName.replace('${{ github.event.pull_request.number }}', '18864'),
      ),
      '18864',
    );
    assert.match(signalYml, /^permissions:\s*\{\}$/m);
    assert.equal(
      runsOnExpression(signalYml),
      "${{ (github.repository == ''QwenLM/qwen-code'' && vars.MAINTAINER_ECS_RUNNER_DISABLED != ''true'' && (github.event.pull_request.head.repo.full_name == github.repository || (github.event.pull_request.head.repo.full_name != null && contains(fromJSON(''[\"OWNER\",\"MEMBER\",\"COLLABORATOR\"]''), github.event.pull_request.author_association)))) && fromJSON(''[\"self-hosted\", \"linux\", \"x64\", \"ecs-qwen\"]'') || fromJSON(''[\"ubuntu-latest\"]'') }}",
    );
    assert.equal(
      extractFoldedScalar(signalYml, /^ {4}if:\s*>-\s*$/),
      `\${{ github.event.action == 'dismissed' || (vars.APPROVAL_GATE_TEAMS != '' && github.event.action == 'submitted' && github.event.review.user.login == (vars.REVIEW_BOT_LOGIN || 'qwen-code-review-bot')) || ((github.event.review.state == 'approved' || github.event.review.state == 'changes_requested') && contains(fromJSON('["OWNER", "MEMBER", "COLLABORATOR"]'), github.event.review.author_association)) }}`,
    );
  });

  it('pins the signal job step list to the single echo step', () => {
    // The signal runs on the reused pool workspace with no fleet preamble, so
    // its step list is the whole safety surface: any added checkout or gh call
    // would run there unprotected. Pin the exact single-echo step list.
    const stepNames = [
      ...signalYml.matchAll(/^ {6}-\s*name:\s*'([^']+)'$/gm),
    ].map((m) => m[1]);
    assert.deepEqual(stepNames, ['Signal reviewed PR']);
    assert.doesNotMatch(signalYml, /^ {6}-\s*uses:\s*/m);
  });

  it('keeps a deleted collaborator-authored fork on hosted runners', () => {
    // The comment above runs-on promises "a deleted fork (head.repo absent)
    // stays hosted". Evaluate the real expression with the routing terms
    // substituted, so removing the `head.repo.full_name != null` guard reddens
    // this test instead of silently re-admitting deleted forks to the pool.
    const expr = runsOnExpression(signalYml);
    const route = (headRepoFullName, authorAssociation) => {
      let skeleton = expr.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '');
      skeleton = skeleton.replace(
        "github.repository == ''QwenLM/qwen-code''",
        'true',
      );
      skeleton = skeleton.replace(
        "vars.MAINTAINER_ECS_RUNNER_DISABLED != ''true''",
        'true',
      );
      skeleton = skeleton.replace(
        'github.event.pull_request.head.repo.full_name == github.repository',
        String(headRepoFullName === 'QwenLM/qwen-code'),
      );
      skeleton = skeleton.replace(
        'github.event.pull_request.head.repo.full_name != null',
        String(headRepoFullName !== null),
      );
      skeleton = skeleton.replace(
        'contains(fromJSON(\'\'["OWNER","MEMBER","COLLABORATOR"]\'\'), github.event.pull_request.author_association)',
        String(['OWNER', 'MEMBER', 'COLLABORATOR'].includes(authorAssociation)),
      );
      skeleton = skeleton.replace(/fromJSON\(''(\[[^\]]*\])''\)/g, '$1');
      assert.doesNotMatch(
        skeleton,
        /github\.|vars\.|contains\(|fromJSON\(/,
        `signal routing expression carries an unmodeled term: ${skeleton}`,
      );
      return new Function(`return (${skeleton});`)();
    };
    assert.deepEqual(route('QwenLM/qwen-code', 'NONE'), [
      'self-hosted',
      'linux',
      'x64',
      'ecs-qwen',
    ]);
    assert.deepEqual(route('alice/qwen-code', 'MEMBER'), [
      'self-hosted',
      'linux',
      'x64',
      'ecs-qwen',
    ]);
    // The regression the comment documents: a deleted fork (head.repo absent)
    // must stay hosted even when its author is a collaborator.
    assert.deepEqual(route(null, 'MEMBER'), ['ubuntu-latest']);
  });

  it('pins approval-gate.yml permissions, concurrency structure, job if, checkout, and env contract', () => {
    assert.match(gateYml, /^ {2}workflow_call:\s*$/m);
    assert.doesNotMatch(gateYml, /^ {2}pull_request_target:/m);
    assert.match(gateYml, /- 'Approval gate signal'/);
    assert.match(gateYml, /^\s*merge_group:\s*$/m);
    assert.deepEqual(extractIndentedMap(gateYml, /^permissions:\s*$/), {
      contents: "'read'",
      'pull-requests': "'read'",
      issues: "'read'",
      statuses: "'write'",
    });
    assert.match(
      gateYml,
      /ref: '\$\{\{ github\.event\.repository\.default_branch \}\}'/,
    );
    assert.match(gateYml, /sparse-checkout: '\.github\/scripts'/);
    assert.match(gateYml, /persist-credentials: false/);
    assert.match(gateYml, /set-safe-directory: false/);

    // The checkout that fetches the trusted gate script now runs on the reused
    // pool workspace. The reset above deletes .git, but a re-planted
    // .git/config or a global ~/.gitconfig survives it, so the checkout itself
    // must pin the same git/HOME hardening as the other credential-bearing
    // pool lanes (qwen-pr-safety-precheck.yml).
    const checkoutEnv = extractStepEnv(gateYml, 'Checkout trusted scripts');
    assert.equal(
      checkoutEnv.PATH,
      "'/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'",
    );
    assert.equal(checkoutEnv.HOME, "'/dev/null'");
    assert.equal(checkoutEnv.GIT_CONFIG_GLOBAL, "'/dev/null'");
    assert.equal(checkoutEnv.GIT_CONFIG_SYSTEM, "'/dev/null'");
    assert.equal(checkoutEnv.GIT_CONFIG_COUNT, "'3'");
    assert.equal(checkoutEnv.GIT_CONFIG_KEY_0, "'core.hooksPath'");
    assert.equal(checkoutEnv.GIT_CONFIG_VALUE_0, "'/dev/null'");
    assert.equal(checkoutEnv.GIT_CONFIG_KEY_1, "'core.fsmonitor'");
    assert.equal(checkoutEnv.GIT_CONFIG_VALUE_1, "'false'");
    assert.equal(checkoutEnv.GIT_CONFIG_KEY_2, "'safe.directory'");
    assert.equal(checkoutEnv.GIT_CONFIG_VALUE_2, "'${{ github.workspace }}'");
    assert.equal(checkoutEnv.GIT_CONFIG_PARAMETERS, "''");
    assert.equal(checkoutEnv.GIT_EXEC_PATH, "''");
    assert.equal(checkoutEnv.GIT_TEMPLATE_DIR, "'/dev/null'");
    assert.equal(checkoutEnv.GIT_DIR, "'${{ github.workspace }}/.git'");
    assert.equal(checkoutEnv.GIT_WORK_TREE, "'${{ github.workspace }}'");
    assert.equal(
      runsOnExpression(gateYml),
      "${{ (github.repository == ''QwenLM/qwen-code'' && vars.MAINTAINER_ECS_RUNNER_DISABLED != ''true'') && fromJSON(''[\"self-hosted\", \"linux\", \"x64\", \"ecs-qwen\"]'') || fromJSON(''[\"ubuntu-latest\"]'') }}",
    );
    assert.match(gateYml, /cancel-in-progress: false/);

    assert.equal(
      extractFoldedScalar(gateYml, /^ {6}group:\s*>-\s*$/),
      `\${{ github.event_name == 'merge_group' && format('Approval gate merge-group {0}', github.event.merge_group.head_sha) || format('Approval gate {0}', github.event.pull_request.head.sha || github.event.workflow_run.head_sha || inputs.head_sha || inputs.pr) }}`,
    );
    assert.equal(
      extractFoldedScalar(gateYml, /^ {4}if:\s*>-\s*$/),
      `\${{ github.event_name != 'workflow_run' || (github.event.workflow_run.conclusion != 'skipped' && github.event.workflow_run.conclusion != 'action_required' && (startsWith(github.event.workflow_run.display_title, 'Approval gate #') || github.event.workflow_run.pull_requests[0].number != null)) }}`,
    );

    const stepEnv = extractStepEnv(gateYml, 'Post approval status');
    const scriptEnvReads = [
      ...new Set(
        [...scriptSrc.matchAll(/\bprocess\.env\.([A-Z0-9_]+)\b/g)].map(
          (m) => m[1],
        ),
      ),
    ].sort();
    assert.deepEqual(Object.keys(stepEnv).sort(), scriptEnvReads);
    assert.equal(stepEnv.GH_TOKEN, "'${{ github.token }}'");
    assert.equal(stepEnv.PERMISSION_TOKEN, "'${{ secrets.CI_BOT_PAT }}'");
    assert.equal(
      stepEnv.APPROVAL_GATE_TEAMS,
      "'${{ vars.APPROVAL_GATE_TEAMS }}'",
    );
    assert.equal(stepEnv.REVIEW_BOT_LOGIN, "'${{ vars.REVIEW_BOT_LOGIN }}'");
    assert.equal(stepEnv.EVENT_NAME, "'${{ github.event_name }}'");
    assert.equal(stepEnv.EVENT_PR, "'${{ github.event.pull_request.number }}'");
    assert.equal(
      stepEnv.EVENT_HEAD_SHA,
      "'${{ github.event.merge_group.head_sha || github.event.pull_request.head.sha || github.event.workflow_run.head_sha || inputs.head_sha }}'",
    );
    assert.equal(
      stepEnv.EVENT_WORKFLOW_RUN_PR,
      "'${{ github.event.workflow_run.pull_requests[0].number }}'",
    );
    assert.equal(stepEnv.DISPATCH_PR, "'${{ inputs.pr }}'");
    assert.equal(
      stepEnv.SIGNAL_TITLE,
      "'${{ github.event.workflow_run.display_title }}'",
    );

    // This job now runs on the persistent ecs-qwen pool, so its gh call must
    // not read the pool's shared, writable ~/.config/gh: a planted
    // `http_unix_socket` there would receive PERMISSION_TOKEN and could forge
    // the collaborator permission this gate counts approvals with. Same
    // preamble as qwen-code-pr-review.yml's authorize gate.
    //
    // The gate job now leads with the workspace-heal and git-reset steps (both
    // `run: |-`), so the Post approval status run is no longer the unique
    // `run: |-`. Locate it by its gate-script anchor instead.
    const postRun = (() => {
      const lines = gateYml.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (!/^ {8}run:\s*\|-\s*$/.test(lines[i])) continue;
        const body = [];
        for (let j = i + 1; j < lines.length; j += 1) {
          const line = lines[j];
          if (line.trim() === '') break;
          if (line.match(/^ */)[0].length <= 8) break;
          body.push(line.trim());
        }
        if (body.join(' ').includes('node .github/scripts/approval-gate.mjs')) {
          return body.join(' ').replace(/\s+/g, ' ').trim();
        }
      }
      assert.fail('no gate run body invokes the gate script');
    })();
    assert.match(postRun, /export GH_HOST=github\.com/);
    assert.match(postRun, /if ! GH_CONFIG_DIR="\$\(mktemp -d/);
    assert.match(postRun, /could not create gh config dir/);
    assert.match(postRun, /export GH_CONFIG_DIR/);
    assert.match(postRun, /trap 'rm -rf "\$GH_CONFIG_DIR"' EXIT/);
    assert.ok(
      postRun.indexOf('export GH_HOST=github.com') <
        postRun.indexOf('node .github/scripts/approval-gate.mjs'),
      'gh has to be hardened before the gate script runs',
    );
  });

  it('registers approval-gate.test.mjs in both HELPER_TESTS lists in ci.yml', () => {
    for (const key of ['HELPER_TESTS_DEP_FREE', 'HELPER_TESTS']) {
      const line = new RegExp(`^  ${key}:\\s*'([^']+)'$`, 'm').exec(ciYml)?.[1];
      assert.ok(line, `missing ${key} in ci.yml`);
      assert.ok(
        line.split(/\s+/).includes('.github/scripts/approval-gate.test.mjs'),
        `${key} must include .github/scripts/approval-gate.test.mjs`,
      );
    }
  });
});

describe('canonicalDiffHash & no-op sync approval preservation', () => {
  const BASE = 'dddddddddddddddddddddddddddddddddddddddd';
  const makeDiff = ({
    indexRange = '1111111..2222222',
    mode = '100644',
    hunk = '@@ -10,3 +10,3 @@ function greet()',
    added = '+  return "hi";',
    extra = '',
  } = {}) =>
    [
      'diff --git a/src/greet.ts b/src/greet.ts',
      `index ${indexRange} ${mode}`,
      '--- a/src/greet.ts',
      '+++ b/src/greet.ts',
      hunk,
      ' export function greet() {',
      '-  return "hello";',
      added,
      ' }',
      extra,
    ]
      .filter((line) => line !== '')
      .join('\n');

  it('normalizes only blob index SHAs and differs on shifted line numbers or any semantic/mode/whitespace edit', () => {
    const before = canonicalDiffHash(makeDiff(), 1);
    // The blob index SHA is the only normalization: changing it while the rest
    // of the diff (including hunk offsets) stays identical must keep the hash.
    const reindexed = canonicalDiffHash(
      makeDiff({ indexRange: 'aaaaaaa..bbbbbbb' }),
      1,
    );
    assert.ok(before);
    assert.equal(reindexed, before);

    // Shifting hunk line numbers is a substantive edit (e.g. relocating the
    // change into a byte-identical duplicated block), so it must hash
    // differently and require a fresh approval rather than preserve one.
    const shifted = canonicalDiffHash(
      makeDiff({ hunk: '@@ -42,3 +48,3 @@ function greet()' }),
      1,
    );
    assert.ok(shifted);
    assert.notEqual(shifted, before);

    // Whitespace change, mode change, and function-header change must all differ.
    assert.notEqual(
      canonicalDiffHash(makeDiff({ added: '+   return "hi";' }), 1),
      before,
    );
    assert.notEqual(canonicalDiffHash(makeDiff({ mode: '100755' }), 1), before);
    assert.notEqual(
      canonicalDiffHash(
        makeDiff({ hunk: '@@ -10,3 +10,3 @@ function other()' }),
        1,
      ),
      before,
    );
  });

  it('fails closed on empty diffs, binary diffs, and file-count mismatches', () => {
    assert.equal(canonicalDiffHash('', 1), null);
    assert.equal(canonicalDiffHash(null, 1), null);
    assert.equal(canonicalDiffHash(makeDiff(), 2), null);
    assert.equal(
      canonicalDiffHash(
        'diff --git a/a.png b/a.png\nindex 111..222 100644\nBinary files a/a.png and b/a.png differ',
        1,
      ),
      null,
    );
    assert.equal(
      canonicalDiffHash(
        'diff --git a/a.bin b/a.bin\nindex 111..222 100644\nGIT binary patch\nliteral 0',
        1,
      ),
      null,
    );
    // A section truncated before its first hunk header must fail closed even
    // though the section count matches.
    assert.equal(
      canonicalDiffHash(
        [
          'diff --git a/src/greet.ts b/src/greet.ts',
          'index 1111111..2222222 100644',
          '--- a/src/greet.ts',
          '+++ b/src/greet.ts',
        ].join('\n'),
        1,
      ),
      null,
    );
    // A hunk truncated mid-body must also fail closed: the header declares
    // 3 old + 3 new lines but only two body lines arrive.
    assert.equal(
      canonicalDiffHash(
        [
          'diff --git a/src/greet.ts b/src/greet.ts',
          'index 1111111..2222222 100644',
          '--- a/src/greet.ts',
          '+++ b/src/greet.ts',
          '@@ -10,3 +10,3 @@ function greet()',
          ' export function greet() {',
          '-  return "hello";',
        ].join('\n'),
        1,
      ),
      null,
    );
  });

  it('keeps hunk counts so a header count change never hashes equal', () => {
    const valid = canonicalDiffHash(
      [
        'diff --git a/src/f.ts b/src/f.ts',
        'index 1111111..2222222 100644',
        '--- a/src/f.ts',
        '+++ b/src/f.ts',
        '@@ -1,2 +1,3 @@ f()',
        ' keep',
        '+added',
        ' tail',
      ].join('\n'),
      1,
    );
    // The same body under a 3/4 header is an incomplete hunk (its header
    // declares more lines than the body carries) and must fail closed rather
    // than hash equal to the valid 2/3 form.
    const incomplete = canonicalDiffHash(
      [
        'diff --git a/src/f.ts b/src/f.ts',
        'index 1111111..2222222 100644',
        '--- a/src/f.ts',
        '+++ b/src/f.ts',
        '@@ -1,3 +1,4 @@ f()',
        ' keep',
        '+added',
        ' tail',
      ].join('\n'),
      1,
    );
    assert.ok(valid);
    assert.equal(incomplete, null);
  });

  it('preserves a multi-file compare diff instead of failing closed', () => {
    const twoFile = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,1 +1,1 @@',
      '-old',
      '+new',
      'diff --git a/src/b.ts b/src/b.ts',
      'index 3333333..4444444 100644',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -1,1 +1,1 @@',
      '-old2',
      '+new2',
    ].join('\n');
    assert.ok(canonicalDiffHash(twoFile, 2));
  });

  it('distinguishes CRLF from LF content line endings', () => {
    const lf = canonicalDiffHash(makeDiff({ added: '+  return "hi";' }), 1);
    const crlf = canonicalDiffHash(makeDiff({ added: '+  return "hi";\r' }), 1);
    assert.ok(lf);
    assert.ok(crlf);
    assert.notEqual(lf, crlf);
  });

  it('strips only the transport newline from raw compare output, preserving a final-line CRLF content byte', () => {
    const dir = mkdtempSync(join(tmpdir(), 'approval-gate-gh-'));
    const rawDiff =
      'diff --git a/src/greet.ts b/src/greet.ts\n' +
      'index 1111111..2222222 100644\n' +
      '--- a/src/greet.ts\n' +
      '+++ b/src/greet.ts\n' +
      '@@ -1,2 +1,2 @@\n' +
      '-old\n' +
      '+new\r\n';
    const stubScript = join(dir, 'gh-stub.mjs');
    writeFileSync(
      stubScript,
      `process.stdout.write(${JSON.stringify(rawDiff)});\n`,
    );
    const shQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
    const ghBin = join(dir, 'gh');
    writeFileSync(
      ghBin,
      `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(stubScript)} "$@"\n`,
    );
    chmodSync(ghBin, 0o755);

    const prevPath = process.env.PATH;
    try {
      process.env.PATH = `${dir}${delimiter}${prevPath ?? ''}`;
      const output = defaultGh(
        [
          'api',
          '-H',
          'Accept: application/vnd.github.v3.diff',
          'repos/QwenLM/qwen-code/compare/aaaa...bbbb',
        ],
        'wf-token',
      );
      // Only the transport `\n` is stripped; the CRLF content byte survives
      // verbatim into the hash, keeping a final-line LF and CRLF distinct.
      assert.ok(output.endsWith('+new\r'), JSON.stringify(output));
      assert.ok(!output.endsWith('\n'));
    } finally {
      process.env.PATH = prevPath;
    }
  });

  it('selects only non-author, non-bot latest APPROVED reviews with valid commit SHA and submitted_at', () => {
    const reviews = [
      {
        ...review('alice', 'APPROVED', OLD),
        submitted_at: '2026-12-01T10:00:00Z',
      },
      {
        ...review('bob', 'APPROVED', OLD),
        submitted_at: '2026-12-01T10:00:00Z',
      },
      {
        ...review('bob', 'CHANGES_REQUESTED', HEAD),
        submitted_at: '2026-12-01T10:05:00Z',
      },
      {
        ...review('carol', 'APPROVED', OLD),
      },
      {
        ...review('qwen-code-review-bot', 'APPROVED', OLD),
        submitted_at: '2026-12-01T10:00:00Z',
      },
      {
        ...review('author', 'APPROVED', OLD),
        submitted_at: '2026-12-01T10:00:00Z',
      },
    ];
    assert.deepEqual(
      staleApprovalReviews(reviews, HEAD, 'author').map((r) => r.user.login),
      ['alice'],
    );
  });

  function makeSyncFixture({
    reviews = [],
    permissions = { alice: 'write' },
    events = [],
    diffs = {},
    changedFiles = 1,
    files = [{ filename: 'src/greet.ts' }],
    failEvents = false,
  } = {}) {
    const statuses = [];
    const compareCalls = [];
    let eventCalls = 0;
    const gh = (args) => {
      const endpoint = args.find((a) => a.startsWith('repos/')) ?? '';
      if (args[1] === 'graphql') return openHeads(123);
      if (endpoint === 'repos/QwenLM/qwen-code/pulls/123') {
        return JSON.stringify({
          state: 'open',
          head: { sha: HEAD },
          base: { sha: BASE },
          user: { login: 'author' },
          changed_files: changedFiles,
        });
      }
      if (endpoint.startsWith('repos/QwenLM/qwen-code/pulls/123/files')) {
        return JSON.stringify([files]);
      }
      if (endpoint.startsWith('repos/QwenLM/qwen-code/pulls/123/reviews')) {
        return JSON.stringify([reviews]);
      }
      if (endpoint.startsWith('repos/QwenLM/qwen-code/issues/123/events')) {
        eventCalls += 1;
        if (failEvents) throw new Error('HTTP 500');
        return JSON.stringify([events]);
      }
      const compareMatch =
        /^repos\/QwenLM\/qwen-code\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(
          endpoint,
        );
      if (compareMatch) {
        compareCalls.push(compareMatch[2]);
        const value = diffs[compareMatch[2]];
        if (value instanceof Error) throw value;
        return value ?? '';
      }
      const permMatch =
        /^repos\/QwenLM\/qwen-code\/collaborators\/([^/]+)\/permission$/.exec(
          endpoint,
        );
      if (permMatch) {
        return permissions[decodeURIComponent(permMatch[1])] ?? 'read';
      }
      const statusMatch =
        /^repos\/QwenLM\/qwen-code\/statuses\/([0-9a-f]{40})$/.exec(endpoint);
      if (statusMatch) {
        const state = args.find((a) => a.startsWith('state='))?.slice(6);
        const description = args
          .find((a) => a.startsWith('description='))
          ?.slice(12);
        statuses.push({ sha: statusMatch[1], state, description });
        return '{}';
      }
      throw new Error(`Unexpected gh endpoint: ${endpoint}`);
    };
    return { gh, statuses, compareCalls, getEventCalls: () => eventCalls };
  }

  it('cannot preserve a stale ordinary approval in the maintainer tier', () => {
    const fx = makeSyncFixture({
      files: [{ filename: 'packages/core/src/example.ts', changes: 1 }],
      reviews: [
        {
          ...review('alice', 'APPROVED', OLD),
          submitted_at: '2026-12-01T10:00:00Z',
        },
      ],
      diffs: { [HEAD]: makeDiff(), [OLD]: makeDiff() },
    });
    assert.equal(withTeams(fx).state, 'pending');
    assert.equal(fx.compareCalls.length, 0);
  });

  it('keeps a body-only Critical with a preserved approval until a fresh ledger clears it', () => {
    const reviews = [
      {
        ...review('alice', 'APPROVED', OLD),
        submitted_at: '2026-12-01T10:00:00Z',
      },
      {
        ...review('automation', 'COMMENTED', OLD),
        body: '<!-- qwen-review-ledger {"v":1,"findings":[{"sev":"C","file":"(body)"}]} -->',
      },
    ];
    const fx = makeSyncFixture({
      files: [{ filename: 'src/greet.ts', changes: 1 }],
      reviews,
      diffs: { [HEAD]: makeDiff(), [OLD]: makeDiff() },
    });
    assert.equal(withTeams(fx).description, '0/1 maintainer team approvals');
    reviews.push({
      ...review('automation', 'COMMENTED'),
      body: '<!-- qwen-review-ledger {"v":1,"findings":[]} -->',
    });
    assert.deepEqual(withTeams(fx).counted, ['alice']);
  });

  it('carries a body-only Critical across consecutive no-op syncs to a third equivalent revision', () => {
    const synced = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const ledger = {
      ...review('automation', 'COMMENTED', synced),
      submitted_at: '2026-12-01T10:02:00Z',
      body: '<!-- qwen-review-ledger {"v":1,"findings":[{"sev":"C","file":"(body)"}]} -->',
    };
    const reviews = [
      {
        ...review('alice', 'APPROVED', OLD),
        submitted_at: '2026-12-01T10:00:00Z',
      },
      ledger,
    ];
    const sameDiff = makeDiff();
    const fx = makeSyncFixture({
      files: [{ filename: 'src/greet.ts', changes: 1 }],
      reviews,
      diffs: { [HEAD]: sameDiff, [OLD]: sameDiff, [synced]: sameDiff },
    });
    // The approval sits on OLD and the Critical on a later no-op sync, so
    // neither the head nor the approved commit alone carries the finding.
    assert.equal(withTeams(fx).description, '0/1 maintainer team approvals');
    ledger.body = '<!-- qwen-review-ledger {"v":1,"findings":[]} -->';
    assert.deepEqual(withTeams(fx).counted, ['alice']);
  });

  it('carries a body-only Critical across a no-op sync even when a fresh review-team approval lands on HEAD', () => {
    const sameDiff = makeDiff();
    const bodyCriticalLedger = {
      ...review('automation', 'COMMENTED', OLD),
      submitted_at: '2026-12-01T10:00:00Z',
      body: '<!-- qwen-review-ledger {"v":1,"findings":[{"sev":"C","file":"(body)"}]} -->',
    };
    const fx = makeSyncFixture({
      files: [{ filename: 'src/greet.ts', changes: 1 }],
      reviews: [review('alice', 'APPROVED', HEAD), bodyCriticalLedger],
      permissions: { alice: 'write', bob: 'write' },
      diffs: { [HEAD]: sameDiff, [OLD]: sameDiff },
    });
    assert.equal(withTeams(fx).description, '0/1 maintainer team approvals');

    // A maintainer approving HEAD still satisfies the escalated tier.
    const maintainerFx = makeSyncFixture({
      files: [{ filename: 'src/greet.ts', changes: 1 }],
      reviews: [review('bob', 'APPROVED', HEAD), bodyCriticalLedger],
      permissions: { bob: 'write' },
      diffs: { [HEAD]: sameDiff, [OLD]: sameDiff },
    });
    const maintainerRes = withTeams(maintainerFx);
    assert.equal(maintainerRes.state, 'success');
    assert.equal(maintainerRes.description, '1/1 maintainer team approvals');
    assert.deepEqual(maintainerRes.counted, ['bob']);
  });

  it('fails closed when compare is unreadable for a revision carrying a body-only Critical, without escalating clean ledgers', () => {
    const synced = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const ledger = {
      ...review('automation', 'COMMENTED', synced),
      submitted_at: '2026-12-01T10:02:00Z',
      body: '<!-- qwen-review-ledger {"v":1,"findings":[{"sev":"C","file":"(body)"}]} -->',
    };
    const sameDiff = makeDiff();
    const fx = makeSyncFixture({
      files: [{ filename: 'src/greet.ts', changes: 1 }],
      reviews: [
        {
          ...review('alice', 'APPROVED', OLD),
          submitted_at: '2026-12-01T10:00:00Z',
        },
        ledger,
      ],
      diffs: {
        [HEAD]: sameDiff,
        [OLD]: sameDiff,
        [synced]: new Error('HTTP 500'),
      },
    });
    assert.equal(withTeams(fx).description, '0/1 maintainer team approvals');

    // An unreadable compare on a revision whose ledger is clean must not
    // falsely escalate the tier.
    ledger.body = '<!-- qwen-review-ledger {"v":1,"findings":[]} -->';
    const cleanRes = withTeams(fx);
    assert.equal(cleanRes.state, 'success');
    assert.equal(
      cleanRes.description,
      '1/1 review team approvals (preserved across no-op sync)',
    );
    assert.deepEqual(cleanRes.counted, ['alice']);
  });

  it('preserves a write-access approval across a no-op main merge/rebase', () => {
    const fx = makeSyncFixture({
      reviews: [
        {
          ...review('alice', 'APPROVED', OLD),
          submitted_at: '2026-12-01T10:00:00Z',
        },
      ],
      events: [
        { event: 'base_ref_changed', created_at: '2026-12-01T09:00:00Z' },
      ],
      diffs: {
        [HEAD]: makeDiff({ indexRange: 'aaaaaaa..bbbbbbb' }),
        [OLD]: makeDiff(),
      },
    });
    const res = runGate({
      repo: 'QwenLM/qwen-code',
      pr: '123',
      permissionToken: 'pat',
      gh: fx.gh,
      sleep: () => {},
      log: () => {},
    });
    assert.equal(res.state, 'success');
    assert.equal(
      res.description,
      '1/1 non-bot approvals (preserved across no-op sync)',
    );
    assert.deepEqual(res.counted, ['alice']);
    assert.equal(fx.statuses.at(-1).state, 'success');
  });

  it('rejects preservation when the diff changed, base was retargeted after approval, events fail, compare fails, or changed_files exceeds cap', () => {
    // 1. Diff actually changed (even by one space)
    const edited = makeSyncFixture({
      reviews: [
        {
          ...review('alice', 'APPROVED', OLD),
          submitted_at: '2026-12-01T10:00:00Z',
        },
      ],
      diffs: {
        [HEAD]: makeDiff({ added: '+  return "hi ";' }),
        [OLD]: makeDiff(),
      },
    });
    assert.equal(
      runGate({
        repo: 'QwenLM/qwen-code',
        pr: '123',
        permissionToken: 'pat',
        gh: edited.gh,
        sleep: () => {},
        log: () => {},
      }).state,
      'pending',
    );

    // 2. Hunk line numbers shifted (relocation into an identical block) -> fail closed
    const relocated = makeSyncFixture({
      reviews: [
        {
          ...review('alice', 'APPROVED', OLD),
          submitted_at: '2026-12-01T10:00:00Z',
        },
      ],
      diffs: {
        [HEAD]: makeDiff({ hunk: '@@ -30,3 +30,3 @@ function greet()' }),
        [OLD]: makeDiff(),
      },
    });
    assert.equal(
      runGate({
        repo: 'QwenLM/qwen-code',
        pr: '123',
        permissionToken: 'pat',
        gh: relocated.gh,
        sleep: () => {},
        log: () => {},
      }).state,
      'pending',
    );

    // 3. Base branch retargeted after approval
    const retargeted = makeSyncFixture({
      reviews: [
        {
          ...review('alice', 'APPROVED', OLD),
          submitted_at: '2026-12-01T10:00:00Z',
        },
      ],
      events: [
        { event: 'base_ref_changed', created_at: '2026-12-01T10:00:00Z' },
      ],
      diffs: { [HEAD]: makeDiff(), [OLD]: makeDiff() },
    });
    assert.equal(
      runGate({
        repo: 'QwenLM/qwen-code',
        pr: '123',
        permissionToken: 'pat',
        gh: retargeted.gh,
        sleep: () => {},
        log: () => {},
      }).state,
      'pending',
    );
    assert.equal(retargeted.compareCalls.length, 0);

    // 4. Issue events API fails -> fail closed without crashing runGate
    const eventsFailed = makeSyncFixture({
      reviews: [
        {
          ...review('alice', 'APPROVED', OLD),
          submitted_at: '2026-12-01T10:00:00Z',
        },
      ],
      failEvents: true,
      diffs: { [HEAD]: makeDiff(), [OLD]: makeDiff() },
    });
    assert.equal(
      runGate({
        repo: 'QwenLM/qwen-code',
        pr: '123',
        permissionToken: 'pat',
        gh: eventsFailed.gh,
        sleep: () => {},
        log: () => {},
      }).state,
      'pending',
    );

    // 5. Compare returns HTTP 406 (diff too large) -> fail closed without retrying
    const tooLargeErr = new Error('HTTP 406 Not Acceptable');
    const compare406 = makeSyncFixture({
      reviews: [
        {
          ...review('alice', 'APPROVED', OLD),
          submitted_at: '2026-12-01T10:00:00Z',
        },
      ],
      diffs: { [HEAD]: tooLargeErr, [OLD]: makeDiff() },
    });
    let sleepCalls = 0;
    assert.equal(
      runGate({
        repo: 'QwenLM/qwen-code',
        pr: '123',
        permissionToken: 'pat',
        gh: compare406.gh,
        sleep: () => {
          sleepCalls += 1;
        },
        log: () => {},
      }).state,
      'pending',
    );
    assert.equal(compare406.compareCalls.length, 1);
    assert.equal(sleepCalls, 0);

    // 6. changed_files exceeds MAX_COMPARE_DIFF_FILES
    assert.deepEqual(
      preservedApprovalReviews({
        repo: 'QwenLM/qwen-code',
        pr: '123',
        pull: {
          head: { sha: HEAD },
          base: { sha: BASE },
          user: { login: 'author' },
          changed_files: MAX_COMPARE_DIFF_FILES + 1,
        },
        reviews: [
          {
            ...review('alice', 'APPROVED', OLD),
            submitted_at: '2026-12-01T10:00:00Z',
          },
        ],
        permissionToken: 'pat',
        gh: () => {
          throw new Error('must not call gh above file cap');
        },
      }),
      [],
    );
  });

  it('skips compare and events API calls when a current-head approval already satisfies the gate', () => {
    const fx = makeSyncFixture({
      reviews: [
        {
          ...review('alice', 'APPROVED', OLD),
          submitted_at: '2026-12-01T09:00:00Z',
        },
        {
          ...review('bob', 'APPROVED', HEAD),
          submitted_at: '2026-12-01T10:00:00Z',
        },
      ],
      permissions: { alice: 'write', bob: 'write' },
    });
    const res = runGate({
      repo: 'QwenLM/qwen-code',
      pr: '123',
      permissionToken: 'pat',
      gh: fx.gh,
      sleep: () => {},
      log: () => {},
    });
    assert.equal(res.state, 'success');
    assert.equal(res.description, '1/1 non-bot approvals');
    assert.equal(fx.compareCalls.length, 0);
    assert.equal(fx.getEventCalls(), 0);
  });
});
