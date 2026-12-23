// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
  installSidebarDomShims,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  connectionCapabilities: {
    qwenCodeVersion: '1.2.3',
    features: ['session_organization'],
  },
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: mocks.refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: () => staticSidebarSessionCatalogQuery(),
  useSessionCatalogQueries: mocks.useSessionCatalogQueries,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function mountSidebar(
  overrides: Partial<ComponentProps<typeof WebShellSidebar>> = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const props: ComponentProps<typeof WebShellSidebar> = {
    collapsed: false,
    layout: 'rail',
    activePage: 'home',
    onOpenHome: vi.fn(),
    onCollapsedChange: vi.fn(),
    onOpenSettings: vi.fn(),
    onOpenPlugins: vi.fn(),
    onOpenChannels: vi.fn(),
    onOpenDaemonStatus: vi.fn(),
    onOpenScheduledTasks: vi.fn(),
    onOpenWorkflows: vi.fn(),
    onOpenGoals: vi.fn(),
    onOpenSessions: vi.fn(),
    onOpenSplitView: vi.fn(),
    onNewSession: vi.fn(() => false),
    onLoadSession: vi.fn(),
    onError: vi.fn(),
    theme: 'dark',
    onThemeChange: vi.fn(),
    ...overrides,
  };
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellSidebar {...props} />
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return { container, props };
}

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

describe('WebShellSidebar custom primary rail, hover preview, settings promotion, and overflow', () => {
  it('never injects the activity bell above Home in the 56px rail on non-home pages', () => {
    const { container } = mountSidebar({
      activePage: 'plugins',
      primaryNav: { items: ['newTask', 'plugins'] },
    });
    const rail = container.querySelector('[data-web-shell-navigation-rail]')!;
    expect(rail).not.toBeNull();
    expect(rail.querySelector('button[aria-label="View activity"]')).toBeNull();
    const firstRailButton = rail.querySelector('button');
    expect(firstRailButton?.hasAttribute('data-web-shell-home-trigger')).toBe(
      true,
    );
  });

  it('opens the Home hover preview when hovering Home from a non-home full page, shows the bell inside the preview, and toggles ActivityView in-place', () => {
    const onOpenHome = vi.fn();
    const { container } = mountSidebar({
      activePage: 'custom:skills',
      onOpenHome,
      primaryNav: {
        items: ['newTask'],
        customItems: [
          {
            id: 'skills',
            label: 'Skills',
            icon: <span data-testid="skills-icon" />,
            renderContent: () => <div />,
          },
        ],
      },
    });
    const homeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-home-trigger]',
    )!;
    expect(homeButton.getAttribute('aria-haspopup')).toBe('dialog');

    const hover = new PointerEvent('pointerover', { bubbles: true });
    Object.defineProperty(hover, 'pointerType', { value: 'mouse' });
    act(() => {
      homeButton.dispatchEvent(hover);
    });

    const popover = document.querySelector<HTMLElement>(
      '[data-web-shell-home-popover]',
    )!;
    expect(popover).not.toBeNull();
    expect(popover.style.getPropertyValue('--web-shell-popover-z-index')).toBe(
      'max(1, calc(var(--web-shell-dialog-backdrop-z-index, 50) - 10))',
    );
    const searchBtn = popover.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    )!;
    expect(searchBtn).not.toBeNull();
    act(() => {
      searchBtn.click();
    });
    expect(
      document.querySelector('input[aria-label="Search sessions"]'),
    ).not.toBeNull();

    const bell = popover.querySelector<HTMLButtonElement>(
      'button[aria-label="View activity"]',
    )!;
    expect(bell).not.toBeNull();

    act(() => {
      bell.click();
    });
    expect(onOpenHome).not.toHaveBeenCalled();
    expect(bell.getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps a hover-opened Home preview when focus moves outside the surface', () => {
    const { container } = mountSidebar({ activePage: 'plugins' });
    const homeButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-home-trigger]',
    )!;
    const hover = new PointerEvent('pointerover', { bubbles: true });
    Object.defineProperty(hover, 'pointerType', { value: 'mouse' });
    act(() => {
      homeButton.dispatchEvent(hover);
    });
    expect(
      document.querySelector('[data-web-shell-home-popover]'),
    ).not.toBeNull();
    const external = document.createElement('button');
    document.body.appendChild(external);
    try {
      act(() => {
        external.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      });
      expect(
        document.querySelector('[data-web-shell-home-popover]'),
      ).not.toBeNull();
    } finally {
      external.remove();
    }
  });

  it('mounts footer.render only once in rail layout and closes mobile drawer on custom onClick and footer.onOpenSettings', () => {
    const renderFooter = vi.fn(() => (
      <div data-testid="host-footer">Host footer</div>
    ));
    const renderNav = vi.fn(() => null);
    const { container } = mountSidebar({
      primaryNav: {
        render: renderNav,
        items: ['newTask'],
        customItems: [{ id: 'extensions', label: 'Suites', icon: <span /> }],
      },
      footer: {
        items: ['settings', 'collapse'],
        render: renderFooter,
      },
    });
    expect(renderFooter).toHaveBeenCalledTimes(renderNav.mock.calls.length);
    expect(
      container.querySelectorAll('[data-testid="host-footer"]'),
    ).toHaveLength(1);
    expect(
      container.querySelector(
        '[data-web-shell-rail-footer] [data-testid="host-footer"]',
      ),
    ).toBeNull();

    const onMobileClose = vi.fn();
    const onClick = vi.fn();
    const onCustomSettings = vi.fn();
    const mobile = mountSidebar({
      layout: 'single',
      mobileOpen: true,
      onMobileClose,
      primaryNav: {
        items: ['newTask'],
        customItems: [
          {
            id: 'quick-action',
            label: 'Quick Action',
            icon: <span />,
            onClick,
          },
        ],
      },
      footer: {
        items: ['settings'],
        onOpenSettings: onCustomSettings,
      },
    });
    act(() => {
      mobile.container
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-sidebar-custom-item="quick-action"]',
        )!
        .click();
    });
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onMobileClose).toHaveBeenCalledTimes(1);

    act(() => {
      mobile.container
        .querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!
        .click();
    });
    expect(onCustomSettings).toHaveBeenCalledTimes(1);
    expect(onMobileClose).toHaveBeenCalledTimes(2);
  });

  it('shows a standalone rail action', () => {
    const { container } = mountSidebar({
      footer: { items: [], renderRail: () => <button>Environment</button> },
    });
    const footer = '[data-web-shell-rail-footer]';
    expect(container.querySelector(footer)?.textContent).toBe('Environment');
  });

  it.each([null, undefined, false, true])(
    'omits the rail slot and standalone footer for %s',
    (result) => {
      const { container } = mountSidebar({
        footer: { items: [], renderRail: () => result },
      });
      expect(
        container.querySelector('[data-web-shell-rail-footer]'),
      ).toBeNull();
      const withCollapse = mountSidebar({
        footer: { items: ['collapse'], renderRail: () => result },
      });
      const footer = withCollapse.container.querySelector(
        '[data-web-shell-rail-footer]',
      )!;
      expect(
        footer.querySelector('[data-web-shell-sidebar-collapse]'),
      ).not.toBeNull();
      expect(footer.querySelector('[data-web-shell-rail-action]')).toBeNull();
    },
  );

  it('keeps Home content separate from the single rail action before Collapse', () => {
    const { container } = mountSidebar({
      footer: {
        items: ['settings', 'collapse'],
        render: () => <span data-testid="home-extra" />,
        renderRail: () => <button data-testid="rail-extra">Environment</button>,
      },
    });
    const footer = container.querySelector('[data-web-shell-rail-footer]')!;
    const home = '[data-testid="home-extra"]';
    const rail = '[data-testid="rail-extra"]';
    expect(container.querySelectorAll(home)).toHaveLength(1);
    expect(footer.querySelector(home)).toBeNull();
    expect(footer.querySelector('[data-web-shell-rail-action] button')).toBe(
      container.querySelector(rail),
    );
    expect(container.querySelectorAll(rail)).toHaveLength(1);
    const buttons = footer.querySelectorAll('button');
    expect(buttons[buttons.length - 2]).toBe(container.querySelector(rail));
    expect(
      buttons[buttons.length - 1].matches('[data-web-shell-sidebar-collapse]'),
    ).toBe(true);
  });

  it('uses the rail action in single layout only when render is absent', () => {
    const renderRail = vi.fn(() => (
      <button data-testid="fallback">Environment</button>
    ));
    const single = (render?: () => React.ReactNode) =>
      mountSidebar({
        layout: 'single',
        footer: { items: [], render, renderRail },
      }).container;
    expect(single(() => <button>Account</button>).textContent).toContain(
      'Account',
    );
    single(() => null);
    expect(renderRail).not.toHaveBeenCalled();
    expect(single().querySelectorAll('[data-testid="fallback"]')).toHaveLength(
      1,
    );
  });

  it('reserves exactly one 40px action and 6px gap before moving entries to More', () => {
    const height = vi.spyOn(Element.prototype, 'clientHeight', 'get');
    try {
      const visible = (pixels: number, populated: boolean) => {
        height.mockImplementation(function (this: Element) {
          return this.hasAttribute('data-web-shell-navigation-rail')
            ? pixels
            : 0;
        });
        const { container } = mountSidebar({
          primaryNav: {
            items: ['newTask'],
            customItems: ['A', 'B', 'C'].map((id) => ({
              id,
              label: id,
              icon: <span />,
            })),
          },
          footer: {
            items: ['collapse'],
            renderRail: () => (populated ? <button>Environment</button> : null),
          },
        });
        return container.querySelectorAll(
          '[data-web-shell-navigation-rail] [data-web-shell-sidebar-custom-item]',
        ).length;
      };
      // 20 padding + 46 Home + 132 entries + 16 section gap + 86 footer.
      expect(visible(300, true)).toBe(3);
      expect(visible(299, true)).toBe(1); // More itself costs another 46px.
      expect(visible(254, false)).toBe(3);
    } finally {
      height.mockRestore();
    }
  });

  it('promotes Settings above More in the rail footer, supports onOpenSettings override, and omits More when no other footer or overflow items exist', () => {
    const onCustomSettings = vi.fn();
    const onOpenSettings = vi.fn();
    const { container } = mountSidebar({
      onOpenSettings,
      primaryNav: {
        items: ['newTask'],
        customItems: [{ id: 'extensions', label: 'Suites', icon: <span /> }],
      },
      footer: {
        items: ['settings', 'collapse'],
        onOpenSettings: onCustomSettings,
      },
    });

    const settingsBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-settings]',
    )!;
    expect(settingsBtn).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();

    act(() => {
      settingsBtn.click();
    });
    expect(onCustomSettings).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).not.toHaveBeenCalled();
  });

  it('folds overflowing custom rail items into the bottom More menu and highlights More when an overflowed item is active', () => {
    const onSelectCustomItem = vi.fn();
    const customItems = [
      {
        id: 'extensions',
        label: 'Suites',
        icon: <span />,
        renderContent: () => <div />,
      },
      {
        id: 'skills',
        label: 'Skills',
        icon: <span />,
        renderContent: () => <div />,
      },
      {
        id: 'mcp',
        label: 'Connectors',
        icon: <span />,
        renderContent: () => <div />,
      },
      {
        id: 'knowledge',
        label: 'Knowledge',
        icon: <span />,
        renderContent: () => <div />,
      },
      {
        id: 'rules',
        label: 'Rules',
        icon: <span />,
        renderContent: () => <div />,
      },
      {
        id: 'artifacts',
        label: 'Artifacts',
        icon: <span />,
        renderContent: () => <div />,
      },
    ];
    let mockedRailHeight = 350;
    const originalClientHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'clientHeight',
    );
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return this.hasAttribute?.('data-web-shell-navigation-rail')
          ? mockedRailHeight
          : 0;
      },
    });
    try {
      const { container } = mountSidebar({
        activePage: 'custom:artifacts',
        onSelectCustomItem,
        primaryNav: {
          items: ['newTask'],
          customItems,
        },
        footer: {
          items: ['settings', 'collapse'],
        },
      });

      const rail = container.querySelector('[data-web-shell-navigation-rail]')!;
      const visibleCustom = rail.querySelectorAll(
        '[data-web-shell-sidebar-custom-item]',
      );
      // clientHeight=350, fallback paddingY=20 => railHeight=330,
      // availWithMore = 330 - 40 - (86 + 16) - 6 - 46 = 136 => floor((136 + 6) / 46) = 3.
      expect(visibleCustom.length).toBe(3);

      const moreTrigger = rail.querySelector<HTMLButtonElement>(
        '[data-web-shell-rail-more-trigger]',
      )!;
      expect(moreTrigger).not.toBeNull();
      expect(moreTrigger.getAttribute('aria-current')).toBe('page');

      act(() => {
        moreTrigger.click();
      });
      const overflowList = document.querySelector(
        '[data-web-shell-rail-overflow-nav]',
      )!;
      expect(overflowList).not.toBeNull();
      const artifactsBtn = overflowList.querySelector<HTMLButtonElement>(
        '[data-web-shell-sidebar-custom-item="artifacts"]',
      )!;
      expect(artifactsBtn).not.toBeNull();
      expect(artifactsBtn.getAttribute('aria-current')).toBe('page');

      act(() => {
        artifactsBtn.click();
      });
      expect(onSelectCustomItem).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'artifacts' }),
      );

      // Height sensitivity check for `- paddingY`: at clientHeight=335,
      // subtracting paddingY=20 gives availWithMore=121 => floor(127/46)=2,
      // whereas omitting paddingY would yield availWithMore=141 => floor(147/46)=3.
      mockedRailHeight = 335;
      const narrower = mountSidebar({
        activePage: 'custom:artifacts',
        onSelectCustomItem,
        primaryNav: {
          items: ['newTask'],
          customItems,
        },
        footer: {
          items: ['settings', 'collapse'],
        },
      });
      expect(
        narrower.container.querySelectorAll(
          '[data-web-shell-navigation-rail] [data-web-shell-sidebar-custom-item]',
        ).length,
      ).toBe(2);

      // With footer={false} and no overflow, omit the rail footer wrapper so no
      // empty flex item spends the 16px section gap.
      mockedRailHeight = 600;
      const noFooter = mountSidebar({
        activePage: 'home',
        onSelectCustomItem,
        primaryNav: {
          items: ['newTask'],
          customItems,
        },
        footer: false,
      });
      expect(
        noFooter.container.querySelector('[data-web-shell-rail-footer]'),
      ).toBeNull();
      expect(
        noFooter.container.querySelectorAll(
          '[data-web-shell-navigation-rail] [data-web-shell-sidebar-custom-item]',
        ).length,
      ).toBe(customItems.length);
    } finally {
      if (originalClientHeight) {
        Object.defineProperty(
          HTMLElement.prototype,
          'clientHeight',
          originalClientHeight,
        );
      } else {
        delete (HTMLElement.prototype as { clientHeight?: number })
          .clientHeight;
      }
    }
  });
});
