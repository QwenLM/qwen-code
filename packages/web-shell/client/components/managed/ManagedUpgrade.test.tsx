// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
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

type UpgradeProps = {
  language?: WebShellLanguage;
  actionsEnabled?: boolean;
};

async function mount(props: UpgradeProps = {}) {
  await act(async () =>
    root.render(
      <I18nProvider language={props.language ?? 'en'}>
        <WebShellPortalRootContext.Provider value={portal}>
          <ManagedUpgrade actionsEnabled={props.actionsEnabled} />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
}

async function open(props: UpgradeProps = {}) {
  await mount(props);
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
  Response.json(idle, { status: 503 }),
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

it('accepts a JSON status with a charset parameter', async () => {
  request.mockResolvedValueOnce(
    new Response(JSON.stringify(idle), {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    }),
  );
  await mount();
  expect(container.querySelector('button')!.textContent).toBe(
    'Managed upgrade',
  );
});

it('shows the up-to-date line when no release is staged', async () => {
  request.mockResolvedValueOnce(Response.json({ ...idle, available: null }));
  await open();
  expect(portal.textContent).toContain('Up to date');
  expect(button(apply)).toBeUndefined();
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

it('surfaces unavailable release discovery when no completion can be claimed', async () => {
  request.mockResolvedValueOnce(
    Response.json({
      ...succeeded,
      current: '1',
      target: '2',
      discoveryFailed: true,
    }),
  );
  await open();
  expect(portal.textContent).toContain('Unable to check for updates');
  expect(button(apply)).toBeUndefined();
});

it('reports a completion that finished before this mount', async () => {
  request.mockResolvedValue(Response.json({ ...succeeded }));
  await open();
  expect(portal.textContent).toContain('Refresh the page');
  expect(button(apply)).toBeUndefined();
});

it('offers a newer staged release instead of a stale completion banner', async () => {
  request.mockResolvedValue(Response.json({ ...succeeded, available: '3' }));
  await open();
  expect(portal.textContent).not.toContain('Refresh the page');
  expect(button(apply)).toBeDefined();
  expect(portal.textContent).toContain('3');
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

it('allows a fresh apply after a rejected one is manually re-checked', async () => {
  request
    .mockResolvedValueOnce(Response.json(idle))
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(Response.json(idle))
    .mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockImplementation(async () =>
      Response.json({
        ...idle,
        available: null,
        phase: 'install',
        target: '2',
      }),
    );
  await open();
  await act(async () => button(apply)!.click());
  expect(portal.textContent).toContain('not confirmed');
  await act(async () => button('Check for updates')!.click());
  await act(async () => button(apply)!.click());
  expect(
    request.mock.calls.filter(([, init]) => init?.method === 'POST'),
  ).toHaveLength(2);
});

it('resets the mismatch budget when the accepted job is observed again', async () => {
  const other = () =>
    Response.json({ ...succeeded, current: '3', target: '3' });
  request
    .mockResolvedValueOnce(
      Response.json({
        ...idle,
        available: null,
        phase: 'install',
        target: '2',
      }),
    )
    .mockResolvedValueOnce(other())
    .mockResolvedValueOnce(other())
    .mockResolvedValueOnce(other())
    .mockResolvedValueOnce(
      Response.json({
        ...idle,
        available: null,
        phase: 'install',
        target: '2',
      }),
    )
    .mockImplementation(other);
  await open();
  for (let i = 0; i < 3; i++) await tick();
  expect(portal.textContent).toContain('Waiting for upgrade status');
  await tick();
  expect(portal.textContent).toContain('install · 2');
  for (let i = 0; i < 3; i++) await tick();
  expect(portal.textContent).toContain('Waiting for upgrade status');
  expect(portal.textContent).not.toContain('not confirmed');
  await tick();
  expect(portal.textContent).toContain('not confirmed');
  expect(request).toHaveBeenCalledTimes(9);
});

it('reports the accepted success even when release discovery failed (R2-6)', async () => {
  request
    .mockResolvedValueOnce(Response.json(idle))
    .mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockResolvedValueOnce(
      Response.json({ ...succeeded, discoveryFailed: true }),
    );
  await open();
  await act(async () => button(apply)!.click());
  await tick();
  expect(portal.textContent).toContain('Refresh the page');
  expect(portal.textContent).not.toContain('Unable to check for updates');
  expect(container.querySelector('button')!.textContent).toBe(
    'Managed upgrade · ✓',
  );
  await tick();
  expect(request).toHaveBeenCalledTimes(3);
});

it('disables both actions while a manual re-read is in flight (R2-11)', async () => {
  request.mockResolvedValueOnce(Response.json(idle));
  await open();
  let resolveRead!: (value: Response) => void;
  request.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        resolveRead = resolve;
      }),
  );
  await act(async () => button('Check for updates')!.click());
  expect(button('Check for updates')!.disabled).toBe(true);
  expect(button(apply)!.disabled).toBe(true);
  await act(async () => resolveRead(Response.json(idle)));
  expect(button('Check for updates')!.disabled).toBe(false);
  expect(button(apply)!.disabled).toBe(false);
});

it('renders the dialog with both actions disabled when actionsEnabled is false', async () => {
  request.mockResolvedValueOnce(Response.json(idle));
  await open({ actionsEnabled: false });
  expect(portal.textContent).toContain('1 → 2');
  expect(button('Check for updates')!.disabled).toBe(true);
  expect(button(apply)!.disabled).toBe(true);
});

it('continues polling a running upgrade when actions are disabled', async () => {
  // A shared Response body is consumed by the first read; every later read
  // needs a fresh one or the running phase is never actually observed.
  request.mockImplementation(async () =>
    Response.json({ ...idle, available: null, phase: 'install', target: '2' }),
  );
  await mount({ actionsEnabled: false });
  expect(container.querySelector('button')!.textContent).toBe(
    'Managed upgrade · …',
  );
  await tick();
  expect(request).toHaveBeenCalledTimes(2);
  expect(container.querySelector('button')!.textContent).toBe(
    'Managed upgrade · …',
  );
  await tick();
  expect(request).toHaveBeenCalledTimes(3);
  expect(container.querySelector('button')!.textContent).toBe(
    'Managed upgrade · …',
  );
});

it('aborts an in-flight read on unmount and stops polling', async () => {
  let resolveRead!: (value: Response) => void;
  request.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        resolveRead = resolve;
      }),
  );
  await mount();
  const signal = request.mock.calls[0][1]!.signal!;
  expect(signal.aborted).toBe(false);
  act(() => root.unmount());
  expect(signal.aborted).toBe(true);
  await act(async () =>
    resolveRead(Response.json({ ...idle, phase: 'install', target: '2' })),
  );
  await tick(4000);
  expect(request).toHaveBeenCalledTimes(1);
});

it('marks the closed trigger with the pending suffix while a job runs', async () => {
  request.mockResolvedValueOnce(
    Response.json({ ...idle, phase: 'install', target: '2' }),
  );
  await mount();
  expect(container.querySelector('button')!.textContent).toBe(
    'Managed upgrade · …',
  );
});

it('marks the closed trigger with the success suffix once the accepted job completes', async () => {
  request
    .mockResolvedValueOnce(
      Response.json({ ...idle, phase: 'install', target: '2' }),
    )
    .mockResolvedValueOnce(Response.json(succeeded));
  await mount();
  await tick();
  expect(container.querySelector('button')!.textContent).toBe(
    'Managed upgrade · ✓',
  );
});

it.each([
  Response.json({ ...idle, phase: 'failed', target: '2' }),
  Response.json({
    ...succeeded,
    current: '1',
    target: '2',
    discoveryFailed: true,
  }),
])(
  'marks the closed trigger with the alert suffix on failure or unavailable discovery %#',
  async (response) => {
    request.mockResolvedValueOnce(response);
    await mount();
    expect(container.querySelector('button')!.textContent).toBe(
      'Managed upgrade · !',
    );
  },
);

it('hides the manual check button while an upgrade is pending', async () => {
  request
    .mockResolvedValueOnce(
      Response.json({ ...idle, phase: 'install', target: '2' }),
    )
    .mockResolvedValueOnce(Response.json(succeeded));
  await open();
  expect(button('Check for updates')).toBeUndefined();
  expect(button(apply)).toBeUndefined();
  await tick();
  expect(button('Check for updates')).toBeDefined();
});

it.each([
  { current: 2 },
  { current: '' },
  { current: '   ' },
  { current: null },
  { current: {} },
  { target: 3 },
  { target: '' },
  { target: '  ' },
  { target: {} },
])('rejects a status with an invalid version field %#', async (patch) => {
  request.mockResolvedValueOnce(Response.json({ ...idle, ...patch }));
  await mount();
  await tick();
  expect(container.childElementCount).toBe(0);
  expect(request).toHaveBeenCalledTimes(1);
});

it.each([
  ['zh-CN', 'Managed 升级', '确认停机并升级', '影响所有用户'],
  ['zh-TW', 'Managed 升級', '確認停機並升級', '影響所有使用者'],
  [
    'ru',
    'Обновление Managed',
    'Подтвердить простой и обновить',
    'для всех пользователей',
  ],
  ['ar', 'ترقية Managed', 'تأكيد التوقف والترقية', 'لجميع المستخدمين'],
] as const)(
  'renders the upgrade dialog in %s',
  async (language, title, applyLabel, warningPart) => {
    request.mockResolvedValueOnce(Response.json(idle));
    await open({ language });
    expect(container.querySelector('button')!.textContent).toBe(title);
    expect(portal.textContent).toContain(title);
    expect(button(applyLabel)).toBeDefined();
    expect(portal.textContent).toContain(warningPart);
  },
);
