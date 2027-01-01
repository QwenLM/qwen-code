// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellThemeId } from '../../themeContext';
import { toCustomSidebarPageKey } from '../sidebar/WebShellSidebar';
import {
  InlinePanelHost,
  canRenderInlinePanel,
  type InlinePanelHostProps,
} from './InlinePanelHost';

const mountedRoots: Array<{ root: Root; container: HTMLDivElement }> = [];

function renderHost(props: InlinePanelHostProps) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push({ root, container });

  const render = (nextProps: InlinePanelHostProps) => {
    act(() => {
      root.render(
        <I18nProvider language="en-US">
          <InlinePanelHost {...nextProps} />
        </I18nProvider>,
      );
    });
  };
  render(props);
  return { container, rerender: render };
}

function makeBaseProps(
  overrides: Partial<InlinePanelHostProps> = {},
): InlinePanelHostProps {
  return {
    activePanel: null,
    activeCustomPanel: undefined,
    projectFeaturesAvailable: true,
    settingsAvailable: true,
    shadowDomOptions: { plugins: false, portals: false },
    selectedLanguage: 'en-US',
    selectedTheme: WebShellThemeId.Dark,
    compactShell: false,
    approvalOverlayActive: false,
    onReturnToChat: vi.fn(),
    onBack: vi.fn(),
    onFocusChatAfterNavigation: vi.fn(),
    renderBuiltin: (panel) => (
      <div data-testid={`builtin-${panel}`}>{panel}</div>
    ),
    ...overrides,
  };
}

afterEach(() => {
  while (mountedRoots.length > 0) {
    const entry = mountedRoots.pop()!;
    act(() => {
      entry.root.unmount();
    });
    entry.container.remove();
  }
});

describe('canRenderInlinePanel', () => {
  it('enforces availability gates across built-in and custom panels', () => {
    expect(
      canRenderInlinePanel(null, {
        hasCustomPanel: false,
        projectFeaturesAvailable: true,
        settingsAvailable: true,
      }),
    ).toBe(false);

    expect(
      canRenderInlinePanel('status', {
        hasCustomPanel: false,
        projectFeaturesAvailable: false,
        settingsAvailable: false,
      }),
    ).toBe(true);

    expect(
      canRenderInlinePanel('settings', {
        hasCustomPanel: false,
        projectFeaturesAvailable: false,
        settingsAvailable: false,
      }),
    ).toBe(false);

    expect(
      canRenderInlinePanel('settings', {
        hasCustomPanel: false,
        projectFeaturesAvailable: false,
        settingsAvailable: true,
      }),
    ).toBe(true);

    expect(
      canRenderInlinePanel('plugins', {
        hasCustomPanel: false,
        projectFeaturesAvailable: false,
        settingsAvailable: true,
      }),
    ).toBe(false);

    expect(
      canRenderInlinePanel(toCustomSidebarPageKey('bi'), {
        hasCustomPanel: true,
        projectFeaturesAvailable: false,
        settingsAvailable: false,
      }),
    ).toBe(true);
  });
});

describe('InlinePanelHost', () => {
  it('renders shared header for panels without ownHeader and wires onBack', () => {
    const onBack = vi.fn();
    const { container } = renderHost(
      makeBaseProps({ activePanel: 'settings', onBack }),
    );

    const section = container.querySelector('[data-testid="inline-panel"]');
    expect(section).not.toBeNull();
    expect(section!.getAttribute('aria-label')).toBe('Settings');

    const backButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="panel-back"]',
    );
    expect(backButton).not.toBeNull();
    expect(document.activeElement).toBe(backButton);

    act(() => {
      backButton!.click();
    });
    expect(onBack).toHaveBeenCalledOnce();
    expect(
      container.querySelector('[data-testid="builtin-settings"]'),
    ).not.toBeNull();
  });

  it('omits shared header for ownHeader panels and preserves hub mount across channels <-> channel-events', () => {
    function StatefulHub({ tab }: { tab: string }) {
      const [count, setCount] = useState(0);
      return (
        <div data-testid="stateful-hub" data-tab={tab}>
          <button
            type="button"
            data-testid="inc"
            onClick={() => setCount((c) => c + 1)}
          >
            {count}
          </button>
        </div>
      );
    }

    const base = makeBaseProps({
      activePanel: 'channels',
      renderBuiltin: (panel) => <StatefulHub tab={panel} />,
    });
    const { container, rerender } = renderHost(base);

    expect(container.querySelector('[data-testid="panel-back"]')).toBeNull();
    const hubBefore = container.querySelector('[data-testid="stateful-hub"]');
    const incBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="inc"]',
    );
    act(() => {
      incBtn!.click();
    });
    expect(incBtn!.textContent).toBe('1');

    rerender({ ...base, activePanel: 'channel-events' });

    const hubAfter = container.querySelector('[data-testid="stateful-hub"]');
    expect(hubAfter).toBe(hubBefore);
    expect(hubAfter!.getAttribute('data-tab')).toBe('channel-events');
    expect(container.querySelector('[data-testid="inc"]')?.textContent).toBe(
      '1',
    );
  });

  it('restores chat focus on close and defers restoration while approvalOverlayActive is true', () => {
    const onFocusChatAfterNavigation = vi.fn();
    const base = makeBaseProps({
      activePanel: 'status',
      onFocusChatAfterNavigation,
    });
    const { rerender } = renderHost(base);
    expect(onFocusChatAfterNavigation).not.toHaveBeenCalled();

    // Closing normally restores chat focus immediately.
    rerender({ ...base, activePanel: null });
    expect(onFocusChatAfterNavigation).toHaveBeenCalledTimes(1);

    // Reopen, then auto-close under an active approval overlay: focus must wait.
    rerender({ ...base, activePanel: 'status', approvalOverlayActive: false });
    rerender({ ...base, activePanel: 'status', approvalOverlayActive: true });
    rerender({ ...base, activePanel: null, approvalOverlayActive: true });
    expect(onFocusChatAfterNavigation).toHaveBeenCalledTimes(1);

    // Clearing the approval overlay triggers deferred focus restoration.
    rerender({ ...base, activePanel: null, approvalOverlayActive: false });
    expect(onFocusChatAfterNavigation).toHaveBeenCalledTimes(2);
  });

  it('hosts custom sidebar panels with focus, close callback, panelKey retention, and ErrorBoundary isolation', () => {
    const onReturnToChat = vi.fn();
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    try {
      function StatefulCustomPanel({
        view,
        close,
        compact,
      }: {
        view: string;
        close: () => void;
        compact: boolean;
      }) {
        const [count, setCount] = useState(0);
        return (
          <div
            data-testid="custom-body"
            data-view={view}
            data-compact={String(compact)}
          >
            <button
              type="button"
              data-testid="custom-inc"
              onClick={() => setCount((c) => c + 1)}
            >
              {count}
            </button>
            <button type="button" data-testid="custom-close" onClick={close}>
              Close
            </button>
          </div>
        );
      }

      const customItemA = {
        id: 'bi-a',
        label: 'BI Overview',
        icon: null,
        panelKey: 'shared-bi',
        renderContent: ({
          close,
          compact,
        }: {
          close: () => void;
          compact: boolean;
        }) => (
          <StatefulCustomPanel
            view="overview"
            close={close}
            compact={compact}
          />
        ),
      };
      const customItemB = {
        id: 'bi-b',
        label: 'BI Detail',
        icon: null,
        panelKey: 'shared-bi',
        renderContent: ({
          close,
          compact,
        }: {
          close: () => void;
          compact: boolean;
        }) => (
          <StatefulCustomPanel view="detail" close={close} compact={compact} />
        ),
      };
      const throwingItem = {
        id: 'bi-broken',
        label: 'BI Broken',
        icon: null,
        renderContent: () => {
          throw new Error('custom boom');
        },
      };

      const base = makeBaseProps({
        activePanel: toCustomSidebarPageKey('bi-a'),
        activeCustomPanel: customItemA,
        compactShell: true,
        onReturnToChat,
      });
      const { container, rerender } = renderHost(base);

      const panel = container.querySelector('[data-testid="inline-panel"]');
      expect(panel!.getAttribute('aria-label')).toBe('BI Overview');
      expect(container.querySelector('[data-testid="panel-back"]')).toBeNull();
      const customContainer = container.querySelector(
        '[data-web-shell-custom-panel="bi-a"]',
      );
      expect(customContainer).not.toBeNull();
      expect(document.activeElement).toBe(customContainer);

      const bodyBefore = container.querySelector('[data-testid="custom-body"]');
      act(() => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="custom-inc"]')!
          .click();
      });
      expect(
        container.querySelector('[data-testid="custom-inc"]')?.textContent,
      ).toBe('1');

      // Switching between custom items sharing `panelKey` keeps the mounted
      // DOM subtree and local state intact.
      rerender({
        ...base,
        activePanel: toCustomSidebarPageKey('bi-b'),
        activeCustomPanel: customItemB,
      });
      const bodyAfter = container.querySelector('[data-testid="custom-body"]');
      expect(panel!.getAttribute('aria-label')).toBe('BI Detail');
      expect(bodyAfter).toBe(bodyBefore);
      expect(bodyAfter!.getAttribute('data-view')).toBe('detail');
      expect(
        container.querySelector('[data-testid="custom-inc"]')?.textContent,
      ).toBe('1');

      act(() => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="custom-close"]')!
          .click();
      });
      expect(onReturnToChat).toHaveBeenCalledOnce();

      // Switching to a throwing custom panel is contained by ErrorBoundary.
      rerender({
        ...base,
        activePanel: toCustomSidebarPageKey('bi-broken'),
        activeCustomPanel: throwingItem,
      });
      expect(
        container.querySelector('[data-testid="inline-panel"]'),
      ).not.toBeNull();
      expect(container.textContent).toContain('custom boom');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
