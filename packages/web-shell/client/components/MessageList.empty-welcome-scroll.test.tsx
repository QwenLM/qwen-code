// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '../i18n';
import type { Message } from '../adapters/types';
import { MessageList } from './MessageList';

const observers = new Set<MockResizeObserver>();

class MockResizeObserver {
  private readonly targets = new Set<Element>();
  constructor(private readonly callback: ResizeObserverCallback) {
    observers.add(this);
  }
  observe(target: Element) {
    this.targets.add(target);
    this.emit([target]);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
    observers.delete(this);
  }
  emit(targets: Iterable<Element> = this.targets) {
    const entries = Array.from(targets).map(
      (target) =>
        ({
          target,
          contentRect: { width: 0, height: 0 },
        }) as unknown as ResizeObserverEntry,
    );
    if (entries.length > 0) {
      this.callback(entries, this as unknown as ResizeObserver);
    }
  }
}

function fireResizeObservers() {
  for (const observer of Array.from(observers)) {
    observer.emit();
  }
}

function setOverflowGeometry(
  el: HTMLElement,
  {
    scrollHeight,
    clientHeight,
  }: { scrollHeight: number; clientHeight: number },
) {
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    value: scrollHeight,
  });
  Object.defineProperty(el, 'clientHeight', {
    configurable: true,
    value: clientHeight,
  });
}

describe('MessageList empty welcome header scroll alignment', () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    observers.clear();
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver =
      MockResizeObserver;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    observers.clear();
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver =
      originalResizeObserver;
  });

  function renderList(props: Partial<ComponentProps<typeof MessageList>>) {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <MessageList
            messages={[]}
            streamingState="idle"
            welcomeHeader={<div data-welcome-header>Tall welcome header</div>}
            {...props}
          />
        </I18nProvider>,
      );
    });
    return container.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;
  }

  it('keeps an overflowing welcome header start-aligned at scrollTop 0 when there are no messages', () => {
    const list = renderList({ bottomOverlayInset: 0, catchingUp: true });
    setOverflowGeometry(list, { scrollHeight: 1420, clientHeight: 509 });

    act(() => fireResizeObservers());
    expect(list.scrollTop).toBe(0);

    // Transitioning catchingUp -> false and changing bottomOverlayInset while still empty
    // must not push an overflowing welcome header to the bottom.
    renderList({ bottomOverlayInset: 48, catchingUp: false });
    act(() => fireResizeObservers());
    expect(list.scrollTop).toBe(0);
  });

  it('auto-scrolls to the bottom once messages arrive and resets to top when cleared back to empty', () => {
    const userMessage: Message = {
      id: 'u1',
      role: 'user',
      content: 'Hello',
      timestamp: 1,
    };
    const list = renderList({ messages: [] });
    setOverflowGeometry(list, { scrollHeight: 1420, clientHeight: 509 });

    act(() => fireResizeObservers());
    expect(list.scrollTop).toBe(0);

    renderList({ messages: [userMessage] });
    act(() => fireResizeObservers());
    expect(list.scrollTop).toBeGreaterThan(0);

    renderList({ messages: [] });
    act(() => fireResizeObservers());
    expect(list.scrollTop).toBe(0);
  });
});
