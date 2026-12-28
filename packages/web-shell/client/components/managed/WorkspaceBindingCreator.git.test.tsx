// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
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
  return { container, root, render, get, onGitSelection };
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
