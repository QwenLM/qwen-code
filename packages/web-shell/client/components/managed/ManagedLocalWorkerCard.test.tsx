// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedLocalWorkerCard } from './ManagedLocalWorkerCard';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const path = '/managed/local/worker';
const unpaired = { paired: false, running: false, enabled: false };
const paired = {
  ...unpaired,
  paired: true,
  serverUrl: 'https://gateway.test',
  allowedRoots: ['/work', '/data'],
};
let host: HTMLDivElement;
let root: Root;
const request =
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();

beforeEach(() => {
  request.mockReset();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  act(() => root.unmount());
  host.remove();
});
async function render(language: 'en' | 'zh-CN' = 'en') {
  await act(async () => {
    root.render(
      <I18nProvider language={language}>
        <ManagedLocalWorkerCard request={request} />
      </I18nProvider>,
    );
  });
}
async function click(label: string) {
  const button = Array.from(host.querySelectorAll('button')).find(
    (b) => b.textContent === label,
  )!;
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
}
function fill() {
  host.querySelector('details')!.open = true;
  host.querySelector<HTMLInputElement>('[name="serverUrl"]')!.value =
    paired.serverUrl;
  host.querySelector<HTMLInputElement>('[name="token"]')!.value = 'single-use';
  host.querySelector('textarea')!.value = ' /work \n\n/data';
}

it('hides unsupported workers and confines requests to the current origin', async () => {
  request.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await render();
  expect(request).toHaveBeenCalledWith(
    path,
    expect.objectContaining({
      method: 'GET',
      mode: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
    }),
  );
  expect(host.childElementCount).toBe(0);
});

it('pairs without starting, then starts, stops and disconnects locally', async () => {
  request
    .mockResolvedValueOnce(Response.json(unpaired))
    .mockResolvedValueOnce(Response.json(paired))
    .mockResolvedValueOnce(
      Response.json({ ...paired, enabled: true, running: true }),
    )
    .mockResolvedValueOnce(Response.json(paired))
    .mockResolvedValueOnce(Response.json(unpaired));
  await render();
  fill();
  await click('Pair');
  expect(request).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain('Process stopped');
  expect(host.textContent).toContain('/work');
  await click('Start');
  expect(host.querySelector('[role=status]')?.textContent).toContain(
    'Gateway connection unverified',
  );
  expect(host.textContent).toContain('Process running');
  expect(host.textContent).toContain('Auto-start on');
  await click('Stop');
  expect(host.textContent).toContain('Auto-start off');
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  await click('Disconnect locally');
  expect(host.querySelector('form')).not.toBeNull();
  expect(
    request.mock.calls.slice(1).map(([url, init]) => {
      expect(init).toMatchObject({
        method: 'POST',
        mode: 'same-origin',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
      });
      return [url, JSON.parse(String(init?.body))];
    }),
  ).toEqual([
    [
      `${path}/pair`,
      {
        serverUrl: paired.serverUrl,
        token: 'single-use',
        allowedRoots: paired.allowedRoots,
        allowShell: false,
      },
    ],
    [`${path}/start`, {}],
    [`${path}/stop`, {}],
    [`${path}/disconnect`, {}],
  ]);
});

it('requires absolute grants and clears the token without disclosing error details', async () => {
  request
    .mockResolvedValueOnce(Response.json(unpaired))
    .mockResolvedValueOnce(new Response('single-use', { status: 400 }));
  await render('zh-CN');
  fill();
  host.querySelector('textarea')!.value = 'relative';
  await click('配对');
  expect(request).toHaveBeenCalledTimes(1);
  fill();
  host.querySelector<HTMLInputElement>('[name="shell"]')!.checked = true;
  await click('配对');
  expect(JSON.parse(String(request.mock.calls[1][1]?.body)).allowShell).toBe(
    true,
  );
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    '操作失败',
  );
  expect(host.textContent).not.toContain('single-use');
  expect(host.querySelector<HTMLInputElement>('[name="token"]')!.value).toBe(
    '',
  );
});

it('allows disabling auto-start even if the process has exited', async () => {
  request
    .mockResolvedValueOnce(Response.json({ ...paired, enabled: true }))
    .mockResolvedValueOnce(Response.json(paired));
  await render();
  expect(host.textContent).toContain('Process stopped');
  expect(host.textContent).toContain('Auto-start on');
  expect(host.textContent).toContain('Select Start to resume manually');
  await click('Stop');
  expect(host.textContent).toContain('Auto-start off');
});

it('explains invalid pairing without exposing server details', async () => {
  request
    .mockResolvedValueOnce(Response.json(unpaired))
    .mockResolvedValueOnce(
      Response.json(
        { error: 'invalid_worker_pairing', detail: 'single-use' },
        { status: 400 },
      ),
    );
  await render('zh-CN');
  fill();
  expect(host.textContent).toContain('不保证并发写入隔离');
  await click('配对');
  expect(host.querySelector('[role=alert]')?.textContent).toContain('HTTPS');
  expect(host.textContent).not.toContain('single-use');
});

it('lists grants without the display name and allows cancelling disconnect', async () => {
  request.mockResolvedValueOnce(
    Response.json({ ...paired, displayName: 'single-use' }),
  );
  await render();
  expect(host.textContent).not.toContain('single-use');
  expect(host.textContent).toContain('separate worktrees');
  expect(
    Array.from(host.querySelectorAll('li'), (li) => li.textContent),
  ).toEqual(paired.allowedRoots);
  vi.spyOn(window, 'confirm').mockReturnValue(false);
  await click('Disconnect locally');
  expect(request).toHaveBeenCalledTimes(1);
});

const running = { ...paired, running: true, gatewayState: 'online' };

it.each([
  { running: false, age: 0 },
  { running: true, age: undefined },
  { running: true, age: 46_000 },
  { running: true, age: -60_000 },
])('rejects unconfirmed online state: %o', async ({ running: active, age }) => {
  request.mockResolvedValueOnce(
    Response.json({
      ...running,
      running: active,
      lastGatewayAckAt: age === undefined ? undefined : Date.now() - age,
    }),
  );
  await render('zh-CN');
  expect(host.textContent).toContain('网关连接未确认');
});

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

it('refreshes silently and stops polling after process exit', async () => {
  vi.useFakeTimers();
  const online = { ...running, lastGatewayAckAt: Date.now() };
  request
    .mockResolvedValueOnce(
      Response.json({ ...running, gatewayState: 'connecting' }),
    )
    .mockResolvedValueOnce(Response.json(online))
    .mockResolvedValueOnce(
      Response.json({ ...online, gatewayState: 'reconnecting' }),
    )
    .mockResolvedValueOnce(
      Response.json({ ...paired, enabled: true, gatewayState: 'offline' }),
    );
  await render();
  expect(host.textContent).toContain('Connecting to gateway');
  await advance(5000);
  expect(host.textContent).toContain('Gateway online');
  await advance(5000);
  expect(host.textContent).toContain('Reconnecting to gateway');
  await advance(5000);
  expect(host.textContent).toContain('Gateway offline');
  expect(host.textContent).toContain('resume manually');
  await advance(10000);
  expect(request).toHaveBeenCalledTimes(4);
});

it('expires confirmation even when a poll hangs and aborts on unmount', async () => {
  vi.useFakeTimers();
  request
    .mockResolvedValueOnce(
      Response.json({ ...running, lastGatewayAckAt: Date.now() }),
    )
    .mockImplementation(() => new Promise<Response>(() => {}));
  await render('zh-CN');
  expect(host.textContent).toContain('网关在线');
  await advance(5000);
  expect(host.querySelector('section')?.getAttribute('aria-busy')).toBe(
    'false',
  );
  await advance(40000);
  expect(host.textContent).toContain('网关连接未确认');
  await advance(5000);
  const signal = request.mock.calls.at(-1)?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  act(() => root.render(null));
  expect(signal?.aborted).toBe(true);
  await advance(10000);
  expect(request).toHaveBeenCalledTimes(3);
});

it('times out a hung request and leaves the error state recoverable', async () => {
  vi.useFakeTimers();
  request.mockImplementation(
    (_requestPath, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new Error('aborted')),
          { once: true },
        );
      }),
  );
  await render();
  expect(host.querySelector('section')?.getAttribute('aria-busy')).toBe('true');
  await advance(60000);
  expect(host.querySelector('section')?.getAttribute('aria-busy')).toBe(
    'false',
  );
  expect(host.textContent).toContain('Request failed');
});

it('offers pairing again when the saved worker configuration is unreadable', async () => {
  request.mockResolvedValueOnce(
    Response.json({ error: 'worker_operation_failed' }, { status: 400 }),
  );
  await render();
  expect(host.textContent).toContain('Request failed');
  expect(host.textContent).toContain('Pair this machine');
});

it('ignores a late refresh after a manual stop', async () => {
  vi.useFakeTimers();
  let resolvePoll!: (response: Response) => void;
  request
    .mockResolvedValueOnce(Response.json(running))
    .mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolvePoll = resolve;
      }),
    )
    .mockResolvedValueOnce(Response.json(paired));
  await render();
  await advance(5000);
  await click('Stop');
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async () => resolvePoll(Response.json(running)));
  expect(host.textContent).toContain('Process stopped');
  await advance(10000);
  expect(request).toHaveBeenCalledTimes(3);
});

it('only reopens grants after a confirmed disconnect, without shell or token', async () => {
  request
    .mockResolvedValueOnce(Response.json({ ...paired, allowShell: true }))
    .mockResolvedValueOnce(Response.json(unpaired));
  await render();
  vi.spyOn(window, 'confirm')
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(true);
  await click('Pair again');
  expect(request).toHaveBeenCalledTimes(1);
  await click('Pair again');
  expect(request.mock.calls[1][0]).toBe(path + '/disconnect');
  expect(host.querySelector('details')?.open).toBe(true);
  expect(host.querySelector<HTMLInputElement>('[name=serverUrl]')?.value).toBe(
    paired.serverUrl,
  );
  expect(host.querySelector('textarea')?.value).toBe('/work\n/data');
  expect(host.querySelector<HTMLInputElement>('[name=token]')?.value).toBe('');
  expect(host.querySelector<HTMLInputElement>('[name=shell]')?.checked).toBe(
    false,
  );
});

it('displays the worker version badge and restart hint when running an older version', async () => {
  request.mockResolvedValueOnce(
    Response.json({
      ...running,
      cliVersion: 'v0.36.0',
      runningVersion: 'v0.35.0',
    }),
  );
  await render('en');
  expect(
    host
      .querySelector('[data-managed-local-worker-version]')
      ?.getAttribute('data-managed-local-worker-version'),
  ).toBe('0.35.0');
  expect(
    host.querySelector('[data-managed-local-worker-version]')?.textContent,
  ).toBe('v0.35.0');
  expect(
    host.querySelector('[data-managed-local-worker-restart-required="true"]')
      ?.textContent,
  ).toBe('Restart worker to apply v0.36.0.');
});

it('omits the restart hint when paired and stopped', async () => {
  request.mockResolvedValueOnce(
    Response.json({
      ...running,
      running: false,
      cliVersion: '0.36.0',
      runningVersion: '0.35.0',
    }),
  );
  await render('zh-CN');
  expect(
    host.querySelector('[data-managed-local-worker-version]')?.textContent,
  ).toBe('v0.36.0');
  expect(
    host.querySelector('[data-managed-local-worker-restart-required="true"]'),
  ).toBeNull();
});

it('omits the restart hint when the running version only differs by a leading v', async () => {
  // Separate mount: the fetch effect runs once per mount, so reusing the root
  // would leave the second mock unconsumed and the assertion vacuous.
  request.mockResolvedValueOnce(
    Response.json({
      ...running,
      cliVersion: '0.36.0',
      runningVersion: 'v0.36.0',
    }),
  );
  await render('zh-CN');
  expect(
    host.querySelector('[data-managed-local-worker-version]')?.textContent,
  ).toBe('v0.36.0');
  expect(
    host.querySelector('[data-managed-local-worker-restart-required="true"]'),
  ).toBeNull();
});

it('handles non-string or unknown version payloads without crashing or rendering vunknown', async () => {
  request.mockResolvedValueOnce(
    Response.json({
      ...running,
      cliVersion: 123,
      runningVersion: 'unknown',
    }),
  );
  await render('en');
  expect(host.querySelector('[data-managed-local-worker-version]')).toBeNull();
  expect(host.textContent).not.toContain('vunknown');
});
