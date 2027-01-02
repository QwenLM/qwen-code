// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { act } from 'react';
// The module mock below overrides only the default export, so this named
// import is the real createRoot — used to mount the boot gate for real.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from './components/managed/managed-agent-provider';
import { createJavaManagedAgentProvider } from './components/managed/java-managed-agent-provider';
import { getOAuthReturnTo } from './utils/oauth-login-url';
// Transform the standalone shell's large dependency graphs during collection,
// not inside the first timed boot. main itself must run fresh for each URL.
import './components/sidebar/WebShellSidebar';
import './components/StandaloneAuth';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const testState = vi.hoisted(() => ({
  containers: [] as Array<Element | null>,
  daemonBaseUrl: '' as string,
  rendered: [] as Array<ReactNode>,
  resolveToken: undefined as ((token: string) => void) | undefined,
  removeToken: vi.fn(),
  storedToken: null as string | null,
}));

vi.mock('react-dom/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-dom/client')>()),
  default: {
    createRoot: (container: Element | null) => {
      testState.containers.push(container);
      return {
        render: vi.fn((element: ReactNode) => {
          testState.rendered.push(element);
        }),
      };
    },
  },
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonWorkspaceProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('./components/WorkspaceSessionProvider', () => ({
  WorkspaceSessionProvider: () => null,
}));
vi.mock('./ManagedAgentWebShell', () => ({
  ManagedAgentWebShell: () => null,
}));
vi.mock('./config/daemon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./config/daemon')>();
  return {
    getDaemonBaseUrl: () => testState.daemonBaseUrl,
    getAllowedDaemonOrigin: (value: string) => value,
    confirmDaemonTarget: vi.fn(),
    isKnownDaemonTarget: () => false,
    isDaemonMixedContent: () => false,
    // No token in the URL, so boot blocks on the postMessage handshake — the
    // window in which the watchdog's grace period can expire.
    getDaemonToken: () => testState.storedToken,
    navigateToDaemon: vi.fn(),
    persistDaemonToken: vi.fn(),
    removeDaemonTokenFromUrl: testState.removeToken,
    waitForDaemonTokenMessage: () =>
      new Promise<string>((resolve) => {
        testState.resolveToken = resolve;
      }),
    getTeamSetupToken: actual.getTeamSetupToken,
    persistTeamSetupToken: actual.persistTeamSetupToken,
    clearTeamSetupToken: actual.clearTeamSetupToken,
    readTokenFromLocation: actual.readTokenFromLocation,
  };
});

describe('web shell boot', () => {
  beforeEach(() => {
    testState.containers = [];
    testState.daemonBaseUrl = '';
    testState.rendered = [];
    testState.resolveToken = undefined;
    testState.removeToken.mockClear();
    testState.storedToken = null;
    vi.resetModules();
  });

  afterEach(() => {
    delete (window as { __TAURI__?: unknown }).__TAURI__;
    document.body.innerHTML = '';
    document.documentElement.removeAttribute(
      'data-web-shell-unsupported-browser',
    );
    document.querySelector('meta[name="qwen-managed-app"]')?.remove();
    document.querySelector('meta[name="qwen-local-team"]')?.remove();
    window.localStorage.removeItem('qwen-code-web-shell-language');
    window.sessionStorage.removeItem('qwen-team-setup-token');
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('passes only the fragment to team setup without waiting for daemon credentials', async () => {
    document.head.insertAdjacentHTML(
      'beforeend',
      '<meta name="qwen-managed-app" content="true"><meta name="qwen-local-team" content="true">',
    );
    window.history.replaceState(null, '', '/?daemon=invalid#token=setup-only');
    document.body.innerHTML = '<div id="root"></div>';
    testState.storedToken = 'personal';
    await import('./main');
    await vi.dynamicImportSettled();
    expect(testState.rendered[0]).toMatchObject({
      props: { bootstrapToken: 'setup-only' },
    });
    expect(testState.removeToken).toHaveBeenCalledOnce();
    expect(testState.resolveToken).toBeUndefined();
  });

  it('keeps the team setup token across a refresh after the fragment is scrubbed', async () => {
    document.head.insertAdjacentHTML(
      'beforeend',
      '<meta name="qwen-managed-app" content="true"><meta name="qwen-local-team" content="true">',
    );
    window.history.replaceState(null, '', '/#token=setup-only');
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.dynamicImportSettled();
    expect(testState.rendered[0]).toMatchObject({
      props: { bootstrapToken: 'setup-only' },
    });
    expect(testState.removeToken).toHaveBeenCalledOnce();

    testState.rendered = [];
    vi.resetModules();
    window.history.replaceState(null, '', '/');
    await import('./main');
    await vi.dynamicImportSettled();
    expect(testState.rendered[0]).toMatchObject({
      props: { bootstrapToken: 'setup-only' },
    });
  });

  it('waits for desktop catalogs and UI preferences before rendering', async () => {
    const catalog = Promise.withResolvers<null>();
    const preferences = Promise.withResolvers<null>();
    const invoke = vi.fn((command: string) =>
      command === 'read_ui_preferences' ? preferences.promise : catalog.promise,
    );
    (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
    testState.storedToken = 'boot-token';
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
    expect(testState.rendered).toHaveLength(0);
    preferences.resolve(null);
    await vi.dynamicImportSettled();
    expect(testState.rendered).toHaveLength(0);
    catalog.resolve(null);
    await vi.waitFor(() => expect(testState.rendered).toHaveLength(1));
  });

  it('does not gate a daemon the desktop catalog already names', async () => {
    // The desktop shell keeps the saved-connection catalog in its own settings
    // file, so the boot-time confirmation decision cannot be made before
    // hydration: a module-scope read sees an empty store and asks the user to
    // confirm a host they added and saved themselves.
    const invoke = vi.fn(
      async (command: string, args?: Record<string, unknown>) => {
        if (command !== 'shell_state_read') return undefined;
        return args?.['key'] === 'qwen-remote-connections'
          ? '["https://daemon.test"]'
          : null;
      },
    );
    (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
    testState.daemonBaseUrl = 'https://daemon.test';
    window.history.replaceState(null, '', '/?daemon=https://daemon.test');
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.waitFor(() => expect(testState.rendered).toHaveLength(1));

    const strictMode = testState.rendered[0] as React.ReactElement<{
      children: React.ReactElement<{
        baseUrl: string;
        unconfirmedTarget: boolean;
      }>;
    }>;
    const gate = strictMode.props.children;
    expect(gate.props.baseUrl).toBe('https://daemon.test');
    expect(gate.props.unconfirmedTarget).toBe(false);
  });

  it('gates a daemon no catalog names', async () => {
    // The case above pins only the false direction. Without this one,
    // replacing the computation with `const unconfirmedDaemonTarget = false`
    // would ship green and send a stored credential to an origin the user
    // never approved.
    window.localStorage.clear();
    const invoke = vi.fn(async () => null);
    (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
    testState.daemonBaseUrl = 'https://unknown.example';
    window.history.replaceState(null, '', '/?daemon=https://unknown.example');
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.waitFor(() => expect(testState.rendered).toHaveLength(1));

    const strictMode = testState.rendered[0] as React.ReactElement<{
      children: React.ReactElement<{
        baseUrl: string;
        unconfirmedTarget: boolean;
      }>;
    }>;
    const gate = strictMode.props.children;
    expect(gate.props.baseUrl).toBe('https://unknown.example');
    expect(gate.props.unconfirmedTarget).toBe(true);
  });

  it('keeps the native HTML update message on unsupported browsers', async () => {
    document.documentElement.setAttribute(
      'data-web-shell-unsupported-browser',
      'Update required',
    );
    document.body.innerHTML =
      '<div id="root"><div data-boot-fallback>Update required</div></div>';
    await import('./main');
    expect(testState.containers).toHaveLength(0);
    expect(testState.resolveToken).toBeUndefined();
    expect(testState.removeToken).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-boot-fallback]')?.textContent).toBe(
      'Update required',
    );
  });

  it('keeps only the fragment token when the daemon target is invalid', async () => {
    window.history.replaceState(
      null,
      '',
      '/?daemon=invalid&token=query-token#token=fragment-token',
    );
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.waitFor(() => expect(testState.containers).toHaveLength(1));
    expect(new URL(window.location.href).searchParams.has('token')).toBe(false);
    expect(window.location.hash).toBe('#token=fragment-token');
    expect(testState.removeToken).not.toHaveBeenCalled();
    expect(testState.resolveToken).toBeUndefined();
  });

  it('never exchanges a pairing code for an invalid daemon target', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    window.history.replaceState(null, '', '/?daemon=invalid#pairing=one-time');
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.waitFor(() => expect(testState.containers).toHaveLength(1));
    // The single-use invitation is scrubbed locally but must not be POSTed to
    // the page's own origin: booting with an invalid ?daemon= burns nothing.
    expect(window.location.hash).toBe('');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('fixes Managed boot to the page origin and removes daemon and fanout overrides', async () => {
    const marker = document.createElement('meta');
    marker.name = 'qwen-managed-app';
    marker.content = 'true';
    document.head.appendChild(marker);
    window.history.replaceState(
      null,
      '',
      '/?daemon=https://attacker.example&fanout=https://other.example#token=browser-token',
    );
    testState.storedToken = 'browser-token';
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.waitFor(() => expect(testState.rendered).toHaveLength(1));
    const url = new URL(window.location.href);
    expect(url.searchParams.has('daemon')).toBe(false);
    expect(url.searchParams.has('fanout')).toBe(false);
    const strictMode = testState.rendered[0] as React.ReactElement<{
      children: React.ReactElement<{
        baseUrl: string;
        invalidTarget: boolean;
        children: (token: string) => React.ReactElement;
      }>;
    }>;
    const gate = strictMode.props.children;
    expect(gate.props.baseUrl).toBe(window.location.origin);
    expect(gate.props.invalidTarget).toBe(false);
    const managedBoot = gate.props.children(
      'browser-token',
    ) as React.ReactElement<{
      daemonToken: string;
      children: (
        provider: ManagedAgentProvider,
        enableDeploymentUpgrade: boolean,
      ) => React.ReactElement<
        React.ComponentProps<typeof import('./main').StandaloneApp>
      >;
    }>;
    expect(managedBoot.type).toBe(
      (await import('./ManagedStandaloneApp')).ManagedStandaloneApp,
    );
    expect(managedBoot.props.daemonToken).toBe('browser-token');
    const provider = createJavaManagedAgentProvider({
      baseUrl: window.location.origin,
      productScope: 'local:installation-1',
    });
    const shell = managedBoot.props.children(provider, true);
    expect(shell.props.enableDeploymentUpgrade).toBe(true);
    expect(
      managedBoot.props.children(provider, false).props.enableDeploymentUpgrade,
    ).toBe(false);
    expect(shell.type).toBe((await import('./main')).StandaloneApp);
    expect(shell.props.daemonToken).toBe('browser-token');
    expect(shell.props.managedAgentProvider).toBe(provider);
  });

  it('connects with the stored token when the pairing exchange fails', async () => {
    const fetch = vi.fn().mockResolvedValue({
      status: 401,
      ok: false,
      headers: new Headers(),
      json: async () => ({ error: 'expired' }),
    });
    vi.stubGlobal('fetch', fetch);
    testState.storedToken = 'still-valid-device-credential';
    window.history.replaceState(null, '', '/#pairing=expired-code');
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.waitFor(() => expect(testState.rendered).toHaveLength(1));

    // Mount the gate main() produced and let its probe effect run: a failed
    // exchange must fall back to the credential this tab already holds.
    const gate = document.createElement('div');
    document.body.appendChild(gate);
    await act(async () => {
      createRoot(gate).render(testState.rendered[0]);
    });

    const exchange = fetch.mock.calls.filter(([url]) =>
      String(url).endsWith('/web-shell/pairing/exchange'),
    );
    expect(exchange).toHaveLength(1);
    // StrictMode mounts the gate's effect twice; every probe must carry the
    // stored credential, and pre-fix there is no probe at all.
    const probes = fetch.mock.calls.filter(([url]) =>
      String(url).endsWith('/capabilities'),
    );
    expect(probes.length).toBeGreaterThan(0);
    for (const [, init] of probes) {
      expect(new Headers(init?.headers).get('Authorization')).toBe(
        'Bearer still-valid-device-credential',
      );
    }
  });

  it('offers the rescan recovery when the stored credential is also rejected', async () => {
    const fetch = vi.fn().mockResolvedValue({
      status: 401,
      ok: false,
      headers: new Headers(),
      json: async () => ({ error: 'expired' }),
    });
    vi.stubGlobal('fetch', fetch);
    // Session storage outlives a daemon restart: this tab still holds a
    // device credential the (restarted) daemon no longer recognizes.
    testState.storedToken = 'stale-device-credential';
    window.history.replaceState(null, '', '/#pairing=expired-code');
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.waitFor(() => expect(testState.rendered).toHaveLength(1));

    const gate = document.createElement('div');
    document.body.appendChild(gate);
    await act(async () => {
      createRoot(gate).render(testState.rendered[0]);
    });

    // The stored credential is still probed…
    const probes = fetch.mock.calls.filter(([url]) =>
      String(url).endsWith('/capabilities'),
    );
    expect(probes.length).toBeGreaterThan(0);
    for (const [, init] of probes) {
      expect(new Headers(init?.headers).get('Authorization')).toBe(
        'Bearer stale-device-credential',
      );
    }
    // …but its rejection must surface the rescan recovery, not the
    // terminal-token copy a phone user cannot act on.
    expect(gate.textContent).toContain('Pairing failed or the QR code expired');
    expect(gate.textContent).not.toContain('Invalid or expired token');
  });

  it('clears the boot fallback when the app mounts after the grace period', async () => {
    document.body.innerHTML =
      '<div id="root"><div data-boot-fallback>failed to load</div></div>';
    const root = document.getElementById('root') as HTMLElement;

    await import('./main');
    // The watchdog gave up while the handshake was outstanding; the panel is
    // on screen when the token finally arrives.
    expect(root.querySelector('[data-boot-fallback]')).not.toBeNull();

    await vi.waitFor(() => expect(testState.resolveToken).toBeDefined());
    testState.resolveToken?.('token');
    await vi.waitFor(() => expect(testState.containers).toHaveLength(1));

    // React appends, so a surviving panel would sit above the recovered app.
    expect(testState.containers[0]).toBe(root);
    expect(root.querySelector('[data-boot-fallback]')).toBeNull();
  }, 15_000);

  async function bootLanguageGate() {
    testState.storedToken = 'browser-token';
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.waitFor(() => expect(testState.rendered).toHaveLength(1));
    const first = testState.rendered[0] as React.ReactElement<{
      children: React.ReactElement<{
        language: string;
        theme: string;
        onLanguageChange: (language: string) => void;
      }>;
    }>;
    return first.props.children.props;
  }

  it('restores desktop choices before rendering on a fresh daemon origin', async () => {
    const saved: Record<string, string | null> = {};
    const invoke = vi.fn(
      async (command: string, args?: { key: string; value: string | null }) => {
        if (command === 'read_ui_preferences') return { ...saved };
        if (command === 'set_ui_preference' && args)
          saved[args.key] = args.value;
        return undefined;
      },
    );
    vi.stubGlobal('__TAURI__', { core: { invoke } });
    try {
      await bootLanguageGate();
      const { writeStoredFontScalePreference, FONT_SCALE_STORAGE_KEY } =
        await import('./typography/font-scale');
      const { writeCareMode, CARE_MODE_STORAGE_KEY } = await import(
        './care-mode/care-mode'
      );
      const { writeCollapsedSessionSectionIds } = await import(
        './components/sidebar/collapsedSessionSections'
      );
      const { writeUiPreference } = await import(
        './config/desktop-ui-preferences'
      );
      window.localStorage.setItem('qwen-remote-connections', '[]');
      writeStoredFontScalePreference('large');
      writeUiPreference('qwen-code-web-shell-theme', 'dark');
      writeCollapsedSessionSectionIds(new Set(['group:one']));
      writeCareMode(true);
      writeCareMode(false);
      await vi.waitFor(() => expect(saved[CARE_MODE_STORAGE_KEY]).toBeNull());
      expect(saved).not.toHaveProperty('qwen-remote-connections');
      expect(saved[FONT_SCALE_STORAGE_KEY]).toBe('large');

      vi.resetModules();
      testState.rendered = [];
      window.localStorage.clear();
      window.sessionStorage.clear();
      window.localStorage.setItem(CARE_MODE_STORAGE_KEY, 'true');
      const gate = await bootLanguageGate();
      expect(gate.theme).toBe('dark');
      const { readStoredFontScalePreference } = await import(
        './typography/font-scale'
      );
      const { readCollapsedSessionSectionIds } = await import(
        './components/sidebar/collapsedSessionSections'
      );
      expect(readStoredFontScalePreference()).toBe('large');
      expect(readCollapsedSessionSectionIds()).toEqual(new Set(['group:one']));
      expect(window.localStorage.getItem(CARE_MODE_STORAGE_KEY)).toBeNull();
    } finally {
      window.localStorage.clear();
      window.sessionStorage.clear();
    }
  });

  it('still boots when an older desktop has no preference bridge', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('unknown command'));
    vi.stubGlobal('__TAURI__', { core: { invoke } });
    await bootLanguageGate();
    expect(invoke).toHaveBeenCalledWith('read_ui_preferences');
  });

  async function chooseArabicWithFullStorage() {
    const gate = await bootLanguageGate();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    gate.onLanguageChange('ar');
  }

  it('re-renders the connection gate with a language picked before connecting', async () => {
    window.history.replaceState(null, '', '/?language=zh-CN&lang=fr');
    const gate = await bootLanguageGate();
    expect(gate.language).toBe('zh-CN');
    gate.onLanguageChange('ar');
    expect(testState.containers).toHaveLength(1);
    expect(testState.rendered).toHaveLength(2);
    const second = testState.rendered[1] as React.ReactElement<{
      children: React.ReactElement<{
        language: string;
        children: (
          token: string,
        ) => React.ReactElement<{ initialLanguage?: string }>;
      }>;
    }>;
    expect(second.props.children.props.language).toBe('ar');
    expect(
      second.props.children.props.children('token').props.initialLanguage,
    ).toBe('ar');
    expect(new URL(window.location.href).searchParams.has('language')).toBe(
      false,
    );
    expect(new URL(window.location.href).searchParams.has('lang')).toBe(false);
    expect(window.localStorage.getItem('qwen-code-web-shell-language')).toBe(
      'ar',
    );
  });

  it('keeps a manual language across an OAuth redirect when storage is full', async () => {
    window.history.replaceState(null, '', '/?lang=zh-CN&theme=light');
    await chooseArabicWithFullStorage();
    const returnTo = getOAuthReturnTo(window.location.href);
    vi.resetModules();
    testState.rendered = [];
    window.history.replaceState(null, '', returnTo);
    const params = new URLSearchParams(window.location.search);
    expect(params.get('theme')).toBe('light');
    expect(params.has('lang')).toBe(false);
    expect(params.get('language')).toBe('ar');
    expect((await bootLanguageGate()).language).toBe('ar');
  });

  it('keeps the managed gate choice in memory without leaving a URL override', async () => {
    const marker = document.createElement('meta');
    marker.name = 'qwen-managed-app';
    marker.content = 'true';
    document.head.appendChild(marker);
    window.history.replaceState(null, '', '/?language=zh-CN');
    await chooseArabicWithFullStorage();
    expect(window.location.search).toBe('');
    const second = testState.rendered[1] as React.ReactElement<{
      children: React.ReactElement<{
        children: (token: string) => React.ReactElement<{
          children: (
            provider: ManagedAgentProvider,
            enableDeploymentUpgrade: boolean,
          ) => React.ReactElement<{ initialLanguage?: string }>;
        }>;
      }>;
    }>;
    const managed = second.props.children.props.children('browser-token');
    const provider = createJavaManagedAgentProvider({
      baseUrl: window.location.origin,
      productScope: 'local:installation-1',
    });
    expect(managed.props.children(provider, false).props.initialLanguage).toBe(
      'ar',
    );
  });

  it('keeps daemon language precedence when the gate only guesses a browser locale', async () => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('fr-FR');
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['fr-FR', 'ja-JP']);
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    await vi.waitFor(() =>
      expect(testState.resolveToken).toBeTypeOf('function'),
    );
    testState.resolveToken!('token');
    await vi.waitFor(() => expect(testState.rendered).toHaveLength(1));
    const first = testState.rendered[0] as React.ReactElement<{
      children: React.ReactElement<{
        language: string;
        children: (
          token: string,
        ) => React.ReactElement<{ initialLanguage?: string }>;
      }>;
    }>;
    const gate = first.props.children;
    expect(gate.props.language).toBe('ja');
    expect(gate.props.children('token').props.initialLanguage).toBeUndefined();
  });

  it('mounts into #root on a normal boot', async () => {
    document.body.innerHTML = '<div id="root"></div>';
    const root = document.getElementById('root') as HTMLElement;

    await import('./main');
    await vi.waitFor(() => expect(testState.resolveToken).toBeDefined());
    testState.resolveToken?.('token');
    await vi.waitFor(() => expect(testState.containers).toHaveLength(1));

    expect(testState.containers[0]).toBe(root);
  });
});
