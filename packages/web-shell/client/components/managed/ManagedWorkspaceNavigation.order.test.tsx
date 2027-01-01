/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { flushReact } from '../../test/reactHarness';
import sidebarStyles from '../sidebar/WebShellSidebar.module.css';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
} from './managed-agent-provider';
import type {
  ManagedSidebarHostReorder,
  ManagedSidebarWorkspaceOrder,
} from './managed-sidebar-bridge';
import { ManagedSheetContext } from './ManagedStandaloneSidebar';
import { notifyManagedWorkspaceRefresh } from './local-workspace-managed-import-state';
import { ManagedWorkspaceNavigation } from './ManagedWorkspaceNavigation';
import { readManagedWorkspaceOrder } from './use-managed-workspace-order';

function workspace(id: string, displayName: string): ManagedAgentWorkspace {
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

describe('ManagedWorkspaceNavigation standalone workspace ordering', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function managedOrderInDom(): string[] {
    return [
      ...container.querySelectorAll<HTMLElement>(
        '[data-sidebar-managed-workspace]',
      ),
    ].map((node) => node.getAttribute('data-sidebar-managed-workspace')!);
  }

  function makeProvider(
    options: {
      workspaces?: ManagedAgentWorkspace[];
      serverSupported?: boolean;
      initialOrder?: string[];
      setOrder?: ReturnType<typeof vi.fn>;
    } = {},
  ) {
    const items = options.workspaces ?? [
      workspace('ws-alpha', 'Alpha'),
      workspace('ws-beta', 'Beta'),
      workspace('ws-gamma', 'Gamma'),
    ];
    const getOrder = vi.fn().mockResolvedValue(options.initialOrder ?? []);
    const setOrder =
      options.setOrder ??
      vi
        .fn()
        .mockImplementation((ids: readonly string[]) =>
          Promise.resolve([...ids]),
        );
    const provider = {
      storageKey: 'managed:test-order',
      workspaceBinding: {
        list: vi.fn().mockResolvedValue({
          data: items,
          supported: true,
          workspaceOrder: options.serverSupported ?? true,
        }),
        get: vi.fn(),
        getOrder,
        setOrder,
      },
    } as unknown as ManagedAgentProvider;
    return { provider, getOrder, setOrder };
  }

  async function renderNav(
    provider: ManagedAgentProvider,
    options: {
      touch?: boolean;
      search?: string;
      hostReorder?: ManagedSidebarHostReorder;
      workspaceTargets?: Map<string, HTMLElement>;
      scrollContainerRef?: RefObject<HTMLElement | null>;
      onWorkspaceOrderChange?: (handle: ManagedSidebarWorkspaceOrder) => void;
    } = {},
  ) {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ManagedSheetContext.Provider value={options.touch === true}>
            <ManagedWorkspaceNavigation
              provider={provider}
              hostReorder={options.hostReorder}
              workspaceTargets={options.workspaceTargets}
              scrollContainerRef={options.scrollContainerRef}
              onWorkspaceOrderChange={options.onWorkspaceOrderChange}
              clientId="client-1"
              sessions={[
                {
                  sessionId: 's-1',
                  title: 'Alpha task',
                  workspace: { workspaceId: 'ws-alpha' },
                  status: 'idle',
                  createdAt: 1,
                  updatedAt: 1,
                } as never,
              ]}
              active
              search={options.search ?? ''}
              revision={0}
              onSelectWorkspace={vi.fn()}
              onSelectSession={vi.fn()}
            />
          </ManagedSheetContext.Provider>
        </I18nProvider>,
      );
    });
    await flushReact();
  }

  function makeHostReorder(): ManagedSidebarHostReorder {
    return {
      canReorder: true,
      dragging: false,
      orderKeys: [],
      onDragStart: vi.fn(),
      onDragEnd: vi.fn(),
      getMoveActions: () => ({}),
      getDropTargetProps: () => ({}),
    };
  }

  it('routes events from inside a portal row to the host drop target', async () => {
    const { provider } = makeProvider();
    const target = document.createElement('div');
    document.body.append(target);
    const record = vi.fn();
    try {
      await renderNav(provider, {
        workspaceTargets: new Map([['ws-beta', target]]),
        hostReorder: {
          ...makeHostReorder(),
          getDropTargetProps: (id) => ({
            onDragOver: () => record(id, 'over'),
            onDragLeave: () => record(id, 'leave'),
            onDrop: () => record(id, 'drop'),
          }),
        },
      });
      const row = target.querySelector('button')!;
      const transfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
      for (const type of ['dragover', 'dragleave', 'drop']) {
        dispatchDrag(row, type, transfer);
      }
      expect(record.mock.calls).toEqual([
        ['ws-beta', 'over'],
        ['ws-beta', 'leave'],
        ['ws-beta', 'drop'],
      ]);
    } finally {
      target.remove();
    }
  });

  it('reports mixed read failures but lets the host handle save failures', async () => {
    const first = makeProvider();
    first.getOrder.mockRejectedValueOnce(new Error('offline'));
    const hostReorder = makeHostReorder();
    let current!: ManagedSidebarWorkspaceOrder;
    const options = {
      hostReorder,
      onWorkspaceOrderChange: (handle: ManagedSidebarWorkspaceOrder) => {
        current = handle;
      },
    };
    await renderNav(first.provider, options);
    expect(current.canReorder).toBe(false);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'workspace order',
    );
    const second = makeProvider();
    second.setOrder.mockRejectedValueOnce(new Error('save failed'));
    await renderNav(second.provider, options);
    await act(async () => {
      await expect(current.saveOrder(['ws-beta'])).rejects.toThrow(
        'save failed',
      );
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('invalidates stale saves and waits for discovery after a provider change', async () => {
    const first = makeProvider();
    const delayed = makeProvider();
    vi.mocked(delayed.provider.workspaceBinding!.list).mockReturnValueOnce(
      new Promise(() => {}),
    );
    let current!: ManagedSidebarWorkspaceOrder;
    const onWorkspaceOrderChange = (handle: ManagedSidebarWorkspaceOrder) => {
      current = handle;
    };
    await renderNav(first.provider, { onWorkspaceOrderChange });
    const stale = current;
    expect(stale.scope).toBe(first.provider.storageKey);
    expect(stale.canReorder).toBe(true);
    await renderNav(delayed.provider, { onWorkspaceOrderChange });
    expect(current.ready).toBe(false);
    expect(current.canReorder).toBe(false);
    await current.saveOrder(['ws-beta']);
    await stale.saveOrder(['ws-alpha']);
    expect(first.setOrder).not.toHaveBeenCalled();
    expect(delayed.getOrder).not.toHaveBeenCalled();
    expect(delayed.setOrder).not.toHaveBeenCalled();
    expect(readManagedWorkspaceOrder(delayed.provider.storageKey)).toEqual([]);
  });

  it('loads server-saved workspace order and persists drag-and-drop reordering', async () => {
    const { provider, getOrder, setOrder } = makeProvider({
      initialOrder: ['ws-gamma', 'ws-unloaded-page2', 'ws-alpha', 'ws-beta'],
    });
    await renderNav(provider);
    expect(getOrder).toHaveBeenCalledOnce();
    expect(managedOrderInDom()).toEqual(['ws-gamma', 'ws-alpha', 'ws-beta']);

    const transfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
    const source = container
      .querySelector('[data-sidebar-managed-workspace="ws-beta"]')!
      .querySelector<HTMLElement>('[draggable="true"]')!;
    dispatchDrag(source, 'dragstart', transfer);
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });

    // Dragging collapses managed workspace bodies.
    const alphaToggle = container
      .querySelector('[data-sidebar-managed-workspace="ws-alpha"]')!
      .querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    expect(alphaToggle.getAttribute('aria-expanded')).toBe('false');

    const target = container.querySelector<HTMLElement>(
      '[data-sidebar-managed-workspace="ws-gamma"]',
    )!;
    target.getBoundingClientRect = () => ({
      top: 0,
      height: 20,
      bottom: 20,
      left: 0,
      right: 100,
      width: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    dispatchDrag(target, 'dragover', transfer, 4);
    expect(target.classList.contains(sidebarStyles.workspaceDropBefore)).toBe(
      true,
    );
    dispatchDrag(target, 'drop', transfer, 4);
    await flushReact();

    expect(managedOrderInDom()).toEqual(['ws-beta', 'ws-gamma', 'ws-alpha']);
    expect(setOrder).toHaveBeenCalledWith(
      ['ws-beta', 'ws-unloaded-page2', 'ws-gamma', 'ws-alpha'],
      { clientId: 'client-1', signal: expect.any(AbortSignal) },
    );
  });

  async function openBetaMenu() {
    const triggers = container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Workspace actions: Beta"]',
    );
    expect(triggers).toHaveLength(1);
    await act(async () => {
      triggers[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
  }

  async function moveBeta(label: 'Move up' | 'Move down') {
    await openBetaMenu();
    const item = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((el) => el.textContent?.trim() === label);
    await act(async () => item!.click());
  }

  it('reorders via the existing workspace menu and rolls back on server error', async () => {
    const setOrder = vi
      .fn()
      .mockResolvedValueOnce(['ws-beta', 'ws-alpha', 'ws-gamma'])
      .mockRejectedValueOnce(new Error('save failed'));
    const { provider } = makeProvider({ setOrder });
    await renderNav(provider, { touch: true });
    expect(managedOrderInDom()).toEqual(['ws-alpha', 'ws-beta', 'ws-gamma']);

    await moveBeta('Move up');

    expect(managedOrderInDom()).toEqual(['ws-beta', 'ws-alpha', 'ws-gamma']);
    expect(setOrder).toHaveBeenCalledWith(['ws-beta', 'ws-alpha', 'ws-gamma'], {
      clientId: 'client-1',
      signal: expect.any(AbortSignal),
    });

    // Second move fails -> rolls back order and shows alert.
    await moveBeta('Move down');

    expect(managedOrderInDom()).toEqual(['ws-beta', 'ws-alpha', 'ws-gamma']);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'workspace order',
    );
  });

  it('falls back to localStorage on older servers without capabilities.workspaceOrder', async () => {
    const { provider, getOrder, setOrder } = makeProvider({
      serverSupported: false,
    });
    await renderNav(provider, { touch: true });
    expect(getOrder).not.toHaveBeenCalled();
    expect(managedOrderInDom()).toEqual(['ws-alpha', 'ws-beta', 'ws-gamma']);

    await moveBeta('Move up');

    expect(setOrder).not.toHaveBeenCalled();
    expect(managedOrderInDom()).toEqual(['ws-beta', 'ws-alpha', 'ws-gamma']);
    expect(readManagedWorkspaceOrder('managed:test-order')).toEqual([
      'ws-beta',
      'ws-alpha',
      'ws-gamma',
    ]);
  });

  it('drops the order error once a chained save succeeds', async () => {
    const setOrder = vi
      .fn()
      .mockRejectedValueOnce(new Error('save failed'))
      .mockImplementationOnce((ids: readonly string[]) =>
        Promise.resolve([...ids]),
      );
    const { provider } = makeProvider({ setOrder });
    let current!: ManagedSidebarWorkspaceOrder;
    await renderNav(provider, {
      onWorkspaceOrderChange: (handle) => {
        current = handle;
      },
    });
    let failed!: Promise<boolean>;
    let saved!: Promise<boolean>;
    act(() => {
      failed = current.saveOrder(['ws-beta', 'ws-alpha', 'ws-gamma']);
      saved = current.saveOrder(['ws-beta', 'ws-gamma', 'ws-alpha']);
    });
    await act(async () => {
      await expect(failed).rejects.toThrow('save failed');
      expect(await saved).toBe(true);
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('restores the scroll container after a drag collapses managed bodies', async () => {
    const { provider } = makeProvider();
    const scroll = document.createElement('div');
    document.body.append(scroll);
    try {
      scroll.scrollTop = 150;
      await renderNav(provider, { scrollContainerRef: { current: scroll } });
      const transfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
      const source = container
        .querySelector('[data-sidebar-managed-workspace="ws-beta"]')!
        .querySelector<HTMLElement>('[draggable="true"]')!;
      dispatchDrag(source, 'dragstart', transfer);
      await act(async () => {
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      });
      // Collapsing the bodies clamps the container while the drag runs.
      scroll.scrollTop = 0;

      const target = container.querySelector<HTMLElement>(
        '[data-sidebar-managed-workspace="ws-gamma"]',
      )!;
      target.getBoundingClientRect = () => ({
        top: 0,
        height: 20,
        bottom: 20,
        left: 0,
        right: 100,
        width: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      dispatchDrag(target, 'dragover', transfer, 4);
      dispatchDrag(target, 'drop', transfer, 4);
      await flushReact();

      expect(scroll.scrollTop).toBe(150);
    } finally {
      scroll.remove();
    }
  });

  it('disables reordering while a search query is active', async () => {
    // "a" matches every group label, so the query guard alone decides.
    const { provider } = makeProvider();
    await renderNav(provider, { search: 'a' });
    expect(managedOrderInDom()).toEqual(['ws-alpha', 'ws-beta', 'ws-gamma']);
    expect(container.querySelectorAll('[draggable="true"]')).toHaveLength(0);
    await openBetaMenu();
    const labels = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].map((item) => item.textContent?.trim());
    expect(labels.length).toBeGreaterThan(0);
    expect(labels).not.toContain('Move up');
    expect(labels).not.toContain('Move down');
  });

  it('omits host drag handles and move actions when a managed group has no mounted portal target', async () => {
    const { provider } = makeProvider();
    await renderNav(provider, {
      workspaceTargets: new Map(),
      hostReorder: {
        canReorder: true,
        dragging: false,
        orderKeys: ['managed:ws-alpha', 'managed:ws-beta', 'managed:ws-gamma'],
        onDragStart: vi.fn(),
        onDragEnd: vi.fn(),
        getDropTargetProps: () => ({}),
        getMoveActions: () => ({ moveUp: vi.fn(), moveDown: vi.fn() }),
      },
    });
    expect(container.querySelectorAll('[draggable="true"]')).toHaveLength(0);
    await openBetaMenu();
    const labels = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].map((item) => item.textContent?.trim());
    expect(labels.length).toBeGreaterThan(0);
    expect(labels).not.toContain('Move up');
    expect(labels).not.toContain('Move down');
  });

  it('omits host drag handles when a group is outside the host reorderable set', async () => {
    const slotAlpha = document.createElement('div');
    const slotUnlisted = document.createElement('div');
    document.body.append(slotAlpha, slotUnlisted);
    try {
      const { provider } = makeProvider({
        workspaces: [
          workspace('ws-alpha', 'Alpha'),
          workspace('ws-beta', 'Beta'),
        ],
      });
      await renderNav(provider, {
        workspaceTargets: new Map([
          ['ws-alpha', slotAlpha],
          ['ws-beta', slotUnlisted],
        ]),
        hostReorder: {
          canReorder: true,
          dragging: false,
          orderKeys: ['local:/a', 'managed:ws-alpha'],
          onDragStart: vi.fn(),
          onDragEnd: vi.fn(),
          getDropTargetProps: () => ({}),
          // Only ws-alpha is in the host reorderable set; ws-beta (e.g. from an unloaded page) returns {}.
          getMoveActions: (id) =>
            id === 'ws-alpha' ? { moveUp: vi.fn() } : {},
        },
      });
      expect(slotAlpha.querySelectorAll('[draggable="true"]')).toHaveLength(1);
      expect(slotUnlisted.querySelectorAll('[draggable="true"]')).toHaveLength(
        0,
      );
    } finally {
      slotAlpha.remove();
      slotUnlisted.remove();
    }
  });

  it('re-reads saved order when a removed workspace is restored via external import refresh', async () => {
    const { provider, getOrder } = makeProvider({
      initialOrder: ['ws-beta', 'ws-gamma'],
    });
    await renderNav(provider);
    expect(getOrder).toHaveBeenCalledTimes(1);
    expect(managedOrderInDom()).toEqual(['ws-beta', 'ws-gamma', 'ws-alpha']);

    getOrder.mockResolvedValueOnce(['ws-alpha', 'ws-beta', 'ws-gamma']);
    act(() => {
      notifyManagedWorkspaceRefresh(provider.storageKey, 'ws-alpha');
    });
    await flushReact();
    expect(getOrder).toHaveBeenCalledTimes(2);
    expect(managedOrderInDom()).toEqual(['ws-alpha', 'ws-beta', 'ws-gamma']);
  });
});
