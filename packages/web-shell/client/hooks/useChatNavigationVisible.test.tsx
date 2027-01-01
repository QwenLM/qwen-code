// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useLayoutEffect, useRef, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ChatNavigationProvider } from '../chatNavigationContext';
import { useChatNavigationVisible } from './useChatNavigationVisible';

afterEach(() => {
  vi.restoreAllMocks();
});

it('reuses each rail across session keys and corrects stale widths on mount', () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      return this.hasAttribute('data-web-shell-message-row')
        ? new DOMRect(100, 0, 600, 100)
        : new DOMRect(0, 0, 800, 100);
    },
  );
  const commits: boolean[] = [];
  function Rail({
    name,
    enabled,
    wide,
  }: {
    name: 'viewport' | 'timeline';
    enabled: boolean;
    wide: boolean;
  }) {
    const ref = useRef<HTMLDivElement>(null);
    const visible = useChatNavigationVisible(ref, enabled, name);
    useLayoutEffect(() => {
      commits.push(visible);
    });
    return (
      <div
        ref={ref}
        style={
          { '--chat-content-width': wide ? '600px' : '100%' } as CSSProperties
        }
      >
        <div data-web-shell-message-row />
      </div>
    );
  }

  const root = createRoot(document.createElement('div'));
  function mount(
    session: string,
    name: 'viewport' | 'timeline',
    { enabled = true, wide = true, shell = 'main' } = {},
  ) {
    commits.length = 0;
    act(() => {
      root.render(
        <ChatNavigationProvider key={shell}>
          <Rail key={session} name={name} enabled={enabled} wide={wide} />
        </ChatNavigationProvider>,
      );
    });
    return [...commits];
  }

  try {
    expect(mount('A', 'viewport')).toEqual([false, true]);
    expect(mount('preview', 'viewport', { enabled: false })).toEqual([false]);
    expect(mount('B', 'viewport')).toEqual([true]);
    expect(mount('C', 'timeline', { wide: false })).toEqual([false]);
    expect(mount('A', 'viewport', { wide: false })).toEqual([true, false]);
    expect(mount('B', 'viewport')).toEqual([false, true]);
    expect(mount('A', 'viewport', { shell: 'other' })).toEqual([false, true]);
  } finally {
    act(() => root.unmount());
  }
});
