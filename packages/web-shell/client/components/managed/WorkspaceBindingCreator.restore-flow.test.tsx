// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellCustomizationProvider } from '../../customization';
import type { EditorHandle } from '../../hooks/useComposerCore';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
} from './managed-agent-provider';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';

const editorMocks = vi.hoisted(() => ({
  props: undefined as
    | ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>
    | undefined,
  clear: vi.fn(),
  setText: vi.fn(),
  getText: vi.fn(() => ''),
}));

vi.mock('../ChatEditor', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    ChatEditor: forwardRef<
      EditorHandle,
      ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>
    >((props, ref) => {
      editorMocks.props = props;
      useImperativeHandle(ref, () => editorMocks as unknown as EditorHandle);
      return <div data-testid="shared-editor" />;
    }),
  };
});

const workspace = {
  workspaceId: 'ws-a',
  displayName: 'A',
  state: 'active',
  canCreateSession: true,
  defaultCwdRelative: '.',
};

const restoredWorkspace: ManagedAgentWorkspace = {
  workspaceId: 'ws-old',
  displayName: 'Old',
  state: 'active',
  canCreateSession: true,
  defaultCwdRelative: 'src',
};

describe('WorkspaceBindingCreator restore and fallback flows', () => {
  let container: HTMLDivElement;
  let root: Root;
  let provider: ManagedAgentProvider;
  const list = vi.fn();
  const get = vi.fn();
  const createWorkspace = vi.fn();
  const onSelectWorkspace = vi.fn();
  const onWorkspaceCreated = vi.fn();
  const onWorkspaceCreationOpenChange = vi.fn();

  async function flush() {
    for (let index = 0; index < 8; index++) await Promise.resolve();
  }

  async function render(
    extra: Partial<ComponentProps<typeof WorkspaceBindingCreator>> = {},
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <WorkspaceBindingCreator
              provider={provider}
              clientId="client-a"
              onCreated={vi.fn()}
              onAbandoned={vi.fn()}
              onSelectWorkspace={onSelectWorkspace}
              onWorkspaceCreated={onWorkspaceCreated}
              onWorkspaceCreationOpenChange={onWorkspaceCreationOpenChange}
              interactive
              {...extra}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
      await flush();
    });
    await act(flush);
  }

  async function clickButton(text: string) {
    const button = Array.from(document.querySelectorAll('button')).find(
      (el) => el.textContent === text,
    );
    expect(button).toBeDefined();
    await act(async () => {
      button!.click();
      await flush();
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    editorMocks.props = undefined;
    editorMocks.getText.mockReturnValue('');
    sessionStorage.clear();
    list.mockResolvedValue({
      data: [workspace],
      defaultWorkspace: workspace,
      supported: true,
      canCreateWorkspace: true,
      canImportLocalDirectory: true,
      canRestoreWorkspace: true,
    });
    get.mockImplementation(async (id: string) =>
      id === restoredWorkspace.workspaceId ? restoredWorkspace : workspace,
    );
    provider = {
      storageKey: 'restore-flow:provider',
      canCancel: false,
      workspaceBinding: {
        agentId: 'agent-a',
        list,
        get,
        createWorkspace,
        createEmpty: vi.fn(),
        createSession: vi.fn(),
        directories: vi.fn().mockResolvedValue({
          root: '/Users/local',
          cwdRelative: '.',
          directories: [],
          truncated: false,
        }),
        listRemovedWorkspaces: vi.fn().mockResolvedValue({
          data: [{ workspaceId: 'ws-old', displayName: 'Old' }],
        }),
        restoreWorkspace: vi.fn().mockResolvedValue(restoredWorkspace),
      },
      listSessions: vi.fn(),
      getSession: vi.fn(),
      getTranscript: vi.fn(),
      createSession: vi.fn(),
      submitPrompt: vi.fn(),
      cancel: vi.fn(),
      queryCancelOperation: vi.fn(),
      async *subscribeEvents() {
        yield* [];
      },
    } as unknown as ManagedAgentProvider;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('binds the restored directory workspace through finishBinding and closes the directory picker', async () => {
    await render();
    const items = editorMocks.props?.workspaceMenuItems ?? [];
    const chooseDirectory = items.find(
      (item) => 'key' in item && item.key === 'choose-directory',
    );
    expect(chooseDirectory && 'onSelect' in chooseDirectory).toBe(true);
    await act(async () => {
      if (chooseDirectory && 'onSelect' in chooseDirectory) {
        chooseDirectory.onSelect();
      }
      await flush();
    });
    await act(async () => {
      const input = document.querySelector<HTMLInputElement>(
        '#add-workspace-path',
      )!;
      expect(input).not.toBeNull();
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, '/Users/local/project');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await flush();
    });
    await act(async () => {
      document
        .querySelector('[role="dialog"] form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await flush();
    });
    expect(document.body.textContent).toContain('Old · ws-old');

    await clickButton('Restore workspace');

    expect(provider.workspaceBinding!.restoreWorkspace).toHaveBeenCalledWith(
      { workspaceId: 'ws-old', localPath: '/Users/local/project' },
      expect.anything(),
    );
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(editorMocks.props?.selectedWorkspaceCwd).toBe('ws-old');
    expect(onSelectWorkspace).toHaveBeenCalledWith('ws-old');
    expect(onWorkspaceCreated).toHaveBeenCalledWith('ws-old');
    expect(onWorkspaceCreationOpenChange).toHaveBeenLastCalledWith(false);
    expect(document.querySelector('#add-workspace-path')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('creates the requested child directory after restoring its removed storage owner', async () => {
    const parent = {
      workspaceId: 'ws-parent',
      displayName: 'Parent',
      state: 'active',
      canCreateSession: true,
      defaultCwdRelative: '.',
    };
    const child = {
      ...workspace,
      workspaceId: 'ws-child',
      displayName: 'Child',
    };
    provider.workspaceBinding!.listRemovedWorkspaces = vi
      .fn()
      .mockImplementation(async (query: { localPath?: string }) =>
        query.localPath ? { data: [] } : { data: [parent] },
      );
    provider.workspaceBinding!.restoreWorkspace = vi
      .fn()
      .mockResolvedValue(parent);
    createWorkspace
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(
          409,
          'workspace_storage_removed',
          'Storage owned by removed workspace',
          undefined,
          undefined,
          parent.workspaceId,
        ),
      )
      .mockResolvedValueOnce(child);
    get.mockImplementation(async (id: string) => {
      if (id === child.workspaceId) return child;
      if (id === parent.workspaceId) return parent;
      return workspace;
    });

    await render();
    const items = editorMocks.props?.workspaceMenuItems ?? [];
    const chooseDirectory = items.find(
      (item) => 'key' in item && item.key === 'choose-directory',
    );
    await act(async () => {
      if (chooseDirectory && 'onSelect' in chooseDirectory) {
        chooseDirectory.onSelect();
      }
      await flush();
    });
    await act(async () => {
      const input = document.querySelector<HTMLInputElement>(
        '#add-workspace-path',
      )!;
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, '/Users/local/child');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await flush();
    });
    await act(async () => {
      document
        .querySelector('[role="dialog"] form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      await flush();
    });
    expect(document.body.textContent).toContain(
      'Restore this workspace with its original ID',
    );

    await clickButton('Restore workspace');
    await act(flush);

    expect(provider.workspaceBinding!.restoreWorkspace).toHaveBeenCalledWith(
      { workspaceId: 'ws-parent' },
      expect.anything(),
    );
    expect(createWorkspace).toHaveBeenCalledTimes(2);
    expect(createWorkspace.mock.calls[1][0]).toMatchObject({
      localPath: '/Users/local/child',
    });
    expect(onSelectWorkspace).toHaveBeenCalledWith('ws-child');
    expect(onWorkspaceCreated).toHaveBeenCalledWith('ws-child');
    expect(onSelectWorkspace).not.toHaveBeenCalledWith('ws-parent');
    expect(onWorkspaceCreated).not.toHaveBeenCalledWith('ws-parent');
    expect(document.querySelector('#add-workspace-path')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('refreshes a removed selection with a fallback notice without remounting the composer', async () => {
    const remote = {
      ...workspace,
      workspaceId: 'ws-remote',
      displayName: 'Remote',
    };
    const createSession = provider.workspaceBinding!.createSession!;
    sessionStorage.setItem(
      `qwen-managed-workspace-selection:${provider.storageKey}`,
      'ws-remote',
    );
    list.mockResolvedValue({
      data: [workspace, remote],
      defaultWorkspace: workspace,
      supported: true,
      canCreateWorkspace: true,
    });
    get.mockImplementation(async (id: string) =>
      id === 'ws-remote' ? remote : workspace,
    );
    await render();
    expect(editorMocks.props?.selectedWorkspaceCwd).toBe('ws-remote');
    const editor = container.querySelector('[data-testid="shared-editor"]');
    expect(editor).not.toBeNull();
    get.mockRejectedValueOnce(
      new JavaManagedAgentHttpError(404, 'workspace_not_found', 'Not found'),
    );
    await render({ workspaceRevision: 1 });
    expect(editorMocks.props?.selectedWorkspaceCwd).toBe('ws-a');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'ws-remote',
    );
    expect(container.querySelector('[data-testid="shared-editor"]')).toBe(
      editor,
    );
    expect(createSession).not.toHaveBeenCalled();
  });

  it('does not show a fallback notice when the removed selection already is the default workspace', async () => {
    sessionStorage.setItem(
      `qwen-managed-workspace-selection:${provider.storageKey}`,
      'ws-a',
    );
    get.mockRejectedValueOnce(
      new JavaManagedAgentHttpError(404, 'workspace_not_found', 'Not found'),
    );
    await render();
    expect(get).toHaveBeenCalledWith('ws-a', expect.anything());
    expect(editorMocks.props?.selectedWorkspaceCwd).toBe('');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
