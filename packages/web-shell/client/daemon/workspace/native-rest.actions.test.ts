/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonClient } from '@qwen-code/sdk/daemon';
import type { DaemonTransport } from '@qwen-code/sdk/daemon';
import { expect, it, vi } from 'vitest';
import { createDaemonWorkspaceActions } from './actions';

function setup(baseUrl: string) {
  const restFetch = vi.fn().mockResolvedValue(new Response('{}'));
  const acpFetch = vi.fn();
  const client = new DaemonClient({
    baseUrl,
    token: 'secret',
    transport: { restFetch, fetch: acpFetch } as unknown as DaemonTransport,
  });
  const actions = createDaemonWorkspaceActions({
    baseUrl,
    token: 'secret',
    getClient: () => client,
    getWorkspaceCwd: () => '/primary',
  });
  return { actions, restFetch, acpFetch };
}

it('preserves a prefixed daemon URL and encoded glob query on native REST', async () => {
  const { actions, restFetch, acpFetch } = setup('https://daemon/prefix/');
  restFetch.mockResolvedValueOnce(
    new Response(JSON.stringify({ matches: ['src/a.ts'] })),
  );
  await expect(
    actions.globWorkspace('src/*.ts', {
      cwd: '/secondary a',
      includeIgnored: false,
    }),
  ).resolves.toEqual({ matches: ['src/a.ts'] });
  const [input, init] = restFetch.mock.calls[0];
  const url = new URL(input);
  expect(url.pathname).toBe('/prefix/glob');
  expect(url.searchParams.get('pattern')).toBe('src/*.ts');
  expect(url.searchParams.get('cwd')).toBe('/secondary a');
  expect(url.searchParams.get('includeIgnored')).toBe('0');
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer secret');
  expect(acpFetch).not.toHaveBeenCalled();
});

it('preserves the HTTP status and message when a workspace stat fails', async () => {
  const { actions, restFetch } = setup('https://daemon/prefix');
  restFetch.mockResolvedValueOnce(
    Response.json({ error: 'Access denied' }, { status: 403 }),
  );
  await expect(actions.stat('report.html')).rejects.toMatchObject({
    name: 'DaemonHttpError',
    status: 403,
    message: 'GET /stat: Access denied',
  });
});

it('keeps a scheduled-task write scoped to its encoded non-primary workspace', async () => {
  const { actions, restFetch, acpFetch } = setup('https://daemon/prefix');
  await actions.updateScheduledTask(
    'task/a',
    { enabled: false },
    '/secondary b',
  );
  const [url, init] = restFetch.mock.calls[0];
  expect(url).toBe(
    'https://daemon/prefix/workspaces/%2Fsecondary%20b/scheduled-tasks/task%2Fa',
  );
  expect(init.method).toBe('PATCH');
  expect(JSON.parse(init.body)).toEqual({ enabled: false });
  expect(new Headers(init.headers).get('content-type')).toBe(
    'application/json',
  );
  expect(acpFetch).not.toHaveBeenCalled();
});

it('keeps the scheduled-task owner guard on a prefixed native REST URL', async () => {
  const { actions, restFetch, acpFetch } = setup('https://daemon/prefix/');
  const capabilities = new Response(
    JSON.stringify({
      v: 1,
      mode: 'native',
      modelServices: [],
      features: ['scheduled_task_owner_selection'],
    }),
  );
  acpFetch.mockResolvedValue(capabilities.clone());
  restFetch.mockImplementation(async (input) =>
    new URL(input).pathname.endsWith('/capabilities')
      ? capabilities.clone()
      : new Response('{}'),
  );
  await actions.deleteScheduledTask('task/a', '/secondary b', 'session/a');
  const url = new URL(restFetch.mock.calls[0][0]);
  expect(url.pathname).toBe(
    '/prefix/workspaces/%2Fsecondary%20b/scheduled-tasks/task%2Fa',
  );
  expect(url.searchParams.get('expectedSessionId')).toBe('session/a');
});

it('retains the existing server error for a native goal request on an empty base URL', async () => {
  const { actions, restFetch } = setup('');
  restFetch.mockResolvedValueOnce(
    new Response(JSON.stringify({ error: 'Unavailable goal' }), {
      status: 503,
    }),
  );
  await expect(actions.listGoals()).rejects.toThrow('Unavailable goal');
  expect(restFetch.mock.calls[0][0]).toBe('/goals');
});

it('sends the QR-login release as a keepalive DELETE scoped to its workspace', async () => {
  // keepalive is the whole point: the release fires from pagehide, so the
  // request has to outlive the document. Without it the abandonment path leaks.
  const { actions, restFetch, acpFetch } = setup('https://daemon/prefix');
  await actions.channelQrLogin.release('login/1', 'tab-a', '/secondary b');
  const [url, init] = restFetch.mock.calls[0];
  expect(url).toBe(
    'https://daemon/prefix/workspaces/%2Fsecondary%20b/channel-qr-logins/login%2F1',
  );
  expect(init.method).toBe('DELETE');
  expect(init.keepalive).toBe(true);
  expect(new Headers(init.headers).get('x-qwen-client-id')).toBe('tab-a');
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer secret');
  expect(acpFetch).not.toHaveBeenCalled();
});

it('omits the client id header when no tab identity is attached', async () => {
  const { actions, restFetch } = setup('https://daemon/prefix');
  await actions.channelQrLogin.release('login-1', undefined, '/secondary b');
  const [, init] = restFetch.mock.calls[0];
  expect(init.keepalive).toBe(true);
  expect(new Headers(init.headers).get('x-qwen-client-id')).toBeNull();
});
