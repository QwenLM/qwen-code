// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type {
  ManagedAgentProvider,
  ManagedSessionOptions,
} from './managed-agent-provider';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';

const editor = vi.hoisted(
  () =>
    ({}) as {
      props: ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>;
    },
);
vi.mock('../ChatEditor', async () => {
  const { forwardRef } = await import('react');
  return {
    ChatEditor: forwardRef<unknown, typeof editor.props>((props, _ref) => {
      editor.props = props;
      return null;
    }),
  };
});

const local: ManagedSessionOptions = {
  approvalMode: 'default',
  availableApprovalModes: ['default', 'auto-edit', 'yolo'],
  inputAttachments: true,
  planModeSupported: true,
};
const restricted: ManagedSessionOptions = {
  approvalMode: 'default',
  availableApprovalModes: ['default', 'auto-edit'],
  inputAttachments: false,
  planModeSupported: false,
};
const worker = 'pw_0123456789abcdef';
const workspaces = ['local', worker, 'other'].map((workspaceId) => ({
  workspaceId,
  displayName: workspaceId,
  state: 'active',
  canCreateSession: true,
}));
type Binding = NonNullable<ManagedAgentProvider['workspaceBinding']>;
const createSession = vi.fn<NonNullable<Binding['createSession']>>(
  () => new Promise<never>(() => {}),
);
const getSessionOptions = vi.fn<NonNullable<Binding['getSessionOptions']>>(
  async (_agentId, options) =>
    options.workspaceId === worker ? restricted : local,
);
const baseProvider = {
  storageKey: 'test-target',
  listSessions: vi.fn().mockResolvedValue({ sessions: [] }),
  workspaceBinding: {
    agentId: 'qwen-code',
    list: vi.fn().mockResolvedValue({
      data: workspaces,
      defaultWorkspace: workspaces[0],
      supported: true,
      supportsApprovalModeSelection: true,
    }),
    get: vi.fn(async (id: string) =>
      workspaces.find((w) => w.workspaceId === id),
    ),
    createEmpty: vi.fn(),
    createSession,
    getSessionOptions,
  },
} as unknown as ManagedAgentProvider;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  sessionStorage.clear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

async function render(workspaceId: string, workspaceRevision = 0) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WorkspaceBindingCreator
          provider={baseProvider}
          clientId="client"
          workspaceId={workspaceId}
          workspaceRevision={workspaceRevision}
          onCreated={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
}

it('does not submit a local Plan or Full Access selection on a new Worker', async () => {
  await render('local');
  await act(async () => {
    editor.props.onTogglePlan!();
    editor.props.onSelectMode!('yolo');
  });
  expect(editor.props.planMode).toBe(true);
  await render(worker);
  const commit = vi.fn();
  await act(async () => {
    editor.props.onSubmit('keep draft', undefined, undefined, commit);
  });
  expect(createSession).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
  expect(getSessionOptions).toHaveBeenLastCalledWith(
    'qwen-code',
    expect.objectContaining({
      workspaceId: worker,
    }),
  );
  expect(editor.props.availableModes).toEqual(
    restricted.availableApprovalModes,
  );
  expect(editor.props.onTogglePlan).toBeUndefined();
  expect(editor.props.attachmentsEnabled).toBe(false);
  expect(container.textContent).toContain('Plan');
  await act(async () => editor.props.onSelectMode!('auto-edit'));
  await act(async () => {
    editor.props.onSubmit('keep draft');
  });
  expect(createSession).toHaveBeenCalledOnce();
  expect(createSession).toHaveBeenCalledWith(
    expect.objectContaining({
      workspaceId: worker,
      approvalMode: 'auto-edit',
      text: 'keep draft',
    }),
    expect.any(Object),
  );
  expect(createSession.mock.calls[0]![0]).not.toHaveProperty('planMode');
});

it('ignores late options and blocks stale callbacks while a new target loads', async () => {
  await render(worker);
  const stale = editor.props.onSubmit;
  const delayed = Promise.withResolvers<ManagedSessionOptions>();
  getSessionOptions.mockReturnValueOnce(delayed.promise);
  await render('other');
  expect(editor.props.availableModes).toBeUndefined();
  expect(editor.props.disabled).toBe(true);
  expect(editor.props.workspaceSelectionDisabled).toBe(false);
  await act(async () => {
    stale('old target');
    editor.props.onSubmit('still loading');
  });
  expect(createSession).not.toHaveBeenCalled();
  await render(worker);
  expect(getSessionOptions.mock.calls.at(-2)?.[1].signal?.aborted).toBe(true);
  await act(async () => delayed.resolve(local));
  expect(editor.props.availableModes).toEqual(
    restricted.availableApprovalModes,
  );
  await act(async () => {
    editor.props.onSubmit('new target');
  });
  expect(createSession.mock.calls[0]![0]).toMatchObject({
    workspaceId: worker,
    approvalMode: 'default',
  });
});

it('does not silently drop Plan when the options capability disappears', async () => {
  await render('local');
  await act(async () => editor.props.onTogglePlan!());
  vi.mocked(baseProvider.workspaceBinding!.list).mockResolvedValueOnce({
    data: workspaces,
    defaultWorkspace: workspaces[0],
    supported: true,
    supportsApprovalModeSelection: false,
  });
  await render('local', 1);
  await act(async () => {
    editor.props.onSubmit('review');
  });
  expect(createSession).not.toHaveBeenCalled();
  await act(async () =>
    [...container.querySelectorAll('button')]
      .find((button) => button.textContent === 'Use Default')!
      .click(),
  );
  await act(async () => {
    editor.props.onSubmit('review', undefined, [
      { name: 'note.txt', text: 'keep', media_type: 'text/plain' },
    ]);
  });
  expect(createSession).not.toHaveBeenCalled();
  await act(async () => {
    editor.props.onSubmit('review');
  });
  expect(createSession).toHaveBeenCalledOnce();
});

it('rechecks a revoked Plan choice on workspace refresh', async () => {
  await render('local');
  await act(async () => editor.props.onTogglePlan!());
  getSessionOptions.mockResolvedValueOnce(restricted);
  await render('local', 1);
  expect(editor.props.submitDisabled).toBe(true);
  await act(async () => {
    editor.props.onSubmit('review');
  });
  expect(createSession).not.toHaveBeenCalled();
});

it('requires a new choice even if both targets offer Full Access', async () => {
  await render('local');
  await act(async () => editor.props.onSelectMode!('yolo'));
  await render('other');
  expect(editor.props.currentMode).toBe('default');
  expect(editor.props.submitDisabled).toBe(true);
  await act(async () => {
    editor.props.onSubmit('review');
  });
  expect(createSession).not.toHaveBeenCalled();
  await act(async () => editor.props.onSelectMode!('yolo'));
  await act(async () => {
    editor.props.onSubmit('review');
  });
  expect(createSession.mock.calls[0]![0]).toMatchObject({
    workspaceId: 'other',
    approvalMode: 'yolo',
  });
});

it('preserves Plan while a target fails to load and requires confirmation on retry', async () => {
  await render('local');
  await act(async () => editor.props.onTogglePlan!());
  getSessionOptions.mockRejectedValueOnce(new Error('Unavailable'));
  await render(worker);
  expect(container.textContent).toContain('Unavailable');
  expect(editor.props.disabled).toBe(true);
  expect(editor.props.workspaceSelectionDisabled).toBe(false);
  await act(async () => {
    editor.props.onSubmit('keep');
  });
  expect(createSession).not.toHaveBeenCalled();
  const click = (label: string) =>
    act(async () =>
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === label)!
        .click(),
    );
  await click('Refresh');
  expect(editor.props.submitDisabled).toBe(true);
  expect(container.textContent).toContain('Plan');
  await click('Use Ask Approval');
  expect(editor.props.submitDisabled).toBe(false);
  await act(async () => {
    editor.props.onSubmit('keep');
  });
  expect(createSession).toHaveBeenCalledOnce();
  expect(createSession.mock.calls[0]![0]).not.toHaveProperty('planMode');
});

it('does not send non-text input or consume a draft and permits a qualified Worker profile', async () => {
  getSessionOptions.mockResolvedValueOnce(restricted);
  await render('other');
  const files = [{ name: 'note.txt', text: 'keep', media_type: 'text/plain' }];
  const commit = vi.fn();
  await act(async () => {
    editor.props.onSubmit('review', undefined, files, commit);
  });
  expect(container.textContent).toContain('text only');
  expect(createSession).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
  getSessionOptions.mockResolvedValueOnce(local);
  await render(worker);
  expect(editor.props.attachmentsEnabled).toBe(true);
  await act(async () => editor.props.onTogglePlan!());
  await act(async () => {
    editor.props.onSubmit('review', undefined, files, commit);
  });
  expect(createSession.mock.calls[0]![0]).toMatchObject({
    workspaceId: worker,
    planMode: true,
    input: [
      { type: 'input_text', text: 'review' },
      { type: 'input_file', text: 'keep' },
    ],
  });
});

it('disables send when no workspace is ready to host a session', async () => {
  // No defaultWorkspace pre-selects anything, and the requested id is not in
  // the list, so `selected` falls back to '' and matches no ready item.
  const noDefault = {
    ...baseProvider,
    workspaceBinding: {
      ...baseProvider.workspaceBinding!,
      list: vi.fn().mockResolvedValue({
        data: workspaces,
        defaultWorkspace: undefined,
        supported: true,
        supportsApprovalModeSelection: true,
      }),
    },
  } as unknown as ManagedAgentProvider;
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WorkspaceBindingCreator
          provider={noDefault}
          clientId="client"
          workspaceId="missing"
          workspaceRevision={0}
          onCreated={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
  expect(editor.props.submitDisabled).toBe(true);
  await act(async () => {
    editor.props.onSubmit('review');
  });
  expect(createSession).not.toHaveBeenCalled();
});
