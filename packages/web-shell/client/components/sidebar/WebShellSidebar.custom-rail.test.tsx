// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
  flushSidebar,
  installSidebarDomShims,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import styles from './WebShellSidebar.module.css';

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
  return { container, props, root };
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
    const firstRailButton = rail.querySelector(`.${styles.railPrimary} button`);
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

  it('does not show More for Settings and an unsupported update action', () => {
    const { container } = mountSidebar({
      primaryNav: { items: ['newTask'] },
      footer: { items: ['settings', 'update'] },
    });
    expect(
      container.querySelector('[data-web-shell-settings-shortcut]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();
  });

  it('keeps disconnect status without a gear or a usable update', async () => {
    const { root, container, props } = mountSidebar({
      primaryNav: { items: ['newTask', 'plugins'] },
      footer: { items: ['update'] },
    });
    const render = () =>
      act(async () => {
        root.render(
          <I18nProvider language="en">
            <WebShellSidebar {...props} />
          </I18nProvider>,
        );
      });
    const footer = () =>
      container.querySelector('[data-web-shell-rail-footer]');
    await flushSidebar();
    expect(footer()).toBeNull();
    try {
      mocks.connection.status = 'disconnected';
      await render();
      expect(footer()?.textContent).toContain('Disconnected');
      expect(footer()?.querySelector('button')).toBeNull();
      expect(
        footer()?.querySelectorAll(
          '[data-web-shell-status-ring][data-level="critical"]',
        ),
      ).toHaveLength(1);
    } finally {
      mocks.connection.status = 'connected';
    }
    await render();
    expect(footer()).toBeNull();
  });

  it.each([true, false])(
    'preserves a zero host count (collapsed: %s)',
    async (collapsed) => {
      const { container } = mountSidebar({
        collapsed,
        primaryNav: { items: ['newTask', 'plugins'] },
        footer: {
          items: ['settings', 'theme'],
          slots: { primary: () => 0, railFooter: () => 0 },
        },
      });
      await flushSidebar();
      expect(
        container.querySelector('[data-web-shell-rail-more-trigger]')
          ?.textContent,
      ).toBe('0');
    },
  );

  it('uses the host Settings callback from the gear without an empty More menu', () => {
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

    expect(
      container.querySelectorAll('[data-web-shell-settings-shortcut]'),
    ).toHaveLength(1);
    expect(
      container.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-settings-shortcut]')!
        .click();
    });
    expect(onCustomSettings).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).not.toHaveBeenCalled();
  });

  it('hides Settings and More when Settings is disabled', () => {
    const { container } = mountSidebar({
      primaryNav: { items: ['newTask', 'plugins'] },
      footer: { items: ['settings', 'collapse'] },
      canOpenSettings: false,
    });
    expect(
      container.querySelectorAll('[data-web-shell-settings-shortcut]'),
    ).toHaveLength(0);
    expect(
      container.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();
  });

  it('keeps custom trigger content visible without creating More when Settings is alone', () => {
    const expanded = mountSidebar({
      activePage: 'home',
      canOpenSettings: true,
      primaryNav: { items: ['newTask', 'plugins'] },
      footer: {
        items: ['settings'],
        slots: {
          primary: () => (
            <span data-testid="settings-only-primary">Account</span>
          ),
        },
      },
    });
    expect(
      expanded.container.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();
    const primary = expanded.container.querySelector(
      '[data-testid="settings-only-primary"]',
    )!;
    expect(primary.closest(`.${styles.unifiedPrimaryTrigger}`)).not.toBeNull();
    expect(
      expanded.container.querySelectorAll('[data-web-shell-settings-shortcut]'),
    ).toHaveLength(1);

    const collapsed = mountSidebar({
      activePage: 'plugins',
      canOpenSettings: true,
      primaryNav: { items: ['newTask', 'plugins'] },
      footer: {
        items: ['settings', 'collapse'],
        slots: {
          railFooter: () => (
            <span data-testid="settings-only-rail-footer">AC</span>
          ),
        },
      },
    });
    expect(
      collapsed.container.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();
    const railFooter = collapsed.container.querySelector(
      '[data-testid="settings-only-rail-footer"]',
    )!;
    expect(railFooter.closest(`.${styles.railBrandButton}`)).not.toBeNull();
    expect(
      collapsed.container.querySelectorAll(
        '[data-web-shell-settings-shortcut]',
      ),
    ).toHaveLength(1);
  });

  it('falls back to default trigger content when a footer slot returns nothing', () => {
    for (const railFooter of [() => false, () => [], () => <></>] as const) {
      const { container } = mountSidebar({
        activePage: 'plugins',
        canOpenSettings: true,
        primaryNav: { items: ['newTask', 'plugins'] },
        footer: {
          items: ['settings', 'version'],
          slots: { railFooter },
        },
      });
      const trigger = container.querySelector(
        '[data-web-shell-rail-more-trigger]',
      )!;
      expect(trigger.querySelector('.lucide-ellipsis')).not.toBeNull();
    }
  });

  it('treats a primary slot function returning nothing as empty for compact layout', () => {
    const { container } = mountSidebar({
      primaryNav: { items: ['newTask', 'plugins'] },
      canOpenSettings: true,
      footer: { items: ['settings'], slots: { primary: () => null } },
    });
    expect(
      container.querySelector('[data-web-shell-settings-shortcut]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-unified-footer]'),
    ).toBeNull();
  });

  it('does not create More for an empty moreExtra slot', () => {
    const { container } = mountSidebar({
      canOpenSettings: true,
      primaryNav: { items: ['newTask', 'plugins'] },
      footer: {
        items: ['settings', 'update'],
        slots: { moreExtra: () => [] },
      },
    });
    expect(
      container.querySelector('[data-web-shell-settings-shortcut]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-rail-more-trigger]'),
    ).toBeNull();
  });

  it('shows More and its zero count when moreExtra is the only content', async () => {
    const { container } = mountSidebar({
      canOpenSettings: true,
      primaryNav: { items: ['newTask', 'plugins'] },
      footer: { items: ['settings'], slots: { moreExtra: () => 0 } },
    });
    await flushSidebar();
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => trigger!.click());
    expect(
      document.querySelector('[data-web-shell-more-section="extra"]')
        ?.textContent,
    ).toBe('0');
  });

  it('tracks an optional host action as the only content of More', async () => {
    let setAllowed: (value: boolean) => void;
    function HostAction() {
      const [allowed, set] = useState(false);
      setAllowed = set;
      return allowed ? (
        <button type="button" onClick={() => set(false)}>
          Dismiss
        </button>
      ) : null;
    }
    const { container } = mountSidebar({
      primaryNav: { items: ['newTask', 'plugins'] },
      canOpenSettings: true,
      footer: { items: ['settings'], slots: { moreExtra: <HostAction /> } },
    });
    const trigger = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-rail-more-trigger]',
      );
    const menu = () => document.querySelector('[data-web-shell-sidebar-more]');
    expect(trigger()).toBeNull();
    await act(async () => setAllowed(true));
    await act(async () => trigger()!.click());
    const button = menu()!.querySelector('button')!;
    expect(button.textContent).toBe('Dismiss');
    await act(async () => {
      button.focus();
      button.click();
    });
    expect(menu()).toBeNull();
    expect(trigger()).toBeNull();
    expect(document.activeElement).toBe(
      container.querySelector('[data-web-shell-settings-shortcut]'),
    );
  });

  it('keeps host input and focus when another menu item appears', async () => {
    const slots = { moreExtra: <input aria-label="Host filter" /> };
    const { container, props, root } = mountSidebar({
      primaryNav: { items: ['newTask', 'plugins'] },
      footer: { items: ['settings'], slots },
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-web-shell-rail-more-trigger]')!
        .click();
    });
    const filter = () =>
      document.querySelector<HTMLInputElement>('[aria-label="Host filter"]')!;
    const input = filter();
    input.focus();
    input.value = 'draft';
    for (const items of [['settings', 'theme'], ['settings']] as const) {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <WebShellSidebar {...props} footer={{ items, slots }} />
          </I18nProvider>,
        );
      });
      expect(filter().value).toBe('draft');
      expect(filter()).toBe(input);
      expect(document.activeElement).toBe(input);
    }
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
    let primaryHeight = 220;
    const originalClientHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'clientHeight',
    );
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return this.hasAttribute?.('data-web-shell-rail-primary')
          ? primaryHeight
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
      // Home and the overflow control leave room for three items.
      expect(visibleCustom.length).toBe(3);

      const overflowPill = rail.querySelector<HTMLButtonElement>(
        '[data-web-shell-rail-overflow-pill]',
      )!;
      expect(overflowPill).not.toBeNull();
      expect(overflowPill.textContent).toBe('+3');
      expect(overflowPill.getAttribute('aria-current')).toBe('page');

      act(() => {
        overflowPill.click();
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

      primaryHeight = 180;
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

      mocks.connection.status = 'disconnected';
      const overflowOnly = mountSidebar({
        primaryNav: { items: ['newTask'], customItems },
        footer: false,
      });
      expect(
        overflowOnly.container
          .querySelector('[data-web-shell-rail-more-trigger]')
          ?.getAttribute('aria-description'),
      ).toBe('Disconnected');

      primaryHeight = 600;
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
      mocks.connection.status = 'connected';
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

  it('keeps legacy footer input mounted while the Home column is hidden', () => {
    const { root, container, props } = mountSidebar({
      footer: { render: () => <input aria-label="Filter" /> },
    });
    const input = container.querySelector<HTMLInputElement>(
      '[aria-label="Filter"]',
    )!;
    input.value = 'draft';
    for (const collapsed of [true, false]) {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellSidebar {...props} collapsed={collapsed} />
          </I18nProvider>,
        );
      });
      expect(input.isConnected).toBe(true);
      expect(Boolean(input.closest('[hidden]'))).toBe(collapsed);
      expect(input.value).toBe('draft');
    }
  });

  it('supports all five structured footer.slots across expanded unified dock and collapsed single-icon rail', () => {
    const slots = {
      above: () => <div data-testid="slot-above">Quota</div>,
      primary: () => <span data-testid="slot-primary">Account</span>,
      actions: () => (
        <button type="button" data-testid="slot-actions">
          Help
        </button>
      ),
      railFooter: () => <span data-testid="slot-rail-footer">AC</span>,
      moreExtra: () => <div data-testid="slot-more-extra">Diagnostics</div>,
    };
    const expanded = mountSidebar({
      activePage: 'home',
      footer: {
        items: ['settings', 'collapse'],
        slots,
      },
    });
    const dock = expanded.container.querySelector(
      '[data-web-shell-unified-footer]',
    )!;
    expect(dock).not.toBeNull();
    expect(dock.querySelector('[data-testid="slot-above"]')).not.toBeNull();
    expect(dock.querySelector('[data-testid="slot-primary"]')).not.toBeNull();
    expect(dock.querySelector('[data-testid="slot-actions"]')).not.toBeNull();
    expect(
      dock.querySelectorAll('[data-web-shell-settings-shortcut]'),
    ).toHaveLength(1);

    const expandedTrigger = dock.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    )!;
    act(() => {
      expandedTrigger.click();
    });
    const expandedMenu = document.querySelector(
      '[data-web-shell-sidebar-more]',
    )!;
    expect(expandedTrigger.hasAttribute('data-has-overflow')).toBe(false);
    expect(expandedMenu.querySelector('[role="separator"]')).toBeNull();
    expect(
      Array.from(expandedMenu.querySelectorAll('button')).some(
        (button) => button.getAttribute('aria-label') === 'Settings',
      ),
    ).toBe(false);
    expect(
      expandedMenu.querySelector('[data-testid="slot-more-extra"]'),
    ).not.toBeNull();

    const collapsed = mountSidebar({
      activePage: 'plugins',
      footer: {
        items: ['collapse'],
        slots,
      },
    });
    expect(
      collapsed.container.querySelector('[data-web-shell-unified-footer]'),
    ).toBeNull();
    const railFooter = collapsed.container.querySelector(
      '[data-web-shell-rail-footer]',
    )!;
    expect(railFooter.querySelectorAll('button')).toHaveLength(1);
    expect(
      railFooter.querySelector('[data-testid="slot-rail-footer"]'),
    ).not.toBeNull();
  });
});
