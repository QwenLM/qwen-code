// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StandaloneAuth } from './StandaloneAuth';
import AppStyles from '../App.module.css';
import { getDaemonToken, persistDaemonToken } from '../config/daemon';
import { confirmDaemonTarget, isKnownDaemonTarget } from '../config/daemon';
import type { WebShellLanguage } from '../i18n';
import type { WebShellTheme } from '../themeContext';

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  sessionStorage.clear();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});
async function mount(
  initialToken?: string,
  language?: WebShellLanguage,
  theme?: WebShellTheme,
  invalidTarget?: boolean,
  initialAddress?: string,
  onChangeTarget?: (
    daemonOrigin: string,
    token?: string,
    options?: {
      continueFlow?: 'workspace' | 'connection';
    },
  ) => boolean | void,
  pairingFailed?: boolean,
) {
  await act(async () =>
    root.render(
      <StandaloneAuth
        baseUrl="http://daemon.test"
        initialToken={initialToken}
        language={language}
        theme={theme}
        invalidTarget={invalidTarget}
        initialAddress={initialAddress}
        onChangeTarget={onChangeTarget}
        pairingFailed={pairingFailed}
      >
        {(token) => <p>Connected {token}</p>}
      </StandaloneAuth>,
    ),
  );
}

it('changes language during the boot probe and after rejection without restarting it or losing input', async () => {
  const probe = Promise.withResolvers<Response>();
  vi.stubGlobal(
    'fetch',
    vi.fn(() => probe.promise),
  );
  function Gate() {
    const [language, setLanguage] = useState<WebShellLanguage>('en');
    return (
      <StandaloneAuth
        baseUrl="http://daemon.test"
        initialToken="stored"
        language={language}
        onLanguageChange={setLanguage}
      >
        {() => null}
      </StandaloneAuth>
    );
  }
  function switchTo(language: WebShellLanguage) {
    const select = container.querySelector('select')!;
    select.value = language;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }
  await act(async () => root.render(<Gate />));
  act(() => switchTo('zh-CN'));
  expect(container.textContent).toContain('正在连接…');
  act(() => switchTo('ar'));
  expect(
    container.querySelector('[data-web-shell-root]')?.getAttribute('dir'),
  ).toBe('rtl');
  act(() => switchTo('zh-CN'));
  await act(async () => probe.resolve(new Response(null, { status: 401 })));
  expect(container.textContent).toContain('令牌无效或已过期');
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(tokenInput(), 'draft');
    tokenInput().dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => switchTo('en'));
  expect(container.textContent).toContain('Invalid or expired token');
  expect(tokenInput().value).toBe('draft');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('shows a recoverable pairing failure without probing or caching the invitation', async () => {
  vi.stubGlobal('fetch', vi.fn());
  await act(async () =>
    root.render(
      <StandaloneAuth
        baseUrl="http://daemon.test"
        pairingFailed
        language="zh-CN"
      >
        {() => <p>Connected</p>}
      </StandaloneAuth>,
    ),
  );
  expect(container.textContent).toContain('请扫描新的二维码');
  expect(fetch).not.toHaveBeenCalled();
  expect(tokenInput()).not.toBeNull();
  // Entering a token is the pending step on the rescan screen: the field owns
  // focus, and the button offers a first Connect — not a Retry of a probe
  // that never ran — and is enabled although no probe is in flight.
  expect(document.activeElement).toBe(tokenInput());
  expect(submitButton().textContent).toBe('连接');
  expect(submitButton().disabled).toBe(false);

  // Recovery is the point of the `attempt === 0` escape hatch: a manual
  // Connect after a failed pairing must issue the probe.
  vi.mocked(fetch).mockResolvedValue(stubResponse({ status: 200 }));
  await act(submitForm);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe('http://daemon.test/capabilities');
  expect(container.textContent).toContain('Connected');
});

it('keeps the rescan copy when an empty submit is rejected after a failed pairing', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    true,
  );
  expect(container.textContent).toContain('Scan a fresh QR code');

  await act(submitForm);

  // The empty submit's 401 must not swap the rescan instruction for the
  // terminal-token copy a phone user cannot act on.
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('Scan a fresh QR code');
  expect(container.textContent).not.toContain(
    'Enter the bearer token from the server’s remote connection settings or startup output.',
  );
});

it('keeps the token copy when a hand-typed token is rejected after a failed pairing', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    true,
  );
  act(() => {
    const input = tokenInput();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'typo-token');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(submitForm);

  // A rejected hand-typed credential is a token problem, not a QR problem:
  // the rescan copy belongs to the boot credential the screen started with,
  // and the rejected value stays editable.
  expect(container.textContent).toContain('Invalid or expired token');
  expect(container.textContent).not.toContain('Pairing failed');
  expect(tokenInput().value).toBe('typo-token');
});

// The untrusted-target warning is the stronger state: an attacker-supplied
// pairing fragment must not replace it with copy that asks for a token.
it('warns about an unconfirmed target even when pairing failed', async () => {
  const fetch = vi.fn().mockResolvedValue(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await act(async () =>
    root.render(
      <StandaloneAuth
        baseUrl="http://daemon.test"
        unconfirmedTarget
        pairingFailed
      >
        {(token) => <p>Connected {token}</p>}
      </StandaloneAuth>,
    ),
  );
  expect(container.textContent).toContain('has not connected to before');
  expect(container.textContent).not.toContain('Pairing failed');
  // The trust decision is pending, so no field may pre-commit focus.
  expect(document.activeElement).not.toBe(tokenInput());
  expect(document.activeElement).not.toBe(addressInput());
  expect(fetch).not.toHaveBeenCalled();
});
function stubResponse({
  status,
  retryAfter,
  body,
}: {
  status: number;
  retryAfter?: string;
  body?: unknown;
}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(retryAfter ? { 'Retry-After': retryAfter } : {}),
    json: async () => {
      if (body === undefined) throw new Error('no body');
      return body;
    },
  };
}
/** A fetch that only ever settles when the probe's own signal aborts it. */
function hangingFetch() {
  return vi.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new Error('The user aborted a request.')),
        );
      }),
  );
}
function isProbeInit(init?: RequestInit): boolean {
  return init?.headers !== undefined;
}
function probeCallCount(fetchMock: ReturnType<typeof vi.fn>): number {
  return fetchMock.mock.calls.filter((call) => isProbeInit(call[1])).length;
}
function diagnosisCallCount(fetchMock: ReturnType<typeof vi.fn>): number {
  return fetchMock.mock.calls.filter((call) => !isProbeInit(call[1])).length;
}
async function expectNextProbeAfter(
  fetchMock: ReturnType<typeof vi.fn>,
  currentProbes: number,
  delayMs: number,
) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(delayMs - 1);
  });
  expect(probeCallCount(fetchMock)).toBe(currentProbes);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(probeCallCount(fetchMock)).toBe(currentProbes + 1);
}
function rejectedDiagnosisFetch(probe: (attempt: number) => Promise<Response>) {
  let attempt = 0;
  return vi.fn((_url: string, init?: RequestInit) => {
    if (isProbeInit(init)) return probe(attempt++);
    return Promise.reject(new TypeError('Failed to fetch'));
  });
}
function diagnosisFetch(handlers: {
  simple: () => Promise<unknown>;
  noCors?: () => Promise<unknown>;
}) {
  return vi.fn((_url: string, init?: RequestInit) => {
    if (isProbeInit(init)) {
      return Promise.reject(new TypeError('Failed to fetch'));
    }
    if (init?.mode === 'no-cors') {
      return (
        handlers.noCors?.() ?? Promise.reject(new TypeError('Failed to fetch'))
      );
    }
    return handlers.simple();
  });
}
const REMOTE_FAILURE_CASES = [
  {
    name: 'origin-denied',
    handlers: {
      simple: () =>
        Promise.resolve(
          stubResponse({
            status: 403,
            body: { code: 'cors_origin_denied' },
          }),
        ),
    },
    expected: {
      en: (origin: string) =>
        `The target daemon refused this page’s origin: ${origin} (CORS). Open “Settings → Connections” on the target daemon and click Allow under blocked page origins (or add it under “Advanced connection settings → Additional page origins”), then retry.`,
      'zh-CN': (origin: string) =>
        `目标 daemon 拒绝了当前页面来源：${origin}（CORS）。请打开目标 daemon 的「设置 → 连接」，在被拒绝的页面来源中点击「允许」（或在「高级连接设置 → 额外页面来源」加入这一行）后重试。`,
    },
    helpEntries: ['setupOrigins'],
    deepLinkConnections: true,
  },
  {
    name: 'cross-origin-blocked',
    handlers: {
      simple: () => Promise.reject(new TypeError('Failed to fetch')),
      noCors: () => Promise.resolve({ type: 'opaque' }),
    },
    expected: {
      en: (origin: string) =>
        `The target daemon is reachable, but the cross-origin request was blocked (CORS/preflight). This usually means the target daemon does not allow this page’s origin ${origin}, or the target is an older version. Open “Settings → Connections” on the target daemon and allow this origin; if it is already allowed and still fails, upgrade the target daemon.`,
      'zh-CN': (origin: string) =>
        `目标 daemon 可达，但跨源请求被拒（CORS/预检）。通常是目标 daemon 未允许当前页面来源 ${origin}，或目标版本较旧。请打开目标「设置 → 连接」允许该来源；若已允许仍失败，请升级目标 daemon。`,
    },
    helpEntries: ['setupOrigins'],
    deepLinkConnections: true,
  },
  {
    name: 'network-or-cert',
    handlers: {
      simple: () => Promise.reject(new TypeError('Failed to fetch')),
      noCors: () => Promise.reject(new TypeError('Failed to fetch')),
    },
    expected: {
      en: () =>
        'Cannot connect: the network is unreachable, or the target certificate is not trusted by this browser. Open the target address in a new tab to confirm any certificate prompt, check the network, then retry.',
      'zh-CN': () =>
        '无法建立连接：网络不可达，或目标证书不被本浏览器信任。可在新标签页打开目标地址确认证书提示，并检查网络后重试。',
    },
    helpEntries: ['setupHttps'],
    deepLinkConnections: false,
  },
  {
    name: 'allowed-probe-failed',
    handlers: {
      simple: () => Promise.resolve(stubResponse({ status: 401 })),
    },
    expected: {
      en: () =>
        'The target daemon is reachable and this page’s origin is allowed, but the connection probe failed. Check proxy settings or the target daemon version, then retry.',
      'zh-CN': () =>
        '目标 daemon 可达且页面来源已被允许，但连接探测未通过。请检查代理设置或目标 daemon 版本后重试。',
    },
    helpEntries: [],
    deepLinkConnections: false,
  },
] as const;

const HELP_ENTRY_COPY = {
  setupCommand: {
    en: 'Allow remote connections',
    'zh-CN': '允许远程连接',
  },
  setupHttps: {
    en: 'trusted TLS certificate',
    'zh-CN': '可信的 TLS 证书',
  },
  setupOrigins: {
    en: 'advanced remote connection settings',
    'zh-CN': '远程连接高级设置',
  },
  existingService: {
    en: 'without restarting the server',
    'zh-CN': '无需重启即可生效',
  },
} as const;
function submitButton() {
  return container.querySelector('button')!;
}
function addressInput() {
  return container.querySelector<HTMLInputElement>('#daemon-address')!;
}
function tokenInput() {
  return container.querySelector<HTMLInputElement>('#daemon-bearer-token')!;
}
// Rendered outside the form, so it is the button whose label is copy.local.
function localButton() {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent === 'Return to local workspaces',
  )!;
}
async function submitForm() {
  container
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}
it('retries with the typed token, stores it per tab, and creates no connection', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 401 }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount('wrong');
  expect(container.textContent).toContain('Invalid or expired');
  expect(tokenInput().type).toBe('password');
  act(() => {
    const input = tokenInput();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'good');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(submitForm);
  expect(container.textContent).toContain('Connected good');
  expect(getDaemonToken('http://daemon.test')).toBe('good');
  expect(sessionStorage.getItem('qwen-daemon-token:http://daemon.test')).toBe(
    'good',
  );
  expect(localStorage.getItem('qwen-remote-connections')).toBeNull();
  expect(new Headers(fetch.mock.calls[1][1].headers)).toEqual(
    new Headers({
      Authorization: 'Bearer good',
    }),
  );
});
it('clears a rejected stored token after tokenless access succeeds', async () => {
  persistDaemonToken('wrong', 'http://daemon.test');
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(stubResponse({ status: 401 }))
      .mockResolvedValueOnce(stubResponse({ status: 200 })),
  );
  await mount('wrong');
  await act(submitForm);
  expect(container.textContent).toContain('Connected');
  expect(getDaemonToken('http://daemon.test')).toBeUndefined();
});
it('reports an invalid daemon target without contacting another daemon', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await mount(undefined, undefined, undefined, true, 'not-a-url');
  expect(container.textContent).toContain('Invalid daemon address');
  expect(container.querySelector('form')).not.toBeNull();
  // `type="url"` plus an un-opted-out form would let native constraint
  // validation swallow the submit for a bare `IP:port`, so the copy above is
  // unreachable in a real browser unless noValidate is set.
  expect(container.querySelector('form')!.noValidate).toBe(true);
  expect(addressInput().value).toBe('not-a-url');
  expect(fetch).not.toHaveBeenCalled();
});

it('focuses the address field for an invalid target even when pairing failed', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await mount(
    undefined,
    undefined,
    undefined,
    true,
    'not-a-url',
    undefined,
    true,
  );
  expect(container.textContent).toContain('Invalid daemon address');
  // The copy asks for a corrected address; the later token-field autoFocus
  // must not win over the address field's.
  expect(document.activeElement).toBe(addressInput());
  expect(fetch).not.toHaveBeenCalled();
});
it('lets an invalid target be replaced from the connection form', async () => {
  const fetch = vi.fn();
  const onChangeTarget = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await mount(
    undefined,
    undefined,
    undefined,
    true,
    'not-a-url',
    onChangeTarget,
  );
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(addressInput(), 'http://remote.example:4170/');
    addressInput().dispatchEvent(new Event('input', { bubbles: true }));
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(tokenInput(), 'remote-token');
    tokenInput().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(submitForm);
  expect(onChangeTarget).toHaveBeenCalledWith(
    'http://remote.example:4170',
    'remote-token',
  );
  expect(fetch).not.toHaveBeenCalled();
});
it('preserves remote-add continuation when correcting the daemon target', async () => {
  window.history.replaceState(null, '', '/?addRemoteWorkspace=browse');
  vi.stubGlobal('fetch', hangingFetch());
  const onChangeTarget = vi.fn();
  await mount(
    undefined,
    undefined,
    undefined,
    false,
    'http://replacement.example:4170',
    onChangeTarget,
  );

  expect(container.textContent).toContain('Cancel adding workspace');
  await act(submitForm);
  expect(onChangeTarget).toHaveBeenCalledWith(
    'http://replacement.example:4170',
    undefined,
    { continueFlow: 'workspace' },
  );
});
it('preserves connection-add verification when correcting the daemon target', async () => {
  window.history.replaceState(null, '', '/?addRemoteConnection=verify');
  vi.stubGlobal('fetch', hangingFetch());
  const onChangeTarget = vi.fn();
  await mount(
    undefined,
    undefined,
    undefined,
    false,
    'http://replacement.example:4170',
    onChangeTarget,
  );

  expect(container.textContent).toContain('Cancel adding connection');
  await act(submitForm);
  expect(onChangeTarget).toHaveBeenCalledWith(
    'http://replacement.example:4170',
    undefined,
    { continueFlow: 'connection' },
  );
});
it('asks before probing a daemon this browser has not connected to', async () => {
  const fetch = vi.fn().mockResolvedValue(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await act(async () =>
    root.render(
      <StandaloneAuth baseUrl="http://daemon.test" unconfirmedTarget>
        {(token) => <p>Connected {token}</p>}
      </StandaloneAuth>,
    ),
  );
  expect(container.textContent).toContain('has not connected to before');
  expect(container.textContent).toContain('http://daemon.test');
  expect(container.textContent).toContain('sent to the address shown above');
  expect(submitButton().textContent).toBe('Connect');
  expect(submitButton().disabled).toBe(false);
  expect(fetch).not.toHaveBeenCalled();

  await act(submitForm);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe('http://daemon.test/capabilities');
  expect(container.textContent).toContain('Connected');
});
it('retires the old target on address editing after a failed probe', async () => {
  vi.useFakeTimers();
  const fetch = rejectedDiagnosisFetch((attempt) =>
    attempt === 0
      ? Promise.reject(new Error('Failed to fetch'))
      : Promise.resolve(stubResponse({ status: 200 })),
  );
  const onChangeTarget = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await mount(
    'boot-secret',
    undefined,
    undefined,
    undefined,
    undefined,
    onChangeTarget,
  );
  const signal = fetch.mock.calls[0][1].signal as AbortSignal;
  // The rejected first probe reveals the form, so the operator can edit the
  // address before the automatic retry fires.
  expect(container.querySelector('form')).not.toBeNull();
  expect(container.textContent).toContain('network is unreachable');

  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(addressInput(), window.location.origin);
    addressInput().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    vi.advanceTimersByTime(12_000);
  });

  expect(signal.aborted).toBe(true);
  expect(probeCallCount(fetch)).toBe(1);
  expect(container.textContent).toContain('Connection paused');
  expect(container.textContent).toContain(window.location.origin);
  expect(container.textContent).not.toContain('Connected boot-secret');
  expect(tokenInput().value).toBe('');
  expect(
    sessionStorage.getItem('qwen-daemon-token:http://daemon.test'),
  ).toBeNull();
  expect(sessionStorage.getItem('qwen-daemon-target-confirmed')).toBeNull();
  expect(onChangeTarget).not.toHaveBeenCalled();

  await act(submitForm);
  expect(onChangeTarget).toHaveBeenCalledWith(
    window.location.origin,
    undefined,
  );
  expect(probeCallCount(fetch)).toBe(1);
});
// "Return to local workspaces" retires the target exactly the way editing the
// address does, so it has to retire the probe loop too: assigning a new URL does
// not stop the JS event loop, and the document stays live until the navigation
// commits. A retry firing inside that window re-probes the daemon being left —
// carrying its stored bearer token — and can mount the whole app on it.
it('retires the probe loop when returning to local workspaces', async () => {
  vi.useFakeTimers();
  const fetch = rejectedDiagnosisFetch((attempt) =>
    attempt === 0
      ? Promise.reject(new Error('Failed to fetch'))
      : Promise.resolve(stubResponse({ status: 200 })),
  );
  const onChangeTarget = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await mount(
    'boot-secret',
    undefined,
    undefined,
    undefined,
    undefined,
    onChangeTarget,
  );
  const signal = fetch.mock.calls[0][1].signal as AbortSignal;
  // The boot probe rejected, so a retry is queued against the target being left.
  expect(probeCallCount(fetch)).toBe(1);
  expect(container.textContent).toContain('network is unreachable');

  await act(async () => {
    localButton().click();
  });
  await act(async () => {
    vi.advanceTimersByTime(12_000);
  });

  expect(signal.aborted).toBe(true);
  expect(probeCallCount(fetch)).toBe(1);
  expect(onChangeTarget).toHaveBeenCalledWith(window.location.origin);
  expect(container.textContent).not.toContain('Connected boot-secret');
});
it('distinguishes policy rejection from authentication failure', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 403 })),
  );
  await mount();
  expect(container.textContent).toContain('HTTP 403');
  expect(container.textContent).toContain('Host policy');
  expect(container.querySelector('details')?.open).toBe(true);
  expect(addressInput().value).toBe('http://daemon.test');
});
it('keeps tokenless loopback access working', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 200 })),
  );
  await mount();
  expect(container.textContent).toBe('Connected ');
});
it('holds back the credential form while the desktop verifies its boot token', async () => {
  vi.stubGlobal('__TAURI__', { core: { invoke: vi.fn() } });
  const fetch = hangingFetch();
  vi.stubGlobal('fetch', fetch);
  await mount('boot-secret');
  // The desktop hands the gate a fresh token on the URL; painting the form
  // for that first round trip flashes a login screen at startup.
  expect(container.textContent).toContain('Connecting');
  expect(container.querySelector('form')).toBeNull();
  expect(tokenInput()).toBeNull();
  expect(addressInput()).toBeNull();
});

it('holds back the credential form during a browser boot probe', async () => {
  const fetch = hangingFetch();
  vi.stubGlobal('fetch', fetch);
  await mount('boot-secret');
  expect(container.textContent).toContain('Connecting');
  expect(container.querySelector('form')).toBeNull();
  expect(tokenInput()).toBeNull();
  expect(addressInput()).toBeNull();
});

it('reveals the credential form when the desktop boot token is rejected', async () => {
  vi.stubGlobal('__TAURI__', { core: { invoke: vi.fn() } });
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount('stale');
  expect(container.textContent).toContain('Invalid or expired token');
  expect(container.querySelector('form')).not.toBeNull();
  expect(tokenInput().value).toBe('');
});

it('times out a hung probe and re-probes without a click', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn((_url: string, init?: RequestInit) => {
    if (isProbeInit(init)) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new Error('The user aborted a request.')),
        );
      });
    }
    return Promise.reject(new TypeError('Failed to fetch'));
  });
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(probeCallCount(fetch)).toBe(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(9_000);
  });
  expect(container.textContent).toContain('Connecting');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(container.textContent).toContain('network is unreachable');
  expect(container.textContent).not.toContain('cannot distinguish');
  expect(submitButton().disabled).toBe(false);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  expect(probeCallCount(fetch)).toBe(2);
});
it('aborts the in-flight probe when the user submits again', async () => {
  const fetch = hangingFetch();
  vi.stubGlobal('fetch', fetch);
  await mount();
  const first = fetch.mock.calls[0]?.[1]?.signal as AbortSignal;
  await act(submitForm);
  expect(first.aborted).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  // The superseded probe must not report its own abort as a failure.
  expect(container.textContent).toContain('Connecting');
});
it('waits out a cold start advertised by Retry-After', async () => {
  vi.useFakeTimers();
  const cold = stubResponse({ status: 503, retryAfter: '1' });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(cold)
    .mockResolvedValueOnce(cold)
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon is starting');
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  // Still cold: the scheduled retry keeps going until the daemon answers.
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain('Daemon is starting');
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(container.textContent).toBe('Connected ');
});
it('reports a permanent startup failure and stops probing', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(
    stubResponse({
      status: 503,
      body: { code: 'daemon_runtime_failed', error: 'boom' },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon failed to start. boom');
  expect(submitButton().disabled).toBe(false);
  await act(async () => {
    vi.advanceTimersByTime(60_000);
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('re-probes by itself after a network error', async () => {
  vi.useFakeTimers();
  const fetch = rejectedDiagnosisFetch((attempt) =>
    attempt === 0
      ? Promise.reject(new Error('Failed to fetch'))
      : Promise.resolve(stubResponse({ status: 200 })),
  );
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('network is unreachable');
  expect(container.textContent).not.toContain('cannot distinguish');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  expect(container.textContent).toBe('Connected ');
  expect(probeCallCount(fetch)).toBe(2);
});
it('renders the zh-CN copy for an invalid token', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount('wrong', 'zh-CN');
  expect(container.textContent).toContain('连接到 Qwen Code');
  expect(container.textContent).toContain('令牌无效或已过期');
  expect(container.textContent).not.toContain('Invalid or expired');
  // The token-safety hint is the only in-UI warning distinguishing the real
  // gate from a look-alike page; pin it per language.
  expect(container.textContent).toContain('完整访问权限');
});

it('renders Arabic RTL copy for an invalid token', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount('wrong', 'ar');
  const gate = container.querySelector('[data-web-shell-root]');
  expect(gate?.getAttribute('lang')).toBe('ar');
  expect(gate?.getAttribute('dir')).toBe('rtl');
  expect(container.textContent).toContain('الاتصال بـ Qwen Code');
  expect(container.textContent).toContain('الرمز غير صالح أو منتهي الصلاحية');
  expect(container.textContent).not.toContain('Invalid or expired');
});

it('renders the zh-TW copy for an invalid token', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount('wrong', 'zh-TW');
  expect(container.textContent).toContain('連線到 Qwen Code');
  expect(container.textContent).toContain('令牌無效或已過期');
  expect(container.textContent).not.toContain('Invalid or expired');
  expect(container.textContent).toContain('完整訪問權限');
});

it('probes the daemon capabilities endpoint', async () => {
  const fetch = vi.fn().mockResolvedValue(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(fetch.mock.calls[0][0]).toBe('http://daemon.test/capabilities');
});

it('auto-retries a generic 5xx and then mounts', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 500 }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon is not ready. Retrying…');
  await act(async () => {
    vi.advanceTimersByTime(2_000);
  });
  expect(container.textContent).toBe('Connected ');
});

it('honors Retry-After on rate limiting without claiming a cold start', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 429, retryAfter: '1' }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon is not ready. Retrying…');
  expect(container.textContent).not.toContain('Daemon is starting…');
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  expect(container.textContent).toBe('Connected ');
});

it('parses an HTTP-date Retry-After', async () => {
  vi.useFakeTimers();
  const when = new Date(Date.now() + 1_000).toUTCString();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, retryAfter: when }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon is starting…');
  await act(async () => {
    vi.advanceTimersByTime(1_500);
  });
  expect(container.textContent).toBe('Connected ');
});

it('clamps an outsized Retry-After to the retry ceiling', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, retryAfter: '3600' }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon is starting…');
  await act(async () => {
    vi.advanceTimersByTime(29_000);
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('Connected ');
});

it('floors a zero Retry-After at one second', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, retryAfter: '0' }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  await act(async () => {
    vi.advanceTimersByTime(999);
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    vi.advanceTimersByTime(1);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('Connected ');
});

it('floors an already-past HTTP-date Retry-After', async () => {
  vi.useFakeTimers();
  const past = new Date(Date.now() - 60_000).toUTCString();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, retryAfter: past }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('Connected ');
});

it('falls back to the fixed delay for an unparsable Retry-After', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, retryAfter: 'soon' }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  await act(async () => {
    vi.advanceTimersByTime(1_999);
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    vi.advanceTimersByTime(1);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('Connected ');
});

it('leaves the submit button enabled once the token form is up', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount();
  expect(tokenInput()).not.toBeNull();
  expect(submitButton().disabled).toBe(false);
  expect(container.textContent).toContain('grants full access to the daemon');
});

it('resets the live region when a retry probe starts', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 401 }))
    .mockImplementation(hangingFetch());
  vi.stubGlobal('fetch', fetch);
  await mount('wrong');
  expect(container.textContent).toContain('Invalid or expired');
  act(() => {
    const input = tokenInput();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'good');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(submitForm);
  // The operator must see the submit accepted, not the stale 401 copy, for
  // the whole in-flight probe.
  const live = container.querySelector('[role="status"]');
  expect(live?.textContent).toContain('Connecting');
  expect(live?.textContent).not.toContain('Invalid or expired');
});

it('keeps a manually typed token after a rejected submit', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 401 }))
    .mockResolvedValueOnce(stubResponse({ status: 401 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  act(() => {
    const input = tokenInput();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'typo-token');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(submitForm);
  expect(container.textContent).toContain('Invalid or expired');
  // Only a rejected initial credential is cleared; a typo the operator just
  // made must stay editable instead of vanishing behind the masked input.
  expect(tokenInput().value).toBe('typo-token');
});

it('keeps the 2 s retry cadence for repeated cold-start 503s', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(stubResponse({ status: 503 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon is starting…');
  await expectNextProbeAfter(fetch, 1, 2_000);
  await expectNextProbeAfter(fetch, 2, 2_000);
});

it('treats a bare 503 without the failure code as transient', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, body: { code: 'x' } }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  await act(async () => {
    vi.advanceTimersByTime(2_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('Connected ');
});

it('clears a rejected stored credential instead of pre-filling it', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount('stale-token');
  expect(container.querySelector('input[type="password"]')?.value).toBe('');
  expect(container.textContent).toContain('Invalid or expired');
});

it('keeps a token typed during an automatic retry when that retry is rejected', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503 }))
    .mockResolvedValueOnce(stubResponse({ status: 401 }));
  vi.stubGlobal('fetch', fetch);
  await mount('stale-token');
  // A transient 503 arms a retry and leaves the field editable for the whole
  // window, so the operator can type before the next probe settles.
  expect(fetch).toHaveBeenCalledTimes(1);
  act(() => {
    const input = tokenInput();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'fresh-token');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    vi.advanceTimersByTime(2_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  // The retry re-probes the credential the gate started with, so the 401 is a
  // verdict about that one — never about the value just typed.
  for (const call of fetch.mock.calls) {
    expect(new Headers((call[1] as RequestInit).headers)).toEqual(
      new Headers({
        Authorization: 'Bearer stale-token',
      }),
    );
  }
  expect(tokenInput().value).toBe('fresh-token');
});

it('scopes and themes the gate root like the app root', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount();
  const gate = container.querySelector('[data-web-shell-gate]');
  expect(gate).not.toBeNull();
  expect(gate?.hasAttribute('data-web-shell-root')).toBe(true);
  expect(gate?.hasAttribute('data-web-shell-shadcn')).toBe(true);
  expect(gate?.classList.contains('dark')).toBe(true);
  expect(gate?.classList.contains(AppStyles.themeDark)).toBe(true);
});

it('applies the light palette when requested', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount(undefined, 'en', 'light');
  const gate = container.querySelector('[data-web-shell-gate]');
  expect(gate?.classList.contains('dark')).toBe(false);
  expect(gate?.classList.contains(AppStyles.themeLight)).toBe(true);
});

it('keeps the transient status and an enabled button during automatic retries', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, retryAfter: '1' }))
    .mockImplementation(hangingFetch());
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon is starting');
  // Mid-cycle: the automatic probe is in flight, but the transient copy and
  // the button stay put — a manual retry can always jump the queue, and a
  // screen reader is not re-announced once per cycle.
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  const live = container.querySelector('[role="status"]');
  expect(live?.textContent).toContain('Daemon is starting');
  expect(submitButton().disabled).toBe(false);
});

it('clamps an HTTP-date Retry-After to the ceiling too', async () => {
  vi.useFakeTimers();
  const when = new Date(Date.now() + 3_600_000).toUTCString();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 503, retryAfter: when }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  await act(async () => {
    vi.advanceTimersByTime(29_000);
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    vi.advanceTimersByTime(1_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('Connected ');
});

it('treats a failed runtime as permanent even with Retry-After attached', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(
    stubResponse({
      status: 503,
      retryAfter: '5',
      body: { code: 'daemon_runtime_failed', error: 'boom' },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('Daemon failed to start. boom');
  expect(container.textContent).not.toContain('Connected ');
  await act(async () => {
    vi.advanceTimersByTime(60_000);
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([401, 403])('never auto-retries a %i answer', async (status) => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(stubResponse({ status }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  await act(async () => {
    vi.advanceTimersByTime(60_000);
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('asks a first-visit operator to enter the token, not correct an invalid one', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount();
  expect(container.textContent).toContain(
    'Enter the bearer token from the server’s remote connection settings or startup output.',
  );
  expect(container.textContent).not.toContain('Invalid or expired');
  expect(container.textContent).not.toContain('Connected ');
  // The destination is on screen — the only in-UI cue distinguishing this
  // gate from a look-alike page asking for the same credential.
  expect(container.textContent).toContain('http://daemon.test');
});

it('asks a first-visit zh-CN operator for the bearer token', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount(undefined, 'zh-CN');
  // The shared prefix appears in both zh messages, so key on the tail.
  expect(container.textContent).toContain('bearer token');
  expect(container.textContent).not.toContain('令牌无效或已过期');
});

it('trims a whitespace-padded typed token before probing and persisting', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(stubResponse({ status: 401 }))
    .mockResolvedValueOnce(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  act(() => {
    const input = tokenInput();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, '  padded-token  ');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(submitForm);
  expect(container.textContent).toContain('Connected padded-token');
  expect(sessionStorage.getItem('qwen-daemon-token:http://daemon.test')).toBe(
    'padded-token',
  );
  expect(new Headers(fetch.mock.calls[1][1].headers)).toEqual(
    new Headers({
      Authorization: 'Bearer padded-token',
    }),
  );
});

it('lets a manual retry supersede an armed auto-retry', async () => {
  vi.useFakeTimers();
  const fetch = rejectedDiagnosisFetch((attempt) =>
    attempt === 0
      ? Promise.reject(new Error('Failed to fetch'))
      : Promise.resolve(stubResponse({ status: 200 })),
  );
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('network is unreachable');
  // The auto-retry is armed for 2 s; a manual submit inside that window
  // supersedes it, so exactly one more probe fires.
  await act(submitForm);
  expect(container.textContent).toBe('Connected ');
  await act(async () => {
    vi.advanceTimersByTime(60_000);
  });
  expect(probeCallCount(fetch)).toBe(2);
});

it('remembers the confirmed target for a reload without mounting the sidebar', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 200 })),
  );
  await mount();
  expect(isKnownDaemonTarget('http://daemon.test')).toBe(true);
});

it('updates the token destination hint when a local address is edited', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await act(async () =>
    root.render(
      <StandaloneAuth baseUrl={window.location.origin}>
        {() => <p>Connected</p>}
      </StandaloneAuth>,
    ),
  );
  expect(container.textContent).not.toContain(
    'sent to the address shown above',
  );
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(addressInput(), 'https://remote.example');
    addressInput().dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(container.textContent).toContain('sent to the address shown above');
  expect(
    container.querySelector('[data-slot="card-description"]')?.textContent,
  ).toBe('https://remote.example');
});

it('offers cross-origin diagnostics without treating network failures as permanent policy errors', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
  vi.stubGlobal('fetch', fetch);
  await mount();
  const message =
    'Cannot connect: the network is unreachable, or the target certificate is not trusted by this browser. Open the target address in a new tab to confirm any certificate prompt, check the network, then retry.';
  expect(container.querySelector('[role="status"]')?.textContent).toBe(message);
  expect(container.textContent?.split(message).length).toBe(2);
  expect(container.textContent).toContain('trusted TLS certificate');
  expect(container.textContent).not.toContain('Allow remote connections');
  expect(container.textContent).not.toContain(
    'advanced remote connection settings',
  );
  expect(container.textContent).not.toContain('without restarting the server');
  expect(container.textContent).not.toContain('cannot distinguish');
  expect(container.textContent).not.toContain('HTTP 403');
  const details = container.querySelector('details');
  expect(details?.open).toBe(true);
  expect(container.textContent).toContain(window.location.origin);
  expect(details?.querySelector('button')).toBeNull();
  expect(details?.querySelector('code')?.textContent).toBe(
    window.location.origin,
  );
  const copyButtons = Array.from(container.querySelectorAll('button')).filter(
    (button) => button.textContent === 'Copy page origin',
  );
  expect(copyButtons).toHaveLength(1);
  const link = Array.from(container.querySelectorAll('a')).find(
    (anchor) => anchor.textContent === 'Open target in new tab',
  );
  expect(link?.getAttribute('href')).toBe('http://daemon.test');
  expect(link?.getAttribute('target')).toBe('_blank');
  expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
  expect(probeCallCount(fetch)).toBe(1);
  expect(fetch).toHaveBeenCalledTimes(3);
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(probeCallCount(fetch)).toBe(2);
  expect(fetch).toHaveBeenCalledTimes(4);
});

it.each(
  REMOTE_FAILURE_CASES.flatMap((failure) =>
    (['en', 'zh-CN'] as const).map((language) => ({
      ...failure,
      language,
    })),
  ),
)(
  'renders $name cross-origin guidance in $language with actions',
  async ({
    handlers,
    expected,
    language,
    helpEntries,
    deepLinkConnections,
  }) => {
    vi.stubGlobal('fetch', diagnosisFetch(handlers));
    await mount(undefined, language);

    const origin = window.location.origin;
    const message = expected[language](origin);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      message,
    );
    // The status card owns the failure message; help must not repeat it.
    expect(container.textContent?.split(message).length).toBe(2);
    expect(container.textContent).not.toContain(
      language === 'en' ? 'cannot distinguish' : '无法区分',
    );
    const details = container.querySelector('details');
    expect(details?.open).toBe(true);
    expect(details?.querySelector('button')).toBeNull();
    expect(details?.querySelector('code')?.textContent).toBe(origin);
    expect(details?.textContent).not.toContain(message);

    const relevantEntries = new Set<string>(helpEntries);
    for (const [entry, copy] of Object.entries(HELP_ENTRY_COPY)) {
      if (relevantEntries.has(entry)) {
        expect(details?.textContent).toContain(copy[language]);
      } else {
        expect(details?.textContent).not.toContain(copy[language]);
      }
    }

    const copyLabel = language === 'en' ? 'Copy page origin' : '复制页面来源';
    const openLabel = deepLinkConnections
      ? language === 'en'
        ? 'Open target connection settings'
        : '打开目标连接设置'
      : language === 'en'
        ? 'Open target in new tab'
        : '在新标签页打开目标地址';
    expect(
      Array.from(container.querySelectorAll('button')).filter(
        (button) => button.textContent === copyLabel,
      ),
    ).toHaveLength(1);
    const link = Array.from(container.querySelectorAll('a')).find(
      (anchor) => anchor.textContent === openLabel,
    );
    expect(link?.getAttribute('href')).toBe(
      deepLinkConnections
        ? 'http://daemon.test/settings?category=Connections'
        : 'http://daemon.test',
    );
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
  },
);

it('re-probes an origin-denied remote failure after 15 s', async () => {
  vi.useFakeTimers();
  const fetch = diagnosisFetch({
    simple: () =>
      Promise.resolve(
        stubResponse({
          status: 403,
          body: { code: 'cors_origin_denied' },
        }),
      ),
  });
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(probeCallCount(fetch)).toBe(1);
  expect(diagnosisCallCount(fetch)).toBe(1);
  await expectNextProbeAfter(fetch, 1, 15_000);
  expect(diagnosisCallCount(fetch)).toBe(1);
  await expectNextProbeAfter(fetch, 2, 15_000);
  expect(diagnosisCallCount(fetch)).toBe(1);
});

it('classifies a readable 403 cors_origin_denied probe response without a preflight', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(
    stubResponse({
      status: 403,
      body: {
        error: 'Request denied by CORS policy',
        code: 'cors_origin_denied',
      },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  await mount();
  const origin = window.location.origin;
  const message = `The target daemon refused this page’s origin: ${origin} (CORS). Open “Settings → Connections” on the target daemon and click Allow under blocked page origins (or add it under “Advanced connection settings → Additional page origins”), then retry.`;
  expect(container.querySelector('[role="status"]')?.textContent).toBe(message);
  const details = container.querySelector('details');
  expect(details?.open).toBe(true);
  expect(details?.textContent).toContain(HELP_ENTRY_COPY.setupOrigins.en);
  expect(details?.textContent).not.toContain(HELP_ENTRY_COPY.setupCommand.en);
  expect(
    Array.from(container.querySelectorAll('button')).filter(
      (button) => button.textContent === 'Copy page origin',
    ),
  ).toHaveLength(1);
  const link = Array.from(container.querySelectorAll('a')).find(
    (anchor) => anchor.textContent === 'Open target connection settings',
  );
  expect(link?.getAttribute('href')).toBe(
    'http://daemon.test/settings?category=Connections',
  );
  expect(link?.getAttribute('target')).toBe('_blank');
  expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
  expect(probeCallCount(fetch)).toBe(1);
  expect(diagnosisCallCount(fetch)).toBe(0);
  expect(fetch).toHaveBeenCalledTimes(1);
  await expectNextProbeAfter(fetch, 1, 15_000);
  expect(probeCallCount(fetch)).toBe(2);
  expect(diagnosisCallCount(fetch)).toBe(0);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('keeps the policy-blocked copy for a readable 403 without the CORS denial code', async () => {
  const fetch = vi.fn().mockResolvedValue(
    stubResponse({
      status: 403,
      body: { error: 'Request denied by CORS policy' },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(container.textContent).toContain('HTTP 403');
  expect(container.textContent).toContain('Host policy');
  expect(container.querySelector('details')?.open).toBe(true);
  expect(container.querySelector('a')).toBeNull();
  expect(probeCallCount(fetch)).toBe(1);
  expect(diagnosisCallCount(fetch)).toBe(0);
});

it('drops a readable 403 body that settles after the probe lost ownership', async () => {
  vi.useFakeTimers();
  let releaseBody: (body: unknown) => void = () => {};
  const pendingBody = new Promise((resolve) => {
    releaseBody = resolve;
  });
  const fetch = vi
    .fn()
    .mockImplementationOnce(() =>
      Promise.resolve({
        ...stubResponse({ status: 403 }),
        json: () => pendingBody,
      }),
    )
    .mockResolvedValue(stubResponse({ status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(probeCallCount(fetch)).toBe(1);
  const address = container.querySelector('#daemon-address');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    )?.set;
    setter?.call(address, 'http://other.test');
    address?.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    releaseBody({ code: 'cors_origin_denied' });
    await pendingBody;
  });
  expect(container.textContent).not.toContain('refused this page');
  expect(container.querySelector('details')?.open).toBeFalsy();
  expect(probeCallCount(fetch)).toBe(1);
});

it('caches the readable-403 origin-denied class for the next auto retry', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      stubResponse({
        status: 403,
        body: { code: 'cors_origin_denied' },
      }),
    )
    .mockRejectedValue(new TypeError('Failed to fetch'));
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(probeCallCount(fetch)).toBe(1);
  expect(diagnosisCallCount(fetch)).toBe(0);
  await expectNextProbeAfter(fetch, 1, 15_000);
  expect(probeCallCount(fetch)).toBe(2);
  expect(diagnosisCallCount(fetch)).toBe(0);
  expect(container.querySelector('[role="status"]')?.textContent).toContain(
    'refused this page',
  );
});

it('re-probes a cross-origin-blocked remote failure after 15 s', async () => {
  vi.useFakeTimers();
  const fetch = diagnosisFetch({
    simple: () => Promise.reject(new TypeError('Failed to fetch')),
    noCors: () => Promise.resolve({ type: 'opaque' }),
  });
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(probeCallCount(fetch)).toBe(1);
  expect(diagnosisCallCount(fetch)).toBe(2);
  await expectNextProbeAfter(fetch, 1, 15_000);
  expect(diagnosisCallCount(fetch)).toBe(2);
});

it('reuses the cached config-class failure without re-diagnosing on auto retry', async () => {
  vi.useFakeTimers();
  const simple = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
  const noCors = vi.fn(() => Promise.resolve({ type: 'opaque' }));
  const fetch = diagnosisFetch({ simple, noCors });
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(probeCallCount(fetch)).toBe(1);
  expect(simple).toHaveBeenCalledTimes(1);
  expect(noCors).toHaveBeenCalledTimes(1);
  await expectNextProbeAfter(fetch, 1, 15_000);
  expect(probeCallCount(fetch)).toBe(2);
  expect(simple).toHaveBeenCalledTimes(1);
  expect(noCors).toHaveBeenCalledTimes(1);
  await expectNextProbeAfter(fetch, 2, 15_000);
  expect(probeCallCount(fetch)).toBe(3);
  expect(simple).toHaveBeenCalledTimes(1);
  expect(noCors).toHaveBeenCalledTimes(1);
});

it('backs off network-or-cert remote failures to 30 s', async () => {
  vi.useFakeTimers();
  const fetch = rejectedDiagnosisFetch(() =>
    Promise.reject(new TypeError('Failed to fetch')),
  );
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(diagnosisCallCount(fetch)).toBe(2);
  const delays = [2_000, 4_000, 8_000, 15_000, 30_000, 30_000];
  let probes = 1;
  for (const delay of delays) {
    await expectNextProbeAfter(fetch, probes, delay);
    probes += 1;
    expect(diagnosisCallCount(fetch)).toBe(2);
  }
  expect(probes).toBe(7);
});

it('backs off an allowed-probe-failed remote failure', async () => {
  vi.useFakeTimers();
  const fetch = diagnosisFetch({
    simple: () => Promise.resolve(stubResponse({ status: 401 })),
  });
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(diagnosisCallCount(fetch)).toBe(1);
  await expectNextProbeAfter(fetch, 1, 2_000);
  expect(diagnosisCallCount(fetch)).toBe(1);
  await expectNextProbeAfter(fetch, 2, 4_000);
  expect(diagnosisCallCount(fetch)).toBe(1);
});

it('resets the remote backoff and re-diagnoses when the operator retries manually', async () => {
  vi.useFakeTimers();
  const fetch = rejectedDiagnosisFetch(() =>
    Promise.reject(new TypeError('Failed to fetch')),
  );
  vi.stubGlobal('fetch', fetch);
  await mount();
  expect(probeCallCount(fetch)).toBe(1);
  expect(diagnosisCallCount(fetch)).toBe(2);
  await expectNextProbeAfter(fetch, 1, 2_000);
  expect(probeCallCount(fetch)).toBe(2);
  expect(diagnosisCallCount(fetch)).toBe(2);
  // The next auto-retry is armed for 4 s; a manual retry probes immediately,
  // re-runs diagnosis, and restarts the sequence at its 2 s first step.
  await act(submitForm);
  expect(probeCallCount(fetch)).toBe(3);
  expect(diagnosisCallCount(fetch)).toBe(4);
  await expectNextProbeAfter(fetch, 3, 2_000);
  expect(probeCallCount(fetch)).toBe(4);
  expect(diagnosisCallCount(fetch)).toBe(4);
});

it('resets the remote backoff and re-diagnoses when the target address changes', async () => {
  vi.useFakeTimers();
  const fetch = rejectedDiagnosisFetch(() =>
    Promise.reject(new TypeError('Failed to fetch')),
  );
  vi.stubGlobal('fetch', fetch);
  const renderGate = (baseUrl: string) =>
    act(async () =>
      root.render(
        <StandaloneAuth baseUrl={baseUrl}>
          {(token) => <p>Connected {token}</p>}
        </StandaloneAuth>,
      ),
    );
  await renderGate('http://daemon.test');
  expect(diagnosisCallCount(fetch)).toBe(2);
  await expectNextProbeAfter(fetch, 1, 2_000);
  expect(diagnosisCallCount(fetch)).toBe(2);
  // The second failure armed a 4 s step. Switching the target launches a
  // fresh probe, re-runs diagnosis, and restarts the backoff at the 2 s step.
  await renderGate('http://other-daemon.test');
  expect(probeCallCount(fetch)).toBe(3);
  expect(diagnosisCallCount(fetch)).toBe(4);
  const probeCalls = fetch.mock.calls.filter((call) => isProbeInit(call[1]));
  expect(probeCalls[2]?.[0]).toBe('http://other-daemon.test/capabilities');
  await expectNextProbeAfter(fetch, 3, 2_000);
  expect(diagnosisCallCount(fetch)).toBe(4);
});

it('copies the page origin and shows brief copy feedback', async () => {
  vi.stubGlobal(
    'fetch',
    diagnosisFetch({
      simple: () =>
        Promise.resolve(
          stubResponse({
            status: 403,
            body: { code: 'cors_origin_denied' },
          }),
        ),
    }),
  );
  const writeText = navigator.clipboard.writeText as ReturnType<typeof vi.fn>;
  writeText.mockClear();
  writeText.mockResolvedValue(undefined);
  await mount();

  const copyButtons = () =>
    Array.from(container.querySelectorAll('button')).filter(
      (button) => button.textContent === 'Copy page origin',
    );
  // Only the card action offers the copy control; help keeps plain text.
  expect(copyButtons()).toHaveLength(1);
  expect(container.querySelector('details button')).toBeNull();

  await act(async () => {
    copyButtons()[0].click();
  });
  expect(writeText).toHaveBeenCalledWith(window.location.origin);
  expect(container.textContent).toContain('Copied');

  writeText.mockRejectedValueOnce(new Error('denied'));
  await act(async () => {
    copyButtons()[0].click();
  });
  expect(container.textContent).toContain('Copy failed. Copy it manually.');
});

it('keeps all four general setup entries when help is opened without a failure', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(stubResponse({ status: 401 })),
  );
  await mount();

  const details = container.querySelector('details');
  expect(details?.open).toBe(false);
  expect(details?.querySelector('button')).toBeNull();
  expect(details?.querySelector('code')?.textContent).toBe(
    window.location.origin,
  );
  expect(details?.textContent).toContain('Allow remote connections');
  expect(details?.textContent).toContain('trusted TLS certificate');
  expect(details?.textContent).toContain('advanced remote connection settings');
  expect(details?.textContent).toContain('without restarting the server');

  if (details) details.open = true;
  expect(details?.open).toBe(true);
});

it('keeps the same-origin unreachable copy without remote diagnosis', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
  vi.stubGlobal('fetch', fetch);
  await act(async () =>
    root.render(
      <StandaloneAuth baseUrl={window.location.origin}>
        {() => <p>Connected</p>}
      </StandaloneAuth>,
    ),
  );
  expect(container.textContent).toContain('Cannot reach the daemon. Retrying…');
  expect(container.textContent).not.toContain('network is unreachable');
  expect(container.querySelector('details')).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('aborts an in-flight diagnosis when the target is retired', async () => {
  vi.useFakeTimers();
  let rejectProbe: ((error: unknown) => void) | undefined;
  const diagnosisSignals: AbortSignal[] = [];
  const fetch = vi.fn((_url: string, init?: RequestInit) => {
    if (isProbeInit(init)) {
      return new Promise<Response>((_resolve, reject) => {
        rejectProbe = reject;
      });
    }
    if (init?.signal) diagnosisSignals.push(init.signal);
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () =>
        reject(new DOMException('Aborted', 'AbortError')),
      );
    });
  });
  vi.stubGlobal('fetch', fetch);
  await mount();

  await act(async () => {
    rejectProbe?.(new TypeError('Failed to fetch'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(diagnosisSignals).toHaveLength(1);
  expect(diagnosisSignals[0].aborted).toBe(false);

  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(addressInput(), window.location.origin);
    addressInput().dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(diagnosisSignals[0].aborted).toBe(true);
  expect(container.textContent).toContain('Connection paused');
  expect(container.textContent).not.toContain('network is unreachable');

  await act(async () => {
    await vi.advanceTimersByTimeAsync(12_000);
  });
  expect(probeCallCount(fetch)).toBe(1);
  expect(diagnosisSignals).toHaveLength(1);
});

it('aborts an in-flight diagnosis when the operator retries', async () => {
  vi.useFakeTimers();
  let rejectProbe: ((error: unknown) => void) | undefined;
  const diagnosisSignals: AbortSignal[] = [];
  const fetch = vi.fn((_url: string, init?: RequestInit) => {
    if (isProbeInit(init)) {
      return new Promise<Response>((_resolve, reject) => {
        rejectProbe = reject;
      });
    }
    if (init?.signal) diagnosisSignals.push(init.signal);
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () =>
        reject(new DOMException('Aborted', 'AbortError')),
      );
    });
  });
  vi.stubGlobal('fetch', fetch);
  await mount();

  await act(async () => {
    rejectProbe?.(new TypeError('Failed to fetch'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(diagnosisSignals).toHaveLength(1);

  await act(submitForm);
  expect(diagnosisSignals[0].aborted).toBe(true);
  expect(probeCallCount(fetch)).toBe(2);
  expect(container.querySelector('[role="status"]')?.textContent).toContain(
    'Connecting',
  );
  expect(diagnosisSignals).toHaveLength(1);
});

it.each([
  ['http://remote.example:4170', false],
  ['http://127.0.0.1:4170', true],
])('checks mixed content before probing %s', async (baseUrl, allowed) => {
  const originalLocation = Object.getOwnPropertyDescriptor(window, 'location')!;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: new URL('https://shell.example/'),
  });
  const fetchMock = vi.fn().mockResolvedValue(stubResponse({ status: 401 }));
  vi.stubGlobal('fetch', fetchMock);
  try {
    await act(async () =>
      root.render(
        <StandaloneAuth baseUrl={baseUrl} initialToken="secret">
          {() => <p>Connected</p>}
        </StandaloneAuth>,
      ),
    );
    expect(fetchMock).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (!allowed) {
      expect(container.textContent).toContain('HTTPS page cannot connect');
      expect(container.querySelector('details')?.open).toBe(true);
      expect(container.textContent).not.toContain('Connected');
      expect(getDaemonToken(baseUrl)).not.toBe('secret');
      await act(submitForm);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  } finally {
    Object.defineProperty(window, 'location', originalLocation);
  }
});

it('remembers only the selected daemon in the current tab across reload checks', async () => {
  sessionStorage.clear();
  expect(isKnownDaemonTarget('https://remote.example')).toBe(false);
  confirmDaemonTarget('https://remote.example');
  expect(isKnownDaemonTarget('https://remote.example')).toBe(true);
  expect(isKnownDaemonTarget('https://remote.example')).toBe(true);
  expect(isKnownDaemonTarget('https://other.example')).toBe(false);
  confirmDaemonTarget('https://other.example');
  expect(isKnownDaemonTarget('https://remote.example')).toBe(false);
  sessionStorage.clear();
});

// A switch whose credential cannot ride along is refused, and the gate has to
// say so: the screen would otherwise sit unchanged and read as a no-op.
it('reports a refused target switch', async () => {
  vi.stubGlobal('fetch', hangingFetch());
  const onChangeTarget = vi.fn(() => false);
  await mount(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    onChangeTarget,
  );
  act(() => {
    const input = addressInput();
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'https://other.example:4170');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(submitForm);
  expect(onChangeTarget).toHaveBeenCalledWith(
    'https://other.example:4170',
    undefined,
  );
  expect(container.textContent).toContain('could not be carried');
});
