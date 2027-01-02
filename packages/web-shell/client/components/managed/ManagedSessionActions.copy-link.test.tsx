// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StandaloneContext } from '../../config/standalone';
import { I18nProvider } from '../../i18n';
import { WebShellNavigationBoundary } from '../../navigation';
import { WebShellPortalRootContext } from '../../portalRoot';
import { WindowToastHost } from '../ToastHost';
import { ManagedSessionActions } from './ManagedSessionActions';
import { ManagedSessionNavigationRow } from './ManagedSessionNavigationRow';
import {
  ManagedGatewayContext,
  ManagedSheetContext,
} from './ManagedStandaloneSidebar';
import { makeManagedSessionSummary } from './managed-sessions-page.test-helpers';
import { managedSelectionFromUrl } from './managed-session-storage';

const onSelect = vi.fn();
const marker = document.createElement('meta');
marker.name = 'qwen-managed-app';
marker.content = 'true';
const clipboard = navigator.clipboard;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  onSelect.mockClear();
  history.replaceState(
    null,
    '',
    '/app/session/old?managed=1&managedSession=local&workspace=other&token=private#secret',
  );
  document.head.append(marker);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  marker.remove();
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: clipboard,
  });
  history.replaceState(null, '', '/');
});

async function render({
  gateway = false,
  navigation = !gateway,
  standalone = true,
  sidebar = true,
  touch = false,
  remote = false,
} = {}) {
  const session = makeManagedSessionSummary(remote ? 'remote' : 'local', {
    workspace: {
      workspaceId: remote ? 'pw_1234567890abcdef' : 'project',
      cwdRelative: '.',
    },
  });
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={host}>
          <StandaloneContext.Provider value={standalone}>
            <ManagedGatewayContext.Provider value={gateway}>
              <ManagedSheetContext.Provider value={touch}>
                <WebShellNavigationBoundary
                  options={navigation ? { basePath: '/app' } : undefined}
                  externalTarget={{}}
                >
                  {() => (
                    <ManagedSessionNavigationRow
                      session={session}
                      active={!remote}
                      onSelect={onSelect}
                      actions={
                        <ManagedSessionActions
                          sidebar={sidebar}
                          session={session}
                          lifecycle={false}
                          onAction={vi.fn()}
                          onConfirm={vi.fn()}
                        />
                      }
                    />
                  )}
                </WebShellNavigationBoundary>
              </ManagedSheetContext.Provider>
            </ManagedGatewayContext.Provider>
          </StandaloneContext.Provider>
          <WindowToastHost scope={host} />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
}

async function copy(touch = false) {
  const trigger = host.querySelector<HTMLButtonElement>(
    'button[aria-haspopup]',
  )!;
  await act(async () => {
    if (touch) trigger.click();
    else
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
  });
  const items = host.querySelectorAll<HTMLElement>(
    touch
      ? '[data-web-shell-session-action-sheet] button'
      : '[role="menuitem"]',
  );
  const item = [...items].find(
    (node) => node.textContent === 'Copy session link',
  );
  expect(item).toBeDefined();
  await act(async () => item!.click());
  expect(onSelect).not.toHaveBeenCalled();
}

it.each([
  { gateway: true, touch: false, remote: true },
  { gateway: true, touch: true, remote: false },
  { gateway: false, touch: false, remote: false },
  { gateway: false, touch: true, remote: true },
])('copies only the row target without switching: %o', async (options) => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  await render(options);
  const original = location.href;
  await copy(options.touch);
  expect(location.href).toBe(original);
  expect(writeText).toHaveBeenCalledOnce();
  const id = options.remote ? 'remote' : 'local';
  expect(writeText).toHaveBeenCalledWith(
    `${location.origin}/app?managed=1&managedSession=${id}`,
  );
  expect(host.querySelector('[data-tone="success"]')?.textContent).toContain(
    'Session link copied',
  );
  history.replaceState(null, '', writeText.mock.calls[0][0]);
  expect(managedSelectionFromUrl()).toEqual({ open: true, sessionId: id });
});

it('uses the navigation base path even if the URL looks like a nested deployment', async () => {
  history.replaceState(null, '', '/app/jobs?managed=1');
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  await render();
  await copy();
  expect(writeText).toHaveBeenCalledWith(
    `${location.origin}/app?managed=1&managedSession=local`,
  );
});

it('hides the copy action on daemon-bound routes', async () => {
  history.replaceState(null, '', '/app?daemon=remote');
  await render({ gateway: true });
  expect(host.querySelector('button[aria-haspopup]')).toBeNull();
});

it('does not offer links outside a local Managed sidebar with route ownership', async () => {
  for (const options of [
    { standalone: false },
    { navigation: false },
    { sidebar: false },
  ]) {
    await render(options);
    expect(host.querySelector('button[aria-haspopup]')).toBeNull();
  }
  marker.remove();
  await render();
  expect(host.querySelector('button[aria-haspopup]')).toBeNull();
});

it.each([true, false])(
  'reports a failed copy if fallback fails (clipboard present: %s)',
  async (present) => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: present
        ? { writeText: vi.fn().mockRejectedValue(new Error('denied')) }
        : undefined,
    });
    await render({ gateway: true, remote: true });
    await copy();
    expect(host.querySelector('[data-tone="error"]')?.textContent).toContain(
      'Failed to copy session link',
    );
    expect(host.querySelector('[data-tone="success"]')).toBeNull();
  },
);
