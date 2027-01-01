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
import { isWorkspaceSelectorMenuItemList } from '../WorkspaceSelector';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';

let editor: ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>;
vi.mock('../ChatEditor', () => ({
  ChatEditor: (props: typeof editor) => {
    editor = props;
    return <>{props.gitContextControl}</>;
  },
}));

const text = 'Run in isolation';
const target = { workspaceId: 'local', cwdRelative: 'L' };
const tick = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
const click = (label: string) =>
  act(async () => {
    const button = [...document.querySelectorAll('button')].find(
      (b) => (b.getAttribute('aria-label') ?? b.textContent) === label,
    )!;
    expect(button.disabled).toBe(false);
    button.click();
  });
const chip = () =>
  document.querySelector<HTMLButtonElement>(
    '[data-testid="managed-worktree-chip"]',
  )!;
const send = () =>
  act(async () => {
    editor.onSubmit(text, undefined, undefined, vi.fn());
  });

async function changeDirectory(value: string) {
  const items = editor.workspaceMenuItems;
  if (!isWorkspaceSelectorMenuItemList(items)) throw new Error('Missing menu');
  const item = items.find((entry) => entry.key === 'working-directory');
  if (!item || item.kind === 'separator') throw new Error('Missing directory');
  await act(async () => item.onSelect());
  await act(async () => {
    fireEvent.change(screen.getByRole('textbox'), { target: { value } });
  });
  await click('save');
  await tick();
}

async function setup(directory?: string) {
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
  const local = {
    workspaceId: target.workspaceId,
    defaultCwdRelative: target.cwdRelative,
    displayName: 'Imported',
    state: 'active',
    canCreateSession: true,
  };
  const other = { ...local, workspaceId: 'pw_1234567890abcdef' };
  const options = vi.fn().mockResolvedValue({
    supported: true,
    currentBranch: 'main',
    branches: ['main'],
  });
  const createSession = vi.fn().mockResolvedValue({ sessionId: 's' });
  const onCreated = vi.fn();
  const provider: ManagedAgentProvider = {
    storageKey: 'draft-test',
    canCancel: false,
    workspaceBinding: {
      agentId: 'agent',
      list: vi.fn().mockResolvedValue({
        supported: true,
        data: [local, other],
        defaultWorkspace: local,
      }),
      get: vi.fn(async (id) => (id === local.workspaceId ? local : other)),
      createSession,
      createEmpty: vi.fn(),
    },
    sessionWorktrees: {
      options,
      list: vi.fn(),
      inspect: vi.fn(),
      cleanup: vi.fn(),
    },
    getSession: vi.fn().mockResolvedValue({
      sessionId: 's',
      workspace: { workspaceId: 'local', cwdRelative: 'allocated' },
      worktree: {
        sessionId: 's',
        workspaceId: 'local',
        cwdRelative: 'allocated',
      },
    }),
    listSessions: vi.fn(),
    getTranscript: vi.fn(),
    subscribeEvents: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  };
  const render = (
    overrides: Partial<ComponentProps<typeof WorkspaceBindingCreator>> = {},
  ) =>
    act(async () =>
      root.render(
        <I18nProvider language="en">
          <WorkspaceBindingCreator
            provider={provider}
            clientId="client"
            onCreated={onCreated}
            {...overrides}
          />
        </I18nProvider>,
      ),
    );
  const leave = () => act(async () => root.render(null));
  await render();
  if (directory) await changeDirectory(directory);
  await act(async () => chip().click());
  const mode = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
  ].find((button) => button.textContent?.startsWith('Worktree'))!;
  await act(async () => mode.click());
  await tick();
  expect(chip().textContent).toContain('Worktree');
  expect(editor.disabled).toBe(false);
  const key = getComposerDraftStorageKey(undefined, editor.composerScopeKey)!;
  saveComposerDraft(key, text);
  await act(async () => editor.onInputTextChange?.(text));
  options.mockClear();
  return {
    render,
    leave,
    options,
    createSession,
    onCreated,
    provider,
    other,
    local,
    key,
  };
}

it('rechecks the restored non-root target before the first submit, then consumes isolation', async () => {
  const { leave, render, options, createSession, onCreated } = await setup();
  await leave();
  await render();
  expect(chip().textContent).toContain('Worktree');
  expect(editor.disabled).toBe(true);
  await send();
  expect(createSession).not.toHaveBeenCalled();
  await tick();
  expect(options).toHaveBeenCalledExactlyOnceWith(target, expect.anything());
  expect(editor.disabled).toBe(false);
  await send();
  expect(createSession).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ ...target, text, worktree: {} }),
    expect.anything(),
  );
  expect(onCreated).toHaveBeenCalledWith('s', 'local');
  await leave();
  await render();
  await tick();
  expect(chip().textContent).toContain('main');
});

const nested = { ...target, cwdRelative: 'L/nested-repo' };

it('rechecks and sends the exact manual directory instead of the workspace default', async () => {
  const { leave, render, options, createSession, key } = await setup(
    nested.cwdRelative,
  );
  expect(sessionStorage.getItem(`${key}:worktree`)).not.toContain(text);
  expect(localStorage.getItem(`${key}:worktree`)).toBeNull();
  await leave();
  await render();
  expect(editor.disabled).toBe(true);
  await tick();
  expect(options).toHaveBeenCalledExactlyOnceWith(nested, expect.anything());
  expect(chip().textContent).toContain('Worktree');
  await send();
  expect(createSession.mock.calls[0][0]).toMatchObject({
    ...nested,
    text,
    worktree: {},
  });
});

it('clears isolation on an explicit directory change, even when returning to the old directory', async () => {
  const { createSession } = await setup(nested.cwdRelative);
  await changeDirectory('L/other');
  await changeDirectory(nested.cwdRelative);
  expect(chip().textContent).toContain('main');
  await send();
  expect(createSession.mock.calls[0][0]).toMatchObject(nested);
  expect(createSession.mock.calls[0][0]).not.toHaveProperty('worktree');
});

it('keeps the original tab isolated when another tab changes its directory for the same text', async () => {
  const { leave, render, options, createSession, key } = await setup();
  await leave();
  const firstTab = Object.entries(sessionStorage);
  sessionStorage.clear();
  await render();
  await tick();
  expect(localStorage.getItem(key)).toBe(text);
  expect(chip().textContent).toContain('main');
  await changeDirectory('L/other');
  await leave();
  sessionStorage.clear();
  for (const [name, value] of firstTab) sessionStorage.setItem(name, value);
  options.mockClear();
  await render();
  await tick();
  expect(options).toHaveBeenCalledExactlyOnceWith(target, expect.anything());
  await send();
  expect(createSession.mock.calls[0][0]).toMatchObject({
    ...target,
    text,
    worktree: {},
  });
});

it.each(['reload', 'refresh'])(
  'blocks sending on a fallback workspace after a %s',
  async (action) => {
    const { leave, render, options, createSession, local, other, provider } =
      await setup(nested.cwdRelative);
    if (action === 'reload') await leave();
    local.canCreateSession = false;
    vi.mocked(provider.workspaceBinding!.list).mockResolvedValue({
      supported: true,
      data: [other],
      defaultWorkspace: other,
    });
    await render({ workspaceRevision: 1 });
    await tick();
    await send();
    expect(createSession).not.toHaveBeenCalled();
    expect(editor.disabled).toBe(true);
    expect(options).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      'Select the workspace and directory again',
    );
    await changeDirectory('chosen');
    expect(editor.disabled).toBe(false);
    expect(chip().textContent).toContain('main');
  },
);

it('does not trust a modified directory in tab storage', async () => {
  const { leave, render, key, options, createSession } = await setup(
    nested.cwdRelative,
  );
  await leave();
  const marker = `${key}:worktree`;
  const saved = sessionStorage.getItem(marker)!;
  expect(saved).toContain(nested.cwdRelative);
  sessionStorage.setItem(marker, saved.replace(nested.cwdRelative, 'other'));
  await render();
  await tick();
  await send();
  expect(options).not.toHaveBeenCalled();
  expect(createSession).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain(
    'Select the workspace and directory again',
  );
});

it('blocks a rejected nested directory without probing or sending on the default', async () => {
  const { leave, render, options, createSession } = await setup(
    nested.cwdRelative,
  );
  await leave();
  options.mockRejectedValueOnce(new Error('invalid_cwd'));
  await render();
  await tick();
  expect(options).toHaveBeenCalledExactlyOnceWith(nested, expect.anything());
  expect(screen.getByRole('alert').textContent).toContain(
    'Select the workspace and directory again',
  );
  await send();
  expect(createSession).not.toHaveBeenCalled();
  await click('Reset to current branch');
  expect(editor.disabled).toBe(false);
});

it.each(['unsupported', 'missing'] as const)(
  'blocks restored isolation when worktrees are %s until an explicit reset',
  async (loss) => {
    const { leave, render, options, createSession, provider } = await setup();
    await leave();
    options.mockResolvedValue({
      supported: false,
      reason: 'worktree_unsupported',
      branches: [],
    });
    await render(
      loss === 'missing'
        ? { provider: { ...provider, sessionWorktrees: undefined } }
        : {},
    );
    await tick();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'does not support session worktrees',
    );
    expect(editor.disabled).toBe(true);
    await send();
    expect(createSession).not.toHaveBeenCalled();
    await click('Reset to current branch');
    expect(editor.disabled).toBe(false);
    await leave();
    await render();
    await tick();
    await send();
    expect(createSession).toHaveBeenCalledOnce();
    expect(createSession.mock.calls[0][0]).not.toHaveProperty('worktree');
  },
);

it.each([undefined, target.workspaceId])(
  'waits for the real directory when workspaceId is %s',
  async (workspaceId) => {
    const { leave, render, provider, createSession, options } = await setup();
    await leave();
    vi.mocked(provider.workspaceBinding!.get).mockRejectedValueOnce(
      new Error('offline'),
    );
    await render({ workspaceId });
    await tick();
    await send();
    expect(createSession).not.toHaveBeenCalled();
    expect(options).not.toHaveBeenCalled();
    await leave();
    await render();
    await tick();
    expect(chip().textContent).toContain('Worktree');
    expect(options).toHaveBeenCalledExactlyOnceWith(target, expect.anything());
  },
);

it('rechecks isolation after leaving a still-mounted composer', async () => {
  const { render, options } = await setup();
  await render({ interactive: false });
  await render();
  expect(editor.disabled).toBe(true);
  await tick();
  expect(options).toHaveBeenCalledExactlyOnceWith(target, expect.anything());
  expect(chip().textContent).toContain('Worktree');
  expect(editor.disabled).toBe(false);
});

it('keeps the frozen attempt authoritative; abandoning returns an editable isolated draft, not its key', async () => {
  const { leave, render, createSession, options } = await setup(
    nested.cwdRelative,
  );
  createSession
    .mockRejectedValueOnce(new TypeError('response lost'))
    .mockRejectedValueOnce(new TypeError('still offline'));
  await send();
  const firstKey = createSession.mock.calls[0][1].idempotencyKey;
  await leave();
  await render();
  await tick();
  expect(options).not.toHaveBeenCalled();
  expect(editor.disabled).toBe(true);
  await click('Retry the same request');
  expect(createSession.mock.calls[1][0]).toEqual(
    createSession.mock.calls[0][0],
  );
  expect(createSession.mock.calls[1][1].idempotencyKey).toBe(firstKey);
  await click('Abandon local confirmation');
  expect(editor.disabled).toBe(true);
  await leave();
  await render();
  await tick();
  expect(options).toHaveBeenCalledExactlyOnceWith(nested, expect.anything());
  await send();
  expect(createSession.mock.calls[2][0]).toMatchObject({
    ...nested,
    worktree: {},
  });
  expect(createSession.mock.calls[2][1].idempotencyKey).not.toBe(firstKey);
});

it('drops isolation on a manual source switch even when returning to the same workspace', async () => {
  const { leave, render, other, local } = await setup();
  for (const workspace of [other, local]) {
    await act(async () => editor.onSelectWorkspace!(workspace.workspaceId));
    await tick();
    expect(editor.selectedWorkspaceCwd).toBe(workspace.workspaceId);
    expect(chip().textContent).toContain('main');
  }
  await leave();
  await render();
  await tick();
  expect(chip().textContent).toContain('main');
});

it('clears the choice when explicitly switching to a daemon source', async () => {
  const { render, leave } = await setup();
  const onSelectDaemonWorkspace = vi.fn();
  await render({
    daemonWorkspaces: [
      {
        id: 'daemon',
        cwd: '/tmp/d5',
        label: 'Daemon',
        primary: true,
        trusted: true,
      },
    ],
    onSelectDaemonWorkspace,
  });
  const items = editor.workspaceMenuItems;
  if (!isWorkspaceSelectorMenuItemList(items)) throw new Error('Missing menu');
  const item = items.find((entry) => entry.key === 'daemon');
  if (!item || item.kind === 'separator') throw new Error('Missing daemon');
  await act(async () => item.onSelect());
  expect(onSelectDaemonWorkspace).toHaveBeenCalledOnce();
  await leave();
  await render();
  await tick();
  expect(chip().textContent).toContain('main');
});

it.each(['provider', 'directory', 'text', 'empty'])(
  'does not reuse isolation for a different %s',
  async (change) => {
    const { leave, render, provider, local, key, createSession, options } =
      await setup(nested.cwdRelative);
    if (change === 'provider') {
      await render({ provider: { ...provider, storageKey: 'other' } });
    } else {
      await leave();
      if (change === 'directory') local.defaultCwdRelative = 'other';
      else saveComposerDraft(key, change === 'empty' ? '' : 'Another prompt');
      await render();
    }
    await tick();
    if (change === 'directory') {
      expect(chip().textContent).not.toContain('Worktree');
      await send();
      expect(createSession).not.toHaveBeenCalled();
      expect(editor.disabled).toBe(true);
      await click('Reset to current branch');
      await tick();
    }
    expect(chip().textContent).toContain('main');
    expect(editor.disabled).toBe(false);
    if (change !== 'directory') {
      expect(options).toHaveBeenCalledExactlyOnceWith(
        target,
        expect.anything(),
      );
    }
  },
);
