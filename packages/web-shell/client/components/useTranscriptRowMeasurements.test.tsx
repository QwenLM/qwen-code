/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useCallback, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Message } from '../adapters/types';
import { WebShellCustomizationProvider } from '../customization';
import { I18nProvider } from '../i18n';
import { TranscriptRenderModeProvider } from '../transcriptRenderMode';
import { useTranscriptRowMeasurements } from './useTranscriptRowMeasurements';

interface CapturedVirtualizerCall {
  count: number;
  enabled: boolean;
  estimateSize: (index: number) => number;
  getItemKey: (index: number) => string | number;
}

const capturedVirtualizerCalls: CapturedVirtualizerCall[] = [];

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
  useVirtualizer: (options: CapturedVirtualizerCall) => {
    capturedVirtualizerCalls.push(options);
    const virtualItems = options.enabled
      ? Array.from({ length: Math.min(options.count, 5) }, (_, index) => ({
          key: options.getItemKey(index),
          index,
          start: index * options.estimateSize(index),
        }))
      : [];
    return {
      getVirtualItems: () => virtualItems,
      getTotalSize: () => (options.enabled ? options.count * 80 : 0),
      measureElement: () => {},
      resizeItem: () => {},
      itemSizeCache: new Map(),
      scrollToIndex: vi.fn(),
      getOffsetForIndex: () => [0, 'start'],
    };
  },
}));

const { MessageList } = await import('./MessageList');
const { CompactModeContext } = await import('../WebShellContexts');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

interface MockResizeObserverRecord {
  callback: ResizeObserverCallback;
  targets: Set<Element>;
}

interface MockIntersectionObserverRecord {
  callback: IntersectionObserverCallback;
  targets: Set<Element>;
}

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
const originalCss = window.CSS;

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  capturedVirtualizerCalls.length = 0;
  Object.defineProperty(window, 'CSS', {
    configurable: true,
    value: originalCss,
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function installMockObservers() {
  const resizeObservers: MockResizeObserverRecord[] = [];
  const intersectionObservers: MockIntersectionObserverRecord[] = [];

  class MockResizeObserver {
    readonly targets = new Set<Element>();
    constructor(readonly callback: ResizeObserverCallback) {
      resizeObservers.push({ callback, targets: this.targets });
    }
    observe(target: Element) {
      this.targets.add(target);
    }
    unobserve(target: Element) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
  }

  class MockIntersectionObserver {
    readonly targets = new Set<Element>();
    constructor(readonly callback: IntersectionObserverCallback) {
      intersectionObservers.push({ callback, targets: this.targets });
    }
    observe(target: Element) {
      this.targets.add(target);
    }
    unobserve(target: Element) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
  }

  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  Object.defineProperty(window, 'CSS', {
    configurable: true,
    value: { supports: vi.fn(() => true) },
  });

  const emitResize = (
    target: Element,
    borderBoxSize: unknown,
    contentHeight = 120,
  ) => {
    const entry = {
      target,
      borderBoxSize,
      contentRect: { height: contentHeight },
    } as unknown as ResizeObserverEntry;
    for (const observer of resizeObservers) {
      if (observer.targets.has(target)) {
        observer.callback([entry], {} as ResizeObserver);
      }
    }
  };

  const emitIntersect = (target: Element, isIntersecting: boolean) => {
    const entry = {
      target,
      isIntersecting,
    } as IntersectionObserverEntry;
    for (const observer of intersectionObservers) {
      if (observer.targets.has(target)) {
        observer.callback([entry], {} as IntersectionObserver);
      }
    }
  };

  return {
    resizeObservers,
    intersectionObservers,
    emitResize,
    emitIntersect,
  };
}

function makeMessages(count: number): Message[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `msg-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `Message ${index}`,
    timestamp: 1_700_000_000_000 + index,
  }));
}

describe('useTranscriptRowMeasurements', () => {
  it('records row heights for array and legacy non-array borderBoxSize, manages offscreen visibility, and clears inline styles on virtual switch', () => {
    const { emitResize, emitIntersect } = installMockObservers();
    const plainRowHeights = new Map<string, number>();
    const virtualScrollActive = { current: false };
    const onResize = vi.fn();
    const scheduleScrollOverflowReport = vi.fn();

    function Harness({ virtual }: { virtual: boolean }) {
      const scrollRef = useRef<HTMLDivElement>(null);
      const plainRowHeightsRef = useRef(plainRowHeights);
      const getScrollElement = useCallback(() => scrollRef.current, []);
      useTranscriptRowMeasurements({
        getScrollElement,
        virtual,
        virtualScrollActive,
        interactive: true,
        plainRowHeights: plainRowHeightsRef,
        onResize,
        scheduleScrollOverflowReport,
      });
      return (
        <div ref={scrollRef}>
          <div data-message-row-key="row-array" data-web-shell-message-row="" />
          <div
            data-message-row-key="row-object"
            data-web-shell-message-row=""
          />
        </div>
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(<Harness virtual={false} />);
    });

    const rowArray = container.querySelector<HTMLElement>(
      '[data-message-row-key="row-array"]',
    )!;
    const rowObject = container.querySelector<HTMLElement>(
      '[data-message-row-key="row-object"]',
    )!;

    act(() => {
      emitResize(rowArray, [{ blockSize: 184, inlineSize: 600 }], 180);
      emitResize(rowObject, { blockSize: 212, inlineSize: 600 }, 208);
    });

    expect(plainRowHeights.get('row-array')).toBe(184);
    expect(plainRowHeights.get('row-object')).toBe(212);
    expect(rowArray.style.containIntrinsicBlockSize).toBe('auto 180px');
    expect(rowObject.style.containIntrinsicBlockSize).toBe('auto 208px');

    act(() => {
      emitIntersect(rowArray, false);
    });
    expect(rowArray.style.contentVisibility).toBe('auto');

    act(() => {
      emitIntersect(rowArray, true);
    });
    expect(rowArray.style.contentVisibility).toBe('');

    act(() => {
      emitIntersect(rowArray, false);
      virtualScrollActive.current = true;
      root.render(<Harness virtual={true} />);
    });

    expect(rowArray.style.contentVisibility).toBe('');
    expect(rowArray.style.containIntrinsicBlockSize).toBe('');
    expect(plainRowHeights.get('row-array')).toBe(184);
  });

  it('deletes entries when rows unmount in plain mode and preserves entries while virtual scrolling is active', async () => {
    const { emitResize } = installMockObservers();
    const plainRowHeights = new Map<string, number>();
    const virtualScrollActive = { current: false };
    const onResize = vi.fn();
    const scheduleScrollOverflowReport = vi.fn();

    function Harness({ keys, virtual }: { keys: string[]; virtual: boolean }) {
      const scrollRef = useRef<HTMLDivElement>(null);
      const plainRowHeightsRef = useRef(plainRowHeights);
      const getScrollElement = useCallback(() => scrollRef.current, []);
      useTranscriptRowMeasurements({
        getScrollElement,
        virtual,
        virtualScrollActive,
        interactive: true,
        plainRowHeights: plainRowHeightsRef,
        onResize,
        scheduleScrollOverflowReport,
      });
      return (
        <div ref={scrollRef}>
          {keys.map((key) => (
            <div
              key={key}
              data-message-row-key={key}
              data-web-shell-message-row=""
            />
          ))}
        </div>
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(<Harness keys={['row-1', 'row-2']} virtual={false} />);
    });

    const row1 = container.querySelector<HTMLElement>(
      '[data-message-row-key="row-1"]',
    )!;
    const row2 = container.querySelector<HTMLElement>(
      '[data-message-row-key="row-2"]',
    )!;

    act(() => {
      emitResize(row1, [{ blockSize: 150, inlineSize: 600 }], 150);
      emitResize(row2, [{ blockSize: 230, inlineSize: 600 }], 230);
    });
    expect(plainRowHeights.get('row-1')).toBe(150);
    expect(plainRowHeights.get('row-2')).toBe(230);

    // Removing a row in plain mode deletes its cached measurement.
    await act(async () => {
      root.render(<Harness keys={['row-2']} virtual={false} />);
      await Promise.resolve();
    });
    expect(plainRowHeights.has('row-1')).toBe(false);
    expect(plainRowHeights.get('row-2')).toBe(230);

    // While virtual scrolling is active, unmounting DOM rows must not discard
    // the pre-measured heights used by the virtualizer.
    virtualScrollActive.current = true;
    await act(async () => {
      root.render(<Harness keys={[]} virtual={true} />);
      await Promise.resolve();
    });
    expect(plainRowHeights.get('row-2')).toBe(230);
  });

  it('feeds measured plain-mode row heights into MessageList estimateSize on virtual transition and clears them on exit', () => {
    const { emitResize } = installMockObservers();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    const renderList = (messages: Message[]) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={{}}>
              <TranscriptRenderModeProvider value="interactive">
                <CompactModeContext.Provider value={false}>
                  <MessageList messages={messages} sessionKey="session-1" />
                </CompactModeContext.Provider>
              </TranscriptRenderModeProvider>
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });
    };

    // Start in plain mode (< 200 items) and measure the first message row.
    renderList(makeMessages(3));
    const measuredRow = container.querySelector<HTMLElement>(
      '[data-message-row-key]',
    )!;
    expect(measuredRow).not.toBeNull();
    const measuredKey = measuredRow.dataset.messageRowKey!;

    act(() => {
      emitResize(measuredRow, [{ blockSize: 275, inlineSize: 600 }], 275);
    });

    // Cross into virtual scrolling (>= 200 items): estimateSize uses 275.
    renderList(makeMessages(205));
    const virtualCall = capturedVirtualizerCalls.at(-1)!;
    expect(virtualCall.enabled).toBe(true);
    const measuredIndex = Array.from(
      { length: virtualCall.count },
      (_, i) => i,
    ).find((i) => virtualCall.getItemKey(i) === measuredKey);
    expect(measuredIndex).toBeDefined();
    expect(virtualCall.estimateSize(measuredIndex!)).toBe(275);

    // Leave virtual mode (< 200 items) -> plainRowHeights is cleared.
    renderList(makeMessages(3));
    expect(capturedVirtualizerCalls.at(-1)!.enabled).toBe(false);

    // Re-enter virtual mode without re-measuring -> falls back to default estimate.
    renderList(makeMessages(205));
    const afterResetCall = capturedVirtualizerCalls.at(-1)!;
    expect(afterResetCall.enabled).toBe(true);
    expect(afterResetCall.estimateSize(measuredIndex!)).not.toBe(275);
  });
});
