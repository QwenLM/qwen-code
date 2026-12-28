// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';

vi.mock('../ChatEditor', () => ({ ChatEditor: () => null }));

const workspace = {
  workspaceId: 'ws-a',
  displayName: 'A',
  state: 'active',
  canCreateSession: true,
};
const other = { ...workspace, workspaceId: 'ws-b', defaultCwdRelative: 'docs' };
const target = { workspaceId: 'ws-b', cwdRelative: 'docs' };
const flush = () => new Promise((done) => setTimeout(done, 20));

function setup() {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const onGitSelection = vi.fn();
  const get = vi.fn().mockResolvedValue(other);
  const provider: ManagedAgentProvider = {
    storageKey: 'git-creator',
    canCancel: false,
    workspaceBinding: {
      agentId: 'agent',
      list: vi.fn().mockResolvedValue({
        data: [workspace],
        defaultWorkspace: workspace,
        supported: true,
      }),
      get,
      createEmpty: vi.fn(),
    },
    listSessions: vi.fn(),
    getSession: vi.fn(),
    getTranscript: vi.fn(),
    subscribeEvents: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  };
  onTestFinished(async () => {
    await act(async () => root.unmount());
    container.remove();
    sessionStorage.removeItem('qwen-managed-workspace-selection:git-creator');
    vi.useRealTimers();
  });
  const render = (workspaceId?: string) =>
    act(async () => {
      root.render(
        <I18nProvider language="en">
          <WorkspaceBindingCreator
            provider={provider}
            clientId="client"
            workspaceId={workspaceId}
            onCreated={vi.fn()}
            onGitSelection={onGitSelection}
          />
        </I18nProvider>,
      );
    });
  return { container, root, render, get, onGitSelection, provider };
}

it('publishes the new Git target on switch and clears it on unmount', async () => {
  const { render, root, onGitSelection } = setup();
  await render();
  const initial = { workspaceId: 'ws-a', cwdRelative: '.' };
  expect(onGitSelection).toHaveBeenLastCalledWith(initial);
  onGitSelection.mockClear();
  await render('ws-b');
  expect(onGitSelection).not.toHaveBeenCalledWith(initial);
  expect(onGitSelection).toHaveBeenLastCalledWith(target);
  await act(async () => root.render(null));
  expect(onGitSelection).toHaveBeenLastCalledWith();
});

it('keeps an off-page Git selection while refreshing the workspace list', async () => {
  const { render, container, onGitSelection, get } = setup();
  await render('ws-b');
  expect(onGitSelection).toHaveBeenLastCalledWith(target);
  onGitSelection.mockClear();
  const pending = Promise.withResolvers<typeof other>();
  get.mockReturnValueOnce(pending.promise);
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  expect(get).toHaveBeenCalledTimes(2);
  expect(onGitSelection).not.toHaveBeenCalled();
  await act(async () => pending.resolve(other));
  expect(onGitSelection.mock.calls).toEqual([[target]]);
});

it('keeps an off-page Git selection when retention get fails transiently on refresh', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-b',
  );
  const { render, container, onGitSelection, get } = setup();
  await render();
  expect(onGitSelection).toHaveBeenLastCalledWith(target);
  onGitSelection.mockClear();
  get.mockRejectedValueOnce(new Error('transient 503 busy'));
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  expect(onGitSelection).not.toHaveBeenCalledWith();
  for (const call of onGitSelection.mock.calls) {
    expect(call[0]).toBeTruthy();
  }
});

it('does not loop indefinitely when the parent passes an inline onGitSelection callback', async () => {
  const { provider } = setup();
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  let bump: (() => void) | undefined;
  const received: unknown[] = [];
  function Wrapper() {
    const [, setTick] = useState(0);
    bump = () => setTick((n) => n + 1);
    return (
      <I18nProvider language="en">
        <WorkspaceBindingCreator
          provider={provider}
          clientId="client"
          onCreated={() => {}}
          onGitSelection={(next) => {
            received.push(next ?? null);
          }}
        />
      </I18nProvider>
    );
  }
  try {
    await act(async () => root.render(<Wrapper />));
    await act(flush);
    const afterInitial = received.length;
    await act(async () => bump?.());
    await act(flush);
    // Unchanged selection must NOT be re-published merely because the callback identity changed.
    expect(received.length).toBe(afterInitial);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('publishes the Git target once the onGitSelection callback becomes available', async () => {
  const { provider, root } = setup();
  const received: Array<
    { workspaceId: string; cwdRelative: string } | undefined
  > = [];
  const view = (
    cb:
      | ((next?: { workspaceId: string; cwdRelative: string }) => void)
      | undefined,
  ) => (
    <I18nProvider language="en">
      <WorkspaceBindingCreator
        provider={provider}
        clientId="client"
        onCreated={() => {}}
        onGitSelection={cb}
      />
    </I18nProvider>
  );
  await act(async () => root.render(view(undefined)));
  expect(received).toHaveLength(0);
  await act(async () => root.render(view((next) => received.push(next))));
  expect(received.at(-1)).toEqual({ workspaceId: 'ws-a', cwdRelative: '.' });
});

it('keeps an unconfirmed off-page target across failing requests, publishes cwd edits and clears on 404', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-b',
  );
  const { render, container, onGitSelection, get, provider } = setup();
  const listMock = vi.mocked(provider.workspaceBinding!.list);
  await render();
  expect(onGitSelection).toHaveBeenLastCalledWith(target);
  onGitSelection.mockClear();

  // Arm retention 503 with fake timers so debounce and the refresh microtasks share one clock.
  vi.useFakeTimers();
  get.mockRejectedValueOnce(new Error('transient 503'));
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  await act(async () => vi.advanceTimersByTimeAsync(20));
  expect(onGitSelection.mock.calls.flat()).not.toContain(undefined);
  onGitSelection.mockClear();

  // While the input is still enabled (list succeeded), editing publishes the new directory.
  const input = container.querySelector<HTMLInputElement>(
    '#managed-workspace-cwd',
  )!;
  expect(input.disabled).toBe(false);
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'edited-dir');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => vi.advanceTimersByTimeAsync(350));
  expect(onGitSelection).toHaveBeenLastCalledWith({
    workspaceId: 'ws-b',
    cwdRelative: 'edited-dir',
  });

  // An outer list failure must not retract the retained target either.
  onGitSelection.mockClear();
  listMock.mockRejectedValueOnce(new Error('outer list 503'));
  await act(async () => refresh.click());
  await act(async () => vi.advanceTimersByTimeAsync(50));
  expect(onGitSelection.mock.calls.flat()).not.toContain(undefined);

  // A real 404 ends the unconfirmed retention and retracts the selection.
  onGitSelection.mockClear();
  get.mockRejectedValue(
    new JavaManagedAgentHttpError(404, 'workspace_not_found', 'Not found'),
  );
  await act(async () => refresh.click());
  await act(async () => vi.advanceTimersByTimeAsync(400));
  expect(onGitSelection).toHaveBeenLastCalledWith({
    workspaceId: 'ws-a',
    cwdRelative: '.',
  });
  vi.useRealTimers();
});

it('retracts instead of publishing a reset cwd when an external workspace load fails after unconfirmed retention', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-b',
  );
  const { render, container, onGitSelection, get } = setup();
  await render();
  expect(onGitSelection).toHaveBeenLastCalledWith(target);
  onGitSelection.mockClear();
  get.mockRejectedValueOnce(new Error('transient 503'));
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  await act(async () => new Promise((done) => setTimeout(done, 30)));
  expect(onGitSelection.mock.calls.flat()).not.toContain(undefined);
  onGitSelection.mockClear();

  // External explicit request for the same workspace fails: catch resets cwd to '.' and removes from items.
  get.mockRejectedValueOnce(new Error('explicit load 503'));
  await render('ws-b');
  await vi.waitFor(() => {
    expect(onGitSelection.mock.lastCall).toEqual([undefined]);
  });
});

it('publishes directory edits typed during a refresh whose retention get fails with 503', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-b',
  );
  const { render, container, onGitSelection, get } = setup();
  await render();
  expect(onGitSelection).toHaveBeenLastCalledWith(target);
  onGitSelection.mockClear();

  const pending = Promise.withResolvers<typeof other>();
  get.mockReturnValueOnce(pending.promise);
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  await act(async () => new Promise((done) => setTimeout(done, 20)));
  const input = container.querySelector<HTMLInputElement>(
    '#managed-workspace-cwd',
  )!;
  expect(input.disabled).toBe(false);
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'typed-during-refresh');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => pending.reject(new Error('retention 503')));
  await vi.waitFor(() => {
    expect(onGitSelection).toHaveBeenLastCalledWith({
      workspaceId: 'ws-b',
      cwdRelative: 'typed-during-refresh',
    });
  });
});

it('republishes a pending debounced edit cancelled by a refresh that fails retention again', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-b',
  );
  const { render, container, onGitSelection, get } = setup();
  await render();
  vi.useFakeTimers();
  get.mockRejectedValueOnce(new Error('first 503'));
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  await act(async () => vi.advanceTimersByTimeAsync(30));
  onGitSelection.mockClear();

  const input = container.querySelector<HTMLInputElement>(
    '#managed-workspace-cwd',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'edited-dir');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => vi.advanceTimersByTimeAsync(100));
  get.mockRejectedValueOnce(new Error('second 503'));
  await act(async () => refresh.click());
  await act(async () => vi.advanceTimersByTimeAsync(600));
  expect(onGitSelection).toHaveBeenLastCalledWith({
    workspaceId: 'ws-b',
    cwdRelative: 'edited-dir',
  });
  expect(onGitSelection.mock.calls.flat()).not.toContain(undefined);
});

it('delivers the retained target when onGitSelection becomes available during unconfirmed retention and clears on removal', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-b',
  );
  const { provider, root, get } = setup();
  get.mockRejectedValue(new Error('initial retention 503'));
  const received = vi.fn();
  const view = (
    cb:
      | ((next?: { workspaceId: string; cwdRelative: string }) => void)
      | undefined,
  ) => (
    <I18nProvider language="en">
      <WorkspaceBindingCreator
        provider={provider}
        clientId="client"
        onCreated={() => {}}
        onGitSelection={cb}
      />
    </I18nProvider>
  );
  await act(async () => root.render(view(undefined)));
  await vi.waitFor(() => {
    expect(get.mock.calls.some(([id]) => id === 'ws-b')).toBe(true);
  });
  await act(async () => new Promise((done) => setTimeout(done, 30)));
  await act(async () => root.render(view(received)));
  expect(received).toHaveBeenLastCalledWith(
    expect.objectContaining({ workspaceId: 'ws-b' }),
  );
  received.mockClear();
  await act(async () => root.render(view(undefined)));
  expect(received.mock.lastCall).toEqual([undefined]);
});

it('keeps the Git target while typing and publishes only the final directory', async () => {
  const { render, container, onGitSelection } = setup();
  await render();
  expect(onGitSelection).toHaveBeenLastCalledWith({
    workspaceId: 'ws-a',
    cwdRelative: '.',
  });
  onGitSelection.mockClear();
  vi.useFakeTimers();
  const input = container.querySelector<HTMLInputElement>(
    '#managed-workspace-cwd',
  )!;
  for (const value of ['s', 'src']) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(onGitSelection).not.toHaveBeenCalled();
  }
  await act(async () => vi.advanceTimersByTimeAsync(100));
  expect(onGitSelection.mock.calls).toEqual([
    [{ workspaceId: 'ws-a', cwdRelative: 'src' }],
  ]);
});
