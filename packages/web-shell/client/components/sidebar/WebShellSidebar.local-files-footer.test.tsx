// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type Root } from 'react';
import { createRoot } from 'react-dom/client';
import { StandaloneContext } from '../../config/standalone';
import {
  connectDesktopRelay,
  disconnectDesktopRelay,
  probeDesktopRelay,
} from '../../desktop-relay/desktop-relay-client';
import type { WebShellSidebarFooterItem } from './WebShellSidebar';
import {
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
  installSidebarDomShims,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  workspaceBaseUrl: '',
  connection: { capabilities: undefined },
});
const { connection, workspace } = mocks;

// Counts every mount of the browser-local bridge hook. The sidebar gate is the
// only thing between a remote daemon and a client directory, so pin the hook
// itself and not just the absent trigger: a refactor that hoisted the hook out
// of LocalFilesControl would keep the trigger assertions green while the bridge
// registered for a remote daemon.
const bridgeHookCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock('../../desktop-relay/desktop-relay-client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  probeDesktopRelay: vi.fn(),
  connectDesktopRelay: vi.fn(),
  disconnectDesktopRelay: vi.fn(),
}));

vi.mock('../../local-files/useLocalFilesBridge', () => ({
  useLocalFilesBridge: () => {
    bridgeHookCalls.count += 1;
    return {
      status: { phase: 'idle', blocker: null },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
  },
}));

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
const { DEFAULT_FOOTER_ITEMS, WebShellSidebar, resolveDefaultFooterItems } =
  await import('./WebShellSidebar');

installSidebarDomShims();

const LOCAL_FILES_LABEL = 'Local files';
const DESKTOP_RELAY_LABEL = 'Use this computer';

let root: Root;
let container: HTMLDivElement;

function renderSidebar(
  footer?: {
    items: readonly WebShellSidebarFooterItem[];
  },
  standalone = false,
  layout?: 'single' | 'rail',
) {
  act(() => {
    root.render(
      <StandaloneContext.Provider value={standalone}>
        <I18nProvider language="en">
          <WebShellSidebar
            layout={layout}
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
            onLeaveCurrentStandaloneForDelete={async () => false}
            onLoadSession={vi.fn()}
            onError={() => {}}
            footer={footer}
          />
        </I18nProvider>
      </StandaloneContext.Provider>,
    );
  });
}

function localFilesTrigger(): HTMLElement | null {
  return container.querySelector(`button[aria-label="${LOCAL_FILES_LABEL}"]`);
}

function desktopRelayTrigger(): HTMLElement | null {
  return container.querySelector(`button[aria-label="${DESKTOP_RELAY_LABEL}"]`);
}

function setDesktopShell(enabled: boolean) {
  const win = window as unknown as { __TAURI__?: unknown };
  if (enabled) {
    win.__TAURI__ = { core: { invoke: vi.fn().mockResolvedValue(undefined) } };
  } else {
    delete win.__TAURI__;
  }
}

// The default footer now gates the relay on a macOS desktop, so the suites
// that exercise its probe/connect flow must present a mac rather than jsdom's
// empty platform. Define own props shadowing the prototype getters; deleting
// them in afterEach restores jsdom's defaults.
const PLATFORM_KEYS = [
  'userAgent',
  'platform',
  'maxTouchPoints',
  'userAgentData',
] as const;

function stubNavigatorPlatform(nav: Record<string, unknown>): void {
  // Define every key, including absent ones as undefined, so a stub cannot
  // inherit a stale userAgentData/platform from the beforeEach mac default.
  for (const key of PLATFORM_KEYS) {
    Object.defineProperty(window.navigator, key, {
      value: nav[key],
      configurable: true,
    });
  }
}

function restoreNavigatorPlatform(): void {
  for (const key of PLATFORM_KEYS) {
    delete (window.navigator as unknown as Record<string, unknown>)[key];
  }
}

const MAC_DESKTOP = {
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  platform: 'MacIntel',
  maxTouchPoints: 0,
  userAgentData: { platform: 'macOS', mobile: false },
};

const IPHONE = {
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  platform: 'iPhone',
  maxTouchPoints: 5,
};

const ANDROID_CHROME = {
  userAgent:
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36',
  platform: 'Linux armv8l',
  maxTouchPoints: 5,
  userAgentData: { platform: 'Android', mobile: true },
};

const LINUX_DESKTOP = {
  userAgent:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  platform: 'Linux x86_64',
  maxTouchPoints: 0,
};

beforeEach(() => {
  window.localStorage.clear();
  workspace.baseUrl = window.location.origin;
  workspace.capabilities = undefined;
  vi.mocked(probeDesktopRelay)
    .mockReset()
    .mockResolvedValue({ kind: 'missing' });
  vi.mocked(disconnectDesktopRelay).mockReset().mockResolvedValue(true);
  vi.mocked(connectDesktopRelay).mockReset();
  connection.sessionId = null;
  bridgeHookCalls.count = 0;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  setDesktopShell(false);
  stubNavigatorPlatform(MAC_DESKTOP);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
  restoreNavigatorPlatform();
  delete (window as unknown as { showDirectoryPicker?: unknown })
    .showDirectoryPicker;
  setDesktopShell(false);
});

describe('local files footer entry', () => {
  it('is offered by default in a plain browser', () => {
    renderSidebar();
    expect(localFilesTrigger()).not.toBeNull();
  });

  it('is hidden by default inside the desktop shell', () => {
    setDesktopShell(true);
    renderSidebar();
    expect(localFilesTrigger()).toBeNull();
  });

  it('stays reachable in the desktop shell when explicitly configured', () => {
    setDesktopShell(true);
    renderSidebar({ items: ['localFiles'] });
    expect(localFilesTrigger()).not.toBeNull();
  });

  it('renders an inline menu label and trailing chevron inside the desktop rail More menu', () => {
    renderSidebar(undefined, true, 'rail');
    const moreTrigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    )!;
    expect(moreTrigger).not.toBeNull();
    act(() => moreTrigger.click());
    const moreMenu = document.querySelector('[data-web-shell-sidebar-more]')!;
    expect(moreMenu).not.toBeNull();
    const trigger = moreMenu.querySelector<HTMLButtonElement>(
      `button[aria-label="${LOCAL_FILES_LABEL}"]`,
    )!;
    expect(trigger).not.toBeNull();
    expect(
      trigger.closest('[data-web-shell-more-section="bridge"]'),
    ).not.toBeNull();
    expect(
      trigger.querySelector('[data-web-shell-more-label]')?.textContent,
    ).toBe(LOCAL_FILES_LABEL);
    expect(trigger.querySelectorAll('svg').length).toBeGreaterThanOrEqual(2);
  });
});

describe('desktop relay footer entry', () => {
  it('cancels pending approval on a session switch and ignores its late result', async () => {
    vi.stubGlobal('isSecureContext', true);
    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    connection.sessionId = 'requesting-session';
    vi.mocked(probeDesktopRelay).mockResolvedValue({
      kind: 'ready',
      version: '0.1.7',
    });
    let finish!: (value: { ok: false; code: string }) => void;
    vi.mocked(connectDesktopRelay).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    renderSidebar();
    await act(async () => desktopRelayTrigger()?.click());
    const connect = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Connect this computer',
    );
    expect(connect).toBeDefined();
    await act(async () => connect?.click());
    const signal = vi.mocked(connectDesktopRelay).mock.calls[0]?.[2];
    expect(signal?.aborted).toBe(false);
    connection.sessionId = 'new-session';
    renderSidebar();
    expect(signal?.aborted).toBe(true);
    await act(async () => finish({ ok: false, code: 'denied' }));
    expect(document.body.textContent).not.toContain('The request was declined');
  });

  it('keeps a live relay revocable after switching to an unsupported daemon', async () => {
    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    vi.mocked(probeDesktopRelay).mockResolvedValue({
      kind: 'ready',
      version: '0.1.6',
      active: {
        sessionId: 'approved-session',
        daemonUrl: workspace.baseUrl,
        phase: 'connected',
      },
    });
    renderSidebar();
    await act(async () => desktopRelayTrigger()?.click());
    workspace.capabilities = { features: [] };
    renderSidebar();
    expect(desktopRelayTrigger()).not.toBeNull();
    const disconnect = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Disconnect',
    );
    expect(disconnect).toBeDefined();
    vi.mocked(probeDesktopRelay).mockResolvedValue({
      kind: 'ready',
      version: '0.1.6',
    });
    await act(async () => disconnect?.click());
    expect(disconnectDesktopRelay).toHaveBeenCalledOnce();
    expect(desktopRelayTrigger()).toBeNull();
  });

  it('is hidden until the daemon advertises the reverse tool channel', () => {
    renderSidebar();
    expect(desktopRelayTrigger()).toBeNull();
    expect(probeDesktopRelay).not.toHaveBeenCalled();

    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    renderSidebar();
    expect(desktopRelayTrigger()).not.toBeNull();
  });

  it('stays available when a host explicitly configures it', () => {
    renderSidebar({ items: ['desktopRelay'] });
    expect(desktopRelayTrigger()).not.toBeNull();
  });

  it('renders an inline menu label and trailing chevron inside the desktop rail More menu', () => {
    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    renderSidebar(undefined, true, 'rail');
    const moreTrigger = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-rail-more-trigger]',
    )!;
    expect(moreTrigger).not.toBeNull();
    act(() => moreTrigger.click());
    const moreMenu = document.querySelector('[data-web-shell-sidebar-more]')!;
    expect(moreMenu).not.toBeNull();
    const trigger = moreMenu.querySelector<HTMLButtonElement>(
      `button[aria-label="${DESKTOP_RELAY_LABEL}"]`,
    )!;
    expect(trigger).not.toBeNull();
    expect(
      trigger.closest('[data-web-shell-more-section="bridge"]'),
    ).not.toBeNull();
    expect(
      trigger.querySelector('[data-web-shell-more-label]')?.textContent,
    ).toBe(DESKTOP_RELAY_LABEL);
    expect(trigger.querySelectorAll('svg').length).toBeGreaterThanOrEqual(2);
  });

  it('is hidden by default inside the desktop shell', () => {
    setDesktopShell(true);
    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    renderSidebar();
    expect(desktopRelayTrigger()).toBeNull();
  });

  it('is withheld when the selected daemon is not the page origin', () => {
    workspace.baseUrl = 'https://remote.example';
    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    renderSidebar();
    expect(desktopRelayTrigger()).toBeNull();
    expect(probeDesktopRelay).not.toHaveBeenCalled();
  });
});

it('withholds browser-local files on a remote daemon for standalone and embedded hosts alike', () => {
  workspace.baseUrl = 'https://remote.example';
  renderSidebar(undefined, true);
  expect(localFilesTrigger()).toBeNull();
  // The gate keys on the connected daemon's origin, never on how the page is
  // hosted, so an embedded shell pointed at a remote daemon withholds the
  // bridge too — a client directory must not be handed to a remote daemon.
  renderSidebar();
  expect(localFilesTrigger()).toBeNull();
  // Not merely hidden: the bridge hook never ran, so nothing registered,
  // opened a WebSocket, or restored a directory handle for that origin.
  // `https://` matters here — a remote secure context is exactly the case
  // where the File System Access API would otherwise be available.
  expect(bridgeHookCalls.count).toBe(0);
  workspace.baseUrl = window.location.origin;
  renderSidebar(undefined, true);
  expect(localFilesTrigger()).not.toBeNull();
  expect(bridgeHookCalls.count).toBeGreaterThan(0);
});

describe('platform-aware default footer', () => {
  it('keeps both bridges on a macOS desktop', () => {
    stubNavigatorPlatform(MAC_DESKTOP);
    const items = resolveDefaultFooterItems();
    expect(items).toEqual(DEFAULT_FOOTER_ITEMS);
    expect(items).toContain('localFiles');
    expect(items).toContain('desktopRelay');
  });

  it('drops only the relay on a non-mac desktop', () => {
    stubNavigatorPlatform(LINUX_DESKTOP);
    const items = resolveDefaultFooterItems();
    expect(items).toContain('settings');
    expect(items).toContain('collapse');
    expect(items).toContain('localFiles');
    expect(items).not.toContain('desktopRelay');
  });

  it('drops both bridges on a phone', () => {
    stubNavigatorPlatform(IPHONE);
    const items = resolveDefaultFooterItems();
    expect(items).toContain('settings');
    expect(items).toContain('collapse');
    expect(items).not.toContain('localFiles');
    expect(items).not.toContain('desktopRelay');
  });

  it('filters a smaller host fallback without replacing its other entries', () => {
    stubNavigatorPlatform(IPHONE);
    expect(
      resolveDefaultFooterItems([
        'settings',
        'localFiles',
        'desktopRelay',
        'collapse',
      ]),
    ).toEqual(['settings', 'collapse']);
  });

  it('drops both bridges inside the desktop shell', () => {
    setDesktopShell(true);
    const items = resolveDefaultFooterItems();
    expect(items).not.toContain('localFiles');
    expect(items).not.toContain('desktopRelay');
  });

  it('hides both triggers and never mounts the bridge or probes on a phone', () => {
    stubNavigatorPlatform(IPHONE);
    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    connection.sessionId = 's1';
    renderSidebar();
    expect(localFilesTrigger()).toBeNull();
    expect(desktopRelayTrigger()).toBeNull();
    expect(bridgeHookCalls.count).toBe(0);
    expect(probeDesktopRelay).not.toHaveBeenCalled();
  });

  it('keeps local files but hides the relay on a Linux desktop', () => {
    stubNavigatorPlatform(LINUX_DESKTOP);
    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    renderSidebar();
    expect(localFilesTrigger()).not.toBeNull();
    expect(desktopRelayTrigger()).toBeNull();
  });

  it('honors an explicit footer.items override on a phone', () => {
    stubNavigatorPlatform(IPHONE);
    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    renderSidebar({ items: ['localFiles', 'desktopRelay'] });
    expect(localFilesTrigger()).not.toBeNull();
    expect(desktopRelayTrigger()).not.toBeNull();
  });

  it('keeps the local-files trigger on a phone paired over plain http', () => {
    stubNavigatorPlatform(ANDROID_CHROME);
    vi.stubGlobal('isSecureContext', false);
    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    connection.sessionId = 's1';
    renderSidebar();
    // The picker is [SecureContext]-only, so its absence here is the origin's
    // doing; the entry must survive to carry the panel's HTTPS remedy.
    expect(localFilesTrigger()).not.toBeNull();
    expect(desktopRelayTrigger()).toBeNull();
    expect(probeDesktopRelay).not.toHaveBeenCalled();
  });

  it('keeps local files but hides the relay on Android Chrome when showDirectoryPicker is available', () => {
    stubNavigatorPlatform(ANDROID_CHROME);
    (
      window as unknown as { showDirectoryPicker?: unknown }
    ).showDirectoryPicker = vi.fn();
    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    renderSidebar();
    expect(localFilesTrigger()).not.toBeNull();
    expect(desktopRelayTrigger()).toBeNull();
    expect(probeDesktopRelay).not.toHaveBeenCalled();
  });
});

describe('footer helper module direction', () => {
  it('keeps footerDefaults free of any back-edge to WebShellSidebar', () => {
    const source = readFileSync(
      resolve(__dirname, 'footerDefaults.ts'),
      'utf8',
    );
    // Strip comments rather than scan line-anchored statements: a multi-line
    // `import type {\n X,\n} from './WebShellSidebar'` puts the specifier on a
    // line that does not start with `import`, so a per-line scan would miss the
    // very form Prettier produces. Commented-out imports must still not count.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    expect(code).toContain('resolveDefaultFooterItems');
    expect(code).not.toContain('./WebShellSidebar');
  });
});
