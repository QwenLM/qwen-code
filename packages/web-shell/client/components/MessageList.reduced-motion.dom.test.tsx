/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRef } from 'react';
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
      ? Array.from({ length: count }, (_, index) => ({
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
      scrollToIndex: vi.fn(),
      getOffsetForIndex: () => [320, 'center'],
    };
  },
}));

const { MessageList } = await import('./MessageList');
const { CompactModeContext } = await import('../WebShellContexts');
type MessageListHandle = import('./MessageList').MessageListHandle;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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

const messages: Message[] = [
  { id: 'u1', role: 'user', content: 'hello', timestamp: 1000 },
  { id: 'a1', role: 'assistant', content: 'world', timestamp: 2000 },
];

describe('MessageList reduced motion scroll behavior', () => {
  it('jumps immediately instead of smooth-scrolling when prefers-reduced-motion is reduce', () => {
    let reduced = true;
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: reduced && query === '(prefers-reduced-motion: reduce)',
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const ref = createRef<MessageListHandle>();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <TranscriptRenderModeProvider value="interactive">
              <CompactModeContext.Provider value={false}>
                <MessageList ref={ref} messages={messages} />
              </CompactModeContext.Provider>
            </TranscriptRenderModeProvider>
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
    });

    const list = container.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;
    Object.defineProperties(list, {
      scrollHeight: { value: 1200, configurable: true },
      clientHeight: { value: 400, configurable: true },
    });
    const scrollToSpy = vi.fn();
    list.scrollTo = scrollToSpy;
    list.scrollTop = 100;

    act(() => ref.current?.scrollToBottom('smooth'));
    expect(scrollToSpy).not.toHaveBeenCalled();
    expect(list.scrollTop).toBe(1200);

    reduced = false;
    list.scrollTop = 100;
    act(() => ref.current?.scrollToBottom('smooth'));
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: 1200,
      behavior: 'smooth',
    });
  });
});
