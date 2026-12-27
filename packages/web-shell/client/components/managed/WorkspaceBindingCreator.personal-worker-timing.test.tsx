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
import type {
  DirectoryListResult,
  WorkerGatewayNode,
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
    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="managed-workspace-location-select"]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
      await flush();
    });
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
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

  it('does not silently select an existing workspace with different isolation; prompts and allows explicit reuse', async () => {
    const createPersonalWorkspace = vi.fn().mockResolvedValue({
      workspaceId: 'pw_existing',
      nodeId: 'pwn_mac_1',
      canonicalRoot: '/Users/alice/Work/app-repo',
      virtualMountRoot: '/personal/pw_existing',
      aliasPath: '/personal/pw_existing',
      displayName: 'app-repo',
      isolationClass: 'workspace',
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
          directories: [
            { name: 'app-repo', canonicalPath: '/Users/alice/Work/app-repo' },
          ],
          truncated: false,
        }),
        probeDirectory: vi.fn(async (_id: string, path: string) => ({
          exists: true,
          isDirectory: true,
          allowed: true,
          canonicalPath: path,
        })),
        createWorkspace: createPersonalWorkspace,
      },
    };

    await renderDialog();
    await selectMacLocation();
    await clickButton('app-repo');
    // Default isolation is 'session'.
    await clickButton('Create workspace');

    expect(onWorkspaceCreated).not.toHaveBeenCalled();
    expect(onSelectWorkspace).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      'already bound to a workspace using isolation "workspace"',
    );
    // Frozen pending receipt cleared so button is Create (not Retry).
    const submitButton = [...document.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Create workspace',
    );
    expect(submitButton?.disabled).toBe(false);
    // Isolation selector switched to existing 'workspace'.
    const pressedWorkspace = [
      ...document.querySelectorAll('button[aria-pressed="true"]'),
    ].find((b) => b.textContent?.trim() === 'workspace');
    expect(pressedWorkspace).toBeDefined();

    // Explicit second click reuses the existing workspace intentionally.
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
});
