// @vitest-environment jsdom

import { act, useContext, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonProductSessionContext } from '@qwen-code/web-shell/daemon-react-sdk';
import type { WebShellProps } from './App';
import {
  ALL_CHAT_HEADER_ITEMS,
  type WebShellChatHeaderItem,
  type WebShellRightPanelItem,
} from './customization';
import { createJavaManagedAgentProvider } from './components/managed/java-managed-agent-provider';
import { useBrowserNotificationSettings } from './browser-turn-notifications';
import type { WebShellResolvedBrand } from './brandContext';
import { extractInlineScript, readIndexHtml } from './test/indexHtmlTestUtils';
import { PromptLinkContext } from './config/standalone';
import type { ParsedPromptLink } from './utils/prompt-link';

interface CapturedWorkspaceSessionProps {
  urlNavigation?: { basePath?: string };
  sessionId?: string;
  workspaceId?: string;
  sessionContext?: DaemonProductSessionContext;
  chromeTheme?: WebShellProps['theme'];
  chromeLanguage?: WebShellProps['language'];
  webShellProps: WebShellProps;
}

const testState = vi.hoisted(() => ({
  props: undefined as CapturedWorkspaceSessionProps | undefined,
  notificationEnabled: undefined as boolean | undefined,
  promptLink: undefined as
    | { link: ParsedPromptLink; dismiss: () => void }
    | null
    | undefined,
  throwOnRender: false,
  tokenSurvivesReload: true,
  renderCount: 0,
}));

vi.mock('react-dom/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-dom/client')>()),
  default: { createRoot: () => ({ render: vi.fn() }) },
}));
vi.mock('./ManagedAgentWebShell', () => ({ ManagedAgentWebShell: () => null }));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonWorkspaceProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('./components/WorkspaceSessionProvider', () => ({
  WorkspaceSessionProvider: (props: CapturedWorkspaceSessionProps) => {
    testState.renderCount += 1;
    if (testState.throwOnRender) {
      throw new Error('render boom');
    }
    testState.props = props;
    testState.notificationEnabled = useBrowserNotificationSettings()?.enabled;
    testState.promptLink = useContext(PromptLinkContext);
    return null;
  },
}));
vi.mock('./config/daemon', () => ({
  getDaemonBaseUrl: () => '',
  getFanoutOrigins: () => [],
  syncFanoutParams: vi.fn(),
  getAllowedDaemonOrigin: (value: string) => value,
  confirmDaemonTarget: vi.fn(),
  isKnownDaemonTarget: () => false,
  getDaemonToken: () => 'token',
  hasReloadSurvivableDaemonToken: () => testState.tokenSurvivesReload,
  navigateToDaemon: vi.fn(),
  persistDaemonToken: vi.fn(),
  removeDaemonTokenFromUrl: vi.fn(),
  waitForDaemonTokenMessage: vi.fn(),
}));

import {
  LocalStandaloneApp,
  resolvePromptLinkBoot,
  StandaloneApp,
} from './main';

describe('resolvePromptLinkBoot', () => {
  const link: ParsedPromptLink = { text: 'hello', removed: 0 };

  it('takes and applies prompt links for the local default target', () => {
    const take = vi.fn(() => link);
    expect(
      resolvePromptLinkBoot(take, {
        managedApp: false,
        requestedDaemonTarget: '',
      }),
    ).toEqual({ initialPromptLink: link, promptLinksEnabled: true });
    expect(take).toHaveBeenCalledOnce();
  });

  it('scrubs but ignores prompt links when another daemon target is requested', () => {
    const take = vi.fn(() => link);
    expect(
      resolvePromptLinkBoot(take, {
        managedApp: false,
        requestedDaemonTarget: 'https://other.example',
      }),
    ).toEqual({ initialPromptLink: undefined, promptLinksEnabled: false });
    expect(take).toHaveBeenCalledOnce();
  });

  it('ignores prompt links in the managed host without consuming the fragment', () => {
    const take = vi.fn(() => link);
    expect(
      resolvePromptLinkBoot(take, {
        managedApp: true,
        requestedDaemonTarget: '',
      }),
    ).toEqual({ initialPromptLink: undefined, promptLinksEnabled: false });
    expect(take).not.toHaveBeenCalled();
  });
});

describe('StandaloneApp', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    testState.props = undefined;
    testState.promptLink = undefined;
    testState.throwOnRender = false;
    testState.tokenSurvivesReload = true;
    testState.renderCount = 0;
    delete (window as Window & { __QWEN_CODE_MACOS_TITLEBAR__?: boolean })
      .__QWEN_CODE_MACOS_TITLEBAR__;
    window.history.replaceState(null, '', '/');
    // jsdom's document is shared across the file; never let one test's
    // document chrome leak into the next test's assertions.
    document.documentElement.classList.remove(
      'theme-dark',
      'theme-light',
      'dark',
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    delete (window as unknown as { showDirectoryPicker?: unknown })
      .showDirectoryPicker;
    vi.unstubAllGlobals();
    // A failing assertion mid-test must not leak the console.error spy into
    // later tests in this file.
    vi.restoreAllMocks();
  });

  it('provides the initial prompt link and follows same-document fragment links', () => {
    const initial: ParsedPromptLink = {
      text: 'first',
      removed: 0,
    };
    act(() =>
      root.render(
        <LocalStandaloneApp
          token="token"
          initialPromptLink={initial}
          promptLinksEnabled
        />,
      ),
    );
    expect(testState.promptLink?.link).toEqual(initial);
    act(() => {
      window.history.replaceState(null, '', '/#prompt=second');
      window.dispatchEvent(new Event('hashchange'));
    });
    expect(testState.promptLink?.link).toMatchObject({ text: 'second' });
    act(() => testState.promptLink?.dismiss());
    expect(testState.promptLink).toBeNull();
  });

  it('ignores and scrubs prompt fragments when prompt links are disabled', () => {
    const initial: ParsedPromptLink = { text: 'first', removed: 0 };
    act(() =>
      root.render(
        <LocalStandaloneApp
          token="token"
          initialPromptLink={initial}
          promptLinksEnabled={false}
        />,
      ),
    );
    act(() => {
      window.history.replaceState(null, '', '/#prompt=second');
      window.dispatchEvent(new Event('hashchange'));
    });
    expect(testState.promptLink?.link).toEqual(initial);
    expect(window.location.hash).toBe('');
  });

  it.each([undefined, false, true])(
    'passes the deployment upgrade setting (%s) through to App',
    (enableDeploymentUpgrade) => {
      act(() =>
        root.render(
          <StandaloneApp
            daemonToken="token"
            enableDeploymentUpgrade={enableDeploymentUpgrade}
          />,
        ),
      );
      expect(testState.props?.webShellProps).toMatchObject({
        enableDeploymentUpgrade,
      });
    },
  );

  it('enables the tool calls entry in the standalone app', () => {
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    expect(testState.props?.webShellProps.showToolCalls).toBe(true);
  });

  it('offers the sidebar defaults, including Agents, in the standalone shell', () => {
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    const sidebar = testState.props?.webShellProps.sidebar;
    const items =
      sidebar && typeof sidebar === 'object' ? sidebar.primaryNav?.items : [];
    expect(items).toContain('agents');
  });

  it('omits browser-local bridges from a phone with a desktop-site UA', () => {
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
      platform: 'iPhone',
      maxTouchPoints: 5,
    });
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    const phoneSidebar = testState.props?.webShellProps.sidebar;
    const phoneItems =
      phoneSidebar &&
      typeof phoneSidebar === 'object' &&
      phoneSidebar.footer &&
      typeof phoneSidebar.footer === 'object'
        ? phoneSidebar.footer.items
        : undefined;
    expect(phoneItems).not.toContain('localFiles');
    expect(phoneItems).not.toContain('desktopRelay');

    // The mount-time snapshot must not change when navigator later looks Mac.
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      userAgentData: { platform: 'macOS', mobile: false },
    });
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    const laterMacSidebar = testState.props?.webShellProps.sidebar;
    const laterMacItems =
      laterMacSidebar &&
      typeof laterMacSidebar === 'object' &&
      laterMacSidebar.footer &&
      typeof laterMacSidebar.footer === 'object'
        ? laterMacSidebar.footer.items
        : undefined;
    expect(laterMacItems).not.toContain('localFiles');
    expect(laterMacItems).not.toContain('desktopRelay');
  });

  it('keeps browser-local bridges available on a macOS desktop', () => {
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      userAgentData: { platform: 'macOS', mobile: false },
    });
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    const macSidebar = testState.props?.webShellProps.sidebar;
    const macItems =
      macSidebar &&
      typeof macSidebar === 'object' &&
      macSidebar.footer &&
      typeof macSidebar.footer === 'object'
        ? macSidebar.footer.items
        : undefined;
    expect(macItems).toContain('localFiles');
    expect(macItems).toContain('desktopRelay');
  });

  it('keeps localFiles but omits desktopRelay on Android Chrome with showDirectoryPicker', () => {
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36',
      platform: 'Linux armv8l',
      maxTouchPoints: 5,
      userAgentData: { platform: 'Android', mobile: true },
    });
    (
      window as unknown as { showDirectoryPicker?: unknown }
    ).showDirectoryPicker = vi.fn();
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    const androidSidebar = testState.props?.webShellProps.sidebar;
    const androidItems =
      androidSidebar &&
      typeof androidSidebar === 'object' &&
      androidSidebar.footer &&
      typeof androidSidebar.footer === 'object'
        ? androidSidebar.footer.items
        : undefined;
    expect(androidItems).toContain('localFiles');
    expect(androidItems).not.toContain('desktopRelay');
  });

  it('offers every right-panel item, including Change overview, in the standalone shell', () => {
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    const items = testState.props?.webShellProps.rightPanel?.items ?? [];
    // The shipped standalone entry must list every WebShellRightPanelItem;
    // the explicit list wins over App's default, so omitting an entry here
    // (e.g. changeOverview) makes that whole feature unreachable. The
    // expectation is exhaustive BY TYPE: a new union member missing from this
    // Record is a type error, where a hand-copied array would stay green.
    const EXPECTED: Record<WebShellRightPanelItem, true> = {
      files: true,
      review: true,
      sideTask: true,
      terminal: true,
      webPreview: true,
      trajectory: true,
      changeOverview: true,
    };
    for (const item of Object.keys(EXPECTED) as WebShellRightPanelItem[]) {
      expect(items).toContain(item);
    }
  });

  it('offers every chat-header item, including sessionPr, in the standalone shell', () => {
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    const items = testState.props?.webShellProps.header?.items ?? [];
    // The exhaustive record lives in production code so `tsc` checks it;
    // this loop only pins that the shipped shell actually passes every key.
    for (const item of Object.keys(
      ALL_CHAT_HEADER_ITEMS,
    ) as WebShellChatHeaderItem[]) {
      expect(items).toContain(item);
    }
  });

  it('reloads the page when the root error fallback retry is clicked', () => {
    testState.throwOnRender = true;
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    // The boundary logs the caught error; keep the test output clean.
    vi.spyOn(console, 'error').mockImplementation(() => {});

    act(() => root.render(<StandaloneApp daemonToken="token" />));

    const retry = container.querySelector('button');
    expect(retry?.textContent).toBe('Reload page');
    expect(reload).not.toHaveBeenCalled();

    act(() => {
      retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('falls back to an in-place reset when the token cannot survive a reload', () => {
    testState.throwOnRender = true;
    testState.tokenSurvivesReload = false;
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    act(() => root.render(<StandaloneApp daemonToken="token" />));

    const retry = container.querySelector('button');
    expect(retry?.textContent).toBe('Try again');
    // React replays a throwing render before the boundary catches it, so pin
    // the delta across the retry, not an absolute render count.
    const rendersBeforeRetry = testState.renderCount;

    // The transient cause is gone by the time the user retries.
    testState.throwOnRender = false;
    act(() => {
      retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(reload).not.toHaveBeenCalled();
    expect(testState.renderCount).toBeGreaterThan(rendersBeforeRetry);
    expect(container.querySelector('button')).toBeNull();
  });

  it('reloads even without a survivable token when no token was resolved at boot', () => {
    // Tokenless trusted loopback: nothing a reload could strand.
    testState.throwOnRender = true;
    testState.tokenSurvivesReload = false;
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    act(() => root.render(<StandaloneApp daemonToken={undefined} />));

    const retry = container.querySelector('button');
    expect(retry?.textContent).toBe('Reload page');
    expect(reload).not.toHaveBeenCalled();

    act(() => {
      retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('carries the live theme and language across a reload retry', () => {
    window.history.replaceState(null, '', '/?theme=light&language=zh-CN');
    act(() => root.render(<StandaloneApp daemonToken="token" />));

    // Boot consumes the one-shot params, then strips them from the URL.
    expect(window.location.search).not.toContain('theme=');
    expect(testState.props?.webShellProps.theme).toBe('light');
    expect(testState.props?.webShellProps.language).toBe('zh-CN');

    window.history.replaceState(
      window.history.state,
      '',
      '/session/session-2?workspace=workspace-1',
    );
    testState.throwOnRender = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    act(() => root.render(<StandaloneApp daemonToken="token" />));

    // Stub after the last navigation so the snapshot href is current —
    // the handler builds the reload URL from window.location.href.
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    const replaceState = vi.spyOn(window.history, 'replaceState');

    const retry = container.querySelector('button');
    expect(retry?.textContent).toBe('重新加载');

    act(() => {
      retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(reload).toHaveBeenCalledTimes(1);
    const reloadUrl = String(replaceState.mock.calls.at(-1)?.[2]);
    expect(reloadUrl).toContain('theme=light');
    expect(reloadUrl).toContain('language=zh-CN');
    // The reload must land on the live session URL, not a stale snapshot.
    expect(reloadUrl).toContain('session-2');
    expect(reloadUrl).toContain('workspace=workspace-1');
  });

  it('provides the browser theme while allowing daemon language settings', () => {
    window.localStorage.clear();
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
    act(() => root.render(<StandaloneApp daemonToken="token" />));

    expect(testState.props?.webShellProps.theme).toBe('light');
    expect(testState.props?.webShellProps.language).toBeUndefined();
    expect(testState.props?.chromeTheme).toBe('light');
    expect(testState.props?.chromeLanguage).toBe('zh-CN');
    expect(document.documentElement.classList.contains('theme-light')).toBe(
      true,
    );
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('keeps the stored theme and language as the entry opinion', () => {
    // Regression guard for the host-override contract: a value the user
    // previously chose in-app must keep winning over settings.json.
    window.localStorage.setItem('qwen-code-web-shell-theme', 'light');
    window.localStorage.setItem('qwen-code-web-shell-language', 'zh-CN');
    act(() => root.render(<StandaloneApp daemonToken="token" />));

    expect(testState.props?.webShellProps.theme).toBe('light');
    expect(testState.props?.webShellProps.language).toBe('zh-CN');
    window.localStorage.clear();
  });

  it('keeps the document theme local while syncing the resolved language', () => {
    window.localStorage.clear();
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    expect(testState.props?.webShellProps.onThemeResolved).toBeUndefined();
    expect(testState.props?.chromeTheme).toBe('light');
    expect(window.localStorage.getItem('qwen-code-web-shell-theme')).toBeNull();

    act(() => {
      testState.props?.webShellProps.onLanguageResolved?.('zh-CN');
    });

    expect(testState.props?.webShellProps.language).toBeUndefined();
    expect(testState.props?.chromeLanguage).toBe('zh-CN');
    expect(
      window.localStorage.getItem('qwen-code-web-shell-language'),
    ).toBeNull();
  });

  it('adopts and persists an in-app theme choice as the entry opinion', () => {
    window.localStorage.clear();
    act(() => root.render(<StandaloneApp daemonToken="token" />));

    act(() => {
      testState.props?.webShellProps.onThemeChange?.('light');
    });

    expect(testState.props?.webShellProps.theme).toBe('light');
    expect(window.localStorage.getItem('qwen-code-web-shell-theme')).toBe(
      'light',
    );
    expect(document.documentElement.classList.contains('theme-light')).toBe(
      true,
    );
    window.localStorage.clear();
  });

  it.each([
    [null, true],
    ['false', false],
    ['true', true],
  ])(
    'uses the standalone default unless the browser has saved %s',
    (stored, enabled) => {
      vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(stored);
      act(() => root.render(<StandaloneApp daemonToken="token" />));
      expect(testState.notificationEnabled).toBe(enabled);
    },
  );

  it('delegates URL ownership to the shared provider boundary', () => {
    window.history.replaceState(null, '', '/settings?instanceId=kept');
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    expect(testState.props?.urlNavigation).toEqual({ basePath: '' });
    expect(testState.props?.sessionId).toBeUndefined();
    expect(testState.props?.webShellProps.onSessionIdChange).toBeUndefined();
    expect(window.location.pathname).toBe('/settings');
    expect(window.location.search).toBe('?instanceId=kept');
  });

  it('reserves a draggable title bar only when the macOS shell requests it', () => {
    (
      window as Window & { __QWEN_CODE_MACOS_TITLEBAR__?: boolean }
    ).__QWEN_CODE_MACOS_TITLEBAR__ = true;

    act(() => root.render(<StandaloneApp daemonToken="token" />));

    expect(testState.props?.webShellProps.className).toBe(
      'qwen-code-macos-titlebar',
    );
    expect(container.querySelector('[data-tauri-drag-region]')).not.toBeNull();
  });
});

describe('StandaloneApp brand', () => {
  const BRAND_STORAGE_KEY = 'qwen-code-web-shell-brand';
  let container: HTMLDivElement;
  let root: Root;
  let icon: HTMLLinkElement;

  beforeEach(() => {
    testState.props = undefined;
    window.history.replaceState(null, '', '/');
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    icon = document.createElement('link');
    icon.rel = 'icon';
    icon.setAttribute('href', 'data:image/svg+xml,BUILT-IN');
    document.head.appendChild(icon);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    icon.remove();
    window.localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function resolveBrand(brand: WebShellResolvedBrand): void {
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    act(() => {
      testState.props?.webShellProps.onBrandResolved?.(brand);
    });
  }

  function readCachedBrand(): unknown {
    const raw = window.localStorage.getItem(BRAND_STORAGE_KEY);
    return raw === null ? null : JSON.parse(raw);
  }

  it('applies the brand name to the document title and caches it', () => {
    resolveBrand({ name: 'QiuQiu Code' });

    expect(document.title).toBe('QiuQiu Code Web chat');
    expect(readCachedBrand()).toEqual({ title: 'QiuQiu Code Web chat' });
  });

  it('applies the logo to the favicon and caches both', () => {
    resolveBrand({
      name: 'QiuQiu Code',
      logoDataUri: 'data:image/svg+xml,LOGO',
    });

    expect(icon.getAttribute('href')).toBe('data:image/svg+xml,LOGO');
    expect(readCachedBrand()).toEqual({
      title: 'QiuQiu Code Web chat',
      logo: 'data:image/svg+xml,LOGO',
    });
  });

  it('restores the built-in title and clears the cache when no brand is configured', () => {
    window.localStorage.setItem(
      BRAND_STORAGE_KEY,
      JSON.stringify({
        title: 'QiuQiu Code Web chat',
        logo: 'data:image/svg+xml,LOGO',
      }),
    );

    resolveBrand({});

    expect(document.title).toBe('Qwen Code Web chat');
    expect(readCachedBrand()).toBeNull();
  });

  it('does not write a cache entry for the built-in brand', () => {
    resolveBrand({});

    expect(readCachedBrand()).toBeNull();
  });

  it('leaves the favicon alone when only a name is configured', () => {
    // `ui.brand.name` with no logoPath is the common white-label config. If the
    // guard that keeps a logo-less brand from touching the favicon is dropped,
    // `link.href = undefined` writes the literal string "undefined" into the
    // href and blanks the tab icon.
    resolveBrand({ name: 'QiuQiu Code' });

    expect(document.title).toBe('QiuQiu Code Web chat');
    expect(icon.getAttribute('href')).toBe('data:image/svg+xml,BUILT-IN');
  });

  it('derives the built-in title from the document, not from a parallel literal', () => {
    // The flash-free default works only while `webShellDocumentTitle(undefined)`
    // in main.tsx exactly equals index.html's static <title>. Check the two
    // copies against each other, not each against a third hard-coded literal.
    const htmlTitle = /<title>([^<]+)<\/title>/.exec(readIndexHtml())?.[1];

    resolveBrand({});

    expect(htmlTitle).toBeDefined();
    expect(document.title).toBe(htmlTitle);
  });

  it("round-trips the written cache through index.html's pre-paint script", () => {
    // The pre-paint cache is a cross-file contract: main.tsx writes an entry
    // under BRAND_STORAGE_KEY with {title, logo} fields, and index.html's
    // inline script reads it under its own literal key with its own field
    // names. Each side is otherwise pinned only against its own test's copy,
    // so a rename on either axis ships a flash of the built-in chrome with
    // the suite green. Read the entry main.tsx actually wrote — located by
    // enumeration, not by a literal — and feed it to the real inline script.
    resolveBrand({
      name: 'QiuQiu Code',
      logoDataUri: 'data:image/svg+xml,LOGO',
    });
    expect(window.localStorage.length).toBe(1);
    const writtenKey = window.localStorage.key(0)!;
    const raw = window.localStorage.getItem(writtenKey)!;

    const script = extractInlineScript('qwen-code-web-shell-brand');
    const stubIcon = { href: 'data:image/svg+xml,BUILT-IN' };
    const stubDocument = {
      title: 'Qwen Code Web chat',
      querySelector: (selector: string) =>
        selector === 'link[rel="icon"]' ? stubIcon : null,
    };
    const stubStorage = {
      getItem: (key: string) => (key === writtenKey ? raw : null),
    };
    Function('localStorage', 'document', script)(stubStorage, stubDocument);

    expect(stubDocument.title).toBe('QiuQiu Code Web chat');
    expect(stubIcon.href).toBe('data:image/svg+xml,LOGO');
  });

  it('keeps the managedSession parameter on a Managed history link', () => {
    window.history.replaceState(
      null,
      '',
      '/session/old-runtime?workspace=removed-workspace&managed=1&managedSession=gateway-session',
    );
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    expect(
      new URLSearchParams(window.location.search).get('managedSession'),
    ).toBe('gateway-session');
  });

  it('supplies the authenticated Managed provider to the full shell instead of browser development options', () => {
    window.history.replaceState(
      null,
      '',
      '/?managedProvider=java&tenant=attacker',
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: window.location.origin,
      productScope: 'local:installation-1',
      agentId: 'local-agent',
      enableWorkspaceBinding: true,
    });
    act(() =>
      root.render(
        <StandaloneApp daemonToken="token" managedAgentProvider={provider} />,
      ),
    );
    expect(testState.props?.webShellProps.managedAgentProvider).toBe(provider);
  });

  it('injects the Java provider into the full shell in development mode', async () => {
    window.history.replaceState(
      null,
      '',
      '/?managed=1&managedProvider=java&tenant=tenant-a',
    );
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        Response.json({ data: [], hasMore: false }),
    );
    vi.stubGlobal('fetch', fetchMock);

    act(() => root.render(<StandaloneApp daemonToken="token" />));

    const provider = testState.props?.webShellProps.managedAgentProvider;
    expect(provider?.storageKey).toBe(
      `${window.location.origin}:managed:tenant-a`,
    );

    await provider?.listSessions({ clientId: 'test-client' });
    const request = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(new Headers(request?.headers).get('X-Qwen-Tenant-Id')).toBe(
      'tenant-a',
    );
  });

  it('keeps the daemon Managed provider unless Java is explicitly selected', () => {
    window.history.replaceState(null, '', '/?managed=1&tenant=tenant-a');

    act(() => root.render(<StandaloneApp daemonToken="token" />));

    expect(testState.props?.webShellProps.managedAgentProvider).toBeUndefined();
  });
});

describe('StandaloneApp session title', () => {
  const BRAND_STORAGE_KEY = 'qwen-code-web-shell-brand';
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    testState.props = undefined;
    window.history.replaceState(null, '', '/');
    window.localStorage.clear();
    document.title = 'Qwen Code Web chat';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    window.localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function renderShell(): void {
    act(() => root.render(<StandaloneApp daemonToken="token" />));
  }

  function resolveBrand(brand: WebShellResolvedBrand): void {
    act(() => {
      testState.props?.webShellProps.onBrandResolved?.(brand);
    });
  }

  function resolveSession(session: {
    sessionId?: string;
    sessionName?: string;
    showStatusInTitle?: boolean;
  }): void {
    act(() => {
      testState.props?.webShellProps.onSessionInfoChange?.(session);
    });
  }

  it('leads the tab title with the active session name', () => {
    renderShell();
    resolveBrand({ name: 'QiuQiu Code' });
    resolveSession({ sessionId: 's1', sessionName: 'Fix flaky tests' });

    expect(document.title).toBe('Fix flaky tests — QiuQiu Code Web chat');
  });

  it('converges when the session arrives before the brand', () => {
    renderShell();
    resolveSession({ sessionId: 's1', sessionName: 'Plan the release' });
    expect(document.title).toBe('Plan the release — Qwen Code Web chat');

    resolveBrand({});
    expect(document.title).toBe('Plan the release — Qwen Code Web chat');
  });

  it('updates the title on rename and restores the brand title for an untitled session', () => {
    renderShell();
    resolveBrand({});
    resolveSession({ sessionId: 's1', sessionName: 'Draft title' });
    expect(document.title).toBe('Draft title — Qwen Code Web chat');

    resolveSession({ sessionId: 's1', sessionName: 'Renamed session' });
    expect(document.title).toBe('Renamed session — Qwen Code Web chat');

    resolveSession({ sessionId: 's1', sessionName: undefined });
    expect(document.title).toBe('Qwen Code Web chat');
  });

  it('collapses whitespace in the session name', () => {
    renderShell();
    resolveSession({ sessionName: '  first\n second  ' });

    expect(document.title).toBe('first second — Qwen Code Web chat');
  });

  it('hides the session name while ui.showStatusInTitle is false', () => {
    renderShell();
    resolveBrand({ name: 'QiuQiu Code' });
    resolveSession({
      sessionId: 's1',
      sessionName: 'Hidden session',
      showStatusInTitle: false,
    });
    expect(document.title).toBe('QiuQiu Code Web chat');

    resolveSession({
      sessionId: 's1',
      sessionName: 'Hidden session',
      showStatusInTitle: true,
    });
    expect(document.title).toBe('Hidden session — QiuQiu Code Web chat');
  });

  it('keeps the pre-paint brand cache free of the session name', () => {
    renderShell();
    resolveBrand({ name: 'QiuQiu Code' });
    resolveSession({ sessionId: 's1', sessionName: 'Cached session' });

    expect(JSON.parse(window.localStorage.getItem(BRAND_STORAGE_KEY)!)).toEqual(
      { title: 'QiuQiu Code Web chat' },
    );
  });
});
