/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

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
const originalScrollHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'scrollHeight',
);
const originalClientHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'clientHeight',
);
const originalScrollTop = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'scrollTop',
);

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  if (originalScrollHeight) {
    Object.defineProperty(
      HTMLElement.prototype,
      'scrollHeight',
      originalScrollHeight,
    );
  }
  if (originalClientHeight) {
    Object.defineProperty(
      HTMLElement.prototype,
      'clientHeight',
      originalClientHeight,
    );
  }
  if (originalScrollTop) {
    Object.defineProperty(
      HTMLElement.prototype,
      'scrollTop',
      originalScrollTop,
    );
  }
  vi.restoreAllMocks();
});

const userMsg = (id: string, content = id): Message => ({
  id,
  role: 'user',
  content,
  timestamp: 1000,
});

const asstMsg = (id: string, content = id): Message => ({
  id,
  role: 'assistant',
  content,
  timestamp: 2000,
});

function renderList(
  root: Root,
  messages: Message[],
  ref: RefObject<MessageListHandle | null>,
  opts: { loadingTranscript?: boolean; sessionKey?: string } = {},
) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider value={{}}>
          <TranscriptRenderModeProvider value="interactive">
            <CompactModeContext.Provider value={false}>
              <MessageList
                ref={ref}
                messages={messages}
                loadingTranscript={opts.loadingTranscript}
                sessionKey={opts.sessionKey}
              />
            </CompactModeContext.Provider>
          </TranscriptRenderModeProvider>
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
  });
}

describe('MessageList initial restored transcript auto-scroll (#20858)', () => {
  it('settles at the bottom across layout frames on initial restored commit without loadingTranscript', async () => {
    let scrollHeight = 800;
    let scrollTop = 0;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 400,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.min(value, Math.max(0, scrollHeight - 400));
      },
    });

    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const ref = createRef<MessageListHandle>();

    // Mount directly with restored messages (no loadingTranscript=true phase)
    renderList(
      root,
      [userMsg('u1'), asstMsg('a1'), userMsg('u2'), asstMsg('a2')],
      ref,
      { loadingTranscript: false, sessionKey: 'sa-1' },
    );

    expect(scrollTop).toBe(400);

    // Simulate layout/virtualizer growing scrollHeight before settle frames run
    scrollHeight = 1400;
    act(() => {
      const batch = frames.splice(0);
      for (const cb of batch) cb(16);
    });
    expect(scrollTop).toBe(1000);

    scrollHeight = 1800;
    act(() => {
      const batch = frames.splice(0);
      for (const cb of batch) cb(32);
    });
    expect(scrollTop).toBe(1400);
  });

  it('does not override explicit scrollToMessage anchor navigation during restored settle frames', async () => {
    let scrollHeight = 1600;
    let scrollTop = 0;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 400,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });

    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const ref = createRef<MessageListHandle>();

    renderList(root, [], ref, { loadingTranscript: true, sessionKey: 'sa-2' });
    renderList(
      root,
      [userMsg('u1'), asstMsg('a1'), userMsg('u2'), asstMsg('a2')],
      ref,
      { loadingTranscript: false, sessionKey: 'sa-2' },
    );

    // Explicit message-anchor navigation before settle frames execute
    const scrollIntoViewSpy = vi.spyOn(Element.prototype, 'scrollIntoView');
    scrollTop = 120;
    act(() => {
      expect(ref.current?.scrollToMessage('u1')).toBe(true);
    });
    expect(scrollIntoViewSpy).toHaveBeenCalled();

    // Flush queued animation frames — scrollTop must NOT be yanked back to bottom
    scrollHeight = 2000;
    act(() => {
      const batch = frames.splice(0);
      for (const cb of batch) cb(16);
    });
    act(() => {
      const batch = frames.splice(0);
      for (const cb of batch) cb(32);
    });

    expect(scrollTop).toBe(120);
  });
});
