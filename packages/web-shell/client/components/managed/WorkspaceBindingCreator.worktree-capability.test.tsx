/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { fireEvent, screen } from '@testing-library/dom';
import { act, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  getComposerDraftStorageKey,
  saveComposerDraft,
} from '../../hooks/composer-draft-storage';
import { I18nProvider } from '../../i18n';
import { createDeferred } from '../../test/deferred';
import { isWorkspaceSelectorMenuItemList } from '../WorkspaceSelector';
import { makePersonalWorkspace } from './compute-nodes/personal-worker-test-fixtures';
import type {
  ManagedAgentProvider,
  ManagedSessionWorktreeOptions,
} from './managed-agent-provider';
import { makeManagedSessionSummary } from './managed-sessions-page.test-helpers';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';

let editor: ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>;
vi.mock('../ChatEditor', () => ({
  ChatEditor: (props: typeof editor) => {
    editor = props;
    return <>{props.gitContextControl}</>;
  },
}));

const worker = {
  workspaceId: makePersonalWorkspace().workspaceId,
  displayName: 'Worker',
  state: 'active',
  canCreateSession: true,
  defaultCwdRelative: 'src',
};
const local = { ...worker, workspaceId: 'local', displayName: 'Imported' };
const retained = {
  id: 'tree',
  sessionId: 'closed',
  workspaceId: local.workspaceId,
  cwdRelative: 'allocated',
  operationId: 'created',
  revision: 1,
  state: 'ready',
  branch: 'retained-topic',
  baseCommit: '1'.repeat(40),
} as const;
const denied = {
  supported: false,
  reason: 'workspace_unavailable',
  branches: [],
};
const allowed = { supported: true, currentBranch: 'main', branches: ['main'] };
const chip = () => screen.getByTestId('managed-worktree-chip');
const isolation = () =>
  screen.getByRole<HTMLButtonElement>('radio', { name: /^Worktree/ });
const manage = () =>
  screen.queryByRole('button', { name: 'Session worktrees' });
const click = (button: HTMLElement) => act(async () => button.click());
const tick = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
const send = () =>
  act(async () => {
    editor.onSubmit('draft', undefined, undefined, vi.fn());
  });

async function setup() {
  vi.useFakeTimers();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    sessionStorage.clear();
    localStorage.clear();
  });
  type Worktrees = NonNullable<ManagedAgentProvider['sessionWorktrees']>;
  const options = vi.fn<Worktrees['options']>().mockResolvedValue(denied);
  const list = vi.fn<Worktrees['list']>().mockResolvedValue({ data: [] });
  const createSession = vi
    .fn<
      NonNullable<
        NonNullable<ManagedAgentProvider['workspaceBinding']>['createSession']
      >
    >()
    .mockResolvedValue({ sessionId: 's' });
  const onCreated = vi.fn();
  const provider: ManagedAgentProvider = {
    storageKey: 'capability',
    canCancel: false,
    workspaceBinding: {
      agentId: 'agent',
      list: async () => ({
        supported: true,
        data: [worker, local],
        defaultWorkspace: worker,
      }),
      get: async (id) => (id === worker.workspaceId ? worker : local),
      createSession,
      createEmpty: vi.fn(),
    },
    sessionWorktrees: { options, list, inspect: vi.fn(), cleanup: vi.fn() },
    getSession: async (sessionId) => {
      const { workspaceId, cwdRelative, worktree } =
        createSession.mock.calls[0][0];
      return makeManagedSessionSummary(sessionId, {
        workspace: {
          workspaceId,
          cwdRelative: worktree ? retained.cwdRelative : cwdRelative,
        },
        worktree: worktree
          ? { ...retained, sessionId, workspaceId }
          : undefined,
      });
    },
    listSessions: vi.fn(),
    getTranscript: vi.fn(),
    subscribeEvents: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  };
  const render = (clientId = 'client') =>
    act(async () =>
      root.render(
        <I18nProvider language="en">
          <WorkspaceBindingCreator
            provider={provider}
            clientId={clientId}
            onCreated={onCreated}
          />
        </I18nProvider>,
      ),
    );
  await render();
  return {
    options,
    list,
    createSession,
    onCreated,
    render,
    leave: () => act(async () => root.render(null)),
  };
}

it('keeps a rejected directory usable without promising or enabling isolation during a refresh', async () => {
  const { options, list, createSession, onCreated } = await setup();
  await tick();
  const target = { workspaceId: worker.workspaceId, cwdRelative: 'src' };
  expect(options).toHaveBeenCalledExactlyOnceWith(target, expect.anything());
  expect(list).not.toHaveBeenCalled();
  await click(chip());
  expect(isolation().disabled).toBe(true);
  expect(isolation().textContent).toContain('Choose another workspace.');
  await tick();
  expect(isolation().disabled).toBe(true);
  expect(document.body.textContent).not.toContain('Creates an isolated copy');
  expect(manage()).toBeNull();
  await click(isolation());
  await click(
    screen.getByRole('radio', { name: /Current directory.*without Git/i }),
  );
  expect(editor.disabled).toBe(false);
  expect(editor.submitDisabled).toBe(false);
  await send();
  expect(createSession).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining(target),
    expect.anything(),
  );
  expect(createSession.mock.calls[0][0]).not.toHaveProperty('worktree');
  expect(onCreated).toHaveBeenCalledWith('s', worker.workspaceId);
});

it('refreshes the creation hint without exposing an unknown reason code', async () => {
  const { options } = await setup();
  options.mockResolvedValueOnce({ ...denied, reason: 'worktree_not_git' });
  await tick();
  options.mockResolvedValue({ ...denied, reason: 'future_reason' });
  await click(chip());
  expect(isolation().textContent).toContain('not in a Git repository');
  await tick();
  expect(isolation().disabled).toBe(true);
  expect(isolation().textContent).toContain('Worktree creation is unavailable');
  expect(isolation().textContent).not.toContain('future_reason');
});

it('does not infer a denial from a personal ID, a pending probe or a transport failure', async () => {
  const { options, list, createSession } = await setup();
  options
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(allowed);
  await click(chip());
  expect(isolation().disabled).toBe(false);
  await tick();
  expect(isolation().disabled).toBe(false);
  expect(manage()).not.toBeNull();
  await click(isolation());
  expect(editor.disabled).toBe(true);
  await tick();
  expect(list).not.toHaveBeenCalled();
  await send();
  expect(createSession.mock.calls[0][0]).toMatchObject({
    workspaceId: worker.workspaceId,
    worktree: {},
  });
});

it('never applies a previous client’s denial to the same directory', async () => {
  const { render, options } = await setup();
  await tick();
  await click(chip());
  expect(isolation().disabled).toBe(true);
  await click(chip());
  options.mockResolvedValue(allowed);
  await render('another-client');
  await click(chip());
  expect(isolation().disabled).toBe(false);
  await tick();
  expect(options.mock.calls.at(-1)?.[1].clientId).toBe('another-client');
  expect(isolation().disabled).toBe(false);
});

it('keeps local retained worktrees accessible even when creation is disabled', async () => {
  const { list, options } = await setup();
  options.mockResolvedValue({
    ...denied,
    reason: 'worktree_unsupported',
    currentBranch: 'main',
  });
  list.mockResolvedValue({ data: [retained] });
  await act(async () => editor.onSelectWorkspace!(local.workspaceId));
  await tick();
  expect(chip().textContent).toContain('main');
  await click(chip());
  expect(isolation().disabled).toBe(true);
  // The same popover still offers the manager for these retained trees, so the
  // hint must stay creation-scoped rather than deny the capability outright.
  expect(isolation().textContent).toContain('Worktree creation is unavailable');
  expect(isolation().textContent).not.toContain(
    'does not support session worktrees',
  );
  await click(manage()!);
  expect(list).toHaveBeenCalledWith(
    local.workspaceId,
    expect.objectContaining({ clientId: 'client' }),
  );
  expect(screen.getByRole('dialog').textContent).toContain('retained-topic');
});

it('allows retrying a failed history lookup and ignores a late response from another workspace', async () => {
  const { list } = await setup();
  const late = createDeferred<{ data: (typeof retained)[] }>();
  await act(async () => editor.onSelectWorkspace!(local.workspaceId));
  await tick();
  list.mockReturnValueOnce(late.promise);
  await click(chip());
  expect(list).toHaveBeenCalledOnce();
  await click(chip());
  await act(async () => editor.onSelectWorkspace!(worker.workspaceId));
  await tick();
  await click(chip());
  await act(async () => late.resolve({ data: [retained] }));
  expect(manage()).toBeNull();
  await click(chip());
  list.mockRejectedValueOnce(new Error('offline'));
  await click(chip());
  expect(isolation().disabled).toBe(true);
  await click(manage()!);
  expect(screen.getByRole('dialog').textContent).toContain(
    'No session worktrees',
  );
});

it('re-enables creation when the same directory reports support on reopen', async () => {
  const { options } = await setup();
  await tick();
  options.mockResolvedValue(allowed);
  await click(chip());
  expect(isolation().disabled).toBe(true);
  await tick();
  expect(isolation().disabled).toBe(false);
  expect(isolation().textContent).toContain('Creates an isolated copy');
  expect(manage()).not.toBeNull();
});

it('ignores a late denial after a cwd change, including while the new probe is pending', async () => {
  const { options } = await setup();
  const late = createDeferred<ManagedSessionWorktreeOptions>();
  await tick();
  options.mockReturnValueOnce(late.promise).mockResolvedValue(allowed);
  await click(chip());
  await tick();
  await click(chip());
  const items = editor.workspaceMenuItems;
  if (!isWorkspaceSelectorMenuItemList(items)) throw new Error('Missing menu');
  const cwd = items.find((item) => item.key === 'working-directory');
  if (!cwd || cwd.kind === 'separator') throw new Error('Missing directory');
  await act(async () => cwd.onSelect());
  await act(async () => {
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'other' } });
  });
  await click(screen.getByRole('button', { name: /save/i }));
  await click(chip());
  expect(isolation().disabled).toBe(false);
  await tick();
  expect(options.mock.calls.at(-1)?.[0]).toEqual({
    workspaceId: worker.workspaceId,
    cwdRelative: 'other',
  });
  await act(async () => late.resolve(denied));
  expect(chip().textContent).toContain('main');
  expect(isolation().disabled).toBe(false);
  expect(manage()).not.toBeNull();
});

it('preserves a restored isolation choice through denial and retries without downgrading', async () => {
  const { options, leave, render, createSession, onCreated } = await setup();
  options.mockResolvedValueOnce(allowed);
  await click(chip());
  await click(isolation());
  await tick();
  const key = getComposerDraftStorageKey(undefined, editor.composerScopeKey)!;
  saveComposerDraft(key, 'draft');
  await act(async () => editor.onInputTextChange?.('draft'));
  await leave();
  await render();
  await tick();
  await click(chip());
  expect(isolation().getAttribute('aria-checked')).toBe('true');
  expect(isolation().disabled).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>('radio', { name: /^Current directory/ })
      .disabled,
  ).toBe(false);
  await click(chip());
  await tick();
  await send();
  expect(createSession).not.toHaveBeenCalled();
  options.mockResolvedValue(allowed);
  await click(screen.getByRole('button', { name: 'Refresh' }));
  await tick();
  await send();
  expect(createSession.mock.calls[0][0]).toMatchObject({
    workspaceId: worker.workspaceId,
    worktree: {},
  });
  expect(onCreated).toHaveBeenCalledWith('s', worker.workspaceId);
});
