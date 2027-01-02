/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { createDeferred } from '../../test/deferred';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
} from './managed-agent-provider';
import { ManagedWorkspaceNavigation } from './ManagedWorkspaceNavigation';

const empty = { supported: true, extensions: [] };
const denied = { supported: false, extensions: [] };
const list = vi.fn();
const manage = vi.fn();
const blockedWorkspace = {
  workspaceId: 'a',
  state: 'active',
  capabilities: { remove: false, blocked: true },
};
let listed: Pick<
  ManagedAgentWorkspace,
  'workspaceId' | 'state' | 'capabilities'
>[];
const provider = {
  storageKey: 'fixture',
  workspaceBinding: {
    list: async () => ({ supported: true, data: listed }),
    removeWorkspace: vi.fn(),
  },
  extensions: { list },
} as unknown as ManagedAgentProvider;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  list.mockReset();
  manage.mockClear();
  listed = ['a', 'b'].map((workspaceId) => ({ workspaceId, state: 'active' }));
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function render(
  sessionId = 'a1',
  options: {
    workspaceId?: string;
    active?: boolean;
    sessions?: { id: string; workspaceId: string }[];
  } = {},
) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <ManagedWorkspaceNavigation
          provider={provider}
          clientId="client"
          active={options.active ?? true}
          revision={0}
          search=""
          sessions={(
            options.sessions ??
            ['a1', 'a2', 'b1'].map((id) => ({ id, workspaceId: id[0] }))
          ).map(({ id, workspaceId }) => ({
            sessionId: id,
            title: id,
            workspace: { workspaceId, cwdRelative: '.' },
            createdAt: 1,
            admittedAt: 1,
            updatedAt: 1,
            phase: 'completed',
            runtimeReady: true,
            runtimeState: 'ready',
            capabilities: { canSend: true, canCancel: false },
          }))}
          sessionId={sessionId}
          workspaceId={options.workspaceId ?? sessionId[0]}
          onSelectWorkspace={vi.fn()}
          onSelectSession={vi.fn()}
          onOpenExtensions={manage}
        />
      </I18nProvider>,
    ),
  );
}

async function toggle(id = 'a') {
  const trigger = host.querySelector(
    `[data-managed-workspace="${id}"] [data-managed-workspace-menu]`,
  )!;
  await act(async () => {
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
}

const cardRow = () =>
  document.querySelector<HTMLElement>(
    '[data-web-shell-workspace-overview="extensions"]',
  );
async function focusHeader(id = 'a') {
  const header = host.querySelector<HTMLButtonElement>(
    `[data-managed-workspace="${id}"] button`,
  )!;
  await act(async () => header.focus());
  await act(
    async () => new Promise<void>((resolve) => setTimeout(resolve, 350)),
  );
  expect(
    document.querySelector('[data-web-shell-workspace-sessions]'),
  ).not.toBeNull();
}

function action() {
  const menu = document.querySelector('[role="menu"]')!;
  return Array.from(
    menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent === 'Extensions');
}

it.each([
  denied,
  {},
  { supported: 'true', extensions: [] },
  { supported: true },
  { supported: true, extensions: { length: 2 } },
  { supported: true, extensions: 'ab' },
])('hides unconfirmed catalogs: %j', async (catalog) => {
  list.mockResolvedValue(catalog);
  await render();
  expect(list).not.toHaveBeenCalled();
  await toggle();
  expect(list).toHaveBeenCalledExactlyOnceWith('a', {
    clientId: 'client',
    signal: expect.any(AbortSignal),
  });
  expect(action()).toBeUndefined();
  expect(
    document
      .querySelector('[role="menu"]')
      ?.firstElementChild?.getAttribute('role'),
  ).toBe('menuitem');
  expect(document.querySelectorAll('[role="separator"]')).toHaveLength(0);
});

it('retries after failure and manages a supported empty catalog without hover', async () => {
  list.mockRejectedValueOnce(new Error()).mockResolvedValueOnce(empty);
  await render();
  await toggle();
  expect(action()).toBeUndefined();
  await toggle();
  await toggle();
  expect(document.querySelectorAll('[role="separator"]')).toHaveLength(1);
  await act(async () => action()!.click());
  expect(manage).toHaveBeenCalledOnce();
});

it('discards confirmed and late support on session changes in the open menu', async () => {
  const pending = createDeferred<typeof empty>();
  list
    .mockResolvedValueOnce(empty)
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(denied);
  await render();
  await toggle();
  expect(action()).toBeDefined();
  await render('a2');
  expect(action()).toBeUndefined();
  await render('a1');
  expect(list.mock.calls[1][1].signal.aborted).toBe(true);
  await act(async () => pending.resolve(empty));
  expect(action()).toBeUndefined();
  expect(list).toHaveBeenCalledTimes(3);
});

it('only probes the selected workspace and ignores responses after close', async () => {
  const pending = createDeferred<typeof empty>();
  list.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(denied);
  await render();
  await toggle('b');
  expect(action()).toBeUndefined();
  expect(list).not.toHaveBeenCalled();
  await toggle('b');
  await toggle();
  await toggle();
  expect(list.mock.calls[0][1].signal.aborted).toBe(true);
  await render('b1');
  await toggle('b');
  await act(async () => pending.resolve(empty));
  expect(action()).toBeUndefined();
  expect(list.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
});

it('keeps extensions reachable on a workspace that cannot be removed', async () => {
  listed = [blockedWorkspace];
  list.mockResolvedValue(empty);
  await render();
  await toggle();
  await vi.waitFor(() => expect(action()).toBeDefined());
  const menu = document.querySelector('[role="menu"]')!;
  expect(menu.textContent).not.toContain('Remove workspace');
  expect(
    menu.querySelector('[role="menuitem"][aria-disabled="true"]')?.textContent,
  ).toContain('Close open sessions and finish running work');
  await act(async () => action()!.click());
  expect(manage).toHaveBeenCalledOnce();
});

it('hides a catalog the details card cannot confirm', async () => {
  list.mockResolvedValue({ supported: 'true', extensions: [] });
  await render();
  await focusHeader();
  expect(list).toHaveBeenCalledOnce();
  expect(cardRow()).toBeNull();
});

it('keeps a supported empty catalog actionable on the details card', async () => {
  list.mockResolvedValue(empty);
  await render();
  await focusHeader();
  expect(cardRow()?.tagName).toBe('BUTTON');
  expect(cardRow()?.textContent).toContain('0');
});

it('skips extension reads on a workspace that is not active', async () => {
  listed = [{ workspaceId: 'a', state: 'draining' }];
  list.mockResolvedValue(empty);
  await render();
  await toggle();
  await vi.waitFor(() =>
    expect(document.querySelector('[role="menu"]')).not.toBeNull(),
  );
  expect(action()).toBeUndefined();
  expect(list).not.toHaveBeenCalled();
  await act(async () =>
    document.activeElement?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    ),
  );
  await vi.waitFor(() =>
    expect(document.querySelector('[role="menu"]')).toBeNull(),
  );
  await focusHeader();
  expect(cardRow()).toBeNull();
  expect(list).not.toHaveBeenCalled();
});

it('opens extensions from the details card when removal is blocked', async () => {
  listed = [blockedWorkspace];
  list.mockResolvedValue(empty);
  await render();
  await focusHeader();
  expect(cardRow()?.tagName).toBe('BUTTON');
  expect(cardRow()?.textContent).toContain('0');
  await act(async () => cardRow()!.click());
  expect(manage).toHaveBeenCalledOnce();
});

it('does not probe when the selected session belongs to another workspace', async () => {
  list.mockResolvedValue(empty);
  await render('b1', { workspaceId: 'a' });
  await toggle('a');
  await vi.waitFor(() =>
    expect(document.querySelector('[role="menu"]')).not.toBeNull(),
  );
  expect(action()).toBeUndefined();
  expect(list).not.toHaveBeenCalled();
});

it('does not probe extensions when a Personal Worker details card opens', async () => {
  listed = [{ workspaceId: 'pw_0123456789abcdef', state: 'active' }];
  list.mockResolvedValue(empty);
  await render('w1', {
    workspaceId: 'pw_0123456789abcdef',
    sessions: [{ id: 'w1', workspaceId: 'pw_0123456789abcdef' }],
  });
  await focusHeader('pw_0123456789abcdef');
  expect(list).not.toHaveBeenCalled();
});

it('does not probe a Personal Worker workspace', async () => {
  listed = [{ workspaceId: 'pw_0123456789abcdef', state: 'active' }];
  list.mockResolvedValue(empty);
  await render('w1', {
    workspaceId: 'pw_0123456789abcdef',
    sessions: [{ id: 'w1', workspaceId: 'pw_0123456789abcdef' }],
  });
  await toggle('pw_0123456789abcdef');
  await vi.waitFor(() =>
    expect(document.querySelector('[role="menu"]')).not.toBeNull(),
  );
  expect(action()).toBeUndefined();
  expect(list).not.toHaveBeenCalled();
});

it('does not probe while the navigation is not active', async () => {
  list.mockResolvedValue(empty);
  await render('a1', { active: false });
  await toggle('a');
  await vi.waitFor(() =>
    expect(document.querySelector('[role="menu"]')).not.toBeNull(),
  );
  expect(action()).toBeUndefined();
  expect(list).not.toHaveBeenCalled();
});
