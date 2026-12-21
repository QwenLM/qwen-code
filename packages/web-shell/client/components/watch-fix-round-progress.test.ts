/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ACPToolCall, Message } from '../adapters/types';
import {
  applyWatchFixCheckCollapse,
  type WatchFixCollapseCompatibleItem,
} from './watch-fix-check-collapse';
import {
  analyzeWatchFixRound,
  applyWatchFixRoundProgress,
  findCollapsedWatchFixRoundTurnId,
  isFoldableWatchFixTool,
  isWatchFixRoundItem,
  parseWatchFixRoundTrigger,
  type WatchFixParallelAgentsItem,
} from './watch-fix-round-progress';

function msgItem(message: Message): WatchFixCollapseCompatibleItem {
  return { type: 'message', key: message.id, message };
}

function makeTool(
  overrides: Partial<ACPToolCall> & { callId: string; toolName: string },
): ACPToolCall {
  return {
    title: overrides.toolName,
    kind: 'other',
    status: 'completed',
    ...overrides,
  };
}

function makeAutofixTool(
  callId: string,
  command: string,
  payload: Record<string, unknown>,
  extra: Partial<ACPToolCall> = {},
): ACPToolCall {
  const args: Record<string, unknown> = { command, pr: 21076 };
  return makeTool({
    callId,
    toolName: 'autofix_pr',
    title: `autofix_pr ${command}`,
    args,
    rawOutput: JSON.stringify(payload),
    ...extra,
  });
}

function makeQuietWaitPayload(pr = 21076): Record<string, unknown> {
  return {
    action: 'wait',
    pr,
    repo: 'QwenLM/qwen-code',
    host: 'github.com',
    url: `https://github.com/QwenLM/qwen-code/pull/${pr}`,
    headSha: '685bd95ca4fba79ba0383442a2a76d83c85ed130',
    roundId: 'r-1',
    eventCount: 1,
    eventTypes: ['ci_pending'],
    events: [{ type: 'ci_pending', checks: [{ name: 'ci' }] }],
    ciLogs: {},
    autoCompressRecommended: { threshold: 0.65, recommended: false },
    synced: true,
    moved: false,
    preparedHere: true,
  };
}

describe('parseWatchFixRoundTrigger', () => {
  it('recognizes /autofix-pr start, tick, after-fix, resume, stop, and status commands', () => {
    expect(parseWatchFixRoundTrigger('/autofix-pr 21076 --watch')).toEqual({
      kind: 'start',
      pr: 21076,
    });
    expect(
      parseWatchFixRoundTrigger(
        'Run /autofix-pr tick QwenLM/qwen-code#21076 --task t1 --autonomous\n\nGate output.',
      ),
    ).toEqual({ kind: 'tick', pr: 21076 });
    expect(
      parseWatchFixRoundTrigger(
        '/autofix-pr after-fix https://github.com/QwenLM/qwen-code/pull/21076 --autonomous',
      ),
    ).toEqual({ kind: 'after-fix', pr: 21076 });
    expect(parseWatchFixRoundTrigger('/autofix-pr status 21076')).toEqual({
      kind: 'status',
      pr: 21076,
    });
    expect(
      parseWatchFixRoundTrigger('Please run /autofix-pr later'),
    ).toBeNull();
  });
});

describe('analyzeWatchFixRound — 4-stage state machine & chips', () => {
  it('derives all 4 completed stages and rich chips for a full fix-and-publish round', () => {
    const turn: WatchFixCollapseCompatibleItem[] = [
      msgItem({
        id: 'u-1',
        role: 'user',
        content: '/autofix-pr 21076 --watch',
        timestamp: 1_000,
      }),
      msgItem({
        id: 'tg-1',
        role: 'tool_group',
        timestamp: 2_000,
        tools: [
          makeTool({
            callId: 'c-search',
            toolName: 'tool_search',
            args: { query: 'select:autofix_pr,cron_create' },
          }),
          makeAutofixTool('c-prep', 'prepare', {
            resumed: false,
            resolvedWorkspaceMode: 'worktree',
            autonomous: true,
          }),
          makeAutofixTool('c-begin', 'round-begin', {
            action: 'fix',
            eventCount: 2,
          }),
          makeTool({
            callId: 'c-brief',
            toolName: 'write_file',
            args: { file_path: '/repo/.qwen/tmp/autofix-pr-21076-brief.md' },
          }),
          makeTool({
            callId: 'c-agent',
            toolName: 'agent',
            args: { description: 'fix PR #21076 review feedback' },
          }),
          makeAutofixTool('c-rerun', 'rerun', {
            rerun: true,
            deferred: false,
            checks: ['lint', 'unit'],
          }),
          makeTool({
            callId: 'c-plan',
            toolName: 'write_file',
            args: { file_path: '/repo/.qwen/tmp/autofix-pr-21076-plan.json' },
          }),
          makeAutofixTool('c-finish', 'round-finish', {
            phase: 'done',
            pushed: true,
            sha: 'f07eca0123456789',
            replied: true,
            resolvedThreads: ['t1', 't2'],
            posted: ['r1', 'r2'],
          }),
          makeTool({
            callId: 'c-cron',
            toolName: 'cron_create',
            args: { cron: '*/5 * * * *' },
          }),
        ],
      }),
      msgItem({
        id: 'a-1',
        role: 'assistant',
        content: 'Fixed feedback and pushed f07eca0.',
        timestamp: 45_000,
      }),
    ];

    const summary = analyzeWatchFixRound(turn);
    expect(summary).not.toBeNull();
    expect(summary!.prNumber).toBe(21076);
    expect(summary!.roundStatus).toBe('completed');
    expect(summary!.elapsedMs).toBe(44_000);
    expect(summary!.stages).toEqual([
      { id: 'sync', status: 'completed' },
      { id: 'fix', status: 'completed' },
      { id: 'publish', status: 'completed' },
      { id: 'watch', status: 'completed' },
    ]);
    expect(summary!.chips).toEqual([
      { kind: 'pushed', sha: 'f07eca0' },
      { kind: 'threads_resolved', count: 2 },
      { kind: 'rerun_ci', count: 2, deferred: false },
      { kind: 'watching' },
    ]);
    expect(summary!.foldedToolCount).toBe(9);
  });

  it('marks skipped middle stages when a start round only prepares and schedules watch', () => {
    const turn: WatchFixCollapseCompatibleItem[] = [
      msgItem({
        id: 'u-start',
        role: 'user',
        content: '/autofix-pr 21076 --watch --every 5',
        timestamp: 1_000,
      }),
      msgItem({
        id: 'tg-start',
        role: 'tool_group',
        timestamp: 4_000,
        tools: [
          makeAutofixTool('c-prep', 'prepare', {
            resumed: false,
            resolvedWorkspaceMode: 'worktree',
            autonomous: false,
          }),
          makeAutofixTool('c-sched', 'schedule', {
            every: 5,
            reply: true,
          }),
          makeTool({ callId: 'c-cron', toolName: 'cron_create' }),
        ],
      }),
    ];

    const summary = analyzeWatchFixRound(turn);
    expect(summary).not.toBeNull();
    expect(summary!.stages).toEqual([
      { id: 'sync', status: 'completed' },
      { id: 'fix', status: 'skipped' },
      { id: 'publish', status: 'skipped' },
      { id: 'watch', status: 'completed' },
    ]);
    expect(summary!.chips).toEqual([{ kind: 'watching', everyMinutes: 5 }]);
  });

  it('highlights the active stage when streaming / running', () => {
    const turn: WatchFixCollapseCompatibleItem[] = [
      msgItem({
        id: 'u-live',
        role: 'user',
        content: 'Run /autofix-pr tick QwenLM/qwen-code#21076 --autonomous',
        source: 'cron',
        timestamp: 1_000,
      }),
      msgItem({
        id: 'tg-live',
        role: 'tool_group',
        timestamp: 2_000,
        tools: [
          makeAutofixTool('c-begin', 'round-begin', {
            action: 'fix',
            eventCount: 1,
          }),
          makeTool({
            callId: 'c-agent',
            toolName: 'agent',
            status: 'in_progress',
          }),
        ],
      }),
    ];

    const summary = analyzeWatchFixRound(turn, { isActiveTurn: true });
    expect(summary).not.toBeNull();
    expect(summary!.roundStatus).toBe('running');
    expect(summary!.activeStage).toBe('fix');
    expect(summary!.stages).toEqual([
      { id: 'sync', status: 'completed' },
      { id: 'fix', status: 'active' },
      { id: 'publish', status: 'pending' },
      { id: 'watch', status: 'pending' },
    ]);
    // Actively running agent stays visible while completed round-begin is foldable.
    expect(summary!.foldedToolCount).toBe(1);
  });

  it('captures error, blocked, and needs_human outcomes and strips control chars from SHA/reason', () => {
    const turn: WatchFixCollapseCompatibleItem[] = [
      msgItem({
        id: 'u-err',
        role: 'user',
        content: '/autofix-pr after-fix #21076',
        timestamp: 1_000,
      }),
      msgItem({
        id: 'tg-err',
        role: 'tool_group',
        timestamp: 5_000,
        tools: [
          makeAutofixTool('c-status', 'status', {
            watches: [
              {
                pr: 21076,
                needsHuman: [{ id: 'nh-1' }],
                watch: { taskId: 't1' },
              },
            ],
            unreadable: [],
          }),
          makeAutofixTool(
            'c-finish',
            'round-finish',
            {
              phase: 'reply_failed',
              pushed: true,
              sha: '\u202eABC1234deadbeef',
              replied: false,
              replyError: { refused: 'rate_limit', message: 'API limit' },
            },
            { status: 'completed' },
          ),
        ],
      }),
    ];

    const summary = analyzeWatchFixRound(turn);
    expect(summary).not.toBeNull();
    expect(summary!.roundStatus).toBe('error');
    expect(summary!.stages.find((s) => s.id === 'publish')?.status).toBe(
      'error',
    );
    expect(summary!.chips).toEqual(
      expect.arrayContaining([
        { kind: 'pushed', sha: 'abc1234' },
        { kind: 'needs_human', count: 1 },
        { kind: 'error', reason: 'rate_limit' },
      ]),
    );
  });

  it('unwraps legacy tool_call wrappers and returns null for non-watch or single quiet wait turns', () => {
    const quietWaitTurn: WatchFixCollapseCompatibleItem[] = [
      msgItem({
        id: 'u-quiet',
        role: 'user',
        content: 'Run /autofix-pr tick QwenLM/qwen-code#21076 --task t1',
        source: 'cron',
      }),
      msgItem({
        id: 'tg-quiet',
        role: 'tool_group',
        tools: [
          makeAutofixTool('c-q', 'round-begin', makeQuietWaitPayload(21076)),
        ],
      }),
    ];
    expect(analyzeWatchFixRound(quietWaitTurn)).toBeNull();

    const wrappedTurn: WatchFixCollapseCompatibleItem[] = [
      msgItem({
        id: 'u-wrap',
        role: 'user',
        content: '/autofix-pr 21076',
      }),
      msgItem({
        id: 'tg-wrap',
        role: 'tool_group',
        tools: [
          makeTool({
            callId: 'c-wrap',
            toolName: 'tool_call',
            args: {
              name: 'autofix_pr',
              arguments: { command: 'prepare', pr: 21076 },
            },
            rawOutput: JSON.stringify({
              resumed: true,
              resolvedWorkspaceMode: 'in_place',
              autonomous: false,
            }),
          }),
        ],
      }),
    ];
    const wrapped = analyzeWatchFixRound(wrappedTurn);
    expect(wrapped).not.toBeNull();
    expect(wrapped!.prNumber).toBe(21076);
    expect(wrapped!.stages[0]).toEqual({ id: 'sync', status: 'completed' });
  });
});

describe('applyWatchFixRoundProgress — folding safety & mutual exclusion', () => {
  it('folds orchestration tools while preserving assistant replies, pending approval, and failed tools', () => {
    const pendingTool = makeTool({
      callId: 'call-pending-bash',
      toolName: 'autofix_pr',
      status: 'pending',
      args: { command: 'push', pr: 21076 },
    });
    const failedTool = makeTool({
      callId: 'call-failed-reply',
      toolName: 'autofix_pr',
      status: 'failed',
      args: { command: 'reply', pr: 21076 },
      rawOutput: 'autofix-pr reply refused: {"refused":"network"}',
    });
    const sourceItems: WatchFixCollapseCompatibleItem[] = [
      msgItem({
        id: 'u-1',
        role: 'user',
        content: '/autofix-pr 21076 --watch',
      }),
      msgItem({
        id: 'th-1',
        role: 'thinking',
        content: 'checking status',
      }),
      msgItem({
        id: 'tg-orch',
        role: 'tool_group',
        tools: [
          makeTool({
            callId: 'c-search',
            toolName: 'tool_search',
            args: { query: 'select:autofix_pr' },
          }),
          makeAutofixTool('c-prep', 'prepare', {
            resumed: false,
            resolvedWorkspaceMode: 'worktree',
            autonomous: true,
          }),
          makeTool({
            callId: 'c-tmp',
            toolName: 'write_file',
            args: { file_path: '.qwen/tmp/autofix-pr-21076-brief.md' },
          }),
        ],
      }),
      msgItem({
        id: 'tg-mixed',
        role: 'tool_group',
        tools: [
          makeTool({ callId: 'c-cron', toolName: 'cron_list' }),
          pendingTool,
          failedTool,
        ],
      }),
      msgItem({
        id: 'a-mid',
        role: 'assistant',
        content: 'Needs approval to push and retry reply.',
      }),
    ];

    expect(isFoldableWatchFixTool(pendingTool, 'call-pending-bash')).toBe(
      false,
    );
    expect(isFoldableWatchFixTool(failedTool, 'call-pending-bash')).toBe(false);

    const collapsed = applyWatchFixRoundProgress(sourceItems, {
      sourceItems,
      enabled: true,
      isResponding: false,
      pendingApprovalCallId: 'call-pending-bash',
    });

    const roundItem = collapsed.find(isWatchFixRoundItem);
    expect(roundItem).toBeDefined();
    expect(roundItem!.watchFixRound.collapsed).toBe(true);
    expect(roundItem!.watchFixRound.foldedToolCount).toBe(4);
    expect(roundItem!.watchFixRound.hasPendingApproval).toBe(true);
    expect(roundItem!.watchFixRound.hasFailedTool).toBe(true);
    expect(roundItem!.watchFixRound.hiddenMessageIdSet.has('tg-orch')).toBe(
      true,
    );
    expect(roundItem!.watchFixRound.hiddenMessageIdSet.has('th-1')).toBe(true);
    expect(roundItem!.watchFixRound.hiddenToolCallIdSet.has('c-cron')).toBe(
      true,
    );

    // Pure orchestration tool_group and thinking are hidden.
    expect(
      collapsed.some((i) => i.type === 'message' && i.key === 'tg-orch'),
    ).toBe(false);
    expect(
      collapsed.some((i) => i.type === 'message' && i.key === 'th-1'),
    ).toBe(false);

    // Mixed tool_group stays visible with ONLY pending approval and failed tools.
    const mixedOut = collapsed.find(
      (i) => i.type === 'message' && i.key === 'tg-mixed',
    );
    expect(mixedOut).toBeDefined();
    if (
      mixedOut?.type === 'message' &&
      mixedOut.message.role === 'tool_group'
    ) {
      expect(mixedOut.message.tools.map((t) => t.callId)).toEqual([
        'call-pending-bash',
        'call-failed-reply',
      ]);
    }

    // Assistant text is preserved.
    expect(
      collapsed.some((i) => i.type === 'message' && i.key === 'a-mid'),
    ).toBe(true);

    // Locate helper can find hidden orchestration message/tool to auto-expand.
    expect(findCollapsedWatchFixRoundTurnId(collapsed, 'tg-orch')).toBe('u-1');
    expect(findCollapsedWatchFixRoundTurnId(collapsed, '', 'c-cron')).toBe(
      'u-1',
    );

    // Expanding restores every original message and tool.
    const expanded = applyWatchFixRoundProgress(sourceItems, {
      sourceItems,
      enabled: true,
      isResponding: false,
      pendingApprovalCallId: 'call-pending-bash',
      overrides: new Map([['u-1', true]]),
    });
    expect(expanded.find(isWatchFixRoundItem)?.watchFixRound.collapsed).toBe(
      false,
    );
    expect(
      expanded.some((i) => i.type === 'message' && i.key === 'tg-orch'),
    ).toBe(true);
    const expandedMixed = expanded.find(
      (i) => i.type === 'message' && i.key === 'tg-mixed',
    );
    if (
      expandedMixed?.type === 'message' &&
      expandedMixed.message.role === 'tool_group'
    ) {
      expect(expandedMixed.message.tools.map((t) => t.callId)).toEqual([
        'c-cron',
        'call-pending-bash',
        'call-failed-reply',
      ]);
    }
  });

  it('keeps active parallel_agents visible and folds settled parallel_agents', () => {
    const runningAgent: ACPToolCall = makeTool({
      callId: 'ag-run',
      toolName: 'agent',
      status: 'in_progress',
    });
    const doneAgent: ACPToolCall = makeTool({
      callId: 'ag-done',
      toolName: 'agent',
      status: 'completed',
    });
    const parallel: WatchFixParallelAgentsItem = {
      type: 'parallel_agents',
      key: 'pa-1',
      agents: [runningAgent, doneAgent],
    };
    const sourceItems: WatchFixCollapseCompatibleItem[] = [
      msgItem({ id: 'u-pa', role: 'user', content: '/autofix-pr 21076' }),
      msgItem({
        id: 'tg-pa',
        role: 'tool_group',
        tools: [
          makeAutofixTool('c-b', 'round-begin', {
            action: 'fix',
            eventCount: 1,
          }),
        ],
      }),
      parallel,
    ];

    const out = applyWatchFixRoundProgress(sourceItems, {
      sourceItems,
      enabled: true,
      isResponding: true,
    });
    const paOut = out.find((i) => i.type === 'parallel_agents') as
      | WatchFixParallelAgentsItem
      | undefined;
    expect(paOut).toBeDefined();
    expect(paOut!.agents.map((a) => a.callId)).toEqual(['ag-run']);
    const round = out.find(isWatchFixRoundItem)!;
    expect(round.watchFixRound.hiddenToolCallIdSet.has('ag-done')).toBe(true);
    expect(round.watchFixRound.activeStage).toBe('fix');
  });

  it('is mutually exclusive with WatchFixCheckCollapseRow groups (collapsed or expanded)', () => {
    const makeQuietTurn = (idx: number): WatchFixCollapseCompatibleItem[] => [
      msgItem({
        id: `u-q-${idx}`,
        role: 'user',
        content: `Run /autofix-pr tick QwenLM/qwen-code#21076 --task t1`,
        source: 'cron',
        timestamp: 1_000 + idx * 60_000,
      }),
      msgItem({
        id: `tg-q-${idx}`,
        role: 'tool_group',
        timestamp: 1_500 + idx * 60_000,
        tools: [
          makeAutofixTool(
            `c-q-${idx}`,
            'round-begin',
            makeQuietWaitPayload(21076),
          ),
        ],
      }),
    ];

    const activeFixTurn: WatchFixCollapseCompatibleItem[] = [
      msgItem({
        id: 'u-fix',
        role: 'user',
        content: 'Run /autofix-pr tick QwenLM/qwen-code#21076 --task t1',
        source: 'cron',
        timestamp: 300_000,
      }),
      msgItem({
        id: 'tg-fix',
        role: 'tool_group',
        timestamp: 305_000,
        tools: [
          makeAutofixTool('c-fix-b', 'round-begin', {
            action: 'fix',
            eventCount: 1,
          }),
          makeAutofixTool('c-fix-f', 'round-finish', {
            phase: 'done',
            pushed: true,
            sha: 'deadbeef1234',
            replied: false,
          }),
        ],
      }),
      msgItem({
        id: 'a-fix',
        role: 'assistant',
        content: 'Pushed fix deadbee.',
        timestamp: 310_000,
      }),
    ];

    const sourceItems = [
      ...makeQuietTurn(1),
      ...makeQuietTurn(2),
      ...activeFixTurn,
    ];

    const afterChecks = applyWatchFixCheckCollapse(sourceItems, {
      sourceItems,
      enabled: true,
      isResponding: false,
    });
    const afterRounds = applyWatchFixRoundProgress(afterChecks, {
      sourceItems,
      enabled: true,
      isResponding: false,
    });

    expect(
      afterRounds.filter((i) => i.type === 'watch_fix_check_collapse'),
    ).toHaveLength(1);
    const rounds = afterRounds.filter(isWatchFixRoundItem);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]!.watchFixRound.turnId).toBe('u-fix');
    expect(rounds[0]!.watchFixRound.chips).toEqual([
      { kind: 'pushed', sha: 'deadbee' },
    ]);
  });

  it('marks watch stage done and surfaces adopted SHA + plan_data needsHuman from round-finish without a trailing status call', () => {
    const roundFinishWithWatchActive = makeAutofixTool(
      'c-finish-wa',
      'round-finish',
      {
        phase: 'done',
        pushed: false,
        adopted: true,
        sha: 'abcdef123456',
        replied: true,
        watchActive: true,
        reply: {
          posted: [1],
          resolvedThreads: ['t1'],
        },
      },
      {
        args: {
          command: 'round-finish',
          pr: 21076,
          plan_data: {
            replies: [],
            needsHuman: ['IC_1: confirm API break'],
          },
        },
      },
    );

    const sourceItems: WatchFixCollapseCompatibleItem[] = [
      msgItem({
        id: 'u-wa',
        role: 'user',
        content: 'Run /autofix-pr tick QwenLM/qwen-code#21076 --task t1',
        source: 'cron',
        timestamp: 400_000,
      }),
      msgItem({
        id: 'tg-wa',
        role: 'tool_group',
        timestamp: 405_000,
        tools: [
          makeAutofixTool('c-rb-wa', 'round-begin', {
            action: 'fix',
            eventCount: 1,
          }),
          roundFinishWithWatchActive,
        ],
      }),
      msgItem({
        id: 'a-wa',
        role: 'assistant',
        content: 'Adopted abcdef1 and escalated 1 item.',
        timestamp: 410_000,
      }),
    ];

    const result = applyWatchFixRoundProgress(sourceItems, {
      sourceItems,
      enabled: true,
      isResponding: false,
    });
    const rounds = result.filter(isWatchFixRoundItem);
    expect(rounds).toHaveLength(1);
    const summary = rounds[0]!.watchFixRound;
    expect(summary.stages.find((s) => s.id === 'watch')?.status).toBe(
      'completed',
    );
    expect(summary.chips).toContainEqual({ kind: 'pushed', sha: 'abcdef1' });
    expect(summary.chips).toContainEqual({
      kind: 'threads_resolved',
      count: 1,
    });
    expect(summary.chips).toContainEqual({ kind: 'needs_human', count: 1 });
    expect(summary.chips).toContainEqual({ kind: 'watching' });
  });

  it('still folds orchestration tools when production transcriptToMessages stamps generatedUiToolCallId equal to callId', () => {
    const toolWithOwnId = makeAutofixTool(
      'c-prod-1',
      'round-begin',
      { action: 'fix', eventCount: 1 },
      { generatedUiToolCallId: 'c-prod-1' },
    );
    const toolWithExternalUi = makeAutofixTool(
      'c-prod-2',
      'round-finish',
      { phase: 'done', pushed: true, sha: '12345678', replied: false },
      { generatedUiToolCallId: 'external-ui-card-9' },
    );
    expect(isFoldableWatchFixTool(toolWithOwnId)).toBe(true);
    expect(isFoldableWatchFixTool(toolWithExternalUi)).toBe(false);
  });

  it('preserves trailing quiet check collapse rows after a fix round (F1)', () => {
    const fixTurn: WatchFixCollapseCompatibleItem[] = [
      msgItem({
        id: 'u-fix-f1',
        role: 'user',
        content: '/autofix-pr https://github.com/QwenLM/qwen-code/pull/21076',
        timestamp: 500_000,
      }),
      msgItem({
        id: 'tg-fix-f1',
        role: 'tool_group',
        timestamp: 501_000,
        tools: [
          makeAutofixTool('c-f1-1', 'round-begin', {
            action: 'fix',
            eventCount: 1,
          }),
          makeAutofixTool('c-f1-2', 'round-finish', {
            phase: 'done',
            pushed: true,
            sha: '12345678',
            replied: true,
          }),
        ],
      }),
      msgItem({
        id: 'a-fix-f1',
        role: 'assistant',
        content: 'Pushed 1234567.',
        timestamp: 505_000,
      }),
    ];
    const quiet1: WatchFixCollapseCompatibleItem[] = [
      msgItem({
        id: 'u-q1',
        role: 'user',
        content: 'Run /autofix-pr tick QwenLM/qwen-code#21076 --task t1',
        source: 'cron',
        timestamp: 600_000,
      }),
      msgItem({
        id: 'tg-q1',
        role: 'tool_group',
        timestamp: 601_000,
        tools: [
          makeAutofixTool('c-q1', 'round-begin', makeQuietWaitPayload(21076)),
        ],
      }),
    ];
    const quiet2: WatchFixCollapseCompatibleItem[] = [
      msgItem({
        id: 'u-q2',
        role: 'user',
        content: 'Run /autofix-pr tick QwenLM/qwen-code#21076 --task t1',
        source: 'cron',
        timestamp: 700_000,
      }),
      msgItem({
        id: 'tg-q2',
        role: 'tool_group',
        timestamp: 701_000,
        tools: [
          makeAutofixTool('c-q2', 'round-begin', makeQuietWaitPayload(21076)),
        ],
      }),
    ];
    const sourceItems = [...fixTurn, ...quiet1, ...quiet2];
    const afterChecks = applyWatchFixCheckCollapse(sourceItems, {
      sourceItems,
      enabled: true,
      isResponding: false,
    });
    expect(
      afterChecks.filter((item) => item.type === 'watch_fix_check_collapse'),
    ).toHaveLength(1);
    const afterRounds = applyWatchFixRoundProgress(afterChecks, {
      sourceItems,
      enabled: true,
      isResponding: false,
    });

    expect(afterRounds.filter(isWatchFixRoundItem)).toHaveLength(1);
    expect(
      afterRounds.filter((item) => item.type === 'watch_fix_check_collapse'),
    ).toHaveLength(1);
  });

  it('emits turn_outputs once in both collapsed and expanded rounds (F2)', () => {
    const turnOutputsItem: WatchFixCollapseCompatibleItem = {
      type: 'turn_outputs',
      key: 'outputs:u-f2',
    };
    const sourceItems: WatchFixCollapseCompatibleItem[] = [
      msgItem({
        id: 'u-f2',
        role: 'user',
        content: '/autofix-pr https://github.com/QwenLM/qwen-code/pull/21188',
        timestamp: 800_000,
      }),
      msgItem({
        id: 'tg-f2',
        role: 'tool_group',
        timestamp: 801_000,
        tools: [
          makeAutofixTool('c-f2-1', 'round-begin', {
            action: 'fix',
            eventCount: 1,
          }),
          makeAutofixTool('c-f2-2', 'round-finish', {
            phase: 'done',
            pushed: true,
            sha: 'deadbeef',
            replied: false,
          }),
        ],
      }),
      msgItem({
        id: 'a-f2',
        role: 'assistant',
        content: 'Pushed deadbee.',
        timestamp: 805_000,
      }),
      turnOutputsItem,
    ];

    const collapsed = applyWatchFixRoundProgress(sourceItems, {
      sourceItems,
      enabled: true,
      isResponding: false,
    });
    expect(collapsed.filter((i) => i.type === 'turn_outputs')).toHaveLength(1);

    const expanded = applyWatchFixRoundProgress(sourceItems, {
      sourceItems,
      enabled: true,
      isResponding: false,
      overrides: new Map([['u-f2', true]]),
    });
    expect(expanded.filter((i) => i.type === 'turn_outputs')).toHaveLength(1);
  });

  it('surfaces error/blocked status for round-finish push/sync/discard failures and fix-end failures (F3)', () => {
    const pushFailed = analyzeWatchFixRound(
      [
        msgItem({
          id: 'u-f3a',
          role: 'user',
          content: '/autofix-pr https://github.com/QwenLM/qwen-code/pull/21188',
        }),
        msgItem({
          id: 'tg-f3a',
          role: 'tool_group',
          tools: [
            makeAutofixTool('c-f3a-1', 'round-begin', {
              action: 'fix',
              eventCount: 1,
            }),
            makeAutofixTool('c-f3a-2', 'round-finish', {
              phase: 'push',
              pushed: false,
              replied: false,
              reason: 'push rejected by remote',
            }),
          ],
        }),
      ],
      { isActiveTurn: false },
    );
    expect(pushFailed?.roundStatus).toBe('error');
    expect(pushFailed?.stages.find((s) => s.id === 'publish')?.status).toBe(
      'error',
    );
    expect(pushFailed?.chips).toContainEqual({
      kind: 'blocked',
      reason: 'push rejected by remote',
    });

    const fixEndFailed = analyzeWatchFixRound(
      [
        msgItem({
          id: 'u-f3b',
          role: 'user',
          content: 'Run /autofix-pr after-fix QwenLM/qwen-code#21188',
        }),
        msgItem({
          id: 'tg-f3b',
          role: 'tool_group',
          tools: [
            makeAutofixTool('c-f3b-1', 'fix-end', {
              attempt: 'a1',
              agent: { status: 'failed' },
            }),
          ],
        }),
      ],
      { isActiveTurn: false },
    );
    expect(fixEndFailed?.roundStatus).toBe('error');
    expect(fixEndFailed?.stages.find((s) => s.id === 'fix')?.status).toBe(
      'error',
    );
    expect(fixEndFailed?.chips).toContainEqual({
      kind: 'error',
      reason: 'failed',
    });
  });

  it('never folds pending tools or tools matching pendingApprovalCallId via toolCallId (F4)', () => {
    const pendingTool = makeAutofixTool('c-f4-pending', 'push', undefined, {
      status: 'pending',
    });
    const matchedByToolCallId = makeAutofixTool(
      'key-1',
      'push',
      { pushed: true, sha: '12345678' },
      { toolCallId: 'producer-call-9', status: 'completed' },
    );
    expect(isFoldableWatchFixTool(pendingTool, null)).toBe(false);
    expect(isFoldableWatchFixTool(matchedByToolCallId, 'producer-call-9')).toBe(
      false,
    );
  });
});
