/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useCallback, useMemo, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
} from '../managed/managed-agent-provider';
import {
  type ManagedSidebarHostFilters,
  type ManagedSidebarSnapshot,
  type ManagedSidebarWorkspaceOrder,
} from '../managed/managed-sidebar-bridge';
import { ManagedSheetContext } from '../managed/ManagedStandaloneSidebar';
import { ManagedWorkspaceNavigation } from '../managed/ManagedWorkspaceNavigation';
import { flushReact } from '../../test/reactHarness';
import {
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  installSidebarDomShims,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

const mocks = createSidebarMocks({
  connection: { capabilities: undefined },
});
const { connection, workspace, refreshSessionCatalogQueries } = mocks;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useStreamingState: () => 'idle',
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
    toggleSessionPinned: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries: () => [],
}));

vi.mock('../../live/live-presence', () => ({
  useLivePresence: () => null,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');
const { default: styles } = await import('./WebShellSidebar.module.css');

installSidebarDomShims();

function slotsKey(provider: ManagedAgentProvider) {
  return `qwen.web-shell.sidebar.mixed-workspace-slots:${JSON.stringify([window.location.origin, provider.storageKey])}`;
}

function managedWs(id: string, displayName: string): ManagedAgentWorkspace {
  return {
    workspaceId: id,
    displayName,
    state: 'active',
    canCreateSession: true,
    sessionCount: 0,
  };
}

function dispatchDrag(
  element: Element,
  type: string,
  transfer: {
    effectAllowed: string;
    dropEffect: string;
    setData: ReturnType<typeof vi.fn>;
  },
  clientY = 0,
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: transfer });
  Object.defineProperty(event, 'clientY', { value: clientY });
  act(() => {
    element.dispatchEvent(event);
  });
}

describe('WebShellSidebar hybrid local + managed workspace ordering', () => {
  let container: HTMLDivElement;
  let root: Root;
  let onError: ReturnType<typeof vi.fn>;
  let daemonGetOrder: ReturnType<typeof vi.fn>;
  let daemonSetOrder: ReturnType<typeof vi.fn>;
  let managedGetOrder: ReturnType<typeof vi.fn>;
  let managedSetOrder: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    onError = vi.fn();
    daemonGetOrder = vi.fn().mockResolvedValue({ cwds: [] });
    daemonSetOrder = vi.fn(async (cwds: string[]) => ({ cwds }));
    managedGetOrder = vi.fn().mockResolvedValue([]);
    managedSetOrder = vi.fn(async (ids: readonly string[]) => [...ids]);

    const capabilities = {
      qwenCodeVersion: '1.2.3',
      features: [
        'multi_workspace_sessions',
        'workspace_order',
        'session_archive',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/tmp/alpha-local',
          displayName: 'Alpha Local',
          primary: true,
          trusted: true,
        },
        {
          id: 'second',
          cwd: '/tmp/zulu-local',
          displayName: 'Zulu Local',
          primary: false,
          trusted: true,
        },
      ],
    } satisfies NonNullable<typeof workspace.capabilities>;

    workspace.capabilities = capabilities;
    connection.capabilities = capabilities;
    connection.workspaceCwd = '/tmp/alpha-local';
    workspace.client.getWorkspaceOrder = daemonGetOrder;
    workspace.client.setWorkspaceOrder = daemonSetOrder;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function combinedOrderInDom(): string[] {
    return [
      ...container.querySelectorAll<HTMLElement>(
        '[data-sidebar-workspace], [data-sidebar-managed-workspace]',
      ),
    ].map((node) => {
      const local = node.getAttribute('data-sidebar-workspace');
      return local
        ? `local:${local}`
        : `managed:${node.getAttribute('data-sidebar-managed-workspace')}`;
    });
  }

  function makeManagedProvider(
    items: ManagedAgentWorkspace[] = [
      managedWs('ws-beta', 'Beta Cloud'),
      managedWs('ws-delta', 'Delta Cloud'),
    ],
  ): ManagedAgentProvider {
    return {
      storageKey: 'managed:hybrid-test',
      workspaceBinding: {
        list: vi.fn().mockResolvedValue({
          data: items,
          supported: true,
          workspaceOrder: true,
        }),
        get: vi.fn(),
        getOrder: managedGetOrder,
        setOrder: managedSetOrder,
      },
    } as unknown as ManagedAgentProvider;
  }

  async function renderHybrid(
    provider: ManagedAgentProvider,
    options: { touch?: boolean } = {},
  ) {
    function HybridHarness() {
      const [hostFilters, setHostFilters] =
        useState<ManagedSidebarHostFilters>();
      const [knownWorkspaces, setKnownWorkspaces] = useState<
        ManagedAgentWorkspace[]
      >([]);
      const [managedOrder, setManagedOrder] =
        useState<ManagedSidebarWorkspaceOrder>();
      const onWorkspacesChange = useCallback(
        (items: ManagedAgentWorkspace[]) => setKnownWorkspaces(items),
        [],
      );
      const snapshot = useMemo<ManagedSidebarSnapshot>(
        () => ({
          workspaces: knownWorkspaces.map((ws) => ({
            workspaceId: ws.workspaceId,
            label: ws.displayName || ws.workspaceId,
          })),
          workspaceOrder: managedOrder,
          searchCandidates: [],
        }),
        [knownWorkspaces, managedOrder],
      );
      return (
        <I18nProvider language="en">
          <ManagedSheetContext.Provider value={options.touch === true}>
            <WebShellSidebar
              collapsed={false}
              mobileOpen={false}
              onCollapsedChange={vi.fn()}
              onMobileClose={vi.fn()}
              onError={onError}
              onOpenSettings={vi.fn()}
              onOpenPlugins={vi.fn()}
              onOpenChannels={vi.fn()}
              onOpenDaemonStatus={vi.fn()}
              onOpenScheduledTasks={vi.fn()}
              onOpenWorkflows={vi.fn()}
              onOpenGoals={vi.fn()}
              onOpenSessions={vi.fn()}
              onOpenSplitView={vi.fn()}
              onNewSession={vi.fn()}
              onLoadSession={vi.fn()}
              theme="dark"
              onThemeChange={vi.fn()}
              managedSidebarSnapshot={snapshot}
              onManagedHostFiltersChange={setHostFilters}
              managedWorkspaces={
                <ManagedWorkspaceNavigation
                  provider={provider}
                  clientId="client-1"
                  sessions={[]}
                  active
                  search=""
                  revision={0}
                  mixed={hostFilters?.mixed === true}
                  workspaceTargets={hostFilters?.workspaceTargets}
                  hostReorder={hostFilters?.workspaceReorder}
                  onWorkspaceOrderChange={setManagedOrder}
                  onWorkspacesChange={onWorkspacesChange}
                  onSelectWorkspace={vi.fn()}
                  onSelectSession={vi.fn()}
                />
              }
            />
          </ManagedSheetContext.Provider>
        </I18nProvider>
      );
    }
    act(() => root.render(<HybridHarness />));
    await flushReact();
    await flushReact();
  }

  const alpha = 'local:/tmp/alpha-local';
  const zulu = 'local:/tmp/zulu-local';
  const beta = 'managed:ws-beta';
  const delta = 'managed:ws-delta';

  function slot(key: string) {
    const [kind, id] = key.split(':');
    const attr = kind === 'local' ? 'workspace' : 'managed-workspace';
    return container.querySelector<HTMLElement>(
      `[data-sidebar-${attr}="${id}"]`,
    )!;
  }

  function title(key: string) {
    return slot(key).querySelector<HTMLButtonElement>('button[aria-expanded]')!;
  }

  async function dragOnto(
    from: string,
    to: string,
    half: 'before' | 'after' = 'before',
  ) {
    const transfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
    const source = slot(from).querySelector('[draggable="true"]')!;
    dispatchDrag(source, 'dragstart', transfer);
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(title(alpha).getAttribute('aria-expanded')).toBe('false');
    expect(title(beta).getAttribute('aria-expanded')).toBe('false');

    const target = slot(to);
    const dropZone = to.startsWith('managed:')
      ? target.firstElementChild!
      : target;
    dropZone.getBoundingClientRect = () => new DOMRect(0, 0, 100, 20);
    const clientY = half === 'before' ? 3 : 17;
    dispatchDrag(title(to), 'dragover', transfer, clientY);
    expect(
      target.classList.contains(
        half === 'before'
          ? styles.workspaceDropBefore
          : styles.workspaceDropAfter,
      ),
    ).toBe(true);
    dispatchDrag(title(to), 'drop', transfer, clientY);
    await flushReact();
  }

  it('collapses both sources and saves only the changed managed order and browser slots', async () => {
    const provider = makeManagedProvider();
    await renderHybrid(provider);
    expect(combinedOrderInDom()).toEqual([alpha, beta, delta, zulu]);
    await dragOnto(delta, alpha);
    expect(combinedOrderInDom()).toEqual([delta, alpha, beta, zulu]);
    expect(daemonSetOrder).not.toHaveBeenCalled();
    expect(managedSetOrder).toHaveBeenCalledWith(['ws-delta', 'ws-beta'], {
      clientId: 'client-1',
      signal: expect.any(AbortSignal),
    });
    expect(localStorage.getItem(slotsKey(provider))).toBe(
      JSON.stringify(['managed', 'local', 'managed', 'local']),
    );
  });

  it('accepts a local drop on the managed portal title without writing either server order', async () => {
    const provider = makeManagedProvider();
    await renderHybrid(provider);
    await dragOnto(zulu, beta);
    expect(combinedOrderInDom()).toEqual([alpha, zulu, beta, delta]);
    expect(daemonSetOrder).not.toHaveBeenCalled();
    expect(managedSetOrder).not.toHaveBeenCalled();
    expect(localStorage.getItem(slotsKey(provider))).toBe(
      JSON.stringify(['local', 'local', 'managed', 'managed']),
    );
  });

  it('preserves unloaded IDs when dropping a managed row on another portal title', async () => {
    managedGetOrder.mockResolvedValue(['ws-beta', 'ws-delta', 'ws-page2']);
    await renderHybrid(makeManagedProvider());
    await dragOnto(delta, beta);
    expect(combinedOrderInDom()).toEqual([alpha, delta, beta, zulu]);
    expect(daemonSetOrder).not.toHaveBeenCalled();
    expect(managedSetOrder).toHaveBeenCalledWith(
      ['ws-delta', 'ws-beta', 'ws-page2'],
      { clientId: 'client-1', signal: expect.any(AbortSignal) },
    );
  });

  it('omits removed projects still present in the cached daemon order', async () => {
    daemonGetOrder.mockResolvedValue({
      cwds: ['/tmp/alpha-local', '/tmp/removed', '/tmp/zulu-local'],
    });
    await renderHybrid(makeManagedProvider());
    await dragOnto(zulu, alpha);
    expect(daemonSetOrder).toHaveBeenCalledExactlyOnceWith([
      '/tmp/zulu-local',
      '/tmp/alpha-local',
    ]);
    expect(combinedOrderInDom()).toEqual([zulu, alpha, beta, delta]);
    expect(managedSetOrder).not.toHaveBeenCalled();
  });

  it('preserves the previous layout when unmount cancels a managed save', async () => {
    const provider = makeManagedProvider();
    const key = slotsKey(provider);
    const initial = JSON.stringify(['local', 'managed', 'managed', 'local']);
    localStorage.setItem(key, initial);
    managedSetOrder.mockImplementationOnce(
      (_, { signal }: { signal: AbortSignal }) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        ),
    );
    await renderHybrid(provider);
    await dragOnto(delta, alpha);
    expect(combinedOrderInDom()).toEqual([delta, alpha, beta, zulu]);
    expect(managedSetOrder).toHaveBeenCalledOnce();
    await act(async () => root.render(null));
    expect(managedSetOrder.mock.calls[0]![1].signal.aborted).toBe(true);
    expect(localStorage.getItem(key)).toBe(initial);
    expect(onError).not.toHaveBeenCalled();
    await renderHybrid(provider);
    expect(combinedOrderInDom()).toEqual([alpha, beta, delta, zulu]);
  });

  it('still saves local reorders when loading managed order fails', async () => {
    managedGetOrder.mockRejectedValueOnce(new Error('order unavailable'));
    await renderHybrid(makeManagedProvider());
    await dragOnto(zulu, alpha);
    expect(combinedOrderInDom()).toEqual([zulu, alpha, beta, delta]);
    expect(daemonSetOrder).toHaveBeenCalledWith([
      '/tmp/zulu-local',
      '/tmp/alpha-local',
    ]);
    expect(managedSetOrder).not.toHaveBeenCalled();
  });

  async function moveItem(label: string, item: 'Move up' | 'Move down') {
    const actions = container.querySelector<HTMLButtonElement>(
      `button[aria-label="Workspace actions: ${label}"]`,
    )!;
    act(() => {
      actions.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flushReact();
    const move = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((button) => button.textContent?.trim() === item)!;
    act(() => move.click());
    await flushReact();
  }

  it('moves across sources without RPCs and rolls back a rejected managed reorder', async () => {
    const failure = new Error('server down');
    managedSetOrder.mockRejectedValueOnce(failure);
    const provider = makeManagedProvider();
    await renderHybrid(provider, { touch: true });
    await moveItem('Beta Cloud', 'Move up');
    expect(combinedOrderInDom()).toEqual([beta, alpha, delta, zulu]);
    await moveItem('Delta Cloud', 'Move up');
    expect(combinedOrderInDom()).toEqual([beta, delta, alpha, zulu]);
    expect(daemonSetOrder).not.toHaveBeenCalled();
    expect(managedSetOrder).not.toHaveBeenCalled();

    await moveItem('Delta Cloud', 'Move up');
    expect(managedSetOrder).toHaveBeenCalledTimes(1);
    expect(managedSetOrder).toHaveBeenCalledWith(['ws-delta', 'ws-beta'], {
      clientId: 'client-1',
      signal: expect.any(AbortSignal),
    });
    expect(daemonSetOrder).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ cause: failure }),
      expect.stringContaining('workspace order'),
    );
    expect(combinedOrderInDom()).toEqual([beta, delta, alpha, zulu]);
    expect(localStorage.getItem(slotsKey(provider))).toBe(
      JSON.stringify(['managed', 'managed', 'local', 'local']),
    );
  });

  it('reconciles server-side managed workspace reorder on reload while preserving mixed slot layout', async () => {
    const provider = makeManagedProvider();
    localStorage.setItem(
      slotsKey(provider),
      JSON.stringify(['managed', 'local', 'managed', 'local']),
    );
    managedGetOrder.mockResolvedValue(['ws-delta', 'ws-beta']);
    daemonGetOrder.mockResolvedValue({
      cwds: ['/tmp/zulu-local', '/tmp/alpha-local'],
    });

    await renderHybrid(provider);

    expect(combinedOrderInDom()).toEqual([delta, zulu, beta, alpha]);
  });

  it('drops below the target half and moves a row down', async () => {
    const provider = makeManagedProvider();
    await renderHybrid(provider);
    await dragOnto(alpha, beta, 'after');
    expect(combinedOrderInDom()).toEqual([beta, alpha, delta, zulu]);
    expect(daemonSetOrder).not.toHaveBeenCalled();
    expect(managedSetOrder).not.toHaveBeenCalled();
    expect(localStorage.getItem(slotsKey(provider))).toBe(
      JSON.stringify(['managed', 'local', 'managed', 'local']),
    );

    await moveItem('Beta Cloud', 'Move down');
    expect(combinedOrderInDom()).toEqual([alpha, beta, delta, zulu]);
    expect(managedSetOrder).not.toHaveBeenCalled();

    await moveItem('Beta Cloud', 'Move down');
    expect(combinedOrderInDom()).toEqual([alpha, delta, beta, zulu]);
    expect(managedSetOrder).toHaveBeenCalledExactlyOnceWith(
      ['ws-delta', 'ws-beta'],
      { clientId: 'client-1', signal: expect.any(AbortSignal) },
    );
    expect(daemonSetOrder).not.toHaveBeenCalled();
  });

  it('disables workspace reordering while search is open', async () => {
    const provider = makeManagedProvider();
    await renderHybrid(provider);
    expect(container.querySelectorAll('[draggable="true"]')).toHaveLength(4);

    const search = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search sessions"]',
    )!;
    act(() => search.click());
    await flushReact();
    expect(combinedOrderInDom()).toEqual([alpha, beta, delta, zulu]);
    expect(container.querySelectorAll('[draggable="true"]')).toHaveLength(0);
    const localMenu = container
      .querySelector('[data-sidebar-workspace="/tmp/alpha-local"]')!
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Workspace actions"]',
      )!;
    act(() => {
      localMenu.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flushReact();
    const labels = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].map((item) => item.textContent?.trim());
    expect(labels.length).toBeGreaterThan(0);
    expect(labels).not.toContain('Move up');
    expect(labels).not.toContain('Move down');
  });

  it('offers no reordering under a workspace filter', async () => {
    window.localStorage.setItem(
      `web-shell:workspace-filter:${window.location.origin}`,
      'workspace:/tmp/alpha-local',
    );
    await renderHybrid(makeManagedProvider());
    expect(combinedOrderInDom()).toEqual([alpha]);
    expect(container.querySelectorAll('[draggable="true"]')).toHaveLength(0);
  });
});
