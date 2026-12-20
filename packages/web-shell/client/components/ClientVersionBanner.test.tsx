// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { getByRole, queryByRole } from '@testing-library/dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StandaloneContext } from '../config/standalone';
import { DaemonAvailabilityContext } from '../daemon/availability-context.js';
import { DaemonAvailability } from '../daemon/availability.js';
import { DaemonWorkspaceProvider } from '../daemon/workspace/DaemonWorkspaceProvider';
import { I18nProvider } from '../i18n';
import type { WebShellLanguage } from '../i18n-language';
import { cleanupReact, flushReact, mountReact } from '../test/reactHarness';
import {
  ClientVersionBanner,
  type ClientVersionBannerProps,
} from './ClientVersionBanner';

afterEach(() => {
  cleanupReact();
  window.sessionStorage.clear();
  delete (window as { __TAURI__?: unknown }).__TAURI__;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubDaemonFetch(version: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof globalThis.fetch>(async (input) => {
      const pathname = new URL(String(input), window.location.origin).pathname;
      if (pathname === '/capabilities') {
        return Response.json({ qwenCodeVersion: version, features: [] });
      }
      return Response.json({});
    }),
  );
}

function renderBanner(
  props: ClientVersionBannerProps = {},
  options: {
    language?: WebShellLanguage;
    standalone?: boolean;
    availability?: DaemonAvailability;
  } = {},
) {
  const { language = 'en', standalone = true, availability } = options;
  const content = (
    <I18nProvider language={language}>
      <StandaloneContext.Provider value={standalone}>
        <ClientVersionBanner {...props} />
      </StandaloneContext.Provider>
    </I18nProvider>
  );
  return mountReact(
    availability ? (
      <DaemonAvailabilityContext.Provider value={availability}>
        {content}
      </DaemonAvailabilityContext.Provider>
    ) : (
      content
    ),
  );
}

describe('ClientVersionBanner', () => {
  it('renders nothing while the daemon version stays unchanged', async () => {
    vi.stubGlobal('__WEB_SHELL_VERSION__', '0.30.3');
    const container = renderBanner({ fallbackDaemonVersion: '0.30.3' });
    await flushReact();
    expect(
      container.querySelector('[data-testid="client-version-banner"]'),
    ).toBeNull();
  });

  it('shows a localized reload banner after a runtime daemon upgrade and invokes reload on click', async () => {
    vi.stubGlobal('__WEB_SHELL_VERSION__', '0.30.2');
    const onReload = vi.fn();
    let setDaemonVersion!: (version: string) => void;
    function Harness() {
      const [daemonVersion, update] = useState('0.30.2');
      setDaemonVersion = update;
      return (
        <I18nProvider language="zh-CN">
          <StandaloneContext.Provider value={true}>
            <ClientVersionBanner
              fallbackDaemonVersion={daemonVersion}
              onReload={onReload}
            />
          </StandaloneContext.Provider>
        </I18nProvider>
      );
    }

    const container = mountReact(<Harness />);
    await flushReact();
    expect(
      container.querySelector('[data-testid="client-version-banner"]'),
    ).toBeNull();

    await act(async () => setDaemonVersion('0.30.3'));
    const banner = container.querySelector(
      '[data-testid="client-version-banner"]',
    );
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('data-daemon-version')).toBe('0.30.3');
    expect(banner?.getAttribute('data-page-version')).toBe('0.30.2');
    expect(banner?.getAttribute('data-mismatch-reason')).toBe('runtime_drift');
    expect(banner?.textContent).toContain('服务端版本已变为 v0.30.3');
    expect(banner?.textContent).toContain('当前页面为 v0.30.2');

    const reloadButton = getByRole(container, 'button', { name: '刷新页面' });
    await act(async () => reloadButton.click());
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('shows immediately on a stale production bundle against a newer daemon', async () => {
    vi.stubGlobal('__WEB_SHELL_VERSION__', '0.30.2');
    const container = renderBanner({ fallbackDaemonVersion: '0.30.3' });
    await flushReact();
    const banner = container.querySelector(
      '[data-testid="client-version-banner"]',
    );
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('data-mismatch-reason')).toBe('stale_bundle');
    expect(banner?.textContent).toContain(
      'Daemon version changed to v0.30.3 (page is v0.30.2).',
    );
    expect(getByRole(container, 'button', { name: 'Reload' })).toBeDefined();
  });

  it('dismisses per daemon version and reappears when a newer version arrives', async () => {
    vi.stubGlobal('__WEB_SHELL_VERSION__', '0.30.2');
    let setDaemonVersion!: (version: string) => void;
    function Harness() {
      const [daemonVersion, update] = useState('0.30.3');
      setDaemonVersion = update;
      return (
        <I18nProvider language="en">
          <StandaloneContext.Provider value={true}>
            <ClientVersionBanner fallbackDaemonVersion={daemonVersion} />
          </StandaloneContext.Provider>
        </I18nProvider>
      );
    }

    const container = mountReact(<Harness />);
    await flushReact();
    expect(
      container.querySelector('[data-testid="client-version-banner"]'),
    ).not.toBeNull();

    await act(async () =>
      getByRole(container, 'button', { name: 'Dismiss reload notice' }).click(),
    );
    expect(
      container.querySelector('[data-testid="client-version-banner"]'),
    ).toBeNull();

    await act(async () => setDaemonVersion('0.30.4'));
    const banner = container.querySelector(
      '[data-testid="client-version-banner"]',
    );
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('data-daemon-version')).toBe('0.30.4');
  });

  it('stays hidden while daemon availability is not available', async () => {
    vi.stubGlobal('__WEB_SHELL_VERSION__', '0.30.2');
    const availability = new DaemonAvailability(
      window.location.origin,
      undefined,
      vi.fn<typeof globalThis.fetch>(),
    );
    try {
      availability.reportFailure(new TypeError('Failed to fetch'));
      const container = renderBanner(
        { fallbackDaemonVersion: '0.30.3' },
        { availability },
      );
      await flushReact();
      expect(
        container.querySelector('[data-testid="client-version-banner"]'),
      ).toBeNull();
    } finally {
      availability.dispose();
    }
  });

  it('stays hidden in non-standalone embedders, desktop shell, managed mode, and cross-origin daemon mode', async () => {
    vi.stubGlobal('__WEB_SHELL_VERSION__', '0.30.2');

    const nonStandalone = renderBanner(
      { fallbackDaemonVersion: '0.30.3' },
      { standalone: false },
    );
    await flushReact();
    expect(
      nonStandalone.querySelector('[data-testid="client-version-banner"]'),
    ).toBeNull();
    cleanupReact();

    (window as { __TAURI__?: unknown }).__TAURI__ = {
      core: { invoke: vi.fn() },
    };
    const desktop = renderBanner({ fallbackDaemonVersion: '0.30.3' });
    await flushReact();
    expect(
      desktop.querySelector('[data-testid="client-version-banner"]'),
    ).toBeNull();
    delete (window as { __TAURI__?: unknown }).__TAURI__;
    cleanupReact();

    const managed = renderBanner({
      fallbackDaemonVersion: '0.30.3',
      managedMode: true,
    });
    await flushReact();
    expect(
      managed.querySelector('[data-testid="client-version-banner"]'),
    ).toBeNull();
    cleanupReact();

    stubDaemonFetch('0.30.3');
    const remote = mountReact(
      <I18nProvider language="en">
        <StandaloneContext.Provider value={true}>
          <DaemonWorkspaceProvider
            baseUrl="https://remote-daemon.example:4170"
            autoConnect={true}
          >
            <ClientVersionBanner />
          </DaemonWorkspaceProvider>
        </StandaloneContext.Provider>
      </I18nProvider>,
    );
    await flushReact();
    await flushReact();
    expect(
      remote.querySelector('[data-testid="client-version-banner"]'),
    ).toBeNull();
  });

  it('derives canReload from workspace token survivability against a real DaemonWorkspaceProvider', async () => {
    vi.stubGlobal('__WEB_SHELL_VERSION__', '0.30.2');
    stubDaemonFetch('0.30.3');

    window.sessionStorage.clear();
    const memoryOnly = mountReact(
      <I18nProvider language="en">
        <StandaloneContext.Provider value={true}>
          <DaemonWorkspaceProvider
            baseUrl={window.location.origin}
            token="ephemeral-memory-token"
            autoConnect={true}
          >
            <ClientVersionBanner />
          </DaemonWorkspaceProvider>
        </StandaloneContext.Provider>
      </I18nProvider>,
    );
    await flushReact();
    await flushReact();
    const memoryBanner = memoryOnly.querySelector(
      '[data-testid="client-version-banner"]',
    );
    expect(memoryBanner).not.toBeNull();
    expect(queryByRole(memoryOnly, 'button', { name: 'Reload' })).toBeNull();
    expect(memoryBanner?.textContent).toContain(
      'Reopen with your access link to load the new version.',
    );
    cleanupReact();

    window.sessionStorage.setItem('qwen-daemon-token', 'persisted-tab-token');
    const survivable = mountReact(
      <I18nProvider language="en">
        <StandaloneContext.Provider value={true}>
          <DaemonWorkspaceProvider
            baseUrl={window.location.origin}
            token="persisted-tab-token"
            autoConnect={true}
          >
            <ClientVersionBanner />
          </DaemonWorkspaceProvider>
        </StandaloneContext.Provider>
      </I18nProvider>,
    );
    await flushReact();
    await flushReact();
    const survivableBanner = survivable.querySelector(
      '[data-testid="client-version-banner"]',
    );
    expect(survivableBanner).not.toBeNull();
    expect(getByRole(survivable, 'button', { name: 'Reload' })).toBeDefined();
  });
});
