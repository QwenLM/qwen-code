// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellCustomizationProvider } from '../../customization';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { WorkspaceBindingCreator } from './WorkspaceBindingCreator';
import { PersonalWorkerCatalogProvider } from './compute-nodes/PersonalWorkerCatalogProvider';
import {
  jsonResponse,
  makePersonalWorkspace,
} from './compute-nodes/personal-worker-test-fixtures';
import {
  notifyManagedWorkspaceRefresh,
  notifyManagedWorkspaceRemoval,
} from './local-workspace-managed-import-state';
import type {
  DirectoryListResult,
  WorkerGatewayNode,
  WorkerGatewayRequester,
} from './compute-nodes/worker-gateway-client';

vi.mock('../ChatEditor', async () => {
  const { forwardRef } = await import('react');
  return {
    ChatEditor: forwardRef<unknown, Record<string, unknown>>(() => (
      <div data-testid="editor-stub" />
    )),
  };
});

function makeNode(): WorkerGatewayNode {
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
    capabilities: ['files/list-dir/1'],
    allowedRoots: ['/Users/alice/Work'],
    lastHeartbeatAt: 1,
    revokedAt: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('WorkspaceBindingCreator personal worker timing and isolation guards', () => {
  let container: HTMLDivElement;
  let root: Root;
  let onSelectWorkspace: ReturnType<typeof vi.fn>;
  let onWorkspaceCreated: ReturnType<typeof vi.fn>;
  let provider: ManagedAgentProvider;

  async function flush() {
    for (let i = 0; i < 8; i++) await Promise.resolve();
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
              onCreated={vi.fn()}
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

  async function selectMacLocation() {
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
    ].find((item) => item.textContent?.includes('mac-office'));
    expect(option).toBeDefined();
    await act(async () => {
      option!.click();
      await flush();
    });
    await act(flush);
  }

  async function clickButton(label: string) {
    const button = [...document.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === label,
    );
    expect(button, `button ${label}`).toBeDefined();
    await act(async () => {
      button!.click();
      await flush();
    });
    await act(flush);
  }

  async function renderWithCatalog(request: WorkerGatewayRequester) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <PersonalWorkerCatalogProvider
              enabled
              request={request}
              scopeKey="gateway"
              managedProviderStorageKey={provider.storageKey}
            >
              <WorkspaceBindingCreator
                provider={provider}
                clientId="client-a"
                workspaceCreationOpen
                onCreated={vi.fn()}
                onSelectWorkspace={onSelectWorkspace}
                onWorkspaceCreated={onWorkspaceCreated}
              />
            </PersonalWorkerCatalogProvider>
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
      await flush();
    });
    await act(flush);
  }

  beforeEach(() => {
    sessionStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    onSelectWorkspace = vi.fn();
    onWorkspaceCreated = vi.fn();
    provider = {
      storageKey: 'pw-timing-test',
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
          workspaceId: 'pw_existing',
          displayName: 'app-repo',
          state: 'active',
          canCreateSession: true,
          defaultCwdRelative: '.',
        }),
        createWorkspace: vi.fn(),
        createEmpty: vi.fn(),
        directories: vi.fn(),
        createSession: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    sessionStorage.clear();
  });

  it.each([
    [true, 503],
    [true, 403],
    [true, 200],
    [false, 503],
    [false, 200],
  ] as const)(
    'guards an open picker on node loss (matching scope: %s, status: %i)',
    async (sameScope, status) => {
      const node = makeNode();
      const probe = deferred<DirectoryListResult>();
      const other = {
        ...node,
        nodeId: 'other',
        displayName: 'spare',
        allowedRoots: ['/spare'],
      };
      const listNodes = vi
        .fn()
        .mockResolvedValue({ supported: true, nodes: [node, other] });
      provider.workspaceBinding = {
        ...provider.workspaceBinding!,
        personalWorker: {
          listNodes,
          listDirectory: vi.fn().mockResolvedValue({
            directories: [],
            allowed: true,
            isDirectory: true,
            exists: true,
            canonicalPath: node.allowedRoots[0],
          }),
          probeDirectory: vi.fn().mockReturnValue(probe.promise),
          createWorkspace: vi.fn(),
        },
      };
      let down = false;
      const request = vi.fn(async (path: string) => {
        if (path.includes('/nodes')) {
          if (down && status !== 200) return jsonResponse({}, status);
          return jsonResponse({ nodes: down ? [other] : [node, other] });
        }
        return jsonResponse({
          workspaces: [makePersonalWorkspace({ nodeId: node.nodeId })],
        });
      });
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={{}}>
              <PersonalWorkerCatalogProvider
                enabled
                request={request}
                scopeKey="gateway"
                managedProviderStorageKey={
                  sameScope ? provider.storageKey : 'other'
                }
              >
                <WorkspaceBindingCreator
                  provider={provider}
                  clientId="client-a"
                  workspaceCreationOpen
                  onCreated={vi.fn()}
                  onSelectWorkspace={onSelectWorkspace}
                  onWorkspaceCreated={onWorkspaceCreated}
                />
              </PersonalWorkerCatalogProvider>
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });
      await selectMacLocation();
      const option = document.querySelector<HTMLButtonElement>(
        '[data-node-id="pwn_mac_1"]',
      )!;
      const submit = () =>
        [...document.querySelectorAll('button')].find(
          (b) => b.textContent?.trim() === 'Create workspace',
        );
      expect(submit()?.disabled).toBe(false);
      listNodes.mockClear();
      for (const unavailable of [true, false]) {
        down = unavailable;
        await act(async () => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
        expect(option.isConnected).toBe(true);
        const blocked = sameScope && down;
        expect(option.textContent).toContain(blocked ? 'Unknown' : 'Online');
        expect(option.disabled).toBe(blocked);
        expect(document.body.textContent).not.toContain(
          'This device is offline',
        );
        expect(submit()?.disabled).toBe(blocked);
        expect(
          document.querySelector<HTMLInputElement>(
            '#managed-personal-worker-path',
          )?.disabled,
        ).toBe(blocked);
      }
      expect(request).toHaveBeenCalledTimes(4);
      expect(listNodes).not.toHaveBeenCalled();
      if (!sameScope) return;
      await clickButton('Create workspace');
      expect(
        provider.workspaceBinding!.personalWorker!.probeDirectory,
      ).toHaveBeenCalledOnce();
      down = true;
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () =>
        probe.resolve({
          allowed: true,
          exists: true,
          isDirectory: true,
          canonicalPath: node.allowedRoots[0],
          directories: [],
          truncated: false,
        }),
      );
      expect(
        provider.workspaceBinding!.personalWorker!.createWorkspace,
      ).not.toHaveBeenCalled();
      expect(submit()?.disabled).toBe(true);
    },
  );

  async function renderSelectedWorker() {
    const key = `qwen-managed-workspace-selection:${provider.storageKey}`;
    const workspaceId = 'pw_0123456789abcdef';
    sessionStorage.setItem(key, workspaceId);
    const get = vi.fn().mockResolvedValue({
      workspaceId,
      displayName: 'Worker',
      state: 'active',
      canCreateSession: true,
    });
    provider.workspaceBinding = { ...provider.workspaceBinding!, get };
    await renderDialog();
    return { key, workspaceId, get, list: provider.workspaceBinding.list };
  }

  it('refreshes on background imports without treating a restored ID as removed', async () => {
    const { key, workspaceId, list } = await renderSelectedWorker();
    expect(list).toHaveBeenCalledTimes(1);
    await act(async () => notifyManagedWorkspaceRefresh(provider.storageKey));
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () =>
      notifyManagedWorkspaceRefresh(provider.storageKey, workspaceId),
    );
    expect(list).toHaveBeenCalledTimes(3);
    expect(sessionStorage.getItem(key)).toBe(workspaceId);
  });

  it('clears a removed draft target without switching to the local default', async () => {
    const { key, workspaceId, get } = await renderSelectedWorker();
    expect(get).toHaveBeenCalledTimes(1);
    await act(async () => {
      notifyManagedWorkspaceRemoval(provider.storageKey, workspaceId);
    });
    expect(sessionStorage.getItem(key)).toBe('');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('syncs child path immediately and blocks submission while child listing is still loading', async () => {
    const pendingChild = deferred<DirectoryListResult>();
    const listDirectory = vi.fn((_id: string, p: string) => {
      if (p === '/Users/alice/Work') {
        return Promise.resolve({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: '/Users/alice/Work',
          directories: [
            { name: 'app-repo', canonicalPath: '/Users/alice/Work/app-repo' },
          ],
          truncated: false,
        });
      }
      return pendingChild.promise;
    });
    const probeDirectory = vi.fn(async (_id: string, path: string) => ({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: path,
    }));
    const createPersonalWorkspace = vi.fn().mockResolvedValue({
      workspaceId: 'pw_new',
      nodeId: 'pwn_mac_1',
      canonicalRoot: '/Users/alice/Work/app-repo',
      virtualMountRoot: '/personal/pw_new',
      aliasPath: '/personal/pw_new',
      displayName: 'app-repo',
      isolationClass: 'session',
    });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      get: vi.fn().mockResolvedValue({
        workspaceId: 'pw_new',
        displayName: 'app-repo',
        state: 'active',
        canCreateSession: true,
        defaultCwdRelative: '.',
      }),
      personalWorker: {
        listNodes: vi
          .fn()
          .mockResolvedValue({ supported: true, nodes: [makeNode()] }),
        listDirectory,
        probeDirectory,
        createWorkspace: createPersonalWorkspace,
      },
    };

    await renderDialog();
    await selectMacLocation();
    await clickButton('app-repo');

    // While listing is still pending:
    const input = document.querySelector<HTMLInputElement>(
      '#managed-personal-worker-path',
    );
    expect(input?.value).toBe('/Users/alice/Work/app-repo');
    const submitButton = [...document.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Create workspace',
    );
    expect(submitButton?.disabled).toBe(true);
    expect(createPersonalWorkspace).not.toHaveBeenCalled();
    expect(probeDirectory).not.toHaveBeenCalled();

    await act(async () => {
      pendingChild.resolve({
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: '/Users/alice/Work/app-repo',
        directories: [],
        truncated: false,
      });
      await flush();
    });
    await act(flush);

    expect(
      [...document.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Create workspace',
      )?.disabled,
    ).toBe(false);
    await clickButton('Create workspace');
    expect(createPersonalWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        path: '/Users/alice/Work/app-repo',
        displayName: 'app-repo',
      }),
      expect.any(Object),
    );
    expect(onWorkspaceCreated).toHaveBeenCalledWith('pw_new');
  });

  function setupIsolationConflict() {
    const createPersonalWorkspace = vi.fn().mockResolvedValue({
      workspaceId: 'pw_existing',
      nodeId: 'pwn_mac_1',
      canonicalRoot: '/Users/alice/Work/app-repo',
      virtualMountRoot: '/personal/pw_existing',
      aliasPath: '/personal/pw_existing',
      displayName: 'app-repo',
      isolationClass: 'workspace',
    });
    const listNodes = vi
      .fn()
      .mockResolvedValue({ supported: true, nodes: [makeNode()] });
    const probeDirectory = vi.fn(async (_id: string, path: string) => ({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: path,
    }));
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes,
        listDirectory: vi.fn(async (_id: string, path: string) => ({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: path,
          directories:
            path === '/Users/alice/Work'
              ? [
                  {
                    name: 'app-repo',
                    canonicalPath: '/Users/alice/Work/app-repo',
                  },
                ]
              : [],
          truncated: false,
        })),
        probeDirectory,
        createWorkspace: createPersonalWorkspace,
      },
    };
    return { createPersonalWorkspace, listNodes, probeDirectory };
  }

  async function enterName(value: string) {
    const name = document.querySelector<HTMLInputElement>(
      '#managed-new-workspace-name',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(name, value);
      name.dispatchEvent(new Event('input', { bubbles: true }));
      await flush();
    });
  }

  async function openRepo() {
    await renderDialog();
    await selectMacLocation();
    await clickButton('app-repo');
  }

  it.each(['local', 'spare', 'failure'])(
    'keeps the remote draft when refreshing the binding list (%s)',
    async (scenario) => {
      const { listNodes, probeDirectory, createPersonalWorkspace } =
        setupIsolationConflict();
      const binding = provider.workspaceBinding!;
      if (scenario === 'spare') {
        vi.mocked(binding.list).mockResolvedValue({
          data: [],
          supported: true,
          canCreateWorkspace: false,
        });
      }
      await openRepo();
      await enterName('My project');
      const spare = {
        ...makeNode(),
        nodeId: 'spare',
        displayName: 'spare',
        allowedRoots: ['/spare'],
      };
      if (scenario === 'failure') {
        listNodes.mockRejectedValueOnce(new Error('Forbidden'));
      } else {
        listNodes.mockResolvedValueOnce({ supported: true, nodes: [spare] });
      }
      const path = () =>
        document.querySelector<HTMLInputElement>(
          '#managed-personal-worker-path',
        );
      const submit = () =>
        [...document.querySelectorAll('button')].find(
          (button) => button.textContent?.trim() === 'Create workspace',
        )!;
      const refresh = () =>
        act(async () => {
          document
            .querySelector<HTMLButtonElement>(
              '[data-testid="workspace-remote-nodes-refresh"]',
            )!
            .click();
        });
      await refresh();
      expect(
        [...document.querySelectorAll('button')].filter(
          (button) => button.textContent?.trim() === 'Refresh nodes',
        ),
      ).toHaveLength(1);
      const selected = document.querySelector<HTMLButtonElement>(
        '[data-node-id="pwn_mac_1"]',
      )!;
      expect(selected.getAttribute('aria-checked')).toBe('true');
      expect(selected.disabled).toBe(true);
      expect(selected.tabIndex).toBe(-1);
      expect(path()?.value).toBe('/Users/alice/Work/app-repo');
      expect(path()?.disabled).toBe(true);
      expect(submit().disabled).toBe(true);
      await act(async () => submit().form!.requestSubmit());
      expect(binding.createWorkspace).not.toHaveBeenCalled();
      expect(probeDirectory).not.toHaveBeenCalled();
      expect(createPersonalWorkspace).not.toHaveBeenCalled();

      if (scenario === 'spare') {
        const alternative = document.querySelector<HTMLButtonElement>(
          '[data-node-id="spare"]',
        )!;
        expect(alternative.tabIndex).toBe(0);
        expect(alternative.getAttribute('aria-checked')).toBe('false');
        await act(async () => alternative.click());
      } else {
        await refresh();
      }
      expect(submit().disabled).toBe(false);
      await clickButton('Create workspace');
      expect(createPersonalWorkspace).toHaveBeenCalledWith(
        expect.objectContaining({
          nodeId: scenario === 'spare' ? 'spare' : 'pwn_mac_1',
          path: scenario === 'spare' ? '/spare' : '/Users/alice/Work/app-repo',
          displayName: 'My project',
        }),
        expect.anything(),
      );
    },
  );

  it('requires an explicit isolation change before reusing a conflicting workspace', async () => {
    const { createPersonalWorkspace } = setupIsolationConflict();
    await openRepo();
    await clickButton('Create workspace');
    expect(createPersonalWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        path: '/Users/alice/Work/app-repo',
        isolationClass: 'session',
      }),
      expect.anything(),
    );
    expect(onWorkspaceCreated).not.toHaveBeenCalled();
    expect(onSelectWorkspace).not.toHaveBeenCalled();
    expect(provider.workspaceBinding!.get).not.toHaveBeenCalledWith(
      'pw_existing',
      expect.anything(),
    );
    expect(document.body.textContent).toContain(
      'already bound to a workspace using isolation "workspace"',
    );
    expect(
      document.querySelector('button[aria-pressed="true"]')?.textContent,
    ).toBe('session');
    await clickButton('workspace');
    expect(document.querySelector('[role="alert"]')).toBeNull();
    await clickButton('Create workspace');
    expect(createPersonalWorkspace).toHaveBeenCalledTimes(2);
    expect(createPersonalWorkspace.mock.calls[1]![0].isolationClass).toBe(
      'workspace',
    );
    expect(createPersonalWorkspace.mock.calls[1]![1].idempotencyKey).not.toBe(
      createPersonalWorkspace.mock.calls[0]![1].idempotencyKey,
    );
    expect(onWorkspaceCreated).toHaveBeenCalledWith('pw_existing');
  });

  it.each([
    { reload: false, explicitName: false },
    { reload: true, explicitName: false },
    { reload: true, explicitName: true },
  ])(
    'keeps the isolation and only the explicit name on moving after a conflict (reload=$reload, explicit=$explicitName)',
    async ({ reload, explicitName }) => {
      const { createPersonalWorkspace } = setupIsolationConflict();
      if (reload)
        createPersonalWorkspace.mockRejectedValueOnce(new Error('timeout'));
      await openRepo();
      if (explicitName) await enterName('app-repo');
      await clickButton('Create workspace');
      if (reload) {
        act(() => root.unmount());
        root = createRoot(container);
        await renderDialog();
        await clickButton('Retry the same request');
        expect(createPersonalWorkspace.mock.calls[1]![1].idempotencyKey).toBe(
          createPersonalWorkspace.mock.calls[0]![1].idempotencyKey,
        );
      }
      expect(document.body.textContent).toContain('already bound');
      const displayName = explicitName ? 'app-repo' : 'Work';
      createPersonalWorkspace.mockResolvedValueOnce({
        workspaceId: 'pw_new',
        nodeId: 'pwn_mac_1',
        canonicalRoot: '/Users/alice/Work',
        virtualMountRoot: '/personal/pw_new',
        aliasPath: '/personal/pw_new',
        displayName,
        isolationClass: 'session',
      });
      vi.mocked(provider.workspaceBinding!.get).mockResolvedValueOnce({
        workspaceId: 'pw_new',
        displayName,
        state: 'active',
        canCreateSession: true,
      });
      await clickButton('Up');
      await clickButton('Create workspace');
      expect(createPersonalWorkspace).toHaveBeenLastCalledWith(
        expect.objectContaining({
          path: '/Users/alice/Work',
          displayName,
          isolationClass: 'session',
        }),
        expect.anything(),
      );
      expect(onWorkspaceCreated).toHaveBeenCalledWith('pw_new');
    },
  );

  it('submits the visible host form after a retry conflict with no worker available', async () => {
    const { listNodes, createPersonalWorkspace, probeDirectory } =
      setupIsolationConflict();
    listNodes.mockRejectedValue(new Error('gateway down'));
    sessionStorage.setItem(
      `qwen-managed-workspace-registration:${provider.storageKey}`,
      JSON.stringify({
        displayName: 'app-repo',
        idempotencyKey: 'previous',
        personalWorkerNodeId: 'pwn_mac_1',
        personalWorkerPath: '/Users/alice/Work/app-repo',
        personalWorkerIsolationClass: 'session',
      }),
    );
    const createHost = vi.fn().mockResolvedValue({
      workspaceId: 'ws_new',
      displayName: 'New host project',
      state: 'active',
      canCreateSession: true,
    });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      createWorkspace: createHost,
    };
    await renderDialog();
    await clickButton('Retry the same request');
    expect(createPersonalWorkspace).toHaveBeenCalledTimes(1);
    expect(createHost).not.toHaveBeenCalled();
    expect(document.querySelector('#managed-personal-worker-path')).toBeNull();
    await enterName('New host project');
    await clickButton('Create workspace');
    expect(probeDirectory).not.toHaveBeenCalled();
    expect(createPersonalWorkspace).toHaveBeenCalledTimes(1);
    expect(createHost).toHaveBeenCalledWith(
      { displayName: 'New host project' },
      expect.anything(),
    );
    expect(onWorkspaceCreated).toHaveBeenCalledWith('ws_new');
  });

  it('restores the preserved draft when the live catalog confirms its worker online', async () => {
    const node = makeNode();
    const listNodes = vi
      .fn()
      .mockResolvedValue({ supported: true, nodes: [node] });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes,
        listDirectory: vi.fn(),
        probeDirectory: vi.fn(),
        createWorkspace: vi.fn(),
      },
    };
    const request = vi.fn(async (path: string) =>
      jsonResponse(
        path.includes('/nodes')
          ? { nodes: [node] }
          : { workspaces: [makePersonalWorkspace({ nodeId: node.nodeId })] },
      ),
    );
    await renderWithCatalog(request);
    await selectMacLocation();
    listNodes.mockResolvedValueOnce({ supported: true, nodes: [] });
    await clickButton('Refresh nodes');
    const option = () =>
      document.querySelector<HTMLButtonElement>('[data-node-id="pwn_mac_1"]')!;
    await vi.waitFor(() =>
      expect(option().getAttribute('data-node-state')).toBe('ONLINE'),
    );
    expect(option().getAttribute('aria-checked')).toBe('true');
    expect(option().disabled).toBe(false);
    expect(
      [...document.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === 'Create workspace',
      )?.disabled,
    ).toBe(false);
  });

  it('keeps a connected draining node online for resources without allowing submission', async () => {
    const live = makeNode();
    const draining = {
      ...live,
      draining: true,
      resources: {
        arch: 'arm64',
        cpuCount: 8,
        cpuPercent: 4,
        totalMemoryBytes: 8 * 1024 ** 3,
        availableMemoryBytes: 4 * 1024 ** 3,
        singleRootFreeBytes: 10 * 1024 ** 3,
        sampledAt: new Date().toISOString(),
      },
    };
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      list: vi.fn().mockResolvedValue({
        data: [],
        supported: true,
        canCreateWorkspace: false,
        canImportLocalDirectory: false,
      }),
      createWorkspace: undefined,
      personalWorker: {
        listNodes: vi
          .fn()
          .mockResolvedValue({ supported: true, nodes: [draining] }),
        listDirectory: vi.fn(),
        probeDirectory: vi.fn(),
        createWorkspace: vi.fn(),
      },
    };
    const request = vi.fn(async (path: string) =>
      jsonResponse(
        path.includes('/nodes')
          ? { nodes: [draining] }
          : { workspaces: [makePersonalWorkspace({ nodeId: live.nodeId })] },
      ),
    );
    await renderWithCatalog(request);
    const option = () =>
      document.querySelector<HTMLButtonElement>('[data-node-id="pwn_mac_1"]')!;
    await vi.waitFor(() =>
      expect(option().getAttribute('data-node-state')).toBe('DRAINING'),
    );
    expect(option().disabled).toBe(true);
    expect(option().getAttribute('aria-checked')).toBe('true');
    expect(document.body.textContent).not.toContain('This device is offline');
    expect(document.body.textContent).toContain('CPU 4%');
    expect(
      [...document.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === 'Create workspace',
      )?.disabled,
    ).toBe(true);
  });

  it('does not auto-select an offline row while the scoped catalog is unresolved', async () => {
    const offline = {
      ...makeNode(),
      nodeId: 'offline',
      displayName: 'offline',
      online: false,
      onlineState: 'OFFLINE' as const,
    };
    const online = { ...makeNode(), nodeId: 'online', displayName: 'online' };
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      list: vi.fn().mockResolvedValue({
        data: [],
        supported: true,
        canCreateWorkspace: false,
        canImportLocalDirectory: false,
      }),
      createWorkspace: undefined,
      personalWorker: {
        listNodes: vi.fn().mockResolvedValue({
          supported: true,
          nodes: [offline, online],
        }),
        listDirectory: vi.fn(),
        probeDirectory: vi.fn(),
        createWorkspace: vi.fn(),
      },
    };
    const pending = deferred<Response>();
    const request = vi.fn<WorkerGatewayRequester>(() => pending.promise);
    await renderWithCatalog(request);
    const onlineOption = document.querySelector<HTMLButtonElement>(
      '[data-node-id="online"]',
    )!;
    expect(onlineOption).not.toBeNull();
    expect(onlineOption.getAttribute('aria-checked')).toBe('true');
    expect(onlineOption.getAttribute('data-node-state')).toBe('ONLINE');
    expect(
      document
        .querySelector<HTMLButtonElement>('[data-node-id="offline"]')!
        .getAttribute('aria-checked'),
    ).toBe('false');
    await act(async () => {
      pending.resolve(
        jsonResponse({
          nodes: [online],
          workspaces: [makePersonalWorkspace({ nodeId: online.nodeId })],
        }),
      );
      await flush();
    });
  });

  it('reloads the scoped catalog when the inline refresh button is clicked', async () => {
    const node = makeNode();
    let down = false;
    const request = vi.fn(async (path: string) =>
      path.includes('/nodes')
        ? down
          ? jsonResponse({ error: 'maintenance' }, 503)
          : jsonResponse({ nodes: [node] })
        : jsonResponse({
            workspaces: [makePersonalWorkspace({ nodeId: node.nodeId })],
          }),
    );
    const listNodes = vi
      .fn()
      .mockResolvedValue({ supported: true, nodes: [node] });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes,
        listDirectory: vi.fn(),
        probeDirectory: vi.fn(),
        createWorkspace: vi.fn(),
      },
    };
    await renderWithCatalog(request);
    await selectMacLocation();
    down = true;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await flush();
    });
    const option = () =>
      document.querySelector<HTMLButtonElement>('[data-node-id="pwn_mac_1"]')!;
    await vi.waitFor(() =>
      expect(option().getAttribute('data-node-state')).toBe('UNKNOWN'),
    );
    down = false;
    request.mockClear();
    const listCallsBeforeRefresh = listNodes.mock.calls.length;
    await clickButton('Refresh nodes');
    await vi.waitFor(() =>
      expect(option().getAttribute('data-node-state')).toBe('ONLINE'),
    );
    expect(
      request.mock.calls.some(([path]) => String(path).includes('/nodes')),
    ).toBe(true);
    expect(listNodes.mock.calls.length).toBeGreaterThan(listCallsBeforeRefresh);
    expect(option().disabled).toBe(false);
  });

  it('does not switch to a spare worker when the active remote target is clicked', async () => {
    const node = makeNode();
    const spare = {
      ...node,
      nodeId: 'spare',
      displayName: 'spare',
      allowedRoots: ['/spare'],
    };
    let catalogNodes: WorkerGatewayNode[] = [node, spare];
    const request = vi.fn(async (path: string) =>
      jsonResponse(
        path.includes('/nodes')
          ? { nodes: catalogNodes }
          : { workspaces: [makePersonalWorkspace({ nodeId: node.nodeId })] },
      ),
    );
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      personalWorker: {
        listNodes: vi
          .fn()
          .mockResolvedValue({ supported: true, nodes: [node, spare] }),
        listDirectory: vi.fn(),
        probeDirectory: vi.fn(),
        createWorkspace: vi.fn(),
      },
    };
    await renderWithCatalog(request);
    await selectMacLocation();
    catalogNodes = [{ ...node, online: false, onlineState: 'UNKNOWN' }, spare];
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await flush();
    });
    const option = () =>
      document.querySelector<HTMLButtonElement>('[data-node-id="pwn_mac_1"]')!;
    await vi.waitFor(() =>
      expect(option().getAttribute('data-node-state')).toBe('UNKNOWN'),
    );
    const remoteRadio = document.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-target-remote-worker"]',
    )!;
    await act(async () => {
      remoteRadio.click();
      await flush();
    });
    expect(option().getAttribute('aria-checked')).toBe('true');
    expect(
      document
        .querySelector<HTMLButtonElement>('[data-node-id="spare"]')!
        .getAttribute('aria-checked'),
    ).toBe('false');
    expect(
      document.querySelector<HTMLInputElement>('#managed-personal-worker-path')
        ?.value,
    ).toBe(node.allowedRoots[0]);
    expect(
      [...document.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === 'Create workspace',
      )?.disabled,
    ).toBe(true);
  });

  it('creates after a catalog refresh recreates the selected online node mid-probe', async () => {
    const node = makeNode();
    const probe = deferred<DirectoryListResult>();
    const refresh = deferred<Response>();
    let nodeCalls = 0;
    const request = vi.fn(async (path: string) => {
      if (path.includes('/nodes')) {
        nodeCalls += 1;
        return nodeCalls === 1
          ? jsonResponse({ nodes: [node] })
          : refresh.promise;
      }
      return jsonResponse({
        workspaces: [makePersonalWorkspace({ nodeId: node.nodeId })],
      });
    });
    const createPersonalWorkspace = vi.fn().mockResolvedValue({
      workspaceId: 'pw_new',
      nodeId: node.nodeId,
      canonicalRoot: '/Users/alice/Work/app-repo',
      virtualMountRoot: '/personal/pw_new',
      aliasPath: '/personal/pw_new',
      displayName: 'app-repo',
      isolationClass: 'session',
    });
    provider.workspaceBinding = {
      ...provider.workspaceBinding!,
      get: vi.fn().mockResolvedValue({
        workspaceId: 'pw_new',
        displayName: 'app-repo',
        state: 'active',
        canCreateSession: true,
        defaultCwdRelative: '.',
      }),
      personalWorker: {
        listNodes: vi
          .fn()
          .mockResolvedValue({ supported: true, nodes: [node] }),
        listDirectory: vi.fn(),
        probeDirectory: vi.fn().mockReturnValue(probe.promise),
        createWorkspace: createPersonalWorkspace,
      },
    };

    await renderWithCatalog(request);
    await selectMacLocation();
    await clickButton('Create workspace');
    expect(
      provider.workspaceBinding!.personalWorker!.probeDirectory,
    ).toHaveBeenCalledOnce();

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await flush();
    });
    expect(nodeCalls).toBe(2);
    await act(async () => {
      refresh.resolve(jsonResponse({ nodes: [{ ...node }] }));
      await flush();
    });
    await act(flush);
    expect(
      document.querySelector('[data-node-id="pwn_mac_1"]')?.textContent,
    ).toContain('Online');

    await act(async () => {
      probe.resolve({
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: '/Users/alice/Work/app-repo',
      });
      await flush();
    });
    await act(flush);
    expect(createPersonalWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: node.nodeId,
        path: '/Users/alice/Work/app-repo',
      }),
      expect.any(Object),
    );
    expect(onWorkspaceCreated).toHaveBeenCalledWith('pw_new');
  });
});
