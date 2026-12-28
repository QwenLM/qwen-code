// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRef, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Message } from '../adapters/types';
import { WebShellCustomizationProvider } from '../customization';
import { I18nProvider } from '../i18n';
import { TranscriptRenderModeProvider } from '../transcriptRenderMode';

vi.mock('./MessageItem', async () => {
  const React = await import('react');
  return {
    MessageItem: ({ message }: { message: Message }) =>
      React.createElement('div', { 'data-testid': `msg-${message.id}` }),
  };
});
vi.mock('./messages/ToolApproval', () => ({ ToolApproval: () => null }));
vi.mock('./messages/AskUserQuestion', () => ({ AskUserQuestion: () => null }));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({
    count,
    enabled,
    getItemKey,
  }: {
    count: number;
    enabled: boolean;
    getItemKey: (index: number) => string | number;
  }) => {
    const virtualItems = enabled
      ? Array.from({ length: Math.min(count, 8) }, (_, index) => ({
          key: getItemKey(index),
          index,
          start: index * 80,
        }))
      : [];
    return {
      getVirtualItems: () => virtualItems,
      getTotalSize: () => (enabled ? count * 80 : 0),
      measureElement: () => {},
      resizeItem: () => {},
      itemSizeCache: new Map(),
      scrollToIndex: () => {},
      getOffsetForIndex: () => [320, 'center'],
    };
  },
}));

const { MessageList } = await import('./MessageList');
const { AcpResultShelf } = await import('./messages/AcpResultShelf');
const { CompactModeContext } = await import('../WebShellContexts');
type MessageListHandle = import('./MessageList').MessageListHandle;

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

class ResizeObserverStub {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe() {
    this.callback([], this as unknown as ResizeObserver);
  }
  unobserve() {}
  disconnect() {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver =
  ResizeObserverStub;
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
});

function mount(
  messages: Message[],
  ref: RefObject<MessageListHandle | null>,
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider value={{}}>
          <CompactModeContext.Provider value={false}>
            <TranscriptRenderModeProvider value="interactive">
              <MessageList
                ref={ref}
                messages={messages}
                pendingApproval={null}
              />
              <AcpResultShelf
                sessionId="session"
                messages={messages}
                list={ref}
              />
            </TranscriptRenderModeProvider>
          </CompactModeContext.Provider>
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

const has = (c: HTMLElement, id: string): boolean =>
  !!c.querySelector(`[data-testid="msg-${id}"]`);
const roundSummary = (c: HTMLElement): HTMLElement | null =>
  c.querySelector('[data-background-round-collapse]');

// A completed turn whose tool reuses the call id of a tool hidden inside the
// folded background rounds of the latest turn.
function repeatedCallIdMessages(): Message[] {
  const makeRound = (n: number): Message[] => {
    const startedAt = new Date(2026, 10, 29, 13, 0, 0).getTime() + n * 600_000;
    const label = `Watch CI (stage ${n})`;
    const callId = n === 1 ? 'dup' : `stage-${n}`;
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
          startedAt,
        },
        data: {
          turnId: `bg-turn-${n}`,
          taskId: `bg_${n}`,
          kind: 'shell',
          label,
          toolUseId: n > 1 ? `stage-${n - 1}` : 'stage-0',
          startedAt,
          backgroundTask: { status: 'completed' },
        },
      },
      {
        id: `r-tool-${n}`,
        role: 'tool_group',
        ...(n === 1 ? { sourceRecordIds: ['rec-a'] } : {}),
        tools: [
          {
            callId,
            toolName: 'run_shell_command',
            kind: 'execute',
            status: 'completed',
            title: label,
            rawOutput: `Background shell bg_${n + 1} started (pid 900${n}).`,
          },
        ],
      },
      { id: `r-asst-${n}`, role: 'assistant', content: `Stage ${n} done` },
    ];
  };
  return [
    { id: 'u-b', role: 'user', content: 'q' },
    {
      id: 'g-b',
      role: 'tool_group',
      sourceRecordIds: ['rec-b'],
      tools: [{ callId: 'dup', toolName: 'Read', status: 'completed' }],
    },
    { id: 'a-b', role: 'assistant', content: 'done' },
    { id: 'u-r', role: 'user', content: 'q2' },
    ...makeRound(1),
    ...makeRound(2),
    ...makeRound(3),
    ...makeRound(4),
  ];
}

it('reveals a folded result from history without opening later rounds', () => {
  const ref = createRef<MessageListHandle>();
  const messages = repeatedCallIdMessages();
  const group = messages[1];
  if (group.role !== 'tool_group') throw new Error('missing fixture');
  group.tools[0].callId = 'query-1';
  group.tools[0].content = [
    {
      type: 'content',
      content: {
        type: 'text',
        text: 'data-result/v1 {"columns":[{"name":"n","type":"int"}],"rows":[],"truncated":false}',
      },
    },
  ];
  const c = mount(messages, ref);
  expect(has(c, 'g-b')).toBe(false);
  act(() => c.querySelector('summary')!.click());
  act(() => c.querySelector<HTMLButtonElement>('details li button')!.click());
  expect(has(c, 'g-b')).toBe(true);
  expect(roundSummary(c)?.getAttribute('aria-expanded')).toBe('false');
  expect(c.querySelector('details')?.open).toBe(false);
});

describe('scrollToMessage across a repeated call id', () => {
  it('expands the collapsed turn when the folded round hides another occurrence', () => {
    const ref = createRef<MessageListHandle>();
    const c = mount(repeatedCallIdMessages(), ref);
    expect(has(c, 'g-b')).toBe(false);
    expect(roundSummary(c)?.getAttribute('aria-expanded')).toBe('false');
    let found = false;
    act(() => {
      found = ref.current!.scrollToMessage('g-b', 'dup', undefined, ['rec-b']);
    });
    // The round hides rec-a, not rec-b: aborting here would report a locate
    // failure for a row the collapsed turn can reveal.
    expect(found).toBe(true);
    expect(has(c, 'g-b')).toBe(true);
    expect(roundSummary(c)?.getAttribute('aria-expanded')).toBe('false');
  });

  it('still opens the folded round for the occurrence it actually hides', () => {
    const ref = createRef<MessageListHandle>();
    const c = mount(repeatedCallIdMessages(), ref);
    let found = false;
    act(() => {
      found = ref.current!.scrollToMessage('r-tool-1', 'dup', undefined, [
        'rec-a',
      ]);
    });
    expect(found).toBe(true);
    expect(roundSummary(c)?.getAttribute('aria-expanded')).toBe('true');
    expect(has(c, 'r-tool-1')).toBe(true);
  });

  it('keeps the legacy call-id round expansion for records-less callers', () => {
    const ref = createRef<MessageListHandle>();
    const c = mount(repeatedCallIdMessages(), ref);
    let found = false;
    act(() => {
      found = ref.current!.scrollToMessage('g-b', 'dup');
    });
    expect(found).toBe(true);
    expect(roundSummary(c)?.getAttribute('aria-expanded')).toBe('true');
  });
});
