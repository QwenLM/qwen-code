/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ACPToolCall, Message } from '../adapters/types';
import {
  applyWatchFixCheckCollapse,
  buildWatchFixExcludedTurnIds,
  expandWatchFixCheckOverride,
  findCollapsedWatchFixCheckGroupId,
  inspectWatchFixNoChangeTurn,
  isWatchFixCheckCollapseItem,
  parseAutofixPrTickTarget,
  toggleWatchFixCheckOverride,
  type WatchFixCollapseCompatibleItem,
} from './watch-fix-check-collapse';

function makeRoundBeginPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    action: 'wait',
    pr: 20820,
    repo: 'QwenLM/qwen-code',
    host: 'github.com',
    url: 'https://github.com/QwenLM/qwen-code/pull/20820',
    title: 'Fix watch checks',
    isDraft: false,
    headSha: '685bd95ca4fba79ba0383442a2a76d83c85ed130',
    roundId: 'round-1',
    eventCount: 1,
    eventTypes: ['ci_pending'],
    events: [{ type: 'ci_pending', checks: [{ name: 'ci' }] }],
    ciLogs: {},
    autoCompressRecommended: { threshold: 0.65, recommended: false },
    synced: true,
    moved: false,
    preparedHere: true,
    unattended: false,
    autonomous: true,
    ...overrides,
  };
}

function makeSnapshotPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    action: 'wait',
    headSha: 'abc123def456',
    isDraft: false,
    url: 'https://github.com/QwenLM/qwen-code/pull/20820',
    truncated: [],
    events: 0,
    eventTypes: [],
    snapshot: '/tmp/snapshot.json',
    roundId: 'round-snap-1',
    ...overrides,
  };
}

function makeToolCall(overrides: Partial<ACPToolCall> = {}): ACPToolCall {
  return {
    callId: 'call-1',
    toolName: 'autofix_pr',
    title: 'autofix_pr round-begin 20820',
    kind: 'other',
    status: 'completed',
    args: { command: 'round-begin', pr: 20820, task: 'c2716426818c' },
    rawOutput: JSON.stringify(makeRoundBeginPayload()),
    ...overrides,
  };
}

function msgItem(message: Message): WatchFixCollapseCompatibleItem {
  return { type: 'message', key: message.id, message };
}

function makeWatchCheckTurn(
  idx: number,
  options: {
    source?: string;
    content?: string;
    pr?: number;
    repo?: string;
    host?: string;
    headSha?: string;
    timestamp?: number;
    payloadOverrides?: Record<string, unknown>;
    toolOverrides?: Partial<ACPToolCall>;
    tools?: ACPToolCall[];
    includeAssistant?: boolean;
    assistantText?: string;
    includeThinking?: boolean;
    extraItems?: WatchFixCollapseCompatibleItem[];
    sourceRecordIds?: string[];
  } = {},
): WatchFixCollapseCompatibleItem[] {
  const pr = options.pr ?? 20820;
  const repo = options.repo ?? 'QwenLM/qwen-code';
  const host = options.host ?? 'github.com';
  const headSha = options.headSha ?? '685bd95ca4fba79ba0383442a2a76d83c85ed130';
  const ts = options.timestamp ?? 1_700_000_000_000 + idx * 120_000;
  const userId = `u-${idx}`;
  const items: WatchFixCollapseCompatibleItem[] = [
    msgItem({
      id: userId,
      role: 'user',
      content:
        options.content ??
        `Run /autofix-pr tick ${repo}#${pr} --task c2716426818c --autonomous\n\nGate output. One quiet signal.`,
      timestamp: ts,
      ...('source' in options
        ? options.source !== undefined
          ? { source: options.source }
          : {}
        : { source: 'cron' }),
      ...(options.sourceRecordIds
        ? { sourceRecordIds: options.sourceRecordIds }
        : {}),
    }),
  ];

  if (options.includeThinking) {
    items.push(
      msgItem({
        id: `th-${idx}`,
        role: 'thinking',
        content: 'Checking PR state.',
        timestamp: ts + 500,
      }),
    );
  }

  const tools = options.tools ?? [
    makeToolCall({
      callId: `call-${idx}`,
      args: { command: 'round-begin', pr, task: 'c2716426818c' },
      rawOutput: JSON.stringify(
        makeRoundBeginPayload({
          pr,
          repo,
          host,
          url: `https://${host}/${repo}/pull/${pr}`,
          headSha,
          ...options.payloadOverrides,
        }),
      ),
      ...options.toolOverrides,
    }),
  ];
  if (tools.length > 0) {
    items.push(
      msgItem({
        id: `tg-${idx}`,
        role: 'tool_group',
        tools,
        timestamp: ts + 1000,
      }),
    );
  }

  if (options.extraItems) {
    items.push(...options.extraItems);
  }

  if (options.includeAssistant !== false) {
    items.push(
      msgItem({
        id: `a-${idx}`,
        role: 'assistant',
        content: options.assistantText ?? 'CI 运行中，无新事件。',
        timestamp: ts + 2000,
      }),
    );
  }

  return items;
}

/** Simulates applyTurnCollapse hiding thinking + tool_group behind a turn_collapse row. */
function simulateTurnCollapse(
  sourceItems: WatchFixCollapseCompatibleItem[],
): WatchFixCollapseCompatibleItem[] {
  const out: WatchFixCollapseCompatibleItem[] = [];
  let i = 0;
  while (i < sourceItems.length) {
    const item = sourceItems[i]!;
    if (
      item.type === 'message' &&
      'message' in item &&
      item.message.role === 'user'
    ) {
      const turnId = item.message.id;
      let j = i + 1;
      while (j < sourceItems.length) {
        const next = sourceItems[j]!;
        if (
          next.type === 'message' &&
          'message' in next &&
          next.message.role === 'user'
        ) {
          break;
        }
        j += 1;
      }
      const last = sourceItems[j - 1];
      const hasFinalAssistant =
        j > i + 2 &&
        last?.type === 'message' &&
        'message' in last &&
        last.message.role === 'assistant';
      out.push(item);
      if (hasFinalAssistant) {
        out.push({
          type: 'turn_collapse',
          key: turnId,
          turnCollapse: { turnId },
        });
        out.push(last);
      } else {
        for (let k = i + 1; k < j; k += 1) out.push(sourceItems[k]!);
      }
      i = j;
      continue;
    }
    out.push(item);
    i += 1;
  }
  return out;
}

describe('parseAutofixPrTickTarget', () => {
  it('parses canonical schedule and gate-wrapped tick prompts', () => {
    expect(
      parseAutofixPrTickTarget(
        'Run /autofix-pr tick QwenLM/qwen-code#20820 --task c2716426818c --autonomous\n\nGate output.',
      ),
    ).toEqual({ repo: 'QwenLM/qwen-code', prNumber: 20820 });
    expect(
      parseAutofixPrTickTarget(
        '/autofix-pr tick https://github.example.com/org/repo/pull/77 --no-reply',
      ),
    ).toEqual({
      host: 'github.example.com',
      repo: 'org/repo',
      prNumber: 77,
    });
    expect(
      parseAutofixPrTickTarget(
        'Run /autofix-pr tick --repo org/repo --host github.com 42 --task t1 --no-reply',
      ),
    ).toEqual({ host: 'github.com', repo: 'org/repo', prNumber: 42 });
    expect(
      parseAutofixPrTickTarget(
        'Run /autofix-pr tick QwenLM/qwen-code#20820 --repo org/repo --host github.com',
      ),
    ).toBeNull();
  });

  it('rejects non-tick commands, gate failures, and --audit ticks', () => {
    expect(parseAutofixPrTickTarget('/autofix-pr 20820')).toBeNull();
    expect(parseAutofixPrTickTarget('/autofix-pr resume 20820')).toBeNull();
    expect(parseAutofixPrTickTarget('/autofix-pr stop 20820')).toBeNull();
    expect(
      parseAutofixPrTickTarget(
        'Scheduled task abc (Every 2 minutes): its gate command failed',
      ),
    ).toBeNull();
    expect(
      parseAutofixPrTickTarget(
        'Run /autofix-pr tick QwenLM/qwen-code#20820 --audit',
      ),
    ).toBeNull();
    expect(
      parseAutofixPrTickTarget(
        'Run /autofix-pr tick QwenLM/qwen-code#20820 --audit=true',
      ),
    ).toBeNull();
    expect(
      parseAutofixPrTickTarget('Run /autofix-pr tick o/r#7 --audit-on-start'),
    ).toBeNull();
    expect(
      parseAutofixPrTickTarget('Run /autofix-pr tick o/r#7 extra instructions'),
    ).toBeNull();
    expect(
      parseAutofixPrTickTarget(
        'Run /autofix-pr tick --repo org/repo --host github.com 42 -- custom instructions',
      ),
    ).toBeNull();
  });
});

describe('applyWatchFixCheckCollapse — positive structured no-change runs', () => {
  it('merges consecutive completed round-begin wait checks even after applyTurnCollapse hides tool_group', () => {
    const sourceItems = [
      ...makeWatchCheckTurn(1, { includeThinking: true }),
      ...makeWatchCheckTurn(2, {
        payloadOverrides: { eventCount: 0, eventTypes: [], events: [] },
      }),
      ...makeWatchCheckTurn(3, { source: 'loop', includeAssistant: false }),
    ];
    const postTurnCollapse = simulateTurnCollapse(sourceItems);

    const collapsed = applyWatchFixCheckCollapse(postTurnCollapse, {
      sourceItems,
      enabled: true,
      isResponding: false,
    });

    expect(collapsed).toHaveLength(1);
    const row = collapsed[0]!;
    expect(isWatchFixCheckCollapseItem(row)).toBe(true);
    if (!isWatchFixCheckCollapseItem(row)) return;
    expect(row.watchFixCheckCollapse).toMatchObject({
      groupId: 'u-1',
      turnIds: ['u-1', 'u-2', 'u-3'],
      checkCount: 3,
      prNumber: 20820,
      repo: 'QwenLM/qwen-code',
      host: 'github.com',
      collapsed: true,
    });
    expect(row.watchFixCheckCollapse.hiddenMessageIdSet.has('tg-1')).toBe(true);
    expect(row.watchFixCheckCollapse.hiddenToolCallIdSet.has('call-2')).toBe(
      true,
    );
  });

  it('supports deferred tool_call wrapper, autofix_pr tool_search, standalone sync+snapshot, and JSON content fallback', () => {
    const deferredTurn = makeWatchCheckTurn(1, {
      tools: [
        {
          callId: 'search-1',
          toolName: 'tool_search',
          title: 'tool_search',
          kind: 'search',
          status: 'completed',
          args: { query: 'select:autofix_pr' },
          rawOutput: 'ok',
        },
        {
          callId: 'call-1',
          toolName: 'tool_call',
          title: 'autofix_pr',
          kind: 'other',
          status: 'completed',
          args: {
            name: 'autofix_pr',
            arguments: { command: 'round-begin', pr: 20820 },
          },
          rawOutput: undefined,
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: JSON.stringify(
                  makeRoundBeginPayload({ headSha: 'abc123def456' }),
                ),
              },
            },
          ],
        },
      ],
    });
    const standaloneTurn = makeWatchCheckTurn(2, {
      headSha: 'abc123def456',
      tools: [
        {
          callId: 'sync-2',
          toolName: 'autofix_pr',
          title: 'autofix_pr sync',
          kind: 'other',
          status: 'completed',
          args: { command: 'sync', pr: 20820 },
          rawOutput: JSON.stringify({
            synced: true,
            moved: false,
            headSha: 'abc123def456',
          }),
        },
        {
          callId: 'snap-2',
          toolName: 'autofix_pr',
          title: 'autofix_pr snapshot',
          kind: 'other',
          status: 'completed',
          args: { command: 'snapshot', pr: 20820 },
          rawOutput: JSON.stringify(makeSnapshotPayload()),
        },
      ],
    });

    const sourceItems = [...deferredTurn, ...standaloneTurn];
    const collapsed = applyWatchFixCheckCollapse(sourceItems, {
      sourceItems,
      enabled: true,
      isResponding: false,
    });

    expect(collapsed).toHaveLength(1);
    expect(isWatchFixCheckCollapseItem(collapsed[0]!)).toBe(true);
  });

  it('expands to show all original turns verbatim and preserves expand state when ticks append or prepend', () => {
    const turn0 = makeWatchCheckTurn(0);
    const turn1 = makeWatchCheckTurn(1);
    const turn2 = makeWatchCheckTurn(2);
    const turn3 = makeWatchCheckTurn(3);

    const baseSource = [...turn1, ...turn2];
    const basePost = simulateTurnCollapse(baseSource);
    const overrides = toggleWatchFixCheckOverride(new Map(), 'u-1', true, [
      'u-1',
      'u-2',
    ]);

    const expanded = applyWatchFixCheckCollapse(basePost, {
      sourceItems: baseSource,
      enabled: true,
      isResponding: false,
      overrides,
    });
    expect(isWatchFixCheckCollapseItem(expanded[0]!)).toBe(true);
    expect(expanded.slice(1)).toEqual(basePost);

    // Appending turn3 keeps group expanded.
    const appendedSource = [...turn1, ...turn2, ...turn3];
    const appendedExpanded = applyWatchFixCheckCollapse(
      simulateTurnCollapse(appendedSource),
      {
        sourceItems: appendedSource,
        enabled: true,
        isResponding: false,
        overrides,
      },
    );
    expect(
      isWatchFixCheckCollapseItem(appendedExpanded[0]!) &&
        appendedExpanded[0]!.watchFixCheckCollapse.collapsed,
    ).toBe(false);

    // Prepending older turn0 changes groupId to u-0 while keeping user's expand choice.
    const prependedSource = [...turn0, ...turn1, ...turn2];
    const prependedExpanded = applyWatchFixCheckCollapse(
      simulateTurnCollapse(prependedSource),
      {
        sourceItems: prependedSource,
        enabled: true,
        isResponding: false,
        overrides,
      },
    );
    expect(
      isWatchFixCheckCollapseItem(prependedExpanded[0]!) &&
        prependedExpanded[0]!.watchFixCheckCollapse.collapsed,
    ).toBe(false);

    // Explicitly collapsing resets all turnIds in the run.
    const recollapsedOverrides = toggleWatchFixCheckOverride(
      overrides,
      'u-0',
      false,
      ['u-0', 'u-1', 'u-2'],
    );
    const recollapsed = applyWatchFixCheckCollapse(
      simulateTurnCollapse(prependedSource),
      {
        sourceItems: prependedSource,
        enabled: true,
        isResponding: false,
        overrides: recollapsedOverrides,
      },
    );
    expect(recollapsed).toHaveLength(1);
    expect(
      isWatchFixCheckCollapseItem(recollapsed[0]!) &&
        recollapsed[0]!.watchFixCheckCollapse.collapsed,
    ).toBe(true);
  });

  it('locates collapsed group by hidden messageId, tool callId, and persisted sourceRecordIds', () => {
    const sourceItems = [
      ...makeWatchCheckTurn(1, { sourceRecordIds: ['rec-u1'] }),
      ...makeWatchCheckTurn(2, { sourceRecordIds: ['rec-u2'] }),
    ];
    const collapsed = applyWatchFixCheckCollapse(
      simulateTurnCollapse(sourceItems),
      { sourceItems, enabled: true, isResponding: false },
    );

    expect(findCollapsedWatchFixCheckGroupId(collapsed, 'tg-1')).toBe('u-1');
    expect(findCollapsedWatchFixCheckGroupId(collapsed, '', 'call-2')).toBe(
      'u-1',
    );
    expect(
      findCollapsedWatchFixCheckGroupId(
        collapsed,
        '',
        undefined,
        ['rec-u2'],
        sourceItems,
      ),
    ).toBe('u-1');
    // Records-only lookup without recordSourceItems must not falsely match.
    expect(
      findCollapsedWatchFixCheckGroupId(collapsed, '', undefined, ['rec-nope']),
    ).toBeNull();
    // Matches persisted record ids attached on the hidden tool call itself.
    const toolRecordSource = [
      ...makeWatchCheckTurn(1),
      ...makeWatchCheckTurn(2, {
        toolOverrides: { sourceRecordIds: ['rec-tool-2'] },
      }),
    ];
    const toolRecordCollapsed = applyWatchFixCheckCollapse(
      simulateTurnCollapse(toolRecordSource),
      { sourceItems: toolRecordSource, enabled: true, isResponding: false },
    );
    expect(
      findCollapsedWatchFixCheckGroupId(
        toolRecordCollapsed,
        '',
        undefined,
        ['rec-tool-2'],
        toolRecordSource,
      ),
    ).toBe('u-1');

    const expandedOverrides = expandWatchFixCheckOverride(new Map(), 'u-1');
    const expanded = applyWatchFixCheckCollapse(
      simulateTurnCollapse(sourceItems),
      {
        sourceItems,
        enabled: true,
        isResponding: false,
        overrides: expandedOverrides,
      },
    );
    expect(findCollapsedWatchFixCheckGroupId(expanded, 'tg-1')).toBeNull();
  });
});

describe('applyWatchFixCheckCollapse — strict fail-closed negative invariants', () => {
  it('never collapses a single check turn or checks for different PRs, repos, hosts, or headShas', () => {
    const single = makeWatchCheckTurn(1);
    expect(
      applyWatchFixCheckCollapse(single, {
        sourceItems: single,
        enabled: true,
        isResponding: false,
      }),
    ).toBe(single);

    const diffPr = [
      ...makeWatchCheckTurn(1, { pr: 100 }),
      ...makeWatchCheckTurn(2, { pr: 200 }),
    ];
    expect(
      applyWatchFixCheckCollapse(diffPr, {
        sourceItems: diffPr,
        enabled: true,
        isResponding: false,
      }),
    ).toBe(diffPr);

    const diffRepo = [
      ...makeWatchCheckTurn(1, { repo: 'org-a/app', pr: 42 }),
      ...makeWatchCheckTurn(2, { repo: 'org-b/app', pr: 42 }),
    ];
    expect(
      applyWatchFixCheckCollapse(diffRepo, {
        sourceItems: diffRepo,
        enabled: true,
        isResponding: false,
      }),
    ).toBe(diffRepo);

    const diffHost = [
      ...makeWatchCheckTurn(1, { host: 'github.com', repo: 'o/r', pr: 42 }),
      ...makeWatchCheckTurn(2, { host: 'ghe.internal', repo: 'o/r', pr: 42 }),
    ];
    expect(
      applyWatchFixCheckCollapse(diffHost, {
        sourceItems: diffHost,
        enabled: true,
        isResponding: false,
      }),
    ).toBe(diffHost);

    const diffHead = [
      ...makeWatchCheckTurn(1, { headSha: 'sha-1' }),
      ...makeWatchCheckTurn(2, { headSha: 'sha-2' }),
    ];
    expect(
      applyWatchFixCheckCollapse(diffHead, {
        sourceItems: diffHead,
        enabled: true,
        isResponding: false,
      }),
    ).toBe(diffHead);
  });

  it('never swallows user-authored turns, assistant-only turns, or non-JSON/truncated tool results', () => {
    // Manual user message (source undefined)
    expect(
      inspectWatchFixNoChangeTurn(makeWatchCheckTurn(1, { source: undefined })),
    ).toBeNull();
    // Missing source on user message (explicit delete)
    const manualTurn = makeWatchCheckTurn(1);
    if (manualTurn[0]!.type === 'message' && 'message' in manualTurn[0]!) {
      delete (manualTurn[0]!.message as { source?: string }).source;
    }
    expect(inspectWatchFixNoChangeTurn(manualTurn)).toBeNull();

    // Assistant prose only ("No changes"), no tool calls
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          tools: [],
          assistantText: 'No changes detected on PR #20820.',
        }),
      ),
    ).toBeNull();

    // Completed autofix_pr tool without structured JSON rawOutput (e.g. safe projection or truncation)
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          toolOverrides: { rawOutput: undefined, content: undefined },
        }),
      ),
    ).toBeNull();
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          toolOverrides: {
            rawOutput: '{"action":"wait", ... [output truncated]',
          },
        }),
      ),
    ).toBeNull();
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          toolOverrides: { rawOutput: 'PR #20820 unchanged' },
        }),
      ),
    ).toBeNull();
  });

  it.each([
    ['action fix', { action: 'fix' }],
    ['action stop', { action: 'stop' }],
    ['action resync', { action: 'resync' }],
    ['action budget', { action: 'budget' }],
    ['action blocked', { action: 'blocked' }],
    ['action skip', { action: 'skip', reason: 'fix_in_flight' }],
    ['refused payload', { refused: true }],
    ['synced false', { synced: false }],
    ['moved true', { moved: true }],
    ['autoDiscarded true', { autoDiscarded: true }],
    ['dropped commits', { dropped: 1 }],
    ['unpushed commits', { unpushed: 1 }],
    ['abandonedFix', { abandonedFix: { agentId: 'a1' } }],
    ['resyncAttempts > 1', { resyncAttempts: 2 }],
    ['proactiveAuditDue', { proactiveAuditDue: true }],
    ['lagging true', { lagging: true }],
    ['baseBehind true', { baseBehind: true }],
    ['preparedHere false', { preparedHere: false }],
    [
      'autoCompressRecommended true',
      { autoCompressRecommended: { recommended: true } },
    ],
    ['truncated non-empty', { truncated: ['reviewThreads'] }],
    ['eventsOmitted > 0', { eventsOmitted: 1 }],
    ['ciLogs non-empty', { ciLogs: { '123': { path: '/tmp/log' } } }],
    ['ciNoiseHints non-empty', { ciNoiseHints: ['transient'] }],
    [
      'untrusted_comment event',
      {
        eventCount: 1,
        eventTypes: ['untrusted_comment'],
        events: [{ type: 'untrusted_comment' }],
      },
    ],
    [
      'head_moved_externally event',
      {
        eventCount: 1,
        eventTypes: ['head_moved_externally'],
        events: [{ type: 'head_moved_externally' }],
      },
    ],
    [
      'unknown future event',
      {
        eventCount: 1,
        eventTypes: ['review_requested'],
        events: [{ type: 'review_requested' }],
      },
    ],
    [
      'eventCount mismatch',
      {
        eventCount: 1,
        eventTypes: [],
        events: [],
      },
    ],
    ['missing headSha', { headSha: '' }],
  ])('rejects round-begin payload with %s', (_label, payloadOverrides) => {
    expect(
      inspectWatchFixNoChangeTurn(makeWatchCheckTurn(1, { payloadOverrides })),
    ).toBeNull();
  });

  it('rejects mutating/non-whitelisted tools, pending approvals, failed/cancelled/in-progress tools, and non-check messages', () => {
    // round-begin with discard: true
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          toolOverrides: {
            args: { command: 'round-begin', pr: 20820, discard: true },
          },
        }),
      ),
    ).toBeNull();

    // Extra shell or edit tool alongside round-begin
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          tools: [
            makeToolCall({ callId: 'c1' }),
            {
              callId: 'c2',
              toolName: 'run_shell_command',
              title: 'git status',
              kind: 'execute',
              status: 'completed',
              args: { command: 'git status' },
            },
          ],
        }),
      ),
    ).toBeNull();

    // Mutating autofix_pr push command
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          tools: [
            makeToolCall({ callId: 'c1' }),
            makeToolCall({
              callId: 'c2',
              args: { command: 'push', pr: 20820 },
              rawOutput: JSON.stringify({ pushed: true }),
            }),
          ],
        }),
      ),
    ).toBeNull();

    // Pending approval
    expect(
      inspectWatchFixNoChangeTurn(makeWatchCheckTurn(1), {
        pendingApprovalCallId: 'call-1',
      }),
    ).toBeNull();

    // Failed, cancelled, in_progress, pending, background
    for (const bad of [
      { status: 'failed' as const },
      { status: 'in_progress' as const },
      { status: 'pending' as const },
      { wasCancelled: true },
      { backgroundResultPending: true },
      { executionMode: 'background' as const },
    ]) {
      expect(
        inspectWatchFixNoChangeTurn(
          makeWatchCheckTurn(1, { toolOverrides: bad }),
        ),
      ).toBeNull();
    }

    // System error / notice / mid-turn injection / parallel_agents / turn_outputs / streaming
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          extraItems: [
            msgItem({
              id: 'sys-err',
              role: 'system',
              content: 'Request failed',
              source: 'turn_error',
            }),
          ],
        }),
      ),
    ).toBeNull();
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          extraItems: [{ type: 'parallel_agents', key: 'pa-1' }],
        }),
      ),
    ).toBeNull();
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          extraItems: [{ type: 'turn_outputs', key: 'to-1' }],
        }),
      ),
    ).toBeNull();
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          extraItems: [
            msgItem({
              id: 'a-stream',
              role: 'assistant',
              content: 'checking...',
              isStreaming: true,
            }),
          ],
          includeAssistant: false,
        }),
      ),
    ).toBeNull();

    // Background turn metadata, local commands, non-default assistant sources, and multi-agent authors
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          extraItems: [
            msgItem({
              id: 'a-src',
              role: 'assistant',
              content: 'Notice',
              source: 'background_notification',
            }),
          ],
          includeAssistant: false,
        }),
      ),
    ).toBeNull();
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          extraItems: [
            msgItem({
              id: 'a-author',
              role: 'assistant',
              content: 'Reply',
              author: { name: 'reviewer' },
            }),
          ],
          includeAssistant: false,
        }),
      ),
    ).toBeNull();
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          toolOverrides: { agentPath: '/root/worker' },
        }),
      ),
    ).toBeNull();
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          toolOverrides: { generatedUiToolCallId: 'ui-1' },
        }),
      ),
    ).toBeNull();
    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, {
          toolOverrides: {
            toolResult: {
              id: 'result-1',
              session_id: 'session-1',
              turn_id: 'turn-1',
              item_id: 'item-1',
              projection_revision: 1,
              execution_status: 'success',
              capture_status: 'partial',
              delivery_status: 'blocked',
              capture_scope: null,
              upstream_truncated: null,
              artifacts: [],
            },
          },
        }),
      ),
    ).toBeNull();

    const undefinedAssistant = makeWatchCheckTurn(1);
    const finalAssistant = undefinedAssistant[undefinedAssistant.length - 1];
    if (
      finalAssistant?.type === 'message' &&
      'message' in finalAssistant &&
      finalAssistant.message.role === 'assistant'
    ) {
      (finalAssistant.message as { content?: string }).content = undefined;
    }
    expect(inspectWatchFixNoChangeTurn(undefinedAssistant)).toBeNull();

    expect(
      inspectWatchFixNoChangeTurn(
        makeWatchCheckTurn(1, { assistantText: '看守异常，请人工介入。' }),
      ),
    ).toBeNull();

    const narrated = makeWatchCheckTurn(1);
    const withPreToolNarration = [
      narrated[0]!,
      msgItem({
        id: 'pre-1',
        role: 'assistant',
        content: '收到第三次 tick，我先执行 round-begin 获取最新状态。',
        timestamp: 1_700_000_000_500,
      }),
      ...narrated.slice(1),
    ];
    expect(inspectWatchFixNoChangeTurn(withPreToolNarration)).not.toBeNull();

    const betweenChecks = makeWatchCheckTurn(1);
    const snapshotTool = betweenChecks.find(
      (item) => item.type === 'message' && item.message.role === 'tool_group',
    );
    expect(snapshotTool).toBeDefined();
    const withWarningBetweenChecks = [
      ...betweenChecks.slice(0, -1),
      msgItem({
        id: 'between-warning',
        role: 'assistant',
        content: 'Warning: the worktree still needs a manual decision on X.',
        timestamp: 1_700_000_000_600,
      }),
      msgItem({
        id: 'between-tool',
        role: 'tool_group',
        tools: [
          {
            callId: 'extra-snapshot',
            toolName: 'autofix_pr',
            args: { command: 'snapshot', pr: 77 },
            status: 'completed',
            rawOutput: JSON.stringify({
              action: 'wait',
              url: 'https://github.com/o/r/pull/77',
              headSha: 'a'.repeat(40),
              truncated: [],
              events: 0,
              eventTypes: [],
            }),
          },
        ],
        timestamp: 1_700_000_000_700,
      }),
      betweenChecks[betweenChecks.length - 1]!,
    ];
    expect(inspectWatchFixNoChangeTurn(withWarningBetweenChecks)).toBeNull();

    // user_shell turn cleanly breaks adjacent watch-fix check runs
    const shellSplit = [
      ...makeWatchCheckTurn(1),
      msgItem({
        id: 'sh-1',
        role: 'user_shell',
        command: 'git status',
        output: 'clean',
        timestamp: 1_700_000_250_000,
      }),
      ...makeWatchCheckTurn(2),
    ];
    expect(
      applyWatchFixCheckCollapse(shellSplit, {
        sourceItems: shellSplit,
        enabled: true,
        isResponding: false,
      }),
    ).toBe(shellSplit);
  });

  it('splits runs around intervening user/fix/error turns and never collapses an active tail turn or excluded turn', () => {
    const userTurn = [
      msgItem({
        id: 'u-human',
        role: 'user',
        content: 'How is the PR looking?',
        timestamp: 1_700_000_500_000,
      }),
      msgItem({
        id: 'a-human',
        role: 'assistant',
        content: 'Waiting for CI.',
        timestamp: 1_700_000_501_000,
      }),
    ];
    const sourceItems = [
      ...makeWatchCheckTurn(1),
      ...makeWatchCheckTurn(2),
      ...userTurn,
      ...makeWatchCheckTurn(3),
      ...makeWatchCheckTurn(4),
      ...makeWatchCheckTurn(5),
    ];
    const post = simulateTurnCollapse(sourceItems);

    // While turn 5 is responding, turns 1-2 collapse (2), human turn stays intact, turns 3-4 collapse (2), turn 5 stays visible.
    const whileResponding = applyWatchFixCheckCollapse(post, {
      sourceItems,
      enabled: true,
      isResponding: true,
    });
    expect(
      whileResponding.filter(isWatchFixCheckCollapseItem).map((i) => ({
        groupId: i.watchFixCheckCollapse.groupId,
        count: i.watchFixCheckCollapse.checkCount,
      })),
    ).toEqual([
      { groupId: 'u-1', count: 2 },
      { groupId: 'u-3', count: 2 },
    ]);
    expect(
      whileResponding.some(
        (i) =>
          i.type === 'message' && 'message' in i && i.message.id === 'u-human',
      ),
    ).toBe(true);
    expect(
      whileResponding.some(
        (i) => i.type === 'message' && 'message' in i && i.message.id === 'u-5',
      ),
    ).toBe(true);

    // Excluded turn breaks its run cleanly.
    const excluded = buildWatchFixExcludedTurnIds(new Set(['u-1']));
    const withExcluded = applyWatchFixCheckCollapse(post, {
      sourceItems,
      enabled: true,
      isResponding: false,
      excludedTurnIds: excluded,
    });
    expect(
      withExcluded.filter(isWatchFixCheckCollapseItem).map((i) => ({
        groupId: i.watchFixCheckCollapse.groupId,
        count: i.watchFixCheckCollapse.checkCount,
      })),
    ).toEqual([{ groupId: 'u-3', count: 3 }]);

    // Disabled (e.g. deletion mode / document export) collapses nothing.
    expect(
      applyWatchFixCheckCollapse(post, {
        sourceItems,
        enabled: false,
        isResponding: false,
      }),
    ).toBe(post);
  });
});
