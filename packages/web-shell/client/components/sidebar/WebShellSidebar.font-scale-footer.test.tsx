// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
  installSidebarDomShims,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import { FONT_SCALE_STORAGE_KEY } from '../../typography/font-scale';
import { FontScaleProvider } from '../../typography/font-scale-context';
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
    onLeaveCurrentStandaloneForDelete: async () => false,
    onLoadSession: vi.fn(),
    onError: vi.fn(),
    theme: 'dark',
    onThemeChange: vi.fn(),
    ...overrides,
  };
  act(() => {
    root.render(
      <I18nProvider language="en">
        <FontScaleProvider standalone>
          <WebShellSidebar {...props} />
        </FontScaleProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return { container, props };
}

beforeEach(() => {
  window.localStorage.removeItem(FONT_SCALE_STORAGE_KEY);
});

afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  window.localStorage.removeItem(FONT_SCALE_STORAGE_KEY);
});

describe('WebShellSidebar rail font-scale placement', () => {
  it('places font-size controls inside the rail More menu instead of pinning them below the session list', () => {
    const { container } = mountSidebar();
    const aside = container.querySelector('aside')!;

    expect(aside.querySelector(`.${styles.homeFooter}`)).toBeNull();
    expect(
      aside.querySelector('[data-web-shell-font-scale-switcher]'),
    ).toBeNull();

    const moreTrigger = aside.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    )!;
    expect(moreTrigger).not.toBeNull();
    act(() => {
      moreTrigger.click();
    });

    const moreMenu = document.querySelector('[data-web-shell-sidebar-more]')!;
    expect(moreMenu).not.toBeNull();
    const switcher = moreMenu.querySelector(
      '[data-web-shell-font-scale-switcher="full"]',
    )!;
    expect(switcher).not.toBeNull();
    expect(switcher.textContent).toContain('Text size');
    const themeButton = moreMenu.querySelector(
      'button[aria-label="Switch to light theme"]',
    );
    expect(themeButton).not.toBeNull();
    expect(themeButton?.parentElement).toBe(switcher.parentElement);

    const increase = switcher.querySelector<HTMLButtonElement>(
      '[data-web-shell-font-scale-increase]',
    )!;
    const value = switcher.querySelector('[data-web-shell-font-scale-value]')!;
    expect(value.textContent).toBe('100%');

    act(() => {
      increase.click();
    });
    expect(value.textContent).toBe('115%');
    expect(window.localStorage.getItem(FONT_SCALE_STORAGE_KEY)).toBe('large');
    expect(
      document.querySelector('[data-web-shell-sidebar-more]'),
    ).not.toBeNull();

    const daemonButton = moreMenu.querySelector(
      'button[aria-label="Daemon Status"]',
    )!;
    const version = moreMenu.querySelector(`.${styles.version}`)!;
    expect(daemonButton).not.toBeNull();
    expect(
      daemonButton.compareDocumentPosition(switcher) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      switcher.compareDocumentPosition(version) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('marks the rail More trigger active when a footer view inside More is active', () => {
    const { container } = mountSidebar({
      activePage: 'status',
    });
    const moreTrigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    )!;
    expect(moreTrigger.getAttribute('aria-current')).toBe('page');
  });

  it('marks the rail More trigger active when Session Overview is active', () => {
    const { container } = mountSidebar({
      activePage: 'sessions',
      canOpenSessionsOverview: true,
    });
    const moreTrigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    )!;
    expect(moreTrigger.getAttribute('aria-current')).toBe('page');
  });

  it('keeps custom footer.render in homeFooter while keeping font-scale inside the rail More menu', () => {
    const { container } = mountSidebar({
      footer: {
        items: ['settings', 'fontScale', 'collapse'],
        render: () => <div data-testid="host-footer">Host footer</div>,
      },
    });
    const homeFooter = container.querySelector(`.${styles.homeFooter}`)!;
    expect(homeFooter).not.toBeNull();
    expect(
      homeFooter.querySelector('[data-testid="host-footer"]'),
    ).not.toBeNull();
    expect(
      homeFooter.querySelector('[data-web-shell-font-scale-switcher]'),
    ).toBeNull();

    const moreTrigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    )!;
    act(() => {
      moreTrigger.click();
    });
    const moreMenu = document.querySelector('[data-web-shell-sidebar-more]')!;
    expect(
      moreMenu.querySelector('[data-web-shell-font-scale-switcher="full"]'),
    ).not.toBeNull();
  });

  it('omits font-size controls from the rail More menu when footer.items excludes fontScale', () => {
    const { container } = mountSidebar({
      footer: {
        items: ['settings', 'theme', 'collapse'],
      },
    });
    const moreTrigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    )!;
    act(() => {
      moreTrigger.click();
    });
    const moreMenu = document.querySelector('[data-web-shell-sidebar-more]')!;
    expect(moreMenu).not.toBeNull();
    expect(
      moreMenu.querySelector('[data-web-shell-font-scale-switcher]'),
    ).toBeNull();
  });

  it('keeps the More trigger reachable when fontScale is the only non-rail footer item', () => {
    const { container } = mountSidebar({
      footer: {
        items: ['fontScale'],
      },
    });
    const moreTrigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    )!;
    expect(moreTrigger).not.toBeNull();
    act(() => {
      moreTrigger.click();
    });
    const moreMenu = document.querySelector('[data-web-shell-sidebar-more]')!;
    expect(
      moreMenu.querySelector('[data-web-shell-font-scale-switcher="full"]'),
    ).not.toBeNull();
  });

  it('keeps the language picker reachable in rail More with minimal footer items', () => {
    const onLanguageChange = vi.fn();
    const { container } = mountSidebar({
      footer: { items: ['collapse'] },
      commandPalette: {
        languageAction: { label: 'Set UI language', change: onLanguageChange },
      },
    });
    const moreTrigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    )!;
    expect(moreTrigger).not.toBeNull();
    act(() => {
      moreTrigger.click();
    });
    const moreMenu = document.querySelector('[data-web-shell-sidebar-more]')!;
    const picker = moreMenu.querySelector<HTMLSelectElement>(
      '[data-web-shell-language-switcher] select',
    )!;
    expect(picker).not.toBeNull();
    expect(
      moreMenu.querySelector('button[aria-label^="Switch to"]'),
    ).toBeNull();
    act(() => {
      picker.value = 'ja';
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onLanguageChange).toHaveBeenCalledExactlyOnceWith('ja');
  });

  it('hides the language picker when the host disables or empties the footer', () => {
    const commandPalette = {
      languageAction: { label: 'Set UI language', change: vi.fn() },
    };
    for (const footer of [false, { items: [] as const }] as const) {
      const { container } = mountSidebar({ footer, commandPalette });
      expect(
        container.querySelector('[data-web-shell-language-switcher]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-web-shell-rail-more-trigger]'),
      ).toBeNull();
    }
  });

  it('treats a footer with only render content as non-empty', () => {
    const { container } = mountSidebar({
      footer: {
        items: [],
        render: () => <div data-testid="custom-footer" />,
      },
      commandPalette: {
        languageAction: { label: 'Set UI language', change: vi.fn() },
      },
    });
    const moreTrigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    )!;
    expect(moreTrigger).not.toBeNull();
    act(() => {
      moreTrigger.click();
    });
    const moreMenu = document.querySelector('[data-web-shell-sidebar-more]')!;
    expect(
      moreMenu.querySelector('[data-web-shell-language-switcher]'),
    ).not.toBeNull();
  });

  it('keeps single-layout footer placement unchanged', () => {
    const { container } = mountSidebar({
      layout: 'single',
      collapsed: true,
    });
    expect(
      container.querySelector(
        '[data-web-shell-sidebar-footer] [data-web-shell-font-scale-switcher="compact"]',
      ),
    ).not.toBeNull();
  });
});
