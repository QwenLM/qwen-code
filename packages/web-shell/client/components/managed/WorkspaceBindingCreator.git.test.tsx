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

it('publishes the active selection when onGitSelection becomes available', async () => {
  const { provider, root, onGitSelection } = setup();
  const view = (callback: typeof onGitSelection | undefined) => (
    <I18nProvider language="en">
      <WorkspaceBindingCreator
        provider={provider}
        clientId="client"
        onCreated={vi.fn()}
        onGitSelection={callback}
      />
    </I18nProvider>
  );
  await act(async () => root.render(view(undefined)));
  await act(flush);
  onGitSelection.mockClear();
  await act(async () => root.render(view(onGitSelection)));
  expect(onGitSelection).toHaveBeenLastCalledWith({
    workspaceId: 'ws-a',
    cwdRelative: '.',
  });
});

it('suspends publication when an on-page retention get fails transiently until reload confirms', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-a',
  );
  const { render, container, onGitSelection, provider, get } = setup();
  get
    .mockReset()
    .mockResolvedValueOnce(workspace)
    .mockRejectedValueOnce(new Error('503 busy'))
    .mockResolvedValue(workspace);
  await render();
  expect(onGitSelection).toHaveBeenLastCalledWith({
    workspaceId: 'ws-a',
    cwdRelative: '.',
  });
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  onGitSelection.mockClear();
  await act(async () => refresh.click());
  await act(flush);
  expect(onGitSelection).not.toHaveBeenCalled();
  await act(async () => refresh.click());
  await act(flush);
  expect(onGitSelection).toHaveBeenLastCalledWith({
    workspaceId: 'ws-a',
    cwdRelative: '.',
  });
  expect(provider.workspaceBinding?.get).toBe(get);
});

it('resumes publication when an explicit request confirms the same workspace after retention failure', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-a',
  );
  const { render, container, onGitSelection, get } = setup();
  get
    .mockReset()
    .mockResolvedValueOnce(workspace)
    .mockRejectedValueOnce(new Error('503 busy'))
    .mockResolvedValue(workspace);
  await render();
  onGitSelection.mockClear();
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  await act(flush);
  expect(onGitSelection).not.toHaveBeenCalled();
  await render('ws-a');
  await act(flush);
  expect(onGitSelection).toHaveBeenLastCalledWith({
    workspaceId: 'ws-a',
    cwdRelative: '.',
  });
});

it('keeps retention publication suspended when a subsequent list reload fails', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-a',
  );
  const { render, container, onGitSelection, get, provider } = setup();
  get
    .mockReset()
    .mockResolvedValueOnce(workspace)
    .mockRejectedValueOnce(new Error('503 busy'));
  await render();
  onGitSelection.mockClear();
  vi.mocked(provider.workspaceBinding!.list).mockRejectedValueOnce(
    new Error('list unavailable'),
  );
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  await act(flush);
  await act(flush);
  expect(onGitSelection).not.toHaveBeenCalled();
});

it('clears publication when an explicit request for a suspended target fails and removes it from items', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-a',
  );
  const { render, container, onGitSelection, get } = setup();
  get
    .mockReset()
    .mockResolvedValueOnce(workspace)
    .mockRejectedValueOnce(new Error('503 busy'))
    .mockRejectedValue(new Error('explicit load failed'));
  await render();
  onGitSelection.mockClear();
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  await act(async () => refresh.click());
  await act(flush);
  await act(async () => render('ws-a'));
  await act(flush);
  expect(onGitSelection).toHaveBeenLastCalledWith(undefined);
});

it('clears retention suspension when the list reload explicit get fails before external get starts', async () => {
  sessionStorage.setItem(
    'qwen-managed-workspace-selection:git-creator',
    'ws-a',
  );
  const { render, container, onGitSelection, get, provider } = setup();
  const page = {
    data: [workspace],
    defaultWorkspace: workspace,
    supported: true,
  };
  let phase: 'initial' | 'suspend' | 'explicit' = 'initial';
  let listSignal: AbortSignal | undefined;
  get
    .mockReset()
    .mockImplementation((_id: string, options?: { signal?: AbortSignal }) => {
      if (phase === 'initial') return Promise.resolve(workspace);
      if (phase === 'suspend') return Promise.reject(new Error('503 busy'));
      return listSignal !== undefined && options?.signal === listSignal
        ? Promise.reject(new Error('explicit 404'))
        : new Promise(() => {});
    });
  vi.mocked(provider.workspaceBinding!.list).mockImplementation(
    async (request: { signal?: AbortSignal }) => {
      if (phase === 'explicit') listSignal = request?.signal;
      return page;
    },
  );
  await render();
  onGitSelection.mockClear();
  const refresh = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh',
  )!;
  phase = 'suspend';
  await act(async () => refresh.click());
  await act(flush);
  expect(onGitSelection).not.toHaveBeenCalled();
  listSignal = undefined;
  phase = 'explicit';
  await render('ws-a');
  await act(async () => refresh.click());
  await act(flush);
  expect(onGitSelection).toHaveBeenLastCalledWith(undefined);
});
