// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { RemoteComputeNodesCard } from './RemoteComputeNodesCard';
import { makeWorkerNode } from './personal-worker-test-fixtures';

const mocks = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    baseUrl: 'http://127.0.0.1:9',
    token: 'daemon-test-token',
  }),
}));

vi.mock('../../../daemon/rest-request.js', () => ({
  createDaemonRestRequest: () => mocks.request,
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  cleanup();
  mocks.request.mockReset();
});

it('forwards fleetOnly to the daemon card variant', async () => {
  const host = {
    ...makeWorkerNode({ nodeId: 'daemon-host', displayName: 'Daemon Host' }),
    fleet: {
      enabled: true,
      revision: 'r1',
      report: {
        resources: {
          cpuCount: 1,
          memoryBytes: 1024,
          freeDiskBytes: 0,
          slots: 1,
        },
        runner: {
          repo: 'team/code',
          poolId: 'ci',
          labels: ['x'],
          state: 'running' as const,
        },
      },
    },
  };
  mocks.request.mockImplementation(async (path: string) =>
    path === '/v1/personal-workers/nodes'
      ? jsonResponse({ nodes: [host] })
      : jsonResponse({ workspaces: [] }),
  );
  const { container } = render(
    <I18nProvider language="en">
      <RemoteComputeNodesCard fleetOnly />
    </I18nProvider>,
  );
  expect(await screen.findByText('GitHub Actions')).toBeTruthy();
  await waitFor(() =>
    expect(container.textContent).toContain('team/code · ci · x'),
  );
  expect(container.textContent).toContain('Runner enabled');
  expect(screen.getByText(/GitHub API/)).toBeTruthy();
  expect(
    mocks.request.mock.calls.some(
      ([path]) => path === '/v1/personal-workers/nodes',
    ),
  ).toBe(true);
  expect(screen.queryByRole('button', { name: 'Pair device' })).toBeNull();
});

it('hides an empty fleet panel after loading finishes', async () => {
  const pending = Promise.withResolvers<Response>();
  mocks.request.mockImplementation((path: string) =>
    path === '/v1/personal-workers/nodes'
      ? pending.promise
      : Promise.resolve(jsonResponse({ workspaces: [] })),
  );
  render(
    <I18nProvider language="en">
      <RemoteComputeNodesCard fleetOnly />
    </I18nProvider>,
  );
  await act(async () => {});
  expect(screen.queryByText('GitHub Actions')).not.toBeNull();
  await act(async () => {
    pending.resolve(jsonResponse({ nodes: [] }));
  });
  expect(screen.queryByText('GitHub Actions')).toBeNull();
});
