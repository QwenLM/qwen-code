/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CiLogOutcome } from './ci-log.js';
import type { PushOutcome } from './push.js';
import type { ReplyOutcome } from './reply.js';
import type { Snapshot, SnapshotTakeResult } from './snapshot.js';
import type { AutofixPrState } from './state.js';
import type { SyncOutcome } from './sync.js';
import { autofixPrPaths, writeState } from './state.js';

const mocks = vi.hoisted(() => ({
  runSync:
    vi.fn<
      (
        pr: number,
        discard: boolean,
        task?: string,
        deadlineMs?: number,
      ) => SyncOutcome
    >(),
  takeSnapshot:
    vi.fn<
      (args: {
        pr: number;
        task?: string;
        deadlineMs?: number;
      }) => SnapshotTakeResult
    >(),
  fetchCiLog:
    vi.fn<
      (
        pr: number,
        runId: number,
        limit?: number,
        task?: string,
        jobIds?: readonly number[],
        deadlineMs?: number,
      ) => Promise<CiLogOutcome>
    >(),
  runPush:
    vi.fn<
      (
        pr: number,
        task?: string,
        snapshotRound?: string,
        deadlineMs?: number,
      ) => PushOutcome
    >(),
  runReply: vi.fn<(args: unknown) => ReplyOutcome>(),
  resolveWatchRoot: vi.fn<(pr: number) => string>(),
  stdout: vi.fn<(line: string) => void>(),
  throwOnBriefWrite: false,
}));

vi.mock('./brief.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./brief.js')>();
  return {
    ...actual,
    generateRoundBrief: (
      input: Parameters<typeof actual.generateRoundBrief>[0],
    ) => {
      if (mocks.throwOnBriefWrite)
        throw new Error('simulated brief write failure');
      return actual.generateRoundBrief(input);
    },
  };
});
vi.mock('./sync.js', () => ({ runSync: mocks.runSync }));
vi.mock('./snapshot.js', () => ({ takeSnapshot: mocks.takeSnapshot }));
vi.mock('./ci-log.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ci-log.js')>()),
  fetchCiLog: mocks.fetchCiLog,
}));
vi.mock('./push.js', () => ({ runPush: mocks.runPush }));
vi.mock('./reply.js', () => ({ runReply: mocks.runReply }));
vi.mock(
  '@qwen-code/serve/support/commands/autofix-pr/state.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/commands/autofix-pr/state.js')
    >()),
    resolveWatchRoot: mocks.resolveWatchRoot,
  }),
);
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLine: vi.fn(),
  writeStderrLineSafe: vi.fn(),
}));

import { runRoundBegin, runRoundFinish } from './round.js';

const HEAD = 'a'.repeat(40);
const NEW_HEAD = 'b'.repeat(40);

function makeState(
  root: string,
  overrides: Partial<AutofixPrState> = {},
): AutofixPrState {
  const paths = autofixPrPaths(root, 12);
  return {
    version: 1,
    sessionId: 'session-a',
    host: 'github.com',
    owner: 'o',
    repo: 'r',
    prNumber: 12,
    remote: 'origin',
    pushTarget: 'origin',
    headRefName: 'feat/s3',
    baseRefName: 'main',
    branch: 'autofix-pr/12',
    worktreePath: paths.worktreePath,
    viewer: 'me',
    prAuthor: 'me',
    authorCanPush: true,
    lastKnownHeadSha: HEAD,
    preparedAt: '2026-12-18T00:00:00.000Z',
    pushedShas: [],
    pushCount: 1,
    handledCommentIds: [],
    postedCommentIds: [],
    watch: {
      every: 2,
      reply: true,
      instructions: '',
      task: 'aaaaaaaaaaaa',
    },
    ...overrides,
  };
}

function makeTakeResult(
  root: string,
  snapshot: Partial<Snapshot>,
  roundId = 'round-1',
): SnapshotTakeResult {
  const full: Snapshot = {
    headSha: HEAD,
    isDraft: false,
    url: 'https://github.com/o/r/pull/12',
    title: 'Fix S3',
    action: 'fix',
    events: [],
    truncated: [],
    ...snapshot,
  };
  const snapshotPath = autofixPrPaths(root, 12).snapshotPath;
  return {
    snapshot: full,
    snapshotPath,
    roundId,
    summary: {
      headSha: full.headSha,
      isDraft: full.isDraft,
      url: full.url,
      title: full.title,
      action: full.action,
      truncated: full.truncated,
      events: full.events.length,
      eventTypes: [...new Set(full.events.map((e) => e.type))],
      snapshot: snapshotPath,
      roundId,
    },
  };
}

function makeReplyOutcome(): ReplyOutcome {
  return {
    posted: [],
    skipped: 0,
    adopted: 0,
    handledCommentIds: 1,
    handledChecks: 0,
    ignoredChecks: 0,
    summarySkipped: false,
    resolvedThreads: [],
    resolveSkipped: [],
  };
}

describe('autofix-pr round deterministic orchestration (S3)', () => {
  let root: string;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.throwOnBriefWrite = false;
    vi.stubEnv('QWEN_CODE_SESSION_ID', 'session-a');
    vi.stubEnv('AUTOFIX_PR_RETRY_DELAY_MS', '0');
    root = mkdtempSync(join(tmpdir(), 'autofix-round-s3-'));
    mkdirSync(join(root, '.qwen', 'tmp'), { recursive: true });
    mocks.resolveWatchRoot.mockReturnValue(root);
    writeState(autofixPrPaths(root, 12).statePath, makeState(root));
    mocks.runSync.mockReturnValue({
      synced: true,
      moved: false,
      headSha: HEAD,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('attaches failureDigest on ciLogs and automatically writes brief.md returning briefPath', async () => {
    const logPath = join(root, '.qwen', 'tmp', 'autofix-pr-12-ci-501.log');
    writeFileSync(
      logPath,
      [
        'Unit (shard 1)\tFAIL packages/cli/src/x.test.ts > fails cleanly',
        'Unit (shard 1)\t##[error]Process completed with exit code 1.',
        'Unit\tSome shards failed',
        'Unit\t##[error]Process completed with exit code 1.',
      ].join('\n'),
    );
    mocks.takeSnapshot.mockReturnValue(
      makeTakeResult(root, {
        action: 'fix',
        events: [
          {
            type: 'ci_failed',
            check: 'Unit (shard 1)',
            key: `Unit (shard 1)@${HEAD}`,
            runId: 501,
            jobId: 9001,
            url: 'https://github.com/o/r/actions/runs/501',
          },
        ],
      }),
    );
    mocks.fetchCiLog.mockResolvedValue({
      path: logPath,
      jobs: ['Unit (shard 1)', 'Unit'],
      unavailableJobs: [],
    });

    const outcome = await runRoundBegin({ pr: 12, task: 'aaaaaaaaaaaa' });
    expect(outcome.ciLogs['501']).toEqual({
      status: 'ok',
      path: logPath,
      jobs: ['Unit (shard 1)', 'Unit'],
      failureDigest: {
        failedJobs: [
          {
            name: 'Unit (shard 1)',
            summary: 'FAIL packages/cli/src/x.test.ts > fails cleanly',
          },
          {
            name: 'Unit',
            summary: 'Some shards failed',
            isAggregate: true,
          },
        ],
      },
    });
    const expectedBrief = join(root, '.qwen', 'tmp', 'autofix-pr-12-brief.md');
    expect(outcome.briefPath).toBe(expectedBrief);
    expect(existsSync(expectedBrief)).toBe(true);
    const briefText = readFileSync(expectedBrief, 'utf8');
    expect(briefText).toContain(
      'FAIL packages/cli/src/x.test.ts > fails cleanly',
    );
    expect(briefText).toContain('[aggregate]');
  });

  it('respects noBrief: true and omits briefPath when all events are startupFailure/exhausted/rerun/unavailable', async () => {
    mocks.takeSnapshot.mockReturnValue(
      makeTakeResult(root, {
        action: 'fix',
        events: [{ type: 'conflict' }],
      }),
    );
    const suppressed = await runRoundBegin({
      pr: 12,
      task: 'aaaaaaaaaaaa',
      noBrief: true,
    });
    expect(suppressed.briefPath).toBeUndefined();
    expect(
      existsSync(join(root, '.qwen', 'tmp', 'autofix-pr-12-brief.md')),
    ).toBe(false);

    mocks.takeSnapshot.mockReturnValue(
      makeTakeResult(root, {
        action: 'fix',
        events: [
          {
            type: 'ci_failed',
            check: 'wf',
            key: `wf@${HEAD}`,
            runId: 601,
            url: 'https://github.com/o/r/actions/runs/601',
            startupFailure: true,
          },
          {
            type: 'ci_failed',
            check: 'exhausted-check',
            key: `exhausted-check@${HEAD}`,
            runId: 602,
            url: 'https://github.com/o/r/actions/runs/602',
            exhausted: true,
          },
        ],
      }),
    );
    const noFixable = await runRoundBegin({ pr: 12, task: 'aaaaaaaaaaaa' });
    expect(noFixable.briefPath).toBeUndefined();
    expect(
      existsSync(join(root, '.qwen', 'tmp', 'autofix-pr-12-brief.md')),
    ).toBe(false);
  });

  it('removes a stale brief on wait or non-agent fix rounds while respecting noBrief: true', async () => {
    const staleBrief = join(root, '.qwen', 'tmp', 'autofix-pr-12-brief.md');
    writeFileSync(staleBrief, '# Stale brief from earlier round\n');

    // noBrief: true leaves the existing file untouched.
    mocks.takeSnapshot.mockReturnValue(
      makeTakeResult(root, { action: 'wait', events: [] }),
    );
    await runRoundBegin({ pr: 12, task: 'aaaaaaaaaaaa', noBrief: true });
    expect(existsSync(staleBrief)).toBe(true);

    // Default wait round removes the stale brief.
    const waitOutcome = await runRoundBegin({ pr: 12, task: 'aaaaaaaaaaaa' });
    expect(waitOutcome.briefPath).toBeUndefined();
    expect(existsSync(staleBrief)).toBe(false);

    // A fix round with only round-own items also removes a stale brief.
    writeFileSync(staleBrief, '# Stale brief again\n');
    mocks.takeSnapshot.mockReturnValue(
      makeTakeResult(root, {
        action: 'fix',
        events: [
          {
            type: 'ci_failed',
            check: 'wf',
            key: `wf@${HEAD}`,
            runId: 601,
            url: 'https://github.com/o/r/actions/runs/601',
            startupFailure: true,
          },
        ],
      }),
    );
    const ownOnlyOutcome = await runRoundBegin({
      pr: 12,
      task: 'aaaaaaaaaaaa',
    });
    expect(ownOnlyOutcome.briefPath).toBeUndefined();
    expect(existsSync(staleBrief)).toBe(false);
  });

  it('clears a stale brief even when fix-round brief generation throws', async () => {
    const staleBrief = join(root, '.qwen', 'tmp', 'autofix-pr-12-brief.md');
    writeFileSync(staleBrief, '# Stale brief from earlier round\n');
    mocks.takeSnapshot.mockReturnValue(
      makeTakeResult(root, { action: 'fix', events: [{ type: 'conflict' }] }),
    );
    mocks.throwOnBriefWrite = true;
    const outcome = await runRoundBegin({ pr: 12, task: 'aaaaaaaaaaaa' });
    expect(outcome.briefPath).toBeUndefined();
    expect(existsSync(staleBrief)).toBe(false);
  });

  it('writes in-place brief under <worktreePath>/.qwen/tmp and returns briefPath', async () => {
    const checkout = mkdtempSync(join(tmpdir(), 'autofix-round-inplace-'));
    try {
      writeState(
        autofixPrPaths(root, 12).statePath,
        makeState(root, {
          inPlace: true,
          inPlaceWatch: true,
          worktreePath: checkout,
        }),
      );
      mocks.takeSnapshot.mockReturnValue(
        makeTakeResult(root, {
          action: 'fix',
          events: [{ type: 'conflict' }],
        }),
      );
      const outcome = await runRoundBegin({ pr: 12, task: 'aaaaaaaaaaaa' });
      const expectedBrief = join(
        checkout,
        '.qwen',
        'tmp',
        'autofix-pr-12-brief.md',
      );
      expect(outcome.briefPath).toBe(expectedBrief);
      expect(existsSync(expectedBrief)).toBe(true);
      expect(readFileSync(expectedBrief, 'utf8')).toContain(
        "user's own checkout",
      );
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it('returns watchActive on round-finish done phase matching live state and task', async () => {
    const planPath = join(root, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
    writeFileSync(planPath, '{"summary":{"body":"ok"}}\n');
    mocks.runPush.mockReturnValue({
      pushed: true,
      sha: NEW_HEAD,
      pushes: 2,
      maxPushes: 20,
    });
    mocks.runReply.mockReturnValue(makeReplyOutcome());

    // Active scheduled watch matching task -> watchActive: true
    const active = await runRoundFinish({
      pr: 12,
      planPath,
      task: 'aaaaaaaaaaaa',
    });
    expect(active.phase).toBe('done');
    expect(active.watchActive).toBe(true);

    // Watch without a scheduled task (--once) -> watchActive: false
    writeState(
      autofixPrPaths(root, 12).statePath,
      makeState(root, { watch: undefined }),
    );
    const noTask = await runRoundFinish({
      pr: 12,
      planPath,
      skipPush: true,
    });
    expect(noTask.phase).toBe('done');
    expect(noTask.watchActive).toBe(false);

    // Watch ended during reply -> watchActive: false
    writeState(
      autofixPrPaths(root, 12).statePath,
      makeState(root, {
        watch: {
          every: 2,
          reply: true,
          instructions: '',
          task: 'aaaaaaaaaaaa',
        },
      }),
    );
    mocks.runReply.mockImplementationOnce(() => {
      writeState(
        autofixPrPaths(root, 12).statePath,
        makeState(root, {
          ended: { at: '2026-12-18T01:00:00.000Z', reason: 'stopped' },
          watch: {
            every: 2,
            reply: true,
            instructions: '',
            task: 'aaaaaaaaaaaa',
          },
        }),
      );
      return makeReplyOutcome();
    });
    const endedDuringReply = await runRoundFinish({
      pr: 12,
      planPath,
      task: 'aaaaaaaaaaaa',
      skipPush: true,
    });
    expect(endedDuringReply.phase).toBe('done');
    expect(endedDuringReply.watchActive).toBe(false);

    // Watch task replaced during reply -> watchActive: false
    writeState(
      autofixPrPaths(root, 12).statePath,
      makeState(root, {
        watch: {
          every: 2,
          reply: true,
          instructions: '',
          task: 'aaaaaaaaaaaa',
        },
      }),
    );
    mocks.runReply.mockImplementationOnce(() => {
      writeState(
        autofixPrPaths(root, 12).statePath,
        makeState(root, {
          watch: {
            every: 2,
            reply: true,
            instructions: '',
            task: 'bbbbbbbbbbbb',
          },
        }),
      );
      return makeReplyOutcome();
    });
    const replacedTask = await runRoundFinish({
      pr: 12,
      planPath,
      task: 'aaaaaaaaaaaa',
      skipPush: true,
    });
    expect(replacedTask.phase).toBe('done');
    expect(replacedTask.watchActive).toBe(false);
  });
});
