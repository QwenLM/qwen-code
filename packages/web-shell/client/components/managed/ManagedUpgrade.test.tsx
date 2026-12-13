// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ManagedUpgrade } from './ManagedUpgrade';

let root: Root;
let container: HTMLElement;
let portal: HTMLElement;
const request = vi.fn<typeof fetch>();
const idle = { current: '1', available: '2', phase: 'idle', target: null };
const succeeded = {
  current: '2',
  available: null,
  phase: 'succeeded',
  target: '2',
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', request.mockReset());
  container = document.createElement('div');
  portal = document.createElement('div');
  document.body.append(container, portal);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  portal.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount() {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          <ManagedUpgrade />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
}

async function open() {
  await mount();
  await act(async () => container.querySelector('button')!.click());
}

function button(label: string) {
  return Array.from(portal.querySelectorAll('button')).find(
    (b) => b.textContent === label,
  );
}

async function tick(ms = 2000) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}

const apply = 'Confirm downtime and upgrade';

it.each([
  Response.json(idle, { status: 403 }),
  new Response(JSON.stringify(idle)),
  Response.json({ ...idle, phase: 'unsupported' }),
  Response.json({ ...idle, available: 2 }),
  new Response('invalid', { headers: { 'Content-Type': 'application/json' } }),
  null,
])('hides unavailable or invalid upgrade status %#', async (response) => {
  if (response) request.mockResolvedValueOnce(response);
  else request.mockRejectedValueOnce(new Error('offline'));
  await mount();
  await tick();
  expect(container.childElementCount).toBe(0);
  expect(request).toHaveBeenCalledTimes(1);
});

it('checks before confirmation and polls only for the accepted target, ignoring stale successes', async () => {
  request
    .mockResolvedValueOnce(Response.json({ ...idle, available: null }))
    .mockResolvedValueOnce(Response.json(idle))
    .mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockResolvedValueOnce(
      Response.json({ ...idle, phase: 'succeeded', target: '1' }),
    )
    .mockResolvedValueOnce(Response.json({ ...succeeded, current: '1' }))
    .mockResolvedValueOnce(Response.json({ ...succeeded, target: '1' }))
    .mockResolvedValueOnce(
      Response.json({ ...idle, phase: 'preflight', target: '2' }),
    )
    .mockResolvedValueOnce(Response.json(succeeded));
  await open();
  expect(request).toHaveBeenCalledWith(
    '/managed-upgrade/v1/status',
    expect.objectContaining({
      mode: 'same-origin',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
    }),
  );
  expect(button(apply)).toBeUndefined();
  await act(async () => button('Check for updates')!.click());
  expect(portal.textContent).toContain('1 → 2');
  expect(portal.textContent).toContain('all users');
  expect(request).toHaveBeenCalledTimes(2);
  const confirm = button(apply)!;
  await act(async () => {
    confirm.click();
    confirm.click();
  });
  expect(request).toHaveBeenNthCalledWith(
    3,
    '/managed-upgrade/v1/apply',
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      mode: 'same-origin',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Managed-Upgrade': '1' },
      body: '{"version":"2"}',
    }),
  );
  for (let i = 0; i < 3; i++) {
    expect(portal.textContent).toContain('Waiting');
    expect(button(apply)).toBeUndefined();
    await tick();
  }
  expect(portal.textContent).toContain('preflight');
  await tick();
  expect(portal.textContent).toContain('Refresh the page');
  await tick();
  expect(request).toHaveBeenCalledTimes(8);
  expect(
    request.mock.calls.filter(([, init]) => init?.method === 'POST'),
  ).toHaveLength(1);
});

it('follows a subsequent deployment without polling forever for the previous target', async () => {
  request
    .mockResolvedValueOnce(
      Response.json({ ...idle, phase: 'install', target: '2' }),
    )
    .mockResolvedValueOnce(
      Response.json({ ...succeeded, phase: 'start', target: '3' }),
    )
    .mockResolvedValueOnce(
      Response.json({ ...succeeded, current: '3', target: '3' }),
    );
  await open();
  await tick();
  expect(portal.textContent).toContain('start · 3');
  await tick();
  expect(portal.textContent).toContain('Refresh the page');
  await tick();
  expect(request).toHaveBeenCalledTimes(3);
});

it('returns to manual checks if the accepted result was replaced while offline', async () => {
  request
    .mockResolvedValueOnce(
      Response.json({ ...idle, phase: 'start', target: '2' }),
    )
    .mockImplementation(async () =>
      Response.json({ ...succeeded, current: '3', target: '3' }),
    );
  await open();
  for (let i = 0; i < 4; i++) await tick();
  expect(portal.textContent).toContain('not confirmed');
  expect(button('Check for updates')?.disabled).toBe(false);
  await tick();
  expect(request).toHaveBeenCalledTimes(5);
});

it('distinguishes a completed job from unavailable release discovery', async () => {
  request.mockResolvedValueOnce(
    Response.json({ ...succeeded, discoveryFailed: true }),
  );
  await open();
  expect(portal.textContent).toContain('Unable to check for updates');
  expect(button(apply)).toBeUndefined();
});

it('bounds polling during a sustained status outage', async () => {
  request
    .mockResolvedValueOnce(
      Response.json({ ...idle, phase: 'install', target: '2' }),
    )
    .mockImplementation(async () => new Response(null, { status: 503 }));
  await open();
  for (let i = 0; i < 6; i++) await tick();
  expect(request).toHaveBeenCalledTimes(5);
  expect(container.childElementCount).toBe(0);
});

it('resumes polling after reload and requires manual recovery after failure', async () => {
  request
    .mockResolvedValueOnce(
      Response.json({ ...idle, phase: 'install', target: '2' }),
    )
    .mockResolvedValueOnce(
      Response.json({ ...idle, phase: 'failed', target: '2' }),
    );
  await open();
  expect(portal.textContent).toContain('install');
  expect(button(apply)).toBeUndefined();
  await tick();
  expect(portal.textContent).toContain('manually');
  expect(button(apply)).toBeUndefined();
  await tick();
  expect(request.mock.calls.map(([url]) => url)).toEqual(
    Array(2).fill('/managed-upgrade/v1/status'),
  );
});

it.each(['poll', 'apply'])(
  'stops on revoked permission during %s',
  async (step) => {
    request
      .mockResolvedValueOnce(
        Response.json(
          step === 'poll' ? { ...idle, phase: 'drain', target: '2' } : idle,
        ),
      )
      .mockResolvedValueOnce(Response.json(idle, { status: 403 }));
    await open();
    if (step === 'apply') await act(async () => button(apply)!.click());
    else await tick();
    expect(container.childElementCount).toBe(0);
    expect(portal.textContent).toBe('');
    await tick();
    expect(request).toHaveBeenCalledTimes(2);
  },
);

it.each([200, 409, null])(
  'does not accept or replay a non-202 request (%s)',
  async (code) => {
    request.mockResolvedValueOnce(Response.json(idle));
    if (code)
      request.mockResolvedValueOnce(new Response(null, { status: code }));
    else request.mockRejectedValueOnce(new Error('lost response'));
    await open();
    await act(async () => button(apply)!.click());
    expect(portal.textContent).toContain('not confirmed');
    expect(button(apply)).toBeUndefined();
    await tick();
    expect(request).toHaveBeenCalledTimes(2);
  },
);
