// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ACPToolCall, Message } from '../adapters/types';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { CompactModeContext } from '../WebShellContexts';
import { MessageList } from './MessageList';
import { WatchFixRoundCard } from './WatchFixRoundCard';
import { getWatchFixRoundMessages } from './watch-fix-round-messages';
import type { WatchFixRoundSummary } from './watch-fix-round-progress';

function makeSummary(
  overrides: Partial<WatchFixRoundSummary> = {},
): WatchFixRoundSummary {
  return {
    turnId: 'u-1',
    prNumber: 21076,
    stages: [
      { id: 'sync', status: 'completed' },
      { id: 'fix', status: 'completed' },
      { id: 'publish', status: 'completed' },
      { id: 'watch', status: 'completed' },
    ],
    roundStatus: 'completed',
    chips: [
      { kind: 'pushed', sha: 'f07eca0' },
      { kind: 'threads_resolved', count: 2 },
    ],
    foldedToolCount: 6,
    totalToolCount: 6,
    hasPendingApproval: false,
    hasFailedTool: false,
    elapsedMs: 72_000,
    collapsed: true,
    hiddenMessageIdSet: new Set(['tg-1']),
    hiddenToolCallIdSet: new Set(['c-1']),
    ...overrides,
  };
}

describe('WatchFixRoundCard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function renderCard(
    summary: WatchFixRoundSummary,
    options: {
      language?: WebShellLanguage;
      onToggle?: (turnId: string, nextExpanded: boolean) => void;
    } = {},
  ) {
    const onToggle = options.onToggle ?? vi.fn();
    act(() => {
      root.render(
        <I18nProvider language={options.language ?? 'en'}>
          <WatchFixRoundCard summary={summary} onToggle={onToggle} />
        </I18nProvider>,
      );
    });
    return onToggle;
  }

  it('renders 4 stages, PR badge, result chips, duration, and toggles via click and keyboard', () => {
    const onToggle = renderCard(makeSummary());

    const card = container.querySelector<HTMLElement>(
      '[data-watch-fix-round="u-1"]',
    );
    expect(card).not.toBeNull();
    expect(card!.getAttribute('aria-expanded')).toBe('false');
    expect(card!.textContent).toContain('PR #21076');
    expect(card!.textContent).toContain('Sync');
    expect(card!.textContent).toContain('Fix');
    expect(card!.textContent).toContain('Publish');
    expect(card!.textContent).toContain('Watch');
    expect(card!.textContent).toContain('pushed f07eca0');
    expect(card!.textContent).toContain('2 threads resolved');
    expect(card!.textContent).toContain('6 steps');

    act(() => {
      card!.click();
    });
    expect(onToggle).toHaveBeenCalledWith('u-1', true);

    act(() => {
      card!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      card!.dispatchEvent(
        new KeyboardEvent('keydown', { key: ' ', bubbles: true }),
      );
    });
    expect(onToggle).toHaveBeenCalledTimes(3);
  });

  it('shows active stage highlight and localized copy across locales with fallback', () => {
    renderCard(
      makeSummary({
        roundStatus: 'running',
        activeStage: 'fix',
        stages: [
          { id: 'sync', status: 'completed' },
          { id: 'fix', status: 'active' },
          { id: 'publish', status: 'pending' },
          { id: 'watch', status: 'pending' },
        ],
        chips: [],
      }),
      { language: 'zh-CN' },
    );

    const card = container.querySelector<HTMLElement>(
      '[data-watch-fix-round="u-1"]',
    );
    expect(card!.getAttribute('data-watch-fix-active-stage')).toBe('fix');
    expect(
      container
        .querySelector('[data-watch-fix-stage="fix"]')
        ?.getAttribute('data-watch-fix-stage-status'),
    ).toBe('active');
    expect(
      container.querySelector('[data-watch-fix-active-hint]')?.textContent,
    ).toBe('正在修复与验证…');
    expect(card!.textContent).toContain('同步');
    expect(card!.textContent).toContain('修复');

    // Verify all 5 locales and fallback to English.
    for (const lang of ['en', 'zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
      const m = getWatchFixRoundMessages(lang);
      expect(m.stageShort.sync.length).toBeGreaterThan(0);
      expect(m.chip({ kind: 'pushed', sha: 'f07eca0' })).toContain('f07eca0');
      expect(m.chip({ kind: 'needs_human', count: 2 })).toContain('2');
    }
    expect(getWatchFixRoundMessages('fr-FR').stageShort.sync).toBe('Sync');
  });

  it('integrates with MessageList: folds orchestration tools, keeps assistant & pending approval visible, and expands on click', () => {
    const pendingTool: ACPToolCall = {
      callId: 'call-approve',
      toolName: 'bash',
      title: 'Run custom verification script',
      kind: 'execute',
      status: 'pending',
    };
    const messages: Message[] = [
      {
        id: 'u-fix',
        role: 'user',
        content: '/autofix-pr 21076 --watch',
        timestamp: 1_000,
      },
      {
        id: 'tg-orch',
        role: 'tool_group',
        timestamp: 2_000,
        tools: [
          {
            callId: 'c-search',
            toolName: 'tool_search',
            title: 'tool_search autofix_pr',
            kind: 'other',
            status: 'completed',
            args: { query: 'select:autofix_pr' },
          },
          {
            callId: 'c-prep',
            toolName: 'autofix_pr',
            title: 'autofix_pr prepare 21076',
            kind: 'other',
            status: 'completed',
            args: { command: 'prepare', pr: 21076 },
            rawOutput: JSON.stringify({
              resumed: false,
              resolvedWorkspaceMode: 'worktree',
              autonomous: true,
            }),
          },
          {
            callId: 'c-fin',
            toolName: 'autofix_pr',
            title: 'autofix_pr round-finish 21076',
            kind: 'other',
            status: 'completed',
            args: { command: 'round-finish', pr: 21076 },
            rawOutput: JSON.stringify({
              phase: 'done',
              pushed: true,
              sha: 'f07eca098765',
              replied: true,
              resolvedThreads: ['t-1', 't-2'],
            }),
          },
          pendingTool,
        ],
      },
      {
        id: 'a-final',
        role: 'assistant',
        content: 'Pushed fix and waiting for approval.',
        timestamp: 8_000,
      },
    ];

    act(() => {
      root.render(
        <CompactModeContext.Provider value={false}>
          <I18nProvider language="en">
            <MessageList
              messages={messages}
              pendingApproval={{
                toolCallId: 'call-approve',
                title: 'Run custom verification script',
                options: [],
              }}
              isResponding={false}
              collapseCompletedTurns={true}
            />
          </I18nProvider>
        </CompactModeContext.Provider>,
      );
    });

    const card = container.querySelector<HTMLElement>(
      '[data-watch-fix-round="u-fix"]',
    );
    expect(card).not.toBeNull();
    expect(card!.getAttribute('data-collapsed')).toBe('true');
    expect(card!.textContent).toContain('PR #21076');
    expect(card!.textContent).toContain('pushed f07eca0');
    expect(card!.textContent).toContain('2 threads resolved');
    // Assistant message and pending approval tool remain visible.
    expect(container.textContent).toContain(
      'Pushed fix and waiting for approval.',
    );
    expect(container.textContent).toContain('Run custom verification script');
    // Folded orchestration tools are hidden until expanded.
    expect(container.textContent).not.toContain('ToolSearch');
    expect(container.textContent).not.toContain('Prepare PR #21076');

    // Click to expand orchestration tools.
    act(() => {
      card!.click();
    });
    const expandedCard = container.querySelector<HTMLElement>(
      '[data-watch-fix-round="u-fix"]',
    );
    expect(expandedCard!.getAttribute('data-collapsed')).toBe('false');
    expect(container.textContent).toContain('ToolSearch');
    expect(container.textContent).toContain('Prepare PR #21076');
    expect(container.textContent).toContain('Finish round PR #21076');

    // Click again to collapse back while preserving assistant & pending approval.
    act(() => {
      expandedCard!.click();
    });
    expect(
      container
        .querySelector<HTMLElement>('[data-watch-fix-round="u-fix"]')!
        .getAttribute('data-collapsed'),
    ).toBe('true');
    expect(container.textContent).not.toContain('ToolSearch');
    expect(container.textContent).toContain('Run custom verification script');
    expect(container.textContent).toContain(
      'Pushed fix and waiting for approval.',
    );
  });

  it('replaces completed turn_collapse with WatchFixRoundCard and surfaces failed tools even while collapsed', () => {
    const messages: Message[] = [
      {
        id: 'u-done',
        role: 'user',
        content: '/autofix-pr 21076 --watch',
        timestamp: 1_000,
      },
      {
        id: 'tg-done-prep',
        role: 'tool_group',
        timestamp: 2_000,
        tools: [
          {
            callId: 'c-prep-2',
            toolName: 'autofix_pr',
            title: 'autofix_pr prepare 21076',
            kind: 'other',
            status: 'completed',
            args: { command: 'prepare', pr: 21076 },
            rawOutput: JSON.stringify({
              resumed: false,
              resolvedWorkspaceMode: 'worktree',
              autonomous: true,
            }),
          },
        ],
      },
      {
        id: 'tg-done-push',
        role: 'tool_group',
        timestamp: 4_000,
        tools: [
          {
            callId: 'c-push-fail',
            toolName: 'autofix_pr',
            title: 'autofix_pr push 21076',
            kind: 'other',
            status: 'failed',
            args: { command: 'push', pr: 21076 },
            rawOutput:
              'autofix-pr push refused: {"refused":"non_fast_forward","message":"Remote moved"}',
          },
        ],
      },
      {
        id: 'a-done',
        role: 'assistant',
        content: 'Push failed because remote moved.',
        timestamp: 6_000,
      },
    ];

    act(() => {
      root.render(
        <CompactModeContext.Provider value={false}>
          <I18nProvider language="en">
            <MessageList
              messages={messages}
              pendingApproval={null}
              isResponding={false}
              collapseCompletedTurns={true}
            />
          </I18nProvider>
        </CompactModeContext.Provider>,
      );
    });

    const card = container.querySelector<HTMLElement>(
      '[data-watch-fix-round="u-done"]',
    );
    expect(card).not.toBeNull();
    expect(card!.getAttribute('data-watch-fix-round-status')).toBe('error');
    expect(card!.getAttribute('data-collapsed')).toBe('true');
    // Prepare is folded while failed push and assistant reply stay visible.
    expect(container.textContent).not.toContain('Prepare PR #21076');
    expect(container.textContent).toContain('Push PR #21076');
    expect(container.textContent).toContain(
      'Push failed because remote moved.',
    );

    // Clicking expands the completed round so folded prepare tool becomes visible.
    act(() => {
      card!.click();
    });
    expect(container.textContent).toContain('Prepare PR #21076');
  });

  it('keeps folded background shell rounds hidden in default completed-turn state and across round-card expand/collapse toggles (F5 DOM)', () => {
    function makeBgRound(n: number): Message[] {
      const startedAt = 20_000 + n * 60_000;
      const label = `BG_ROUND_MARKER_${n}`;
      return [
        {
          id: `bg-start-${n}`,
          role: 'system',
          variant: 'info',
          source: 'background_notification_turn_started',
          content: label,
          timestamp: startedAt,
          backgroundTurn: {
            turnId: `bg-turn-${n}`,
            taskId: `bg_${n}`,
            kind: 'shell',
            label,
            toolUseId: n > 1 ? `call_bg_${n - 1}` : 'call_bg_0',
            startedAt,
          },
          data: {
            turnId: `bg-turn-${n}`,
            taskId: `bg_${n}`,
            kind: 'shell',
            label,
            toolUseId: n > 1 ? `call_bg_${n - 1}` : 'call_bg_0',
            startedAt,
            backgroundTask: { status: 'completed' },
          },
        },
        {
          id: `bg-tool-${n}`,
          role: 'tool_group',
          tools: [
            {
              callId: `call_bg_${n}`,
              toolName: 'run_shell_command',
              kind: 'execute',
              status: 'completed',
              title: label,
              rawOutput: `Background shell bg_${n + 1} started (pid 900${n}).`,
            },
          ],
        },
        {
          id: `bg-asst-${n}`,
          role: 'assistant',
          content: `BG_REPLY_${n}`,
          timestamp: startedAt + 1_000,
        },
      ];
    }

    const messages: Message[] = [
      {
        id: 'u-bg-f5',
        role: 'user',
        content: '/autofix-pr https://github.com/QwenLM/qwen-code/pull/21188',
        timestamp: 1_000,
      },
      {
        id: 'tg-bg-f5',
        role: 'tool_group',
        timestamp: 2_000,
        tools: [
          {
            callId: 'c-f5-rb',
            toolName: 'autofix_pr',
            title: 'autofix_pr round-begin 21188',
            kind: 'execute',
            status: 'completed',
            args: { command: 'round-begin', pr: 21188 },
            rawOutput: JSON.stringify({
              action: 'fix',
              pr: 21188,
              eventCount: 1,
            }),
          },
          {
            callId: 'c-f5-rf',
            toolName: 'autofix_pr',
            title: 'autofix_pr round-finish 21188',
            kind: 'execute',
            status: 'completed',
            args: { command: 'round-finish', pr: 21188 },
            rawOutput: JSON.stringify({
              phase: 'done',
              pushed: true,
              sha: '12345678',
              replied: false,
            }),
          },
        ],
      },
      ...makeBgRound(1),
      ...makeBgRound(2),
      ...makeBgRound(3),
      ...makeBgRound(4),
    ];

    act(() => {
      root.render(
        <CompactModeContext.Provider value={false}>
          <I18nProvider language="en">
            <MessageList
              messages={messages}
              pendingApproval={null}
              isResponding={false}
              collapseCompletedTurns={true}
            />
          </I18nProvider>
        </CompactModeContext.Provider>,
      );
    });

    const card = container.querySelector<HTMLElement>(
      '[data-watch-fix-round="u-bg-f5"]',
    );
    expect(card).not.toBeNull();
    expect(card!.getAttribute('data-collapsed')).toBe('true');

    // Default completed-turn state: folded background replies 1..3 stay hidden, latest 4 stays visible.
    expect(
      container.querySelectorAll('[data-background-round-collapse]'),
    ).toHaveLength(1);
    expect(container.textContent).not.toContain('BG_REPLY_1');
    expect(container.textContent).not.toContain('BG_REPLY_2');
    expect(container.textContent).not.toContain('BG_REPLY_3');
    expect(container.textContent).toContain('BG_REPLY_4');

    // Expand round card: background collapse stays collapsed and unique.
    act(() => {
      card!.click();
    });
    expect(card!.getAttribute('data-collapsed')).toBe('false');
    expect(
      container.querySelectorAll('[data-background-round-collapse]'),
    ).toHaveLength(1);
    expect(container.textContent).not.toContain('BG_REPLY_1');
    expect(container.textContent).toContain('BG_REPLY_4');

    // Collapse round card again: folded background replies 1..3 remain hidden.
    act(() => {
      card!.click();
    });
    expect(card!.getAttribute('data-collapsed')).toBe('true');
    expect(
      container.querySelectorAll('[data-background-round-collapse]'),
    ).toHaveLength(1);
    expect(container.textContent).not.toContain('BG_REPLY_1');
    expect(container.textContent).not.toContain('BG_REPLY_2');
    expect(container.textContent).not.toContain('BG_REPLY_3');
    expect(container.textContent).toContain('BG_REPLY_4');

    // Expanding the background-round collapse row itself reveals BG_REPLY_1..3.
    const bgRow = container.querySelector<HTMLElement>(
      '[data-background-round-collapse]',
    );
    act(() => {
      bgRow!.click();
    });
    expect(container.textContent).toContain('BG_REPLY_1');
    expect(container.textContent).toContain('BG_REPLY_2');
    expect(container.textContent).toContain('BG_REPLY_3');
  });

  it('preserves an earlier background-segment final answer and avoids duplicate bg collapse rows when later segments are silent (S3 / S3b / S3c)', () => {
    function makeSegment(n: number, replyText?: string): Message[] {
      const startedAt = 20_000 + n * 60_000;
      const label = `SILENT_BG_${n}`;
      const msgs: Message[] = [
        {
          id: `s3-start-${n}`,
          role: 'system',
          variant: 'info',
          source: 'background_notification_turn_started',
          content: label,
          timestamp: startedAt,
          backgroundTurn: {
            turnId: `s3-turn-${n}`,
            taskId: `s3_bg_${n}`,
            kind: 'shell',
            label,
            toolUseId: n > 1 ? `call_s3_${n - 1}` : 'call_s3_0',
            startedAt,
          },
          data: {
            turnId: `s3-turn-${n}`,
            taskId: `s3_bg_${n}`,
            kind: 'shell',
            label,
            toolUseId: n > 1 ? `call_s3_${n - 1}` : 'call_s3_0',
            startedAt,
            backgroundTask: { status: 'completed' },
          },
        },
        {
          id: `s3-tool-${n}`,
          role: 'tool_group',
          tools: [
            {
              callId: `call_s3_${n}`,
              toolName: 'run_shell_command',
              kind: 'execute',
              status: 'completed',
              title: label,
              rawOutput: `Background shell s3_bg_${n + 1} started (pid 910${n}).`,
            },
          ],
        },
      ];
      if (replyText) {
        msgs.push({
          id: `s3-asst-${n}`,
          role: 'assistant',
          content: replyText,
          timestamp: startedAt + 1_000,
        });
      }
      return msgs;
    }

    const baseMessages = (segmentCount: 3 | 4): Message[] => [
      {
        id: `u-s3-${segmentCount}`,
        role: 'user',
        content: '/autofix-pr https://github.com/QwenLM/qwen-code/pull/21188',
        timestamp: 1_000,
      },
      {
        id: `tg-s3-${segmentCount}`,
        role: 'tool_group',
        timestamp: 2_000,
        tools: [
          {
            callId: `c-s3-rb-${segmentCount}`,
            toolName: 'autofix_pr',
            title: 'autofix_pr round-begin 21188',
            kind: 'execute',
            status: 'completed',
            args: { command: 'round-begin', pr: 21188 },
            rawOutput: JSON.stringify({
              action: 'fix',
              pr: 21188,
              eventCount: 1,
            }),
          },
          {
            callId: `c-s3-rf-${segmentCount}`,
            toolName: 'autofix_pr',
            title: 'autofix_pr round-finish 21188',
            kind: 'execute',
            status: 'completed',
            args: { command: 'round-finish', pr: 21188 },
            rawOutput: JSON.stringify({
              phase: 'done',
              pushed: true,
              sha: '12345678',
              replied: false,
            }),
          },
        ],
      },
      ...makeSegment(1, 'EARLIER_FINAL_ANSWER'),
      ...makeSegment(2),
      ...makeSegment(3),
      ...(segmentCount === 4 ? makeSegment(4) : []),
    ];

    for (const [segmentCount, isResponding] of [
      [4, true],
      [3, true],
      [4, false],
    ] as const) {
      act(() => {
        root.render(
          <CompactModeContext.Provider value={false}>
            <I18nProvider language="en">
              <MessageList
                messages={baseMessages(segmentCount)}
                pendingApproval={null}
                isResponding={isResponding}
                collapseCompletedTurns={true}
              />
            </I18nProvider>
          </CompactModeContext.Provider>,
        );
      });
      expect(container.textContent).toContain('EARLIER_FINAL_ANSWER');
      expect(
        container.querySelectorAll('[data-background-round-collapse]').length,
      ).toBeLessThanOrEqual(1);
    }
  });

  it('keeps a background segment with a pending-approval tool unfolded inside a watch turn', () => {
    function makePendingBgRound(n: number, callId: string): Message[] {
      const startedAt = 20_000 + n * 60_000;
      const label = `PEND_BG_${n}`;
      return [
        {
          id: `pbg-start-${n}`,
          role: 'system',
          variant: 'info',
          source: 'background_notification_turn_started',
          content: label,
          timestamp: startedAt,
          backgroundTurn: {
            turnId: `pbg-turn-${n}`,
            taskId: `pbg_${n}`,
            kind: 'shell',
            label,
            toolUseId: n > 1 ? `call_pbg_${n - 1}` : 'call_pbg_0',
            startedAt,
          },
          data: {
            turnId: `pbg-turn-${n}`,
            taskId: `pbg_${n}`,
            kind: 'shell',
            label,
            toolUseId: n > 1 ? `call_pbg_${n - 1}` : 'call_pbg_0',
            startedAt,
            backgroundTask: { status: 'completed' },
          },
        },
        {
          id: `pbg-tool-${n}`,
          role: 'tool_group',
          tools: [
            {
              callId,
              toolName: 'run_shell_command',
              kind: 'execute',
              status: 'completed',
              title: label,
              rawOutput: `Background shell pbg_${n + 1} started (pid 920${n}).`,
            },
          ],
        },
        {
          id: `pbg-asst-${n}`,
          role: 'assistant',
          content: `PENDING_BG_REPLY_${n}`,
          timestamp: startedAt + 1_000,
        },
      ];
    }

    const messages: Message[] = [
      {
        id: 'u-pbg',
        role: 'user',
        content: '/autofix-pr https://github.com/QwenLM/qwen-code/pull/21188',
        timestamp: 1_000,
      },
      {
        id: 'tg-pbg',
        role: 'tool_group',
        timestamp: 2_000,
        tools: [
          {
            callId: 'c-pbg-rb',
            toolName: 'autofix_pr',
            title: 'autofix_pr round-begin 21188',
            kind: 'execute',
            status: 'completed',
            args: { command: 'round-begin', pr: 21188 },
            rawOutput: JSON.stringify({
              action: 'fix',
              pr: 21188,
              eventCount: 1,
            }),
          },
        ],
      },
      ...makePendingBgRound(1, 'call_pbg_1'),
      ...makePendingBgRound(2, 'call_pbg_pending'),
      ...makePendingBgRound(3, 'call_pbg_3'),
      ...makePendingBgRound(4, 'call_pbg_4'),
    ];

    act(() => {
      root.render(
        <CompactModeContext.Provider value={false}>
          <I18nProvider language="en">
            <MessageList
              messages={messages}
              pendingApproval={{
                toolCallId: 'call_pbg_pending',
                title: 'PEND_BG_2',
                kind: 'execute',
                options: [],
              }}
              isResponding={true}
              collapseCompletedTurns={true}
            />
          </I18nProvider>
        </CompactModeContext.Provider>,
      );
    });

    expect(
      container.querySelectorAll('[data-background-round-collapse]'),
    ).toHaveLength(0);
    expect(container.textContent).toContain('PENDING_BG_REPLY_2');
  });
});
