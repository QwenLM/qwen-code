/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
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
      runtimeEpoch: 'epoch-1',
      capabilities: { mcp: { state: 'ready', runtimeEpoch: 'epoch-1' } },
    }),
    ensureRuntime: async () => ({ runtimeEpoch: 'epoch-1' }),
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

function statusOf(server: Record<string, unknown>) {
  return {
    v: 1,
    workspaceCwd: '/workspace',
    initialized: true,
    discoveryState: 'completed',
    source: 'live',
    runtimeEpoch: 'epoch-1',
    servers: [
      {
        name: 'calendar',
        transport: 'http',
        mcpStatus: 'disconnected',
        configOrigin: 'workspace_settings',
        disabled: false,
        ...server,
      },
    ],
  };
}

/** What the menu of a disconnected server offers. */
async function actionsOf(server: Record<string, unknown>) {
  reload.mockResolvedValue(statusOf(server));
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await settle(() =>
    root!.render(
      <I18nProvider language="en">
        <McpManagerPage onClose={vi.fn()} workspaceCwd="/workspace" />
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

it('offers both another attempt and a new login when a stored login may be the cause', async () => {
  const actions = await actionsOf({ hasOAuthTokens: true });
  expect(actions).toEqual(
    expect.arrayContaining(['Reconnect', 'Re-authenticate']),
  );
});

it('offers no login for a disconnected server that never had one', async () => {
  const actions = await actionsOf({ hasOAuthTokens: false });
  expect(actions).toContain('Reconnect');
  expect(actions.join()).not.toMatch(/authenticat/i);
});

it('forwards the selected MCP row when reconnecting', async () => {
  restartServer.mockResolvedValue({ restarted: true });
  await actionsOf({ hasOAuthTokens: true });
  await settle(() =>
    document
      .querySelector<HTMLElement>(
        '[data-testid="mcp-server-action-reconnect"]',
      )!
      .click(),
  );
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
