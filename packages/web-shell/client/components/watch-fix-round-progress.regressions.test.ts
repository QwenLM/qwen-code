import { describe, expect, it } from 'vitest';
import type { ACPToolCall, Message } from '../adapters/types';
import type { WatchFixCollapseCompatibleItem } from './watch-fix-check-collapse';
import {
  analyzeWatchFixRound,
  applyWatchFixRoundProgress,
  isFoldableWatchFixTool,
  isWatchFixRoundItem,
} from './watch-fix-round-progress';

function msgItem(msg: Message): WatchFixCollapseCompatibleItem {
  return { type: 'message', key: msg.id, message: msg };
}

function makeAutofixTool(
  callId: string,
  command: string,
  output: unknown,
  overrides: Partial<ACPToolCall> = {},
): ACPToolCall {
  return {
    callId,
    toolName: 'autofix_pr',
    title: `autofix_pr ${command}`,
    kind: 'execute',
    status: 'completed',
    args: { command, pr: 21188 },
    rawOutput:
      typeof output === 'string'
        ? output
        : output !== undefined
          ? JSON.stringify(output)
          : undefined,
    ...overrides,
  };
}

describe('watch-fix-round-progress regressions (F5 and failure/approval variants)', () => {
  it('preserves background_round_collapse rows despite key collision with system marker and hides folded background replies (F5)', () => {
    const userItem = msgItem({
      id: 'u-bg',
      role: 'user',
      content: '/autofix-pr https://github.com/QwenLM/qwen-code/pull/21188',
      timestamp: 1000,
    });
    const toolsItem = msgItem({
      id: 'tg-bg',
      role: 'tool_group',
      timestamp: 1100,
      tools: [
        makeAutofixTool('c-bg-1', 'round-begin', {
          action: 'fix',
          eventCount: 1,
        }),
        makeAutofixTool('c-bg-2', 'round-finish', {
          phase: 'done',
          pushed: true,
          sha: '12345678',
          replied: false,
        }),
      ],
    });
    const sys1 = msgItem({ id: 'bg-m1', role: 'system', content: 'marker 1' });
    const rep1 = msgItem({ id: 'bg-a1', role: 'assistant', content: 'bg 1' });
    const sys2 = msgItem({ id: 'bg-m2', role: 'system', content: 'marker 2' });
    const rep2 = msgItem({ id: 'bg-a2', role: 'assistant', content: 'bg 2' });
    const latest = msgItem({
      id: 'bg-a3',
      role: 'assistant',
      content: 'latest visible reply',
    });

    const sourceItems: WatchFixCollapseCompatibleItem[] = [
      userItem,
      toolsItem,
      sys1,
      rep1,
      sys2,
      rep2,
      latest,
    ];

    const collapsedBgRow = {
      type: 'background_round_collapse',
      key: 'bg-m1', // Intentionally collides with sys1.key, matching MessageList
      backgroundRoundCollapse: {
        groupId: 'bg-m1',
        turnId: 'u-bg',
        roundCount: 2,
        collapsed: true,
        hiddenMessageIds: ['bg-m1', 'bg-a1', 'bg-m2', 'bg-a2'],
        hiddenMessageIdSet: new Set(['bg-m1', 'bg-a1', 'bg-m2', 'bg-a2']),
      },
    } as unknown as WatchFixCollapseCompatibleItem;

    const postItems: WatchFixCollapseCompatibleItem[] = [
      userItem,
      toolsItem,
      collapsedBgRow,
      latest,
    ];

    const collapsed = applyWatchFixRoundProgress(postItems, {
      sourceItems,
      enabled: true,
      isResponding: false,
    });
    expect(collapsed.filter(isWatchFixRoundItem)).toHaveLength(1);
    expect(
      collapsed.filter((item) => item.type === 'background_round_collapse'),
    ).toHaveLength(1);
    // Anchored in place before latest visible reply, not appended to the end.
    const collapsedOrder = collapsed.map((item) =>
      item.type === 'message' && item.message ? item.message.id : item.type,
    );
    expect(collapsedOrder).toEqual([
      'u-bg',
      'watch_fix_round',
      'background_round_collapse',
      'bg-a3',
    ]);
    const visibleMsgIds = collapsed
      .filter((item) => item.type === 'message' && item.message)
      .map((item) => item.message!.id);
    expect(visibleMsgIds).toEqual(['u-bg', 'bg-a3']);

    // Expanding the WatchFixRoundCard still respects collapsed background rounds
    const expandedRound = applyWatchFixRoundProgress(postItems, {
      sourceItems,
      enabled: true,
      isResponding: false,
      overrides: new Map([['u-bg', true]]),
    });
    expect(
      expandedRound.filter((item) => item.type === 'background_round_collapse'),
    ).toHaveLength(1);
    expect(
      expandedRound
        .filter((item) => item.type === 'message' && item.message)
        .map((item) => item.message!.id),
    ).not.toContain('bg-a1');

    // When the background_round_collapse itself is expanded, its messages stay visible
    const expandedBgRow = {
      type: 'background_round_collapse',
      key: 'bg-m1',
      backgroundRoundCollapse: {
        groupId: 'bg-m1',
        turnId: 'u-bg',
        roundCount: 2,
        collapsed: false,
        hiddenMessageIds: ['bg-m1', 'bg-a1', 'bg-m2', 'bg-a2'],
        hiddenMessageIdSet: new Set(['bg-m1', 'bg-a1', 'bg-m2', 'bg-a2']),
      },
    } as unknown as WatchFixCollapseCompatibleItem;
    const withExpandedBg = applyWatchFixRoundProgress(
      [userItem, toolsItem, expandedBgRow, sys1, rep1, sys2, rep2, latest],
      {
        sourceItems,
        enabled: true,
        isResponding: false,
      },
    );
    expect(
      withExpandedBg
        .filter((item) => item.type === 'message' && item.message)
        .map((item) => item.message!.id),
    ).toEqual(['u-bg', 'bg-m1', 'bg-a1', 'bg-m2', 'bg-a2', 'bg-a3']);
  });

  it('covers sync/discard round-finish failure phases, cancelled/lostSnapshot fix-end, and nested subTool approval', () => {
    for (const phase of ['sync', 'discard'] as const) {
      const res = analyzeWatchFixRound(
        [
          msgItem({
            id: `u-${phase}`,
            role: 'user',
            content:
              '/autofix-pr https://github.com/QwenLM/qwen-code/pull/21188',
          }),
          msgItem({
            id: `tg-${phase}`,
            role: 'tool_group',
            tools: [
              makeAutofixTool(`c-${phase}`, 'round-finish', {
                phase,
                pushed: false,
                replied: false,
              }),
            ],
          }),
        ],
        { isActiveTurn: false },
      );
      expect(res?.roundStatus).toBe('error');
      expect(res?.chips).toContainEqual({ kind: 'blocked', reason: phase });
    }

    const lostSnapshot = analyzeWatchFixRound(
      [
        msgItem({
          id: 'u-lost',
          role: 'user',
          content: 'Run /autofix-pr after-fix QwenLM/qwen-code#21188',
        }),
        msgItem({
          id: 'tg-lost',
          role: 'tool_group',
          tools: [
            makeAutofixTool('c-lost', 'fix-end', {
              attempt: 'a1',
              lostSnapshot: true,
            }),
          ],
        }),
      ],
      { isActiveTurn: false },
    );
    expect(lostSnapshot?.roundStatus).toBe('error');
    expect(lostSnapshot?.chips).toContainEqual({
      kind: 'error',
      reason: 'lost_snapshot',
    });

    const cancelledFix = analyzeWatchFixRound(
      [
        msgItem({
          id: 'u-cancel',
          role: 'user',
          content: 'Run /autofix-pr after-fix QwenLM/qwen-code#21188',
        }),
        msgItem({
          id: 'tg-cancel',
          role: 'tool_group',
          tools: [
            makeAutofixTool('c-cancel', 'fix-end', {
              attempt: 'a1',
              agent: { status: 'cancelled' },
            }),
          ],
        }),
      ],
      { isActiveTurn: false },
    );
    expect(cancelledFix?.roundStatus).toBe('error');
    expect(cancelledFix?.chips).toContainEqual({
      kind: 'error',
      reason: 'cancelled',
    });

    const parentWithPendingSubTool = makeAutofixTool(
      'parent-1',
      'push',
      {
        pushed: true,
        sha: 'abcdef12',
      },
      {
        subTools: [
          makeAutofixTool('nested-sub-1', 'push', undefined, {
            status: 'completed',
          }),
        ],
      },
    );
    expect(
      isFoldableWatchFixTool(parentWithPendingSubTool, 'nested-sub-1'),
    ).toBe(false);
  });

  it('narrows tool_search folding and keeps thinking visible when a round has nothing foldable', () => {
    const narrowMatch: ACPToolCall = {
      callId: 'ts-select-agent',
      toolName: 'tool_search',
      title: 'tool_search',
      kind: 'other',
      status: 'completed',
      args: { query: 'select:agent' },
    };
    const broadProse: ACPToolCall = {
      callId: 'ts-user-agent',
      toolName: 'tool_search',
      title: 'tool_search',
      kind: 'other',
      status: 'completed',
      args: { query: 'search for user agent header' },
    };
    const cronProse: ACPToolCall = {
      callId: 'ts-cron-prose',
      toolName: 'tool_search',
      title: 'tool_search',
      kind: 'other',
      status: 'completed',
      args: { query: 'cron expression parser' },
    };
    const cronSelectMatch: ACPToolCall = {
      callId: 'ts-select-cron',
      toolName: 'tool_search',
      title: 'tool_search',
      kind: 'other',
      status: 'completed',
      args: { query: 'select:cron_list' },
    };
    expect(isFoldableWatchFixTool(narrowMatch)).toBe(true);
    expect(isFoldableWatchFixTool(cronSelectMatch)).toBe(true);
    expect(isFoldableWatchFixTool(broadProse)).toBe(false);
    expect(isFoldableWatchFixTool(cronProse)).toBe(false);

    // Round with only a pending autofix tool has 0 foldable tools, so thinking stays visible.
    const sourceItems: WatchFixCollapseCompatibleItem[] = [
      msgItem({
        id: 'u-think',
        role: 'user',
        content: '/autofix-pr https://github.com/QwenLM/qwen-code/pull/21188',
      }),
      msgItem({
        id: 'th-1',
        role: 'thinking',
        content: 'Waiting for push approval',
      }),
      msgItem({
        id: 'tg-pending-only',
        role: 'tool_group',
        tools: [
          makeAutofixTool('c-only-pending', 'push', undefined, {
            status: 'pending',
          }),
        ],
      }),
    ];
    const result = applyWatchFixRoundProgress(sourceItems, {
      sourceItems,
      enabled: true,
      isResponding: true,
      pendingApprovalCallId: 'c-only-pending',
    });
    const visibleIds = result
      .filter((item) => item.type === 'message' && item.message)
      .map((item) => item.message!.id);
    expect(visibleIds).toContain('th-1');

    // Round with exactly 1 foldable tool folds thinking into the expandable card.
    const singleToolSource: WatchFixCollapseCompatibleItem[] = [
      msgItem({
        id: 'u-think-1',
        role: 'user',
        content: '/autofix-pr https://github.com/QwenLM/qwen-code/pull/21188',
      }),
      msgItem({
        id: 'th-fold-1',
        role: 'thinking',
        content: 'Inspecting PR state',
      }),
      msgItem({
        id: 'tg-single-foldable',
        role: 'tool_group',
        tools: [
          makeAutofixTool('c-single-rb', 'round-begin', {
            action: 'fix',
            eventCount: 1,
          }),
        ],
      }),
    ];
    const foldedSingle = applyWatchFixRoundProgress(singleToolSource, {
      sourceItems: singleToolSource,
      enabled: true,
      isResponding: false,
    });
    const singleVisibleIds = foldedSingle
      .filter((item) => item.type === 'message' && item.message)
      .map((item) => item.message!.id);
    expect(singleVisibleIds).not.toContain('th-fold-1');
  });
});
