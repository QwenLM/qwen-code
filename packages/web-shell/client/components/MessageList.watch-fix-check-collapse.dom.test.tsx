// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { createRef } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { CompactModeContext } from '../WebShellContexts';
import type { ACPToolCall, Message } from '../adapters/types';
import { mergeCompactToolGroups } from './messages/compactToolGroups';
import { MessageList, type MessageListHandle } from './MessageList';

function makeRoundBeginJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    action: 'wait',
    pr: 20820,
    repo: 'QwenLM/qwen-code',
    host: 'github.com',
    url: 'https://github.com/QwenLM/qwen-code/pull/20820',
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
    ...overrides,
  });
}

function makeWatchMessages(
  idx: number,
  options: {
    pr?: number;
    includeAssistant?: boolean;
    payloadOverrides?: Record<string, unknown>;
    source?: string;
    extraTools?: ACPToolCall[];
    timestamp?: number;
  } = {},
): Message[] {
  const pr = options.pr ?? 20820;
  const ts = options.timestamp ?? 1_700_000_000_000 + idx * 120_000;
  const out: Message[] = [
    {
      id: `u-${idx}`,
      role: 'user',
      content: `Run /autofix-pr tick QwenLM/qwen-code#${pr} --task t1 --autonomous\n\nGate output.`,
      timestamp: ts,
      sourceBlockIds: [`blk-u-${idx}`],
      ...(options.source === undefined
        ? { source: 'cron' }
        : { source: options.source }),
    },
    {
      id: `tg-${idx}`,
      role: 'tool_group',
      timestamp: ts + 1000,
      sourceBlockIds: [`blk-tg-${idx}`],
      tools: [
        {
          callId: `call-${idx}`,
          toolName: 'autofix_pr',
          title: `autofix_pr round-begin ${pr}`,
          kind: 'other',
          status: 'completed',
          args: { command: 'round-begin', pr, task: 't1' },
          rawOutput: makeRoundBeginJson({
            pr,
            url: `https://github.com/QwenLM/qwen-code/pull/${pr}`,
            ...options.payloadOverrides,
          }),
        },
        ...(options.extraTools ?? []),
      ],
    },
  ];
  if (options.includeAssistant !== false) {
    out.push({
      id: `a-${idx}`,
      role: 'assistant',
      content: `Check #${idx}: CI pending, no new events.`,
      timestamp: ts + 2000,
    });
  }
  return out;
}

describe('MessageList — Watch and Fix consecutive no-change check collapse', () => {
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

  function renderList(
    messages: Message[],
    props: Partial<React.ComponentProps<typeof MessageList>> & {
      language?: WebShellLanguage;
      listRef?: React.RefObject<MessageListHandle | null>;
      compactMode?: boolean;
    } = {},
  ) {
    const { language = 'en', listRef, compactMode = false, ...rest } = props;
    act(() => {
      root.render(
        <CompactModeContext.Provider value={compactMode}>
          <I18nProvider language={language}>
            <MessageList
              ref={listRef}
              messages={messages}
              pendingApproval={null}
              isResponding={false}
              collapseCompletedTurns={true}
              {...rest}
            />
          </I18nProvider>
        </CompactModeContext.Provider>,
      );
    });
  }

  it('merges consecutive completed no-change checks into one row and toggles full original turns via click and keyboard', () => {
    const messages: Message[] = [
      ...makeWatchMessages(1),
      ...makeWatchMessages(2),
      ...makeWatchMessages(3, { includeAssistant: false }),
    ];

    renderList(messages);

    const row = container.querySelector<HTMLElement>(
      '[data-watch-fix-check-collapse="u-1"]',
    );
    expect(row).not.toBeNull();
    expect(row?.getAttribute('data-watch-fix-pr')).toBe('20820');
    expect(row?.getAttribute('data-watch-fix-count')).toBe('3');
    expect(row?.getAttribute('data-collapsed')).toBe('true');
    expect(row?.getAttribute('aria-expanded')).toBe('false');
    expect(row?.textContent).toContain('PR #20820 · 3 unchanged watch checks');
    // Hidden original turns must not appear in DOM while collapsed.
    expect(container.textContent).not.toContain('Check #1: CI pending');
    expect(container.textContent).not.toContain('Check #2: CI pending');

    // Click expands all original turns.
    act(() => {
      row?.click();
    });
    const expandedRow = container.querySelector<HTMLElement>(
      '[data-watch-fix-check-collapse="u-1"]',
    );
    expect(expandedRow?.getAttribute('data-collapsed')).toBe('false');
    expect(expandedRow?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Check #1: CI pending');
    expect(container.textContent).toContain('Check #2: CI pending');
    expect(
      container.querySelector('[data-source-block-ids="blk-u-3"]'),
    ).not.toBeNull();

    // Keyboard Enter collapses again.
    act(() => {
      expandedRow?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(
      container
        .querySelector<HTMLElement>('[data-watch-fix-check-collapse="u-1"]')
        ?.getAttribute('data-collapsed'),
    ).toBe('true');
    expect(container.textContent).not.toContain('Check #1: CI pending');
  });

  it('never swallows user turns, mutating/fix rounds, error rounds, pending approvals, or active responding turns', () => {
    const messages: Message[] = [
      ...makeWatchMessages(1),
      ...makeWatchMessages(2),
      {
        id: 'u-human',
        role: 'user',
        content: 'Please keep watching until merge-ready',
        timestamp: 1_700_000_400_000,
      },
      {
        id: 'a-human',
        role: 'assistant',
        content: 'Will do.',
        timestamp: 1_700_000_401_000,
      },
      // Actionable fix round must stay visible
      ...makeWatchMessages(3, { payloadOverrides: { action: 'fix' } }),
      // Active responding check round at tail must stay visible
      ...makeWatchMessages(4),
      ...makeWatchMessages(5),
    ];

    renderList(messages, { isResponding: true });

    // Only turns 1-2 collapsed; turn 3 is action=fix; turn 4 is single completed before responding turn 5.
    const rows = container.querySelectorAll('[data-watch-fix-check-collapse]');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.getAttribute('data-watch-fix-check-collapse')).toBe('u-1');
    expect(container.textContent).toContain(
      'Please keep watching until merge-ready',
    );
    expect(container.textContent).toContain('Check #3: CI pending');
    expect(container.textContent).toContain('Check #4: CI pending');
    expect(container.textContent).toContain('Check #5: CI pending');
  });

  it('auto-expands both the watch-fix collapse group and inner turn collapse when scrollToMessage targets a hidden tool call', () => {
    const listRef = createRef<MessageListHandle>();
    const messages: Message[] = [
      ...makeWatchMessages(1),
      ...makeWatchMessages(2),
    ];

    renderList(messages, { listRef });
    expect(
      container
        .querySelector('[data-watch-fix-check-collapse="u-1"]')
        ?.getAttribute('data-collapsed'),
    ).toBe('true');

    let handled = false;
    act(() => {
      handled = listRef.current?.scrollToMessage('tg-2', 'call-2') ?? false;
    });
    expect(handled).toBe(true);
    expect(
      container
        .querySelector('[data-watch-fix-check-collapse="u-1"]')
        ?.getAttribute('data-collapsed'),
    ).toBe('false');
    // Both outer watch-fix run AND inner turn_collapse expanded so the tool group is rendered.
    expect(
      container.querySelector('[data-source-block-ids="blk-tg-2"]'),
    ).not.toBeNull();
  });

  it('restores an expanded watch-fix group from the session reading fold', () => {
    const messages: Message[] = [
      ...makeWatchMessages(1),
      ...makeWatchMessages(2),
    ];
    renderList(messages, {
      sessionReading: {
        initial: {
          folds: new Map([['u-1', true]]),
          anchor: { key: 'u-1', offset: 0, height: 400 },
        },
      },
    });
    expect(
      container
        .querySelector('[data-watch-fix-check-collapse="u-1"]')
        ?.getAttribute('data-collapsed'),
    ).toBe('false');
    expect(container.textContent).toContain('Check #1: CI pending');
  });

  it('collapses checks with a compact thinking and tool group', () => {
    const withThinking = (idx: number): Message[] => {
      const turn = makeWatchMessages(idx);
      turn.splice(1, 0, {
        id: `th-${idx}`,
        role: 'thinking',
        content: `Thinking before tool ${idx}`,
        timestamp: turn[0]!.timestamp! + 500,
        sourceBlockIds: [`blk-th-${idx}`],
      });
      return turn;
    };
    const messages = mergeCompactToolGroups(
      [...withThinking(1), ...withThinking(2)],
      null,
    );
    renderList(messages, { compactMode: true });
    const row = container.querySelector<HTMLElement>(
      '[data-watch-fix-check-collapse="u-1"]',
    );
    expect(row?.getAttribute('data-collapsed')).toBe('true');
    act(() => row?.click());
    expect(
      container
        .querySelector('[data-watch-fix-check-collapse="u-1"]')
        ?.getAttribute('data-collapsed'),
    ).toBe('false');
    expect(container.textContent).toContain('Check #1: CI pending');
    expect(container.textContent).toContain('Check #2: CI pending');
  });

  it('disables watch-fix collapse in deletion mode and resets expanded overrides on session switch', () => {
    const messages: Message[] = [
      ...makeWatchMessages(1),
      ...makeWatchMessages(2),
    ];

    renderList(messages, { sessionKey: 'sess-a' });
    const row = container.querySelector<HTMLElement>(
      '[data-watch-fix-check-collapse="u-1"]',
    );
    expect(row?.getAttribute('data-collapsed')).toBe('true');

    // Expand in sess-a
    act(() => {
      row?.click();
    });
    expect(
      container
        .querySelector('[data-watch-fix-check-collapse="u-1"]')
        ?.getAttribute('data-collapsed'),
    ).toBe('false');

    // Switch sessionKey -> resets to collapsed
    renderList(messages, { sessionKey: 'sess-b' });
    expect(
      container
        .querySelector('[data-watch-fix-check-collapse="u-1"]')
        ?.getAttribute('data-collapsed'),
    ).toBe('true');

    // Deletion mode active -> shows all turns directly without collapse row
    renderList(messages, {
      sessionKey: 'sess-b',
      deletion: {
        active: true,
        busy: false,
        disabled: false,
        selected: new Set<string>(),
        allowed: new Set<string>(),
        groupByMessage: new Map<string, string>(),
        confirming: false,
        canDelete: () => true,
        start: () => {},
        toggle: () => {},
        cancel: () => {},
        setConfirming: () => {},
        submit: () => {},
      },
    });
    expect(
      container.querySelector('[data-watch-fix-check-collapse]'),
    ).toBeNull();
    expect(container.textContent).toContain('Check #1: CI pending');
    expect(container.textContent).toContain('Check #2: CI pending');
  });

  it('never collapses a turn carrying the active pendingApproval tool call', () => {
    const messages: Message[] = [
      ...makeWatchMessages(1),
      ...makeWatchMessages(2),
    ];

    renderList(messages, {
      pendingApproval: {
        id: 'req-1',
        toolCallId: 'call-2',
        title: 'Approve autofix_pr',
        content: [],
        options: [],
      },
    });

    expect(
      container.querySelector('[data-watch-fix-check-collapse]'),
    ).toBeNull();
    expect(container.textContent).toContain('Check #1: CI pending');
    expect(container.textContent).toContain('Check #2: CI pending');
  });

  it('collapses replayed cron + deferred tool_call autofix_pr messages end-to-end', () => {
    const makeReplayedTurn = (idx: number): Message[] => {
      const ts = 1_700_000_000_000 + idx * 120_000;
      const rawOutput = makeRoundBeginJson();
      return [
        {
          id: `replay-u-${idx}`,
          role: 'user',
          content: `Run /autofix-pr tick QwenLM/qwen-code#20820 --task c2716426818c --autonomous\n\nGate output.`,
          timestamp: ts,
          source: 'cron',
          sourceBlockIds: [`blk-user-${idx}`],
        },
        {
          id: `replay-tg-${idx}`,
          role: 'tool_group',
          timestamp: ts + 1000,
          sourceBlockIds: [`blk-tool-${idx}`],
          tools: [
            {
              callId: `replay-call-${idx}`,
              toolName: 'tool_call',
              title: 'autofix_pr',
              kind: 'other',
              status: 'completed',
              args: {
                name: 'autofix_pr',
                arguments: {
                  command: 'round-begin',
                  pr: 20820,
                  task: 'c2716426818c',
                },
              },
              rawOutput,
              content: [
                {
                  type: 'content',
                  content: { type: 'text', text: rawOutput },
                },
              ],
            },
          ],
        },
        {
          id: `replay-a-${idx}`,
          role: 'assistant',
          content: `Check #${idx}: CI pending.`,
          timestamp: ts + 2000,
          sourceBlockIds: [`blk-asst-${idx}`],
        },
      ];
    };

    const messages: Message[] = [
      ...makeReplayedTurn(1),
      ...makeReplayedTurn(2),
    ];

    renderList(messages);

    const row = container.querySelector<HTMLElement>(
      '[data-watch-fix-check-collapse="replay-u-1"]',
    );
    expect(row).not.toBeNull();
    expect(row?.getAttribute('data-watch-fix-pr')).toBe('20820');
    expect(row?.getAttribute('data-watch-fix-count')).toBe('2');
    expect(container.textContent).not.toContain('Check #1');

    act(() => {
      row?.click();
    });
    expect(container.textContent).toContain('Check #1: CI pending.');
    expect(container.textContent).toContain('Check #2: CI pending.');
  });

  it.each([
    ['zh-CN', 'PR #20820 · 连续 2 次巡检无变化'],
    ['zh-TW', 'PR #20820 · 連續 2 次巡檢無變化'],
    ['ru', 'PR #20820 · 2 проверки без изменений'],
    ['ar', 'PR #20820 · فحصان دون تغيير'],
  ] as Array<[WebShellLanguage, string]>)(
    'renders localized single-line summary for %s',
    (language, expectedText) => {
      const messages: Message[] = [
        ...makeWatchMessages(1),
        ...makeWatchMessages(2),
      ];
      renderList(messages, { language });
      const row = container.querySelector<HTMLElement>(
        '[data-watch-fix-check-collapse="u-1"]',
      );
      expect(row?.textContent).toContain(expectedText);
    },
  );
});
