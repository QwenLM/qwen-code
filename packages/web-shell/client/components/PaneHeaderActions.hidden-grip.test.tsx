// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { PaneHeaderActions } from './PaneHeaderActions';
import { SplitPaneDragHandle } from './SplitPaneOrderControls';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock('../i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

it('releases a removed reorder grip while its header is hidden', async () => {
  const observed = new Set<Element>();
  let resizeCallback: ResizeObserverCallback | undefined;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
      }
      observe(target: Element) {
        observed.add(target);
      }
      unobserve(target: Element) {
        observed.delete(target);
      }
      disconnect() {
        observed.clear();
      }
    },
  );
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  try {
    function Harness({ visible }: { visible: boolean }) {
      const [showGrip, setShowGrip] = useState(true);
      return (
        <header
          style={{ display: visible ? undefined : 'none' }}
          ref={(node) => {
            if (node && !visible) {
              const host = node.querySelector<HTMLElement>(
                '[data-testid="pane-header-actions-inline"], [data-testid="pane-header-actions-host"]',
              );
              if (host) {
                Object.defineProperty(host, 'scrollWidth', {
                  configurable: true,
                  value: 0,
                });
              }
              if (showGrip) queueMicrotask(() => setShowGrip(false));
            }
          }}
        >
          {showGrip && (
            <SplitPaneDragHandle
              title="Observed pane"
              onMove={() => undefined}
            />
          )}
          <PaneHeaderActions>
            <button type="button">Host action</button>
          </PaneHeaderActions>
        </header>
      );
    }
    act(() => root.render(<Harness visible />));
    const host = container.querySelector<HTMLElement>(
      '[data-testid="pane-header-actions-inline"]',
    )!;
    Object.defineProperty(host, 'scrollWidth', {
      configurable: true,
      value: 80,
    });
    act(() => resizeCallback?.([], {} as ResizeObserver));
    const retired = container.querySelector<HTMLElement>(
      '[data-testid="pane-drag-handle"]',
    )!;
    expect(observed.has(retired)).toBe(true);

    await act(async () => {
      root.render(<Harness visible={false} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const header = container.querySelector('header')!;
    expect(retired.isConnected).toBe(false);
    expect(
      container.querySelector('[data-testid="pane-drag-handle"]'),
    ).toBeNull();
    expect(getComputedStyle(header).display).toBe('none');
    expect(host.scrollWidth).toBe(0);
    expect(observed.has(retired)).toBe(false);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
