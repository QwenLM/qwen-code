// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import {
  SettingsMessage,
  type SettingsMessageSettingsState,
} from './SettingsMessage';
import {
  boolSetting,
  cleanupMounted,
  makeModelManagement,
  makeState,
  mounted,
  renderPanel,
} from '../../test/settingsMessageHarness';

// The Daemon category renders LocalControlSettingsCard, which reads the
// workspace connection from context; stub it so the category can be rendered
// without a DaemonWorkspaceProvider.
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      baseUrl: 'http://127.0.0.1:8080/',
      token: 'test-token',
    }),
  };
});

vi.mock('../../browser-turn-notifications', () => ({
  useBrowserNotificationSettings: () => undefined,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => cleanupMounted());

describe('SettingsMessage mobile nav, portal combobox, URL sync, and category reorg', () => {
  it('moves review.* settings into Review and merges privacy.usageStatisticsEnabled into General without breaking presentation filters', () => {
    const descriptors: DaemonSettingDescriptor[] = [
      {
        ...boolSetting(),
        key: 'general.enableAutoUpdate',
        category: 'General',
        label: 'Enable Auto Update',
      },
      {
        ...boolSetting(),
        key: 'review.attribution.enabled',
        category: 'General',
        label: 'Review Attribution',
      },
      {
        ...boolSetting(),
        key: 'privacy.usageStatisticsEnabled',
        category: 'Privacy',
        label: 'Usage Statistics',
      },
    ];
    const container = renderPanel(makeState(descriptors, vi.fn()));
    const navButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    );
    const navLabels = navButtons.map((btn) => btn.textContent ?? '');
    expect(navLabels.some((label) => label.startsWith('General'))).toBe(true);
    expect(navLabels.some((label) => label.startsWith('Review'))).toBe(true);
    expect(navLabels.some((label) => label.startsWith('Privacy'))).toBe(false);

    // General holds both its own row and the merged Privacy row, but not review.*.
    expect(container.textContent).toContain('Enable Auto Update');
    expect(container.textContent).toContain('Usage Statistics');
    expect(container.textContent).not.toContain('Review Attribution');

    const reviewButton = navButtons.find((btn) =>
      btn.textContent?.startsWith('Review'),
    );
    act(() => reviewButton!.click());
    expect(container.textContent).toContain('Review Attribution');
    expect(container.textContent).not.toContain('Usage Statistics');

    // Presentation exclusion by stable item ID still hides usage statistics.
    const excluded = renderPanel(makeState(descriptors, vi.fn()), {
      presentation: { excludeItems: ['setting:usage-statistics'] },
    });
    expect(excluded.textContent).toContain('Enable Auto Update');
    expect(excluded.textContent).not.toContain('Usage Statistics');
  });

  it('scrolls the active category button into view on deep link, manual switch, and async load, and degrades safely without scrollIntoView', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: () => Promise.resolve(JSON.stringify({ active: false })),
      }),
    );
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });

      const renderWithState = (
        state: SettingsMessageSettingsState,
        initialCategory?: string,
      ) =>
        act(() => {
          root.render(
            <I18nProvider language="en">
              <SettingsMessage
                settingsState={state}
                onLanguageChange={vi.fn()}
                onSubDialog={vi.fn()}
                onThemeChange={vi.fn()}
                chatWidthMode="1000"
                onChatWidthModeChange={vi.fn()}
                initialCategory={initialCategory}
              />
            </I18nProvider>,
          );
        });

      // Async deep-link load: starts with only builtin categories, then loads review.*.
      renderWithState(makeState([], vi.fn()), 'Review');
      scrollIntoView.mockClear();

      renderWithState(
        makeState(
          [
            {
              ...boolSetting(),
              key: 'general.a',
              category: 'General',
              label: 'A',
            },
            {
              ...boolSetting(),
              key: 'review.strict',
              category: 'General',
              label: 'Strict Review',
            },
          ],
          vi.fn(),
        ),
        'Review',
      );
      const reviewBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('nav button'),
      ).find((btn) => btn.textContent?.startsWith('Review'));
      expect(reviewBtn?.getAttribute('aria-current')).toBe('page');
      expect(scrollIntoView).toHaveBeenCalledWith({
        inline: 'center',
        block: 'nearest',
      });
      expect(scrollIntoView.mock.instances.at(-1)).toBe(reviewBtn);

      scrollIntoView.mockClear();
      const daemonBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('nav button'),
      ).find((btn) => btn.textContent?.startsWith('Daemon'));
      await act(async () => {
        daemonBtn!.click();
        await Promise.resolve();
      });
      expect(scrollIntoView).toHaveBeenCalledWith({
        inline: 'center',
        block: 'nearest',
      });
      expect(scrollIntoView.mock.instances.at(-1)).toBe(daemonBtn);

      // Safe degradation when jsdom/host omits scrollIntoView.
      // @ts-expect-error testing missing DOM method fallback
      HTMLElement.prototype.scrollIntoView = undefined;
      expect(() =>
        renderPanel(makeState([boolSetting()], vi.fn()), {
          initialCategory: 'Daemon',
        }),
      ).not.toThrow();
      await act(async () => {
        await Promise.resolve();
      });
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
      vi.unstubAllGlobals();
    }
  });

  it('consumes pending initialCategory on manual click before async descriptors arrive', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    const renderWith = (descriptors: DaemonSettingDescriptor[]) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SettingsMessage
              settingsState={makeState(descriptors, vi.fn())}
              onLanguageChange={vi.fn()}
              onSubDialog={vi.fn()}
              onThemeChange={vi.fn()}
              chatWidthMode="1000"
              onChatWidthModeChange={vi.fn()}
              initialCategory="Review"
            />
          </I18nProvider>,
        );
      });

    // Mount before review.* arrives; user manually picks UI.
    renderWith([]);
    const uiBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((btn) => btn.textContent?.startsWith('UI'));
    expect(uiBtn).toBeTruthy();
    act(() => uiBtn!.click());

    // Review arrives asynchronously; manual UI choice must not snap back.
    renderWith([
      {
        ...boolSetting(),
        key: 'review.strict',
        category: 'General',
        label: 'Strict Review',
      },
    ]);
    const active = container.querySelector<HTMLButtonElement>(
      'nav button[aria-current="page"]',
    );
    expect(active?.textContent).toContain('UI');
  });

  it('measures content-box scroll cues (even when overflow <= padding) and re-measures when pills resize', () => {
    const observed: Element[] = [];
    const created: unknown[] = [];
    const disconnected: unknown[] = [];
    let resizeCallback: (() => void) | undefined;
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        created.push(this);
        resizeCallback = () => cb([], this as unknown as ResizeObserver);
      }
      observe(el: Element) {
        observed.push(el);
      }
      disconnect() {
        disconnected.push(this);
      }
      unobserve() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const originalGetComputedStyle = window.getComputedStyle;
    try {
      const container = renderPanel(
        makeState(
          [
            boolSetting(),
            {
              ...boolSetting(),
              key: 'review.strict',
              category: 'General',
              label: 'Strict Review',
            },
          ],
          vi.fn(),
        ),
      );
      const nav = container.querySelector<HTMLElement>('nav')!;
      const removeListener = vi.spyOn(nav, 'removeEventListener');
      const buttons = Array.from(
        nav.querySelectorAll<HTMLButtonElement>('button'),
      );
      expect(buttons.length).toBeGreaterThanOrEqual(2);
      // Both nav and category pills are observed so label widening re-measures.
      expect(observed).toContain(nav);
      expect(observed).toContain(buttons[0]);

      let navScrollWidth = 300;
      const navClientWidth = 390;
      let firstRect = { left: 12, right: 120 };
      let lastRect = { left: 200, right: 300 };

      Object.defineProperty(nav, 'scrollWidth', {
        configurable: true,
        get: () => navScrollWidth,
      });
      Object.defineProperty(nav, 'clientWidth', {
        configurable: true,
        get: () => navClientWidth,
      });
      nav.getBoundingClientRect = () =>
        ({
          left: 0,
          right: 390,
          top: 0,
          bottom: 56,
          width: 390,
          height: 56,
        }) as DOMRect;
      buttons[0]!.getBoundingClientRect = () =>
        ({
          ...firstRect,
          top: 0,
          bottom: 44,
          width: firstRect.right - firstRect.left,
          height: 44,
        }) as DOMRect;
      buttons[buttons.length - 1]!.getBoundingClientRect = () =>
        ({
          ...lastRect,
          top: 0,
          bottom: 44,
          width: lastRect.right - lastRect.left,
          height: 44,
        }) as DOMRect;
      vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => {
        if (el === nav) {
          return {
            paddingLeft: '12px',
            paddingRight: '12px',
          } as CSSStyleDeclaration;
        }
        return originalGetComputedStyle(el);
      });

      // Initially fits -> no cues.
      act(() => resizeCallback?.());
      expect(
        container.querySelector('[data-nav-scroll-cue="left"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-nav-scroll-cue="right"]'),
      ).toBeNull();

      // Language switch widens pills so overflow is 7px (< 12px padding):
      // lastRect.right = 385 is inside border box (390) but past content box (378).
      navScrollWidth = 397;
      lastRect = { left: 260, right: 385 };
      act(() => resizeCallback?.());
      expect(
        container.querySelector('[data-nav-scroll-cue="left"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-nav-scroll-cue="right"]'),
      ).not.toBeNull();

      // Scrolling right reveals overflow on both edges (firstRect.left = 4 < 12 contentLeft).
      firstRect = { left: 4, right: 112 };
      act(() => {
        nav.dispatchEvent(new Event('scroll'));
      });
      expect(
        container.querySelector('[data-nav-scroll-cue="left"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-nav-scroll-cue="right"]'),
      ).not.toBeNull();

      // Back to a fitting strip (shorter labels / wider viewport): the
      // true->false clearing branch must unpaint both gradients.
      navScrollWidth = 300;
      firstRect = { left: 12, right: 120 };
      lastRect = { left: 200, right: 300 };
      act(() => resizeCallback?.());
      expect(
        container.querySelector('[data-nav-scroll-cue="left"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-nav-scroll-cue="right"]'),
      ).toBeNull();

      // Teardown: every observer created for this nav is disconnected and the
      // scroll listener is removed, so a closed panel cannot keep firing
      // setNavOverflow from detached pills.
      expect(created.length).toBeGreaterThan(0);
      act(() => cleanupMounted());
      expect(disconnected.length).toBe(created.length);
      expect(removeListener).toHaveBeenCalledWith(
        'scroll',
        expect.any(Function),
      );
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it('hides the full settings-file hint on mobile so the scope tabs cannot wrap', () => {
    const container = renderPanel(makeState([boolSetting()], vi.fn()), {
      initialScope: 'workspace',
    });
    const hint = Array.from(container.querySelectorAll('span')).find((el) =>
      (el.textContent ?? '').includes('.qwen/settings.json'),
    );
    expect(hint).toBeDefined();
    expect(hint?.className).toContain('max-md:hidden');
  });

  it('restores and re-applies initialScope, clamps standalone workspace deep links, and clears dropped categories on scope switch', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: () => Promise.resolve(JSON.stringify({ active: false })),
      }),
    );
    try {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      const onNavigationChange = vi.fn();
      const descriptors = [
        {
          ...boolSetting(),
          key: 'general.a',
          category: 'General',
          label: 'A',
        },
        {
          ...boolSetting(),
          key: 'review.enabled',
          category: 'General',
          label: 'R',
        },
      ];
      const renderScoped = (opts: {
        initialCategory?: string;
        initialScope?: 'workspace' | 'user';
        workspaceSettingsWritable?: boolean;
        workspaceDirectoriesSection?: ReactNode;
      }) =>
        act(() => {
          root.render(
            <I18nProvider language="en">
              <SettingsMessage
                settingsState={makeState(descriptors, vi.fn())}
                onLanguageChange={vi.fn()}
                onSubDialog={vi.fn()}
                onThemeChange={vi.fn()}
                chatWidthMode="1000"
                onChatWidthModeChange={vi.fn()}
                initialCategory={opts.initialCategory}
                initialScope={opts.initialScope}
                workspaceSettingsWritable={opts.workspaceSettingsWritable}
                workspaceDirectoriesSection={opts.workspaceDirectoriesSection}
                onNavigationChange={onNavigationChange}
              />
            </I18nProvider>,
          );
        });

      renderScoped({ initialCategory: 'Review', initialScope: 'user' });
      const getTab = (label: string) =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
        ).find((tab) => tab.textContent?.trim() === label);
      expect(getTab('User')?.getAttribute('data-state')).toBe('active');
      // Mounting with defaults/deep-link does not emit synthetic URL writes.
      expect(onNavigationChange).not.toHaveBeenCalled();

      // Re-rendering with a changed initialScope updates the active tab.
      renderScoped({ initialCategory: 'Review', initialScope: 'workspace' });
      expect(getTab('Workspace')?.getAttribute('data-state')).toBe('active');

      const daemonBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('nav button'),
      ).find((btn) => btn.textContent?.startsWith('Daemon'));
      await act(async () => {
        daemonBtn!.click();
        await Promise.resolve();
      });
      expect(onNavigationChange).toHaveBeenCalledWith({ category: 'Daemon' });

      // Switching from workspace-only Workspace category to User emits the resolved
      // fallback category in the same update so URL never holds a stale category.
      onNavigationChange.mockClear();
      renderScoped({
        initialCategory: 'Workspace',
        initialScope: 'workspace',
        workspaceDirectoriesSection: <div data-testid="ws-dirs">dirs</div>,
      });
      expect(
        container.querySelector<HTMLButtonElement>(
          'nav button[aria-current="page"]',
        )?.textContent,
      ).toContain('Workspace');
      act(() => {
        const userTab = getTab('User')!;
        userTab.dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true, button: 0 }),
        );
        userTab.click();
      });
      expect(onNavigationChange).toHaveBeenCalledWith({
        scope: 'user',
        category: 'General',
      });

      // Standalone session clamps initialScope="workspace" to User and repairs URL,
      // while a subsequent deliberate manual click on Workspace still works when
      // the parent echoes the chosen scope back through initialScope.
      onNavigationChange.mockClear();
      let echoedScope: 'workspace' | 'user' | undefined = 'workspace';
      const standaloneContainer = document.createElement('div');
      document.body.appendChild(standaloneContainer);
      const standaloneRoot = createRoot(standaloneContainer);
      mounted.push({ root: standaloneRoot, container: standaloneContainer });
      const renderStandalone = () =>
        act(() => {
          standaloneRoot.render(
            <I18nProvider language="en">
              <SettingsMessage
                settingsState={makeState(descriptors, vi.fn())}
                onLanguageChange={vi.fn()}
                onSubDialog={vi.fn()}
                onThemeChange={vi.fn()}
                chatWidthMode="1000"
                onChatWidthModeChange={vi.fn()}
                initialScope={echoedScope}
                workspaceSettingsWritable={false}
                onNavigationChange={(next) => {
                  onNavigationChange(next);
                  if ('scope' in next) echoedScope = next.scope;
                }}
              />
            </I18nProvider>,
          );
        });
      renderStandalone();
      const getStandaloneTab = (label: string) =>
        Array.from(
          standaloneContainer.querySelectorAll<HTMLButtonElement>(
            '[role="tab"]',
          ),
        ).find((tab) => tab.textContent?.trim() === label);
      expect(getStandaloneTab('User')?.getAttribute('data-state')).toBe(
        'active',
      );
      // The clamp must omit `category` entirely: an explicit undefined would
      // drop the deep-linked category from the URL instead of preserving it.
      expect(onNavigationChange.mock.calls.at(-1)![0]).toStrictEqual({
        scope: 'user',
      });
      renderStandalone();

      act(() => {
        const wsTab = getStandaloneTab('Workspace')!;
        wsTab.dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true, button: 0 }),
        );
        wsTab.click();
      });
      renderStandalone();
      expect(getStandaloneTab('Workspace')?.getAttribute('data-state')).toBe(
        'active',
      );

      // Switching from workspace-only Workspace to a User scope with no remaining
      // categories clears category explicitly ({ scope: 'user', category: undefined }).
      onNavigationChange.mockClear();
      const emptyUserScopeContainer = renderPanel(makeState([], vi.fn()), {
        initialCategory: 'Workspace',
        initialScope: 'workspace',
        workspaceDirectoriesSection: <div data-testid="ws-only">dirs</div>,
        presentation: { includeItems: ['builtin:workspace-directories'] },
        onNavigationChange,
      });
      const emptyUserTab = Array.from(
        emptyUserScopeContainer.querySelectorAll<HTMLButtonElement>(
          '[role="tab"]',
        ),
      ).find((tab) => tab.textContent?.trim() === 'User')!;
      act(() => {
        emptyUserTab.dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true, button: 0 }),
        );
        emptyUserTab.click();
      });
      // `category` must be present-and-undefined so both consumers clear it;
      // omitting the key would leave the hidden category in the URL. Pin the
      // scope-bearing emission itself: an empty target scope legitimately
      // follows up with a separate category-clear repair.
      const scopeSwitch = onNavigationChange.mock.calls
        .map((call) => call[0])
        .find((payload) => 'scope' in payload)!;
      expect(scopeSwitch).toStrictEqual({
        scope: 'user',
        category: undefined,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('renders Daemon cross-links with focus transfer and suppresses them when builtin:local-control is excluded while Daemon survives', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: () => Promise.resolve(JSON.stringify({ active: false })),
      }),
    );
    try {
      const onOpenDaemonStatus = vi.fn();
      const onNavigationChange = vi.fn();
      const survivingDaemonSetting: DaemonSettingDescriptor = {
        ...boolSetting(),
        key: 'serve.maxSessions',
        category: 'Daemon',
        label: 'Max Sessions',
      };
      const container = renderPanel(
        makeState([boolSetting(), survivingDaemonSetting], vi.fn()),
        {
          initialCategory: 'Daemon',
          connections: <div data-testid="connections-panel">connections</div>,
          onOpenDaemonStatus,
          onNavigationChange,
        },
      );
      await act(async () => {
        await Promise.resolve();
      });

      const linksBar = container.querySelector(
        '[data-testid="daemon-settings-links"]',
      );
      expect(linksBar).toBeTruthy();
      const statusButton = Array.from(
        linksBar!.querySelectorAll<HTMLButtonElement>('button'),
      ).find((btn) => btn.textContent?.includes('Daemon status'));
      const connectionsButton = Array.from(
        linksBar!.querySelectorAll<HTMLButtonElement>('button'),
      ).find((btn) => btn.textContent?.includes('Remote access & connections'));
      expect(statusButton).toBeTruthy();
      expect(connectionsButton).toBeTruthy();

      act(() => statusButton!.click());
      expect(onOpenDaemonStatus).toHaveBeenCalledTimes(1);

      // Focus moves to the destination Connections nav pill instead of dropping to body.
      const connectionsNavBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('nav button'),
      ).find((btn) => btn.textContent?.startsWith('Connections'));
      expect(connectionsNavBtn).toBeTruthy();
      act(() => {
        connectionsButton!.focus();
        connectionsButton!.click();
      });
      expect(onNavigationChange).toHaveBeenCalledWith({
        category: 'Connections',
      });
      expect(
        container.querySelector('[data-testid="connections-panel"]'),
      ).toBeTruthy();
      expect(document.activeElement).toBe(connectionsNavBtn);

      // Excluding builtin:local-control keeps the Daemon category alive via
      // survivingDaemonSetting, proving the toolbar itself is gated by item visibility.
      const excluded = renderPanel(
        makeState([boolSetting(), survivingDaemonSetting], vi.fn()),
        {
          initialCategory: 'Daemon',
          connections: <div data-testid="connections-panel">connections</div>,
          onOpenDaemonStatus,
          presentation: { excludeItems: ['builtin:local-control'] },
        },
      );
      const daemonNavBtn = Array.from(
        excluded.querySelectorAll<HTMLButtonElement>('nav button'),
      ).find((btn) => btn.textContent?.startsWith('Daemon'));
      expect(daemonNavBtn?.getAttribute('aria-current')).toBe('page');
      expect(excluded.textContent).toContain('Max Sessions');
      expect(
        excluded.querySelector('[data-testid="daemon-settings-links"]'),
      ).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('repairs the URL when a deep-linked category cannot be shown', () => {
    const onNavigationChange = vi.fn();
    const container = renderPanel(makeState([boolSetting()], vi.fn()), {
      initialCategory: 'Archived',
      onNavigationChange,
    });
    const active = container.querySelector<HTMLButtonElement>(
      'nav button[aria-current="page"]',
    );
    expect(active?.textContent).toContain('General');
    // Without this emission the URL keeps claiming Archived while General shows.
    expect(onNavigationChange.mock.calls.at(-1)![0]).toStrictEqual({
      category: 'General',
    });
  });

  it('repairs an unshowable deep link that only becomes decidable after hydration', async () => {
    // Real-app ordering: the first paint is still loading, so the fallback selects
    // a visible category but must not repair yet; once descriptors arrive the
    // selected category is already valid, so the repair has to happen outside
    // that fallback branch. Found by real-daemon verification.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: () => Promise.resolve(JSON.stringify({ active: false })),
      }),
    );
    try {
      const onNavigationChange = vi.fn();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      mounted.push({ root, container });
      const renderWith = (state: SettingsMessageSettingsState) =>
        act(() => {
          root.render(
            <I18nProvider language="en">
              <SettingsMessage
                settingsState={state}
                embedded
                initialCategory="Archived"
                onNavigationChange={onNavigationChange}
                onLanguageChange={() => {}}
                onOutputLanguageChange={() => {}}
                onThemeChange={() => {}}
                onSubDialog={() => {}}
                chatWidthMode="1000"
                onChatWidthModeChange={() => {}}
              />
            </I18nProvider>,
          );
        });

      renderWith({
        status: undefined,
        settings: [],
        loading: true,
        error: undefined,
        reload: vi.fn(),
        setValue: vi.fn(),
      } as unknown as SettingsMessageSettingsState);
      expect(onNavigationChange).not.toHaveBeenCalled();

      await act(async () => {
        renderWith(makeState([boolSetting()], vi.fn()));
        await Promise.resolve();
      });
      // The invariant: whatever the panel ended up showing is what the URL is
      // repaired to (during the loading paint only UI/Daemon exist, so the
      // fallback lands on UI rather than General).
      const active = container.querySelector<HTMLButtonElement>(
        'nav button[aria-current="page"]',
      );
      const shown = active?.textContent?.replace(/\d+$/, '').trim();
      expect(shown).toBeTruthy();
      expect(shown).not.toBe('Archived');
      expect(onNavigationChange.mock.calls.at(-1)![0]).toStrictEqual({
        category: shown,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not clear a pending Model deep link while the only allowed group is still loading', () => {
    // Reachable empty-category window: the host allows only the Model group,
    // which is suppressed until descriptors hydrate. Clearing the deep link
    // here would permanently lose ?category=Model.
    const onNavigationChange = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const renderWith = (state: SettingsMessageSettingsState) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SettingsMessage
              settingsState={state}
              embedded
              initialCategory="Model"
              presentation={{ includeItems: ['builtin:model-management'] }}
              modelManagementSectionProps={makeModelManagement()}
              onNavigationChange={onNavigationChange}
              onLanguageChange={() => {}}
              onOutputLanguageChange={() => {}}
              onThemeChange={() => {}}
              onSubDialog={() => {}}
              chatWidthMode="1000"
              onChatWidthModeChange={() => {}}
            />
          </I18nProvider>,
        );
      });

    renderWith({
      status: undefined,
      settings: [],
      loading: true,
      error: undefined,
      reload: vi.fn(),
      setValue: vi.fn(),
    } as unknown as SettingsMessageSettingsState);
    expect(container.querySelectorAll('nav button')).toHaveLength(0);
    expect(onNavigationChange).not.toHaveBeenCalled();

    renderWith(makeState([], vi.fn()));
    expect(
      container.querySelector<HTMLButtonElement>(
        'nav button[aria-current="page"]',
      )?.textContent,
    ).toContain('Model');
    expect(onNavigationChange).not.toHaveBeenCalled();
  });

  it('clears a deep-linked category when the host excludes every settings item', () => {
    const onNavigationChange = vi.fn();
    const container = renderPanel(makeState([boolSetting()], vi.fn()), {
      initialCategory: 'General',
      presentation: { includeItems: [] },
      onNavigationChange,
    });
    // No category can be shown at all, so the URL must stop claiming one.
    expect(container.querySelectorAll('nav button')).toHaveLength(0);
    expect(onNavigationChange.mock.calls.at(-1)![0]).toStrictEqual({
      category: undefined,
    });
  });

  it('repairs both scope and category for a standalone workspace-only deep link', () => {
    // The reviewed repro: a standalone session opens
    // ?category=Workspace&scope=workspace. The clamp moves it to User, which
    // drops the workspace-only group, so the category must be repaired too —
    // otherwise the URL keeps claiming Workspace while General is displayed.
    const onNavigationChange = vi.fn();
    const container = renderPanel(makeState([boolSetting()], vi.fn()), {
      initialCategory: 'Workspace',
      initialScope: 'workspace',
      workspaceSettingsWritable: false,
      workspaceDirectoriesSection: <div data-testid="ws-dirs">dirs</div>,
      onNavigationChange,
    });
    const active = container.querySelector<HTMLButtonElement>(
      'nav button[aria-current="page"]',
    );
    expect(active?.textContent).toContain('General');
    expect(
      Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
        .find((tab) => tab.textContent?.trim() === 'User')
        ?.getAttribute('data-state'),
    ).toBe('active');
    const payloads = onNavigationChange.mock.calls.map((call) => call[0]);
    expect(payloads).toContainEqual({ scope: 'user' });
    expect(payloads).toContainEqual({ category: 'General' });
  });

  it('keeps a pending deep-linked category while descriptors load instead of repairing it away', () => {
    const onNavigationChange = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const renderWith = (
      state: SettingsMessageSettingsState,
      modelManagementSectionProps?: Parameters<
        typeof SettingsMessage
      >[0]['modelManagementSectionProps'],
    ) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SettingsMessage
              settingsState={state}
              embedded
              initialCategory="Model"
              onNavigationChange={onNavigationChange}
              onLanguageChange={() => {}}
              onOutputLanguageChange={() => {}}
              onThemeChange={() => {}}
              onSubDialog={() => {}}
              chatWidthMode="1000"
              onChatWidthModeChange={() => {}}
              modelManagementSectionProps={modelManagementSectionProps}
            />
          </I18nProvider>,
        );
      });

    // First paint: settings still loading, so Model does not exist yet.
    renderWith({
      status: undefined,
      settings: [],
      loading: true,
      error: undefined,
      reload: vi.fn(),
      setValue: vi.fn(),
    } as unknown as SettingsMessageSettingsState);
    expect(onNavigationChange).not.toHaveBeenCalled();

    // Hydrated: Model appears and must win without any repair emission.
    renderWith(makeState([boolSetting()], vi.fn()), makeModelManagement());
    const active = container.querySelector<HTMLButtonElement>(
      'nav button[aria-current="page"]',
    );
    expect(active?.textContent).toContain('Model');
    expect(onNavigationChange).not.toHaveBeenCalled();
  });

  it('keeps the category memo stable across re-renders that pass fresh section elements', () => {
    // App hands SettingsMessage brand-new JSX for connections/archived/directories
    // and a fresh modelManagement object on every render (live-state polling ticks
    // while Settings is open). Depending on those nodes would rebuild the groups
    // each render and re-run the URL-repair effect, re-emitting the same repair.
    const onNavigationChange = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const state = makeState([boolSetting()], vi.fn());
    const renderWithFreshSections = () =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SettingsMessage
              settingsState={state}
              embedded
              initialCategory="Archived"
              onNavigationChange={onNavigationChange}
              onLanguageChange={() => {}}
              onOutputLanguageChange={() => {}}
              onThemeChange={() => {}}
              onSubDialog={() => {}}
              chatWidthMode="1000"
              onChatWidthModeChange={() => {}}
              connections={
                <div data-testid="connections-panel">connections</div>
              }
              archivedSessions={undefined}
              workspaceDirectoriesSection={<div>dirs</div>}
              desktopConversationsSection={<div>desktop</div>}
              modelManagementSectionProps={makeModelManagement()}
            />
          </I18nProvider>,
        );
      });

    renderWithFreshSections();
    // Archived is not offered (no archivedSessions), so the repair fires once.
    expect(onNavigationChange).toHaveBeenCalledTimes(1);
    expect(onNavigationChange.mock.calls[0]![0]).toStrictEqual({
      category: 'General',
    });

    // Same presence, brand-new element identities: the memo must hold.
    renderWithFreshSections();
    renderWithFreshSections();
    renderWithFreshSections();
    expect(onNavigationChange).toHaveBeenCalledTimes(1);
  });
});
