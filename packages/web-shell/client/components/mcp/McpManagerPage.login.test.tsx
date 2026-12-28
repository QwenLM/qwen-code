/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { SerializedMcpStatusMessage } from '../messages/McpStatusMessage';
import { McpManagerPage } from './McpManagerPage';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { reload, manageServer, restartServer } = vi.hoisted(() => ({
  reload: vi.fn(),
  manageServer: vi.fn(),
  restartServer: vi.fn(),
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/web-shell/daemon-react-sdk')
  >()),
  useMcp: () => ({
    status: null,
    loading: false,
    error: null,
    reload,
    manageServer,
    restartServer,
    runtimeStatus: async () => ({
      runtimeLive: true,
      runtimeEpoch: 1,
      capabilities: { mcp: { state: 'ready', runtimeEpoch: 1 } },
    }),
    ensureRuntime: async () => ({ runtimeEpoch: 1 }),
    loadTools: async () => ({ initialized: true, tools: [] }),
    loadResources: async () => ({ initialized: true, resources: [] }),
  }),
}));

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.resetAllMocks();
});

async function settle(action?: () => void) {
  await act(async () => {
    action?.();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

type McpStatus = SerializedMcpStatusMessage['status'];

function statusOf(
  server: Partial<McpStatus['servers'][number]>,
  status: Partial<McpStatus> = {},
): McpStatus {
  return {
    v: 1,
    workspaceCwd: '/workspace',
    initialized: true,
    discoveryState: 'completed',
    source: 'live',
    runtimeEpoch: 1,
    servers: [
      {
        kind: 'mcp_server',
        name: 'calendar',
        status: 'error',
        transport: 'http',
        mcpStatus: 'disconnected',
        configOrigin: 'workspace_settings',
        disabled: false,
        ...server,
      },
    ],
    ...status,
  };
}

async function openActions(
  options: Pick<
    ComponentProps<typeof McpManagerPage>,
    'workspaceCwd' | 'message'
  >,
) {
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await settle(() =>
    root!.render(
      <I18nProvider language="en">
        <McpManagerPage onClose={vi.fn()} {...options} />
      </I18nProvider>,
    ),
  );
  await settle(() =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="calendar"]')!
      .click(),
  );
  await settle(() =>
    container
      .querySelector('[data-testid="mcp-server-actions"]')!
      .dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      ),
  );
  return [...document.querySelectorAll('[role="menuitem"]')].map((item) =>
    item.textContent?.trim(),
  );
}

async function actionsOf(
  server: Partial<McpStatus['servers'][number]>,
  status: Partial<McpStatus> = {},
  workspaceCwd: string | null = '/workspace',
) {
  reload.mockResolvedValue(statusOf(server, status));
  return openActions({ workspaceCwd: workspaceCwd ?? undefined });
}

async function clickAction(action: string) {
  await settle(() =>
    document
      .querySelector<HTMLElement>(
        `[data-testid="mcp-server-action-${action}"]`,
      )!
      .click(),
  );
}

it.each(['/workspace', null])(
  'exposes saved-login actions from the live capable daemon in workspace %s',
  async (workspaceCwd) => {
    const actions = await actionsOf(
      { hasOAuthTokens: true },
      { supportsEndpointScopedMcpAuth: true },
      workspaceCwd,
    );
    expect(actions).toEqual(
      expect.arrayContaining([
        'Reconnect',
        'Re-authenticate',
        'Clear Authentication',
      ]),
    );
    manageServer.mockResolvedValue({ ok: true, changed: true });
    await clickAction('clear-auth');
    expect(manageServer).toHaveBeenCalledWith('calendar', 'clear-auth');
  },
);

it('hides saved-login actions for a disconnected server on the old daemon', async () => {
  const actions = await actionsOf(
    { hasOAuthTokens: true },
    { supportsConfiguredRestart: true },
  );
  expect(actions).toContain('Reconnect');
  expect(actions.join()).not.toMatch(/authenticat/i);
});

it.each([
  { mcpStatus: 'connected' },
  { mcpStatus: 'connecting' },
  { requiresAuth: true },
] as const)('keeps the old daemon auth menu for %o', async (server) => {
  const actions = await actionsOf({ ...server, hasOAuthTokens: true });
  expect(actions).toEqual(
    expect.arrayContaining(['Re-authenticate', 'Clear Authentication']),
  );
});

it('does not trust an endpoint-scoped marker from a preloaded workspace message', async () => {
  reload.mockRejectedValue(new Error('Status refresh failed'));
  const actions = await openActions({
    message: {
      status: statusOf(
        { hasOAuthTokens: true },
        { supportsEndpointScopedMcpAuth: true },
      ),
      toolsByServer: {},
      showDescriptions: false,
      showSchema: false,
      showTips: false,
    },
  });
  expect(actions).toContain('Reconnect');
  expect(actions.join()).not.toMatch(/authenticat/i);
});

it('does not reuse a live marker for cached rows retained during discovery', async () => {
  reload.mockResolvedValue(
    statusOf({}, { servers: [], supportsEndpointScopedMcpAuth: true }),
  );
  const actions = await openActions({
    message: {
      status: statusOf({ hasOAuthTokens: true }, { source: 'cache' }),
      toolsByServer: {},
      showDescriptions: false,
      showSchema: false,
      showTips: false,
    },
  });
  expect(actions).toContain('Reconnect');
  expect(actions.join()).not.toMatch(/authenticat/i);
});

it.each([
  ['clear-auth', 'live'],
  ['authenticate', 'cache'],
] as const)(
  'rechecks the current daemon before running %s when it returns %s status',
  async (action, source) => {
    const row = { hasOAuthTokens: true };
    await actionsOf(row, { supportsEndpointScopedMcpAuth: true });
    reload.mockResolvedValue(
      statusOf(row, {
        source,
        supportsEndpointScopedMcpAuth: source === 'cache' ? true : undefined,
      }),
    );
    await clickAction(action);
    expect(manageServer).not.toHaveBeenCalled();
    expect(document.body.textContent).toMatch(/failed to check/i);
  },
);

const partialCompletion = 'Another workspace runner could not be updated.';

it('preserves the partial Clear result when the status refresh fails', async () => {
  manageServer.mockImplementation(async () => {
    reload.mockRejectedValue(new Error('Status refresh failed'));
    return { ok: true, changed: true, messages: [partialCompletion] };
  });
  await actionsOf({ mcpStatus: 'connected', hasOAuthTokens: true });
  await clickAction('clear-auth');
  expect(document.body.textContent).toContain('Status refresh failed');
  expect(document.body.textContent).toContain(partialCompletion);
});

it('shows a partial Clear result after a successful status refresh', async () => {
  manageServer.mockResolvedValue({
    ok: true,
    changed: true,
    messages: [partialCompletion],
  });
  await actionsOf({ mcpStatus: 'connected', hasOAuthTokens: true });
  await clickAction('clear-auth');
  expect(document.body.textContent).toContain(partialCompletion);
});

it('offers no login for a disconnected server that never had one', async () => {
  const actions = await actionsOf({ hasOAuthTokens: false });
  expect(actions).toContain('Reconnect');
  expect(actions.join()).not.toMatch(/authenticat/i);
});

it('forwards the selected MCP row when reconnecting', async () => {
  restartServer.mockResolvedValue({ restarted: true });
  await actionsOf({ hasOAuthTokens: true });
  await clickAction('reconnect');
  expect(restartServer).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'calendar', transport: 'http' }),
  );
});

it.each([
  ['succeeded', 'connected', false, /complete/i, undefined],
  ['succeeded', 'disconnected', true, /authentication is required/i, undefined],
  ['succeeded', 'disconnected', false, /complete/i, undefined],
  ['failed', 'disconnected', true, /authorization was declined/i, undefined],
  [undefined, 'connected', false, /complete/i, undefined],
  [
    undefined,
    'disconnected',
    true,
    /failed to check/i,
    'https://other.example.test/mcp',
  ],
] as const)(
  'ends the login action for %s, MCP status %s and requiresAuth %s',
  async (
    authenticationState,
    mcpStatus,
    requiresAuth,
    notice,
    nextEndpoint,
  ) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const endpoint = 'https://calendar.example.test/mcp';
    manageServer.mockImplementation(async () => {
      reload.mockResolvedValue(
        statusOf({ authenticationState: 'pending', requiresAuth: true }),
      );
      return {
        ok: true,
        pending: true,
        authUrl: 'https://login.example.test/authorize',
      };
    });
    await actionsOf({ requiresAuth: true, config: { httpUrl: endpoint } });
    await settle(() =>
      document
        .querySelector<HTMLElement>(
          '[data-testid="mcp-server-action-authenticate"]',
        )!
        .click(),
    );
    const actions = () =>
      document.querySelector<HTMLButtonElement>(
        '[data-testid="mcp-server-actions"]',
      );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(actions()?.disabled).toBe(true);
    reload.mockResolvedValue(
      statusOf({
        authenticationState,
        authenticationError: 'Authorization was declined',
        config: { httpUrl: nextEndpoint ?? endpoint },
        mcpStatus,
        requiresAuth,
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(actions()?.disabled).toBe(false);
    expect(document.body.textContent).toMatch(notice);
  },
);
