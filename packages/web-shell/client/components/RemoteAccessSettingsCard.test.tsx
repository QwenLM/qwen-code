// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { RemoteAccessSettingsCard } from './RemoteAccessSettingsCard';

const request = vi.hoisted(() => vi.fn());
const availability = vi.hoisted(() => ({ value: 'available' as string }));
vi.mock('../daemon/rest-request.js', () => ({
  createDaemonRestRequest: () => request,
}));
vi.mock('../daemon/availability-context.js', () => ({
  useDaemonAvailability: () => availability.value,
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ baseUrl: 'http://localhost:4173', token: 'operator' }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let container: HTMLDivElement;
const off = {
  active: false,
  canManage: true,
  externallyConfigured: false,
  interfaces: [{ address: '11.1.2.3', interfaceName: 'eth0' }],
  defaultPort: 4173,
};
const on = {
  ...off,
  active: true,
  generation: 'first',
  url: 'http://11.1.2.3:4173',
  address: '11.1.2.3',
  port: 4173,
};

beforeEach(() => {
  request.mockReset();
  availability.value = 'available';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const mount = (language: 'en' | 'zh-CN' = 'en') =>
  act(async () =>
    root.render(
      <I18nProvider language={language}>
        <RemoteAccessSettingsCard />
      </I18nProvider>,
    ),
  );
const toggle = () =>
  container.querySelector<HTMLButtonElement>('[role="switch"]')!;

it('stays off until the user enables access and then exposes address and token controls', async () => {
  request.mockResolvedValueOnce(Response.json(off));
  await mount();
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  expect(request).toHaveBeenCalledTimes(1);
  request.mockResolvedValueOnce(Response.json(on));
  await act(async () => toggle().click());
  expect(request.mock.calls[1][0]).toBe('/remote-access/enable');
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({
    address: '11.1.2.3',
    origins: [],
  });
  expect(toggle().getAttribute('aria-checked')).toBe('true');
  expect(
    container.querySelector<HTMLInputElement>(
      '[aria-label="Connection address"]',
    )?.value,
  ).toBe(on.url);
  request.mockResolvedValueOnce(Response.json({ ...on, token: 'secret' }));
  const reveal = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Show token',
  )!;
  await act(async () => reveal.click());
  expect(
    container.querySelector<HTMLInputElement>('#remote-access-token')?.value,
  ).toBe('secret');
  request.mockResolvedValueOnce(Response.json(off));
  await act(async () => toggle().click());
  expect(container.querySelector('#remote-access-token')).toBeNull();
  expect(toggle().getAttribute('aria-checked')).toBe('false');
});

it('reconciles a lost enable response rather than reporting a false off state', async () => {
  request.mockResolvedValueOnce(Response.json(off));
  await mount();
  request.mockRejectedValueOnce(new TypeError('connection lost'));
  request.mockResolvedValueOnce(Response.json(on));
  await act(async () => toggle().click());
  expect(request.mock.calls[2][0]).toBe('/remote-access');
  expect(toggle().getAttribute('aria-checked')).toBe('true');
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    'connection lost',
  );
});

it('does not let a remote client manage access or disguise an external primary as off', async () => {
  request.mockResolvedValueOnce(
    Response.json({
      active: false,
      canManage: false,
      externallyConfigured: true,
    }),
  );
  await mount();
  expect(container.querySelector('[role="switch"]')).toBeNull();
  expect(container.textContent).toContain('externally configured');
  expect(request).toHaveBeenCalledTimes(1);
});

it('clears a stale poll error once a later refresh succeeds (R1-7)', async () => {
  request.mockRejectedValueOnce(new Error('poll failed'));
  await mount();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    'poll failed',
  );
  request.mockResolvedValueOnce(Response.json(off));
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it('renders no interface Select when the server reports zero interfaces (R1-11)', async () => {
  request.mockResolvedValueOnce(Response.json({ ...off, interfaces: [] }));
  await mount();
  expect(container.querySelector('[role="combobox"]')).toBeNull();
  request.mockResolvedValueOnce(
    Response.json({
      ...off,
      interfaces: [
        { address: '11.1.2.3', interfaceName: 'eth0' },
        { address: '192.168.1.5', interfaceName: 'wlan0' },
      ],
    }),
  );
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(container.querySelector('[role="combobox"]')).not.toBeNull();
});

it('preserves the operator origins draft across an availability blip (R1-9)', async () => {
  request.mockResolvedValue(Response.json(off));
  await mount();
  const textarea = () =>
    container.querySelector<HTMLTextAreaElement>('#remote-access-origins')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    setter.call(textarea(), 'https://draft.example');
    textarea().dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(textarea().value).toBe('https://draft.example');
  // A transient daemon-availability blip re-runs the polling effect but must
  // not reset the identity-scoped draft.
  availability.value = 'unavailable';
  await mount();
  availability.value = 'available';
  await mount();
  expect(textarea().value).toBe('https://draft.example');
});

it('shows blocked origins and allows one by merging it into the configured origins', async () => {
  const status = {
    ...on,
    origins: ['https://existing.example'],
    rejectedOrigins: [
      { origin: 'https://page.example', count: 3, lastSeenAt: 2000 },
      { origin: 'https://other.example', count: 1, lastSeenAt: 1000 },
    ],
  };
  request.mockResolvedValueOnce(Response.json(status));
  await mount();
  expect(container.textContent).toContain('Blocked page origins');
  expect(container.textContent).toContain(
    'Allowing an origin applies the new origin allowlist and disconnects existing remote connections.',
  );
  const row = [...container.querySelectorAll('li')].find((item) =>
    item.textContent?.includes('https://page.example'),
  )!;
  expect(row.textContent).toContain('Blocked attempts: 3');

  request.mockResolvedValueOnce(
    Response.json({
      ...status,
      origins: ['https://existing.example', 'https://page.example'],
      rejectedOrigins: [
        { origin: 'https://other.example', count: 1, lastSeenAt: 1000 },
      ],
    }),
  );
  const allow = [...row.querySelectorAll('button')].find(
    (button) => button.textContent === 'Allow',
  )!;
  await act(async () => allow.click());
  expect(request.mock.calls[1][0]).toBe('/remote-access/origins');
  expect(request.mock.calls[1][1].method).toBe('POST');
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({
    origins: ['https://existing.example', 'https://page.example'],
  });
  const rows = [...container.querySelectorAll('li')].map(
    (item) => item.textContent ?? '',
  );
  expect(rows.some((text) => text.includes('https://page.example'))).toBe(
    false,
  );
  expect(rows.some((text) => text.includes('https://other.example'))).toBe(
    true,
  );
});

it('ignores unsaved origin draft edits when allowing a blocked origin', async () => {
  const status = {
    ...on,
    origins: ['https://existing.example'],
    rejectedOrigins: [
      { origin: 'https://page.example', count: 2, lastSeenAt: 2000 },
    ],
  };
  request.mockResolvedValueOnce(Response.json(status));
  await mount();
  const textarea = () =>
    container.querySelector<HTMLTextAreaElement>('#remote-access-origins')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    setter.call(textarea(), 'https://draft.example');
    textarea().dispatchEvent(new Event('input', { bubbles: true }));
  });
  request.mockResolvedValueOnce(
    Response.json({
      ...status,
      origins: ['https://existing.example', 'https://page.example'],
      rejectedOrigins: [],
    }),
  );
  const allow = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Allow',
  )!;
  await act(async () => allow.click());
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({
    origins: ['https://existing.example', 'https://page.example'],
  });
  expect(textarea().value).toBe('https://draft.example');
});

it('does not duplicate a blocked origin already present in the applied origins', async () => {
  const status = {
    ...on,
    origins: ['https://existing.example', 'https://page.example'],
    rejectedOrigins: [
      { origin: 'https://page.example', count: 2, lastSeenAt: 2000 },
    ],
  };
  request.mockResolvedValueOnce(Response.json(status));
  await mount();
  request.mockResolvedValueOnce(
    Response.json({
      ...status,
      rejectedOrigins: [],
    }),
  );
  const allow = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Allow',
  )!;
  await act(async () => allow.click());
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({
    origins: ['https://existing.example', 'https://page.example'],
  });
});

const certificate = {
  subject: 'CN=localhost',
  issuer: 'CN=qwen test root CA',
  fingerprintSha256:
    '9A:F5:3B:DD:43:85:15:67:E3:DD:2B:20:8C:98:F7:E1:66:9A:BC:AB:A9:9E:29:83:D8:CD:EE:21:3D:21:87:6D',
  validTo: 'Jun  6 02:22:19 2126 GMT',
};

const remount = async (language: 'en' | 'zh-CN') => {
  act(() => root.unmount());
  container.replaceChildren();
  root = createRoot(container);
  await mount(language);
};

it('shows compact certificate metadata and trust guidance for HTTPS', async () => {
  request.mockResolvedValueOnce(
    Response.json({ ...on, encrypted: true, certificate }),
  );
  await mount();
  const text = container.textContent ?? '';
  expect(text).toContain('This endpoint uses HTTPS');
  expect(text).toContain('Subject:');
  expect(text).toContain('CN=localhost');
  expect(text).toContain('Issuer:');
  expect(text).toContain('CN=qwen test root CA');
  expect(text).toContain('SHA-256 fingerprint:');
  expect(text).toContain(certificate.fingerprintSha256);
  expect(text).toContain('Valid until:');
  expect(text).toContain(certificate.validTo);
  expect(text).toContain('issuing root CA');
  expect(text).toContain('rootCA.pem');
  expect(text).toContain('trusted HTTPS proxy');

  request.mockResolvedValueOnce(
    Response.json({ ...on, encrypted: true, certificate }),
  );
  await remount('zh-CN');
  const zhText = container.textContent ?? '';
  expect(zhText).toContain('该入口使用 HTTPS');
  expect(zhText).toContain('签发者');
  expect(zhText).toContain('CN=qwen test root CA');
  expect(zhText).toContain('SHA-256 指纹');
  expect(zhText).toContain(certificate.fingerprintSha256);
  expect(zhText).toContain('有效期至');
  expect(zhText).toContain(certificate.validTo);
  expect(zhText).toContain('rootCA.pem');
  expect(zhText).toContain('受信任的 HTTPS 代理');
});

it('falls back to the encrypted hint without certificate metadata and hides it on HTTP', async () => {
  request.mockResolvedValueOnce(Response.json({ ...on, encrypted: true }));
  await mount();
  expect(container.textContent).toContain('This endpoint uses HTTPS');
  expect(container.textContent).not.toContain('SHA-256 fingerprint');
  expect(container.textContent).not.toContain('rootCA.pem');

  request.mockResolvedValueOnce(
    Response.json({ ...on, encrypted: false, certificate }),
  );
  await remount('en');
  expect(container.textContent).toContain('HTTP is unencrypted');
  expect(container.textContent).not.toContain('SHA-256 fingerprint');
  expect(container.textContent).not.toContain('rootCA.pem');
});

it('hides blocked origins when inactive, unmanaged, or empty', async () => {
  const rejectedOrigins = [
    { origin: 'https://page.example', count: 1, lastSeenAt: 1000 },
  ];
  request.mockResolvedValueOnce(Response.json({ ...off, rejectedOrigins }));
  await mount();
  expect(container.textContent).not.toContain('Blocked page origins');
  expect(container.textContent).not.toContain('https://page.example');

  act(() => root.unmount());
  container.replaceChildren();
  root = createRoot(container);
  request.mockResolvedValueOnce(
    Response.json({
      active: true,
      canManage: false,
      externallyConfigured: false,
      rejectedOrigins,
    }),
  );
  await mount();
  expect(container.textContent).not.toContain('Blocked page origins');
  expect(container.textContent).not.toContain('https://page.example');

  act(() => root.unmount());
  container.replaceChildren();
  root = createRoot(container);
  request.mockResolvedValueOnce(Response.json({ ...on, rejectedOrigins: [] }));
  await mount();
  expect(container.textContent).not.toContain('Blocked page origins');
});
