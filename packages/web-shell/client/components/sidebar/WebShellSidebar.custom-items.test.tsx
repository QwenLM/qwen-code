// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DAEMON_APPROVAL_MODES,
  clickSidebarElement,
  createSidebarMocks,
  flushSidebar,
  installSidebarDomShims,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  connectionCapabilities: { qwenCodeVersion: '1.2.3', features: [] },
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
  useWebShellSessions: (options?: {
    enabled?: boolean;
    autoLoad?: boolean;
    archiveState?: string;
    group?: string;
  }) => sidebarSessionPage(mocks, options),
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
const { BrandProvider } = await import('../../brandContext');
const { WebShellSidebar, toCustomSidebarPageKey } = await import(
  './WebShellSidebar'
);

installSidebarDomShims();

let root: Root;
let container: HTMLDivElement;

function renderSidebar(
  props?: Partial<ComponentProps<typeof WebShellSidebar>>,
) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <BrandProvider value={{}}>
          <WebShellSidebar
            collapsed={false}
            layout="rail"
            onCollapsedChange={() => {}}
            onOpenSettings={() => {}}
            onOpenPlugins={() => {}}
            onOpenChannels={() => {}}
            onOpenDaemonStatus={() => {}}
            onOpenScheduledTasks={() => {}}
            onOpenWorkflows={() => {}}
            onOpenGoals={() => {}}
            onOpenSessions={() => {}}
            onOpenSplitView={() => {}}
            onLeaveCurrentStandaloneForDelete={async () => false}
            onNewSession={() => false}
            onLoadSession={vi.fn()}
            onError={() => {}}
            theme="dark"
            onThemeChange={() => {}}
            footer={{ items: ['collapse'] }}
            {...props}
          />
        </BrandProvider>
      </I18nProvider>,
    );
  });
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  document
    .querySelectorAll('[data-web-shell-sidebar-more], [role="tooltip"]')
    .forEach((node) => node.remove());
});

describe('WebShellSidebar custom items', () => {
  it('uses the default footer when the host passes null', async () => {
    renderSidebar({ footer: null as unknown as undefined, layout: 'single' });
    await flushSidebar();
    expect(
      container.querySelector(
        '[data-web-shell-sidebar-footer] button[aria-label="Settings"]',
      ),
    ).not.toBeNull();
  });

  it('renders primaryNav.customItems in rail layout with tooltip, active state, disabled state, and deduplicated ids', async () => {
    const onSelectCustomItem = vi.fn();
    const onPrimaryClick = vi.fn();
    const onDisabledClick = vi.fn();
    const biItem = {
      id: ' bi ',
      label: 'BI Workbench',
      icon: <span data-testid="bi-icon">B</span>,
      renderContent: () => <div>bi</div>,
      onClick: onPrimaryClick,
    };
    const disabledItem = {
      id: 'ops',
      label: 'Ops Console',
      icon: <span data-testid="ops-icon">O</span>,
      onClick: onDisabledClick,
      disabled: true,
    };

    renderSidebar({
      activePage: toCustomSidebarPageKey('bi'),
      onSelectCustomItem,
      primaryNav: {
        items: ['newTask', 'plugins'],
        customItems: [
          { id: '   ', label: 'Blank', icon: <span>?</span> },
          biItem,
          { id: 'bi', label: 'Duplicate BI', icon: <span>D</span> },
          disabledItem,
        ],
      },
    });
    await flushSidebar();

    const rail = container.querySelector('[data-web-shell-navigation-rail]');
    expect(rail).not.toBeNull();
    expect(
      container.querySelectorAll('[data-web-shell-sidebar-custom-item]'),
    ).toHaveLength(2);

    const biButton = rail?.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-custom-item="bi"]',
    );
    expect(biButton).not.toBeNull();
    expect(biButton?.getAttribute('aria-label')).toBe('BI Workbench');
    expect(biButton?.hasAttribute('title')).toBe(false);
    expect(biButton?.getAttribute('aria-current')).toBe('page');
    expect(biButton?.querySelector('[data-testid="bi-icon"]')).not.toBeNull();

    // Hovering in rail mode triggers the shared Radix tooltip from aria-label.
    // The harness aliases PointerEvent to MouseEvent, so set pointerType explicitly.
    const hover = new PointerEvent('pointerover', { bubbles: true });
    Object.defineProperty(hover, 'pointerType', { value: 'mouse' });
    act(() => {
      biButton!.dispatchEvent(hover);
    });
    await flushSidebar();
    const tooltip = document.body.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toBe('BI Workbench');

    act(() => {
      clickSidebarElement(biButton!);
    });
    expect(onSelectCustomItem).toHaveBeenCalledTimes(1);
    expect(onSelectCustomItem).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'bi', label: 'BI Workbench' }),
    );

    const opsButton = rail?.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-custom-item="ops"]',
    );
    expect(opsButton?.disabled).toBe(true);
    act(() => {
      clickSidebarElement(opsButton!);
    });
    expect(onSelectCustomItem).toHaveBeenCalledTimes(1);
    expect(onDisabledClick).not.toHaveBeenCalled();
  });

  it('shows the rail More menu for footer.customItems even when footer.items only has collapse, and closes on selection', async () => {
    const onSelectCustomItem = vi.fn();
    const actionClick = vi.fn();

    renderSidebar({
      activePage: toCustomSidebarPageKey('bi-report'),
      onSelectCustomItem,
      primaryNav: {
        items: ['newTask', 'plugins'],
        customItems: [{ id: 'shared', label: 'Primary', icon: <span>P</span> }],
      },
      footer: {
        items: ['collapse'],
        customItems: [
          { id: ' shared ', label: 'Footer', icon: <span>F</span> },
          {
            id: 'bi-report',
            label: 'BI Reports',
            icon: <span data-testid="report-icon">R</span>,
            renderContent: () => <div>reports</div>,
          },
          {
            id: 'external-docs',
            label: 'Docs',
            icon: <span data-testid="docs-icon">D</span>,
            onClick: actionClick,
            active: true,
          },
        ],
      },
    });
    await flushSidebar();

    const moreTrigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-footer] button[aria-label="More"]',
    );
    expect(moreTrigger).not.toBeNull();

    act(() => {
      clickSidebarElement(moreTrigger!);
    });
    await flushSidebar();

    const moreMenu = document.body.querySelector(
      '[data-web-shell-sidebar-more]',
    );
    expect(moreMenu).not.toBeNull();
    expect(
      document.querySelectorAll(
        '[data-web-shell-sidebar-custom-item="shared"]',
      ),
    ).toHaveLength(1);
    expect(
      moreMenu?.querySelector('[data-web-shell-sidebar-custom-item="shared"]'),
    ).toBeNull();

    const reportButton = moreMenu?.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-custom-item="bi-report"]',
    );
    const docsButton = moreMenu?.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-custom-item="external-docs"]',
    );
    expect(reportButton?.textContent).toContain('BI Reports');
    expect(reportButton?.getAttribute('aria-current')).toBe('page');
    expect(docsButton?.getAttribute('aria-current')).toBe('page');

    act(() => {
      clickSidebarElement(reportButton!);
    });
    await flushSidebar();

    expect(onSelectCustomItem).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'bi-report' }),
    );
    expect(
      document.body.querySelector('[data-web-shell-sidebar-more]'),
    ).toBeNull();
  });

  it('keeps More closed when the only footer action is removed and restored', async () => {
    const customItems = [
      { id: 'reports', label: 'Reports', icon: <span>R</span> },
    ];
    const moreTrigger = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-web-shell-rail-footer] button[aria-label="More"]',
      );
    const moreMenu = () =>
      document.body.querySelector('[data-web-shell-sidebar-more]');
    renderSidebar({ footer: { items: ['collapse'], customItems } });
    await flushSidebar();
    act(() => {
      clickSidebarElement(moreTrigger()!);
    });
    await flushSidebar();
    expect(moreMenu()).not.toBeNull();

    renderSidebar({ footer: { items: ['collapse'] } });
    await flushSidebar();
    expect(moreTrigger()).toBeNull();

    renderSidebar({ footer: { items: ['collapse'], customItems } });
    await flushSidebar();
    expect(moreTrigger()).not.toBeNull();
    expect(moreMenu()).toBeNull();
  });

  it('renders footer.customItems inline in single-column layout without a rail or More menu', async () => {
    const onActionClick = vi.fn();

    renderSidebar({
      layout: 'single',
      primaryNav: { items: ['newTask'] },
      footer: {
        items: ['collapse'],
        customItems: [
          {
            id: 'action-item',
            label: 'Quick Action',
            icon: <span data-testid="action-icon">A</span>,
            onClick: onActionClick,
            active: true,
          },
        ],
      },
    });
    await flushSidebar();

    expect(
      container.querySelector('[data-web-shell-navigation-rail]'),
    ).toBeNull();
    expect(
      document.body.querySelector('[data-web-shell-sidebar-more]'),
    ).toBeNull();

    const footer = container.querySelector('[data-web-shell-sidebar-footer]');
    const button = footer?.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-custom-item="action-item"]',
    );
    expect(button).not.toBeNull();
    expect(button?.getAttribute('title')).toBe('Quick Action');
    expect(button?.getAttribute('aria-label')).toBe('Quick Action');
    expect(button?.getAttribute('aria-current')).toBe('page');

    act(() => {
      clickSidebarElement(button!);
    });
    expect(onActionClick).toHaveBeenCalledTimes(1);
  });
});
