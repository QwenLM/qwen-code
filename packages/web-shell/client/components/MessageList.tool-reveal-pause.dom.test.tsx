// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Message } from '../adapters/types';
import { WebShellCustomizationProvider } from '../customization';
import { I18nProvider } from '../i18n';
import { TranscriptRenderModeProvider } from '../transcriptRenderMode';

const probe = vi.hoisted(() => ({
  pause: undefined as (() => void) | undefined,
}));

vi.mock('./MessageItem', async () => {
  const React = await import('react');
  const { useToolRevealFollowPause } = await import('../toolRevealContext');
  return {
    MessageItem: () => {
      probe.pause = useToolRevealFollowPause();
      return React.createElement('div', { 'data-testid': 'probe' });
    },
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
const { CompactModeContext } = await import('../WebShellContexts');

const resizeCallbacks: ResizeObserverCallback[] = [];
class ResizeObserverStub {
  constructor(callback: ResizeObserverCallback) {
    resizeCallbacks.push(callback);
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver =
  ResizeObserverStub;
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  resizeCallbacks.length = 0;
  probe.pause = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const messages: Message[] = [
    { id: 'u1', role: 'user', content: 'q', timestamp: 1 },
  ];
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider value={{}}>
          <CompactModeContext.Provider value={false}>
            <TranscriptRenderModeProvider value="interactive">
              <MessageList
                ref={createRef()}
                messages={messages}
                pendingApproval={null}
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

function attachScrollMetrics(el: HTMLElement) {
  let scrollTop = 0;
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    get: () => 1000,
  });
  Object.defineProperty(el, 'clientHeight', {
    configurable: true,
    get: () => 400,
  });
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value;
    },
  });
  return {
    get: () => scrollTop,
    reset: () => {
      scrollTop = 0;
    },
  };
}

function fireResize(el: HTMLElement) {
  for (const callback of resizeCallbacks) {
    callback(
      [{ target: el } as unknown as ResizeObserverEntry],
      {} as ResizeObserver,
    );
  }
}

describe('MessageList tool reveal follow pause', () => {
  it('provides a pause that stops a height change from pulling the viewport to the tail', () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const container = mount();
    const el = container.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;
    const scroll = attachScrollMetrics(el);
    expect(probe.pause).toBeTypeOf('function');
    act(() => probe.pause!());
    act(() => fireResize(el));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(scroll.get()).toBe(0);
  });

  it('resumes tail follow on a height change when no reveal paused it', () => {
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const container = mount();
    const el = container.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;
    const scroll = attachScrollMetrics(el);
    act(() => fireResize(el));
    expect(scroll.get()).toBe(1000);
  });
});
