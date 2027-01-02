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

const reload = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/web-shell/daemon-react-sdk')
  >()),
  useMcp: () => ({
    status: null,
    loading: false,
    error: null,
    reload,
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
});

async function settle(action?: () => void) {
  await act(async () => {
    action?.();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

/** What the menu of a server offers, disconnected unless told otherwise. */
async function actionsOf(server: Record<string, unknown>) {
  reload.mockResolvedValue({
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
  });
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

it('offers Reconnect and Re-authenticate for a disconnected server with a matching login', async () => {
  const actions = await actionsOf({
    hasOAuthTokens: true,
    hasOAuthTokensForEndpoint: true,
  });
  expect(actions).toEqual(
    expect.arrayContaining(['Reconnect', 'Re-authenticate']),
  );
  expect(actions).not.toContain('Clear Authentication');
});

it('does not offer a new login for credentials from another endpoint', async () => {
  const actions = await actionsOf({ hasOAuthTokens: true });
  expect(actions).toContain('Reconnect');
  expect(actions.join()).not.toMatch(/authenticat/i);
});

it('offers to clear the login once a new one is needed', async () => {
  const actions = await actionsOf({ hasOAuthTokens: true, requiresAuth: true });
  expect(actions).toEqual(
    expect.arrayContaining(['Re-authenticate', 'Clear Authentication']),
  );
  expect(actions).not.toContain('Reconnect');
});

it('offers to clear the login of a connected server', async () => {
  const actions = await actionsOf({
    mcpStatus: 'connected',
    hasOAuthTokens: true,
  });
  expect(actions).toEqual(
    expect.arrayContaining(['Re-authenticate', 'Clear Authentication']),
  );
});

it('offers only to sign in while there is no login to clear', async () => {
  const actions = await actionsOf({
    hasOAuthTokens: false,
    requiresAuth: true,
  });
  expect(actions).toContain('Authenticate');
  expect(actions).not.toContain('Clear Authentication');
});

it('offers no login for a disconnected server that never had one', async () => {
  const actions = await actionsOf({ hasOAuthTokens: false });
  expect(actions).toContain('Reconnect');
  expect(actions.join()).not.toMatch(/authenticat/i);
});
