/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import {
  AUTOFIX_PR_TOOL_COMMANDS,
  getAutofixPrToolView,
} from './autofix-pr-tool';

function makeTool(
  overrides: Partial<ACPToolCall> & Pick<ACPToolCall, 'args'>,
): ACPToolCall {
  return {
    callId: 'call-1',
    toolName: 'autofix_pr',
    status: 'completed',
    ...overrides,
  };
}

function jsonTool(
  args: Record<string, unknown>,
  payload: unknown,
  extra: Partial<ACPToolCall> = {},
): ACPToolCall {
  return makeTool({
    args,
    rawOutput: JSON.stringify(payload),
    ...extra,
  });
}

describe('autofix_pr command list drift', () => {
  it('matches the core AUTOFIX_PR_COMMANDS list', () => {
    const source = readFileSync(
      fileURLToPath(
        new URL('../../../../core/src/tools/autofix-pr.ts', import.meta.url),
      ),
      'utf8',
    );
    const block = source.match(
      /export const AUTOFIX_PR_COMMANDS = \[([\s\S]*?)\] as const;/,
    );
    expect(block).not.toBeNull();
    const coreCommands = [...(block?.[1] ?? '').matchAll(/'([^']+)'/g)].map(
      (match) => match[1],
    );
    expect(coreCommands.length).toBeGreaterThan(10);
    expect([...AUTOFIX_PR_TOOL_COMMANDS].sort()).toEqual(coreCommands.sort());
  });
});

describe('getAutofixPrToolView', () => {
  it('parses a live ACP prepare result with content and rawOutput', () => {
    const payload = {
      worktreePath: '/tmp/autofix-pr-20820',
      branch: 'qwen-autofix/pr-20820',
      headSha: '46d5d9cc30d4fad2626f968fa5123f8395c7dfac',
      resolvedWorkspaceMode: 'worktree',
      autonomous: true,
      resumed: false,
      authorCanPush: true,
    };
    const output = JSON.stringify(payload);
    const view = getAutofixPrToolView(
      makeTool({
        args: {
          command: 'prepare',
          pr: 20820,
          repo: 'QwenLM/qwen-code',
          host: 'github.com',
          auto_workspace: true,
          watch: true,
          autonomous: true,
        },
        title:
          'AutofixPr: autofix-pr prepare 20820 --repo QwenLM/qwen-code --host github.com --auto-workspace --watch --autonomous',
        rawOutput: output,
        content: [{ type: 'content', content: { type: 'text', text: output } }],
      }),
    );
    expect(view).toEqual({
      command: 'prepare',
      pr: 20820,
      result: {
        kind: 'prepare',
        resumed: false,
        tookOver: false,
        mode: 'worktree',
        autonomous: true,
      },
    });
  });

  it('parses a historical transcript result that only carries rawOutput', () => {
    const view = getAutofixPrToolView(
      jsonTool(
        { command: 'round-begin', pr: 20820, task: 'c2716426818c' },
        {
          action: 'fix',
          pr: 20820,
          repo: 'QwenLM/qwen-code',
          title: 'feat(serve,web-shell): surface daemon resource headroom',
          eventCount: 13,
          eventTypes: ['ci_pending', 'issue_comment'],
          events: [{ type: 'ci_pending', checks: ['verify'] }],
          synced: true,
          moved: false,
          watch: { every: 2 },
          preparedHere: true,
          unattended: false,
          autonomous: true,
        },
      ),
    );
    expect(view).toEqual({
      command: 'round-begin',
      pr: 20820,
      result: { kind: 'round-action', action: 'fix', eventCount: 13 },
    });
  });

  it('keeps waiting rounds and snapshot event lists grounded', () => {
    const wait = getAutofixPrToolView(
      jsonTool(
        { command: 'round-begin', pr: 20820 },
        { action: 'wait', eventCount: 1, events: [{ type: 'ci_pending' }] },
      ),
    );
    expect(wait?.result).toEqual({
      kind: 'round-action',
      action: 'wait',
      eventCount: 1,
    });
    const snapshot = getAutofixPrToolView(
      jsonTool(
        { command: 'snapshot', pr: 20820 },
        {
          action: 'wait',
          events: 5,
          eventTypes: ['ci_pending'],
        },
      ),
    );
    expect(snapshot?.result).toEqual({
      kind: 'round-action',
      action: 'wait',
      eventCount: 5,
    });
  });

  it('shows cancelled calls and lost snapshots as abnormal outcomes', () => {
    const cancelled = getAutofixPrToolView({
      ...jsonTool(
        { command: 'round-begin', pr: 20820 },
        { action: 'wait', eventCount: 0, events: [] },
      ),
      wasCancelled: true,
    });
    expect(cancelled?.result).toEqual({ kind: 'cancelled' });
    for (const message of [
      'Tool execution was cancelled.',
      'User intentionally cancelled this tool call',
      'The tool had already completed; its output was discarded.',
      'The tool had already completed, but its output was discarded when the user interrupted to send you a message',
      'The user interrupted this tool call to send you a message',
      'Tool call was cancelled before execution.',
      'Skipped because a permission request was cancelled before the user answered',
    ]) {
      expect(
        getAutofixPrToolView(
          jsonTool(
            { command: 'round-begin', pr: 20820 },
            {},
            { status: 'failed', rawOutput: message },
          ),
        )?.result,
      ).toEqual({ kind: 'cancelled' });
    }
    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'fix-end', pr: 20820, attempt: 'attempt-1' },
          { attempt: 'attempt-1', lostSnapshot: true },
        ),
      )?.result,
    ).toEqual({
      kind: 'fix-end',
      agentStatus: null,
      lostSnapshot: true,
    });
  });

  it('parses round destructive, blocked, and push-limit outcomes', () => {
    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'round-begin', pr: 20820 },
          {
            action: 'blocked',
            reason: 'merge conflict',
            autoDiscarded: true,
            dropped: 2,
            unpushed: 1,
            abandonedFix: { startedAt: null },
            moved: true,
            resyncAttempts: 2,
            syncAction: 'merge',
          },
        ),
      )?.result,
    ).toEqual({
      kind: 'round-action',
      action: 'blocked',
      eventCount: null,
      reason: 'merge conflict',
      autoDiscarded: true,
      dropped: 2,
      unpushed: 1,
      abandonedFix: true,
      moved: true,
      resyncAttempts: 2,
      syncAction: 'merge',
    });
    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'round-finish', pr: 20820 },
          {
            phase: 'done',
            pushed: true,
            replied: true,
            reachedMaxPushes: true,
            sync: {
              dropped: 2,
              discardedChanges: true,
              abandonedFix: { startedAt: null },
              timedOut: true,
            },
            resolveRetryError: 'timeout',
          },
        ),
      )?.result,
    ).toMatchObject({
      kind: 'round-finish',
      reachedMaxPushes: true,
      dropped: 2,
      discardedChanges: true,
      resolveRetryError: 'timeout',
      abandonedFix: true,
      timedOut: true,
    });
    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'snapshot', pr: 20820 },
          { action: 'skip', reason: 'fix_in_flight', pr: 20820 },
        ),
      )?.result,
    ).toMatchObject({
      kind: 'round-action',
      action: 'skip',
      reason: 'fix_in_flight',
    });
    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'sync', pr: 20820 },
          {
            synced: true,
            moved: false,
            abandonedFix: { startedAt: null },
            timedOut: true,
          },
        ),
      )?.result,
    ).toMatchObject({
      kind: 'sync',
      abandonedFix: true,
      timedOut: true,
    });
    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'status', pr: undefined },
          {
            watches: [{ pr: 7, needsHuman: [{ kind: 'x' }] }],
            unreadable: [],
          },
        ),
      )?.result,
    ).toMatchObject({ kind: 'status', needsHumanCount: 1 });
  });

  it('parses prepare resume/takeover and in-place mode', () => {
    const view = getAutofixPrToolView(
      jsonTool(
        { command: 'prepare', pr: 12 },
        {
          resolvedWorkspaceMode: 'in_place',
          resumed: true,
          tookOver: true,
          autonomous: false,
        },
      ),
    );
    expect(view?.result).toEqual({
      kind: 'prepare',
      resumed: true,
      tookOver: true,
      mode: 'in_place',
      autonomous: false,
    });
  });

  it('parses schedule, push, sync and reply payloads', () => {
    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'schedule', pr: 20820 },
          {
            cron: '*/2 * * * *',
            recurring: true,
            durable: true,
            sessionMode: 'current',
            every: 2,
            reply: false,
          },
        ),
      )?.result,
    ).toEqual({ kind: 'schedule', every: 2, repliesOff: true });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'push', pr: 20820 },
          {
            pushed: true,
            sha: '685bd95ca4fba79ba0383442a2a76d83c85ed130',
            pushes: 2,
            maxPushes: 20,
          },
        ),
      )?.result,
    ).toEqual({
      kind: 'push',
      pushed: true,
      action: null,
      sha: '685bd95ca4fba79ba0383442a2a76d83c85ed130',
    });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'push', pr: 20820 },
          { pushed: false, action: 'resync', reason: 'remote moved' },
        ),
      )?.result,
    ).toEqual({
      kind: 'push',
      pushed: false,
      action: 'resync',
      sha: null,
      reason: 'remote moved',
    });

    expect(
      getAutofixPrToolView(
        jsonTool(
          {
            command: 'push',
            pr: 20820,
            adopt: true,
            snapshot_round: 'round-1',
          },
          {
            pushed: false,
            adopted: true,
            sha: '685bd95ca4fba79ba0383442a2a76d83c85ed130',
            pushes: 0,
            maxPushes: 20,
          },
        ),
      )?.result,
    ).toEqual({
      kind: 'push',
      pushed: false,
      adopted: true,
      action: null,
      sha: '685bd95ca4fba79ba0383442a2a76d83c85ed130',
    });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'sync', pr: 20820 },
          {
            synced: true,
            headSha: '90fbe6e97a182e9938fa5a91730b484a9eea1602',
            moved: true,
            unpushed: 47,
            dropped: 0,
          },
        ),
      )?.result,
    ).toEqual({
      kind: 'sync',
      synced: true,
      moved: true,
      unpushed: 47,
      dropped: 0,
      action: null,
      reason: null,
      discardedChanges: false,
    });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'sync', pr: 20820 },
          {
            synced: false,
            headSha: '90fbe6e97a182e9938fa5a91730b484a9eea1602',
            moved: false,
            action: 'merge',
            reason: 'merge conflict',
          },
        ),
      )?.result,
    ).toEqual({
      kind: 'sync',
      synced: false,
      moved: false,
      unpushed: null,
      dropped: null,
      action: 'merge',
      reason: 'merge conflict',
      discardedChanges: false,
    });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'sync', pr: 20820, discard: true },
          {
            synced: true,
            headSha: '90fbe6e9',
            moved: false,
            discardedChanges: true,
          },
        ),
      )?.result,
    ).toMatchObject({
      kind: 'sync',
      synced: true,
      discardedChanges: true,
    });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'reply', pr: 20820 },
          {
            posted: [
              {
                kind: 'summary',
                id: 'IC_kwDO',
                url: 'https://github.com/QwenLM/qwen-code/pull/20820#issuecomment-1',
              },
            ],
            skipped: 0,
            summarySkipped: false,
            handledCommentIds: 1,
            handledChecks: 0,
            ignoredChecks: 0,
            adopted: 0,
            resolvedThreads: ['PRRT_1', 'PRRT_2'],
            resolveSkipped: [{ replyTo: 124, reason: 'recheck_failed' }],
          },
        ),
      )?.result,
    ).toEqual({
      kind: 'reply',
      postedCount: 1,
      skipped: 0,
      resolvedCount: 2,
      resolveSkippedCount: 1,
    });
  });

  it('parses round-finish done and failure phases', () => {
    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'round-finish', pr: 20820 },
          {
            phase: 'done',
            pushed: true,
            sha: '685bd95ca4fba79ba0383442a2a76d83c85ed130',
            pushes: 2,
            maxPushes: 20,
            reachedMaxPushes: false,
            replied: true,
            reply: {
              posted: [{ kind: 'summary', id: 'IC_1', url: 'https://x' }],
              skipped: 0,
              summarySkipped: false,
              handledCommentIds: 1,
              handledChecks: 0,
              ignoredChecks: 0,
              adopted: 0,
              resolvedThreads: [],
              resolveSkipped: [],
            },
          },
        ),
      )?.result,
    ).toEqual({
      kind: 'round-finish',
      phase: 'done',
      pushed: true,
      adopted: false,
      sha: '685bd95ca4fba79ba0383442a2a76d83c85ed130',
      replied: true,
      reason: null,
      replyErrorCode: null,
      replyErrorMessage: null,
      discardedChanges: false,
    });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'round-finish', pr: 20820, discard: true },
          {
            phase: 'done',
            pushed: false,
            replied: true,
            sync: { synced: true, moved: false, discardedChanges: true },
          },
        ),
      )?.result,
    ).toMatchObject({
      kind: 'round-finish',
      phase: 'done',
      discardedChanges: true,
    });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'round-finish', pr: 20820 },
          {
            phase: 'reply_failed',
            pushed: false,
            replied: false,
            replyError: {
              refused: 'failed',
              next: 'needs_human',
              message:
                'Command failed: gh pr view 20820\nGraphQL: API rate limit already exceeded',
            },
          },
        ),
      )?.result,
    ).toEqual({
      kind: 'round-finish',
      phase: 'reply_failed',
      pushed: false,
      adopted: false,
      sha: null,
      replied: false,
      reason: null,
      replyErrorCode: 'failed',
      replyErrorMessage: 'Command failed: gh pr view 20820',
      discardedChanges: false,
    });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'round-finish', pr: 20820, skip_push: true },
          {
            phase: 'done',
            pushed: false,
            replied: true,
            reply: {
              posted: [],
              skipped: 0,
              summarySkipped: false,
              handledCommentIds: 12,
              handledChecks: 0,
              ignoredChecks: 0,
              adopted: 0,
              resolvedThreads: [],
              resolveSkipped: [],
            },
          },
        ),
      )?.result,
    ).toMatchObject({
      kind: 'round-finish',
      phase: 'done',
      pushed: false,
      replied: true,
    });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'round-finish', pr: 20820 },
          {
            phase: 'budget',
            pushed: false,
            replied: false,
            reason: 'round-finish ran out of its time budget',
          },
        ),
      )?.result,
    ).toMatchObject({
      kind: 'round-finish',
      phase: 'budget',
      pushed: false,
      replied: false,
      reason: 'round-finish ran out of its time budget',
    });
  });

  it('parses status watches in every representative state', () => {
    const statusTool = (
      pr: number,
      watch: Record<string, unknown>,
      unreadable?: Record<string, unknown>[],
    ) =>
      jsonTool(pr === 0 ? { command: 'status' } : { command: 'status', pr }, {
        now: '2026-12-16T05:32:22.484Z',
        watches: [{ pr, ...watch }],
        ...(unreadable ? { unreadable } : {}),
      });

    expect(
      getAutofixPrToolView(
        statusTool(20820, {
          watch: { every: 2, task: 'c2716426818c' },
          ended: null,
          stopped: null,
          needsHuman: [],
          fix: null,
        }),
      )?.result,
    ).toEqual({
      kind: 'status',
      watchCount: 1,
      selected: 'watching',
      needsHumanCount: 0,
      unreadableCount: 0,
    });

    expect(
      getAutofixPrToolView(
        statusTool(20820, {
          watch: null,
          ended: null,
          stopped: null,
          needsHuman: [{ kind: 'conflict', text: 'needs a human' }],
          fix: null,
        }),
      )?.result,
    ).toMatchObject({
      kind: 'status',
      selected: 'needsHuman',
      needsHumanCount: 1,
    });

    expect(
      getAutofixPrToolView(
        statusTool(20820, {
          watch: null,
          ended: null,
          stopped: null,
          needsHuman: [],
          fix: { attempt: 'a1', startedAt: null, fresh: true },
        }),
      )?.result,
    ).toMatchObject({ kind: 'status', selected: 'fixing' });

    expect(
      getAutofixPrToolView(
        statusTool(20820, {
          watch: null,
          ended: null,
          stopped: 'merged',
          needsHuman: [],
          fix: null,
        }),
      )?.result,
    ).toMatchObject({ kind: 'status', selected: 'merged' });

    expect(
      getAutofixPrToolView(
        statusTool(20820, {
          watch: null,
          ended: { at: '2026-12-16T05:00:00.000Z', reason: 'stopped' },
          stopped: null,
          needsHuman: [],
          fix: null,
        }),
      )?.result,
    ).toMatchObject({ kind: 'status', selected: 'ended' });

    expect(
      getAutofixPrToolView(
        statusTool(20820, {
          watch: null,
          ended: null,
          stopped: null,
          needsHuman: [],
          fix: null,
        }),
      )?.result,
    ).toMatchObject({ kind: 'status', selected: 'notScheduled' });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'status', pr: 20820 },
          { now: '2026-12-16T05:32:22.484Z', watches: [] },
        ),
      )?.result,
    ).toMatchObject({ kind: 'status', selected: 'missing', watchCount: 0 });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'status', pr: 20820 },
          {
            now: '2026-12-16T05:32:22.484Z',
            watches: [],
            unreadable: [{ pr: 20820, error: 'unreadable state' }],
          },
        ),
      )?.result,
    ).toMatchObject({
      kind: 'status',
      selected: 'unreadable',
      unreadableCount: 1,
    });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'status' },
          {
            now: '2026-12-16T05:32:22.484Z',
            watches: [{ pr: 1 }, { pr: 2 }],
            unreadable: [{ pr: 3, error: 'bad' }],
          },
        ),
      )?.result,
    ).toEqual({
      kind: 'status',
      watchCount: 2,
      selected: null,
      needsHumanCount: 0,
      unreadableCount: 1,
    });
  });

  it('parses ci-log, rerun, cleanup and fix-end payloads', () => {
    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'ci-log', pr: 20820, run_id: '49758756423' },
          { path: '/tmp/autofix-pr-20820-ci.log', jobs: ['lint', 'test'] },
        ),
      )?.result,
    ).toEqual({ kind: 'ci-log', jobCount: 2 });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'rerun', pr: 20820, run_id: '49758756423' },
          {
            rerun: true,
            runId: 49758756423,
            checks: ['Lint & Static', 'verify'],
          },
        ),
      )?.result,
    ).toEqual({
      kind: 'rerun',
      rerun: true,
      deferred: false,
      checksCount: 2,
      action: null,
      reason: null,
    });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'rerun', pr: 20820, run_id: '49758756423' },
          {
            rerun: false,
            runId: 49758756423,
            checks: [],
            action: 'resync',
            reason: 'head moved',
          },
        ),
      )?.result,
    ).toEqual({
      kind: 'rerun',
      rerun: false,
      deferred: false,
      checksCount: 0,
      action: 'resync',
      reason: 'head moved',
    });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'cleanup', pr: 20820 },
          { removed: true, worktreePath: '/tmp/autofix-pr-20820' },
        ),
      )?.result,
    ).toEqual({ kind: 'cleanup', removed: true });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'cleanup', pr: 20820 },
          {
            removed: false,
            worktreePath: '/tmp/autofix-pr-20820',
            reason: 'kept because worktree has unpushed commits',
          },
        ),
      )?.result,
    ).toEqual({ kind: 'cleanup', removed: false });

    expect(
      getAutofixPrToolView(
        jsonTool(
          { command: 'fix-end', pr: 20820, attempt: 'attempt-1' },
          {
            attempt: 'attempt-1',
            head: '685bd95ca4fba79ba0383442a2a76d83c85ed130',
            startedAt: '2026-12-16T05:00:00.000Z',
            snapshot: '/tmp/snapshot',
            brief: 'brief',
            agent: { status: 'completed', report: 'done' },
            watch: { task: 'c2716426818c', reply: true, resolve: true },
          },
        ),
      )?.result,
    ).toEqual({
      kind: 'fix-end',
      agentStatus: 'completed',
      lostSnapshot: false,
    });
  });

  it('parses attended and unattended native messages', () => {
    expect(
      getAutofixPrToolView(
        makeTool({
          args: { command: 'attended', pr: 20820 },
          rawOutput:
            'The fix agent of PR #20820 asks before its commands, as the approval mode says.',
        }),
      )?.result,
    ).toEqual({ kind: 'attended' });

    expect(
      getAutofixPrToolView(
        makeTool({
          args: { command: 'unattended', pr: 20820 },
          rawOutput:
            'The fix agent of PR #20820 runs its commands without asking in /tmp/autofix-pr-20820, while this session runs the watch.',
        }),
      )?.result,
    ).toEqual({ kind: 'unattended', alreadyAllowed: false });

    expect(
      getAutofixPrToolView(
        makeTool({
          args: { command: 'unattended', pr: 20820 },
          rawOutput:
            'Nothing recorded: YOLO mode already runs every command without asking.',
        }),
      )?.result,
    ).toEqual({ kind: 'unattended', alreadyAllowed: true });
  });

  it('surfaces coded refusals and plain failures without obscuring them', () => {
    const refusal =
      'autofix-pr round-finish refused: {"refused":"failed","next":"needs_human","message":"Command failed: gh pr view 20820 -R QwenLM/qwen-code --json state\\nGraphQL: API rate limit already exceeded for user ID 1166785."}\nGraphQL: API rate limit already exceeded for user ID 1166785.\n    at genericNodeError (node:internal/errors:999:15)';
    expect(
      getAutofixPrToolView(
        makeTool({
          args: { command: 'round-finish', pr: 20820 },
          status: 'failed',
          rawOutput: refusal,
        }),
      ),
    ).toEqual({
      command: 'round-finish',
      pr: 20820,
      result: {
        kind: 'error',
        code: 'failed',
        message:
          'Command failed: gh pr view 20820 -R QwenLM/qwen-code --json state',
      },
    });

    expect(
      getAutofixPrToolView(
        makeTool({
          args: { command: 'push', pr: 20820 },
          status: 'failed',
          rawOutput: '',
        }),
      )?.result,
    ).toEqual({ kind: 'error', code: null, message: null });

    expect(
      getAutofixPrToolView(
        makeTool({
          args: { command: 'prepare', pr: 20820 },
          status: 'failed',
          rawOutput:
            'Fixes of PR #20820 keep asking: the user did not confirm it.',
        }),
      )?.result,
    ).toEqual({
      kind: 'error',
      code: null,
      message: 'Fixes of PR #20820 keep asking: the user did not confirm it.',
    });
  });

  it('keeps the running header but invents no result before completion', () => {
    expect(
      getAutofixPrToolView(
        makeTool({
          args: { command: 'round-begin', pr: 20820 },
          status: 'pending',
          rawOutput: JSON.stringify({ action: 'fix', eventCount: 1 }),
        }),
      ),
    ).toEqual({ command: 'round-begin', pr: 20820, result: null });
  });

  it('falls back conservatively for unknown commands and malformed payloads', () => {
    expect(getAutofixPrToolView(makeTool({ args: { pr: 7 } }))).toBeUndefined();
    expect(
      getAutofixPrToolView(
        makeTool({ args: { command: 'mystery', pr: 7 }, rawOutput: '{}' }),
      ),
    ).toBeUndefined();
    expect(
      getAutofixPrToolView(
        makeTool({
          args: { command: 'prepare', pr: 7 },
          rawOutput: 'not json',
        }),
      ),
    ).toEqual({ command: 'prepare', pr: 7, result: null });
    expect(
      getAutofixPrToolView(
        jsonTool({ command: 'round-begin', pr: 7 }, { action: 'unknown' }),
      ),
    ).toEqual({ command: 'round-begin', pr: 7, result: null });
    expect(
      getAutofixPrToolView(
        jsonTool({ command: 'push', pr: 7 }, { pushed: false, action: 'spin' }),
      ),
    ).toEqual({ command: 'push', pr: 7, result: null });
    expect(
      getAutofixPrToolView(
        makeTool({
          args: { command: 'prepare', pr: 7 },
          rawOutput: { $qwenDisplayEnvelope: 1, enc: 'deflate', data: 'x' },
        }),
      ),
    ).toEqual({ command: 'prepare', pr: 7, result: null });
    expect(
      getAutofixPrToolView(
        makeTool({
          toolName: 'AUTOFIX_PR',
          args: { command: 'cleanup' },
          rawOutput: JSON.stringify({ removed: true }),
        }),
      ),
    ).toEqual({
      command: 'cleanup',
      pr: null,
      result: { kind: 'cleanup', removed: true },
    });
  });
});
