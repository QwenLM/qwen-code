// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createRef, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  ACPToolCall,
  Message,
  PermissionRequest,
} from '../adapters/types';
import { WebShellCustomizationProvider } from '../customization';
import { I18nProvider } from '../i18n';
import { TranscriptRenderModeProvider } from '../transcriptRenderMode';
import {
  resetChatNoiseModeFallbackForTests,
  writeChatNoiseMode,
} from './chat-noise-mode';

vi.mock('../components/MessageItem', async () => {
  const React = await import('react');
  return {
    MessageItem: ({ message }: { message: Message }) =>
      React.createElement(
        'div',
        {
          'data-testid': `msg-${message.id}`,
          'data-tools':
            message.role === 'tool_group'
              ? message.tools.map((t) => `${t.callId}:${t.status}`).join(',')
              : undefined,
          'data-thoughts':
            message.role === 'tool_group'
              ? (message.thoughts ?? [])
                  .map(
                    (t) =>
                      `${t.id ?? ''}:${t.content}:${t.beforeToolCallId ?? ''}`,
                  )
                  .join('|')
              : undefined,
        },
        message.role === 'tool_group'
          ? message.tools.map((t) => t.callId).join(',')
          : 'content' in message
            ? message.content
            : message.id,
      ),
  };
});
vi.mock('../components/messages/ToolApproval', () => ({
  ToolApproval: () => null,
}));
vi.mock('../components/messages/AskUserQuestion', () => ({
  AskUserQuestion: () => null,
}));

const { MessageList } = await import('../components/MessageList');
const { CompactModeContext } = await import('../WebShellContexts');
type MessageListHandle = import('../components/MessageList').MessageListHandle;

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

beforeEach(() => {
  localStorage.clear();
  resetChatNoiseModeFallbackForTests();
});

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
  localStorage.clear();
  resetChatNoiseModeFallbackForTests();
});

function mountList(options: {
  messages: Message[];
  ref?: RefObject<MessageListHandle | null>;
  isResponding?: boolean;
  pendingApproval?: PermissionRequest | null;
  sessionKey?: string;
  disableChatNoiseFilter?: boolean;
  renderMode?: 'interactive' | 'document';
  compactMode?: boolean;
}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const renderTree = (props: typeof options) => (
    <I18nProvider language="en">
      <WebShellCustomizationProvider value={{}}>
        <CompactModeContext.Provider value={Boolean(props.compactMode)}>
          <TranscriptRenderModeProvider
            value={props.renderMode ?? 'interactive'}
          >
            <MessageList
              ref={props.ref}
              messages={props.messages}
              pendingApproval={props.pendingApproval ?? null}
              isResponding={props.isResponding ?? false}
              activeTurnStartedAt={1_000}
              sessionKey={props.sessionKey ?? 'session-1'}
              disableChatNoiseFilter={props.disableChatNoiseFilter}
            />
          </TranscriptRenderModeProvider>
        </CompactModeContext.Provider>
      </WebShellCustomizationProvider>
    </I18nProvider>
  );
  act(() => {
    root.render(renderTree(options));
  });
  mounted.push({ root, container });
  return {
    container,
    rerender: (next: typeof options) => {
      act(() => {
        root.render(renderTree(next));
      });
    },
  };
}

function makeTool(
  callId: string,
  status: ACPToolCall['status'],
  toolName = 'read_file',
): ACPToolCall {
  return {
    callId,
    toolName,
    status,
    startTime: 1_100,
    endTime: status === 'completed' || status === 'failed' ? 1_200 : undefined,
  };
}

const hasMsg = (c: HTMLElement, id: string) =>
  c.querySelector(`[data-testid="msg-${id}"]`) !== null;

const toolAttr = (c: HTMLElement, id: string) =>
  c.querySelector(`[data-testid="msg-${id}"]`)?.getAttribute('data-tools');

describe('MessageList chat noise modes integration', () => {
  it('updates visible rows live when switching between show-all, hide-successful, hide-all, and zen', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'Fix bug', timestamp: 1_000 },
      { id: 'th1', role: 'thinking', content: 'Inspecting', timestamp: 1_100 },
      {
        id: 'narration',
        role: 'assistant',
        content: 'Let me read the file',
        timestamp: 1_200,
      },
      {
        id: 'tg1',
        role: 'tool_group',
        tools: [
          makeTool('ok-1', 'completed'),
          makeTool('run-1', 'in_progress'),
          makeTool('fail-1', 'failed', 'shell'),
        ],
        timestamp: 1_300,
      },
      {
        id: 'final',
        role: 'assistant',
        content: 'Bug is fixed.',
        timestamp: 1_400,
      },
    ];

    const { container } = mountList({ messages, isResponding: true });

    // show-all (default)
    expect(hasMsg(container, 'th1')).toBe(true);
    expect(hasMsg(container, 'narration')).toBe(true);
    expect(toolAttr(container, 'tg1')).toBe(
      'ok-1:completed,run-1:in_progress,fail-1:failed',
    );
    expect(hasMsg(container, 'final')).toBe(true);

    // hide-successful: running + failed kept, completed hidden
    act(() => {
      writeChatNoiseMode('hide-successful');
    });
    expect(hasMsg(container, 'th1')).toBe(true);
    expect(hasMsg(container, 'narration')).toBe(true);
    expect(toolAttr(container, 'tg1')).toBe('run-1:in_progress,fail-1:failed');

    // hide-all: only failed kept, thinking + narration kept
    act(() => {
      writeChatNoiseMode('hide-all');
    });
    expect(hasMsg(container, 'th1')).toBe(true);
    expect(hasMsg(container, 'narration')).toBe(true);
    expect(toolAttr(container, 'tg1')).toBe('fail-1:failed');

    // zen: only user, failed tool, and final reply kept
    act(() => {
      writeChatNoiseMode('zen');
    });
    expect(hasMsg(container, 'u1')).toBe(true);
    expect(hasMsg(container, 'th1')).toBe(false);
    expect(hasMsg(container, 'narration')).toBe(false);
    expect(toolAttr(container, 'tg1')).toBe('fail-1:failed');
    expect(hasMsg(container, 'final')).toBe(true);
  });

  it('temporarily reveals hidden intermediate messages and filtered tool callIds on scrollToMessage and skips unknown targets safely', () => {
    writeChatNoiseMode('zen');
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'Audit', timestamp: 1_000 },
      {
        id: 'narration',
        role: 'assistant',
        content: 'Needle in intermediate commentary',
        timestamp: 1_100,
      },
      {
        id: 'tg-mixed',
        role: 'tool_group',
        tools: [
          makeTool('ok-call', 'completed'),
          makeTool('fail-call', 'failed', 'shell'),
        ],
        timestamp: 1_200,
      },
      { id: 'final', role: 'assistant', content: 'Done', timestamp: 1_300 },
    ];
    const ref = createRef<MessageListHandle | null>();
    const { container, rerender } = mountList({
      messages,
      ref,
      sessionKey: 'session-a',
    });

    expect(hasMsg(container, 'narration')).toBe(false);
    expect(toolAttr(container, 'tg-mixed')).toBe('fail-call:failed');

    // Locating a non-existent id safely returns false without crashing.
    expect(ref.current?.scrollToMessage('does-not-exist')).toBe(false);

    // Locating a hidden intermediate assistant message reveals it temporarily.
    let located = false;
    act(() => {
      located = ref.current?.scrollToMessage('narration') ?? false;
    });
    expect(located).toBe(true);
    expect(hasMsg(container, 'narration')).toBe(true);

    // Locating a successful callId inside a partially filtered tool_group reveals it.
    act(() => {
      located = ref.current?.scrollToMessage('tg-mixed', 'ok-call') ?? false;
    });
    expect(located).toBe(true);
    expect(toolAttr(container, 'tg-mixed')).toBe(
      'ok-call:completed,fail-call:failed',
    );

    // Switching modes clears transient locate reveals immediately and does not
    // revive them when returning to the original mode.
    act(() => {
      writeChatNoiseMode('hide-all');
    });
    expect(toolAttr(container, 'tg-mixed')).toBe('fail-call:failed');
    act(() => {
      writeChatNoiseMode('zen');
    });
    expect(hasMsg(container, 'narration')).toBe(false);
    expect(toolAttr(container, 'tg-mixed')).toBe('fail-call:failed');

    // Re-reveal a target, then switching sessions clears transient reveals.
    act(() => {
      located = ref.current?.scrollToMessage('narration') ?? false;
    });
    expect(located).toBe(true);
    expect(hasMsg(container, 'narration')).toBe(true);
    rerender({ messages, ref, sessionKey: 'session-b' });
    expect(hasMsg(container, 'narration')).toBe(false);
    expect(toolAttr(container, 'tg-mixed')).toBe('fail-call:failed');
  });

  it('shows a lightweight Processing indicator in zen mode while tools run before a final answer', () => {
    writeChatNoiseMode('zen');
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'Run tests', timestamp: 1_000 },
      {
        id: 'narration',
        role: 'assistant',
        content: 'Running suite...',
        timestamp: 1_100,
      },
      {
        id: 'tg1',
        role: 'tool_group',
        tools: [makeTool('run-1', 'in_progress', 'shell')],
        timestamp: 1_200,
      },
    ];

    const { container } = mountList({ messages, isResponding: true });
    expect(hasMsg(container, 'u1')).toBe(true);
    expect(hasMsg(container, 'narration')).toBe(false);
    expect(hasMsg(container, 'tg1')).toBe(false);
    expect(container.textContent).toContain('Processing');
  });

  it.each(['hide-successful', 'hide-all', 'zen'] as const)(
    'keeps compact merged tool_group tail filtered while streaming thought deltas arrive (%s)',
    (mode) => {
      writeChatNoiseMode(mode);
      const thinking = (content: string): Message => ({
        id: 'th-1',
        role: 'thinking',
        content,
        isStreaming: true,
        timestamp: 1_200,
      });
      const baseMessages: Message[] = [
        { id: 'u1', role: 'user', content: 'Run checks', timestamp: 1_000 },
        {
          id: 'tg-1',
          role: 'tool_group',
          tools: [
            makeTool('ok-1', 'completed'),
            makeTool('err-1', 'failed', 'shell'),
          ],
          timestamp: 1_100,
        },
        thinking('first thought delta'),
      ];
      const { container, rerender } = mountList({
        messages: baseMessages,
        isResponding: true,
        compactMode: true,
      });
      const tail = () => container.querySelector('[data-tools]');
      expect(tail()?.getAttribute('data-tools')).toBe('err-1:failed');
      expect(tail()?.getAttribute('data-thoughts')).toContain(
        'first thought delta',
      );

      rerender({
        messages: [
          ...baseMessages.slice(0, 2),
          thinking('second thought delta'),
        ],
        isResponding: true,
        compactMode: true,
      });
      expect(tail()?.getAttribute('data-tools')).toBe('err-1:failed');
      expect(tail()?.getAttribute('data-thoughts')).toContain(
        'second thought delta',
      );
    },
  );

  it('locates a hidden narration that shares a record with a visible failed tool group', () => {
    writeChatNoiseMode('zen');
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'Check', timestamp: 1_000 },
      {
        id: 'narration',
        role: 'assistant',
        content: 'HIDDEN_NARRATION',
        sourceRecordIds: ['shared-rec'],
        timestamp: 1_100,
      },
      {
        id: 'tg-fail',
        role: 'tool_group',
        tools: [makeTool('fail-1', 'failed', 'shell')],
        sourceRecordIds: ['shared-rec'],
        timestamp: 1_200,
      },
      { id: 'final', role: 'assistant', content: 'Final', timestamp: 1_300 },
    ];
    const ref = createRef<MessageListHandle | null>();
    const { container } = mountList({ messages, ref, sessionKey: 'session-c' });
    expect(hasMsg(container, 'narration')).toBe(false);
    expect(hasMsg(container, 'tg-fail')).toBe(true);

    let located = false;
    act(() => {
      located =
        ref.current?.scrollToMessage('narration', undefined, undefined, [
          'shared-rec',
        ]) ?? false;
    });
    expect(located).toBe(true);
    expect(hasMsg(container, 'narration')).toBe(true);
  });

  it.each(['show-all', 'hide-successful', 'hide-all', 'zen'] as const)(
    'keeps what started each background Turn above its reply in %s mode',
    (mode) => {
      writeChatNoiseMode(mode);
      const round = (n: number): Message[] => [
        {
          id: `marker-${n}`,
          role: 'system',
          variant: 'info',
          source: 'background_notification_turn_started',
          content: 'automation',
          data: { startedBy: 'automation' },
        },
        { id: `reply-${n}`, role: 'assistant', content: `Check ${n}` },
      ];
      const { container } = mountList({
        messages: [
          { id: 'u1', role: 'user', content: '/loop 1m check' },
          { id: 'a1', role: 'assistant', content: 'Scheduled.' },
          ...round(1),
          ...round(2),
        ],
      });
      expect(
        [...container.querySelectorAll('[data-testid^="msg-"]')].map((row) =>
          row.getAttribute('data-testid'),
        ),
      ).toEqual([
        'msg-u1',
        'msg-a1',
        'msg-marker-1',
        'msg-reply-1',
        'msg-marker-2',
        'msg-reply-2',
      ]);
    },
  );

  it('ignores local noise mode when disableChatNoiseFilter or document render mode is set', () => {
    writeChatNoiseMode('zen');
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'Inspect', timestamp: 1_000 },
      {
        id: 'narration',
        role: 'assistant',
        content: 'Intermediate text',
        timestamp: 1_100,
      },
      {
        id: 'tg1',
        role: 'tool_group',
        tools: [makeTool('ok-1', 'completed')],
        timestamp: 1_200,
      },
      { id: 'final', role: 'assistant', content: 'Summary', timestamp: 1_300 },
    ];

    const subagent = mountList({
      messages,
      isResponding: true,
      disableChatNoiseFilter: true,
    });
    expect(hasMsg(subagent.container, 'narration')).toBe(true);
    expect(hasMsg(subagent.container, 'tg1')).toBe(true);

    const exportedDoc = mountList({
      messages,
      isResponding: true,
      renderMode: 'document',
    });
    expect(hasMsg(exportedDoc.container, 'narration')).toBe(true);
    expect(hasMsg(exportedDoc.container, 'tg1')).toBe(true);
  });
});
