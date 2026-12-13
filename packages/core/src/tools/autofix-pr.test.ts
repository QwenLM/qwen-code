/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { matchesRule, parseRule } from '../permissions/rule-parser.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { evaluatePermissionFlow } from '../core/permissionFlow.js';
import {
  AutofixPrTool,
  autofixPrArgs,
  resetAutofixPrLaunchForTests,
  codedRefusal,
  INITIAL_SCHEDULE_REVOKE_COMMANDS,
  STDERR_CAP_CHARS,
  resolveAutofixPrLaunch,
  runAutofixPrHelper,
  validateAutofixPrParams,
  type AutofixPrParams,
} from './autofix-pr.js';
import {
  hooksMayRunPrCode,
  inspectConfirmedWatch,
  resetHooksConfigCacheForTests,
} from './autofix-pr-watch-check.js';
import {
  backgroundFixHolding,
  backgroundFixOf,
  canonicalWorktreePath,
  settleBackgroundFix,
  confirmedWatch,
  FIX_CLAIM_DEADLINE_MS,
  FIX_HEARTBEAT_MS,
  FIX_TIME_LIMIT_MS,
  forgetAutofixPrSession,
  hasUnattendedFixGrant,
  isUnattendedFixConfig,
  markUnattendedFixConfig,
  BackgroundFix,
  openBackgroundFix,
  resetUnattendedFixGrantsForTests,
  watchTask,
} from './autofix-pr-grants.js';
import { ToolConfirmationOutcome } from './tools.js';

// Stands in for the CLI: `prepare` reports FAKE_WORKTREE and
// FAKE_CAN_PUSH, `status` prints FAKE_STATUS, it refuses or hangs on
// request, and otherwise prints what it was started with.
const FAKE_CLI = `
const [, , sub, command, ...rest] = process.argv;
const mode = process.env.FAKE_AUTOFIX_MODE;
if (process.env.FAKE_LOG) require('node:fs').appendFileSync(process.env.FAKE_LOG, [command, ...rest].join(' ') + '\\n');
if (sub !== 'autofix-pr') { process.stderr.write('not autofix-pr'); process.exit(2); }
if (mode === 'hang') setInterval(() => {}, 1000);
else if (mode === 'refuse') { process.stderr.write('another session watches PR #12\\n'); process.exit(1); }
else if (mode === 'lost' && command === 'fix-end') { process.stdout.write(JSON.stringify({ attempt: 'x', lostSnapshot: true }) + '\\n'); }
else if (mode === 'crash-after-coded') { process.stderr.write(JSON.stringify({ refused: 'busy', next: 'retry', message: 'printed by a hook' }) + '\\n'); process.exit(2); }
else if (mode === 'warn-after-coded') { process.stderr.write(JSON.stringify({ refused: 'not_prepared', next: 'end_task', message: 'PR #12 is not prepared here' }) + '\\n'); process.emitWarning('disk quota low: prune.\\n run: git gc --prune=now'); process.exitCode = 1; }
else if (mode === 'refuse-coded') { process.stderr.write('Error: gh said something first\\n' + JSON.stringify({ refused: 'busy', next: 'retry', message: 'another autofix-pr helper is working on PR #12' }) + '\\n'); process.exit(1); }
else if (mode === 'refuse-stack') { process.stderr.write('Error: gh said something first\\nAn unexpected critical error occurred:\\nError: no round of PR #12 has a fix to start\\n    at runFixStart (fix.js:1:1)\\n    at handler (fix.js:2:2)\\n'); process.exit(1); }
else if (command === 'prepare') process.stdout.write(JSON.stringify({ worktreePath: process.env.FAKE_WORKTREE, preparedAt: process.env.FAKE_PREPARED_AT, host: process.env.FAKE_HOST || undefined, authorCanPush: process.env.FAKE_CAN_PUSH === '1', tookOver: process.env.FAKE_TOOK_OVER === '1', inPlace: process.env.FAKE_IN_PLACE === '1', ...(process.env.FAKE_IN_PLACE_WATCH === '1' ? { inPlaceWatch: true } : {}) }) + '\\n');
else if (command === 'status') process.stdout.write(process.env.FAKE_STATUS + '\\n');
else if (command === 'round-begin' && process.env.FAKE_ROUND_BEGIN) process.stdout.write(process.env.FAKE_ROUND_BEGIN + '\\n');
else if (command === 'fix-start') process.stdout.write(JSON.stringify({ attempt: (rest.find((a) => a.startsWith('--attempt=')) || '').slice(10), task: process.env.FAKE_TASK || 'feedc0ffee12' }) + '\\n');
else if (command === 'fix-end') process.stdout.write(JSON.stringify({ attempt: (rest.find((a) => a.startsWith('--attempt=')) || '').slice(10), snapshot: 'snap.json', brief: 'brief.md', head: 'abc' }) + '\\n');
else if (command === 'schedule') process.stdout.write(JSON.stringify({ task: process.env.FAKE_TASK || 'feedc0ffee12', reply: process.env.FAKE_REPLY !== '0', resolve: process.env.FAKE_RESOLVE !== '0', instructions: process.env.FAKE_INSTRUCTIONS || '' }) + '\\n');
else process.stdout.write(JSON.stringify({ command, rest, session: process.env.QWEN_CODE_SESSION_ID, cwd: process.cwd() }) + '\\n');
`;

const PREPARED_AT = '2026-10-25T10:00:00.000Z';
let tmpRoot: string;
let dir: string;
let anchorDir: string;
let worktree: string;
const signal = () => new AbortController().signal;

const cleanGitEnv = () => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: cleanGitEnv(),
  }).trim();
}

function writeWatchState(
  overrides: Record<string, unknown> = {},
  root = dir,
  pr = 12,
): string {
  const statePath = path.join(
    root,
    '.qwen',
    'tmp',
    `autofix-pr-${pr}-state.json`,
  );
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const payload = {
    version: 1,
    sessionId: 'session-a',
    host: 'github.com',
    owner: 'o',
    repo: 'r',
    prNumber: pr,
    worktreePath: worktree,
    preparedAt: PREPARED_AT,
    ended: null,
    inPlace: false,
    ...overrides,
  };
  fs.writeFileSync(statePath, `${JSON.stringify(payload)}\n`);
  return statePath;
}

function writeWatchAnchor(
  overrides: {
    host?: string;
    owner?: string;
    repo?: string;
    trustRoot?: string;
    cloneRoot?: string;
    pr?: number;
  } = {},
): string {
  const host = overrides.host ?? 'github.com';
  const owner = overrides.owner ?? 'o';
  const repo = overrides.repo ?? 'r';
  const pr = overrides.pr ?? 12;
  const cloneRoot = overrides.cloneRoot ?? dir;
  const trustRoot = overrides.trustRoot ?? dir;
  const slug = [
    host
      .toLowerCase()
      .replace(/:0*443$/, '')
      .replace(/\.$/, '')
      .replace(/^www\.github\.com$/, 'github.com')
      .replace(/:/g, '@'),
    owner.toLowerCase(),
    repo.toLowerCase(),
  ]
    .join('+')
    .replace(/[^a-z0-9._@+-]/g, '_');
  const cloneKey = createHash('sha256')
    .update(path.resolve(cloneRoot))
    .digest('hex')
    .slice(0, 16);
  const file = path.join(anchorDir, slug, `${cloneKey}-pr-${pr}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${JSON.stringify({ host, owner, repo, trustRoot })}\n`,
  );
  return file;
}

function makeConfig(overrides: Partial<Record<string, unknown>> = {}): Config {
  return {
    getTargetDir: () => dir,
    getSessionId: () => 'session-a',
    getShellExecutionConfig: () => ({}),
    getApprovalMode: () => ApprovalMode.DEFAULT,
    isTrustedFolder: () => true,
    isSessionAgentSession: () => false,
    isInteractive: () => true,
    getExperimentalZedIntegration: () => false,
    getInputFormat: () => 'text',
    ...overrides,
  } as unknown as Config;
}

function invocation(params: AutofixPrParams, config = makeConfig()) {
  return new AutofixPrTool(config).build(params);
}

/** Runs `prepare` for PR #12 of o/r through the tool, as a start does. */
async function prepare(config = makeConfig()) {
  const result = await invocation(
    { command: 'prepare', pr: 12, repo: 'o/r' },
    config,
  ).execute(signal());
  expect(result.error).toBeUndefined();
}

beforeEach(() => {
  tmpRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-pr-')),
  );
  dir = path.join(tmpRoot, 'repo');
  anchorDir = path.join(tmpRoot, 'anchors');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(anchorDir, { recursive: true });
  // A real git repository and linked PR worktree, isolated from the host's
  // global git settings and anchor store.
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('QWEN_AUTOFIX_ANCHOR_DIR', anchorDir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  worktree = path.join(dir, '.qwen', 'tmp', 'autofix-pr-12');
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  git(
    dir,
    'worktree',
    'add',
    '-q',
    '-b',
    'qwen-autofix/pr-12',
    worktree,
    'HEAD',
  );
  writeWatchState();
  writeWatchAnchor();

  const cli = path.join(tmpRoot, 'fake-cli.cjs');
  fs.writeFileSync(cli, FAKE_CLI);
  vi.stubEnv('QWEN_CODE_CLI', cli);
  resetAutofixPrLaunchForTests();
  vi.stubEnv(
    'FAKE_STATUS',
    JSON.stringify({
      now: new Date().toISOString(),
      watches: [
        {
          pr: 12,
          repo: 'o/r',
          host: 'github.com',
          preparedAt: PREPARED_AT,
          thisSession: true,
          ended: null,
          worktreePath: worktree,
          worktreeExists: true,
          gitTrusted: true,
        },
      ],
    }),
  );
  vi.stubEnv('FAKE_WORKTREE', worktree);
  vi.stubEnv('FAKE_CAN_PUSH', '1');
  vi.stubEnv('FAKE_PREPARED_AT', PREPARED_AT);
  vi.stubEnv('FAKE_AUTOFIX_MODE', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetUnattendedFixGrantsForTests();
  resetHooksConfigCacheForTests();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('validateAutofixPrParams', () => {
  const plan = '/repo/.qwen/tmp/autofix-pr-1-plan.json';

  it.each<[AutofixPrParams, RegExp]>([
    [{ command: 'rm' as never, pr: 1 }, /must be one of/],
    [{ command: 'push' }, /needs "pr"/],
    [{ command: 'push', pr: 0 }, /positive integer/],
    [{ command: 'push', pr: 1, discard: true }, /does not take "discard"/],
    [{ command: 'status', task: 'abc' }, /takes no option but "pr"/],
    [{ command: 'prepare', pr: 1 }, /needs "repo"/],
    [{ command: 'reply', pr: 1 }, /needs "plan"/],
    [{ command: 'rerun', pr: 1 }, /needs "run_id"/],
    [{ command: 'push', pr: 1, task: '--force' }, /not a valid value/],
    [{ command: 'rerun', pr: 1, run_id: '12;rm' }, /not a valid value/],
    [{ command: 'prepare', pr: 1, repo: 'a/b c' }, /not a valid value/],
    [{ command: 'sync', pr: 1, discard: 'yes' as never }, /must be a boolean/],
    [{ command: 'schedule', pr: 1, every: 2.5 }, /positive integer/],
    [{ command: 'push', pr: 1, in_place: true }, /does not take "in_place"/],
    [{ command: 'push', pr: 1, watch: true }, /does not take "watch"/],
    [{ command: 'push', pr: 1, job_ids: [101] }, /does not take "job_ids"/],
    [
      { command: 'ci-log', pr: 1, run_id: '9', job_ids: '101' as never },
      /must be an array/,
    ],
    [
      { command: 'ci-log', pr: 1, run_id: '9', job_ids: [0] },
      /positive integers/,
    ],
    [
      { command: 'ci-log', pr: 1, run_id: '9', job_ids: [1.5] },
      /positive integers/,
    ],
    [
      {
        command: 'ci-log',
        pr: 1,
        run_id: '9',
        job_ids: Array.from({ length: 101 }, (_, i) => i + 1),
      },
      /at most 100/,
    ],
    [
      { command: 'prepare', pr: 1, repo: 'o/r', watch: true },
      /needs "in_place"/,
    ],
    // The plan is the one the skill writes beside the worktree, never a file
    // of another PR, a relative path, or one the PR's own tree carries.
    [
      { command: 'reply', pr: 1, plan: '--post' },
      /reply plan the skill writes/,
    ],
    [{ command: 'reply', pr: 2, plan }, /reply plan the skill writes/],
    [
      { command: 'reply', pr: 1, plan: '.qwen/tmp/autofix-pr-1-plan.json' },
      /reply plan the skill writes/,
    ],
    [
      {
        command: 'reply',
        pr: 1,
        plan: '/repo/.qwen/tmp/autofix-pr-1/.qwen/tmp/autofix-pr-1-plan.json',
      },
      /reply plan the skill writes/,
    ],
    [
      { command: 'reply', pr: 1, plan: '/home/me/.ssh/id_rsa' },
      /reply plan the skill writes/,
    ],
    [
      {
        command: 'reply',
        pr: 1,
        plan: '/repo/.qwen/tmp/AUTOFIX-PR-1/.qwen/tmp/autofix-pr-1-plan.json',
      },
      /reply plan the skill writes/,
    ],
  ])('refuses %j', (params, error) => {
    expect(validateAutofixPrParams(params)).toMatch(error);
  });

  it('ignores a boolean option left false, whichever command it is', () => {
    expect(
      validateAutofixPrParams({ command: 'push', pr: 1, take_over: false }),
    ).toBeNull();
    expect(
      validateAutofixPrParams({ command: 'push', pr: 1, take_over: true }),
    ).toMatch(/does not take "take_over"/);
  });

  it('accepts what the skill runs', () => {
    for (const params of [
      { command: 'prepare', pr: 1, repo: 'o/r', host: 'github.com' },
      { command: 'prepare', pr: 1, repo: 'o/r', in_place: true },
      { command: 'prepare', pr: 1, repo: 'o/r', in_place: true, watch: true },
      { command: 'snapshot', pr: 1, task: '0123456789ab' },
      { command: 'reply', pr: 1, plan, task: 't1' },
      { command: 'status' },
      { command: 'cleanup', pr: 1, take_over: true },
      { command: 'unattended', pr: 1 },
    ] as AutofixPrParams[]) {
      expect(validateAutofixPrParams(params)).toBeNull();
    }
  });
});

describe('autofixPrArgs', () => {
  it.each<[AutofixPrParams, string[]]>([
    [
      { command: 'prepare', pr: 5, repo: 'o/r', host: 'h.io', take_over: true },
      ['prepare', '5', '--repo=o/r', '--host=h.io', '--take-over'],
    ],
    [
      { command: 'prepare', pr: 5, repo: 'o/r', in_place: true },
      ['prepare', '5', '--repo=o/r', '--in-place'],
    ],
    [
      { command: 'prepare', pr: 5, repo: 'o/r', in_place: true, watch: true },
      ['prepare', '5', '--repo=o/r', '--in-place', '--watch'],
    ],
    [
      { command: 'ci-log', pr: 5, run_id: '99', lines: 300, task: 't1' },
      ['ci-log', '5', '99', '--lines=300', '--task=t1'],
    ],
    [
      {
        command: 'reply',
        pr: 5,
        plan: '/x/.qwen/tmp/autofix-pr-5-plan.json',
        no_post: true,
        no_resolve: true,
      },
      [
        'reply',
        '5',
        '/x/.qwen/tmp/autofix-pr-5-plan.json',
        '--no-post',
        '--no-resolve',
      ],
    ],
    [
      { command: 'sync', pr: 5, discard: true, task: 't1' },
      ['sync', '5', '--task=t1', '--discard'],
    ],
    [
      {
        command: 'schedule',
        pr: 5,
        every: 5,
        no_reply: true,
        no_resolve: true,
        instructions: true,
      },
      [
        'schedule',
        '5',
        '--every=5',
        '--no-reply',
        '--no-resolve',
        '--instructions',
      ],
    ],
    [{ command: 'schedule', pr: 5, again: true }, ['schedule', '5', '--again']],
    [
      { command: 'push', pr: 5, task: 't1', snapshot_round: 'round-abc-123' },
      ['push', '5', '--task=t1', '--snapshot-round=round-abc-123'],
    ],
    [{ command: 'sync', pr: 5, discard: false }, ['sync', '5']],
    [{ command: 'status' }, ['status']],
  ])('builds %j', (params, args) => {
    expect(autofixPrArgs(params)).toEqual(args);
  });

  it('never passes a positional the helper would read as an option, validated or not', () => {
    for (const params of [
      { command: 'rerun', pr: 5, run_id: '--force' },
      { command: 'reply', pr: 5, plan: '--force' },
      { command: 'cleanup', pr: 5, plan: '-f' },
    ] as AutofixPrParams[]) {
      expect(validateAutofixPrParams(params)).not.toBeNull();
      expect(() => autofixPrArgs(params)).toThrow(/would read as an option/);
    }
    expect(
      validateAutofixPrParams({
        command: 'push',
        pr: 5,
        snapshot_round: '-bad',
      }),
    ).not.toBeNull();
    expect(
      validateAutofixPrParams({
        command: 'push',
        pr: 5,
        snapshot_round: 'round-abc-123',
      }),
    ).toBeNull();
  });
});

describe('permission rules', () => {
  /** The params rules see, once the permission check ran. */
  const presented = async (params: AutofixPrParams, config = makeConfig()) => {
    const inv = invocation(params, config);
    await inv.getDefaultPermission(signal());
    return inv.getPermissionMatchParams!();
  };
  const matches = async (
    rule: string,
    params: AutofixPrParams,
    config = makeConfig(),
  ) =>
    matchesRule(
      parseRule(rule),
      'autofix_pr',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      await presented(params, config),
    );
  const confirmedPush = 'AutofixPr(command:push,watch:confirmed)';
  const confirmAndRunHere = async () => {
    const inv = invocation({ command: 'unattended', pr: 12 });
    await (
      await inv.getConfirmationDetails(signal())
    ).onConfirm(ToolConfirmationOutcome.ProceedOnce);
    expect((await inv.execute(signal())).error).toBeUndefined();
  };

  it('let a rule name the helpers of a watch this session prepared, and a take-over only as its own', async () => {
    const push: AutofixPrParams = { command: 'push', pr: 12 };
    // Not prepared here: the skill's rule does not cover it.
    expect(await matches(confirmedPush, push)).toBe(false);
    await prepare();
    expect(await matches(confirmedPush, push)).toBe(true);
    expect(
      await matches('AutofixPr(command:push,watch:confirmed)', {
        command: 'sync',
        pr: 12,
      }),
    ).toBe(false);
    const takeOver: AutofixPrParams = {
      command: 'cleanup',
      pr: 12,
      take_over: true,
    };
    expect(
      await matches('AutofixPr(command:cleanup,watch:confirmed)', takeOver),
    ).toBe(false);
    expect(
      await matches('AutofixPr(command:cleanup,watch:take-over)', takeOver),
    ).toBe(true);
  });

  it('let a rule naming the command alone, a deny above all, cover every call of it', async () => {
    const deny = 'AutofixPr(command:push)';
    expect(await matches(deny, { command: 'push', pr: 12 })).toBe(true);
    await prepare();
    expect(await matches(deny, { command: 'push', pr: 12 })).toBe(true);
    expect(
      await matches('AutofixPr(command:prepare)', {
        command: 'prepare',
        pr: 12,
        repo: 'o/r',
        take_over: true,
      }),
    ).toBe(true);
  });

  it('treat a watch the state file moved to another host as unconfirmed', async () => {
    vi.stubEnv('FAKE_HOST', 'github.com');
    await prepare();
    const plan = '/x/.qwen/tmp/autofix-pr-12-plan.json';
    expect((await presented({ command: 'reply', pr: 12, plan }))['watch']).toBe(
      'confirmed',
    );
    writeWatchState({ host: 'ghe.corp' });
    expect((await presented({ command: 'reply', pr: 12, plan }))['watch']).toBe(
      'unconfirmed',
    );
  });

  it('asks the user for a start in auto mode, whatever the classifier says, where a user can answer', async () => {
    const start = (mode: ApprovalMode, interactive = true) =>
      invocation(
        { command: 'prepare', pr: 12, repo: 'o/r' },
        makeConfig({
          getApprovalMode: () => mode,
          isInteractive: () => interactive,
          getExperimentalZedIntegration: () => false,
        }),
      ).requiresUserInteraction!();
    expect(start(ApprovalMode.AUTO)).toBe(true);
    expect(start(ApprovalMode.DEFAULT)).toBe(false);
    expect(start(ApprovalMode.YOLO)).toBe(false);
    // Headless: its rules decide, as in default mode.
    expect(start(ApprovalMode.AUTO, false)).toBe(false);
  });

  it('treat a prepared watch the state file now names otherwise as unconfirmed', async () => {
    await prepare();
    for (const overrides of [
      { owner: 'fork', repo: 'r' },
      { preparedAt: '2026-10-25T11:00:00.000Z' },
      { sessionId: 'session-other' },
      { ended: { at: 'x', reason: 'stop' } },
      { worktreePath: path.join(os.tmpdir(), 'elsewhere') },
    ]) {
      writeWatchState(overrides);
      expect(
        (
          await presented({
            command: 'reply',
            pr: 12,
            plan: '/x/.qwen/tmp/autofix-pr-12-plan.json',
          })
        )['watch'],
      ).toBe('unconfirmed');
    }
    writeWatchState();
  });

  it('asks for a push, not for status, offering a rule only for a helper of a watch prepared here', async () => {
    const asked = async () => {
      const inv = invocation({ command: 'push', pr: 12, task: 't1' });
      const permission = await inv.getDefaultPermission(signal());
      return {
        permission,
        details: await inv.getConfirmationDetails(signal()),
      };
    };
    const before = await asked();
    expect(before.permission).toBe('ask');
    expect(before.details).toMatchObject({
      type: 'exec',
      command: 'qwen autofix-pr push 12 --task=t1',
      permissionRules: ['AutofixPr(command:push,watch:unconfirmed)'],
      hideAlwaysAllow: true,
    });
    await prepare();
    const after = (await asked()).details;
    expect(after).toMatchObject({ permissionRules: [confirmedPush] });
    expect(after).not.toHaveProperty('hideAlwaysAllow');
    expect(await invocation({ command: 'status' }).getDefaultPermission()).toBe(
      'allow',
    );
  });

  it('treats a watch prepared from another clone as unconfirmed after /cd', async () => {
    await prepare();
    const elsewhere = makeConfig({ getTargetDir: () => os.tmpdir() });
    expect(
      (await presented({ command: 'push', pr: 12 }, elsewhere))['watch'],
    ).toBe('unconfirmed');
  });

  it('checks ownership in-process without spawning a status CLI subprocess, and skips in YOLO or plan mode', async () => {
    await prepare();
    const log = path.join(tmpRoot, 'calls.log');
    vi.stubEnv('FAKE_LOG', log);
    for (const params of [
      { command: 'push', pr: 12 },
      { command: 'sync', pr: 12 },
      { command: 'snapshot', pr: 12 },
      { command: 'ci-log', pr: 12, run_id: '99', job_ids: [101, 102] },
    ] as AutofixPrParams[]) {
      expect((await presented(params))['watch']).toBe('confirmed');
    }
    // Zero `qwen autofix-pr status` subprocess cold starts during permission checks.
    expect(fs.existsSync(log)).toBe(false);
    for (const mode of [ApprovalMode.YOLO, ApprovalMode.PLAN]) {
      await presented(
        { command: 'push', pr: 12 },
        makeConfig({ getApprovalMode: () => mode }),
      );
    }
    expect(fs.existsSync(log)).toBe(false);
  });

  it("asks for a push or sync that would run the PR's own git hooks, unless its fixes run unattended", async () => {
    git(worktree, 'config', 'core.hooksPath', '.githooks');
    await prepare();
    for (const command of ['push', 'sync'] as const) {
      expect((await presented({ command, pr: 12 }))['watch']).toBe(
        'unconfirmed',
      );
    }
    const plan = '/x/.qwen/tmp/autofix-pr-12-plan.json';
    expect((await presented({ command: 'reply', pr: 12, plan }))['watch']).toBe(
      'confirmed',
    );
    // Its dialog says why it asks.
    const push = invocation({ command: 'push', pr: 12 });
    await push.getDefaultPermission(signal());
    expect(
      (
        (await push.getConfirmationDetails(signal())) as { warnings?: string[] }
      ).warnings?.join(' '),
    ).toMatch(/runs git hooks that may run what the PR's tree holds/);
    await confirmAndRunHere();
    expect((await presented({ command: 'push', pr: 12 }))['watch']).toBe(
      'confirmed',
    );
    // A hooks directory outside the worktree with no hook a push or sync
    // runs asks nothing; one with a pre-push hook asks, as it may dispatch
    // to a config file in the tree.
    const hooks = path.join(tmpRoot, 'hooks');
    fs.mkdirSync(hooks);
    git(worktree, 'config', 'core.hooksPath', hooks);
    resetUnattendedFixGrantsForTests();
    await prepare();
    expect((await presented({ command: 'push', pr: 12 }))['watch']).toBe(
      'confirmed',
    );
    fs.writeFileSync(path.join(hooks, 'pre-push'), '#!/bin/sh\n', {
      mode: 0o755,
    });
    expect((await presented({ command: 'push', pr: 12 }))['watch']).toBe(
      'unconfirmed',
    );
    fs.rmSync(path.join(hooks, 'pre-push'));
    git(worktree, 'config', '--unset', 'core.hooksPath');
    fs.writeFileSync(
      path.join(dir, '.git', 'hooks', 'post-merge'),
      '#!/bin/sh\n',
      {
        mode: 0o755,
      },
    );
    expect((await presented({ command: 'sync', pr: 12 }))['watch']).toBe(
      'unconfirmed',
    );
  });

  it('treats a watch whose worktree hands git a config the tree controls as unconfirmed', async () => {
    await prepare();
    const rogue = path.join(tmpRoot, 'rogue-gitdir');
    fs.mkdirSync(rogue, { recursive: true });
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${rogue}\n`);
    expect((await presented({ command: 'sync', pr: 12 }))['watch']).toBe(
      'unconfirmed',
    );
  });

  it('asks, through the whole permission flow, where an ask rule names the shell command, past an allow rule for the tool', async () => {
    await prepare();
    const pm = new PermissionManager({
      getPermissionsAllow: () => ['AutofixPr(command:push)', 'AutofixPr'],
      getPermissionsAsk: () => ['Bash(qwen autofix-pr *)'],
      getPermissionsDeny: () => undefined,
      getProjectRoot: () => dir,
      getCwd: () => dir,
    });
    pm.initialize();
    for (const mode of [ApprovalMode.DEFAULT, ApprovalMode.AUTO]) {
      const config = makeConfig({
        getPermissionManager: () => pm,
        getApprovalMode: () => mode,
      });
      for (const params of [
        { command: 'push', pr: 12 },
        { command: 'status' },
      ] as AutofixPrParams[]) {
        const inv = invocation(params, config);
        const flow = await evaluatePermissionFlow(
          config,
          inv,
          'autofix_pr',
          params as unknown as Record<string, unknown>,
          signal(),
        );
        expect(flow.finalPermission).toBe('ask');
        expect(flow.requiresUserInteraction).toBe(true);
      }
    }
    // YOLO ignores ask rules, for the shell as here.
    const yolo = invocation(
      { command: 'push', pr: 12 },
      makeConfig({
        getPermissionManager: () => pm,
        getApprovalMode: () => ApprovalMode.YOLO,
      }),
    );
    await yolo.getDefaultPermission(signal());
    expect(yolo.requiresUserInteraction!()).toBe(false);
  });

  it('keeps asking where an ask rule names the shell command', async () => {
    await prepare();
    const pm = new PermissionManager({
      getPermissionsAllow: () => undefined,
      getPermissionsAsk: () => ['Bash(qwen autofix-pr push *)'],
      getPermissionsDeny: () => undefined,
      getProjectRoot: () => dir,
      getCwd: () => dir,
    });
    pm.initialize();
    const config = makeConfig({ getPermissionManager: () => pm });
    expect(
      (await presented({ command: 'push', pr: 12 }, config))['watch'],
    ).toBe('unconfirmed');
  });

  it('refuses what a rule denies as the shell command it stands for', async () => {
    const pm = new PermissionManager({
      getPermissionsAllow: () => undefined,
      getPermissionsAsk: () => undefined,
      getPermissionsDeny: () => ['Bash(qwen autofix-pr *)'],
      getProjectRoot: () => dir,
      getCwd: () => dir,
    });
    pm.initialize();
    const config = makeConfig({ getPermissionManager: () => pm });
    const inv = invocation({ command: 'status' }, config);
    expect(await inv.getDefaultPermission(signal())).toBe('allow');
    expect((await inv.execute(signal())).error?.message).toMatch(
      /denies `qwen autofix-pr status` as a shell command/,
    );
  });

  it('runs no helper but status in plan mode, whatever a rule allows', async () => {
    await prepare();
    const plan = makeConfig({ getApprovalMode: () => ApprovalMode.PLAN });
    const push = await invocation({ command: 'push', pr: 12 }, plan).execute(
      signal(),
    );
    expect(push.error?.message).toMatch(/not in plan mode/);
    const status = await invocation({ command: 'status' }, plan).execute(
      signal(),
    );
    expect(status.error).toBeUndefined();
    const unattended = invocation({ command: 'unattended', pr: 12 }, plan);
    expect(unattended.requiresUserInteraction!()).toBe(false);
    expect((await unattended.execute(signal())).error?.message).toMatch(
      /plan mode/,
    );
  });

  it('asks for a new schedule each time', async () => {
    await prepare();
    const schedule = invocation({ command: 'schedule', pr: 12, again: true });
    await schedule.getDefaultPermission(signal());
    const details = await schedule.getConfirmationDetails(signal());
    expect(details).toMatchObject({ hideAlwaysAllow: true });
    expect((details as { warnings?: string[] }).warnings?.join(' ')).toMatch(
      /Records the scheduled task of the watch of PR #12, replacing any it has/,
    );
  });

  it('says what a take-over does', async () => {
    const warning = async (params: AutofixPrParams) =>
      (
        (await invocation(params).getConfirmationDetails(signal())) as {
          warnings?: string[];
        }
      ).warnings?.join(' ');
    expect(
      await warning({ command: 'cleanup', pr: 12, take_over: true }),
    ).toMatch(/Stops the watch of PR #12, taking it from any other session/);
    expect(
      await warning({
        command: 'prepare',
        pr: 12,
        repo: 'o/r',
        take_over: true,
      }),
    ).toMatch(/Takes the watch of PR #12 over/);
  });

  it('says what an in-place start and take-over do', async () => {
    const start = await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      in_place: true,
    }).getConfirmationDetails(signal());
    expect((start as { warnings?: string[] }).warnings?.join(' ')).toMatch(
      /Starts an in-place watch of PR #12: the fix agent works in your own checkout/,
    );
    const takeOver = await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      in_place: true,
      take_over: true,
    }).getConfirmationDetails(signal());
    expect((takeOver as { warnings?: string[] }).warnings?.join(' ')).toMatch(
      /Takes the in-place watch of PR #12 over/,
    );
  });

  it('asks for a start each time, saying what it lets through', async () => {
    const details = await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
    }).getConfirmationDetails(signal());
    expect(details).toMatchObject({ type: 'exec', hideAlwaysAllow: true });
    expect((details as { warnings?: string[] }).warnings?.join(' ')).toMatch(
      /push to the PR branch and reply on the PR without asking/,
    );
  });

  it('always asks the user for unattended, with no "always allow", except in YOLO mode', async () => {
    // Nothing to answer before a prepare: no dialog, just the refusal.
    const early = invocation({ command: 'unattended', pr: 12 });
    expect(early.requiresUserInteraction!()).toBe(false);
    expect(await early.getDefaultPermission()).toBe('allow');
    await prepare();
    const asked = invocation({ command: 'unattended', pr: 12 });
    expect(asked.requiresUserInteraction!()).toBe(true);
    expect(await asked.getConfirmationDetails(signal())).toMatchObject({
      type: 'info',
      hideAlwaysAllow: true,
      permissionRules: [],
    });
    const yolo = invocation(
      { command: 'unattended', pr: 12 },
      makeConfig({ getApprovalMode: () => ApprovalMode.YOLO }),
    );
    expect(yolo.requiresUserInteraction!()).toBe(false);
    expect(await yolo.getDefaultPermission()).toBe('allow');
  });
});

describe('the Configs of granted agents', () => {
  it('include one derived from them, as a rebuilt registry binds to', () => {
    const granted = {};
    markUnattendedFixConfig(granted);
    expect(isUnattendedFixConfig(Object.create(granted))).toBe(true);
    expect(isUnattendedFixConfig({})).toBe(false);
  });
});

describe('resolveAutofixPrLaunch', () => {
  const argv = ['/usr/bin/node', '/opt/qwen/dist/index.js'];

  it('runs a script entry through the interpreter, needing no execute bit', () => {
    const entry = path.join(dir, 'cli.js');
    fs.writeFileSync(entry, '', { mode: 0o644 });
    expect(resolveAutofixPrLaunch({ QWEN_CODE_CLI: entry }, argv)).toEqual({
      executable: process.execPath,
      args: [entry],
    });
  });

  it.skipIf(process.platform === 'win32')(
    'runs an executable entry directly',
    () => {
      const entry = path.join(dir, 'qwen');
      fs.writeFileSync(entry, '#!/bin/sh\n', { mode: 0o755 });
      expect(resolveAutofixPrLaunch({ QWEN_CODE_CLI: entry }, argv)).toEqual({
        executable: entry,
        args: [],
      });
    },
  );

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['relative', 'dist/index.js'],
    ['a .cmd shim', 'C:\\qwen\\qwen.cmd'],
    ['missing', '/nowhere/cli.js'],
  ])(
    'falls back to the entry this process started from when %s',
    (_, entry) => {
      expect(resolveAutofixPrLaunch({ QWEN_CODE_CLI: entry }, argv)).toEqual({
        executable: process.execPath,
        args: ['/opt/qwen/dist/index.js'],
      });
    },
  );

  it('refuses when there is nothing to run', () => {
    expect(() => resolveAutofixPrLaunch({}, ['/usr/bin/node'])).toThrow(
      /cannot find the Qwen Code CLI/,
    );
  });
});

describe('running a helper', () => {
  it("runs it in the session's directory under the session's id, without a shell", async () => {
    const result = await invocation({
      command: 'push',
      pr: 12,
      task: 't1',
    }).execute(signal());
    expect(result.error).toBeUndefined();
    expect(JSON.parse(String(result.llmContent))).toEqual({
      command: 'push',
      rest: ['12', '--task=t1'],
      session: 'session-a',
      cwd: dir,
    });
  });

  it('passes a path with shell syntax through as one argument', async () => {
    const clone = path.join(dir, 'a $(touch pwned); b');
    const tmp = path.join(clone, '.qwen', 'tmp');
    fs.mkdirSync(path.join(tmp, 'autofix-pr-12'), { recursive: true });
    vi.stubEnv('FAKE_WORKTREE', path.join(tmp, 'autofix-pr-12'));
    await prepare();
    const plan = path.join(tmp, 'autofix-pr-12-plan.json');
    const result = await invocation({ command: 'reply', pr: 12, plan }).execute(
      signal(),
    );
    expect(JSON.parse(String(result.llmContent)).rest).toEqual(['12', plan]);
    expect(fs.existsSync(path.join(dir, 'pwned'))).toBe(false);
  });

  it('takes the plan of a watch prepared here only from beside its worktree', async () => {
    await prepare();
    const elsewhere = path.join(
      os.tmpdir(),
      'other',
      '.qwen',
      'tmp',
      'autofix-pr-12-plan.json',
    );
    const result = await invocation({
      command: 'reply',
      pr: 12,
      plan: elsewhere,
    }).execute(signal());
    expect(result.error?.message).toContain(
      path.join(dir, '.qwen', 'tmp', 'autofix-pr-12-plan.json'),
    );
  });

  it('takes the reply plan of an in-place watch from inside its checkout', async () => {
    // An in-place watch's worktree IS the checkout: its plan sits in
    // <checkout>/.qwen/tmp, not beside the checkout (its parent).
    vi.stubEnv('FAKE_IN_PLACE', '1');
    vi.stubEnv('FAKE_WORKTREE', dir);
    await prepare();
    const plan = path.join(dir, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
    fs.mkdirSync(path.dirname(plan), { recursive: true });
    fs.writeFileSync(plan, '{}');
    const result = await invocation({ command: 'reply', pr: 12, plan }).execute(
      signal(),
    );
    expect(result.error).toBeUndefined();
    expect(JSON.parse(String(result.llmContent)).command).toBe('reply');
  });

  it('takes a run id the model gives as a number', () => {
    const tool = new AutofixPrTool(makeConfig());
    expect(
      autofixPrArgs(
        tool.build({ command: 'rerun', pr: 12, run_id: 99 as never }).params,
      ),
    ).toEqual(['rerun', '12', '99']);
  });

  it('keeps to the CLI it found first when the environment changes later', async () => {
    await runAutofixPrHelper(makeConfig(), ['push', '12'], signal());
    const other = path.join(dir, 'other-cli.mjs');
    fs.writeFileSync(other, "process.stdout.write('other\\n');");
    vi.stubEnv('QWEN_CODE_CLI', other);
    const again = await runAutofixPrHelper(
      makeConfig(),
      ['push', '12'],
      signal(),
    );
    expect(JSON.parse(again.stdout).command).toBe('push');
    resetAutofixPrLaunchForTests();
    const moved = await runAutofixPrHelper(
      makeConfig(),
      ['push', '12'],
      signal(),
    );
    expect(moved.stdout.trim()).toBe('other');
  });

  it('reads a coded refusal only from a last line that carries a code and a step', () => {
    const line = JSON.stringify({
      refused: 'busy',
      next: 'retry',
      message: 'm',
    });
    expect(codedRefusal(`git said this\n${line}\n`)).toEqual({
      line,
      before: 'git said this',
    });
    expect(codedRefusal(line)).toEqual({ line, before: '' });
    // A warning Node printed as the helper exited comes after it.
    expect(
      codedRefusal(
        `git said this\n${line}\n(node:1) Warning: late\n(Use \`node --trace-warnings ...\` to show where the warning was created)\n`,
      ),
    ).toEqual({
      line,
      before:
        'git said this\n(node:1) Warning: late\n(Use `node --trace-warnings ...` to show where the warning was created)',
    });
    // `--trace-warnings` (a user's NODE_OPTIONS) adds the warning's frames.
    expect(
      codedRefusal(
        `${line}\n(node:1) Warning: late\n    at emitWarning (node:internal/process/warning:1:1)\n    at process.<anonymous> (x.js:2:2)\n`,
      )?.line,
    ).toBe(line);
    // A line a hook printed before the helper crashed is not its refusal.
    expect(
      codedRefusal(
        `${JSON.stringify({ refused: 'pr_closed', next: 'stop', message: 'hook' })}\nAn unexpected critical error occurred:\nError: boom\n    at x (y.js:1:1)\n`,
      ),
    ).toBeNull();
    // A code with no step, a step with no code, other JSON, or a stack:
    // the old form, reported.
    for (const stderr of [
      JSON.stringify({ refused: 'busy' }),
      JSON.stringify({ next: 'retry' }),
      JSON.stringify({ refused: 1, next: 'retry' }),
      'null',
      '[1]',
      'Error: no round of PR #12 has a fix to start\n    at runFixStart (fix.js:1:1)',
      '',
    ]) {
      expect(codedRefusal(stderr)).toBeNull();
    }
  });

  it('reads the longest coded line a helper prints from the stderr tail it keeps', () => {
    // packages/cli/src/commands/autofix-pr/refusal.ts keeps a message to
    // 8,000 characters as JSON (MAX_REFUSAL_MESSAGE): its line, with the keys.
    const line = JSON.stringify({
      refused: 'push_failed',
      next: 'needs_human',
      message: 'x'.repeat(8000 - 2),
    });
    const stderr = `${'remote: progress\n'.repeat(4000)}${line}\n`;
    expect(stderr.length).toBeGreaterThan(STDERR_CAP_CHARS);
    // What the runner keeps of it.
    expect(codedRefusal(stderr.slice(-STDERR_CAP_CHARS))?.line).toBe(line);
    expect(line.length).toBeLessThan(STDERR_CAP_CHARS / 2);
  });

  it('reads no coded line from a helper that did not exit 1', async () => {
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'crash-after-coded');
    const result = await invocation({ command: 'sync', pr: 12 }).execute(
      signal(),
    );
    expect(result.error?.message).toMatch(
      /^autofix-pr sync refused \(exit 2\)\./,
    );
  });

  // Node flushes a warning raised as the helper refuses after its coded
  // line, and a warning's text may run over several lines: the helper runs
  // with Node's warnings off, whatever this process has.
  it('reads the coded line of a helper that raised a warning as it refused', async () => {
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'warn-after-coded');
    vi.stubEnv('NODE_NO_WARNINGS', '0');
    const line = JSON.stringify({
      refused: 'not_prepared',
      next: 'end_task',
      message: 'PR #12 is not prepared here',
    });
    // The fake, run with warnings on, prints the warning after the line.
    const direct = spawnSync(
      process.execPath,
      [process.env['QWEN_CODE_CLI']!, 'autofix-pr', 'sync'],
      { env: process.env, encoding: 'utf8' },
    );
    expect(direct.status).toBe(1);
    expect(direct.stderr).toMatch(
      /^\{.*\}\n\(node:\d+\) Warning: disk quota low: prune\.\n run: git gc/,
    );
    expect(codedRefusal(direct.stderr)).toBeNull();
    const result = await invocation({ command: 'sync', pr: 12 }).execute(
      signal(),
    );
    expect(result.error?.message).toBe(`autofix-pr sync refused: ${line}`);
  });

  it('puts a coded refusal first, verbatim, with what the helper printed before it', async () => {
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse-coded');
    const result = await invocation({ command: 'sync', pr: 12 }).execute(
      signal(),
    );
    expect(result.error?.message).toBe(
      [
        `autofix-pr sync refused: ${JSON.stringify({ refused: 'busy', next: 'retry', message: 'another autofix-pr helper is working on PR #12' })}`,
        'Error: gh said something first',
      ].join('\n'),
    );
    expect(result.llmContent).toBe(result.error?.message);
  });

  it("returns a refusal with the helper's message", async () => {
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse');
    const result = await invocation({ command: 'sync', pr: 12 }).execute(
      signal(),
    );
    expect(result.error?.message).toMatch(
      /autofix-pr sync refused \(exit 1\)\.\nanother session watches PR #12/,
    );
  });

  it('stops a helper that runs too long, and one the turn cancels', async () => {
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'hang');
    const timedOut = await runAutofixPrHelper(
      makeConfig(),
      ['push', '12'],
      signal(),
      300,
    );
    expect(timedOut.failure).toMatch(/timed out/);
    const controller = new AbortController();
    const cancelled = runAutofixPrHelper(
      makeConfig(),
      ['push', '12'],
      controller.signal,
    );
    setTimeout(() => controller.abort(), 200);
    expect((await cancelled).failure).toBe('cancelled');
  }, 20_000);

  it('records the watch a prepare reported, and forgets it at cleanup', async () => {
    await prepare();
    expect(confirmedWatch('session-a', 12)).toEqual({
      pr: 12,
      repo: 'o/r',
      host: null,
      targetDir: dir,
      preparedAt: PREPARED_AT,
      worktree,
      inPlace: false,
      authorCanPush: true,
    });
    expect(confirmedWatch('session-b', 12)).toBeUndefined();
    await invocation({ command: 'cleanup', pr: 12 }).execute(signal());
    expect(confirmedWatch('session-a', 12)).toBeUndefined();
  });

  it('marks in status the watches this session prepared here', async () => {
    const listed = async (config = makeConfig()) =>
      JSON.parse(
        String(
          (await invocation({ command: 'status' }, config).execute(signal()))
            .llmContent,
        ),
      ).watches[0].preparedHere;
    expect(await listed()).toBe(false);
    await prepare();
    expect(await listed()).toBe(true);
    expect(await listed(makeConfig({ getSessionId: () => 'session-b' }))).toBe(
      false,
    );
  });

  it('lets status and a cancelled call past a helper still running', async () => {
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'hang');
    const running = new AbortController();
    const first = runAutofixPrHelper(
      makeConfig(),
      ['push', '12'],
      running.signal,
    );
    const waiting = new AbortController();
    const second = runAutofixPrHelper(
      makeConfig(),
      ['sync', '12'],
      waiting.signal,
    );
    setTimeout(() => waiting.abort(), 100);
    expect((await second).failure).toBe('cancelled');
    vi.stubEnv('FAKE_AUTOFIX_MODE', '');
    const status = await runAutofixPrHelper(makeConfig(), ['status'], signal());
    expect(status.exitCode).toBe(0);
    running.abort();
    expect((await first).failure).toBe('cancelled');
  }, 20_000);

  it('records nothing from a refused prepare', async () => {
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse');
    await invocation(
      { command: 'prepare', pr: 12, repo: 'o/r' },
      makeConfig(),
    ).execute(signal());
    expect(confirmedWatch('session-a', 12)).toBeUndefined();
  });
});

describe('unattended', () => {
  const confirmAndRun = async (
    config = makeConfig(),
    outcome = ToolConfirmationOutcome.ProceedOnce,
  ) => {
    const inv = invocation({ command: 'unattended', pr: 12 }, config);
    const details = await inv.getConfirmationDetails(signal());
    await details.onConfirm(outcome);
    return inv.execute(signal());
  };
  const granted = (sessionId = 'session-a', at = worktree) =>
    hasUnattendedFixGrant(sessionId, at, signal());

  it("grants the prepared watch's worktree once the user confirms, checked again at launch", async () => {
    await prepare();
    const log = path.join(tmpRoot, 'unattended-calls.log');
    vi.stubEnv('FAKE_LOG', log);
    const result = await confirmAndRun();
    expect(result.error).toBeUndefined();
    expect(await granted()).toBe(true);
    expect(await granted('session-b')).toBe(false);
    // Neither `unattended` nor launch-time grant re-checks spawn a status CLI.
    expect(fs.existsSync(log)).toBe(false);
    // Taken over meanwhile: the next launch asks, and so do the ones after.
    writeWatchState({ sessionId: 'session-other' });
    expect(await granted()).toBe(false);
    writeWatchState();
    expect(await granted()).toBe(false);
  });

  it('compares the repository without case', async () => {
    await prepare();
    writeWatchState({ owner: 'O', repo: 'R' });
    expect((await confirmAndRun()).error).toBeUndefined();
  });

  it('names the watch it grants in the dialog', async () => {
    await prepare();
    const details = await invocation({
      command: 'unattended',
      pr: 12,
    }).getConfirmationDetails(signal());
    expect((details as { prompt: string }).prompt).toContain(
      `o/r#12, worktree ${worktree}`,
    );
  });

  it('grants only the watch its dialog named', async () => {
    await prepare();
    const inv = invocation({ command: 'unattended', pr: 12 });
    const details = await inv.getConfirmationDetails(signal());
    // Prepared again, of another repository, between the dialog and the grant.
    await invocation({ command: 'prepare', pr: 12, repo: 'other/x' }).execute(
      signal(),
    );
    await details.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    expect((await inv.execute(signal())).error?.message).toMatch(
      /changed after the dialog/,
    );
    expect(await granted()).toBe(false);
  });

  it('ends when the watch was prepared again in another process', async () => {
    await prepare();
    await confirmAndRun();
    writeWatchState({ preparedAt: '2026-10-25T11:00:00.000Z' });
    expect(await granted()).toBe(false);
  });

  it('matches the worktree by its real path', async () => {
    await prepare();
    await confirmAndRun();
    const link = path.join(tmpRoot, 'link');
    fs.symlinkSync(worktree, link, 'dir');
    expect(await granted('session-a', link)).toBe(true);
    expect(canonicalWorktreePath(link)).toBe(worktree);
  });

  it('survives a prepare of the same watch, a refused one included, and ends with another watch or its cleanup', async () => {
    await prepare();
    await confirmAndRun();
    // A start over a running watch, or a refused one, leaves it as it is.
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse');
    await invocation({ command: 'prepare', pr: 12, repo: 'o/r' }).execute(
      signal(),
    );
    vi.stubEnv('FAKE_AUTOFIX_MODE', '');
    await prepare();
    expect(await granted()).toBe(true);
    // Recreated: another watch, which asks again.
    vi.stubEnv('FAKE_PREPARED_AT', '2026-10-25T11:00:00.000Z');
    writeWatchState({ preparedAt: '2026-10-25T11:00:00.000Z' });
    await prepare();
    // Revoked by the prepare itself, though disk state now lists the new watch.
    expect(await granted()).toBe(false);
    await confirmAndRun();
    expect(await granted()).toBe(true);
    // Taken from another session: asks again.
    vi.stubEnv('FAKE_TOOK_OVER', '1');
    await invocation({
      command: 'prepare',
      pr: 12,
      repo: 'o/r',
      take_over: true,
    }).execute(signal());
    expect(await granted()).toBe(false);
    vi.stubEnv('FAKE_TOOK_OVER', '');
    await confirmAndRun();
    await invocation({ command: 'cleanup', pr: 12 }).execute(signal());
    expect(await granted()).toBe(false);
  });

  it('ends when the folder stops being trusted', async () => {
    let trusted = true;
    const config = makeConfig({ isTrustedFolder: () => trusted });
    await prepare(config);
    await confirmAndRun(config);
    trusted = false;
    expect(await granted()).toBe(false);
  });

  it('refuses a watch this session did not prepare, whatever its state file says', async () => {
    const result = await confirmAndRun();
    expect(result.error?.message).toMatch(/did not start or resume/);
    expect(await granted()).toBe(false);
  });

  it('refuses an in-place watch: its fixes always run attended, even when scheduled', async () => {
    vi.stubEnv('FAKE_IN_PLACE', '1');
    vi.stubEnv('FAKE_WORKTREE', dir);
    writeWatchState({ inPlace: true, worktreePath: dir });
    await prepare();
    const scheduled = await invocation({
      command: 'schedule',
      pr: 12,
      every: 5,
    }).execute(signal());
    expect(scheduled.error).toBeUndefined();
    expect(watchTask('session-a', 12)).toMatchObject({ task: 'feedc0ffee12' });
    const result = await confirmAndRun();
    expect(result.error?.message).toMatch(/in-place watch/);
    expect(await granted()).toBe(false);
  });

  it('refuses when GitHub said at prepare that the author cannot push', async () => {
    vi.stubEnv('FAKE_CAN_PUSH', '0');
    await prepare();
    const result = await confirmAndRun();
    expect(result.error?.message).toMatch(/cannot push/);
  });

  it.each<[string, () => void, RegExp]>([
    [
      'another session owns it',
      () => writeWatchState({ sessionId: 'session-other' }),
      /another session/,
    ],
    [
      'it was ended',
      () => writeWatchState({ ended: { at: 'x', reason: 'stop' } }),
      /was ended/,
    ],
    [
      'its worktree is gone',
      () => fs.rmSync(worktree, { recursive: true, force: true }),
      /not the one prepared/,
    ],
    [
      'its worktree moved',
      () =>
        writeWatchState({ worktreePath: path.join(os.tmpdir(), 'elsewhere') }),
      /not the one prepared/,
    ],
    [
      'it is another PR',
      () => writeWatchState({ prNumber: 13 }),
      /another PR|invalid/,
    ],
    [
      'it is a PR of another repository',
      () => writeWatchState({ owner: 'fork', repo: 'r' }),
      /has no watch/,
    ],
  ])('refuses when %s', async (_, mutate, reason) => {
    await prepare();
    mutate();
    const result = await confirmAndRun();
    expect(result.error?.message).toMatch(reason);
    expect(await granted()).toBe(false);
  });

  it.each<[string, Config, ToolConfirmationOutcome, RegExp]>([
    [
      'the dialog was not confirmed',
      makeConfig(),
      ToolConfirmationOutcome.Cancel,
      /did not confirm/,
    ],
    [
      'the folder is not trusted',
      makeConfig({ isTrustedFolder: () => false }),
      ToolConfirmationOutcome.ProceedOnce,
      /not trusted/,
    ],
    [
      'the session is a session-agents session',
      makeConfig({ isSessionAgentSession: () => true }),
      ToolConfirmationOutcome.ProceedOnce,
      /always asks/,
    ],
    [
      'a program answers through --input-file',
      makeConfig({ getInputFile: () => '/tmp/in.jsonl' }),
      ToolConfirmationOutcome.ProceedOnce,
      /--input-file/,
    ],
    [
      'a stream-json host answered',
      makeConfig({
        isInteractive: () => false,
        getInputFormat: () => 'stream-json',
      }),
      ToolConfirmationOutcome.ProceedOnce,
      /stream-json host/,
    ],
  ])('refuses when %s', async (_, config, outcome, reason) => {
    await prepare();
    if (outcome === ToolConfirmationOutcome.ProceedOnce) {
      // Known before any dialog: none is shown.
      expect(
        invocation({ command: 'unattended', pr: 12 }, config)
          .requiresUserInteraction!(),
      ).toBe(false);
    }
    const result = await confirmAndRun(config, outcome);
    expect(result.error?.message).toMatch(reason);
    expect(await granted()).toBe(false);
  });

  it('refuses without a dialog, as when a rule or the classifier allowed it', async () => {
    await prepare();
    const result = await invocation({ command: 'unattended', pr: 12 }).execute(
      signal(),
    );
    expect(result.error?.message).toMatch(/did not confirm/);
  });

  it('is taken back by attended, which asks nothing, in any mode', async () => {
    await prepare();
    await confirmAndRun();
    const plan = makeConfig({ getApprovalMode: () => ApprovalMode.PLAN });
    const attended = invocation({ command: 'attended', pr: 12 }, plan);
    expect(await attended.getDefaultPermission(signal())).toBe('allow');
    expect(attended.requiresUserInteraction!()).toBe(false);
    expect((await attended.execute(signal())).error).toBeUndefined();
    expect(await granted()).toBe(false);
  });

  it('records nothing in YOLO mode', async () => {
    await prepare();
    const result = await invocation(
      { command: 'unattended', pr: 12 },
      makeConfig({ getApprovalMode: () => ApprovalMode.YOLO }),
    ).execute(signal());
    expect(result.error).toBeUndefined();
    expect(String(result.llmContent)).toMatch(/Nothing recorded/);
    expect(await granted()).toBe(false);
  });
});

describe('background fixes', () => {
  const log = () =>
    fs.existsSync(path.join(dir, 'log'))
      ? fs.readFileSync(path.join(dir, 'log'), 'utf8').trim().split('\n')
      : [];
  const cancel = vi.fn();
  const registryConfig = (overrides: Partial<Record<string, unknown>> = {}) =>
    makeConfig({
      getBackgroundTaskRegistry: () => ({ cancel }),
      ...overrides,
    });
  /** A watch this session prepared, granted and scheduled, as a start does. */
  const granted = async (config = registryConfig()) => {
    await prepare(config);
    const inv = invocation({ command: 'unattended', pr: 12 }, config);
    await (
      await inv.getConfirmationDetails(signal())
    ).onConfirm(ToolConfirmationOutcome.ProceedOnce);
    expect((await inv.execute(signal())).error).toBeUndefined();
    vi.stubEnv('FAKE_REPLY', '0');
    vi.stubEnv('FAKE_INSTRUCTIONS', 'keep the API');
    expect(
      (
        await invocation({ command: 'schedule', pr: 12 }, config).execute(
          signal(),
        )
      ).error,
    ).toBeUndefined();
  };
  /** The launch's part: open the attempt, then attach the agent. */
  const launched = async (agentId = 'agent-1') => {
    const fix = await openBackgroundFix('session-a', worktree, signal());
    // As the registry is asked: with no options, or told not to notify.
    fix.attach(agentId, (notify) =>
      notify ? cancel(agentId) : cancel(agentId, { notify: false }),
    );
    return fix;
  };
  const run = (params: AutofixPrParams, config = registryConfig()) =>
    invocation(params, config).execute(signal());

  beforeEach(() => {
    cancel.mockReset();
    vi.stubEnv('FAKE_LOG', path.join(dir, 'log'));
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-10-26T10:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it("records the task the session's own schedule printed", async () => {
    await granted();
    expect(watchTask('session-a', 12)).toEqual({
      task: 'feedc0ffee12',
      reply: false,
      resolve: true,
      instructions: 'keep the API',
    });
  });

  it('propagates resolve: false from schedule through recordTask, followUp, and fix-end', async () => {
    vi.stubEnv('FAKE_RESOLVE', '0');
    await granted();
    expect(watchTask('session-a', 12)).toEqual({
      task: 'feedc0ffee12',
      reply: false,
      resolve: false,
      instructions: 'keep the API',
    });
    const fix = await launched();
    expect(fix.followUp()?.split('\n').at(-1)).toBe(
      `after-fix o/r#12 --task feedc0ffee12 --attempt ${fix.attempt} --no-reply --no-resolve -- keep the API`,
    );
    fix.end({ status: 'completed', report: '{"verified":true}' });
    const claiming = run({
      command: 'fix-end',
      pr: 12,
      task: 'feedc0ffee12',
      attempt: fix.attempt,
    });
    await vi.advanceTimersByTimeAsync(15_000);
    const ended = JSON.parse((await claiming).llmContent as string);
    expect(ended.watch).toEqual({
      task: 'feedc0ffee12',
      reply: false,
      resolve: false,
      instructions: 'keep the API',
    });
  });

  it('opens an attempt through fix-start, once per worktree, on the task this session scheduled', async () => {
    await granted();
    const fix = await launched();
    expect(fix.attempt).toMatch(/^[0-9a-f]{12}$/);
    expect(log()).toContain(`fix-start 12 --attempt=${fix.attempt}`);
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(/already working/);
    fix.drop();
    // A state file naming another task: not the watch this session runs.
    vi.stubEnv('FAKE_TASK', 'aaaaaaaaaaaa');
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(/no longer driven by the task this session scheduled/);
    expect(log().at(-1)).toMatch(/^fix-end 12 --attempt=/);
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
  });

  it("reads the helper's reason from the line that names the error, not the stack after it", async () => {
    await granted();
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse-stack');
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(
      // The last line naming an error: what `gh` printed first is not it.
      /^autofix-pr fix-start refused: no round of PR #12 has a fix to start$/,
    );
  });

  it("names a helper's coded refusal when the background launch is refused", async () => {
    await granted();
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse-coded');
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(
      `autofix-pr fix-start refused: ${JSON.stringify({ refused: 'busy', next: 'retry', message: 'another autofix-pr helper is working on PR #12' })}`,
    );
  });

  it('refuses as no longer unattended an attempt the session ended while it opened', async () => {
    await granted();
    const opening = openBackgroundFix('session-a', worktree, signal());
    forgetAutofixPrSession('session-a');
    await expect(opening).rejects.toThrow(/runs without asking$/);
    expect(log().at(-1)).toMatch(/^fix-end 12 --attempt=.* --abandon$/);
  });

  it("refuses with the helper's reason, and with no grant or no task", async () => {
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(/runs without asking/);
    // Granted, but no task scheduled: no round could claim it.
    const config = registryConfig();
    await prepare(config);
    const inv = invocation({ command: 'unattended', pr: 12 }, config);
    await (
      await inv.getConfirmationDetails(signal())
    ).onConfirm(ToolConfirmationOutcome.ProceedOnce);
    expect((await inv.execute(signal())).error).toBeUndefined();
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(/has no task this session scheduled/);
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
    expect(log().filter((line) => line.startsWith('fix-start'))).toEqual([]);
    await granted();
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse');
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(/fix-start refused: another session watches PR #12/);
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
  });

  it('refuses every helper but status while the agent runs, and lets the round claim it once it ended', async () => {
    await granted();
    const fix = await launched();
    for (const params of [
      { command: 'push', pr: 12 },
      { command: 'sync', pr: 12 },
      { command: 'prepare', pr: 12, repo: 'o/r' },
    ] as AutofixPrParams[]) {
      expect((await run(params)).error?.message).toMatch(
        /A fix agent of PR #12 is working in its worktree/,
      );
    }
    expect((await run({ command: 'status', pr: 12 })).error).toBeUndefined();
    const claim = { command: 'fix-end', pr: 12, attempt: fix.attempt } as const;
    expect((await run(claim)).error?.message).toMatch(/still working/);
    expect(
      (await run({ ...claim, attempt: 'ba9876543210' })).error?.message,
    ).toMatch(/not this session's to claim/);
    fix.end({ status: 'completed', report: 'fixed "Test"' });
    // The claim waits for the body to settle, at most 15 seconds.
    const claiming = run({ ...claim, task: 'feedc0ffee12' });
    await vi.advanceTimersByTimeAsync(14_000);
    expect(log().at(-1)).not.toMatch(/^fix-end/);
    expect(backgroundFixOf('session-a', 12)).toBe(fix);
    await vi.advanceTimersByTimeAsync(1_000);
    const claimed = await claiming;
    expect(JSON.parse(String(claimed.llmContent))).toEqual({
      attempt: fix.attempt,
      snapshot: 'snap.json',
      brief: 'brief.md',
      head: 'abc',
      agent: { status: 'completed', report: 'fixed "Test"' },
      // The options this session scheduled, whatever the follow-up said.
      watch: {
        task: 'feedc0ffee12',
        reply: false,
        resolve: true,
        instructions: 'keep the API',
      },
    });
    expect(log().at(-1)).toBe(
      `fix-end 12 --task=feedc0ffee12 --attempt=${fix.attempt} --outcome=completed`,
    );
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
    expect((await run(claim)).error?.message).toMatch(
      /not this session's to claim/,
    );
  });

  it('claims nothing in plan mode', async () => {
    await granted();
    const fix = await launched();
    fix.end({ status: 'completed', report: '' });
    fix.bodySettled();
    const plan = registryConfig({ getApprovalMode: () => ApprovalMode.PLAN });
    expect(
      (await run({ command: 'fix-end', pr: 12, attempt: fix.attempt }, plan))
        .error?.message,
    ).toMatch(/not in plan mode/);
    expect(backgroundFixOf('session-a', 12)).toBe(fix);
  });

  it('stops the agent quietly before a cleanup, ending the attempt first', async () => {
    await granted();
    const fix = await launched();
    cancel.mockImplementation(() => {
      fix.end({ status: 'cancelled', report: '' });
      fix.bodySettled();
    });
    const registry = {
      cancel: vi.fn((id: string, options: unknown) => {
        expect(options).toEqual({ notify: false });
        cancel(id);
      }),
    };
    const config = registryConfig({
      getBackgroundTaskRegistry: () => registry,
    });
    const result = await run({ command: 'cleanup', pr: 12 }, config);
    expect(result.error).toBeUndefined();
    expect(registry.cancel).toHaveBeenCalledWith('agent-1', { notify: false });
    expect(log().slice(-2)).toEqual([
      `fix-end 12 --attempt=${fix.attempt} --abandon`,
      'cleanup 12',
    ]);
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
  });

  it("goes on with the cleanup once a stopped agent's grace ran out", async () => {
    await granted();
    const fix = await launched();
    const pending = run({ command: 'cleanup', pr: 12 });
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await pending).error).toBeUndefined();
    expect(fix.ended).toEqual({ status: 'cancelled', report: '' });
    expect(log().slice(-2)).toEqual([
      `fix-end 12 --attempt=${fix.attempt} --abandon`,
      'cleanup 12',
    ]);
  });

  it('stops an agent as it launches when a stop or a drop came first', async () => {
    await granted();
    const first = await openBackgroundFix('session-a', worktree, signal());
    first.stop();
    first.attach('agent-1', () => cancel('agent-1'));
    expect(cancel).toHaveBeenCalledWith('agent-1');
    // Still the round's to claim, as an agent that was stopped.
    expect(first.done).toBe(false);
    first.drop();
    const second = await openBackgroundFix('session-a', worktree, signal());
    forgetAutofixPrSession('session-a');
    second.attach('agent-2', () => cancel('agent-2'));
    expect(cancel).toHaveBeenCalledWith('agent-2');
  });

  it('ends an attempt whose opening failed, its marker with it', async () => {
    await granted();
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse');
    await expect(
      openBackgroundFix('session-a', worktree, signal()),
    ).rejects.toThrow(/fix-start refused/);
    vi.stubEnv('FAKE_AUTOFIX_MODE', '');
    expect(log().slice(-2)).toEqual([
      expect.stringMatching(/^fix-start 12 --attempt=/),
      expect.stringMatching(/^fix-end 12 --attempt=/),
    ]);
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
  });

  it('waits for an ended agent whose body has not settled before a cleanup, and keeps the attempt when its helper refuses', async () => {
    await granted();
    const fix = await launched();
    // Ended by its grace's notification, its body still running.
    fix.end({ status: 'cancelled', report: '' });
    const pending = run({ command: 'cleanup', pr: 12 });
    await vi.advanceTimersByTimeAsync(14_000);
    expect(log().at(-1)).not.toMatch(/^fix-end/);
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse');
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await pending).error?.message).toMatch(/fix-end refused/);
    expect(backgroundFixOf('session-a', 12)).toBe(fix);
  });

  it('stops the agent and drops its attempt when the fixes ask again', async () => {
    await granted();
    const fix = await launched();
    await run({ command: 'attended', pr: 12 });
    expect(cancel).toHaveBeenCalledWith('agent-1');
    // Its marker goes stale: the next round redoes it in the foreground.
    expect(fix.done).toBe(true);
    expect(fix.followUp()).toBeUndefined();
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
  });

  it("drops an attempt whose round's snapshot is gone: it is never claimed", async () => {
    await granted();
    const fix = await launched();
    fix.end({ status: 'completed', report: '' });
    fix.bodySettled();
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'lost');
    expect(
      (await run({ command: 'fix-end', pr: 12, attempt: fix.attempt })).error
        ?.message,
    ).toMatch(/has lost its round's snapshot/);
    expect(fix.done).toBe(true);
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
  });

  it('drops an attempt whose refresh is late as soon as anything looks it up, before its timer runs', async () => {
    await granted();
    const fix = await launched();
    // Asleep past the marker's freshness: the gate's round arrives first.
    vi.setSystemTime(Date.now() + 3 * 60_000);
    const syncing = run({ command: 'sync', pr: 12 });
    await vi.advanceTimersByTimeAsync(0);
    expect(fix.done).toBe(true);
    expect(cancel).toHaveBeenCalledWith('agent-1');
    // The helper waits for the stopped agent to settle, at most 15 seconds:
    // given a real second to start, it has not.
    await vi.advanceTimersByTimeAsync(14_000);
    // A real second, on every platform.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    expect(log().at(-1)).not.toMatch(/^sync/);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await syncing).error).toBeUndefined();
    expect(log().at(-1)).toBe('sync 12');
  });

  it('waits for the agent of an attempt its heartbeat dropped, before a helper acts on its worktree', async () => {
    await granted();
    const fix = await launched();
    // The heartbeat runs first after a sleep, and drops it.
    fix.beat(Date.now() + 3 * 60_000);
    expect(fix.done).toBe(true);
    const syncing = run({ command: 'sync', pr: 12 });
    await vi.advanceTimersByTimeAsync(14_000);
    // A real second, on every platform.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    expect(log().at(-1)).not.toMatch(/^sync/);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await syncing).error).toBeUndefined();
    expect(log().at(-1)).toBe('sync 12');
    // Settled, or waited for once: the next helper goes on at once.
    fix.bodySettled();
    expect((await run({ command: 'push', pr: 12 })).error).toBeUndefined();
  });

  it("holds a dropped fix's worktree until its stopped agent settles, for writes and for launches in it", async () => {
    await granted();
    const fix = await launched();
    // Its grant ends: dropped, its agent stopped but not settled yet.
    await run({ command: 'attended', pr: 12 });
    expect(fix.done).toBe(true);
    const inside = path.join(worktree, 'src', 'a.ts');
    expect(backgroundFixHolding(inside, null)).toBe(fix);
    expect(backgroundFixHolding(inside, 'agent-1')).toBeUndefined();
    // A launch in its directory waits for it, at most 15 seconds.
    let waited = false;
    const settling = settleBackgroundFix({
      within: path.join(worktree, 'src'),
    }).then(() => (waited = true));
    await vi.advanceTimersByTimeAsync(14_000);
    expect(waited).toBe(false);
    fix.bodySettled();
    await settling;
    expect(waited).toBe(true);
    expect(backgroundFixHolding(inside, null)).toBeUndefined();
  });

  it('holds the worktree on the very lookup that finds a fix late, its stopped agent not settled', async () => {
    await granted();
    const fix = await launched();
    // Suspended past its refresh: no timer has run yet.
    vi.setSystemTime(Date.now() + 3 * 60_000);
    const inside = path.join(worktree, 'src', 'a.ts');
    expect(backgroundFixHolding(inside, null)).toBe(fix);
    expect(fix.done).toBe(true);
    expect(cancel).toHaveBeenCalledWith('agent-1');
    fix.bodySettled();
  });

  it('is never late before its heartbeat starts: its helper may wait its turn', async () => {
    await granted();
    const fix = new BackgroundFix(
      'session-a',
      12,
      'o/r',
      worktree,
      { task: 't', reply: true, instructions: '' },
      {
        pr: 12,
        worktree,
        check: async () => true,
        open: async () => ({ task: 't' }),
        close: async () => {},
      },
    );
    vi.setSystemTime(Date.now() + 10 * 60_000);
    expect(fix.isLate()).toBe(false);
    fix.startHeartbeat();
    expect(fix.isLate()).toBe(false);
    fix.drop();
  });

  it('claims under the task this session scheduled, whatever the turn copied', async () => {
    await granted();
    const fix = await launched();
    fix.end({ status: 'failed', report: 'private failure details' });
    fix.bodySettled();
    expect(
      (
        await run({
          command: 'fix-end',
          pr: 12,
          attempt: fix.attempt,
          task: 'aaaaaaaaaaaa',
        })
      ).error,
    ).toBeUndefined();
    expect(log().at(-1)).toBe(
      `fix-end 12 --task=feedc0ffee12 --attempt=${fix.attempt} --outcome=failed`,
    );
  });

  it('leaves the attempt to claim again when the helper refuses', async () => {
    await granted();
    const fix = await launched();
    fix.end({ status: 'completed', report: '' });
    fix.bodySettled();
    const claim = { command: 'fix-end', pr: 12, attempt: fix.attempt } as const;
    vi.stubEnv('FAKE_AUTOFIX_MODE', 'refuse');
    expect((await run(claim)).error?.message).toMatch(/fix-end refused/);
    expect(backgroundFixOf('session-a', 12)).toBe(fix);
    vi.stubEnv('FAKE_AUTOFIX_MODE', '');
    expect((await run(claim)).error).toBeUndefined();
    expect(backgroundFixOf('session-a', 12)).toBeUndefined();
  });

  it('abandons an attempt a cleanup finds still launching', async () => {
    await granted();
    const fix = await openBackgroundFix('session-a', worktree, signal());
    expect((await run({ command: 'cleanup', pr: 12 })).error?.message).toMatch(
      /was starting; it stops as it launches: run cleanup again/,
    );
    expect(log().at(-1)).toBe(`fix-end 12 --attempt=${fix.attempt} --abandon`);
    expect(fix.done).toBe(true);
    // It launches anyway: stopped at once, with no round to go on, and no
    // notification, as a stop of a running one.
    const stopped = vi.fn();
    fix.attach('agent-1', stopped);
    expect(stopped).toHaveBeenCalledWith(false);
    expect(fix.followUp()).toBeUndefined();
  });

  it("finds a path in a running fix's worktree as the kernel resolves it, for anyone but its agent", async () => {
    await granted();
    const fix = await openBackgroundFix('session-a', worktree, signal());
    // Before its agent attaches, no caller is it.
    expect(backgroundFixHolding(path.join(worktree, 'a.ts'), null)).toBe(fix);
    fix.attach('agent-1', () => cancel('agent-1'));
    const held = (p: string, caller: string | null = null) =>
      backgroundFixHolding(p, caller) === fix;
    expect(held(worktree)).toBe(true);
    expect(held(path.join(worktree, 'src', 'new', 'a.ts'))).toBe(true);
    expect(held(path.join(worktree, '..foo', 'x'))).toBe(true);
    expect(held(path.join(worktree, 'a.ts'), 'agent-1')).toBe(false);
    expect(
      held(path.join(path.dirname(worktree), 'autofix-pr-12-plan.json')),
    ).toBe(false);
    expect(held(path.join(worktree, '..', 'autofix-pr-1'))).toBe(false);
    // Links need privileges on Windows.
    if (process.platform === 'win32') return;
    // Through a link, and a `..` after it, as the kernel goes.
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-out-'));
    try {
      fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
      fs.symlinkSync(path.join(worktree, 'src'), path.join(out, 'link'));
      expect(held(path.join(out, 'link', 'a.ts'))).toBe(true);
      expect(
        held(`${path.join(out, 'link')}${path.sep}..${path.sep}package.json`),
      ).toBe(true);
      // A link to a file not made yet.
      fs.symlinkSync(path.join(worktree, 'new.sh'), path.join(out, 'dangling'));
      expect(held(path.join(out, 'dangling'))).toBe(true);
      expect(held(path.join(out, 'other.ts'))).toBe(false);
      // A link whose own target goes through a link and `..`, followed as
      // written, not folded as text.
      fs.mkdirSync(path.join(worktree, 'a', 'b'), { recursive: true });
      fs.symlinkSync('a/b', path.join(worktree, 'S'));
      fs.symlinkSync('S/../../src', path.join(worktree, 'LD'));
      fs.symlinkSync(path.join(worktree, 'LD'), path.join(out, 'via'));
      expect(held(path.join(out, 'via', 'index.ts'))).toBe(true);
      // Inside as Windows reads it, which folds `escape\..` as text.
      fs.symlinkSync(out, path.join(worktree, 'escape'));
      expect(
        held(`${path.join(worktree, 'escape')}${path.sep}..${path.sep}x.json`),
      ).toBe(true);
      // A backslash is a character of a name outside Windows.
      expect(held(`${worktree}/a\\..\\..\\..\\b/conftest.py`)).toBe(true);
      // Links that go round, as `node_modules` trees can: the walk ends.
      fs.symlinkSync('self', path.join(out, 'self'));
      fs.symlinkSync('ring-b', path.join(out, 'ring-a'));
      fs.symlinkSync('ring-a', path.join(out, 'ring-b'));
      fs.symlinkSync(path.join(out, 'ring-a'), path.join(worktree, 'ring'));
      expect(held(path.join(out, 'self', 'x.ts'))).toBe(false);
      expect(held(path.join(out, 'ring-a', 'x.ts'))).toBe(false);
      // Into the ring from the worktree: a write there fails (ELOOP).
      expect(held(path.join(worktree, 'ring', 'x.ts'))).toBe(false);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it('says in status which watches run their fixes unattended', async () => {
    const unattended = async () =>
      JSON.parse(String((await run({ command: 'status' })).llmContent))
        .watches[0].unattended;
    await prepare(registryConfig());
    expect(await unattended()).toBe(false);
    await granted();
    expect(await unattended()).toBe(true);
    await run({ command: 'attended', pr: 12 });
    expect(await unattended()).toBe(false);
  });

  describe('the attempt', () => {
    const marker = () =>
      path.join(dir, '.qwen', 'tmp', 'autofix-pr-12-fix.json');
    const writeMarker = (attempt: string) =>
      fs.writeFileSync(
        marker(),
        JSON.stringify({
          version: 1,
          attempt,
          startedAt: new Date().toISOString(),
        }),
      );
    const mtime = () => fs.lstatSync(marker()).mtimeMs;
    let fix: BackgroundFix;
    beforeEach(async () => {
      await granted();
      fix = await launched();
      writeMarker(fix.attempt);
      const old = new Date('2026-10-26T09:00:00Z');
      fs.utimesSync(marker(), old, old);
    });

    it('refreshes its marker every 30 seconds while the marker names it', async () => {
      await vi.advanceTimersByTimeAsync(FIX_HEARTBEAT_MS);
      expect(mtime()).toBe(Date.now());
      expect(fix.done).toBe(false);
    });

    it('stops the agent and lets go when the marker is another attempt, gone, or a link', async () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'autofix-link-'));
      /** A link at the marker to a file naming this attempt, dated `old`. */
      const linkTo = (target: string) => () => {
        writeMarker(fix.attempt);
        fs.renameSync(marker(), target);
        const old = new Date('2026-10-01T00:00:00Z');
        fs.utimesSync(target, old, old);
        fs.symlinkSync(target, marker());
        return target;
      };
      try {
        for (const plant of [
          () => void writeMarker('ba9876543210'),
          () => void fs.rmSync(marker()),
          // Links need privileges on Windows.
          ...(process.platform === 'win32'
            ? []
            : [
                linkTo(path.join(dir, 'target')),
                linkTo(path.join(outside, 'target')),
              ]),
        ] as Array<() => string | undefined>) {
          resetUnattendedFixGrantsForTests();
          cancel.mockReset();
          await granted();
          fix = await launched();
          writeMarker(fix.attempt);
          const target = plant();
          await vi.advanceTimersByTimeAsync(FIX_HEARTBEAT_MS);
          expect(fix.done).toBe(true);
          expect(cancel).toHaveBeenCalledWith('agent-1');
          expect(fix.followUp()).toBeUndefined();
          // Its stopped agent settles, and the marker is expired: never
          // what a link there names.
          fix.bodySettled();
          await vi.advanceTimersByTimeAsync(0);
          if (target) {
            expect(fs.statSync(target).mtimeMs).toBe(
              new Date('2026-10-01T00:00:00Z').getTime(),
            );
          }
          fs.rmSync(marker(), { force: true });
        }
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === 'win32')(
      'never blocks on a FIFO planted at the marker',
      async () => {
        fs.rmSync(marker());
        execFileSync('mkfifo', [marker()]);
        await vi.advanceTimersByTimeAsync(FIX_HEARTBEAT_MS);
        expect(fix.done).toBe(true);
        expect(cancel).toHaveBeenCalledWith('agent-1');
      },
    );

    it('counts the first refresh from when the attempt opened', async () => {
      const grant = {
        pr: 12,
        worktree,
        check: async () => true,
        open: async () => ({ task: 't' }),
        close: async () => {},
      };
      const waited = new BackgroundFix(
        'session-a',
        12,
        'o/r',
        worktree,
        { task: 't', reply: true, instructions: '' },
        grant,
      );
      // Its helper waited its turn, long, before the heartbeat started.
      vi.setSystemTime(Date.now() + 5 * 60_000);
      waited.startHeartbeat();
      const json = JSON.parse(fs.readFileSync(marker(), 'utf8'));
      fs.writeFileSync(
        marker(),
        JSON.stringify({ ...json, attempt: waited.attempt }),
      );
      await vi.advanceTimersByTimeAsync(FIX_HEARTBEAT_MS);
      expect(waited.done).toBe(false);
      waited.drop();
    });

    it('expires its marker once its stopped agent settles when the fixes ask again', async () => {
      writeMarker(fix.attempt);
      await run({ command: 'attended', pr: 12 });
      // Still fresh while the agent may write.
      expect(mtime()).not.toBe(0);
      fix.bodySettled();
      await vi.advanceTimersByTimeAsync(0);
      expect(mtime()).toBe(0);
    });

    it("leaves another attempt's marker alone when it drops", async () => {
      writeMarker('ba9876543210');
      const before = mtime();
      fix.bodySettled();
      fix.drop();
      await vi.advanceTimersByTimeAsync(0);
      expect(mtime()).toBe(before);
    });

    it('lets go when a refresh comes late: the process was suspended', () => {
      vi.setSystemTime(Date.now() + FIX_HEARTBEAT_MS + 61_000);
      fix.beat();
      expect(fix.done).toBe(true);
      expect(cancel).toHaveBeenCalledWith('agent-1');
    });

    it('stops the agent at the time limit, its attempt still claimable', async () => {
      writeMarker(fix.attempt);
      await vi.advanceTimersByTimeAsync(FIX_TIME_LIMIT_MS - 1000);
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(cancel).toHaveBeenCalledWith('agent-1');
      expect(fix.done).toBe(false);
    });

    it('waits for a claim until 250 minutes after it opened, however late the agent ended', async () => {
      writeMarker(fix.attempt);
      await vi.advanceTimersByTimeAsync(FIX_CLAIM_DEADLINE_MS - 60_000);
      fix.end({ status: 'completed', report: 'done' });
      // Once: a later end changes nothing.
      fix.end({ status: 'failed', report: 'late' });
      expect(fix.ended).toEqual({ status: 'completed', report: 'done' });
      expect(fix.done).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fix.done).toBe(true);
      expect(backgroundFixOf('session-a', 12)).toBeUndefined();
    });

    it('keeps an attempt whose agent ended early claimable while its notification waits', async () => {
      writeMarker(fix.attempt);
      fix.end({ status: 'completed', report: 'done' });
      // A long turn of the user's holds the notification back.
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(fix.done).toBe(false);
      expect(fix.followUp()).toContain(`--attempt ${fix.attempt}`);
    });

    it('lets go when the clock was set back past when the attempt started', async () => {
      fs.writeFileSync(
        marker(),
        JSON.stringify({
          version: 1,
          attempt: fix.attempt,
          startedAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        }),
      );
      await vi.advanceTimersByTimeAsync(FIX_HEARTBEAT_MS);
      expect(fix.done).toBe(true);
    });

    it('lets go of a marker too large to be one', async () => {
      fs.writeFileSync(
        marker(),
        JSON.stringify({
          version: 1,
          attempt: fix.attempt,
          pad: 'x'.repeat(5000),
        }),
      );
      await vi.advanceTimersByTimeAsync(FIX_HEARTBEAT_MS);
      expect(fix.done).toBe(true);
    });

    it('ends with its session', () => {
      forgetAutofixPrSession('session-b');
      expect(fix.done).toBe(false);
      forgetAutofixPrSession('session-a');
      expect(fix.done).toBe(true);
      // Its notification would reach the session's next conversation.
      expect(cancel).toHaveBeenCalledWith('agent-1', { notify: false });
      expect(cancel).toHaveBeenCalledTimes(1);
    });

    it("stops an agent that launches after a stop with the stop's notification", () => {
      const bare = (task: { reply: boolean; instructions: string }) =>
        new BackgroundFix(
          'session-c',
          12,
          'o/r',
          worktree,
          { task: 'feedc0ffee12', ...task },
          {
            pr: 12,
            worktree,
            check: async () => true,
            open: async () => ({ task: 'feedc0ffee12' }),
            close: async () => {},
          },
        );
      for (const notify of [false, true]) {
        const early = bare({ reply: true, instructions: '' });
        early.stop({ notify });
        const stopped = vi.fn();
        early.attach('agent-2', stopped);
        expect(stopped).toHaveBeenCalledWith(notify);
      }
      // Once a stop said not to, none tells: a later one, or a reset after
      // a drop, keeps it quiet.
      const quiet = bare({ reply: true, instructions: '' });
      quiet.stop({ notify: false });
      quiet.stop();
      const first = vi.fn();
      quiet.attach('agent-3', first);
      expect(first).toHaveBeenCalledWith(false);
      const dropped = bare({ reply: true, instructions: '' });
      dropped.drop();
      dropped.drop({ notify: false });
      const second = vi.fn();
      dropped.attach('agent-4', second);
      expect(second).toHaveBeenCalledWith(false);
    });

    it('tells the round to go on with the options the session scheduled', () => {
      expect(fix.followUp()).toBe(
        'Written by Qwen Code, not by the agent: this agent was the background ' +
          'fix of /autofix-pr for o/r#12. Go on with its round now: invoke the ' +
          'autofix-pr skill with these arguments:\n' +
          `after-fix o/r#12 --task feedc0ffee12 --attempt ${fix.attempt} --no-reply -- keep the API`,
      );
      fix.claim();
      expect(fix.followUp()).toBeUndefined();
    });

    it('says nothing of replies or instructions a watch was scheduled without', () => {
      const bare = (task: { reply: boolean; instructions: string }) =>
        new BackgroundFix(
          'session-c',
          12,
          'o/r',
          worktree,
          { task: 'feedc0ffee12', ...task },
          {
            pr: 12,
            worktree,
            check: async () => true,
            open: async () => ({ task: 'feedc0ffee12' }),
            close: async () => {},
          },
        );
      const argsOf = (f: BackgroundFix) => f.followUp()!.split('\n').at(-1);
      const replying = bare({ reply: true, instructions: '' });
      expect(argsOf(replying)).toBe(
        `after-fix o/r#12 --task feedc0ffee12 --attempt ${replying.attempt}`,
      );
      const instructed = bare({ reply: true, instructions: 'keep the API' });
      expect(argsOf(instructed)).toBe(
        `after-fix o/r#12 --task feedc0ffee12 --attempt ${instructed.attempt} -- keep the API`,
      );
      const noResolve = new BackgroundFix(
        'session-c',
        12,
        'o/r',
        worktree,
        {
          task: 'feedc0ffee12',
          reply: true,
          resolve: false,
          instructions: 'keep the API',
        },
        {
          pr: 12,
          worktree,
          check: async () => true,
          open: async () => ({ task: 'feedc0ffee12' }),
          close: async () => {},
        },
      );
      expect(argsOf(noResolve)).toBe(
        `after-fix o/r#12 --task feedc0ffee12 --attempt ${noResolve.attempt} --no-resolve -- keep the API`,
      );
    });
  });

  describe('composite round helpers and one-shot initial schedule', () => {
    it('validates round-begin and round-finish parameters and formats CLI arguments', () => {
      const plan = '/x/.qwen/tmp/autofix-pr-12-plan.json';
      expect(
        validateAutofixPrParams({
          command: 'round-begin',
          pr: 12,
          task: 't1',
          lines: 100,
          discard: true,
        }),
      ).toBeNull();
      expect(
        autofixPrArgs({
          command: 'round-begin',
          pr: 12,
          task: 't1',
          lines: 100,
          discard: true,
        }),
      ).toEqual(['round-begin', '12', '--lines=100', '--task=t1', '--discard']);

      expect(
        validateAutofixPrParams({
          command: 'round-finish',
          pr: 12,
          plan,
          snapshot_round: 'r1',
          no_resolve: true,
        }),
      ).toBeNull();
      expect(
        autofixPrArgs({
          command: 'round-finish',
          pr: 12,
          plan,
          task: 't1',
          snapshot_round: 'r1',
          skip_push: true,
          discard: true,
          no_post: true,
          no_resolve: true,
        }),
      ).toEqual([
        'round-finish',
        '12',
        plan,
        '--task=t1',
        '--snapshot-round=r1',
        '--no-post',
        '--discard',
        '--skip-push',
        '--no-resolve',
      ]);

      expect(
        validateAutofixPrParams({ command: 'round-finish', pr: 12 }),
      ).toMatch(/needs "plan"/);
      expect(
        validateAutofixPrParams({
          command: 'round-finish',
          pr: 12,
          plan,
          discard: true,
        }),
      ).toMatch(/needs "skip_push"/);
      expect(
        validateAutofixPrParams({
          command: 'round-finish',
          pr: 12,
          plan: '/x/autofix-pr-12/.qwen/tmp/autofix-pr-12-plan.json',
        }),
      ).toMatch(/beside the worktree/);
      expect(
        validateAutofixPrParams({
          command: 'push',
          pr: 12,
          skip_push: true,
        }),
      ).toMatch(/does not take "skip_push"/);
    });

    it('enforces WATCH_COMMANDS, HOOK_COMMANDS, and misplacedPlan on round-begin and round-finish', async () => {
      execFileSync('git', [
        '-C',
        worktree,
        'config',
        'core.hooksPath',
        '.githooks',
      ]);
      const plan = path.join(dir, '.qwen', 'tmp', 'autofix-pr-12-plan.json');

      await prepare();

      // With PR-controlled hooksPath, both round-begin and round-finish are unconfirmed.
      for (const params of [
        { command: 'round-begin', pr: 12 },
        { command: 'round-finish', pr: 12, plan },
      ] as AutofixPrParams[]) {
        const inv = invocation(params);
        await inv.getDefaultPermission(signal());
        expect(inv.getPermissionMatchParams?.()['watch']).toBe('unconfirmed');
        const details = (await inv.getConfirmationDetails(signal())) as {
          warnings?: string[];
        };
        expect(details.warnings?.join(' ')).toMatch(/runs git hooks/);
      }

      // Removing hooksPath makes both confirmed (cache invalidates immediately).
      execFileSync('git', [
        '-C',
        worktree,
        'config',
        '--unset',
        'core.hooksPath',
      ]);
      for (const params of [
        { command: 'round-begin', pr: 12 },
        { command: 'round-finish', pr: 12, plan },
      ] as AutofixPrParams[]) {
        const inv = invocation(params);
        await inv.getDefaultPermission(signal());
        expect(inv.getPermissionMatchParams?.()['watch']).toBe('confirmed');
      }

      // misplacedPlan blocks a plan outside the prepared worktree's tmp directory.
      const wrongPlan = '/other/.qwen/tmp/autofix-pr-12-plan.json';
      const refused = await invocation({
        command: 'round-finish',
        pr: 12,
        plan: wrongPlan,
      }).execute(signal());
      expect(refused.error?.message).toMatch(
        /must be .*autofix-pr-12-plan\.json/,
      );
    });

    it('short-circuits round-begin in-process without prompting or spawning CLI on stale or busy watches, and still prompts when preparedHere is false', async () => {
      const log = path.join(dir, 'calls-rb.log');
      const statePath = path.join(
        dir,
        '.qwen',
        'tmp',
        'autofix-pr-12-state.json',
      );
      const fixPath = path.join(dir, '.qwen', 'tmp', 'autofix-pr-12-fix.json');
      vi.stubEnv('FAKE_LOG', log);

      const cases: Array<{
        label: string;
        setup: () => void;
        expectedReason: string;
        extraParams?: Partial<AutofixPrParams>;
      }> = [
        {
          label: 'not_prepared',
          setup: () => {
            if (fs.existsSync(statePath)) fs.rmSync(statePath);
          },
          expectedReason: 'not_prepared',
        },
        {
          label: 'watch_stopped',
          setup: () => {
            writeWatchState({ ended: { at: '2026-12-13', reason: 'stop' } });
          },
          expectedReason: 'watch_stopped',
        },
        {
          label: 'watched_elsewhere',
          setup: () => {
            writeWatchState({ sessionId: 'other-session' });
          },
          expectedReason: 'watched_elsewhere',
        },
        {
          label: 'task_replaced',
          setup: () => {
            writeWatchState({
              watch: { every: 2, reply: true, task: 'bbbbbbbbbbbb' },
            });
          },
          expectedReason: 'task_replaced',
          extraParams: { task: 'aaaaaaaaaaaa' },
        },
        {
          label: 'fix_in_flight',
          setup: () => {
            writeWatchState();
            fs.writeFileSync(
              fixPath,
              JSON.stringify({
                version: 1,
                attempt: '0123456789ab',
                task: 'aaaaaaaaaaaa',
                head: 'a'.repeat(40),
                startedAt: new Date().toISOString(),
              }),
            );
            // A live fix's mtime is on this session's clock. This describe
            // runs on a fake clock, so the file's real mtime would otherwise
            // lie far ahead of it — the very skew the probe must reject.
            const now = Date.now() / 1000;
            fs.utimesSync(fixPath, now, now);
          },
          expectedReason: 'fix_in_flight',
        },
      ];

      for (const tc of cases) {
        if (fs.existsSync(log)) fs.rmSync(log);
        if (fs.existsSync(fixPath)) fs.rmSync(fixPath);
        tc.setup();
        const inv = invocation({
          command: 'round-begin',
          pr: 12,
          ...(tc.extraParams ?? {}),
        });
        expect(`${tc.label}: ${await inv.getDefaultPermission(signal())}`).toBe(
          `${tc.label}: allow`,
        );
        const res = await inv.execute(signal());
        expect(res.error).toBeUndefined();
        expect(JSON.parse(String(res.llmContent))).toMatchObject({
          action: 'skip',
          reason: tc.expectedReason,
          pr: 12,
        });
        // Zero CLI subprocess spawns (neither `status` nor `round-begin`).
        expect(fs.existsSync(log)).toBe(false);
      }

      // Daemon restart (`sessionId` matches, `ended: null`, no fresh fix, but not prepared in this process):
      // does NOT short-circuit; prompts as unconfirmed.
      if (fs.existsSync(fixPath)) fs.rmSync(fixPath);
      writeWatchState();
      const restartInv = invocation({ command: 'round-begin', pr: 12 });
      expect(await restartInv.getDefaultPermission(signal())).toBe('ask');
      expect(restartInv.getPermissionMatchParams?.()['watch']).toBe(
        'unconfirmed',
      );
    });

    it('never reads a fix marker whose mtime lies ahead of the clock as a live fix', async () => {
      const fixPath = path.join(dir, '.qwen', 'tmp', 'autofix-pr-12-fix.json');
      writeWatchState();
      fs.writeFileSync(
        fixPath,
        JSON.stringify({
          version: 1,
          attempt: '0123456789ab',
          task: 'aaaaaaaaaaaa',
          head: 'a'.repeat(40),
          startedAt: new Date().toISOString(),
        }),
      );
      // A clock skewed forward (or a marker written by a machine ahead of us)
      // makes `now - mtime` negative. Without the upper bound the probe would
      // answer `fix_in_flight` on every tick and no helper could clear it.
      const ahead = (Date.now() + 3 * 60 * 60_000) / 1000;
      fs.utimesSync(fixPath, ahead, ahead);

      const inv = invocation({ command: 'round-begin', pr: 12 });
      expect(await inv.getDefaultPermission(signal())).not.toBe('allow');
      const res = await inv.execute(signal());
      expect(String(res.llmContent)).not.toContain('"action":"skip"');

      // Within the skew tolerance it is still a live fix.
      const near = (Date.now() + 30_000) / 1000;
      fs.utimesSync(fixPath, near, near);
      const liveInv = invocation({ command: 'round-begin', pr: 12 });
      expect(await liveInv.getDefaultPermission(signal())).toBe('allow');
      expect(
        JSON.parse(String((await liveInv.execute(signal())).llmContent)),
      ).toMatchObject({ action: 'skip', reason: 'fix_in_flight' });
      fs.rmSync(fixPath);
    });

    it('falls through to the fail-closed check for a state file that is present but not a readable plain file', async () => {
      const statePath = path.join(
        dir,
        '.qwen',
        'tmp',
        'autofix-pr-12-state.json',
      );
      const cases: Array<{ label: string; setup: () => void }> = [
        {
          label: 'truncated JSON',
          setup: () => fs.writeFileSync(statePath, '{"version":1,"prNum'),
        },
        {
          label: 'not JSON',
          setup: () => fs.writeFileSync(statePath, 'not json at all'),
        },
        {
          label: 'another PR',
          setup: () => {
            writeWatchState();
            const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
            fs.writeFileSync(
              statePath,
              JSON.stringify({ ...raw, prNumber: 13 }),
            );
          },
        },
        {
          label: 'symlink',
          setup: () => {
            const target = path.join(dir, 'elsewhere.json');
            writeWatchState();
            fs.copyFileSync(statePath, target);
            fs.rmSync(statePath, { force: true });
            fs.symlinkSync(target, statePath);
          },
        },
        {
          label: 'directory',
          setup: () => {
            fs.rmSync(statePath, { force: true });
            fs.mkdirSync(statePath);
          },
        },
      ];

      for (const tc of cases) {
        if (fs.existsSync(statePath)) {
          fs.rmSync(statePath, { recursive: true, force: true });
        }
        tc.setup();
        const inv = invocation({ command: 'round-begin', pr: 12 });
        // Reading any of these as "no watch" would have the model delete the
        // cron task of a live watch.
        expect(`${tc.label}: ${await inv.getDefaultPermission(signal())}`).toBe(
          `${tc.label}: ask`,
        );
        const res = await inv.execute(signal());
        expect(String(res.llmContent)).not.toContain('"action":"skip"');
        fs.rmSync(statePath, { recursive: true, force: true });
      }

      // Absence stays a quiet skip: a cleaned-up watch must not prompt.
      const absent = invocation({ command: 'round-begin', pr: 12 });
      expect(await absent.getDefaultPermission(signal())).toBe('allow');
      expect(
        JSON.parse(String((await absent.execute(signal())).llmContent)),
      ).toMatchObject({ action: 'skip', reason: 'not_prepared' });
    });

    it('annotates round-begin output with preparedHere and unattended', async () => {
      vi.stubEnv(
        'FAKE_ROUND_BEGIN',
        JSON.stringify({
          action: 'fix',
          pr: 12,
          repo: 'o/r',
          host: 'github.com',
          headSha: 'a'.repeat(40),
          watch: {
            worktreePath: worktree,
            preparedAt: PREPARED_AT,
            remote: 'origin',
            baseRefName: 'main',
            headRefName: 'feat',
            pushTarget: 'origin',
            inPlace: false,
            pushes: 0,
            maxPushes: 20,
          },
        }),
      );
      await prepare();
      const first = await invocation({
        command: 'round-begin',
        pr: 12,
      }).execute(signal());
      expect(first.error).toBeUndefined();
      expect(JSON.parse(String(first.llmContent))).toMatchObject({
        preparedHere: true,
        unattended: false,
      });

      const grantInv = invocation({ command: 'unattended', pr: 12 });
      await (
        await grantInv.getConfirmationDetails(signal())
      ).onConfirm(ToolConfirmationOutcome.ProceedOnce);
      expect((await grantInv.execute(signal())).error).toBeUndefined();

      const second = await invocation({
        command: 'round-begin',
        pr: 12,
      }).execute(signal());
      expect(JSON.parse(String(second.llmContent))).toMatchObject({
        preparedHere: true,
        unattended: true,
      });
    });

    it('grants one-shot watch:initial for schedule right after prepare, consumes it on schedule or any round helper, and withholds it for one-shot --in-place or authorCanPush: false', async () => {
      const planPath = path.join(
        dir,
        '.qwen',
        'tmp',
        'autofix-pr-12-plan.json',
      );
      fs.writeFileSync(planPath, JSON.stringify({ replies: [] }));
      const watchMatchForSchedule = async () => {
        const inv = invocation({ command: 'schedule', pr: 12, every: 2 });
        await inv.getDefaultPermission(signal());
        return inv.getPermissionMatchParams?.()['watch'];
      };

      // Worktree prepare with authorCanPush: true grants one-shot `initial`.
      await prepare();
      expect(await watchMatchForSchedule()).toBe('initial');

      // Executing `schedule` once consumes the one-shot grant; a second call drops to `confirmed`.
      const firstSched = await invocation({
        command: 'schedule',
        pr: 12,
        every: 2,
      }).execute(signal());
      expect(firstSched.error).toBeUndefined();
      expect(await watchMatchForSchedule()).toBe('confirmed');

      // An independent list, never the set under test: iterating the set
      // would delete a dropped member's own case along with the member.
      const mustRevoke: Array<AutofixPrParams['command']> = [
        'schedule',
        'round-begin',
        'round-finish',
        'snapshot',
        'ci-log',
        'sync',
        'push',
        'reply',
        'rerun',
        'fix-end',
      ];
      expect([...INITIAL_SCHEDULE_REVOKE_COMMANDS].sort()).toEqual(
        [...mustRevoke].sort(),
      );
      // Each one consumes `initial` before untrusted PR content can enter the
      // context — `snapshot` most of all, which reads the PR's own bodies.
      for (const command of mustRevoke) {
        await prepare();
        expect(await watchMatchForSchedule()).toBe('initial');
        await invocation(
          command === 'schedule'
            ? { command, pr: 12, every: 2 }
            : command === 'ci-log' || command === 'rerun'
              ? { command, pr: 12, run_id: '456' }
              : command === 'reply' || command === 'round-finish'
                ? { command, pr: 12, plan: planPath }
                : command === 'fix-end'
                  ? { command, pr: 12, attempt: '0123456789ab' }
                  : { command, pr: 12 },
        ).execute(signal());
        expect(`${command}: ${await watchMatchForSchedule()}`).toBe(
          `${command}: confirmed`,
        );
      }

      // Scheduled --in-place --watch grants `initial`; one-shot --in-place does NOT.
      vi.stubEnv('FAKE_IN_PLACE', '1');
      vi.stubEnv('FAKE_WORKTREE', dir);
      writeWatchState({ inPlace: true, worktreePath: dir });
      await invocation({
        command: 'prepare',
        pr: 12,
        repo: 'o/r',
        in_place: true,
      }).execute(signal());
      expect(await watchMatchForSchedule()).toBe('confirmed');

      await invocation({
        command: 'prepare',
        pr: 12,
        repo: 'o/r',
        in_place: true,
        watch: true,
      }).execute(signal());
      expect(await watchMatchForSchedule()).toBe('initial');

      // Resumed scheduled in-place watch (reported inPlaceWatch: true on --take-over) grants `initial`.
      vi.stubEnv('FAKE_IN_PLACE_WATCH', '1');
      vi.stubEnv('FAKE_TOOK_OVER', '1');
      await invocation({
        command: 'prepare',
        pr: 12,
        repo: 'o/r',
        in_place: true,
        take_over: true,
      }).execute(signal());
      expect(await watchMatchForSchedule()).toBe('initial');

      // External author (`authorCanPush: false`) never receives `initial`.
      vi.stubEnv('FAKE_IN_PLACE', '0');
      vi.stubEnv('FAKE_IN_PLACE_WATCH', '0');
      vi.stubEnv('FAKE_TOOK_OVER', '0');
      vi.stubEnv('FAKE_WORKTREE', worktree);
      writeWatchState({ inPlace: false, worktreePath: worktree });
      vi.stubEnv('FAKE_CAN_PUSH', '0');
      await prepare();
      expect(await watchMatchForSchedule()).toBe('confirmed');
    });
  });
});

describe('autofixPrArgs job_ids', () => {
  it('dedupes job_ids in order into --job-ids, omits empty arrays, and rejects invalid entries', () => {
    expect(
      autofixPrArgs({
        command: 'ci-log',
        pr: 12,
        run_id: '456',
        job_ids: [101, 202, 101, 303],
      }),
    ).toEqual(['ci-log', '12', '456', '--job-ids=101,202,303']);
    expect(
      autofixPrArgs({
        command: 'ci-log',
        pr: 12,
        run_id: '456',
        job_ids: [],
      }),
    ).toEqual(['ci-log', '12', '456']);
    expect(() =>
      autofixPrArgs({
        command: 'ci-log',
        pr: 12,
        run_id: '456',
        job_ids: ['--evil' as never],
      }),
    ).toThrow(/invalid job_id/);
  });
});

describe('in-process watch security boundaries (inspectConfirmedWatch)', () => {
  const preparedBase = () => ({
    pr: 12,
    repo: 'o/r',
    host: 'github.com',
    targetDir: dir,
    preparedAt: PREPARED_AT,
    worktree,
    inPlace: false,
    authorCanPush: true,
  });

  it('accepts a valid linked worktree watch and in-place checkout watch', async () => {
    expect(
      await inspectConfirmedWatch(makeConfig(), preparedBase(), signal()),
    ).toEqual({ ok: true });

    writeWatchState({ inPlace: true, worktreePath: dir });
    expect(
      await inspectConfirmedWatch(
        makeConfig(),
        { ...preparedBase(), worktree: dir, inPlace: true },
        signal(),
      ),
    ).toEqual({ ok: true });
    expect(
      await inspectConfirmedWatch(
        makeConfig(),
        { ...preparedBase(), worktree: dir, inPlace: true },
        signal(),
        { forUnattended: true },
      ),
    ).toMatchObject({ ok: false, reason: expect.stringMatching(/in-place/) });
  });

  it('fails closed on a symlinked state file', async () => {
    const statePath = path.join(
      dir,
      '.qwen',
      'tmp',
      'autofix-pr-12-state.json',
    );
    const outside = path.join(tmpRoot, 'forged-state.json');
    fs.copyFileSync(statePath, outside);
    fs.rmSync(statePath);
    fs.symlinkSync(outside, statePath);
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);
  });

  it('fails closed when .qwen/tmp is redirected through a symlink', async () => {
    const tmpDir = path.join(dir, '.qwen', 'tmp');
    const realTmp = path.join(tmpRoot, 'real-tmp');
    fs.renameSync(tmpDir, realTmp);
    fs.symlinkSync(realTmp, tmpDir, 'dir');
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);

    // Also pin in-place mode where `worktreePath` is the checkout root itself
    // (outside `.qwen/tmp`), so `redirectedAncestor(statePath, root)` is the
    // sole guard preventing reading a symlink-redirected state file.
    fs.writeFileSync(
      path.join(realTmp, 'autofix-pr-12-state.json'),
      `${JSON.stringify({
        version: 1,
        sessionId: 'session-a',
        host: 'github.com',
        owner: 'o',
        repo: 'r',
        prNumber: 12,
        worktreePath: dir,
        preparedAt: PREPARED_AT,
        ended: null,
        inPlace: true,
      })}\n`,
    );
    expect(
      (
        await inspectConfirmedWatch(
          makeConfig(),
          { ...preparedBase(), worktree: dir, inPlace: true },
          signal(),
        )
      ).ok,
    ).toBe(false);
  });

  it('fails closed when the worktree path is a symlink', async () => {
    const moved = path.join(tmpRoot, 'moved-wt');
    fs.renameSync(worktree, moved);
    fs.symlinkSync(moved, worktree, 'dir');
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);
  });

  it('fails closed when the trust anchor is missing or symlinked', async () => {
    const anchorFile = writeWatchAnchor();
    const copy = path.join(tmpRoot, 'anchor-copy.json');
    fs.copyFileSync(anchorFile, copy);
    fs.rmSync(anchorFile);
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);
    fs.symlinkSync(copy, anchorFile);
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);
  });

  it('fails closed on malformed or version-mismatched state JSON', async () => {
    const statePath = path.join(
      dir,
      '.qwen',
      'tmp',
      'autofix-pr-12-state.json',
    );
    fs.writeFileSync(statePath, '{not json');
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);
    writeWatchState({ version: 2 });
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);
  });

  it('fails closed when a checked-out submodule .git points outside the clone common git dir', async () => {
    const subSrc = path.join(tmpRoot, 'sub-src');
    fs.mkdirSync(subSrc);
    git(subSrc, 'init', '-q', '-b', 'main');
    git(subSrc, 'config', 'user.email', 'test@example.com');
    git(subSrc, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(subSrc, 'a.txt'), 'hi\n');
    git(subSrc, 'add', 'a.txt');
    git(subSrc, 'commit', '-q', '-m', 'sub');

    git(
      worktree,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      subSrc,
      'mod',
    );
    git(worktree, 'commit', '-q', '-m', 'add sub');
    // Still trusted while submodule .git points into the clone's common dir.
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(true);

    // Redirect submodule .git to an attacker-controlled directory outside common dir.
    const evilSubGit = path.join(tmpRoot, 'evil-sub-git');
    fs.mkdirSync(evilSubGit);
    fs.writeFileSync(
      path.join(worktree, 'mod', '.git'),
      `gitdir: ${evilSubGit}\n`,
    );
    expect(
      (await inspectConfirmedWatch(makeConfig(), preparedBase(), signal())).ok,
    ).toBe(false);
  });

  it('fails closed when signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(
      (
        await inspectConfirmedWatch(
          makeConfig(),
          preparedBase(),
          controller.signal,
        )
      ).ok,
    ).toBe(false);
  });

  it('prefers a live in-place watch in a linked worktree over a stale state in the main root', async () => {
    const sibling = path.join(tmpRoot, 'sibling-checkout');
    git(dir, 'worktree', 'add', '-q', '-b', 'feat-sibling', sibling, 'HEAD');
    // Remove the classic PR #12 worktree so main root only holds a stale state.
    git(dir, 'worktree', 'remove', '--force', worktree);
    writeWatchState({ inPlace: true, worktreePath: sibling }, sibling, 12);
    const cfg = makeConfig({ getTargetDir: () => sibling });
    expect(
      await inspectConfirmedWatch(
        cfg,
        {
          ...preparedBase(),
          targetDir: sibling,
          worktree: sibling,
          inPlace: true,
        },
        signal(),
      ),
    ).toEqual({ ok: true });
  });
});

describe('hooksMayRunPrCode cache and fail-closed invalidation', () => {
  it('caches git config lookup while reacting immediately to config changes, hook files, and include directives', async () => {
    if (process.platform === 'win32') return;
    const realGit = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    const shimDir = path.join(tmpRoot, 'git-shim');
    const countFile = path.join(tmpRoot, 'git-calls.log');
    fs.mkdirSync(shimDir);
    fs.writeFileSync(
      path.join(shimDir, 'git'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${countFile}"\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    const gitCalls = () =>
      fs.existsSync(countFile)
        ? fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean)
            .length
        : 0;

    const savedPath = process.env['PATH'] ?? '';
    vi.stubEnv('PATH', `${shimDir}:${savedPath}`);
    resetHooksConfigCacheForTests();

    // First call populates the config cache (2 parallel git calls).
    expect(await hooksMayRunPrCode(worktree, signal())).toBe(false);
    const afterFirst = gitCalls();
    expect(afterFirst).toBe(2);

    // Second call hits the cache: zero git spawns.
    expect(await hooksMayRunPrCode(worktree, signal())).toBe(false);
    expect(gitCalls()).toBe(afterFirst);

    // Planting a hook file in the hooks directory is noticed immediately with 0 git spawns.
    const hookFile = path.join(dir, '.git', 'hooks', 'pre-push');
    fs.writeFileSync(hookFile, '#!/bin/sh\n', { mode: 0o755 });
    expect(await hooksMayRunPrCode(worktree, signal())).toBe(true);
    expect(gitCalls()).toBe(afterFirst);
    fs.rmSync(hookFile);
    expect(await hooksMayRunPrCode(worktree, signal())).toBe(false);
    expect(gitCalls()).toBe(afterFirst);

    // Changing core.hooksPath invalidates the config cache immediately.
    execFileSync(
      realGit,
      ['-C', worktree, 'config', 'core.hooksPath', '.husky'],
      {
        env: cleanGitEnv(),
      },
    );
    expect(await hooksMayRunPrCode(worktree, signal())).toBe(true);
    const afterConfigChange = gitCalls();
    expect(afterConfigChange).toBeGreaterThan(afterFirst);

    // Unsetting core.hooksPath invalidates again.
    execFileSync(
      realGit,
      ['-C', worktree, 'config', '--unset', 'core.hooksPath'],
      {
        env: cleanGitEnv(),
      },
    );
    expect(await hooksMayRunPrCode(worktree, signal())).toBe(false);
    const afterUnset = gitCalls();
    expect(afterUnset).toBeGreaterThan(afterConfigChange);

    // A git config with `[include]` disables caching so indirect hook changes are never missed.
    const extraCfg = path.join(tmpRoot, 'extra.gitconfig');
    fs.writeFileSync(extraCfg, '[core]\n\thooksPath = .githooks\n');
    execFileSync(
      realGit,
      ['-C', worktree, 'config', 'include.path', extraCfg],
      {
        env: cleanGitEnv(),
      },
    );
    expect(await hooksMayRunPrCode(worktree, signal())).toBe(true);
    const afterInclude1 = gitCalls();
    expect(await hooksMayRunPrCode(worktree, signal())).toBe(true);
    expect(gitCalls()).toBeGreaterThan(afterInclude1);

    // Unset include.path and verify default .git/hooks symlinked into the PR tree fails closed.
    execFileSync(
      realGit,
      ['-C', worktree, 'config', '--unset', 'include.path'],
      {
        env: cleanGitEnv(),
      },
    );
    const defaultHooks = path.join(dir, '.git', 'hooks');
    const evilHooksInTree = path.join(worktree, 'pr-hooks');
    fs.mkdirSync(evilHooksInTree);
    fs.rmSync(defaultHooks, { recursive: true, force: true });
    fs.symlinkSync(evilHooksInTree, defaultHooks, 'dir');
    resetHooksConfigCacheForTests();
    expect(await hooksMayRunPrCode(worktree, signal())).toBe(true);
  });
});
