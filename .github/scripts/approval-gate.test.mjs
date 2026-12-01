import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CONTEXT,
  SIGNAL_WORKFLOW,
  approvers,
  changesSignal,
  evaluate,
  isExcludedBot,
  parseSignalTitle,
  readPermission,
  resolvePrNumber,
  runGate,
  runMergeGroup,
} from './approval-gate.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HEAD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OLD = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const review = (login, state, commitId = HEAD, type = 'User') => ({
  user: { login, type },
  state,
  commit_id: commitId,
});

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

  it('flags additions, edits, deletions and renames of the signal workflow', () => {
    assert.equal(
      changesSignal([{ filename: '.github/workflows/ci.yml' }]),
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

describe('runGate', () => {
  function makeFixture({
    pullState = 'open',
    author = 'contributor',
    changedFiles = 1,
    files = [{ filename: 'packages/core/src/index.ts' }],
    reviews = [],
    permissions = {},
    failOn = null,
    failPullTimes = 0,
  } = {}) {
    const statuses = [];
    const permissionCalls = [];
    const statusTokens = [];
    let pullCalls = 0;
    const gh = (args, token) => {
      const endpoint = args.find((a) => a.startsWith('repos/'));
      if (endpoint === 'repos/QwenLM/qwen-code/pulls/123') {
        pullCalls += 1;
        if (pullCalls <= failPullTimes) {
          throw new Error(`HTTP 502 on pull attempt ${pullCalls}`);
        }
        return JSON.stringify({
          state: pullState,
          head: { sha: HEAD },
          user: { login: author },
          changed_files: changedFiles,
        });
      }
      if (failOn && endpoint?.includes(failOn)) {
        throw new Error(`boom on ${endpoint}`);
      }
      if (endpoint === `repos/QwenLM/qwen-code/statuses/${HEAD}`) {
        const state = args
          .find((a) => a.startsWith('state='))
          .slice('state='.length);
        const context = args
          .find((a) => a.startsWith('context='))
          .slice('context='.length);
        const description = args
          .find((a) => a.startsWith('description='))
          .slice('description='.length);
        statuses.push({ state, context, description });
        statusTokens.push(token);
        return '{}';
      }
      if (endpoint === 'repos/QwenLM/qwen-code/pulls/123/files?per_page=100') {
        return JSON.stringify([files]);
      }
      if (
        endpoint === 'repos/QwenLM/qwen-code/pulls/123/reviews?per_page=100'
      ) {
        return JSON.stringify([reviews]);
      }
      const permMatch =
        /^repos\/QwenLM\/qwen-code\/collaborators\/([^/]+)\/permission$/.exec(
          endpoint ?? '',
        );
      if (permMatch) {
        const login = decodeURIComponent(permMatch[1]);
        permissionCalls.push({ login, token });
        const value = permissions[login];
        if (value === 404) {
          const err = new Error('not found');
          err.stderr = `gh: ${login} is not a user (HTTP 404)`;
          throw err;
        }
        return value ?? 'read';
      }
      throw new Error(`Unexpected gh call: ${args.join(' ')}`);
    };
    return {
      gh,
      statuses,
      permissionCalls,
      statusTokens,
      getPullCalls: () => pullCalls,
    };
  }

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

  it('retries transient first PR lookup failures and recovers automatically', () => {
    const { gh, statuses, getPullCalls } = makeFixture({
      failPullTimes: 2,
      reviews: [review('maintainer', 'APPROVED')],
      permissions: { maintainer: 'write' },
    });
    const res = runGate({
      repo: 'QwenLM/qwen-code',
      pr: '123',
      eventHeadSha: HEAD,
      permissionToken: 'pat',
      gh,
      sleep: () => {},
      log: () => {},
    });
    assert.equal(getPullCalls(), 3);
    assert.equal(res.state, 'success');
    assert.equal(statuses.at(-1).state, 'success');
  });

  it('clears stale success on eventHeadSha when the first PR lookup fails all retries', () => {
    const { gh, statuses, getPullCalls } = makeFixture({ failPullTimes: 3 });
    assert.throws(
      () =>
        runGate({
          repo: 'QwenLM/qwen-code',
          pr: '123',
          eventHeadSha: HEAD,
          permissionToken: 'pat',
          gh,
          sleep: () => {},
          log: () => {},
        }),
      /HTTP 502 on pull attempt 3/,
    );
    assert.equal(getPullCalls(), 3);
    assert.deepEqual(statuses, [
      {
        state: 'pending',
        context: CONTEXT,
        description: 'Evaluating approvals (PR lookup failed)',
      },
    ]);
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
        state: 'pending',
        context: CONTEXT,
        description: 'Evaluating approvals',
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
    assert.deepEqual(permissionCalls, [
      { login: 'external-reader', token: 'pat-secret' },
    ]);
    assert.equal(statuses.at(-1).state, 'pending');
  });

  it('accepts write, maintain, and admin non-bot approvals and tolerates 404 on another user', () => {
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
      assert.deepEqual(statuses.at(-1), {
        state: 'success',
        context: CONTEXT,
        description: '1/1 non-bot approvals',
      });
    }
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

describe('workflow wiring', () => {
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

  it('pins the signal run-name format to parseSignalTitle and stays powerless on hosted runners', () => {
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
    assert.match(signalYml, /^\s*runs-on:\s*'ubuntu-latest'$/m);
    assert.match(signalYml, /github\.event\.action == 'dismissed'/);
    assert.match(signalYml, /github\.event\.review\.state == 'approved'/);
    assert.match(
      signalYml,
      /github\.event\.review\.state == 'changes_requested'/,
    );
    assert.match(
      signalYml,
      /github\.event\.action == 'dismissed'\s*\|\|\s*\(\(github\.event\.review\.state == 'approved'\s*\|\|\s*github\.event\.review\.state == 'changes_requested'\)\s*&&\s*contains\(fromJSON\('\["OWNER", "MEMBER", "COLLABORATOR"\]'\), github\.event\.review\.author_association\)\)/,
    );
  });

  it('wires approval-gate.yml to trusted main scripts, merge_group, unified concurrency, and hosted runners', () => {
    assert.match(gateYml, /- 'Approval gate signal'/);
    assert.match(gateYml, /^\s*merge_group:\s*$/m);
    assert.match(
      gateYml,
      /ref: '\$\{\{ github\.event\.repository\.default_branch \}\}'/,
    );
    assert.match(gateYml, /sparse-checkout: '\.github\/scripts'/);
    assert.match(gateYml, /persist-credentials: false/);
    assert.match(gateYml, /runs-on: 'ubuntu-latest'/);
    assert.match(gateYml, /cancel-in-progress: false/);
    assert.match(
      gateYml,
      /format\('Approval gate merge-group \{0\}', github\.event\.merge_group\.head_sha\)/,
    );
    assert.match(
      gateYml,
      /format\('Approval gate #\{0\}', github\.event\.pull_request\.number\)/,
    );
    assert.match(
      gateYml,
      /format\('Approval gate #\{0\}', github\.event\.inputs\.pr\)/,
    );
    assert.equal(
      gateYml.match(/github\.event\.workflow_run\.conclusion != 'skipped'/g)
        ?.length,
      2,
    );
    assert.equal(
      gateYml.match(
        /github\.event\.workflow_run\.conclusion != 'action_required'/g,
      )?.length,
      2,
    );
    assert.equal(
      gateYml.match(
        /startsWith\(github\.event\.workflow_run\.display_title, 'Approval gate #'\)/g,
      )?.length,
      2,
    );
    assert.match(
      gateYml,
      /github\.event\.workflow_run\.pull_requests\[0\]\.number/,
    );
    assert.match(gateYml, /approval-gate-ignored-\{0\}/);
    assert.match(gateYml, /GH_TOKEN: '\$\{\{ github\.token \}\}'/);
    assert.match(
      gateYml,
      /PERMISSION_TOKEN: '\$\{\{ secrets\.CI_BOT_PAT \}\}'/,
    );
    assert.match(
      gateYml,
      /EVENT_HEAD_SHA: '\$\{\{ github\.event\.merge_group\.head_sha \|\| github\.event\.pull_request\.head\.sha \|\| github\.event\.workflow_run\.head_sha \}\}'/,
    );
    assert.match(
      gateYml,
      /EVENT_WORKFLOW_RUN_PR: '\$\{\{ github\.event\.workflow_run\.pull_requests\[0\]\.number \}\}'/,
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
