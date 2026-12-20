/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PushOutcome } from './push.js';
import type { ReplyOutcome } from './reply.js';
import type { Snapshot, SnapshotTakeResult } from './snapshot.js';
import type { AutofixPrState } from './state.js';
import type { SyncOutcome } from './sync.js';
import type { CiLogOutcome } from './ci-log.js';
import { AutofixPrRefusal } from './refusal.js';
import { autofixPrPaths, writeState } from './state.js';
// The cap the composite must answer inside is the tool's own, not a number
// this file invents: importing it keeps the two from drifting apart.
import { AUTOFIX_PR_TIMEOUT_MS } from '@qwen-code/qwen-code-core/tools/autofix-pr.js';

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
}));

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
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/serve/support/commands/autofix-pr/state.js')
      >();
    return {
      ...actual,
      resolveWatchRoot: mocks.resolveWatchRoot,
    };
  },
);
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLine: vi.fn(),
  writeStderrLineSafe: vi.fn(),
}));

import { runRoundBegin, runRoundFinish, summarizeEvent } from './round.js';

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
    headRefName: 'feat/slice3',
    baseRefName: 'main',
    branch: 'autofix-pr/12',
    worktreePath: paths.worktreePath,
    viewer: 'me',
    prAuthor: 'me',
    authorCanPush: true,
    lastKnownHeadSha: HEAD,
    preparedAt: '2026-12-13T00:00:00.000Z',
    pushedShas: [],
    pushCount: 1,
    handledCommentIds: [],
    postedCommentIds: [],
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
    title: 'Fix slice 3',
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

function makeReplyOutcome(overrides: Partial<ReplyOutcome> = {}): ReplyOutcome {
  return {
    posted: [
      {
        kind: 'thread',
        id: 'PRRC_reply_1',
        url: 'https://github.com/o/r/pull/12#discussion_r1',
      },
    ],
    skipped: 0,
    adopted: 0,
    handledCommentIds: 1,
    handledChecks: 0,
    ignoredChecks: 0,
    summarySkipped: false,
    resolvedThreads: ['PRRT_1'],
    resolveSkipped: [],
    ...overrides,
  };
}

describe('autofix-pr round helpers', () => {
  let root: string;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('QWEN_CODE_SESSION_ID', 'session-a');
    vi.stubEnv('AUTOFIX_PR_RETRY_DELAY_MS', '0');
    root = mkdtempSync(join(tmpdir(), 'autofix-round-'));
    mkdirSync(join(root, '.qwen', 'tmp'), { recursive: true });
    mocks.resolveWatchRoot.mockReturnValue(root);
    writeState(autofixPrPaths(root, 12).statePath, makeState(root));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  describe('summarizeEvent', () => {
    it('truncates long bodies safely on Unicode code-point boundaries and collapses whitespace', () => {
      const longBody = `${'😀'.repeat(199)}  line1\n\tline2 ${'x'.repeat(30)}`;
      const summary = summarizeEvent({
        type: 'issue_comment',
        id: 'IC_1',
        author: 'alice',
        trust: 'member',
        url: 'https://github.com/o/r/pull/12#issuecomment-1',
        body: longBody,
      });
      expect(summary.type).toBe('issue_comment');
      if (summary.type === 'issue_comment') {
        expect(summary.excerpt.endsWith('…')).toBe(true);
        // 200 code points + ellipsis, no lone surrogates (UTF-8 round-trip preserves well-formed strings).
        expect([...summary.excerpt]).toHaveLength(201);
        expect(Buffer.from(summary.excerpt, 'utf8').toString('utf8')).toBe(
          summary.excerpt,
        );
      }
    });
  });

  describe('runRoundBegin', () => {
    it('combines sync, snapshot, ci-log (with direct jobIds when complete), and compact event summaries in one call', async () => {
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
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
      });
      mocks.takeSnapshot.mockReturnValue(
        makeTakeResult(root, {
          action: 'fix',
          baseBehind: true,
          events: [
            {
              type: 'ci_failed',
              check: 'unit-test',
              key: `unit-test@${HEAD}`,
              runId: 501,
              jobId: 9001,
              url: 'https://github.com/o/r/actions/runs/501',
            },
            {
              type: 'ci_failed',
              check: 'lint',
              key: `lint@${HEAD}`,
              runId: 501,
              jobId: 9002,
              url: 'https://github.com/o/r/actions/runs/501',
            },
            {
              type: 'ci_failed',
              check: 'e2e',
              key: `e2e@${HEAD}`,
              runId: 502,
              url: 'https://github.com/o/r/actions/runs/502',
            },
            {
              type: 'ci_failed',
              check: 'broken-workflow',
              key: `broken-workflow@${HEAD}`,
              runId: 503,
              url: 'https://github.com/o/r/actions/runs/503',
              startupFailure: true,
            },
            {
              type: 'ci_failed',
              check: 'spent-check',
              key: `spent-check@${HEAD}`,
              runId: 504,
              url: 'https://github.com/o/r/actions/runs/504',
              exhausted: true,
            },
            {
              type: 'review_thread',
              threadId: 'PRRT_1',
              replyTo: 1001,
              path: 'src/a.ts',
              line: 42,
              outdated: false,
              comments: [
                {
                  id: 'PRRC_1',
                  author: 'alice',
                  trust: 'member',
                  body: 'Please handle null input here.',
                  url: 'https://github.com/o/r/pull/12#discussion_r1',
                },
              ],
            },
          ],
        }),
      );
      mocks.fetchCiLog.mockImplementation(async (_pr, runId) => {
        if (runId === 501) {
          return {
            path: join(root, '.qwen', 'tmp', 'autofix-pr-12-ci-501.log'),
            jobs: ['unit-test', 'lint'],
            unavailableJobs: ['lint'],
          };
        }
        throw new AutofixPrRefusal(
          'no_failed_job',
          'run 502 has no finished failed job',
        );
      });

      const outcome = await runRoundBegin({
        pr: 12,
        task: 'aaaaaaaaaaaa',
        lines: 150,
      });

      expect(mocks.runSync).toHaveBeenCalledWith(
        12,
        false,
        'aaaaaaaaaaaa',
        expect.any(Number),
      );
      expect(mocks.takeSnapshot).toHaveBeenCalledWith({
        pr: 12,
        task: 'aaaaaaaaaaaa',
        deadlineMs: expect.any(Number),
      });
      // Deduplicated 501 (forwarding direct jobIds [9001, 9002]), included 502
      // (undefined jobIds fallback), skipped startupFailure (503) and exhausted (504).
      expect(mocks.fetchCiLog).toHaveBeenCalledTimes(2);
      expect(mocks.fetchCiLog).toHaveBeenNthCalledWith(
        1,
        12,
        501,
        150,
        'aaaaaaaaaaaa',
        [9001, 9002],
        expect.any(Number),
      );
      expect(mocks.fetchCiLog).toHaveBeenNthCalledWith(
        2,
        12,
        502,
        150,
        'aaaaaaaaaaaa',
        undefined,
        expect.any(Number),
      );
      expect(outcome).toMatchObject({
        action: 'fix',
        pr: 12,
        repo: 'o/r',
        host: 'github.com',
        title: 'Fix slice 3',
        headSha: HEAD,
        baseBehind: true,
        roundId: 'round-1',
        eventCount: 6,
        synced: true,
        moved: false,
        ciLogs: {
          '501': {
            status: 'ok',
            jobs: ['unit-test', 'lint'],
            unavailableJobs: ['lint'],
          },
          '502': {
            status: 'rerun',
            reason: 'run 502 has no finished failed job',
          },
        },
        watch: {
          remote: 'origin',
          baseRefName: 'main',
          headRefName: 'feat/slice3',
          pushTarget: 'origin',
          inPlace: false,
          pushes: 1,
        },
      });
      const thread = outcome.events.find((e) => e.type === 'review_thread');
      expect(thread).toEqual({
        type: 'review_thread',
        threadId: 'PRRT_1',
        replyTo: 1001,
        path: 'src/a.ts',
        line: 42,
        outdated: false,
        commentCount: 1,
        commentIds: ['PRRC_1'],
        author: 'alice',
        trust: 'member',
        excerpt: 'Please handle null input here.',
      });
    });

    it('degrades one run whose log could not be fetched instead of aborting the round', async () => {
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
      });
      mocks.takeSnapshot.mockReturnValue(
        makeTakeResult(root, {
          action: 'fix',
          events: [
            {
              type: 'ci_failed',
              check: 'unit-test',
              key: `unit-test@${HEAD}`,
              runId: 501,
              url: 'https://github.com/o/r/actions/runs/501',
            },
            {
              type: 'ci_failed',
              check: 'e2e',
              key: `e2e@${HEAD}`,
              runId: 502,
              url: 'https://github.com/o/r/actions/runs/502',
            },
          ],
        }),
      );
      mocks.fetchCiLog.mockImplementation(async (_pr, runId) => {
        if (runId === 501) {
          throw new Error('gh: HTTP 403 (rate limited)');
        }
        return {
          path: join(root, '.qwen', 'tmp', 'autofix-pr-12-ci-502.log'),
          jobs: ['e2e'],
          unavailableJobs: [],
        };
      });

      const outcome = await runRoundBegin({ pr: 12 });

      // The snapshot, its roundId and its events already stand.
      expect(outcome).toMatchObject({
        action: 'fix',
        roundId: 'round-1',
        eventCount: 2,
        ciLogs: {
          '501': {
            status: 'unavailable',
            reason: 'gh: HTTP 403 (rate limited)',
          },
          '502': { status: 'ok', jobs: ['e2e'] },
        },
      });
    });

    it('forwards direct job ids at the cap and falls back to the listing past it', async () => {
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
      });
      const failingJob = (runId: number, jobId: number, name: string) => ({
        type: 'ci_failed' as const,
        check: name,
        key: `${name}@${HEAD}`,
        runId,
        jobId,
        url: `https://github.com/o/r/actions/runs/${runId}`,
      });
      mocks.takeSnapshot.mockReturnValue(
        makeTakeResult(root, {
          action: 'fix',
          events: [
            ...Array.from({ length: 100 }, (_, i) =>
              failingJob(601, 7000 + i, `at-cap-${i}`),
            ),
            ...Array.from({ length: 101 }, (_, i) =>
              failingJob(602, 8000 + i, `over-cap-${i}`),
            ),
          ],
        }),
      );
      mocks.fetchCiLog.mockImplementation(async (_pr, runId) => ({
        path: join(root, '.qwen', 'tmp', `autofix-pr-12-ci-${runId}.log`),
        jobs: [],
        unavailableJobs: [],
      }));

      const outcome = await runRoundBegin({ pr: 12 });

      expect(mocks.fetchCiLog).toHaveBeenCalledTimes(2);
      expect(mocks.fetchCiLog).toHaveBeenNthCalledWith(
        1,
        12,
        601,
        expect.any(Number),
        undefined,
        Array.from({ length: 100 }, (_, i) => 7000 + i),
        expect.any(Number),
      );
      // Past the cap the listing reads the run: it has no such cap, and a
      // refusal here would cost the round every log of a wide matrix.
      expect(mocks.fetchCiLog).toHaveBeenNthCalledWith(
        2,
        12,
        602,
        expect.any(Number),
        undefined,
        undefined,
        expect.any(Number),
      );
      expect(outcome.ciLogs).toMatchObject({
        '601': { status: 'ok' },
        '602': { status: 'ok' },
      });
    });

    it('still throws a structural refusal raised while fetching a CI log', async () => {
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
      });
      mocks.takeSnapshot.mockReturnValue(
        makeTakeResult(root, {
          action: 'fix',
          events: [
            {
              type: 'ci_failed',
              check: 'unit-test',
              key: `unit-test@${HEAD}`,
              runId: 501,
              url: 'https://github.com/o/r/actions/runs/501',
            },
          ],
        }),
      );
      mocks.fetchCiLog.mockRejectedValue(
        new AutofixPrRefusal('watched_elsewhere', 'another session owns it'),
      );

      await expect(runRoundBegin({ pr: 12 })).rejects.toThrow(
        /another session owns it/,
      );
    });

    it('auto-discards prior worktree leftovers on worktree_dirty or unpushed commits and preserves abandonedFix', async () => {
      mocks.runSync
        .mockReturnValueOnce({
          synced: true,
          moved: false,
          headSha: HEAD,
          unpushed: 2,
          abandonedFix: { startedAt: '2026-12-13' },
        })
        .mockReturnValueOnce({
          synced: true,
          moved: false,
          headSha: HEAD,
          dropped: 2,
        });
      mocks.takeSnapshot.mockReturnValue(
        makeTakeResult(root, { action: 'wait', events: [] }),
      );

      const outcome = await runRoundBegin({ pr: 12 });

      expect(mocks.runSync).toHaveBeenNthCalledWith(
        1,
        12,
        false,
        undefined,
        expect.any(Number),
      );
      expect(mocks.runSync).toHaveBeenNthCalledWith(
        2,
        12,
        true,
        undefined,
        expect.any(Number),
      );
      expect(outcome.autoDiscarded).toBe(true);
      expect(outcome.abandonedFix).toEqual({
        startedAt: '2026-12-13',
      });
      expect(outcome.action).toBe('wait');
    });

    it('auto-discards when worktree sync throws worktree_dirty', async () => {
      mocks.runSync
        .mockImplementationOnce(() => {
          throw new AutofixPrRefusal('worktree_dirty', 'uncommitted changes');
        })
        .mockReturnValueOnce({
          synced: true,
          moved: false,
          headSha: HEAD,
        });
      mocks.takeSnapshot.mockReturnValue(
        makeTakeResult(root, { action: 'wait', events: [] }),
      );

      const outcome = await runRoundBegin({ pr: 12 });

      expect(mocks.runSync).toHaveBeenCalledTimes(2);
      expect(mocks.runSync).toHaveBeenNthCalledWith(
        2,
        12,
        true,
        undefined,
        expect.any(Number),
      );
      expect(outcome.autoDiscarded).toBe(true);
    });

    it('never discards for --in-place: blocks on dirty/diverged checkout and preserves clean unpushed commits', async () => {
      writeState(
        autofixPrPaths(root, 12).statePath,
        makeState(root, { inPlace: true, inPlaceWatch: true, strict: true }),
      );

      // Explicit --discard is refused immediately.
      await expect(runRoundBegin({ pr: 12, discard: true })).rejects.toThrow(
        /--discard is not allowed for an --in-place watch/,
      );
      expect(mocks.runSync).not.toHaveBeenCalled();

      // Dirty checkout returns action: "blocked" without calling discard or snapshot.
      mocks.runSync.mockReturnValueOnce({
        synced: false,
        moved: false,
        headSha: HEAD,
        reason: 'checkout has uncommitted changes',
      });
      const blocked = await runRoundBegin({ pr: 12 });
      expect(blocked).toMatchObject({
        action: 'blocked',
        synced: false,
        reason: 'checkout has uncommitted changes',
        watch: { inPlace: true, strict: true },
      });
      expect(mocks.runSync).toHaveBeenCalledTimes(1);
      expect(mocks.takeSnapshot).not.toHaveBeenCalled();

      // Clean checkout with user's local unpushed commits proceeds without discard.
      mocks.runSync.mockReturnValueOnce({
        synced: true,
        moved: false,
        headSha: HEAD,
        unpushed: 2,
      });
      mocks.takeSnapshot.mockReturnValueOnce(
        makeTakeResult(root, { action: 'fix', events: [{ type: 'conflict' }] }),
      );
      const ok = await runRoundBegin({ pr: 12 });
      expect(ok).toMatchObject({
        action: 'fix',
        synced: true,
        unpushed: 2,
        watch: { inPlace: true, strict: true },
      });
      expect(ok.autoDiscarded).toBeUndefined();
      expect(mocks.runSync).toHaveBeenCalledTimes(2);
    });

    it('retries sync + snapshot once when snapshot returns action: "resync"', async () => {
      mocks.runSync
        .mockReturnValueOnce({ synced: true, moved: false, headSha: HEAD })
        .mockReturnValueOnce({ synced: true, moved: true, headSha: NEW_HEAD });
      mocks.takeSnapshot
        .mockReturnValueOnce(
          makeTakeResult(root, { action: 'resync', headSha: HEAD }, 'r1'),
        )
        .mockReturnValueOnce(
          makeTakeResult(root, { action: 'wait', headSha: NEW_HEAD }, 'r2'),
        );

      const outcome = await runRoundBegin({ pr: 12 });

      expect(mocks.runSync).toHaveBeenCalledTimes(2);
      expect(mocks.takeSnapshot).toHaveBeenCalledTimes(2);
      expect(outcome).toMatchObject({
        action: 'wait',
        headSha: NEW_HEAD,
        roundId: 'r2',
        resyncAttempts: 2,
      });
    });

    it('stops retrying after two resync answers so the caller stops the watch', async () => {
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: true,
        headSha: NEW_HEAD,
      });
      mocks.takeSnapshot.mockReturnValue(
        makeTakeResult(root, { action: 'resync', headSha: NEW_HEAD }, 'r2'),
      );

      const outcome = await runRoundBegin({ pr: 12 });

      expect(mocks.takeSnapshot).toHaveBeenCalledTimes(2);
      expect(outcome.action).toBe('resync');
      expect(outcome.resyncAttempts).toBe(2);
    });
  });

  describe('runRoundFinish', () => {
    const planPath = '/tmp/autofix-pr-12-plan.json';

    it('runs sync, push, and reply in one call', async () => {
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
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
        unpushed: 1,
      });
      mocks.runPush.mockReturnValue({
        pushed: true,
        sha: NEW_HEAD,
        pushes: 2,
        maxPushes: 20,
      });
      mocks.runReply.mockReturnValue(makeReplyOutcome());

      const outcome = await runRoundFinish({
        pr: 12,
        planPath,
        task: 'aaaaaaaaaaaa',
        snapshotRound: 'round-1',
      });

      expect(mocks.runSync).toHaveBeenCalledWith(
        12,
        false,
        'aaaaaaaaaaaa',
        expect.any(Number),
      );
      expect(mocks.runPush).toHaveBeenCalledWith(
        12,
        'aaaaaaaaaaaa',
        'round-1',
        expect.any(Number),
      );
      expect(mocks.runReply).toHaveBeenCalledWith({
        pr: 12,
        planPath,
        post: true,
        resolve: true,
        task: 'aaaaaaaaaaaa',
        deadlineMs: expect.any(Number),
      });
      expect(outcome).toMatchObject({
        phase: 'done',
        pushed: true,
        sha: NEW_HEAD,
        pushes: 2,
        maxPushes: 20,
        reachedMaxPushes: false,
        replied: true,
        reply: { resolvedThreads: ['PRRT_1'] },
      });
    });

    it('stops before push and reply when sync needs merge or reports dropped/not synced', async () => {
      mocks.runSync.mockReturnValue({
        synced: false,
        moved: false,
        headSha: NEW_HEAD,
        action: 'merge',
        reason: 'PR head moved; merge needed',
      });

      const outcome = await runRoundFinish({ pr: 12, planPath });

      expect(outcome).toMatchObject({
        phase: 'sync',
        pushed: false,
        replied: false,
        action: 'merge',
      });
      expect(mocks.runPush).not.toHaveBeenCalled();
      expect(mocks.runReply).not.toHaveBeenCalled();
    });

    it('stops before reply when push returns resync, stop, or nothing to push', async () => {
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
      });
      mocks.runPush.mockReturnValue({
        pushed: false,
        action: 'resync',
        reason: 'someone else pushed',
      });

      const outcome = await runRoundFinish({ pr: 12, planPath });

      expect(outcome).toMatchObject({
        phase: 'push',
        pushed: false,
        replied: false,
        action: 'resync',
        reason: 'someone else pushed',
      });
      expect(mocks.runReply).not.toHaveBeenCalled();
    });

    it('retries transient resolveSkipped reasons once and unions resolvedThreads', async () => {
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
        unpushed: 1,
      });
      mocks.runPush.mockReturnValue({
        pushed: true,
        sha: NEW_HEAD,
        pushes: 20,
        maxPushes: 20,
      });
      mocks.runReply
        .mockReturnValueOnce(
          makeReplyOutcome({
            resolvedThreads: ['PRRT_1'],
            resolveSkipped: [{ replyTo: 1002, reason: 'head_mismatch' }],
            skipped: 2,
            ignoredChecks: 1,
          }),
        )
        .mockReturnValueOnce(
          makeReplyOutcome({
            posted: [],
            skipped: 3,
            ignoredChecks: 1,
            handledCommentIds: 0,
            resolvedThreads: ['PRRT_2'],
            resolveSkipped: [{ replyTo: 1001, reason: 'already_resolved' }],
          }),
        );

      const outcome = await runRoundFinish({
        pr: 12,
        planPath,
        snapshotRound: 'round-1',
      });

      expect(mocks.runReply).toHaveBeenCalledTimes(2);
      expect(outcome).toMatchObject({
        phase: 'done',
        pushed: true,
        reachedMaxPushes: true,
        replied: true,
        resolveRetried: true,
        reply: {
          resolvedThreads: ['PRRT_1', 'PRRT_2'],
          resolveSkipped: [{ replyTo: 1001, reason: 'already_resolved' }],
          // The second pass counts the first one's own posts and checks again:
          // summing would report this fresh round as having skipped 5 and
          // ignored 2 it never saw. The `handled*` counters do sum.
          skipped: 2,
          ignoredChecks: 1,
          handledCommentIds: 1,
        },
      });
    });

    it('retries request_failed only when reply judged it transient, never a permanent one', async () => {
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
        unpushed: 1,
      });
      mocks.runPush.mockReturnValue({
        pushed: true,
        sha: NEW_HEAD,
        pushes: 2,
        maxPushes: 20,
      });

      // Permanent: a revoked token fails identically on a second full pass.
      mocks.runReply.mockReturnValueOnce(
        makeReplyOutcome({
          resolveSkipped: [{ replyTo: 1002, reason: 'request_failed' }],
        }),
      );
      const permanent = await runRoundFinish({ pr: 12, planPath });
      expect(mocks.runReply).toHaveBeenCalledTimes(1);
      expect(permanent.resolveRetried).toBeUndefined();

      // `graphql_error` carries no transience judgement: not retried either.
      mocks.runReply.mockReturnValueOnce(
        makeReplyOutcome({
          resolveSkipped: [{ replyTo: 1002, reason: 'graphql_error' }],
        }),
      );
      const graphql = await runRoundFinish({ pr: 12, planPath });
      expect(mocks.runReply).toHaveBeenCalledTimes(2);
      expect(graphql.resolveRetried).toBeUndefined();

      // Transient transport error: the second pass may resolve it.
      mocks.runReply
        .mockReturnValueOnce(
          makeReplyOutcome({
            resolveSkipped: [
              { replyTo: 1002, reason: 'request_failed', transient: true },
            ],
          }),
        )
        .mockReturnValueOnce(
          makeReplyOutcome({
            posted: [],
            skipped: 1,
            handledCommentIds: 0,
            resolvedThreads: ['PRRT_2'],
          }),
        );
      const transient = await runRoundFinish({ pr: 12, planPath });
      expect(mocks.runReply).toHaveBeenCalledTimes(4);
      expect(transient).toMatchObject({
        phase: 'done',
        resolveRetried: true,
        reply: { resolvedThreads: ['PRRT_1', 'PRRT_2'] },
      });
    });

    it('reports a reply failure under reply own next step when nothing was pushed', async () => {
      mocks.runReply.mockImplementation(() => {
        throw new Error('gh: HTTP 502');
      });

      const outcome = await runRoundFinish({
        pr: 12,
        planPath,
        skipPush: true,
      });

      expect(mocks.runSync).not.toHaveBeenCalled();
      expect(mocks.runPush).not.toHaveBeenCalled();
      expect(mocks.runReply).toHaveBeenCalledTimes(2);
      // `retry`, not the composite's push-stage `needs_human`: nothing was
      // pushed, nothing was lost, and re-posting is idempotent.
      expect(outcome).toMatchObject({
        phase: 'reply_failed',
        pushed: false,
        replied: false,
        postRetried: true,
        replyError: { refused: 'failed', next: 'retry' },
      });
      expect(outcome.sha).toBeUndefined();
    });

    it('keeps first reply result if the resolve retry itself throws', async () => {
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
        unpushed: 1,
      });
      mocks.runPush.mockReturnValue({
        pushed: true,
        sha: NEW_HEAD,
        pushes: 2,
        maxPushes: 20,
      });
      mocks.runReply
        .mockReturnValueOnce(
          makeReplyOutcome({
            resolvedThreads: ['PRRT_1'],
            resolveSkipped: [{ replyTo: 1002, reason: 'recheck_failed' }],
          }),
        )
        .mockImplementationOnce(() => {
          throw new Error('HTTP 502');
        });

      const outcome = await runRoundFinish({ pr: 12, planPath });

      expect(outcome).toMatchObject({
        phase: 'done',
        pushed: true,
        replied: true,
        resolveRetried: true,
        resolveRetryError: 'HTTP 502',
        reply: {
          resolvedThreads: ['PRRT_1'],
          resolveSkipped: [{ replyTo: 1002, reason: 'recheck_failed' }],
        },
      });
    });

    it('retries transient post error once, and preserves pushed sha in reply_failed when reply still fails', async () => {
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
        unpushed: 1,
      });
      mocks.runPush.mockReturnValue({
        pushed: true,
        sha: NEW_HEAD,
        pushes: 3,
        maxPushes: 20,
      });
      mocks.runReply
        .mockImplementationOnce(() => {
          throw new Error('gh: HTTP 502');
        })
        .mockImplementationOnce(() => {
          throw new Error('gh: HTTP 503');
        });

      const outcome = await runRoundFinish({ pr: 12, planPath });

      expect(mocks.runReply).toHaveBeenCalledTimes(2);
      expect(outcome).toMatchObject({
        phase: 'reply_failed',
        pushed: true,
        sha: NEW_HEAD,
        pushes: 3,
        maxPushes: 20,
        replied: false,
        postRetried: true,
        replyError: {
          refused: 'failed',
          next: 'retry',
          message: 'gh: HTTP 503',
        },
      });
    });

    it('does not retry plan_invalid and still preserves pushed sha in reply_failed', async () => {
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
        unpushed: 1,
      });
      mocks.runPush.mockReturnValue({
        pushed: true,
        sha: NEW_HEAD,
        pushes: 2,
        maxPushes: 20,
      });
      mocks.runReply.mockImplementationOnce(() => {
        throw new AutofixPrRefusal('plan_invalid', 'untrusted id in handled');
      });

      const outcome = await runRoundFinish({ pr: 12, planPath });

      expect(mocks.runReply).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({
        phase: 'reply_failed',
        pushed: true,
        sha: NEW_HEAD,
        replied: false,
        replyError: {
          refused: 'plan_invalid',
          next: 'fix_plan',
          message: 'untrusted id in handled',
        },
      });
    });

    it('supports --skip-push with optional --discard (worktree only) and refuses --discard on --in-place or without --skip-push', async () => {
      await expect(
        runRoundFinish({ pr: 12, planPath, discard: true }),
      ).rejects.toThrow(/--discard can only be used with --skip-push/);

      mocks.runSync.mockReturnValueOnce({
        synced: true,
        moved: false,
        headSha: HEAD,
        dropped: 1,
      });
      mocks.runReply.mockReturnValueOnce(
        makeReplyOutcome({ resolvedThreads: [] }),
      );

      const skipped = await runRoundFinish({
        pr: 12,
        planPath,
        skipPush: true,
        discard: true,
        noPost: true,
        noResolve: true,
      });
      expect(mocks.runSync).toHaveBeenCalledWith(
        12,
        true,
        undefined,
        expect.any(Number),
      );
      expect(mocks.runPush).not.toHaveBeenCalled();
      expect(mocks.runReply).toHaveBeenCalledWith({
        pr: 12,
        planPath,
        post: false,
        resolve: false,
        task: undefined,
        deadlineMs: expect.any(Number),
      });
      expect(skipped).toMatchObject({
        phase: 'done',
        pushed: false,
        replied: true,
      });

      // --in-place forbids --discard even with --skip-push.
      writeState(
        autofixPrPaths(root, 12).statePath,
        makeState(root, { inPlace: true }),
      );
      await expect(
        runRoundFinish({ pr: 12, planPath, skipPush: true, discard: true }),
      ).rejects.toThrow(/--discard is not allowed for an --in-place watch/);
    });
  });

  describe('the one call time budget', () => {
    // The tool kills a helper at ten minutes and keeps only what streamed;
    // a composite prints nothing until its last line, so every stage is
    // capped by what the call has left and a stage that cannot start is
    // skipped with a structured answer.
    const CAP_MS = AUTOFIX_PR_TIMEOUT_MS;
    const SAFETY_MS = 30_000;
    let start: number;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      start = Date.now();
    });

    afterEach(() => vi.useRealTimers());

    it('caps push and reply by the budget left after a slow sync, not by their own constants', async () => {
      const planPath = join(root, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
      mocks.runSync.mockImplementation(() => {
        // A slow submodule fetch eats all but ten seconds of the call.
        vi.setSystemTime(start + CAP_MS - SAFETY_MS - 10_000);
        return { synced: true, moved: false, headSha: HEAD };
      });
      mocks.runPush.mockReturnValue({
        pushed: true,
        sha: NEW_HEAD,
        pushes: 1,
        maxPushes: 20,
      });
      mocks.runReply.mockReturnValue(makeReplyOutcome());

      const outcome = await runRoundFinish({ pr: 12, planPath });

      expect(outcome.phase).toBe('done');
      expect(mocks.runPush.mock.calls[0]![3]).toBe(start + CAP_MS - SAFETY_MS);
      const replyArgs = mocks.runReply.mock.calls[0]![0] as {
        deadlineMs?: number;
      };
      expect(replyArgs.deadlineMs).toBe(start + CAP_MS - SAFETY_MS);
      // Ten seconds left, not a fresh nine-minute push budget.
      expect(replyArgs.deadlineMs! - Date.now()).toBe(10_000);
    });

    it('answers budget instead of pushing when the sync used the whole call', async () => {
      const planPath = join(root, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
      mocks.runSync.mockImplementation(() => {
        vi.setSystemTime(start + CAP_MS);
        return { synced: true, moved: false, headSha: HEAD };
      });

      const outcome = await runRoundFinish({ pr: 12, planPath });

      expect(outcome).toMatchObject({
        phase: 'budget',
        pushed: false,
        replied: false,
      });
      expect(outcome.reason).toMatch(/time budget/);
      expect(mocks.runPush).not.toHaveBeenCalled();
      expect(mocks.runReply).not.toHaveBeenCalled();
    });

    it('keeps a landed push in the budget answer so it is never pushed twice', async () => {
      const planPath = join(root, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
      });
      mocks.runPush.mockImplementation(() => {
        vi.setSystemTime(start + CAP_MS);
        return { pushed: true, sha: NEW_HEAD, pushes: 3, maxPushes: 20 };
      });

      const outcome = await runRoundFinish({ pr: 12, planPath });

      expect(outcome).toMatchObject({
        phase: 'budget',
        pushed: true,
        sha: NEW_HEAD,
        pushes: 3,
        replied: false,
      });
      expect(mocks.runReply).not.toHaveBeenCalled();
    });

    it('answers budget from round-begin without taking a snapshot it has no time for', async () => {
      mocks.runSync.mockImplementation(() => {
        vi.setSystemTime(start + CAP_MS);
        return { synced: true, moved: true, headSha: NEW_HEAD };
      });

      const outcome = await runRoundBegin({ pr: 12 });

      expect(outcome).toMatchObject({
        action: 'budget',
        synced: true,
        moved: true,
        eventCount: 0,
      });
      expect(outcome.reason).toMatch(/time budget/);
      expect(mocks.takeSnapshot).not.toHaveBeenCalled();
      expect(mocks.fetchCiLog).not.toHaveBeenCalled();
    });

    // A sync the deadline truncated answers the same `synced: false` real
    // breakage does. Classifying it as breakage ends a healthy watch
    // (`blocked`, `stop`) or discards the round's verified fix
    // (`sync_blocked`), so the deadline is read first on every such path.
    it('answers budget, not breakage, for a sync the deadline truncated', async () => {
      const planPath = join(root, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
      mocks.runSync.mockImplementation(() => {
        vi.setSystemTime(Date.now() + CAP_MS);
        return {
          synced: false,
          headSha: HEAD,
          moved: false,
          reason: 'not clean',
        };
      });

      expect(await runRoundBegin({ pr: 12 })).toMatchObject({
        action: 'budget',
      });
      expect(await runRoundFinish({ pr: 12, planPath })).toMatchObject({
        phase: 'budget',
        pushed: false,
      });
      expect(
        await runRoundFinish({
          pr: 12,
          planPath,
          skipPush: true,
          discard: true,
        }),
      ).toMatchObject({ phase: 'budget' });
      expect(mocks.takeSnapshot).not.toHaveBeenCalled();
      expect(mocks.runPush).not.toHaveBeenCalled();

      // The second sync of the automatic resync retry is bounded the same.
      mocks.runSync
        .mockReturnValueOnce({ synced: true, moved: false, headSha: HEAD })
        .mockImplementation(() => {
          vi.setSystemTime(Date.now() + CAP_MS);
          return {
            synced: false,
            headSha: HEAD,
            moved: false,
            reason: 'not clean',
          };
        });
      mocks.takeSnapshot.mockReturnValue(
        makeTakeResult(root, { action: 'resync' }),
      );
      expect(await runRoundBegin({ pr: 12 })).toMatchObject({
        action: 'budget',
      });
      expect(mocks.takeSnapshot).toHaveBeenCalledTimes(1);
    });

    it('turns a push the deadline killed into budget, not a failed push', async () => {
      const planPath = join(root, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
      mocks.runSync.mockReturnValue({
        synced: true,
        headSha: HEAD,
        moved: false,
      });
      mocks.runPush.mockReturnValue({
        pushed: false,
        action: 'budget',
        reason: 'the call did not have time left to push',
      });

      expect(await runRoundFinish({ pr: 12, planPath })).toMatchObject({
        phase: 'budget',
        pushed: false,
        replied: false,
      });
      expect(mocks.runReply).not.toHaveBeenCalled();
    });

    it('adopts a commit sync found already on the remote instead of answering nothing to push', async () => {
      const planPath = join(root, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
      const FIX = 'f'.repeat(40);
      mocks.runSync.mockReturnValue({
        synced: true,
        headSha: FIX,
        moved: true,
        alreadyOnRemote: true,
      });
      mocks.runPush.mockReturnValue({
        pushed: false,
        reason: 'nothing to push: HEAD is the PR head',
      });
      mocks.runReply.mockReturnValue(makeReplyOutcome());

      expect(await runRoundFinish({ pr: 12, planPath })).toMatchObject({
        phase: 'done',
        pushed: false,
        adopted: true,
        sha: FIX,
        replied: true,
      });
      expect(mocks.runReply).toHaveBeenCalledTimes(1);

      // Control: when `sync` fast-forwarded to someone else's push (`moved:
      // true` WITHOUT `alreadyOnRemote`), `nothing to push` really means the
      // fix agent left no commit — never adopt their commit as ours.
      mocks.runReply.mockClear();
      mocks.runSync.mockReturnValue({
        synced: true,
        headSha: 'e'.repeat(40),
        moved: true,
      });
      expect(await runRoundFinish({ pr: 12, planPath })).toMatchObject({
        phase: 'push',
        pushed: false,
        replied: false,
      });
      expect(mocks.runReply).not.toHaveBeenCalled();
    });

    it('passes adopt=true to runPush when sync reports alreadyOnRemote with snapshotRound, or when --adopt is explicit', async () => {
      const planPath = join(root, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
      const FIX = 'f'.repeat(40);
      mocks.runSync.mockReturnValue({
        synced: true,
        headSha: FIX,
        moved: true,
        alreadyOnRemote: true,
      });
      mocks.runPush.mockReturnValue({
        pushed: false,
        adopted: true,
        sha: FIX,
        pushes: 0,
        maxPushes: 20,
      });
      mocks.runReply.mockReturnValue(makeReplyOutcome());

      expect(
        await runRoundFinish({ pr: 12, planPath, snapshotRound: 'round-1' }),
      ).toMatchObject({
        phase: 'done',
        pushed: false,
        adopted: true,
        sha: FIX,
        replied: true,
      });
      expect(mocks.runPush).toHaveBeenCalledWith(
        12,
        undefined,
        'round-1',
        expect.any(Number),
        true,
      );

      // Explicit `adopt: true` works even when a prior sync already moved head.
      mocks.runPush.mockClear();
      mocks.runSync.mockReturnValue({
        synced: true,
        headSha: FIX,
        moved: false,
      });
      expect(
        await runRoundFinish({
          pr: 12,
          planPath,
          snapshotRound: 'round-1',
          adopt: true,
        }),
      ).toMatchObject({ phase: 'done', adopted: true, sha: FIX });
      expect(mocks.runPush).toHaveBeenCalledWith(
        12,
        undefined,
        'round-1',
        expect.any(Number),
        true,
      );

      await expect(
        runRoundFinish({ pr: 12, planPath, adopt: true, skipPush: true }),
      ).rejects.toThrow(/--adopt cannot be used with --skip-push/);
    });

    it('answers budget without auto-discarding or replying when sync times out on its own submodule budget inside the call deadline', async () => {
      const planPath = join(root, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
      // `Date.now()` stays well before `deadline` (simulating `sync`'s own
      // 180 s submodule budget running out while the 10-minute call has plenty
      // of time left).
      mocks.runSync.mockReturnValue({
        synced: false,
        headSha: HEAD,
        moved: false,
        timedOut: true,
        reason: 'not clean',
      });

      expect(await runRoundBegin({ pr: 12 })).toMatchObject({
        action: 'budget',
      });
      // Must NOT escalate to a second `sync --discard` after a timed-out sync.
      expect(mocks.runSync).toHaveBeenCalledTimes(1);
      expect(mocks.takeSnapshot).not.toHaveBeenCalled();

      mocks.runSync.mockClear();
      expect(await runRoundFinish({ pr: 12, planPath })).toMatchObject({
        phase: 'budget',
        pushed: false,
        replied: false,
      });
      expect(mocks.runPush).not.toHaveBeenCalled();

      // On `--skip-push --discard`, a timed-out sync must answer `budget`
      // rather than `stop` AND must not fall through to `reply`.
      expect(
        await runRoundFinish({
          pr: 12,
          planPath,
          skipPush: true,
          discard: true,
        }),
      ).toMatchObject({ phase: 'budget', pushed: false, replied: false });
      expect(mocks.runReply).not.toHaveBeenCalled();

      // The second sync of `round-begin`'s automatic resync retry honors
      // `timedOut: true` the same way.
      mocks.runSync
        .mockReturnValueOnce({ synced: true, moved: false, headSha: HEAD })
        .mockReturnValueOnce({
          synced: false,
          moved: false,
          headSha: HEAD,
          timedOut: true,
          reason: 'not clean',
        });
      mocks.takeSnapshot.mockReturnValue(
        makeTakeResult(root, { action: 'resync' }),
      );
      expect(await runRoundBegin({ pr: 12 })).toMatchObject({
        action: 'budget',
      });
    });

    it('still answers breakage for a sync that failed inside the deadline', async () => {
      const planPath = join(root, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
      mocks.runSync.mockReturnValue({
        synced: false,
        headSha: HEAD,
        moved: false,
        reason: 'not clean',
      });

      expect(await runRoundBegin({ pr: 12 })).toMatchObject({
        action: 'blocked',
      });
      expect(await runRoundFinish({ pr: 12, planPath })).toMatchObject({
        phase: 'sync',
        action: 'sync_blocked',
      });
      expect(
        await runRoundFinish({
          pr: 12,
          planPath,
          skipPush: true,
          discard: true,
        }),
      ).toMatchObject({ phase: 'discard', action: 'stop' });
    });

    it('caps the CI log fetch by what the call has left, not by its own eight minutes', async () => {
      mocks.runSync.mockImplementation(() => {
        vi.setSystemTime(start + CAP_MS - SAFETY_MS - 60_000);
        return { synced: true, moved: false, headSha: HEAD };
      });
      mocks.takeSnapshot.mockReturnValue(
        makeTakeResult(root, {
          action: 'fix',
          events: [
            {
              type: 'ci_failed' as const,
              check: 'job-700',
              key: `job-700@${HEAD}`,
              runId: 700,
              url: 'https://github.com/o/r/actions/runs/700',
            },
          ],
        }),
      );
      mocks.fetchCiLog.mockResolvedValue({
        path: join(root, '.qwen', 'tmp', 'autofix-pr-12-ci-700.log'),
        jobs: [],
        unavailableJobs: [],
      });

      await runRoundBegin({ pr: 12 });

      expect(mocks.fetchCiLog.mock.calls[0]![5]).toBe(
        start + CAP_MS - SAFETY_MS,
      );
    });

    it('records a run whose log fetch no longer fits as unavailable and still returns the round', async () => {
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
      });
      mocks.takeSnapshot.mockReturnValue(
        makeTakeResult(root, {
          action: 'fix',
          events: [601, 602].map((runId) => ({
            type: 'ci_failed' as const,
            check: `job-${runId}`,
            key: `job-${runId}@${HEAD}`,
            runId,
            url: `https://github.com/o/r/actions/runs/${runId}`,
          })),
        }),
      );
      mocks.fetchCiLog.mockImplementation(async (_pr, runId) => {
        // The first log used what was left of the call.
        vi.setSystemTime(start + CAP_MS);
        return {
          path: join(root, '.qwen', 'tmp', `autofix-pr-12-ci-${runId}.log`),
          jobs: [],
          unavailableJobs: [],
        };
      });

      const outcome = await runRoundBegin({ pr: 12 });

      expect(mocks.fetchCiLog).toHaveBeenCalledTimes(1);
      expect(outcome.action).toBe('fix');
      expect(outcome.roundId).toBe('round-1');
      expect(outcome.ciLogs['601']).toMatchObject({ status: 'ok' });
      expect(outcome.ciLogs['602']).toMatchObject({
        status: 'unavailable',
        reason: expect.stringMatching(/time budget/),
      });
    });

    it('admits a resolve retry only with time for a full pass, not merely time left', async () => {
      const planPath = join(root, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
      });
      mocks.runPush.mockReturnValue({
        pushed: true,
        sha: NEW_HEAD,
        pushes: 1,
        maxPushes: 20,
      });
      mocks.runReply.mockImplementation(() => {
        // Five seconds left: past zero, below one full pass.
        vi.setSystemTime(start + CAP_MS - SAFETY_MS - 5_000);
        return makeReplyOutcome({
          resolveSkipped: [{ replyTo: 1002, reason: 'head_mismatch' }],
        });
      });

      const outcome = await runRoundFinish({ pr: 12, planPath });

      expect(mocks.runReply).toHaveBeenCalledTimes(1);
      expect(outcome.resolveRetried).toBeUndefined();
      expect(outcome.reply?.resolvedThreads).toEqual(['PRRT_1']);
    });

    it('does not start the resolve retry once the backoff spent the pass it needed', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
      vi.setSystemTime(start);
      vi.stubEnv('AUTOFIX_PR_RETRY_DELAY_MS', '2000');
      const planPath = join(root, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
      });
      mocks.runPush.mockReturnValue({
        pushed: true,
        sha: NEW_HEAD,
        pushes: 1,
        maxPushes: 20,
      });
      mocks.runReply.mockImplementation(() => {
        // A second more than one pass: admitted before the backoff, not after.
        vi.setSystemTime(start + CAP_MS - SAFETY_MS - 31_000);
        return makeReplyOutcome({
          resolveSkipped: [{ replyTo: 1002, reason: 'head_mismatch' }],
        });
      });

      const pending = runRoundFinish({ pr: 12, planPath });
      await vi.advanceTimersByTimeAsync(2_000);
      const outcome = await pending;

      expect(mocks.runReply).toHaveBeenCalledTimes(1);
      expect(outcome.resolveRetried).toBeUndefined();
      expect(outcome.reply?.resolvedThreads).toEqual(['PRRT_1']);
    });

    it('keeps the pushed sha and claims no retry when the call has no time for one', async () => {
      const planPath = join(root, '.qwen', 'tmp', 'autofix-pr-12-plan.json');
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
      });
      mocks.runPush.mockReturnValue({
        pushed: true,
        sha: NEW_HEAD,
        pushes: 3,
        maxPushes: 20,
      });
      mocks.runReply.mockImplementation(() => {
        vi.setSystemTime(start + CAP_MS - SAFETY_MS - 5_000);
        throw new Error('gh: HTTP 502');
      });

      const outcome = await runRoundFinish({ pr: 12, planPath });

      expect(mocks.runReply).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({
        phase: 'reply_failed',
        pushed: true,
        sha: NEW_HEAD,
        pushes: 3,
        replied: false,
      });
      expect(outcome.postRetried).toBeUndefined();
    });
  });

  describe('the watch summary', () => {
    it('carries reply and resolve as the watch was started with them', async () => {
      writeState(
        autofixPrPaths(root, 12).statePath,
        makeState(root, {
          watch: {
            every: 2,
            reply: false,
            resolve: false,
            instructions: '',
          },
        }),
      );
      mocks.runSync.mockReturnValue({
        synced: true,
        moved: false,
        headSha: HEAD,
      });
      mocks.takeSnapshot.mockReturnValue(
        makeTakeResult(root, { action: 'wait', events: [] }),
      );

      const outcome = await runRoundBegin({ pr: 12 });

      expect(outcome.watch.reply).toBe(false);
      expect(outcome.watch.resolve).toBe(false);
    });
  });
});
