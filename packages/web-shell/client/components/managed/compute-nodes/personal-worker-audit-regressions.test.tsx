/** @vitest-environment jsdom */
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import { WebShellPortalRootContext } from '../../../portalRoot';
import { isPageOriginDaemon } from '../../../config/daemon';
import { AddWorkspaceDialog } from '../../dialogs/AddWorkspaceDialog';
import {
  PersonalWorkerCatalogProvider,
  usePersonalWorkerCatalog,
} from './PersonalWorkerCatalogProvider';
import {
  AppPersonalWorkerBindDialog,
  type AppPersonalWorkerBridge,
} from './AppPersonalWorkerBridge';
import { formatPersonalWorkerBadgeText } from './personal-worker-workspace-meta';
import {
  COMPUTE_NODES_MESSAGES_EN,
  COMPUTE_NODES_MESSAGES_ZH,
} from './compute-nodes-messages';
import { getWorkerWorkspaceMessages } from './worker-workspace-messages';
import {
  useManagedSidebarBridge,
  type ManagedSidebarSnapshot,
} from '../managed-sidebar-bridge';
import type { ManagedAgentProvider } from '../managed-agent-provider';
import { useWorkspaceBindingWorkerSupport } from '../WorkspaceBindingWorkerSupport';
import { WorkerWorkspaceBindDialog } from './WorkerWorkspaceBindDialog';
import {
  flushMicrotasks,
  jsonResponse,
  makePersonalWorkspace,
  makeWorkerNode,
  setInputValue,
} from './personal-worker-test-fixtures';
import type {
  PersonalWorkspaceRecord,
  WorkerGatewayClient,
  WorkerGatewayRequester,
} from './worker-gateway-client';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function SupportHarness({
  creationInteractive = true,
}: {
  readonly creationInteractive?: boolean;
}) {
  const catalog = usePersonalWorkerCatalog();
  const support = useWorkspaceBindingWorkerSupport({
    providerStorageKey: 'provider:audit-regression',
    items: [],
    workspaceDialogOpen: true,
    directoryPickerOpen: false,
    creationInteractive,
    hasPendingWorkspace: false,
    busy: false,
    managedModeLabel: 'Managed',
    onRefreshRevision: () => {},
    onCloseWorkspaceDialog: () => {},
    onCloseDirectoryPicker: () => {},
    managedBinding: {
      binding: { get: vi.fn() } as NonNullable<
        ManagedAgentProvider['workspaceBinding']
      >,
      clientId: 'test',
    },
    onBoundWorkspace: () => {},
  });
  return (
    <div>
      <div data-testid="catalog-error">{catalog.error ?? ''}</div>
      <div data-testid="catalog-node-count">{catalog.nodes.length}</div>
      <div data-testid="catalog-loading">{String(catalog.loading)}</div>
      <button data-testid="catalog-refresh" onClick={catalog.refresh}>
        Refresh
      </button>
      {support.targetSectionNode}
      {support.bindDialogNode}
    </div>
  );
}

describe('Personal Worker UX audit regressions', () => {
  let host: HTMLDivElement;
  let portal: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    portal = document.createElement('div');
    document.body.appendChild(host);
    document.body.appendChild(portal);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await new Promise((r) => setTimeout(r, 60));
    });
    host.remove();
    portal.remove();
    document.body.innerHTML = '';
  });

  it('shows a non-blocking retry notice when initial node lookup fails and recovers on retry', async () => {
    let failNodes = true;
    const onlineNode = makeWorkerNode();
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (path.split('?')[0] === '/v1/personal-workers/nodes') {
        return failNodes
          ? jsonResponse({ error: { message: 'gateway down' } }, 503)
          : jsonResponse({ nodes: [onlineNode] });
      }
      return jsonResponse({ workspaces: [] });
    });

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <PersonalWorkerCatalogProvider
              enabled
              request={request}
              scopeKey="err-a"
            >
              <SupportHarness />
            </PersonalWorkerCatalogProvider>
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    await flushMicrotasks();

    expect(
      document.querySelector('[data-testid="catalog-error"]')?.textContent,
    ).toBeTruthy();
    expect(
      document.querySelector('[data-testid="workspace-execution-target"]'),
    ).not.toBeNull();
    const retry = document.querySelector(
      '[data-testid="workspace-remote-error-refresh"]',
    ) as HTMLButtonElement | null;
    expect(retry).not.toBeNull();

    failNodes = false;
    await act(async () => {
      retry!.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    await flushMicrotasks();
    expect(
      document.querySelector('[data-testid="catalog-error"]')?.textContent,
    ).toBe('');
    expect(
      document.querySelector('[data-testid="catalog-node-count"]')?.textContent,
    ).toBe('1');
  });

  it('clears an open child bind dialog when catalog scopeKey changes', async () => {
    const onlineNode = makeWorkerNode({
      capabilities: ['files/1', 'fg-shell/1'],
    });
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (path.split('?')[0] === '/v1/personal-workers/nodes') {
        return jsonResponse({ nodes: [onlineNode] });
      }
      return jsonResponse({ workspaces: [] });
    });

    const renderTree = (scopeKey: string) => (
      <WebShellPortalRootContext.Provider value={portal}>
        <I18nProvider language="en">
          <PersonalWorkerCatalogProvider
            enabled
            request={request}
            scopeKey={scopeKey}
          >
            <SupportHarness />
          </PersonalWorkerCatalogProvider>
        </I18nProvider>
      </WebShellPortalRootContext.Provider>
    );

    await act(async () => {
      root.render(renderTree('scope-a'));
      await new Promise((r) => setTimeout(r, 20));
    });
    await flushMicrotasks();

    await act(async () => {
      (
        document.querySelector(
          '[data-testid="workspace-target-remote-worker"]',
        ) as HTMLButtonElement
      ).click();
      await new Promise((r) => setTimeout(r, 10));
    });
    const continueBtn = document.querySelector(
      '[data-testid="workspace-remote-continue-bind"]',
    ) as HTMLButtonElement;
    await act(async () => {
      continueBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(
      document.querySelector('[data-testid="worker-workspace-bind-dialog"]'),
    ).not.toBeNull();

    await act(async () => {
      root.render(renderTree('scope-b'));
      await new Promise((r) => setTimeout(r, 20));
    });
    await flushMicrotasks();
    expect(
      document.querySelector('[data-testid="worker-workspace-bind-dialog"]'),
    ).toBeNull();
  });

  it.each(['nodes', 'workspaces'])(
    'releases a stalled %s request and permits refresh',
    async (resource) => {
      const node = makeWorkerNode();
      let stalled = true;
      let signal: AbortSignal | null | undefined;
      const request = vi.fn<WorkerGatewayRequester>(async (path, init) => {
        if (stalled && path.split('?')[0].endsWith('/' + resource)) {
          signal = init?.signal;
          return new Promise<Response>(() => {});
        }
        return jsonResponse({ nodes: [node], workspaces: [] });
      });
      const value = (id: string) =>
        host.querySelector(`[data-testid="${id}"]`)?.textContent;
      vi.useFakeTimers();
      try {
        await act(async () => {
          root.render(
            <I18nProvider language="en">
              <PersonalWorkerCatalogProvider enabled request={request}>
                <SupportHarness />
              </PersonalWorkerCatalogProvider>
            </I18nProvider>,
          );
        });
        expect(value('catalog-loading')).toBe('true');
        await act(async () => {
          await vi.advanceTimersByTimeAsync(30_000);
        });
        expect(signal?.aborted).toBe(true);
        expect(value('catalog-loading')).toBe('false');
        expect(value('catalog-node-count')).toBe(
          resource === 'nodes' ? '0' : '1',
        );
        const retry =
          resource === 'nodes'
            ? 'workspace-remote-error-refresh'
            : 'catalog-refresh';
        stalled = false;
        await act(async () =>
          host
            .querySelector<HTMLButtonElement>(`[data-testid="${retry}"]`)!
            .click(),
        );
        expect(value('catalog-node-count')).toBe('1');
        expect(value('catalog-error')).toBe('');
        expect(request).toHaveBeenCalledTimes(resource === 'nodes' ? 3 : 4);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([false, true])(
    'only labels local sidebar workspaces with worker context (enabled=%s)',
    async (enabled) => {
      const onSnapshot = vi.fn<(snapshot: ManagedSidebarSnapshot) => void>();
      function Sidebar() {
        const { handleKnownWorkspacesChange } = useManagedSidebarBridge({
          sessions: [],
          unfilteredSessions: [],
          navigationSummaries: [],
          listTitleQuery: '',
          lifecycleEnabled: false,
          onSidebarSnapshotChange: onSnapshot,
          onSelectSession: vi.fn(),
        });
        useEffect(() => {
          handleKnownWorkspacesChange([
            {
              workspaceId: 'ws_local',
              displayName: 'Project',
              state: 'active',
              canCreateSession: true,
            },
          ]);
        }, [handleKnownWorkspacesChange]);
        return null;
      }
      const request: WorkerGatewayRequester = async () =>
        jsonResponse({ nodes: [makeWorkerNode()], workspaces: [] });
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <PersonalWorkerCatalogProvider enabled={enabled} request={request}>
              <Sidebar />
            </PersonalWorkerCatalogProvider>
          </I18nProvider>,
        );
      });
      const workspace = onSnapshot.mock.calls.at(-1)![0].workspaces[0]!;
      expect(workspace.workspaceId).toBe('ws_local');
      expect(workspace.executionLabel).toBe(
        enabled ? 'This machine' : undefined,
      );
      if (!enabled) expect(workspace.title).toBeUndefined();
    },
  );

  it('requests includeRevoked=true and renders revoked node display name and revoked state on badges', async () => {
    const revokedNode = makeWorkerNode({
      nodeId: 'wn_revoked_99',
      displayName: 'Revoked Mac',
      status: 'REVOKED',
      online: false,
      onlineState: 'OFFLINE',
    });
    const record = makePersonalWorkspace({ nodeId: 'wn_revoked_99' });
    let sawIncludeRevoked = false;
    const request = vi.fn<WorkerGatewayRequester>(async (path) => {
      if (path.split('?')[0] === '/v1/personal-workers/nodes') {
        if (path.includes('includeRevoked=true')) sawIncludeRevoked = true;
        return jsonResponse({ nodes: [revokedNode] });
      }
      if (path === '/v1/personal-workers/workspaces') {
        return jsonResponse({ workspaces: [record] });
      }
      return jsonResponse({}, 404);
    });

    function MetaProbe() {
      const catalog = usePersonalWorkerCatalog();
      const meta = catalog.getWorkspaceMeta(record.workspaceId);
      const text = meta
        ? formatPersonalWorkerBadgeText(meta, getWorkerWorkspaceMessages('en'))
        : '';
      return <div data-testid="meta-out">{JSON.stringify({ meta, text })}</div>;
    }

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <PersonalWorkerCatalogProvider
              enabled
              request={request}
              scopeKey="rev"
            >
              <MetaProbe />
            </PersonalWorkerCatalogProvider>
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    await flushMicrotasks();

    expect(sawIncludeRevoked).toBe(true);
    const parsed = JSON.parse(
      document.querySelector('[data-testid="meta-out"]')?.textContent ?? '{}',
    );
    expect(parsed.meta.nodeState).toBe('REVOKED');
    expect(parsed.meta.nodeDisplayName).toBe('Revoked Mac');
    expect(parsed.text).toContain('Revoked Mac');
    expect(parsed.text.length).toBeGreaterThan('Revoked Mac'.length);
  });

  it('aborts in-flight createWorkspace on programmatic close and blocks stale callback', async () => {
    const node = makeWorkerNode();
    let capturedSignal: AbortSignal | undefined;
    let resolveCreate: ((value: PersonalWorkspaceRecord) => void) | undefined;
    const createWorkspace = vi.fn(
      (_body: unknown, signal?: AbortSignal) =>
        new Promise<PersonalWorkspaceRecord>((resolve) => {
          capturedSignal = signal;
          resolveCreate = resolve;
        }),
    );
    const client = { createWorkspace } as unknown as WorkerGatewayClient;
    const onCreated = vi.fn();

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <WorkerWorkspaceBindDialog
              open
              onOpenChange={() => {}}
              node={node}
              client={client}
              onWorkspaceCreated={onCreated}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    const dialog = document.querySelector(
      '[data-testid="worker-workspace-bind-dialog"]',
    )!;
    const form = dialog.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(createWorkspace).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <WorkerWorkspaceBindDialog
              open={false}
              onOpenChange={() => {}}
              node={node}
              client={client}
              onWorkspaceCreated={onCreated}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(capturedSignal?.aborted).toBe(true);
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <WorkerWorkspaceBindDialog
              open
              onOpenChange={vi.fn()}
              node={node}
              client={client}
              onWorkspaceCreated={onCreated}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    expect(
      portal.querySelector<HTMLButtonElement>('button[type="submit"]')
        ?.disabled,
    ).toBe(false);

    await act(async () => {
      resolveCreate?.(makePersonalWorkspace());
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('freezes inputs while creating and requires explicit confirmation of an existing workspace isolation level', async () => {
    let finish!: (record: PersonalWorkspaceRecord) => void;
    const existing = makePersonalWorkspace({ isolationClass: 'workspace' });
    const createWorkspace = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<PersonalWorkspaceRecord>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue(existing);
    const onCreated = vi.fn();
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <WorkerWorkspaceBindDialog
              open
              onOpenChange={vi.fn()}
              node={makeWorkerNode()}
              client={{ createWorkspace } as unknown as WorkerGatewayClient}
              onWorkspaceCreated={onCreated}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    const submit = portal.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    const controls = portal.querySelectorAll('fieldset input, fieldset button');
    expect(controls.length).toBeGreaterThanOrEqual(6);
    act(() => submit.click());
    for (const control of controls)
      expect(control.matches(':disabled')).toBe(true);
    await act(async () => finish(existing));
    expect(onCreated).not.toHaveBeenCalled();
    expect(portal.querySelector('[role="alert"]')?.textContent).toMatch(
      /isolation/i,
    );
    for (const control of controls)
      expect(control.matches(':disabled')).toBe(false);
    const confirm = portal.querySelector<HTMLButtonElement>(
      '[data-isolation="workspace"]',
    )!;
    act(() => confirm.click());
    await act(async () => submit.click());
    expect(createWorkspace.mock.calls[1]?.[0].isolationClass).toBe('workspace');
    expect(onCreated).toHaveBeenCalledWith(existing);
  });

  it('unlocks binding on timeout and ignores the late response during a retry', async () => {
    const node = makeWorkerNode();
    const onCreated = vi.fn();
    let resolveFirst!: (value: PersonalWorkspaceRecord) => void;
    const createWorkspace = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<PersonalWorkspaceRecord>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(() => new Promise(() => {}));
    const client = { createWorkspace } as unknown as WorkerGatewayClient;
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="zh-CN">
            <WorkerWorkspaceBindDialog
              open
              onOpenChange={vi.fn()}
              node={node}
              client={client}
              onWorkspaceCreated={onCreated}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
    });
    const submit = portal.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    vi.useFakeTimers();
    try {
      act(() => submit.click());
      expect(submit.disabled).toBe(true);
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(portal.textContent).toContain('绑定工作区已超时');
      expect(submit.disabled).toBe(false);
      act(() => submit.click());
      await act(async () => resolveFirst(makePersonalWorkspace()));
      expect(createWorkspace).toHaveBeenCalledTimes(2);
      expect(onCreated).not.toHaveBeenCalled();
      expect(submit.disabled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('AppPersonalWorkerBindDialog clears pending node on lockedWorkspaceCwd so it does not resurrect', async () => {
    const node = makeWorkerNode();
    const client = {
      createWorkspace: vi.fn(),
    } as unknown as WorkerGatewayClient;
    function Harness({ locked }: { readonly locked: boolean }) {
      const [pendingNode, setPendingNode] = useState(node);
      const bridge = {
        pendingBindWorkerNode: pendingNode,
        catalog: {
          client,
          supported: true,
          refresh: () => {},
          notifyWorkspaceBound: () => {},
        },
        closeBindDialog: () => setPendingNode(null),
      } as unknown as AppPersonalWorkerBridge;
      return (
        <AppPersonalWorkerBindDialog
          bridge={bridge}
          showAddWorkspaceDialog={false}
          onSelectManagedWorkspace={() => {}}
          lockedWorkspaceCwd={locked}
        />
      );
    }

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <Harness locked={false} />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(
      document.querySelector('[data-testid="worker-workspace-bind-dialog"]'),
    ).not.toBeNull();

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <Harness locked={true} />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <Harness locked={false} />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(
      document.querySelector('[data-testid="worker-workspace-bind-dialog"]'),
    ).toBeNull();
  });

  it('hides Local radio when AddWorkspaceDialog Source is a remote computer and restores on local switch', async () => {
    const node = makeWorkerNode();
    const locations = [
      { origin: window.location.origin, label: 'This machine', remote: false },
      {
        origin: 'https://remote-pc.example:4170',
        label: 'Remote PC B',
        remote: true,
      },
    ];
    const remoteWorkerTarget = { nodes: [node], onSelectRemoteNode: () => {} };
    const renderDialog = (selectedLocation: string) => (
      <I18nProvider language="en">
        <AddWorkspaceDialog
          onClose={() => {}}
          onAdd={async () => {}}
          browseDirectories
          initialPath="/"
          locations={locations}
          selectedLocation={selectedLocation}
          onLocationChange={() => {}}
          remoteWorkerTarget={remoteWorkerTarget}
        />
      </I18nProvider>
    );

    await act(async () => {
      root.render(renderDialog('https://remote-pc.example:4170'));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(
      document.querySelector('[data-testid="workspace-target-local"]'),
    ).toBeNull();

    await act(async () => {
      root.render(renderDialog(window.location.origin));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(
      document.querySelector('[data-testid="workspace-target-local"]'),
    ).not.toBeNull();
  });

  it('restores focus to returnFocusRef on close and uses isPageOriginDaemon for catalog writes', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'New workspace trigger';
    document.body.appendChild(trigger);
    trigger.focus();
    const node = makeWorkerNode();
    const client = {
      createWorkspace: vi.fn(),
    } as unknown as WorkerGatewayClient;
    const returnFocusRef = { current: trigger as HTMLElement };

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <WorkerWorkspaceBindDialog
              open
              onOpenChange={() => {}}
              node={node}
              client={client}
              returnFocusRef={returnFocusRef}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <WorkerWorkspaceBindDialog
              open={false}
              onOpenChange={() => {}}
              node={node}
              client={client}
              returnFocusRef={returnFocusRef}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 80));
    });
    await flushMicrotasks();
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger), {
      timeout: 2000,
      interval: 25,
    });

    expect(isPageOriginDaemon('https://fanout-remote.example:4170')).toBe(
      false,
    );
    expect(isPageOriginDaemon(window.location.origin)).toBe(true);
  });

  it('blocks user close while createBusy and completes normally when create resolves', async () => {
    const node = makeWorkerNode();
    let resolveCreate: ((value: PersonalWorkspaceRecord) => void) | undefined;
    const createWorkspace = vi.fn(
      () =>
        new Promise<PersonalWorkspaceRecord>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const client = { createWorkspace } as unknown as WorkerGatewayClient;
    const onOpenChange = vi.fn();
    const onCreated = vi.fn();

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <WorkerWorkspaceBindDialog
              open
              onOpenChange={onOpenChange}
              node={node}
              client={client}
              onWorkspaceCreated={onCreated}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    const dialog = document.querySelector(
      '[data-testid="worker-workspace-bind-dialog"]',
    )!;
    const form = dialog.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await new Promise((r) => setTimeout(r, 10));
    });
    const footerCancel = dialog.querySelector<HTMLButtonElement>(
      '[data-testid="worker-bind-close"]',
    )!;
    expect(footerCancel.disabled).toBe(true);
    await act(async () => {
      (
        dialog.querySelector('[data-slot="dialog-close"]') as HTMLButtonElement
      ).click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(onOpenChange).not.toHaveBeenCalled();

    await act(async () => {
      resolveCreate?.(makePersonalWorkspace());
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it('falls back to an enabled sibling control when preferred returnFocus target is disabled at close', async () => {
    const wrap = document.createElement('div');
    const preferred = document.createElement('button');
    preferred.textContent = 'Preferred disabled trigger';
    const sibling = document.createElement('button');
    sibling.textContent = 'Enabled sibling';
    wrap.appendChild(preferred);
    wrap.appendChild(sibling);
    document.body.appendChild(wrap);
    const node = makeWorkerNode();
    const client = {
      createWorkspace: vi.fn(),
    } as unknown as WorkerGatewayClient;
    const returnFocusRef = { current: preferred as HTMLElement };

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <WorkerWorkspaceBindDialog
              open
              onOpenChange={() => {}}
              node={node}
              client={client}
              returnFocusRef={returnFocusRef}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    preferred.disabled = true;
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <WorkerWorkspaceBindDialog
              open={false}
              onOpenChange={() => {}}
              node={node}
              client={client}
              returnFocusRef={returnFocusRef}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 80));
    });
    await flushMicrotasks();
    await vi.waitFor(() => expect(document.activeElement).toBe(sibling), {
      timeout: 2000,
      interval: 25,
    });
    expect(document.activeElement).not.toBe(document.body);
  });

  it('skips aria-hidden preferred button and uses locale-independent data hook without falling to body', async () => {
    const hiddenWrap = document.createElement('div');
    hiddenWrap.setAttribute('aria-hidden', 'true');
    const preferred = document.createElement('button');
    hiddenWrap.appendChild(preferred);
    document.body.appendChild(hiddenWrap);

    const hookBtn = document.createElement('button');
    hookBtn.setAttribute('data-add-workspace-trigger', 'true');
    hookBtn.setAttribute('aria-label', '添加工作区');
    hookBtn.textContent = '添加工作区';
    document.body.appendChild(hookBtn);

    const node = makeWorkerNode();
    const client = {
      createWorkspace: vi.fn(),
    } as unknown as WorkerGatewayClient;
    const returnFocusRef = { current: preferred as HTMLElement };

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="zh-CN">
            <WorkerWorkspaceBindDialog
              open
              onOpenChange={() => {}}
              node={node}
              client={client}
              returnFocusRef={returnFocusRef}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="zh-CN">
            <WorkerWorkspaceBindDialog
              open={false}
              onOpenChange={() => {}}
              node={node}
              client={client}
              returnFocusRef={returnFocusRef}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 80));
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(hookBtn), {
      timeout: 2000,
      interval: 25,
    });
  });

  it('groups allowed roots with path input and updates isolation hint and create summary', async () => {
    const node = makeWorkerNode({
      displayName: 'orangepi6plus',
      allowedRoots: ['/root/Work'],
    });
    const client = {
      createWorkspace: vi.fn(),
    } as unknown as WorkerGatewayClient;

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="zh-CN">
            <WorkerWorkspaceBindDialog
              open
              onOpenChange={() => {}}
              node={node}
              client={client}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    const input = portal.querySelector<HTMLInputElement>(
      '#worker-workspace-path',
    )!;
    expect(input.getAttribute('aria-describedby')).toBe(
      'worker-workspace-path-hint',
    );
    expect(portal.textContent).toContain('允许的根目录');

    const rootButton = Array.from(
      portal.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent === '/root/Work')!;
    expect(rootButton.getAttribute('aria-pressed')).toBe('true');
    act(() => {
      setInputValue(input, '/root/Work/project-a');
    });
    expect(rootButton.getAttribute('aria-pressed')).toBe('false');

    const isolationHint = portal.querySelector(
      '[data-testid="workspace-isolation-hint"]',
    );
    expect(isolationHint?.textContent).toContain('前台 Shell');
    const summary = portal.querySelector(
      '[data-testid="workspace-create-summary"]',
    );
    expect(summary?.textContent).toContain('/root/Work/project-a');
    expect(summary?.textContent).toContain('会话隔离');

    act(() => {
      portal
        .querySelector<HTMLButtonElement>('[data-isolation="workspace"]')!
        .click();
    });
    expect(isolationHint?.textContent).toContain('仅支持文件');
    expect(summary?.textContent).toContain('工作区隔离');
    expect(summary?.textContent).toContain('orangepi6plus');
  });

  it('blocks creation and hides the summary after a failed probe until the path changes', async () => {
    const node = makeWorkerNode({
      displayName: 'orangepi6plus',
      allowedRoots: ['/root/Work'],
    });
    const probeDirectory = vi.fn().mockResolvedValue({
      exists: false,
      isDirectory: false,
      allowed: false,
      reason: 'outside_allowed_roots',
    });
    const createWorkspace = vi.fn();
    const client = {
      probeDirectory,
      createWorkspace,
    } as unknown as WorkerGatewayClient;

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <WorkerWorkspaceBindDialog
              open
              onOpenChange={() => {}}
              node={node}
              client={client}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    const input = portal.querySelector<HTMLInputElement>(
      '#worker-workspace-path',
    )!;
    expect(
      portal.querySelector('[data-testid="workspace-create-summary"]'),
    ).not.toBeNull();
    act(() => {
      setInputValue(input, '/etc/secret');
    });
    await act(async () => {
      Array.from(portal.querySelectorAll('button'))
        .find((b) => b.textContent?.trim() === 'Probe directory')!
        .click();
      await new Promise((r) => setTimeout(r, 20));
    });

    const summary = () =>
      portal.querySelector('[data-testid="workspace-create-summary"]');
    const submit = portal.querySelector<HTMLButtonElement>(
      'form button[type="submit"]',
    )!;
    expect(summary()).toBeNull();
    expect(submit.disabled).toBe(true);
    await act(async () => {
      submit.form!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(createWorkspace).not.toHaveBeenCalled();

    act(() => {
      setInputValue(input, '/root/Work/project-a');
    });
    expect(submit.disabled).toBe(false);
    expect(summary()?.textContent).toContain('/root/Work/project-a');
  });

  it('blocks creation when a probed canonical path cannot be represented', async () => {
    const node = makeWorkerNode({
      displayName: 'orangepi6plus',
      allowedRoots: ['/root/Work'],
    });
    const probeDirectory = vi
      .fn()
      .mockResolvedValueOnce({
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: 'x'.repeat(1100),
      })
      .mockResolvedValueOnce({
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: '   ',
      });
    const client = {
      probeDirectory,
      createWorkspace: vi.fn(),
    } as unknown as WorkerGatewayClient;

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <WorkerWorkspaceBindDialog
              open
              onOpenChange={() => {}}
              node={node}
              client={client}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    const input = portal.querySelector<HTMLInputElement>(
      '#worker-workspace-path',
    )!;
    const submit = portal.querySelector<HTMLButtonElement>(
      'form button[type="submit"]',
    )!;
    const probe = async () => {
      await act(async () => {
        Array.from(portal.querySelectorAll('button'))
          .find((b) => b.textContent?.trim() === 'Probe directory')!
          .click();
        await new Promise((r) => setTimeout(r, 20));
      });
    };

    await probe();
    expect(
      portal.querySelector('[data-testid="workspace-create-summary"]'),
    ).toBeNull();
    expect(submit.disabled).toBe(true);
    expect(portal.textContent).toContain('1024');

    act(() => {
      setInputValue(input, '/root/Work/other');
    });
    await probe();
    expect(
      portal.querySelector('[data-testid="workspace-create-summary"]'),
    ).toBeNull();
    expect(submit.disabled).toBe(true);
  });

  it('keeps creation blocked while re-probing and previews the canonical path', async () => {
    const node = makeWorkerNode({
      displayName: 'orangepi6plus',
      allowedRoots: ['/root/Work'],
    });
    let resolveProbe!: (value: unknown) => void;
    const probeDirectory = vi
      .fn()
      .mockResolvedValueOnce({
        exists: false,
        isDirectory: false,
        allowed: false,
        reason: 'outside_allowed_roots',
      })
      .mockImplementationOnce(
        () => new Promise((resolve) => (resolveProbe = resolve)),
      );
    const client = {
      probeDirectory,
      createWorkspace: vi.fn(),
    } as unknown as WorkerGatewayClient;

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <WorkerWorkspaceBindDialog
              open
              onOpenChange={() => {}}
              node={node}
              client={client}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    const input = portal.querySelector<HTMLInputElement>(
      '#worker-workspace-path',
    )!;
    const submit = portal.querySelector<HTMLButtonElement>(
      'form button[type="submit"]',
    )!;
    const probe = async () => {
      await act(async () => {
        Array.from(portal.querySelectorAll('button'))
          .find((b) => b.textContent?.trim() === 'Probe directory')!
          .click();
        await new Promise((r) => setTimeout(r, 20));
      });
    };

    act(() => {
      setInputValue(input, '/root/alias');
    });
    await probe();
    expect(submit.disabled).toBe(true);

    await probe();
    expect(submit.disabled).toBe(true);
    expect(
      portal.querySelector('[data-testid="workspace-create-summary"]'),
    ).toBeNull();

    await act(async () => {
      resolveProbe({
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: '/root/Work/actual',
      });
      await new Promise((r) => setTimeout(r, 20));
    });
    const summary = portal.querySelector(
      '[data-testid="workspace-create-summary"]',
    );
    expect(summary?.textContent).toContain('/root/Work/actual');
    expect(summary?.className).toContain('max-h-16');
    expect(submit.disabled).toBe(false);
  });

  it('blocks creation after a probe request fails and explains an over-long path', async () => {
    const node = makeWorkerNode({
      displayName: 'orangepi6plus',
      allowedRoots: ['/root/Work'],
    });
    const client = {
      probeDirectory: vi.fn().mockRejectedValue(new Error('gateway down')),
      createWorkspace: vi.fn(),
    } as unknown as WorkerGatewayClient;

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <WorkerWorkspaceBindDialog
              open
              onOpenChange={() => {}}
              node={node}
              client={client}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    const input = portal.querySelector<HTMLInputElement>(
      '#worker-workspace-path',
    )!;
    const submit = portal.querySelector<HTMLButtonElement>(
      'form button[type="submit"]',
    )!;
    act(() => {
      setInputValue(input, '/root/Work/app');
    });
    await act(async () => {
      Array.from(portal.querySelectorAll('button'))
        .find((b) => b.textContent?.trim() === 'Probe directory')!
        .click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(
      portal.querySelector('[data-testid="workspace-create-summary"]'),
    ).toBeNull();
    expect(submit.disabled).toBe(true);

    act(() => {
      portal
        .querySelector<HTMLButtonElement>('[data-isolation="workspace"]')!
        .click();
    });
    expect(portal.textContent).toContain('gateway down');
    expect(submit.disabled).toBe(true);

    act(() => {
      setInputValue(input, '/root/Work/other');
    });
    expect(submit.disabled).toBe(false);

    act(() => {
      setInputValue(input, `/${'a'.repeat(1025)}`);
    });
    expect(submit.disabled).toBe(true);
    expect(portal.textContent).toContain('1024');
  });

  it('keeps a failed probe when the already-selected root is clicked again', async () => {
    const node = makeWorkerNode({
      displayName: 'orangepi6plus',
      allowedRoots: ['/root/Work'],
    });
    const client = {
      probeDirectory: vi.fn().mockResolvedValue({
        exists: false,
        isDirectory: false,
        allowed: false,
        reason: 'outside_allowed_roots',
      }),
      createWorkspace: vi.fn(),
    } as unknown as WorkerGatewayClient;

    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            <WorkerWorkspaceBindDialog
              open
              onOpenChange={() => {}}
              node={node}
              client={client}
            />
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    const submit = portal.querySelector<HTMLButtonElement>(
      'form button[type="submit"]',
    )!;
    await act(async () => {
      Array.from(portal.querySelectorAll('button'))
        .find((b) => b.textContent?.trim() === 'Probe directory')!
        .click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(submit.disabled).toBe(true);

    await act(async () => {
      Array.from(portal.querySelectorAll('button'))
        .find((b) => b.textContent?.trim() === '/root/Work')!
        .click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(submit.disabled).toBe(true);
    expect(
      portal.querySelector('[data-testid="workspace-create-summary"]'),
    ).toBeNull();
    expect(portal.textContent).toContain('outside the worker');
  });

  it('localizes every worker directory rejection code in both languages', () => {
    const codes = [
      'outside_allowed_roots',
      'not_found',
      'path_not_found',
      'not_a_directory',
      'invalid_path',
      'path_unreadable',
      'directory_unreadable',
      'no_allowed_roots_configured',
      'path_unsupported',
      'local_policy_denied',
      'path_too_long',
      'path_exceeds_1024_characters',
    ];
    for (const code of codes) {
      expect(
        COMPUTE_NODES_MESSAGES_EN.workspaceProbeBlocked(code),
      ).not.toContain(code);
      expect(COMPUTE_NODES_MESSAGES_EN.workspaceProbeBlocked(code)).toMatch(
        /[A-Za-z]/,
      );
      expect(
        COMPUTE_NODES_MESSAGES_ZH.workspaceProbeBlocked(code),
      ).not.toContain(code);
      expect(COMPUTE_NODES_MESSAGES_ZH.workspaceProbeBlocked(code)).toMatch(
        /[\u4e00-\u9fff]/,
      );
    }
  });
});
