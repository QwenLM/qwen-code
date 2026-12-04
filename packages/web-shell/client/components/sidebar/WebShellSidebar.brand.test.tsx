// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { WebShellBrand } from '../../brandContext';
import {
  DAEMON_APPROVAL_MODES,
  clickSidebarElement,
  createSidebarMocks,
  installSidebarDomShims,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const catalogOptions = vi.hoisted(() => vi.fn());
const catalogRefresh = vi.hoisted(() => vi.fn());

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
  }) => {
    catalogOptions(options);
    return sidebarSessionPage(mocks, options);
  },
  useSessionCatalogController: () => ({
    refreshQueries: mocks.refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: catalogRefresh,
    renamed: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: () => staticSidebarSessionCatalogQuery(),
  useSessionCatalogQueries: mocks.useSessionCatalogQueries,
}));

const { I18nProvider } = await import('../../i18n');
const { BrandProvider } = await import('../../brandContext');
const { WebShellSidebar, DEFAULT_PRIMARY_NAV_ITEMS } = await import(
  './WebShellSidebar'
);

installSidebarDomShims();

let root: Root;
let container: HTMLDivElement;

function renderSidebar(
  brand?: WebShellBrand,
  branding?: false | { render?: () => ReactNode },
  sessionProps?: Pick<
    ComponentProps<typeof WebShellSidebar>,
    | 'sessionContent'
    | 'sessionHeader'
    | 'onNewSession'
    | 'onOpenArtifacts'
    | 'primaryNav'
    | 'hideProjectHeader'
    | 'collapsed'
    | 'theme'
  >,
) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <BrandProvider value={brand ?? {}}>
          <WebShellSidebar
            collapsed={false}
            onCollapsedChange={() => {}}
            onOpenSettings={() => {}}
            onOpenDaemonStatus={() => {}}
            onOpenScheduledTasks={() => {}}
            onOpenWorkflows={() => {}}
            onOpenGoals={() => {}}
            onOpenSessions={() => {}}
            onOpenSplitView={() => {}}
            onNewSession={() => false}
            onLoadSession={vi.fn()}
            onError={() => {}}
            theme="dark"
            onThemeChange={() => {}}
            footer={{ items: ['version'] }}
            branding={branding}
            {...sessionProps}
          />
        </BrandProvider>
      </I18nProvider>,
    );
  });
}

function brandLogoImage(): HTMLImageElement | null {
  return container.querySelector('img[src^="data:image/svg+xml,"]');
}

/** The built-in inline mark — the one every unconfigured deployment sees. */
function builtInMark(): Element | null {
  return container.querySelector('svg[data-testid="meduza-brand-mark"]');
}

function normalizedSvgAttributes(
  element: Element | null | undefined,
): Array<[string, string]> | undefined {
  if (!element) return undefined;
  return Array.from(
    element.attributes,
    ({ name, value }) => [name, value] as [string, string],
  ).sort(([a], [b]) => a.localeCompare(b));
}

function expectMeduzaMark(color: string): void {
  const mark = builtInMark();
  expect(mark?.parentElement?.children).toHaveLength(1);
  expect(mark?.namespaceURI).toBe('http://www.w3.org/2000/svg');
  expect(normalizedSvgAttributes(mark)).toEqual([
    ['aria-hidden', 'true'],
    ['data-testid', 'meduza-brand-mark'],
    ['viewBox', '0 0 24 24'],
  ]);
  const path = mark?.querySelector('path');
  expect(path?.getAttribute('d')).toBe(
    'M4 10.8a8 8 0 0 1 16 0v1H4v-1Zm2.5 3v2.7c0 1.3.7 2.2 1.6 2.2s1.5-.8 1.5-2v-2.2m2.4-.5v4.5m2.4-4.5v2.2c0 1.2.6 2 1.5 2s1.6-.9 1.6-2.2v-2.7',
  );
  expect(path?.getAttribute('fill')).toBe(color);
  expect(path?.getAttribute('stroke')).toBe(color);
}

function expectCompactDarkMark(): void {
  expectMeduzaMark('#54deca');
}

function expectOriginalLightMark(): void {
  expectMeduzaMark('#087c72');
}

beforeEach(() => {
  catalogOptions.mockClear();
  catalogRefresh.mockClear();
  mocks.connection.capabilities = {
    qwenCodeVersion: '1.2.3',
    features: [],
  };
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

describe('sidebar brand', () => {
  it('uses external history without loading or invalidating daemon catalogs, and restores local catalogs when removed', async () => {
    const onNewSession = vi.fn(() => true);
    renderSidebar(undefined, undefined, {
      sessionHeader: <div data-testid="session-modes">Local / Managed</div>,
      sessionContent: (
        <nav aria-label="Managed sessions">Managed history navigation</nav>
      ),
      onNewSession,
    });
    expect(
      container.querySelector('nav[aria-label="Managed sessions"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="session-modes"]'),
    ).not.toBeNull();
    expect(
      catalogOptions.mock.calls.every(
        ([options]) => options.enabled === false && options.autoLoad === false,
      ),
    ).toBe(true);
    const create = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New session"]',
    );
    expect(create).not.toBeNull();
    await act(async () => {
      create!.click();
      await Promise.resolve();
    });
    expect(onNewSession).toHaveBeenCalledOnce();
    expect(catalogRefresh).not.toHaveBeenCalled();
    catalogOptions.mockClear();
    renderSidebar(undefined, undefined, {
      sessionHeader: <div data-testid="session-modes">Local / Managed</div>,
    });
    expect(
      container.querySelector('nav[aria-label="Managed sessions"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="session-modes"]'),
    ).not.toBeNull();
    expect(
      catalogOptions.mock.calls.some(
        ([options]) => options.enabled === true && options.autoLoad === true,
      ),
    ).toBe(true);
  });

  it.each([undefined, false] as const)(
    'places display options in the workspace header with branding=%s',
    async (branding) => {
      mocks.connection.capabilities = {
        qwenCodeVersion: '1.2.3',
        features: ['session_last_user_prompt_sort'],
      };
      renderSidebar(undefined, branding);

      if (branding === false) {
        expect(container.textContent).not.toContain('Meduza Coder');
      }
      const sort = container.querySelector<HTMLElement>(
        'button[aria-label="Display options"]',
      );
      expect(sort).not.toBeNull();
      const select = container.querySelector<HTMLElement>(
        'button[aria-label="Select sessions"]',
      );
      expect(select).not.toBeNull();
      expect(
        sort!.parentElement!.querySelector(
          'button[aria-label="Collapse all workspaces"]',
        ),
      ).not.toBeNull();
      expect(sort!.closest('[class*="newTaskNav"]')).toBeNull();
      expect(select!.parentElement!.parentElement).toBe(
        container.querySelector('button[aria-label="New session"]')!
          .parentElement,
      );
      expect(
        container.querySelectorAll('button[aria-label="Display options"]'),
      ).toHaveLength(1);
      expect(
        container.querySelector('[data-testid="manage-workspaces"]'),
      ).toBeNull();
      await act(async () => clickSidebarElement(sort!, true));
      const sortBy = Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((item) => item.textContent?.startsWith('Sort by'));
      expect(sortBy).toBeDefined();
      await act(async () => {
        sortBy!.focus();
        sortBy!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
        );
      });
      const choice = Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
      ).find((item) => item.textContent === 'Last question');
      expect(choice).toBeDefined();
      await act(async () => clickSidebarElement(choice!));
      expect(
        catalogOptions.mock.calls.some(
          ([options]) => options.sortBy === 'lastUserPromptAt',
        ),
      ).toBe(true);
    },
  );

  it.each([
    { branding: undefined, hideProjectHeader: false },
    { branding: false, hideProjectHeader: false },
    { branding: undefined, hideProjectHeader: true },
    { branding: false, hideProjectHeader: true },
  ] as const)(
    'keeps sorting visible without newTask: %j',
    ({ branding, hideProjectHeader }) => {
      mocks.connection.capabilities = {
        qwenCodeVersion: '1.2.3',
        features: ['session_last_user_prompt_sort'],
      };
      renderSidebar(undefined, branding, {
        primaryNav: { items: [] },
        hideProjectHeader,
      });

      expect(
        container.querySelector('button[aria-label="Select sessions"]'),
      ).toBeNull();
      const sorts = container.querySelectorAll(
        'button[aria-label="Display options"]',
      );
      expect(sorts).toHaveLength(1);
      expect(
        sorts[0].parentElement!.parentElement!.querySelector(
          'button[aria-label="New session"]',
        ),
      ).toBeNull();
      if (hideProjectHeader) {
        expect(
          sorts[0].parentElement!.querySelector(
            'button[aria-label="Collapse all workspaces"]',
          ),
        ).toBeNull();
      } else {
        expect(
          sorts[0].parentElement!.querySelector(
            'button[aria-label="Collapse all workspaces"]',
          ),
        ).not.toBeNull();
      }
    },
  );

  it('omits the local sort control when the host provides session content', () => {
    mocks.connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_last_user_prompt_sort'],
    };
    renderSidebar(undefined, undefined, {
      sessionContent: (
        <nav aria-label="Managed sessions">Managed history navigation</nav>
      ),
    });

    expect(
      container.querySelector('button[aria-label="Display options"]'),
    ).toBeNull();
  });

  it('keeps sorting reachable in the collapsed session popover', async () => {
    mocks.connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['session_last_user_prompt_sort'],
    };
    renderSidebar(undefined, undefined, { collapsed: true });
    const trigger = container.querySelector<HTMLElement>(
      '[data-web-shell-collapsed-session-trigger]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => clickSidebarElement(trigger!));
    const sorts = document.querySelectorAll<HTMLElement>(
      'button[aria-label="Display options"]',
    );
    expect(sorts).toHaveLength(1);
    expect(
      sorts[0].parentElement!.querySelector(
        'button[aria-label="Collapse all workspaces"]',
      ),
    ).not.toBeNull();
    await act(async () => clickSidebarElement(sorts[0], true));
    const sortBy = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.startsWith('Sort by'));
    expect(sortBy).toBeDefined();
    await act(async () => {
      sortBy!.focus();
      sortBy!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(document.querySelectorAll('[role="menuitemradio"]')).toHaveLength(2);
    const option = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((item) => item.textContent === 'Last question');
    expect(option).toBeDefined();
    await act(async () => clickSidebarElement(option!));
    expect(
      catalogOptions.mock.calls.some(
        ([options]) => options.sortBy === 'lastUserPromptAt',
      ),
    ).toBe(true);
  });

  it('renders the built-in name and inline mark when no brand is configured', () => {
    renderSidebar();

    expect(container.textContent).toContain('Meduza Coder');
    expect(brandLogoImage()).toBeNull();
    // The positive half of "default unchanged": the built-in mark is actually
    // there, not merely that no img is present (an empty 28px box passes that).
    expect(builtInMark()).not.toBeNull();
  });

  it('uses the compact dark-theme artwork with theme-aware color', () => {
    renderSidebar();

    expectCompactDarkMark();
  });

  it('uses the Meduza accent in the light theme', () => {
    renderSidebar(undefined, undefined, { theme: 'light' });

    expectOriginalLightMark();
  });

  // Decode fallback shares the entire failure contract across themes.
  // Only the expected artwork differs.
  it.each([
    { theme: 'dark', expectMark: expectCompactDarkMark },
    { theme: 'light', expectMark: expectOriginalLightMark },
  ] as const)(
    'falls back after a logo decode failure in $theme',
    ({ theme, expectMark }) => {
      renderSidebar({ logoDataUri: 'data:image/svg+xml,NOT-SVG' }, undefined, {
        theme,
      });

      const image = brandLogoImage();
      expect(image).not.toBeNull();
      expect(builtInMark()).toBeNull();

      // The warning is the only signal for a daemon-approved but broken logo.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        act(() => {
          image!.dispatchEvent(new Event('error'));
        });

        expect(brandLogoImage()).toBeNull();
        expectMark();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenNthCalledWith(
          1,
          '[web-shell] brand logo could not be rendered; falling back to the built-in mark',
        );
      } finally {
        warn.mockRestore();
      }
    },
  );

  it('renders the configured name', () => {
    renderSidebar({ name: 'QiuQiu Code' });

    expect(container.textContent).toContain('QiuQiu Code');
    expect(container.textContent).not.toContain('Meduza Coder');
  });

  it('treats an empty name as unset rather than blanking the brand row', () => {
    // The version tooltip is rendered above the 344px compact breakpoint.
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '360');
    // `""` means "use the built-in name" on the settings surface, so a host
    // that builds its prop the same way must not get an empty sidebar row and
    // a version tooltip reading " v1.2.3".
    renderSidebar({ name: '' });

    expect(container.textContent).toContain('Meduza Coder');
    expect(
      container.querySelector('[title="Meduza Coder v1.2.3"]'),
    ).not.toBeNull();
  });

  it('names the version tooltip after the brand', () => {
    // The version tooltip is rendered above the 344px compact breakpoint.
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '360');
    renderSidebar({ name: 'QiuQiu Code' });

    expect(
      container.querySelector('[title="QiuQiu Code v1.2.3"]'),
    ).not.toBeNull();
  });

  it('renders a configured logo as an image, never as injected markup', () => {
    // The daemon does not sanitize the SVG it read, so this is the invariant
    // that keeps a hostile logo file inert: the payload may only ever reach the
    // DOM as an img src. If a future change inlines it, this test must fail.
    // The spy installs BEFORE the render on purpose: the fallback warning
    // must fire only on a real decode failure, so a logo that renders must
    // never produce it — not even during mount.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const hostile =
        'data:image/svg+xml,' +
        encodeURIComponent(
          '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        );

      renderSidebar({ name: 'QiuQiu Code', logoDataUri: hostile });

      expect(brandLogoImage()?.getAttribute('src')).toBe(hostile);
      expect(builtInMark()).toBeNull();
      expect(container.querySelectorAll('script')).toHaveLength(0);
      expect(container.innerHTML).not.toContain('alert(1)</script>');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('gives a replacement logo a fresh mount after a decode failure', () => {
    // The host-prop path goes URI A → URI B with no intermediate undefined.
    // Without `key={brand.logoDataUri}` remounting the image, A's failed
    // state would stick and B — a perfectly good logo — would render the
    // built-in mark instead: the leak the key exists to prevent.
    renderSidebar({ logoDataUri: 'data:image/svg+xml,BROKEN' });
    act(() => {
      brandLogoImage()!.dispatchEvent(new Event('error'));
    });
    expect(builtInMark()).not.toBeNull();

    renderSidebar({ logoDataUri: 'data:image/svg+xml,GOOD' });

    expect(brandLogoImage()?.getAttribute('src')).toBe(
      'data:image/svg+xml,GOOD',
    );
    expect(builtInMark()).toBeNull();
  });

  it('renders a host-provided logo node in place of the built-in mark', () => {
    renderSidebar({ logo: <span data-testid="host-logo" /> });

    expect(container.querySelector('[data-testid="host-logo"]')).not.toBeNull();
    // "In place of", not "alongside": the built-in mark must not render beside
    // a replacement — that is the one leak a white-label feature exists to stop.
    expect(builtInMark()).toBeNull();
  });

  it('falls back when the host logo node is falsy', () => {
    // The common host idiom `logo: hasCustomLogo && <Logo />` yields `false` —
    // a legal ReactNode that renders nothing. It must mean "no logo", matching
    // the empty-name rule, or the row would blank.
    renderSidebar({ logo: false });

    expect(builtInMark()).not.toBeNull();
  });

  it('still lets the branding render override replace the whole row', () => {
    renderSidebar(
      { name: 'QiuQiu Code' },
      { render: () => <span data-testid="custom-brand">Custom</span> },
    );

    expect(
      container.querySelector('[data-testid="custom-brand"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('QiuQiu Code');
  });

  it('includes artifacts in DEFAULT_PRIMARY_NAV_ITEMS and hides the nav entry when onOpenArtifacts is omitted', () => {
    expect(DEFAULT_PRIMARY_NAV_ITEMS).toContain('artifacts');

    renderSidebar(undefined, undefined, {});
    expect(
      container.querySelector('[data-testid="sidebar-artifacts-nav"]'),
    ).toBeNull();

    const onOpenArtifacts = vi.fn();
    renderSidebar(undefined, undefined, { onOpenArtifacts });
    const navBtn = container.querySelector(
      '[data-testid="sidebar-artifacts-nav"]',
    );
    expect(navBtn).not.toBeNull();
    expect(navBtn?.textContent).toContain('Artifacts');
    clickSidebarElement(navBtn);
    expect(onOpenArtifacts).toHaveBeenCalledOnce();
  });
});
