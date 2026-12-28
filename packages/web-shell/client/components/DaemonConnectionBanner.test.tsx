/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonAvailabilityContext } from '../daemon/availability-context';
import type {
  DaemonAvailability,
  DaemonAvailabilityState,
  DaemonUnavailableReason,
} from '../daemon/availability';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { DaemonConnectionBanner } from './DaemonConnectionBanner';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createAvailability(
  initial: DaemonAvailabilityState,
  initialReason?: DaemonUnavailableReason,
) {
  let state = initial;
  let reason = initialReason;
  const listeners = new Set<() => void>();
  const check = vi.fn(async () => {});
  const controller = {
    getSnapshot: () => state,
    getReason: () => reason,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    assertAvailable: () => {},
    getGeneration: () => 0,
    reportFailure: () => {},
    check,
  } as unknown as DaemonAvailability;
  return {
    controller,
    check,
    setState(
      next: DaemonAvailabilityState,
      nextReason?: DaemonUnavailableReason,
    ) {
      state = next;
      reason = next === 'available' ? undefined : nextReason;
      for (const listener of listeners) listener();
    },
  };
}

function configFetch(calls: { count: number }, handler: () => Response) {
  return vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).endsWith('/auth/oauth/config')) {
      calls.count += 1;
      return handler();
    }
    return jsonResponse({}, 404);
  });
}

describe('DaemonConnectionBanner OAuth session expiry recovery', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  async function flush() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }

  async function mountBanner(
    availability: DaemonAvailability,
    options: {
      language?: WebShellLanguage;
      onStartOAuth?: (loginUrl: string) => void;
      onReload?: () => void;
    } = {},
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language={options.language ?? 'en'}>
          <DaemonAvailabilityContext.Provider value={availability}>
            <DaemonConnectionBanner
              onStartOAuth={options.onStartOAuth}
              onReload={options.onReload}
            />
          </DaemonAvailabilityContext.Provider>
        </I18nProvider>,
      );
    });
    await flush();
  }

  function buttonByText(text: string): HTMLButtonElement | undefined {
    return Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === text,
    );
  }

  it.each([
    ['404', () => jsonResponse({}, 404)],
    ['disabled', () => jsonResponse({ enabled: false, providers: [] })],
    ['empty providers', () => jsonResponse({ enabled: true, providers: [] })],
  ] as const)(
    'keeps the bearer 401 copy and retry button for a non-OAuth daemon (%s)',
    async (_name, response) => {
      const calls = { count: 0 };
      vi.stubGlobal('fetch', configFetch(calls, response));
      const availability = createAvailability('auth-required');

      await mountBanner(availability.controller);

      expect(calls.count).toBe(1);
      expect(container.textContent).toContain(
        'Service authentication failed. Check your credentials; automatic refresh is paused.',
      );
      expect(container.textContent).not.toContain('Sign in again');
      expect(buttonByText('Sign in again')).toBeUndefined();
      const retry = buttonByText('Retry connection');
      expect(retry).toBeTruthy();
      await act(async () => {
        retry!.click();
      });
      expect(availability.check).toHaveBeenCalledWith(true);
    },
  );

  it('does not probe OAuth config for a cross-origin daemon', async () => {
    window.history.replaceState(
      null,
      '',
      '/?daemon=http%3A%2F%2Fother.example',
    );
    const calls = { count: 0 };
    const fetchMock = configFetch(calls, () =>
      jsonResponse({
        enabled: true,
        providers: [{ id: 'github', type: 'github', label: 'GitHub' }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const availability = createAvailability('auth-required');

    await mountBanner(availability.controller);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      'Service authentication failed. Check your credentials; automatic refresh is paused.',
    );
    expect(buttonByText('Sign in again')).toBeUndefined();
    expect(buttonByText('Retry connection')).toBeTruthy();
  });

  it('navigates directly to the single OAuth provider with returnTo', async () => {
    window.history.replaceState(null, '', '/session/abc?tab=log');
    const calls = { count: 0 };
    vi.stubGlobal(
      'fetch',
      configFetch(calls, () =>
        jsonResponse({
          enabled: true,
          allowBearer: true,
          providers: [{ id: 'github', type: 'github', label: 'GitHub' }],
        }),
      ),
    );
    const onStartOAuth = vi.fn();
    const onReload = vi.fn();
    const availability = createAvailability('auth-required');

    await mountBanner(availability.controller, { onStartOAuth, onReload });

    expect(calls.count).toBe(1);
    expect(container.textContent).toContain(
      'Your sign-in session expired or was revoked. Sign in again to continue.',
    );
    const relogin = buttonByText('Sign in again');
    expect(relogin).toBeTruthy();
    expect(buttonByText('Retry connection')).toBeTruthy();

    await act(async () => {
      relogin!.click();
    });
    expect(onStartOAuth).toHaveBeenCalledWith(
      `${window.location.origin}/auth/oauth/login/github?returnTo=${encodeURIComponent('/session/abc?tab=log')}`,
    );
    expect(onReload).not.toHaveBeenCalled();

    await act(async () => {
      buttonByText('Retry connection')!.click();
    });
    expect(availability.check).toHaveBeenCalledWith(true);
  });

  it('reloads back to the login gate when multiple OAuth providers are configured', async () => {
    const calls = { count: 0 };
    vi.stubGlobal(
      'fetch',
      configFetch(calls, () =>
        jsonResponse({
          enabled: true,
          providers: [
            { id: 'github', type: 'github', label: 'GitHub' },
            { id: 'corp', type: 'oidc', label: 'Corp SSO' },
          ],
        }),
      ),
    );
    const onStartOAuth = vi.fn();
    const onReload = vi.fn();
    const availability = createAvailability('auth-required');

    await mountBanner(availability.controller, { onStartOAuth, onReload });

    expect(calls.count).toBe(1);
    expect(container.textContent).toContain(
      'Your sign-in session expired or was revoked. Sign in again to continue.',
    );
    const relogin = buttonByText('Sign in again');
    expect(relogin).toBeTruthy();
    await act(async () => {
      relogin!.click();
    });
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(onStartOAuth).not.toHaveBeenCalled();
  });

  it('re-probes after a transient config failure once auth-required is re-entered', async () => {
    const calls = { count: 0 };
    vi.stubGlobal(
      'fetch',
      configFetch(calls, () => {
        if (calls.count === 1) {
          return jsonResponse({ error: 'starting' }, 503);
        }
        return jsonResponse({
          enabled: true,
          providers: [{ id: 'github', type: 'github', label: 'GitHub' }],
        });
      }),
    );
    const availability = createAvailability('auth-required');

    await mountBanner(availability.controller);

    expect(calls.count).toBe(1);
    expect(container.textContent).toContain(
      'Service authentication failed. Check your credentials; automatic refresh is paused.',
    );
    expect(buttonByText('Sign in again')).toBeUndefined();

    await act(async () => {
      availability.setState('available');
    });
    expect(
      container.querySelector('[data-testid="daemon-connection-banner"]'),
    ).toBeNull();

    await act(async () => {
      availability.setState('auth-required');
    });
    await flush();

    expect(calls.count).toBe(2);
    expect(container.textContent).toContain(
      'Your sign-in session expired or was revoked. Sign in again to continue.',
    );
    expect(buttonByText('Sign in again')).toBeTruthy();
  });

  it('never probes OAuth config while available or unavailable', async () => {
    const calls = { count: 0 };
    const fetchMock = configFetch(calls, () => jsonResponse({}, 404));
    vi.stubGlobal('fetch', fetchMock);
    const availability = createAvailability('available');

    await mountBanner(availability.controller);
    expect(
      container.querySelector('[data-testid="daemon-connection-banner"]'),
    ).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => {
      availability.setState('unavailable');
    });
    expect(container.textContent).toContain(
      'Cannot reach the service. Automatic refresh is paused while reconnecting.',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows localized OAuth expiry copy', async () => {
    const calls = { count: 0 };
    vi.stubGlobal(
      'fetch',
      configFetch(calls, () =>
        jsonResponse({
          enabled: true,
          providers: [{ id: 'github', type: 'github', label: 'GitHub' }],
        }),
      ),
    );
    const availability = createAvailability('auth-required');

    await mountBanner(availability.controller, { language: 'zh-CN' });

    expect(container.textContent).toContain(
      '登录会话已过期或已被吊销，请重新登录以继续。',
    );
    expect(buttonByText('重新登录')).toBeTruthy();
    expect(buttonByText('重试连接')).toBeTruthy();
  });

  it('navigates directly to DingTalk OAuth login on 401 when DingTalk is the sole provider', async () => {
    window.history.replaceState(null, '', '/session/dt-42');
    const calls = { count: 0 };
    vi.stubGlobal(
      'fetch',
      configFetch(calls, () =>
        jsonResponse({
          enabled: true,
          providers: [{ id: 'dingtalk', type: 'dingtalk', label: 'DingTalk' }],
        }),
      ),
    );
    const onStartOAuth = vi.fn();
    const availability = createAvailability('auth-required');

    await mountBanner(availability.controller, { onStartOAuth });

    const relogin = buttonByText('Sign in again');
    expect(relogin).toBeTruthy();
    await act(async () => {
      relogin!.click();
    });
    expect(onStartOAuth).toHaveBeenCalledWith(
      `${window.location.origin}/auth/oauth/login/dingtalk?returnTo=${encodeURIComponent('/session/dt-42')}`,
    );
  });

  it('shows clear offline copy in English and Chinese when unavailable due to offline reason and updates dynamically', async () => {
    const availability = createAvailability('unavailable', 'offline');
    await mountBanner(availability.controller, { language: 'en' });

    const banner = container.querySelector(
      '[data-testid="daemon-connection-banner"]',
    );
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('data-reason')).toBe('offline');
    expect(container.textContent).toContain(
      'You are currently offline. Connection will resume automatically once you are back online.',
    );

    await act(async () => {
      availability.setState('unavailable', 'unreachable');
    });
    expect(container.textContent).toContain(
      'Cannot reach the service. Automatic refresh is paused while reconnecting.',
    );
    expect(banner?.getAttribute('data-reason')).toBe('unreachable');

    await act(async () => {
      availability.setState('unavailable', 'offline');
    });
    await mountBanner(availability.controller, { language: 'zh-CN' });
    expect(container.textContent).toContain(
      '当前网络已离线，恢复连接后将自动重连。',
    );
    expect(buttonByText('重试连接')).toBeTruthy();
  });
});
