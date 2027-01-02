// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useEffect, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DAEMON_APPROVAL_MODES,
  clickSidebarElement,
  createSidebarMocks,
  flushSidebar,
  installSidebarDomShims,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from './test/sidebarHarness';
import { WebShellNavigationBoundary } from './navigation';
import type { EventInboxPanelProps } from './components/event-inbox/EventInboxPanel';

const testState = vi.hoisted(() => ({
  streamingState: 'idle' as const,
  blocks: [] as unknown[],
  messages: [] as unknown[],
  settings: [] as unknown[],
  providers: [] as unknown[],
  projectFeatures: true,
}));

const defaultFooterResolverSpy = vi.hoisted(() => vi.fn());
vi.mock('./components/sidebar/footerDefaults', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('./components/sidebar/footerDefaults')
    >();
  return {
    ...actual,
    resolveDefaultFooterItems: (
      items?: Parameters<typeof actual.resolveDefaultFooterItems>[0],
    ) => {
      defaultFooterResolverSpy(items);
      return actual.resolveDefaultFooterItems(items);
    },
  };
});

const sidebarMocks = createSidebarMocks({
  connectionCapabilities: {
    qwenCodeVersion: '1.2.3',
    features: [],
  },
});

const workspaceClient = {
  ...sidebarMocks.workspace.client,
  workspaceByCwd: vi.fn((cwd: string) => ({
    ...sidebarMocks.workspace.client.workspaceByCwd(cwd),
    workspaceGit: vi.fn().mockResolvedValue({ available: false }),
  })),
};

const extraActions = {
  ...sidebarMocks.actions,
  sendPrompt: vi.fn().mockResolvedValue(undefined),
  refreshCommands: vi.fn().mockResolvedValue(undefined),
  setModel: vi.fn().mockResolvedValue(undefined),
  setReasoningEffort: vi.fn().mockResolvedValue(undefined),
  setApprovalMode: vi.fn().mockResolvedValue(undefined),
  getGoal: vi.fn().mockResolvedValue({
    snapshot: { v: 2, activity: 'idle', goal: null },
  }),
  getTasks: vi.fn().mockResolvedValue({
    v: 1,
    sessionId: 'session-1',
    now: 1,
    tasks: [],
  }),
  getWorkflowTasks: vi.fn().mockResolvedValue({
    v: 1,
    sessionId: 'session-1',
    now: 1,
    tasks: [],
  }),
  loadArtifacts: vi.fn().mockResolvedValue({ artifacts: [] }),
  listAttachments: vi.fn().mockResolvedValue([]),
  listSources: vi.fn().mockResolvedValue({ revision: 0, sources: [] }),
  loadSession: vi.fn().mockResolvedValue(undefined),
  reloadSession: vi.fn().mockResolvedValue(undefined),
  cancel: vi.fn().mockResolvedValue(undefined),
  getStats: vi.fn().mockResolvedValue({}),
  getContextUsage: vi.fn().mockResolvedValue({}),
  applyGoalSnapshot: vi.fn(),
};

const extraWorkspaceActions = {
  ...sidebarMocks.workspaceActions,
  workspaceGit: vi.fn().mockResolvedValue({ available: false }),
  loadSkillsStatus: vi.fn().mockResolvedValue({ skills: [], sources: [] }),
  loadProviders: vi.fn().mockResolvedValue({ current: null }),
  getSubscriptionConfig: vi.fn().mockResolvedValue({ enabled: false }),
  loadPreflight: vi.fn().mockResolvedValue(null),
  loadEnv: vi.fn().mockResolvedValue(null),
  loadMcpStatus: vi.fn().mockResolvedValue({ servers: [] }),
  loadMcpTools: vi.fn().mockResolvedValue([]),
  loadMcpResources: vi.fn().mockResolvedValue([]),
};

const transcriptSnapshot = {
  blocks: testState.blocks,
  liveBlocks: testState.blocks,
  revision: 0,
};
const transcriptStore = {
  getSnapshot: () => transcriptSnapshot,
  subscribe: vi.fn(() => () => {}),
  dispatch: vi.fn(),
  reset: vi.fn(),
  appendLocalUserMessage: vi.fn(),
  appendLocalAssistantMessage: vi.fn(),
};

const PROJECT_CAPABILITIES = {
  qwenCodeVersion: '1.2.3',
  features: [] as string[],
  workspaceCwd: '/tmp/project',
  workspaces: [{ id: 'primary', cwd: '/tmp/project', primary: true }],
};

const NO_PROJECT_CAPABILITIES = {
  qwenCodeVersion: '1.2.3',
  features: [] as string[],
  workspaces: [],
};

const stableConnection = {
  ...sidebarMocks.connection,
  status: 'connected' as const,
  loadingTranscript: false,
  catchingUp: false,
  goalState: null,
  capabilities: PROJECT_CAPABILITIES as typeof PROJECT_CAPABILITIES | undefined,
};

const stableWorkspace = {
  ...sidebarMocks.workspace,
  client: workspaceClient,
  status: 'connected' as const,
  capabilities: PROJECT_CAPABILITIES as typeof PROJECT_CAPABILITIES | undefined,
};

const stableOwnerGuard = {
  capture: () => ({ isCurrent: () => true }),
};
const stableFollowup = {
  followupState: null,
  followupSuggestions: [],
  clear: vi.fn(),
  onAcceptFollowup: vi.fn(),
  onDismissFollowup: vi.fn(),
};
const stableNotices = { notices: [], dismissNotice: vi.fn() };
const stableTurnNavigationState = {
  mode: 'ready' as const,
  totalTurns: 0,
  effectiveTurnCount: 0,
  indexPages: new Map(),
  provisionalTurns: [],
  locations: new Map(),
};
const stableTurnNavigationStore = {
  refreshHead: vi.fn(),
  loadOrdinal: vi.fn(),
};
const stableSettings = {
  settings: testState.settings,
  setValue: vi.fn().mockResolvedValue(undefined),
  reload: vi.fn().mockResolvedValue(undefined),
  status: { v: 1, settings: testState.settings },
  loading: false,
  error: undefined,
};
const stableProviders = {
  providers: testState.providers,
  current: undefined,
  loading: false,
  error: undefined,
  reload: vi.fn().mockResolvedValue(undefined),
};
const stableTranscriptHistory = {
  hasMore: false,
  loading: false,
  capacityReached: false,
  paginationError: false,
  loadMore: vi.fn(),
  release: vi.fn(),
};
const stableMcp = {
  ensureRuntime: vi.fn().mockResolvedValue({}),
  runtimeStatus: vi.fn().mockResolvedValue({ runtimeLive: true }),
  initialize: vi.fn().mockResolvedValue({ accepted: true }),
  reloadConfig: vi.fn().mockResolvedValue({ accepted: true }),
  reload: vi.fn(),
  loadTools: vi.fn(),
  loadResources: vi.fn(),
  loading: false,
  error: undefined,
};
const stableEventSignals = { revision: 0 };

function setProjectFeatures(enabled: boolean): void {
  testState.projectFeatures = enabled;
  const caps = enabled ? PROJECT_CAPABILITIES : NO_PROJECT_CAPABILITIES;
  stableConnection.capabilities = caps;
  stableWorkspace.capabilities = caps;
}

vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    DAEMON_APPROVAL_MODES,
    DaemonSessionProvider: ({
      children,
      clientId,
    }: {
      children: ReactNode;
      clientId?: string;
    }) => (clientId?.startsWith('side-task:') ? null : children),
    useActions: () => extraActions,
    useConnection: () => stableConnection,
    useWorkspace: () => stableWorkspace,
    useWorkspaceActions: () => extraWorkspaceActions,
    useChannels: () => sidebarMocks.channels,
    useSessions: (options?: { archiveState?: string; group?: string }) =>
      sidebarSessionPage(sidebarMocks, options),
    useDaemonSessionOwnerGuard: () => stableOwnerGuard,
    useDaemonFollowupSuggestion: () => stableFollowup,
    useSessionNotices: () => stableNotices,
    usePromptStatus: () => 'idle',
    useTurnNavigationState: () => stableTurnNavigationState,
    useTurnNavigationStore: () => stableTurnNavigationStore,
    useSettings: () => stableSettings,
    useProviders: () => stableProviders,
    useStreamingState: () => testState.streamingState,
    useTranscriptBlocks: () => testState.blocks,
    useTranscriptHistory: () => stableTranscriptHistory,
    useTranscriptStore: () => transcriptStore,
    useMcp: () => stableMcp,
    useWorkspaceEventSignals: () => stableEventSignals,
    useOptionalWorkspace: () => undefined,
  };
});

vi.mock('./session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    autoLoad?: boolean;
    archiveState?: string;
    group?: string;
  }) => sidebarSessionPage(sidebarMocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: sidebarMocks.refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useWorkspaceLiveStateCoverage: () => ({
    version: 0,
    isEnabled: () => false,
    getUserCount: () => 0,
  }),
  useSessionCatalogQuery: () => staticSidebarSessionCatalogQuery(),
  useSessionCatalogQueries: sidebarMocks.useSessionCatalogQueries,
  useSessionActivePromptState: () => ({
    hasActivePrompt: false,
    authoritative: true,
  }),
  useDaemonSessionActivityBridge: () => ({
    hasActivePrompt: false,
    activeWorkState: undefined,
  }),
  useDaemonActivePromptBridge: vi.fn(),
}));

vi.mock('./hooks/useMessageNavigation', () => {
  const navigate = vi.fn(async () => ({ status: 'not_ready' as const }));
  return { useMessageNavigation: () => navigate };
});

vi.mock('./components/ConversationSearch', () => ({
  ConversationSearch: ({
    children,
  }: {
    children: (trigger: ReactNode) => ReactNode;
  }) => children(undefined),
}));

vi.mock('./components/terminal/TerminalPanel', () => ({
  releaseDetachedWebTerminal: vi.fn(),
  releaseWebTerminal: vi.fn(),
  TerminalPanel: () => null,
}));

vi.mock('./session-catalog/workspace-session-live-state', () => ({
  useWorkspaceSessionLiveState: () => new Map(),
}));

vi.mock('./daemon/session/DaemonSessionProvider', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('./daemon/session/DaemonSessionProvider')
    >();
  return {
    ...actual,
    useDaemonPromptSettled: vi.fn(),
  };
});

vi.mock('./components/ChatEditor', async () => {
  const React = await import('react');
  return {
    ChatEditor: React.forwardRef(function ChatEditor(
      _props: unknown,
      ref: React.ForwardedRef<{ focus: () => void }>,
    ) {
      React.useImperativeHandle(ref, () => ({ focus: vi.fn() }));
      return React.createElement('div', { 'data-testid': 'chat-editor' });
    }),
  };
});

vi.mock('./components/TranscriptViewport', async () => {
  const React = await import('react');
  return {
    TranscriptViewport: React.forwardRef(function TranscriptViewport(
      _props: unknown,
      ref: React.ForwardedRef<{ scrollToBottom: () => void }>,
    ) {
      React.useImperativeHandle(ref, () => ({ scrollToBottom: vi.fn() }));
      return React.createElement('div', { 'data-testid': 'transcript' });
    }),
  };
});

vi.mock('./components/plugins/PluginManagerPage', async () => {
  const React = await import('react');
  return {
    PluginManagerPage: () =>
      React.createElement('div', { 'data-testid': 'plugins-manager-page' }),
  };
});

const renderSessionsOverview = vi.fn(() => null);
vi.mock('./components/SessionOverviewPanel', () => ({
  SessionOverviewPanel: renderSessionsOverview,
}));

vi.mock('./components/event-inbox/EventInboxPanel', () => ({
  EventInboxPanel: ({ onSettingsDirtyChange }: EventInboxPanelProps) => {
    useEffect(() => {
      onSettingsDirtyChange?.(true);
      return () => onSettingsDirtyChange?.(false);
    }, [onSettingsDirtyChange]);
    return <div data-testid="dirty-inbox" />;
  },
}));

const { App } = await import('./App');

installSidebarDomShims();

let root: Root;
let container: HTMLDivElement;

function renderApp(props?: ComponentProps<typeof App>) {
  act(() => {
    root.render(<App language="en" {...props} />);
  });
}

function renderRoutedApp(sidebar: ComponentProps<typeof App>['sidebar']) {
  act(() => {
    root.render(
      <WebShellNavigationBoundary
        options={{ basePath: '' }}
        externalTarget={{}}
      >
        {(target, onSessionIdChange) => (
          <App
            language="en"
            sessionId={target.sessionId}
            workspaceId={target.workspaceId}
            sessionContext={target.sessionContext}
            onSessionIdChange={onSessionIdChange}
            sidebar={sidebar}
          />
        )}
      </WebShellNavigationBoundary>,
    );
  });
}

beforeEach(() => {
  setProjectFeatures(true);
  testState.settings.length = 0;
  stableConnection.loadingTranscript = false;
  window.history.replaceState(null, '', '/');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  defaultFooterResolverSpy.mockClear();
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  document
    .querySelectorAll('[data-web-shell-sidebar-more], [role="tooltip"]')
    .forEach((node) => node.remove());
  vi.unstubAllGlobals();
});

describe('App embedded footer normalization', () => {
  const IPHONE = {
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    platform: 'iPhone',
    maxTouchPoints: 5,
  };
  const LINUX = {
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    platform: 'Linux x86_64',
    maxTouchPoints: 0,
  };

  function footerButton(label: string): HTMLButtonElement | null {
    return container.querySelector(
      `[data-web-shell-sidebar-footer] button[aria-label="${label}"]`,
    );
  }

  it('offers the language picker only when the host allows changes and the session is writable', async () => {
    testState.settings.push({
      key: 'general.language',
      category: 'General',
      type: 'enum',
      label: 'Language',
      values: { effective: 'en' },
    });
    const picker = () =>
      container.querySelector('[data-web-shell-language-switcher] select');
    const onLanguageChange = vi.fn();
    renderApp({ onLanguageChange });
    await flushSidebar();
    expect(picker()).not.toBeNull();

    renderApp({
      onLanguageChange,
      settings: { excludeItems: ['setting:language'] },
    });
    expect(picker()).toBeNull();

    renderApp({ language: 'en' });
    expect(picker()).toBeNull();

    stableConnection.loadingTranscript = true;
    renderApp({ onLanguageChange });
    expect(picker()).toBeNull();
  });

  it.each([
    ['a phone', IPHONE],
    ['a non-mac desktop', LINUX],
  ])(
    'keeps the embedded collapse-only safety net on %s',
    async (_label, nav) => {
      vi.stubGlobal('navigator', nav);
      renderApp({ sidebar: { enabled: true } });
      await flushSidebar();

      expect(footerButton('Collapse')).not.toBeNull();
      expect(footerButton('Settings')).toBeNull();
      expect(footerButton('Local files')).toBeNull();
      expect(footerButton('Use this computer')).toBeNull();
      // The embedded safety net is the fixed literal ['collapse']: the resolver
      // only filters localFiles/desktopRelay, so consulting it here could never
      // change the argument and would only add platform reads.
      expect(defaultFooterResolverSpy).not.toHaveBeenCalled();
    },
  );

  it('preserves explicit bridge entries through embedded normalization on a phone', async () => {
    vi.stubGlobal('navigator', IPHONE);
    renderApp({
      sidebar: {
        enabled: true,
        footer: {
          items: ['settings', 'localFiles', 'desktopRelay', 'collapse'],
        },
      },
    });
    await flushSidebar();

    expect(footerButton('Collapse')).not.toBeNull();
    expect(footerButton('Settings')).not.toBeNull();
    expect(footerButton('Local files')).not.toBeNull();
    expect(footerButton('Use this computer')).not.toBeNull();
    expect(defaultFooterResolverSpy).not.toHaveBeenCalled();
  });

  it('preserves an explicit empty footer without consulting the default', async () => {
    renderApp({ sidebar: { enabled: true, footer: { items: [] } } });
    await flushSidebar();

    expect(
      container.querySelectorAll('[data-web-shell-sidebar-footer] button'),
    ).toHaveLength(0);
    expect(defaultFooterResolverSpy).not.toHaveBeenCalled();
  });

  it('keeps footer=false without installing the safety fallback', async () => {
    renderApp({ sidebar: { enabled: true, footer: false } });
    await flushSidebar();

    expect(
      container.querySelector('[data-web-shell-sidebar-footer]'),
    ).toBeNull();
    expect(defaultFooterResolverSpy).not.toHaveBeenCalled();
  });
});

describe('App custom left-sidebar entries and main-area views', () => {
  it('keeps dirty Inbox settings when cancelling a custom panel switch', async () => {
    window.history.replaceState(null, '', '/event-inbox');
    const onClick = vi.fn();
    renderRoutedApp({
      primaryNav: {
        items: ['eventInbox'],
        customItems: [
          {
            id: 'reports',
            label: 'Reports',
            icon: <span>R</span>,
            renderContent: () => <div>Reports</div>,
            onClick,
          },
        ],
      },
    });
    await flushSidebar();
    const inbox = () => container.querySelector('[data-testid="dirty-inbox"]');
    expect(inbox()).not.toBeNull();
    const reports = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-custom-item="reports"]',
    )!;
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    try {
      act(() => clickSidebarElement(reports));
      await flushSidebar();
      expect(confirm).toHaveBeenCalledOnce();
      expect(inbox()).not.toBeNull();
      expect(onClick).not.toHaveBeenCalled();
      act(() => clickSidebarElement(reports));
      await flushSidebar();
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(inbox()).toBeNull();
      expect(onClick).toHaveBeenCalledOnce();
    } finally {
      confirm.mockRestore();
    }
  });

  it('auto-enables rail layout for primaryNav.customItems, mounts renderContent in main area, and closes via context.close(), Escape, and Home', async () => {
    const onSelect = vi.fn();
    const sidebarConfig = {
      primaryNav: {
        items: ['newTask'] as const,
        customItems: [
          {
            id: 'bi-board',
            label: 'BI Board',
            icon: <span>B</span>,
            onClick: onSelect,
            renderContent: ({ close }: { close: () => void }) => (
              <div data-testid="bi-workbench">
                <h1>BI Workbench</h1>
                <button type="button" data-testid="bi-close" onClick={close}>
                  Back to chat
                </button>
              </div>
            ),
          },
        ],
      },
    };

    renderApp({ sidebar: sidebarConfig });
    await flushSidebar();

    const rail = container.querySelector('[data-web-shell-navigation-rail]');
    expect(rail).not.toBeNull();
    const biButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-custom-item="bi-board"]',
    );
    expect(biButton).not.toBeNull();

    act(() => {
      clickSidebarElement(biButton!);
    });
    await flushSidebar();

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-web-shell-custom-panel="bi-board"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="bi-workbench"]'),
    ).not.toBeNull();
    expect(
      container
        .querySelector('[data-web-shell-sidebar-custom-item="bi-board"]')
        ?.getAttribute('aria-current'),
    ).toBe('page');
    // Left sidebar stays mounted while the custom panel replaces chat.
    expect(
      container.querySelector('[data-web-shell-navigation-rail]'),
    ).not.toBeNull();
    expect(
      container
        .querySelector('[data-testid="inline-panel"]')
        ?.getAttribute('aria-label'),
    ).toBe('BI Board');

    // Return via context.close().
    act(() => {
      clickSidebarElement(
        container.querySelector<HTMLButtonElement>('[data-testid="bi-close"]')!,
      );
    });
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-custom-panel="bi-board"]'),
    ).toBeNull();

    // Open again and return via Escape outside the sidebar.
    act(() => {
      clickSidebarElement(
        container.querySelector<HTMLButtonElement>(
          '[data-web-shell-sidebar-custom-item="bi-board"]',
        )!,
      );
    });
    await flushSidebar();
    const customPanel = container.querySelector<HTMLElement>(
      '[data-web-shell-custom-panel="bi-board"]',
    );
    expect(customPanel).not.toBeNull();
    expect(document.activeElement).toBe(customPanel);

    act(() => {
      customPanel!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-custom-panel="bi-board"]'),
    ).toBeNull();

    // Open again and return via Home trigger.
    act(() => {
      clickSidebarElement(
        container.querySelector<HTMLButtonElement>(
          '[data-web-shell-sidebar-custom-item="bi-board"]',
        )!,
      );
    });
    await flushSidebar();
    act(() => {
      clickSidebarElement(
        container.querySelector<HTMLButtonElement>(
          '[data-web-shell-home-trigger]',
        )!,
      );
    });
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-custom-panel="bi-board"]'),
    ).toBeNull();
  });

  it('keeps single-column layout for footer.customItems alone, and opens from More menu when rail is enabled', async () => {
    const renderReports = ({ close }: { close: () => void }) => (
      <button type="button" data-testid="reports-view" onClick={close}>
        Close reports
      </button>
    );
    renderApp({
      sidebar: {
        primaryNav: { items: ['newTask'] },
        footer: {
          items: ['collapse'],
          customItems: [
            {
              id: 'reports',
              label: 'Reports',
              icon: <span>R</span>,
              renderContent: renderReports,
            },
          ],
        },
      },
    });
    await flushSidebar();

    expect(
      container.querySelector('[data-web-shell-navigation-rail]'),
    ).toBeNull();
    const inlineButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-footer] [data-web-shell-sidebar-custom-item="reports"]',
    );
    expect(inlineButton).not.toBeNull();

    act(() => {
      clickSidebarElement(inlineButton!);
    });
    await flushSidebar();
    expect(
      container.querySelector('[data-web-shell-custom-panel="reports"]'),
    ).not.toBeNull();
    act(() => {
      clickSidebarElement(
        container.querySelector<HTMLButtonElement>(
          '[data-testid="reports-view"]',
        )!,
      );
    });
    await flushSidebar();
    expect(container.querySelector('[data-testid="reports-view"]')).toBeNull();

    // Switch to rail mode by adding a built-in primary item: footer.customItems moves into More.
    renderApp({
      sidebar: {
        primaryNav: { items: ['newTask', 'plugins'] },
        footer: {
          items: ['collapse'],
          customItems: [
            {
              id: 'reports',
              label: 'Reports',
              icon: <span>R</span>,
              renderContent: renderReports,
            },
          ],
        },
      },
    });
    await flushSidebar();

    expect(
      container.querySelector('[data-web-shell-navigation-rail]'),
    ).not.toBeNull();
    const moreTrigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-footer] button[aria-label="More"]',
    );
    expect(moreTrigger).not.toBeNull();
    act(() => {
      clickSidebarElement(moreTrigger!);
    });
    await flushSidebar();

    const moreItem = document.body.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-more] [data-web-shell-sidebar-custom-item="reports"]',
    );
    expect(moreItem).not.toBeNull();
    act(() => {
      clickSidebarElement(moreItem!);
    });
    await flushSidebar();
    expect(
      container.querySelector('[data-testid="reports-view"]'),
    ).not.toBeNull();
  });

  it.each([
    [false, 'item'],
    [true, 'item'],
    [false, 'renderer'],
    [true, 'renderer'],
  ])(
    'returns to visible chat with project features %s when removing the active %s',
    async (projectFeatures, removed) => {
      setProjectFeatures(projectFeatures);
      renderSessionsOverview.mockClear();
      const item = {
        id: 'analytics',
        label: 'Analytics',
        icon: <span>A</span>,
        renderContent: () => <div data-testid="analytics-view">Analytics</div>,
      };

      renderApp({
        sidebar: {
          primaryNav: { items: ['newTask'], customItems: [item] },
        },
      });
      await flushSidebar();

      act(() => {
        clickSidebarElement(
          container.querySelector<HTMLButtonElement>(
            '[data-web-shell-sidebar-custom-item="analytics"]',
          )!,
        );
      });
      await flushSidebar();
      expect(
        container.querySelector('[data-testid="analytics-view"]'),
      ).not.toBeNull();

      renderApp({
        sidebar: {
          primaryNav: {
            items: ['newTask'],
            customItems:
              removed === 'item' ? [] : [{ ...item, renderContent: undefined }],
          },
        },
      });
      await flushSidebar();
      expect(renderSessionsOverview).not.toHaveBeenCalled();
      expect(
        container.querySelector('[data-testid="inline-panel"]'),
      ).toBeNull();
      const transcript = container.querySelector('[data-testid="transcript"]');
      expect(transcript).not.toBeNull();
      expect(transcript?.closest('[aria-hidden="true"]')).toBeNull();
    },
  );

  it('supports action-only items without dismissing chat and isolates throws inside renderContent', async () => {
    const onAction = vi.fn();
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    try {
      renderApp({
        sidebar: {
          primaryNav: {
            items: ['newTask'],
            customItems: [
              {
                id: 'action-only',
                label: 'Action Only',
                icon: <span>X</span>,
                active: true,
                onClick: onAction,
              },
              {
                id: 'broken-panel',
                label: 'Broken Panel',
                icon: <span>!</span>,
                renderContent: () => {
                  throw new Error('custom view crash');
                },
              },
            ],
          },
        },
      });
      await flushSidebar();

      const actionBtn = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-sidebar-custom-item="action-only"]',
      );
      expect(actionBtn?.getAttribute('aria-current')).toBe('page');
      act(() => {
        clickSidebarElement(actionBtn!);
      });
      await flushSidebar();
      expect(onAction).toHaveBeenCalledTimes(1);
      expect(
        container.querySelector('[data-testid="inline-panel"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="transcript"]'),
      ).not.toBeNull();

      act(() => {
        clickSidebarElement(
          container.querySelector<HTMLButtonElement>(
            '[data-web-shell-sidebar-custom-item="broken-panel"]',
          )!,
        );
      });
      await flushSidebar();

      expect(container.querySelector('[data-web-shell-error]')).not.toBeNull();
      expect(
        container.querySelector('[data-web-shell-navigation-rail]'),
      ).not.toBeNull();

      act(() => {
        clickSidebarElement(
          container.querySelector<HTMLButtonElement>(
            '[data-web-shell-home-trigger]',
          )!,
        );
      });
      await flushSidebar();
      expect(container.querySelector('[data-web-shell-error]')).toBeNull();
      expect(
        container.querySelector('[data-testid="transcript"]'),
      ).not.toBeNull();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('preserves a custom panel after leaving a URL-routed page and returns to chat when removed', async () => {
    const customItems = [
      {
        id: 'bi-nav',
        label: 'BI Nav',
        icon: <span>B</span>,
        renderContent: () => <div data-testid="bi-nav-view">BI Nav</div>,
      },
    ];
    renderRoutedApp({
      primaryNav: { items: ['newTask', 'plugins'], customItems },
    });
    await flushSidebar();

    const pluginsButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-navigation-rail] button[aria-label="Plugins"]',
    );
    expect(pluginsButton).not.toBeNull();
    act(() => {
      clickSidebarElement(pluginsButton!);
    });
    await flushSidebar();
    expect(window.location.pathname).toBe('/plugins');
    expect(
      container.querySelector('[data-testid="plugins-manager-page"]'),
    ).not.toBeNull();

    const biButton = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-custom-item="bi-nav"]',
    );
    act(() => {
      clickSidebarElement(biButton!);
    });
    await flushSidebar();

    expect(window.location.pathname).toBe('/');
    expect(
      container.querySelector('[data-testid="bi-nav-view"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-custom-panel="bi-nav"]'),
    ).not.toBeNull();

    renderRoutedApp({ primaryNav: { items: ['newTask', 'plugins'] } });
    await flushSidebar();
    expect(window.location.pathname).toBe('/');
    expect(container.querySelector('[data-testid="inline-panel"]')).toBeNull();
    const transcript = container.querySelector('[data-testid="transcript"]');
    expect(transcript).not.toBeNull();
    expect(transcript?.closest('[aria-hidden="true"]')).toBeNull();
  });

  it.each([
    'keep open',
    'open another',
    'close',
    'navigate to settings',
  ] as const)(
    'honors the request to %s while workspace capabilities load',
    async (action) => {
      stableConnection.capabilities = undefined;
      stableWorkspace.capabilities = undefined;
      window.history.replaceState(null, '', '/plugins');
      const sidebar = {
        primaryNav: {
          items: ['newTask', 'plugins'] as const,
          customItems: [
            {
              id: 'bi-nav',
              label: 'BI Nav',
              icon: <span>B</span>,
              renderContent: () => <div>BI Nav</div>,
            },
            {
              id: 'reports',
              label: 'Reports',
              icon: <span>R</span>,
              renderContent: () => <div>Reports</div>,
            },
          ],
        },
      };
      const customPanel = () =>
        container.querySelector('[data-web-shell-custom-panel="bi-nav"]');
      renderRoutedApp(sidebar);
      await flushSidebar();

      act(() => {
        clickSidebarElement(
          container.querySelector<HTMLButtonElement>(
            '[data-web-shell-sidebar-custom-item="bi-nav"]',
          )!,
        );
      });
      await flushSidebar();
      expect(customPanel()).not.toBeNull();

      if (action === 'close') {
        act(() => {
          customPanel()!.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
          );
        });
        await flushSidebar();
        expect(customPanel()).toBeNull();
      } else if (action === 'navigate to settings') {
        act(() => {
          window.history.pushState(null, '', '/settings');
          window.dispatchEvent(new PopStateEvent('popstate'));
        });
      } else if (action === 'open another') {
        act(() => {
          clickSidebarElement(
            container.querySelector<HTMLButtonElement>(
              '[data-web-shell-sidebar-custom-item="reports"]',
            )!,
          );
        });
      }

      setProjectFeatures(true);
      renderRoutedApp(sidebar);
      await flushSidebar();
      if (action === 'keep open') {
        expect(customPanel()).not.toBeNull();
        expect(window.location.pathname).toBe('/');
      } else if (action === 'open another') {
        expect(customPanel()).toBeNull();
        expect(
          container.querySelector('[data-web-shell-custom-panel="reports"]'),
        ).not.toBeNull();
        expect(window.location.pathname).toBe('/');
      } else {
        expect(customPanel()).toBeNull();
        if (action === 'close') {
          expect(window.location.pathname).toBe('/');
          const transcript = container.querySelector(
            '[data-testid="transcript"]',
          );
          expect(transcript).not.toBeNull();
          expect(transcript?.closest('[aria-hidden="true"]')).toBeNull();
        } else {
          expect(window.location.pathname).toBe('/settings');
          expect(
            container
              .querySelector('[data-testid="inline-panel"]')
              ?.getAttribute('aria-label'),
          ).toBe('Settings');
        }
      }
    },
  );

  it('preserves mounted subtree across custom items sharing panelKey and syncs controlled activeCustomSidebarItemId', async () => {
    const mountSpy = vi.fn();
    const unmountSpy = vi.fn();
    const onActiveChange = vi.fn();
    let seenCompact: boolean | undefined;

    function SharedHostView({ route }: { route: string }) {
      useEffect(() => {
        mountSpy();
        return () => unmountSpy();
      }, []);
      return <div data-testid="shared-host" data-route={route} />;
    }

    const sidebar = {
      primaryNav: {
        items: ['newTask'] as const,
        customItems: [
          {
            id: 'alpha',
            label: 'Alpha',
            icon: <span>A</span>,
            panelKey: 'shared-host',
            renderContent: ({
              compact,
            }: {
              close: () => void;
              compact: boolean;
            }) => {
              seenCompact = compact;
              return <SharedHostView route="alpha" />;
            },
          },
          {
            id: 'beta',
            label: 'Beta',
            icon: <span>B</span>,
            panelKey: 'shared-host',
            renderContent: ({
              compact,
            }: {
              close: () => void;
              compact: boolean;
            }) => {
              seenCompact = compact;
              return <SharedHostView route="beta" />;
            },
          },
        ],
      },
    };

    renderApp({
      sidebar,
      activeCustomSidebarItemId: 'alpha',
      onActiveCustomSidebarItemChange: onActiveChange,
    });
    await flushSidebar();

    expect(
      container
        .querySelector('[data-testid="shared-host"]')
        ?.getAttribute('data-route'),
    ).toBe('alpha');
    expect(seenCompact).toBe(false);
    expect(mountSpy).toHaveBeenCalledTimes(1);
    expect(unmountSpy).not.toHaveBeenCalled();

    // Switching to another custom item with the same panelKey updates props without unmounting.
    renderApp({
      sidebar,
      activeCustomSidebarItemId: 'beta',
      onActiveCustomSidebarItemChange: onActiveChange,
    });
    await flushSidebar();

    expect(
      container
        .querySelector('[data-testid="shared-host"]')
        ?.getAttribute('data-route'),
    ).toBe('beta');
    expect(mountSpy).toHaveBeenCalledTimes(1);
    expect(unmountSpy).not.toHaveBeenCalled();

    // Closing via Home notifies onActiveCustomSidebarItemChange(null).
    onActiveChange.mockClear();
    act(() => {
      clickSidebarElement(
        container.querySelector<HTMLButtonElement>(
          '[data-web-shell-home-trigger]',
        )!,
      );
    });
    await flushSidebar();

    expect(onActiveChange).toHaveBeenCalledWith(null);
    expect(container.querySelector('[data-testid="shared-host"]')).toBeNull();
    expect(unmountSpy).toHaveBeenCalledTimes(1);
  });

  it('applies welcomeLayout="bottom-composer" on the root element and omits it by default', async () => {
    renderApp({});
    await flushSidebar();
    const defaultRoot = container.querySelector('[data-web-shell-root]');
    expect(
      defaultRoot?.getAttribute('data-web-shell-welcome-layout'),
    ).toBeNull();

    renderApp({ welcomeLayout: 'bottom-composer' });
    await flushSidebar();
    const bottomRoot = container.querySelector('[data-web-shell-root]');
    expect(bottomRoot?.getAttribute('data-web-shell-welcome-layout')).toBe(
      'bottom-composer',
    );
  });

  it('supports custom new-task label/icon, hiding session action controls, and top collapse toggle with footer disabled', async () => {
    renderApp({
      sidebar: {
        hideProjectHeader: true,
        hideSessionActionControls: true,
        showTopCollapseToggle: true,
        footer: false,
        primaryNav: {
          items: ['newTask'],
          newTaskLabel: 'New conversation',
          newTaskIcon: 'plus',
        },
      },
    });
    await flushSidebar();

    const newTaskBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New conversation"]',
    );
    expect(newTaskBtn).not.toBeNull();
    expect(newTaskBtn?.textContent).toContain('New conversation');
    expect(newTaskBtn?.querySelector('svg.lucide-plus')).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Select sessions"]'),
    ).toBeNull();

    const topCollapseBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-top-collapse]',
    );
    expect(topCollapseBtn).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-sidebar-collapse]'),
    ).toBeNull();

    act(() => {
      clickSidebarElement(topCollapseBtn!);
    });
    await flushSidebar();

    // Even with footer disabled, collapsing keeps an expand control reachable.
    const expandBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-collapse]',
    );
    expect(expandBtn).not.toBeNull();
    expect(expandBtn?.getAttribute('aria-label')).toBe('Expand');

    act(() => {
      clickSidebarElement(expandBtn!);
    });
    await flushSidebar();

    expect(
      container.querySelector('[data-web-shell-sidebar-top-collapse]'),
    ).not.toBeNull();
  });

  it('keeps an expand affordance when a visible footer omits the collapse item', async () => {
    renderApp({
      sidebar: {
        hideProjectHeader: true,
        showTopCollapseToggle: true,
        footer: { items: [] },
      },
    });
    await flushSidebar();

    const topCollapseBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-top-collapse]',
    );
    expect(topCollapseBtn).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-sidebar-collapse]'),
    ).toBeNull();

    act(() => {
      clickSidebarElement(topCollapseBtn!);
    });
    await flushSidebar();

    const expandBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-collapse]',
    );
    expect(expandBtn).not.toBeNull();
    expect(expandBtn?.getAttribute('aria-label')).toBe('Expand');

    act(() => {
      clickSidebarElement(expandBtn!);
    });
    await flushSidebar();

    expect(
      container.querySelector('[data-web-shell-sidebar-top-collapse]'),
    ).not.toBeNull();
  });

  it('renders the top collapse toggle when the brand header is hidden', async () => {
    renderApp({
      sidebar: {
        branding: false,
        showTopCollapseToggle: true,
        footer: false,
      },
    });
    await flushSidebar();

    const topCollapseBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-top-collapse]',
    );
    expect(topCollapseBtn).not.toBeNull();

    act(() => {
      clickSidebarElement(topCollapseBtn!);
    });
    await flushSidebar();

    const expandBtn = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-sidebar-collapse]',
    );
    expect(expandBtn).not.toBeNull();
    expect(expandBtn?.getAttribute('aria-label')).toBe('Expand');

    act(() => {
      clickSidebarElement(expandBtn!);
    });
    await flushSidebar();

    expect(
      container.querySelector('[data-web-shell-sidebar-top-collapse]'),
    ).not.toBeNull();
  });
});
