// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatEditor } from './components/ChatEditor';
import { isWorkspaceSelectorMenuItemList } from './components/WorkspaceSelector';
import { setInputValue } from './components/managed/compute-nodes/personal-worker-test-fixtures';
import { stubMatchMedia } from './components/managed/managed-right-panel.test-helpers';
import { ManagedStandaloneApp } from './ManagedStandaloneApp';

vi.mock('./components/LazyPages', () => import('./ManagedAgentWebShell'));
vi.mock('./components/MessageList', () => ({ MessageList: () => null }));
vi.mock('./components/ChatEditor', () => ({
  ChatEditor: (props: ComponentProps<typeof ChatEditor>) => (
    <>
      {isWorkspaceSelectorMenuItemList(props.workspaceMenuItems) &&
        props.workspaceMenuItems.map((item) =>
          item.kind !== 'separator' ? (
            <button
              key={item.key}
              data-action={item.key}
              onClick={item.onSelect}
            />
          ) : null,
        )}
      <button
        data-submit={props.selectedWorkspaceCwd}
        disabled={props.disabled || props.submitDisabled}
        onClick={() => props.onSubmit('explicit input')}
      />
    </>
  ),
}));

const local = {
  workspaceId: 'local_project',
  displayName: 'Imported-L',
  defaultCwdRelative: 'L',
  state: 'active',
  canCreateSession: true,
};
const worker = {
  ...local,
  workspaceId: 'pw_1234567890abcdef',
  displayName: 'Worker-E',
  defaultCwdRelative: '.',
};
const rows = [
  local,
  worker,
  {
    ...local,
    workspaceId: 'other',
    displayName: 'Other',
    capabilities: { remove: true },
  },
  {
    ...local,
    workspaceId: 'locked',
    displayName: 'Locked',
    canCreateSession: false,
  },
];
const query = vi.fn<() => Promise<void>>();
const get = vi.fn((id: string) =>
  Promise.resolve(Response.json(rows.find((row) => row.workspaceId === id))),
);
const create = vi.fn();
let root: Root;
let host: HTMLDivElement;
const button = (label: string) =>
  host.querySelector<HTMLButtonElement>(
    `button[aria-label="New session: ${label}"]`,
  )!;
const submit = () => host.querySelector<HTMLButtonElement>('[data-submit]')!;
const workspaceAction = (key: string) =>
  act(async () =>
    host.querySelector<HTMLButtonElement>(`[data-action="${key}"]`)!.click(),
  );
const dialog = () => document.querySelector('[role="alertdialog"]');
const decide = (label: string) =>
  act(async () => {
    [...dialog()!.querySelectorAll('button')]
      .find((node) => node.textContent === label)!
      .click();
  });
const draftWorkspace = () =>
  new URL(window.location.href).searchParams.get('managedDraftWorkspace');

beforeEach(() => {
  stubMatchMedia(false);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body ?? '{}'));
    const path = new URL(url).pathname;
    if (path === '/managed/boot')
      return Response.json({
        mode: 'managed',
        managedOnly: true,
        enableWorkspaceBinding: true,
        productScope: 'local:gateway',
        agentId: 'qwen-code',
      });
    if (path.endsWith('/workspaces/query')) {
      await query();
      return Response.json({
        data: rows,
        defaultWorkspace: local,
        capabilities: { workspaceBinding: true },
      });
    }
    if (path.endsWith('/workspaces/get')) return get(body.workspaceId);
    if (path.endsWith('/workspaces/remove')) return Response.json({ ok: true });
    if (path.endsWith('/sessions/create')) return create(body);
    if (path.endsWith('/sessions/get'))
      return Response.json({
        sessionId: body.sessionId,
        title: 'Existing',
        agentId: 'qwen-code',
        status: 'active',
        workspace: { workspaceId: local.workspaceId, cwdRelative: 'L' },
        capabilities: { workspaceTurns: true },
        lastSequence: 0,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
      });
    if (path.endsWith('/user-messages/query'))
      return Response.json({ paused: false, messages: [] });
    if (path.endsWith('/events/stream')) return new Response(': heartbeat\n\n');
    if (path.endsWith('/transcript/query'))
      return Response.json({ items: [], events: [], coveredSequence: 0 });
    return Response.json({ data: [], hasMore: false, supported: false });
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  window.history.replaceState(null, '', '/');
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function mount(entry = '/?managed=1') {
  window.history.replaceState(null, '', entry);
  await act(async () =>
    root.render(
      <ManagedStandaloneApp language="en">{() => null}</ManagedStandaloneApp>,
    ),
  );
  expect(button('Worker-E')).not.toBeNull();
}

it('switches from a session deep link to a draft and restores both targets on popstate', async () => {
  const link = '/?managed=1&managedSession=one&lang=en#fragment';
  await mount(link);
  expect(button('Locked').disabled).toBe(true);
  const length = window.history.length;
  await act(async () => button('Worker-E').click());
  expect(submit().dataset['submit']).toBe(worker.workspaceId);
  expect(window.location.search).not.toContain('managedSession');
  expect(window.location.search).not.toContain('lang=en');
  expect(window.location.hash).toBe('#fragment');
  const draft = window.location.href;
  await act(async () => button('Worker-E').click());
  expect(window.history.length).toBe(length + 1);
  await act(async () => button('Imported-L').click());
  expect(submit().dataset['submit']).toBe(local.workspaceId);
  expect(window.history.length).toBe(length + 2);
  for (const url of [link, draft]) {
    await act(async () => {
      window.history.replaceState(null, '', url);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(submit()?.dataset['submit']).toBe(
      url === link ? undefined : worker.workspaceId,
    );
  }
  expect(window.history.length).toBe(length + 2);
  expect(create).not.toHaveBeenCalled();
});

it('gives managedSession precedence over a draft workspace parameter on deep links', async () => {
  await mount(
    `/?managed=1&managedSession=one&managedDraftWorkspace=${worker.workspaceId}#draft`,
  );
  const newTask = [...host.querySelectorAll('button')].find((node) =>
    node.textContent?.includes('New managed task'),
  )!;
  await act(async () => newTask.click());
  expect(submit().dataset['submit']).toBe(local.workspaceId);
  expect(draftWorkspace()).toBeNull();
});

it('keeps the targeted workspace when starting another managed task', async () => {
  const entry = `/?managed=1&managedDraftWorkspace=${worker.workspaceId}#draft`;
  await mount(entry);
  expect(submit().dataset['submit']).toBe(worker.workspaceId);
  const length = window.history.length;
  const newTask = [...host.querySelectorAll('button')].find((node) =>
    node.textContent?.includes('New managed task'),
  )!;
  await act(async () => newTask.click());
  expect(window.location.href).toBe(window.location.origin + entry);
  expect(submit().dataset['submit']).toBe(worker.workspaceId);
  expect(window.history.length).toBe(length);
});

it('does not guard directory switches while the retained workspace loads', async () => {
  const slow = Promise.withResolvers<Response>();
  get.mockReturnValueOnce(slow.promise);
  await mount('/?managed=1&managedDraftWorkspace=local_project#draft');
  const target = '/?managed=1';
  await act(async () => {
    window.history.replaceState(null, '', target);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(window.location.href).toBe(window.location.origin + target);
  await act(async () => slow.resolve(Response.json(local)));
});

async function editDirectory() {
  await workspaceAction('working-directory');
  const input = document.querySelector<HTMLInputElement>(
    '#managed-workspace-cwd',
  )!;
  await act(async () => setInputValue(input, 'L/src'));
  await act(async () => input.form!.requestSubmit());
}

async function submitFromEditedDirectory() {
  expect(create).not.toHaveBeenCalled();
  create.mockResolvedValueOnce(Response.json({}, { status: 409 }));
  await act(async () => submit().click());
  expect(create).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      workspace: { workspaceId: local.workspaceId, cwdRelative: 'L/src' },
      input: [{ type: 'input_text', text: 'explicit input' }],
    }),
  );
}

it.each(['offline', 'revoked'])(
  'keeps the edited directory when a Worker lookup fails (%s) and the list refreshes',
  async (failure) => {
    await mount();
    await editDirectory();
    get.mockResolvedValueOnce(
      failure === 'offline'
        ? Response.json({}, { status: 503 })
        : Response.json({ ...worker, canCreateSession: false }),
    );
    await act(async () => button('Worker-E').click());
    expect(host.textContent).toContain('Could not load Workspaces');
    await workspaceAction('refresh');
    expect(get).toHaveBeenLastCalledWith(local.workspaceId);
    expect(submit().dataset['submit']).toBe(local.workspaceId);
    expect(draftWorkspace()).toBe(local.workspaceId);

    await act(async () => button('Worker-E').click());
    await decide('Keep selection');
    await submitFromEditedDirectory();
  },
);

it('retains the directory when revalidating Keep selection fails', async () => {
  await mount();
  await editDirectory();
  await act(async () => button('Worker-E').click());
  get.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  await decide('Keep selection');
  expect(host.textContent).toContain('Could not load Workspaces');
  await act(async () => submit().click());
  expect(create).not.toHaveBeenCalled();
  await workspaceAction('refresh');
  await submitFromEditedDirectory();
});

it.each(['available', 'removed'])(
  'pins an edited workspace during refresh even if the original becomes %s',
  async (state) => {
    await mount();
    await editDirectory();
    const slow = Promise.withResolvers<void>();
    query.mockReturnValueOnce(slow.promise);
    await workspaceAction('refresh');
    await act(async () => button('Worker-E').click());
    expect(draftWorkspace()).toBe(local.workspaceId);
    expect(get).not.toHaveBeenCalledWith(worker.workspaceId);
    if (state === 'removed')
      get.mockResolvedValueOnce(Response.json({}, { status: 404 }));
    await act(async () => slow.resolve());
    expect(dialog()).not.toBeNull();
    expect(submit().dataset['submit']).toBe(local.workspaceId);
    expect(draftWorkspace()).toBe(local.workspaceId);
    expect(create).not.toHaveBeenCalled();
  },
);

it('retains an explicitly targeted directory while validating, cancelling and revisiting a switch', async () => {
  const entry = '/?managed=1&managedDraftWorkspace=other#draft';
  await mount(entry);
  await editDirectory();
  const length = window.history.length;
  const slow = Promise.withResolvers<Response>();
  get.mockReturnValueOnce(slow.promise);
  await act(async () => button('Worker-E').click());
  expect(submit().disabled).toBe(true);
  expect(window.location.href).toBe(window.location.origin + entry);
  await act(async () => slow.resolve(Response.json(worker)));
  await decide('Keep selection');
  expect(window.location.href).toBe(window.location.origin + entry);
  await act(async () => button('Worker-E').click());
  expect(dialog()).not.toBeNull();
  await act(async () => {
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(dialog()).toBeNull();
  expect(submit().dataset['submit']).toBe('other');
  expect(window.history.length).toBe(length);
  await act(async () => button('Worker-E').click());
  await decide('Switch');
  expect(window.history.length).toBe(length + 1);
  expect(draftWorkspace()).toBe(worker.workspaceId);
  expect(submit().dataset['submit']).toBe(worker.workspaceId);
  expect(create).not.toHaveBeenCalled();
});

it('keeps a removed LOCAL target explicit instead of sending its input to the default', async () => {
  await mount();
  await act(async () => button('Other').click());
  expect(submit().dataset['submit']).toBe('other');
  const trigger = host.querySelector<HTMLButtonElement>(
    '[aria-label="Workspace actions: Other"]',
  )!;
  await act(async () => {
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  await act(async () => {
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent === 'Remove workspace')!
      .click();
  });
  get.mockResolvedValueOnce(Response.json({}, { status: 404 }));
  await act(async () =>
    document
      .querySelector<HTMLButtonElement>(
        '[role="dialog"] button[type="submit"]',
      )!
      .click(),
  );
  expect(button('Other')).toBeNull();
  expect(submit().dataset['submit']).toBe('other');
  await act(async () => submit().click());
  expect(create).not.toHaveBeenCalled();
});

it('ignores late workspace validation and blocks a revoked target', async () => {
  await mount();
  const slow = Promise.withResolvers<Response>();
  get.mockReturnValueOnce(slow.promise);
  await act(async () => button('Worker-E').click());
  expect(get).toHaveBeenCalledWith(worker.workspaceId);
  expect(submit().disabled).toBe(true);
  await act(async () => button('Imported-L').click());
  await act(async () => slow.resolve(Response.json(worker)));
  expect(submit().dataset['submit']).toBe(local.workspaceId);
  get.mockResolvedValueOnce(
    Response.json({ ...worker, canCreateSession: false }),
  );
  await act(async () => button('Worker-E').click());
  await act(async () => submit().click());
  expect(create).not.toHaveBeenCalled();
  expect(submit().dataset['submit']).toBe(worker.workspaceId);
});

it('keeps an unconfirmed Worker creation on its original target without retrying on navigation', async () => {
  await mount();
  await act(async () => button('Worker-E').click());
  expect(create).not.toHaveBeenCalled();
  create.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  await act(async () => submit().click());
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      workspace: { workspaceId: worker.workspaceId, cwdRelative: '.' },
      input: [{ type: 'input_text', text: 'explicit input' }],
    }),
  );
  await act(async () => button('Imported-L').click());
  expect(host.textContent).toContain(`${worker.workspaceId} / .`);
  expect(submit().disabled).toBe(true);
  expect(create).toHaveBeenCalledOnce();
});

it('submits to LOCAL without letting a late admission replace a newer Worker draft', async () => {
  await mount();
  await act(async () => button('Worker-E').click());
  await act(async () => button('Imported-L').click());
  const admission = Promise.withResolvers<Response>();
  create.mockReturnValueOnce(admission.promise);
  await act(async () => submit().click());
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      workspace: { workspaceId: local.workspaceId, cwdRelative: 'L' },
      input: [{ type: 'input_text', text: 'explicit input' }],
    }),
  );
  await act(async () => button('Worker-E').click());
  await act(async () =>
    admission.resolve(Response.json({ sessionId: 'late', turnId: 'turn' })),
  );
  expect(submit().dataset['submit']).toBe(worker.workspaceId);
  expect(window.location.search).not.toContain('managedSession');
  expect(create).toHaveBeenCalledOnce();
});
