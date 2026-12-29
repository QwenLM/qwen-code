// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { EditorHandle } from '../../hooks/useComposerCore';
import { I18nProvider } from '../../i18n';
import { WebShellCustomizationProvider } from '../../customization';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';
import {
  WorkerGatewayClientError,
  type DirectoryListResult,
  type WorkerGatewayNode,
} from './compute-nodes/worker-gateway-client';

const editorPropsRef = vi.hoisted(() => ({
  current: undefined as
    | ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>
    | undefined,
}));

vi.mock('../ChatEditor', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  const { WorkspaceSelector } = await import('../WorkspaceSelector');
  return {
    ChatEditor: forwardRef<
      EditorHandle,
      ComponentProps<(typeof import('../ChatEditor'))['ChatEditor']>
    >((props, ref) => {
      editorPropsRef.current = props;
      useImperativeHandle(
        ref,
        () =>
          ({
            clear: vi.fn(),
            setText: vi.fn(),
            getText: () => '',
          }) as unknown as EditorHandle,
      );
      return (
        <div data-testid="shared-editor">
          <WorkspaceSelector
            workspaces={props.workspaces ?? []}
            selectedWorkspaceCwd={props.selectedWorkspaceCwd}
            alwaysVisible={props.workspaceSelectorAlwaysVisible}
            disabled={props.workspaceSelectionDisabled}
            busy={props.workspaceMutationBusy}
            scratchSupported={props.scratchWorkspaceSupported ?? false}
            existingFolderSupported={
              props.existingFolderWorkspaceSupported ?? false
            }
            onSelectWorkspace={props.onSelectWorkspace ?? (() => {})}
            onCreateScratch={props.onCreateScratchWorkspace ?? (() => {})}
            onOpenExistingFolder={props.onOpenExistingWorkspace ?? (() => {})}
            menuItems={props.workspaceMenuItems}
          />
        </div>
      );
    }),
  };
});

function makeNode(
  overrides: Partial<WorkerGatewayNode> = {},
): WorkerGatewayNode {
  return {
    nodeId: 'pwn_mac_1',
    displayName: 'mac-office',
    status: 'ACTIVE',
    onlineState: 'ONLINE',
    online: true,
    tokenGeneration: 1,
    protocolVersion: 1,
    clientVersion: '0.32.0',
    platform: 'darwin',
    capabilities: ['files/1', 'files/list-dir/1'],
    allowedRoots: ['/Users/alice/Work', '/Users/alice/git'],
    lastHeartbeatAt: 1700000000000,
    revokedAt: null,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('WorkspaceBindingCreator personal worker directory browser', () => {
  let container: HTMLDivElement;
  let root: Root;
  let onCreated: ReturnType<typeof vi.fn>;
  let onSelectWorkspace: ReturnType<typeof vi.fn>;
  let onWorkspaceCreated: ReturnType<typeof vi.fn>;
  let provider: ManagedAgentProvider;

  async function flush() {
    for (let index = 0; index < 8; index++) await Promise.resolve();
  }

  async function renderDialog() {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <WorkspaceBindingCreator
              provider={provider}
              clientId="client-a"
              workspaceCreationOpen
              onCreated={onCreated}
              onSelectWorkspace={onSelectWorkspace}
              onWorkspaceCreated={onWorkspaceCreated}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
      await flush();
    });
    await act(flush);
  }

  async function selectLocation(labelFragment: string) {
    const remoteRadio = document.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-target-remote-worker"]',
    );
    expect(remoteRadio).not.toBeNull();
    await act(async () => {
      if (remoteRadio!.getAttribute('aria-checked') !== 'true') {
        remoteRadio!.click();
      }
      await flush();
    });
    await act(flush);
    const option = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[data-testid="workspace-remote-node-option"]',
      ),
    ].find((item) => item.textContent?.includes(labelFragment));
    expect(option).toBeDefined();
    if (option && !option.disabled) {
      await act(async () => {
        option.click();
        await flush();
      });
      await act(flush);
    }
  }

  async function clickButton(label: string) {
    const button = [...document.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === label,
    );
    expect(button).toBeDefined();
    await act(async () => {
      button!.click();
      await flush();
    });
    await act(flush);
  }

  async function setInputValue(id: string, value: string) {
    const input = document.querySelector<HTMLInputElement>(`#${id}`);
    expect(input).not.toBeNull();
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    );
    await act(async () => {
      descriptor?.set?.call(input, value);
      input!.dispatchEvent(new Event('input', { bubbles: true }));
      input!.dispatchEvent(new Event('change', { bubbles: true }));
      await flush();
    });
  }

  beforeEach(() => {
    sessionStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    onCreated = vi.fn();
    onSelectWorkspace = vi.fn();
    onWorkspaceCreated = vi.fn();
    provider = {
      storageKey: 'managed-personal-worker-test',
      listSessions: vi.fn().mockResolvedValue({ sessions: [] }),
      getSession: vi.fn(),
      workspaceBinding: {
        agentId: 'qwen-code',
        list: vi.fn().mockResolvedValue({
          data: [
            {
              workspaceId: 'ws-local',
              displayName: 'Local',
              state: 'active',
              canCreateSession: true,
            },
          ],
          defaultWorkspace: {
            workspaceId: 'ws-local',
            displayName: 'Local',
            state: 'active',
            canCreateSession: true,
          },
          supported: true,
          canCreateWorkspace: true,
          canImportLocalDirectory: true,
        }),
        get: vi.fn().mockResolvedValue({
          workspaceId: 'pw_remote_1',
          displayName: 'app-repo',
          state: 'active',
          canCreateSession: true,
          defaultCwdRelative: '.',
        }),
        createWorkspace: vi.fn(),
        directories: vi.fn(),
        createEmpty: vi.fn(),
        createSession: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    sessionStorage.clear();
  });

  it('hides the location selector when Personal Workers are unsupported', async () => {
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes: vi.fn().mockResolvedValue({ supported: false, nodes: [] }),
        listDirectory: vi.fn(),
        probeDirectory: vi.fn(async (_nodeId: string, path: string) => ({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: path,
        })),
        createWorkspace: vi.fn(),
      },
    };
    await renderDialog();
    expect(
      document.querySelector('[data-testid="workspace-execution-target"]'),
    ).toBeNull();
    expect(
      document.querySelector(
        '[data-testid="managed-workspace-location-select"]',
      ),
    ).toBeNull();
    expect(
      document.querySelector('#managed-new-workspace-name'),
    ).not.toBeNull();
  });

  it('browses a remote Personal Worker root, descends into a child directory, creates and reads back the workspace', async () => {
    const listDirectory = vi.fn(async (_nodeId: string, path: string) => {
      if (path === '/Users/alice/Work') {
        return {
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/Users/alice/Work',
          directories: [
            { name: 'app-repo', canonicalPath: '/Users/alice/Work/app-repo' },
          ],
          truncated: false,
        };
      }
      return {
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: '/Users/alice/Work/app-repo',
        directories: [],
        truncated: false,
      };
    });
    const createPersonalWorkspace = vi.fn().mockResolvedValue({
      workspaceId: 'pw_remote_1',
      nodeId: 'pwn_mac_1',
      canonicalRoot: '/Users/alice/Work/app-repo',
      virtualMountRoot: '/personal/pw_remote_1',
      aliasPath: '/personal/pw_remote_1',
      displayName: 'app-repo',
      isolationClass: 'session',
    });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes: vi
          .fn()
          .mockResolvedValue({ supported: true, nodes: [makeNode()] }),
        listDirectory,
        probeDirectory: vi.fn(async (_nodeId: string, path: string) => ({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: path,
        })),
        createWorkspace: createPersonalWorkspace,
      },
    };

    await renderDialog();
    await selectLocation('mac-office');
    expect(listDirectory).toHaveBeenCalledWith(
      'pwn_mac_1',
      '/Users/alice/Work',
      expect.objectContaining({ clientId: 'client-a' }),
    );

    await clickButton('app-repo');
    expect(listDirectory).toHaveBeenLastCalledWith(
      'pwn_mac_1',
      '/Users/alice/Work/app-repo',
      expect.objectContaining({ clientId: 'client-a' }),
    );
    const pathInput = document.querySelector<HTMLInputElement>(
      '#managed-personal-worker-path',
    );
    expect(pathInput?.value).toBe('/Users/alice/Work/app-repo');
    const summary = document.querySelector(
      '[data-testid="workspace-create-summary"]',
    );
    expect(summary?.textContent).toContain(
      'mac-office: /Users/alice/Work/app-repo (session)',
    );
    await clickButton('workspace');
    expect(
      document.querySelector('#managed-worker-isolation-hint')?.textContent,
    ).toContain('file operations only');
    expect(summary?.textContent).toContain('(workspace)');
    await clickButton('session');

    await clickButton('Create workspace');
    expect(createPersonalWorkspace).toHaveBeenCalledWith(
      {
        nodeId: 'pwn_mac_1',
        path: '/Users/alice/Work/app-repo',
        displayName: 'app-repo',
        isolationClass: 'session',
      },
      expect.objectContaining({
        clientId: 'client-a',
        idempotencyKey: expect.any(String),
      }),
    );
    expect(provider.workspaceBinding!.get).toHaveBeenCalledWith(
      'pw_remote_1',
      expect.objectContaining({ clientId: 'client-a' }),
    );
    expect(onSelectWorkspace).toHaveBeenCalledWith('pw_remote_1');
    expect(onWorkspaceCreated).toHaveBeenCalledWith('pw_remote_1');
  });

  it('ignores stale directory listings when switching roots or nodes', async () => {
    const first = deferred<DirectoryListResult>();
    const second = deferred<DirectoryListResult>();
    const listDirectory = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes: vi
          .fn()
          .mockResolvedValue({ supported: true, nodes: [makeNode()] }),
        listDirectory,
        probeDirectory: vi.fn(async (_nodeId: string, path: string) => ({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: path,
        })),
        createWorkspace: vi.fn(),
      },
    };

    await renderDialog();
    await selectLocation('mac-office');
    await clickButton('/Users/alice/git');

    await act(async () => {
      second.resolve({
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: '/Users/alice/git',
        directories: [
          { name: 'fresh-repo', canonicalPath: '/Users/alice/git/fresh-repo' },
        ],
        truncated: false,
      });
      await flush();
    });
    await act(async () => {
      first.resolve({
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: '/Users/alice/Work',
        directories: [
          { name: 'stale-repo', canonicalPath: '/Users/alice/Work/stale-repo' },
        ],
        truncated: false,
      });
      await flush();
    });

    expect(document.body.textContent).toContain('fresh-repo');
    expect(document.body.textContent).not.toContain('stale-repo');
  });

  it('falls back cleanly to manual path entry and probe when listDirectory is unsupported', async () => {
    const probeDirectory = vi.fn().mockResolvedValue({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: '/Users/alice/Work/legacy-app',
    });
    const createPersonalWorkspace = vi.fn().mockResolvedValue({
      workspaceId: 'pw_remote_1',
      nodeId: 'pwn_mac_1',
      canonicalRoot: '/Users/alice/Work/legacy-app',
      virtualMountRoot: '/personal/pw_remote_1',
      aliasPath: '/personal/pw_remote_1',
      displayName: 'legacy-app',
      isolationClass: 'session',
    });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes: vi
          .fn()
          .mockResolvedValue({ supported: true, nodes: [makeNode()] }),
        listDirectory: vi
          .fn()
          .mockRejectedValue(
            new WorkerGatewayClientError(
              501,
              'personal_worker_unsupported',
              'Unsupported',
            ),
          ),
        probeDirectory,
        createWorkspace: createPersonalWorkspace,
      },
    };

    await renderDialog();
    await selectLocation('mac-office');
    expect(
      document.querySelector('[data-testid="remote-directory-unsupported"]'),
    ).not.toBeNull();

    const rootShortcut = document.querySelector('button[aria-pressed="true"]');
    expect(rootShortcut?.textContent).toBe('/Users/alice/Work');
    await setInputValue('managed-personal-worker-path', '');
    expect(
      document.querySelector('[data-testid="workspace-create-summary"]'),
    ).toBeNull();
    await setInputValue(
      'managed-personal-worker-path',
      '/Users/alice/Work/legacy-app',
    );
    expect(rootShortcut?.getAttribute('aria-pressed')).toBe('false');
    expect(
      document.querySelector('[data-testid="workspace-create-summary"]')
        ?.textContent,
    ).toContain('/Users/alice/Work/legacy-app');
    await clickButton('Probe directory');
    expect(probeDirectory).toHaveBeenCalledWith(
      'pwn_mac_1',
      '/Users/alice/Work/legacy-app',
      expect.objectContaining({
        clientId: 'client-a',
        signal: expect.any(AbortSignal),
      }),
    );
    expect(
      document.querySelector('[data-testid="remote-directory-probe-result"]')
        ?.textContent,
    ).toContain('/Users/alice/Work/legacy-app');

    await clickButton('Create workspace');
    expect(createPersonalWorkspace).toHaveBeenCalledTimes(1);
    expect(onWorkspaceCreated).toHaveBeenCalledWith('pw_remote_1');
  });

  it('reuses the same idempotency key after an ambiguous network failure and requires active Java read-back', async () => {
    const createPersonalWorkspace = vi
      .fn()
      .mockRejectedValueOnce(
        new WorkerGatewayClientError(0, 'network_error', 'Socket closed'),
      )
      .mockResolvedValue({
        workspaceId: 'pw_remote_1',
        nodeId: 'pwn_mac_1',
        canonicalRoot: '/Users/alice/Work',
        virtualMountRoot: '/personal/pw_remote_1',
        aliasPath: '/personal/pw_remote_1',
        displayName: 'Work',
        isolationClass: 'session',
      });
    const getWorkspace = vi
      .fn()
      .mockResolvedValueOnce({
        workspaceId: 'pw_remote_1',
        displayName: 'Work',
        state: 'provisioning',
        canCreateSession: false,
      })
      .mockResolvedValueOnce({
        workspaceId: 'pw_remote_1',
        displayName: 'Work',
        state: 'active',
        canCreateSession: true,
        defaultCwdRelative: '.',
      });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      get: getWorkspace,
      personalWorker: {
        listNodes: vi
          .fn()
          .mockResolvedValue({ supported: true, nodes: [makeNode()] }),
        listDirectory: vi.fn().mockResolvedValue({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/Users/alice/Work',
          directories: [],
          truncated: false,
        }),
        probeDirectory: vi.fn(async (_nodeId: string, path: string) => ({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: path,
        })),
        createWorkspace: createPersonalWorkspace,
      },
    };

    await renderDialog();
    await selectLocation('mac-office');
    await clickButton('Create workspace');

    expect(createPersonalWorkspace).toHaveBeenCalledTimes(1);
    const firstKey = createPersonalWorkspace.mock.calls[0]![1].idempotencyKey;
    expect(onWorkspaceCreated).not.toHaveBeenCalled();

    await clickButton('Retry the same request');
    expect(createPersonalWorkspace).toHaveBeenCalledTimes(2);
    expect(createPersonalWorkspace.mock.calls[1]![1].idempotencyKey).toBe(
      firstKey,
    );
    expect(getWorkspace).toHaveBeenCalledTimes(1);
    expect(onWorkspaceCreated).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'not yet ready',
    );

    await clickButton('Retry the same request');
    expect(createPersonalWorkspace).toHaveBeenCalledTimes(3);
    expect(createPersonalWorkspace.mock.calls[2]![1].idempotencyKey).toBe(
      firstKey,
    );
    expect(getWorkspace).toHaveBeenCalledTimes(2);
    expect(onWorkspaceCreated).toHaveBeenCalledWith('pw_remote_1');
  });

  it('blocks creating a workspace on an offline node', async () => {
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes: vi.fn().mockResolvedValue({
          supported: true,
          nodes: [makeNode({ online: false, onlineState: 'OFFLINE' })],
        }),
        listDirectory: vi.fn(),
        probeDirectory: vi.fn(async (_nodeId: string, path: string) => ({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: path,
        })),
        createWorkspace: vi.fn(),
      },
    };

    await renderDialog();
    await selectLocation('mac-office');
    const offlineOption = document.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-remote-node-option"][data-node-state="OFFLINE"]',
    );
    expect(offlineOption).not.toBeNull();
    expect(offlineOption?.disabled).toBe(true);
    expect(
      document.querySelector(
        '[data-testid="workspace-remote-no-online-nodes"]',
      ),
    ).not.toBeNull();
    const submit = [...document.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === 'Create workspace',
    );
    expect(submit?.disabled).toBe(true);
    expect(
      document.querySelector('[data-testid="workspace-create-summary"]'),
    ).toBeNull();
    expect(
      provider.workspaceBinding!.personalWorker!.createWorkspace,
    ).not.toHaveBeenCalled();
  });

  it('keeps the probe banner visible when probing normalizes a non-canonical path', async () => {
    const probeDirectory = vi.fn().mockResolvedValue({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: '/Users/alice/Work/legacy-app',
    });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes: vi
          .fn()
          .mockResolvedValue({ supported: true, nodes: [makeNode()] }),
        listDirectory: vi.fn().mockResolvedValue({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/Users/alice/Work',
          directories: [],
          truncated: false,
        }),
        probeDirectory,
        createWorkspace: vi.fn(),
      },
    };

    await renderDialog();
    await selectLocation('mac-office');
    await setInputValue(
      'managed-personal-worker-path',
      '/Users/alice/Work/legacy-app/',
    );
    await clickButton('Probe directory');

    expect(
      document.querySelector<HTMLInputElement>('#managed-personal-worker-path')
        ?.value,
    ).toBe('/Users/alice/Work/legacy-app');
    expect(
      document.querySelector('[data-testid="remote-directory-probe-result"]')
        ?.textContent,
    ).toContain('/Users/alice/Work/legacy-app');

    await setInputValue('managed-personal-worker-path', 'a'.repeat(1025));
    const submitButton = [...document.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === 'Create workspace',
    );
    expect(submitButton?.disabled).toBe(true);
  });

  it('does not overwrite a manually edited path when an earlier listing resolves, surfaces 404 personal_worker_not_found, and clears truncated on error', async () => {
    const second = deferred<DirectoryListResult>();
    const listDirectory = vi
      .fn()
      .mockResolvedValueOnce({
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: '/Users/alice/Work',
        directories: [
          { name: 'current', canonicalPath: '/Users/alice/Work/release-2' },
          { name: 'release-2', canonicalPath: '/Users/alice/Work/release-2' },
        ],
        truncated: true,
      })
      .mockImplementationOnce(() => second.promise)
      .mockRejectedValueOnce(
        new WorkerGatewayClientError(
          404,
          'personal_worker_not_found',
          'Personal worker device was not found.',
        ),
      );
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    try {
      provider.workspaceBinding = {
        ...provider.workspaceBinding!,
        personalWorker: {
          listNodes: vi
            .fn()
            .mockResolvedValue({ supported: true, nodes: [makeNode()] }),
          listDirectory,
          probeDirectory: vi.fn(async (_nodeId: string, path: string) => ({
            exists: true,
            isDirectory: true,
            allowed: true,
            canonicalPath: path,
          })),
          createWorkspace: vi.fn(),
        },
      };

      await renderDialog();
      await selectLocation('mac-office');
      expect(consoleError).not.toHaveBeenCalled();

      await clickButton('/Users/alice/git');
      await setInputValue(
        'managed-personal-worker-path',
        '/Users/alice/git/my-project',
      );
      await clickButton('Probe directory');
      expect(
        document.querySelector('[data-testid="remote-directory-probe-result"]')
          ?.textContent,
      ).toContain('/Users/alice/git/my-project');
      expect(
        document.querySelector<HTMLButtonElement>('button[type="submit"]')
          ?.disabled,
      ).toBe(false);
      await act(async () => {
        second.resolve({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/Users/alice/git',
          directories: [],
          truncated: false,
        });
        await flush();
      });
      expect(
        document.querySelector<HTMLInputElement>(
          '#managed-personal-worker-path',
        )?.value,
      ).toBe('/Users/alice/git/my-project');

      await clickButton('/Users/alice/Work');
      expect(
        document.querySelector('[data-testid="remote-directory-unsupported"]'),
      ).toBeNull();
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        'Personal worker device was not found.',
      );
      expect(document.body.textContent).not.toContain(
        'part of the subdirectories',
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it('hides the directory tree when a node has no allowed roots', async () => {
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes: vi.fn().mockResolvedValue({
          supported: true,
          nodes: [makeNode({ allowedRoots: [] })],
        }),
        listDirectory: vi.fn(),
        probeDirectory: vi.fn(async (_nodeId: string, path: string) => ({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: path,
        })),
        createWorkspace: vi.fn(),
      },
    };

    await renderDialog();
    await selectLocation('mac-office');
    expect(document.body.textContent).toContain('no allowed roots');
    expect(
      document.querySelector('[data-testid="remote-directory-tree"]'),
    ).toBeNull();
    expect(document.body.textContent).not.toContain('No subdirectories');
  });

  it('discovers Personal Workers when host creation is disabled, auto-selects the node, and preserves Retry on transient listNodes failure', async () => {
    const createPersonalWorkspace = vi.fn().mockResolvedValue({
      workspaceId: 'pw_remote_1',
      nodeId: 'pwn_mac_1',
      canonicalRoot: '/Users/alice/Work',
      virtualMountRoot: '/personal/pw_remote_1',
      aliasPath: '/personal/pw_remote_1',
      displayName: 'Work',
      isolationClass: 'session',
    });
    const listNodes = vi
      .fn()
      .mockResolvedValue({ supported: true, nodes: [makeNode()] });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      list: vi.fn().mockResolvedValue({
        data: [
          {
            workspaceId: 'ws-local',
            displayName: 'Local',
            state: 'active',
            canCreateSession: true,
          },
        ],
        defaultWorkspace: {
          workspaceId: 'ws-local',
          displayName: 'Local',
          state: 'active',
          canCreateSession: true,
        },
        supported: true,
        canCreateWorkspace: false,
        canSelectDirectory: false,
        canImportLocalDirectory: false,
      }),
      personalWorker: {
        listNodes,
        listDirectory: vi.fn().mockResolvedValue({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/Users/alice/Work',
          directories: [],
          truncated: false,
        }),
        probeDirectory: vi.fn(async (_nodeId: string, path: string) => ({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: path,
        })),
        createWorkspace: createPersonalWorkspace,
      },
    };

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <WorkspaceBindingCreator
              provider={provider}
              clientId="client-a"
              onCreated={onCreated}
              onSelectWorkspace={onSelectWorkspace}
              onWorkspaceCreated={onWorkspaceCreated}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
      await flush();
    });
    await act(flush);
    expect(listNodes).toHaveBeenCalledTimes(1);

    await renderDialog();
    expect(
      document.querySelector(
        '[data-testid="personal-worker-directory-browser"]',
      ),
    ).not.toBeNull();
    const submit = [...document.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === 'Create workspace',
    );
    expect(submit?.disabled).toBe(false);

    // Persisted Personal Worker retry stays enabled even if listNodes rejects on reload.
    act(() => root.unmount());
    root = createRoot(container);
    const pendingKey = `qwen-managed-workspace-registration:${provider.storageKey}`;
    sessionStorage.setItem(
      pendingKey,
      JSON.stringify({
        displayName: 'Work',
        idempotencyKey: 'persisted-key-1',
        personalWorkerNodeId: 'pwn_mac_1',
        personalWorkerPath: '/Users/alice/Work',
        personalWorkerIsolationClass: 'session',
      }),
    );
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes: vi.fn().mockRejectedValue(new Error('gateway down')),
        listDirectory: vi.fn(),
        probeDirectory: vi.fn(async (_nodeId: string, path: string) => ({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: path,
        })),
        createWorkspace: createPersonalWorkspace,
      },
    };
    await renderDialog();
    const retry = [...document.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === 'Retry the same request',
    );
    expect(retry?.disabled).toBe(false);
    await clickButton('Retry the same request');
    expect(createPersonalWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: 'pwn_mac_1',
        path: '/Users/alice/Work',
      }),
      expect.objectContaining({ idempotencyKey: 'persisted-key-1' }),
    );
  });

  it('retries a frozen host workspace even after a Personal Worker was selected, clamps long default names, resets default name on 4xx, and discards invalid pending isolationClass', async () => {
    const pendingKey = `qwen-managed-workspace-registration:${provider.storageKey}`;
    sessionStorage.setItem(
      pendingKey,
      JSON.stringify({
        displayName: 'Bad',
        idempotencyKey: 'k-bad',
        personalWorkerIsolationClass: 'invalid',
      }),
    );
    const longDir = 'a'.repeat(140);
    const createPersonalWorkspace = vi
      .fn()
      .mockRejectedValueOnce(
        new WorkerGatewayClientError(
          403,
          'local_policy_denied',
          'Denied by policy',
        ),
      )
      .mockResolvedValueOnce({
        workspaceId: 'pw_remote_1',
        nodeId: 'pwn_mac_1',
        canonicalRoot: `/Users/alice/Work/${longDir}`,
        virtualMountRoot: '/personal/pw_remote_1',
        aliasPath: '/personal/pw_remote_1',
        displayName: 'a'.repeat(128),
        isolationClass: 'session',
      });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes: vi
          .fn()
          .mockResolvedValue({ supported: true, nodes: [makeNode()] }),
        listDirectory: vi.fn().mockResolvedValue({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/Users/alice/Work',
          directories: [],
          truncated: false,
        }),
        probeDirectory: vi.fn(async (_nodeId: string, path: string) => ({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: path,
        })),
        createWorkspace: createPersonalWorkspace,
      },
    };

    await renderDialog();
    // Invalid pending entry was discarded rather than showing Retry.
    expect(document.body.textContent).not.toContain('Retry the same request');

    await selectLocation('mac-office');
    await setInputValue(
      'managed-personal-worker-path',
      '/Users/alice/Work/denied-dir',
    );
    await clickButton('Create workspace');
    expect(createPersonalWorkspace).toHaveBeenCalledTimes(1);
    expect(
      document.querySelector<HTMLInputElement>('#managed-new-workspace-name')
        ?.value,
    ).toBe('');

    await setInputValue(
      'managed-personal-worker-path',
      `/Users/alice/Work/${longDir}`,
    );
    await clickButton('Create workspace');
    expect(createPersonalWorkspace).toHaveBeenLastCalledWith(
      expect.objectContaining({ displayName: 'a'.repeat(128) }),
      expect.any(Object),
    );

    // Select a Personal Worker node, close the dialog, then fail and retry a host local-directory import
    // while workspaceLocation still holds the previously selected Personal Worker node.
    act(() => root.unmount());
    root = createRoot(container);
    const hostCreate = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary upstream 500'))
      .mockResolvedValueOnce({
        workspaceId: 'ws-local-2',
        displayName: 'host-dir',
        state: 'active',
        canCreateSession: true,
        defaultCwdRelative: '.',
      });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      createWorkspace: hostCreate,
      directories: vi.fn().mockResolvedValue({
        root: '/tmp',
        cwdRelative: '.',
        directories: [{ name: 'host-dir', cwdRelative: 'host-dir' }],
        truncated: false,
      }),
    };
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <WorkspaceBindingCreator
              provider={provider}
              clientId="client-a"
              directInput
              workspaceCreationOpen
              onCreated={onCreated}
              onSelectWorkspace={onSelectWorkspace}
              onWorkspaceCreated={onWorkspaceCreated}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
      await flush();
    });
    await act(flush);
    await selectLocation('mac-office');
    await clickButton('Close');

    const chooseMenu = editorPropsRef.current?.workspaceMenuItems?.find(
      (item) => item.key === 'choose-directory',
    );
    expect(chooseMenu).toBeDefined();
    await act(async () => {
      chooseMenu!.onSelect();
      await flush();
    });
    await act(flush);

    const dirInput = document.querySelector<HTMLInputElement>(
      '[role="dialog"] input',
    );
    expect(dirInput).not.toBeNull();
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    );
    await act(async () => {
      descriptor?.set?.call(dirInput, '/tmp/host-dir');
      dirInput!.dispatchEvent(new Event('input', { bubbles: true }));
      dirInput!.dispatchEvent(new Event('change', { bubbles: true }));
      await flush();
    });
    const pickerSubmit = document.querySelector<HTMLButtonElement>(
      '[role="dialog"] button[type="submit"]',
    );
    expect(pickerSubmit).not.toBeNull();
    await act(async () => {
      pickerSubmit!.click();
      await flush();
    });
    await act(flush);

    expect(hostCreate).toHaveBeenCalledTimes(1);
    const hostKey = hostCreate.mock.calls[0]![1].idempotencyKey;
    const localTarget = document.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-target-local"]',
    );
    expect(localTarget?.getAttribute('aria-checked')).toBe('true');
    expect(localTarget?.textContent).toContain('Local');
    expect(
      document.querySelector(
        '[data-testid="managed-workspace-location-select"]',
      ),
    ).toBeNull();

    await clickButton('Retry the same request');
    expect(hostCreate).toHaveBeenCalledTimes(2);
    expect(hostCreate.mock.calls[1]![1].idempotencyKey).toBe(hostKey);
  });

  it('surfaces listNodes failure with a working Retry button and keeps discovery retryable when host creation is disabled', async () => {
    const listNodes = vi
      .fn()
      .mockRejectedValueOnce(
        new WorkerGatewayClientError(
          503,
          'gateway_unavailable',
          'Gateway unavailable',
        ),
      )
      .mockRejectedValueOnce(
        new WorkerGatewayClientError(
          503,
          'gateway_unavailable',
          'Gateway unavailable',
        ),
      )
      .mockResolvedValueOnce({ supported: true, nodes: [makeNode()] });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      list: vi.fn().mockResolvedValue({
        data: [
          {
            workspaceId: 'ws-local',
            displayName: 'Local',
            state: 'active',
            canCreateSession: true,
          },
        ],
        defaultWorkspace: {
          workspaceId: 'ws-local',
          displayName: 'Local',
          state: 'active',
          canCreateSession: true,
        },
        supported: true,
        canCreateWorkspace: false,
        canSelectDirectory: false,
        canImportLocalDirectory: false,
      }),
      personalWorker: {
        listNodes,
        listDirectory: vi.fn().mockResolvedValue({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/Users/alice/Work',
          directories: [],
          truncated: false,
        }),
        probeDirectory: vi.fn(async (_nodeId: string, path: string) => ({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: path,
        })),
        createWorkspace: vi.fn(),
      },
    };

    await renderDialog();
    expect(
      document.querySelector('[data-testid="workspace-execution-target"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="workspace-remote-error-refresh"]'),
    ).not.toBeNull();
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="workspace-remote-error-refresh"]',
        )!
        .click();
      await flush();
    });
    await act(flush);
    expect(listNodes).toHaveBeenCalledTimes(3);
    expect(
      document.querySelector('[data-testid="workspace-execution-target"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="workspace-remote-error-refresh"]'),
    ).toBeNull();
    expect(
      document.querySelector(
        '[data-testid="managed-workspace-location-select"]',
      ),
    ).toBeNull();
  });

  it('clears a failed probe when switching to another worker node', async () => {
    const probeDirectory = vi.fn().mockRejectedValue(new Error('gateway down'));
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes: vi.fn().mockResolvedValue({
          supported: true,
          nodes: [
            makeNode({
              nodeId: 'pwn_alpha',
              displayName: 'alpha',
              allowedRoots: ['/srv/alpha'],
            }),
            makeNode({
              nodeId: 'pwn_beta',
              displayName: 'beta',
              allowedRoots: ['/srv/beta'],
            }),
          ],
        }),
        listDirectory: vi.fn().mockResolvedValue({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/srv/alpha',
          directories: [],
          truncated: false,
        }),
        probeDirectory,
        createWorkspace: vi.fn(),
      },
    };

    await renderDialog();
    await selectLocation('alpha');
    await clickButton('Probe directory');
    const submitButton = () =>
      [...document.querySelectorAll('button')].find(
        (item) => item.textContent?.trim() === 'Create workspace',
      )!;
    expect(submitButton().disabled).toBe(true);

    const betaOption = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[data-testid="workspace-remote-node-option"]',
      ),
    ].find((item) => item.textContent?.includes('beta'))!;
    await act(async () => {
      betaOption.click();
      await flush();
    });
    expect(submitButton().disabled).toBe(false);
  });

  it('keeps creation blocked after a submit-time probe rejection', async () => {
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes: vi
          .fn()
          .mockResolvedValue({ supported: true, nodes: [makeNode()] }),
        listDirectory: vi.fn().mockResolvedValue({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/Users/alice/Work',
          directories: [],
          truncated: false,
        }),
        probeDirectory: vi.fn().mockRejectedValue(new Error('gateway down')),
        createWorkspace: vi.fn(),
      },
    };

    await renderDialog();
    await selectLocation('mac-office');
    await clickButton('Create workspace');
    await flush();
    const submitButton = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((item) => item.textContent?.trim() === 'Create workspace')!;
    expect(submitButton.disabled).toBe(true);
    expect(document.body.textContent).toContain('gateway down');
    expect(
      provider.workspaceBinding!.personalWorker!.createWorkspace,
    ).not.toHaveBeenCalled();
  });

  it('probes an unprobed alias path before creating and submits the canonical remote path', async () => {
    const probeDirectory = vi.fn().mockResolvedValue({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: '/private/var/root/actual ',
    });
    const createPersonalWorkspace = vi.fn().mockResolvedValue({
      workspaceId: 'pw_remote_1',
      nodeId: 'pwn_mac_1',
      canonicalRoot: '/private/var/root/actual',
      virtualMountRoot: '/personal/pw_remote_1',
      aliasPath: '/personal/pw_remote_1',
      displayName: 'actual',
      isolationClass: 'session',
    });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes: vi
          .fn()
          .mockResolvedValue({ supported: true, nodes: [makeNode()] }),
        listDirectory: vi.fn().mockResolvedValue({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/Users/alice/Work',
          directories: [],
          truncated: false,
        }),
        probeDirectory,
        createWorkspace: createPersonalWorkspace,
      },
    };

    await renderDialog();
    await selectLocation('mac-office');
    await setInputValue('managed-personal-worker-path', '/var/root/alias');
    await clickButton('Create workspace');

    expect(createPersonalWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        path: '/private/var/root/actual',
        displayName: 'actual',
      }),
      expect.any(Object),
    );
    expect(onWorkspaceCreated).toHaveBeenCalledWith('pw_remote_1');
  });

  function mockInlineProvider(
    createPersonalWorkspace = vi.fn().mockResolvedValue({
      workspaceId: 'pw_remote_1',
      nodeId: 'pwn_mac_1',
      canonicalRoot: '/Users/alice/Work',
      virtualMountRoot: '/personal/pw_remote_1',
      aliasPath: '/personal/pw_remote_1',
      displayName: 'Work',
      isolationClass: 'workspace',
    }),
  ) {
    const createLocalWorkspace = vi.fn().mockResolvedValue({
      workspaceId: 'ws_local_new',
      displayName: 'local-repo',
      state: 'active',
      canCreateSession: true,
    });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      createWorkspace: createLocalWorkspace,
      personalWorker: {
        listNodes: vi
          .fn()
          .mockResolvedValue({ supported: true, nodes: [makeNode()] }),
        listDirectory: vi.fn(async (_nodeId: string, path: string) => ({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: path,
          directories: [],
          truncated: false,
        })),
        probeDirectory: vi.fn(async (_nodeId: string, path: string) => ({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: path,
        })),
        createWorkspace: createPersonalWorkspace,
      },
    };
    return { createLocalWorkspace, createPersonalWorkspace };
  }

  it('does not probe file references for a selected personal worker workspace', async () => {
    const pwId = `pw_${'a'.repeat(16)}`;
    const local = {
      workspaceId: 'ws-local',
      displayName: 'Local',
      state: 'active',
      canCreateSession: true,
    };
    const remote = {
      workspaceId: pwId,
      displayName: 'Worker project',
      state: 'active',
      canCreateSession: true,
    };
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      list: vi.fn().mockResolvedValue({
        data: [local, remote],
        defaultWorkspace: local,
        supported: true,
        supportsApprovalModeSelection: true,
      }),
      get: vi.fn(async (id: string) => (id === pwId ? remote : local)),
      getSessionOptions: vi.fn().mockResolvedValue({
        approvalMode: 'default',
        availableApprovalModes: ['default'],
        inputAttachments: true,
      }),
    };
    const query = vi.fn().mockResolvedValue({
      scopeRevision: 'r1',
      directory: '.',
      entries: [],
      truncated: false,
    });
    provider.workspaceFiles = {
      query,
      read: vi.fn(),
    } as unknown as ManagedAgentProvider['workspaceFiles'];
    const renderComposer = async (workspaceId: string) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={{}}>
              <WorkspaceBindingCreator
                provider={provider}
                clientId="client-a"
                workspaceId={workspaceId}
                onCreated={onCreated}
              />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
        await flush();
      });
      await act(flush);
    };
    await renderComposer(remote.workspaceId);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(query).not.toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: pwId }),
      expect.anything(),
    );
    expect(editorPropsRef.current?.fileReferenceActions).toBeUndefined();
    await renderComposer(local.workspaceId);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'ws-local' }),
      expect.anything(),
    );
  });

  it('blocks rejected paths until the path changes or a new probe succeeds', async () => {
    const { createPersonalWorkspace } = mockInlineProvider();
    const probe = vi.mocked(
      provider.workspaceBinding!.personalWorker!.probeDirectory,
    );
    const denied = {
      exists: false,
      isDirectory: false,
      allowed: false,
      reason: 'outside_allowed_roots',
    };
    probe.mockResolvedValueOnce(denied).mockResolvedValueOnce(denied);
    await renderDialog();
    await selectLocation('mac-office');
    const submit = document.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    const summary = () =>
      document.querySelector('[data-testid="workspace-create-summary"]');
    await clickButton('Probe directory');
    expect(submit.disabled).toBe(true);
    expect(summary()).toBeNull();
    await act(async () => {
      submit.form!.requestSubmit();
      await flush();
    });
    expect(probe).toHaveBeenCalledTimes(1);
    await setInputValue(
      'managed-personal-worker-path',
      '/Users/alice/Work/project',
    );
    expect(submit.disabled).toBe(false);
    await clickButton('Create workspace');
    expect(submit.disabled).toBe(true);
    expect(summary()).toBeNull();
    expect(createPersonalWorkspace).not.toHaveBeenCalled();
    await clickButton('Probe directory');
    expect(submit.disabled).toBe(false);
    expect(summary()?.textContent).toContain('/Users/alice/Work/project');
  });

  it('mounts browser and isolation inside the single target section and submits workspace isolation remotely', async () => {
    const { createLocalWorkspace, createPersonalWorkspace } =
      mockInlineProvider();

    await renderDialog();
    await selectLocation('mac-office');

    const sections = document.querySelectorAll(
      '[data-testid="workspace-execution-target"]',
    );
    expect(sections.length).toBe(1);
    expect(
      document.querySelector(
        '[data-testid="managed-workspace-location-select"]',
      ),
    ).toBeNull();
    expect(
      document.querySelector('[data-testid="workspace-remote-continue-bind"]'),
    ).toBeNull();

    const browser = document.querySelector(
      '[data-testid="personal-worker-directory-browser"]',
    );
    expect(browser).not.toBeNull();
    expect(sections[0]!.contains(browser!)).toBe(true);
    expect(
      document.querySelector('#managed-personal-worker-path'),
    ).not.toBeNull();
    expect(
      document.querySelector('#managed-new-workspace-name'),
    ).not.toBeNull();

    const isolationGroup = document.querySelector(
      '[role="group"][aria-label="Isolation class"]',
    );
    expect(isolationGroup).not.toBeNull();
    const workspaceOption = [
      ...isolationGroup!.querySelectorAll('button'),
    ].find((button) => button.textContent?.trim() === 'workspace');
    expect(workspaceOption).toBeDefined();
    await act(async () => {
      workspaceOption!.click();
      await flush();
    });
    expect(workspaceOption!.getAttribute('aria-pressed')).toBe('true');

    await clickButton('Create workspace');
    expect(createPersonalWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: 'pwn_mac_1',
        path: '/Users/alice/Work',
        isolationClass: 'workspace',
      }),
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(createLocalWorkspace).not.toHaveBeenCalled();
  });

  it('switches from remote browser back to unchanged local creation on the shared form', async () => {
    const { createLocalWorkspace, createPersonalWorkspace } =
      mockInlineProvider();

    await renderDialog();
    await selectLocation('mac-office');
    expect(
      document.querySelector(
        '[data-testid="personal-worker-directory-browser"]',
      ),
    ).not.toBeNull();

    const localRadio = document.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-target-local"]',
    );
    expect(localRadio).not.toBeNull();
    await act(async () => {
      localRadio!.click();
      await flush();
    });
    await act(flush);
    expect(localRadio!.getAttribute('aria-checked')).toBe('true');
    expect(
      document.querySelector(
        '[data-testid="personal-worker-directory-browser"]',
      ),
    ).toBeNull();
    expect(
      document.querySelector(
        '[data-testid="managed-workspace-location-select"]',
      ),
    ).toBeNull();

    await setInputValue('managed-new-workspace-name', 'local-repo');
    await clickButton('Create workspace');
    expect(createLocalWorkspace).toHaveBeenCalledWith(
      { displayName: 'local-repo' },
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(createPersonalWorkspace).not.toHaveBeenCalled();
  });

  it('enforces remote submit guards for empty/overlong paths, active browsing, and non-ACTIVE status', async () => {
    const slowList = deferred<DirectoryListResult>();
    const listDirectory = vi.fn(async (_nodeId: string, path: string) => {
      if (path === '/Users/alice/git') return slowList.promise;
      return {
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: path,
        directories: [],
        truncated: false,
      };
    });
    const probeDirectory = vi.fn(async (_nodeId: string, path: string) => ({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: path,
    }));
    const createPersonalWorkspace = vi.fn();
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes: vi.fn().mockResolvedValue({
          supported: true,
          nodes: [
            makeNode(),
            makeNode({
              nodeId: 'pwn_susp',
              displayName: 'suspended-node',
              status: 'SUSPENDED',
            }),
          ],
        }),
        listDirectory,
        probeDirectory,
        createWorkspace: createPersonalWorkspace,
      },
    };

    await renderDialog();
    await selectLocation('mac-office');

    const submitButton = () =>
      [...document.querySelectorAll('button')].find(
        (item) => item.textContent?.trim() === 'Create workspace',
      )!;
    const submitForm = async () => {
      const form = submitButton().closest('form')!;
      await act(async () => {
        form.requestSubmit();
        await flush();
      });
    };
    const summary = () =>
      document.querySelector('[data-testid="workspace-create-summary"]');

    expect(submitButton().disabled).toBe(false);
    expect(summary()).not.toBeNull();

    await setInputValue('managed-new-workspace-name', 'bad\u0007name');
    expect(submitButton().disabled).toBe(true);
    expect(summary()).toBeNull();
    await setInputValue('managed-new-workspace-name', '');
    expect(submitButton().disabled).toBe(false);

    await setInputValue('managed-personal-worker-path', '');
    expect(submitButton().disabled).toBe(true);
    expect(summary()).toBeNull();
    await submitForm();
    expect(probeDirectory).not.toHaveBeenCalled();

    await setInputValue('managed-personal-worker-path', 'a'.repeat(1025));
    await selectLocation('mac-office');
    expect(
      document.querySelector<HTMLInputElement>('#managed-personal-worker-path')
        ?.value,
    ).toBe('a'.repeat(1025));
    expect(submitButton().disabled).toBe(true);
    expect(summary()).toBeNull();
    await submitForm();
    expect(probeDirectory).not.toHaveBeenCalled();

    await setInputValue('managed-personal-worker-path', `${'a'.repeat(1024)} `);
    expect(submitButton().disabled).toBe(false);
    expect(summary()).not.toBeNull();
    expect(summary()?.textContent).toContain(`${'a'.repeat(1024)} (session)`);

    await clickButton('/Users/alice/git');
    expect(listDirectory).toHaveBeenCalledWith(
      'pwn_mac_1',
      '/Users/alice/git',
      expect.any(Object),
    );
    expect(submitButton().disabled).toBe(true);
    expect(summary()).toBeNull();
    await submitForm();
    expect(probeDirectory).not.toHaveBeenCalled();

    await act(async () => {
      slowList.resolve({
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: '/Users/alice/git',
        directories: [],
        truncated: false,
      });
      await slowList.promise;
      await flush();
    });
    await act(flush);
    expect(submitButton().disabled).toBe(false);
    expect(summary()?.textContent).toContain('/Users/alice/git');

    await selectLocation('suspended-node');
    expect(submitButton().disabled).toBe(true);
    expect(summary()).toBeNull();
    await submitForm();
    expect(probeDirectory).not.toHaveBeenCalled();
    expect(createPersonalWorkspace).not.toHaveBeenCalled();

    await selectLocation('mac-office');
    await setInputValue('managed-personal-worker-path', `${'a'.repeat(1024)} `);
    await submitForm();
    expect(probeDirectory).toHaveBeenCalledWith(
      'pwn_mac_1',
      'a'.repeat(1024),
      expect.anything(),
    );
  });
});
