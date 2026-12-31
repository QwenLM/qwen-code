/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSubSessionsOverviewTab } from './components/overview/sub-sessions-overview-tab';
import { I18nProvider } from './i18n';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => ({
    sessionId: 'parent-1',
    workspaceCwd: '/ws/a',
    status: 'connected',
  }),
  useDaemonSessionOwnerGuard: () => ({
    capture: () => ({ isCurrent: () => true }),
  }),
}));

vi.mock('./components/LazyPages', async () => {
  const React = await import('react');
  return {
    SessionOverviewPanel: React.lazy(async () => {
      throw new Error('chunk load failed');
    }),
  };
});

const { SubSessionsOverviewTabHost } = await import(
  './components/overview/SubSessionsOverviewTabHost'
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('SubSessionsOverviewTabHost boundary', () => {
  let container: HTMLDivElement;
  let root: Root;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('contains a rejected lazy load inside the right-panel tab and closes on Back', async () => {
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const onCloseTab = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <div data-testid="conversation">Conversation</div>
          <SubSessionsOverviewTabHost
            tab={createSubSessionsOverviewTab(
              'parent-1',
              '/ws/a',
              'Sub-sessions',
            )}
            active
            onCloseTab={onCloseTab}
            context={{
              tasks: [],
              refresh: vi.fn(),
              workspaceCwd: undefined,
              onOpenSession: vi.fn(),
              onOpenSessionInPanel: vi.fn(),
            }}
          />
        </I18nProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.body.textContent).toContain('Failed to load');
    expect(
      document.querySelector('[data-testid="conversation"]'),
    ).not.toBeNull();
    const back = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.toLowerCase() === 'back',
    );
    expect(back).toBeDefined();
    act(() => back!.click());
    expect(onCloseTab).toHaveBeenCalledWith('sub-sessions:parent-1');
    consoleError.mockRestore();
  });
});
