// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionListPage,
} from '@qwen-code/sdk/daemon';
import type { SideTaskListItem } from '../components/artifacts/ArtifactPanel';

const loadSessionCatalogOnce = vi.hoisted(() => vi.fn());

vi.mock('../session-catalog/session-catalog-store', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../session-catalog/session-catalog-store')
    >();
  return { ...actual, loadSessionCatalogOnce };
});

const { useSideTaskArchiveCatalog } = await import(
  './useSideTaskArchiveCatalog'
);

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  loadSessionCatalogOnce.mockReset();
  loadSessionCatalogOnce.mockResolvedValue({
    sessions: [],
    nextCursor: undefined,
  } satisfies DaemonSessionListPage);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const hasSavedTabs = () => false;

function renderArchiveCatalog(capabilities?: {
  features?: readonly string[];
  workspaces?: readonly { cwd: string; trusted: boolean }[];
}): DaemonClient {
  const client = {
    workspaceByCwd: vi.fn(),
  } as unknown as DaemonClient;
  function Harness() {
    useSideTaskArchiveCatalog({
      client,
      ...(capabilities ? { capabilities } : {}),
      scopeKey: 'scope-1',
      parentSessionId: 'parent-1',
      workspaceCwd: '/repo',
      enabled: true,
      panelOpen: true,
      hasSavedTabs,
    });
    return null;
  }
  act(() => {
    root.render(<Harness />);
  });
  return client;
}

describe('useSideTaskArchiveCatalog', () => {
  it('resolves the archive catalog route from capabilities', async () => {
    const client = renderArchiveCatalog({
      features: ['workspace_qualified_rest_core'],
      workspaces: [{ cwd: '/repo', trusted: true }],
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadSessionCatalogOnce).toHaveBeenCalledTimes(1);
    expect(loadSessionCatalogOnce.mock.calls[0]?.[0]).toBe(client);
    expect(loadSessionCatalogOnce).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        routeKind: 'qualified',
        workspaceCwd: '/repo',
        options: expect.objectContaining({
          archiveState: 'archived',
          sourceType: 'side_task',
          sourceId: 'parent-1',
        }),
      }),
      { fresh: true },
    );
  });

  it('falls back to the legacy route without the capability', async () => {
    const client = renderArchiveCatalog();
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadSessionCatalogOnce).toHaveBeenCalledTimes(1);
    expect(loadSessionCatalogOnce.mock.calls[0]?.[0]).toBe(client);
    expect(loadSessionCatalogOnce).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ routeKind: 'legacy' }),
      { fresh: true },
    );
  });

  it('carries archive eligibility into loaded rows', async () => {
    loadSessionCatalogOnce.mockResolvedValueOnce({
      sessions: [
        {
          sessionId: 'idle',
          displayName: 'Idle',
          activeWorkState: 'idle',
          hasActivePrompt: false,
          hasRunningBackgroundTasks: false,
        },
        {
          sessionId: 'busy',
          displayName: 'Busy',
          hasActivePrompt: true,
        },
      ],
    } as unknown as DaemonSessionListPage);
    const client = {
      workspaceByCwd: vi.fn(),
    } as unknown as DaemonClient;
    let items: readonly SideTaskListItem[] = [];
    function Harness() {
      items = useSideTaskArchiveCatalog({
        client,
        scopeKey: 'scope-1',
        parentSessionId: 'parent-1',
        workspaceCwd: '/repo',
        enabled: true,
        panelOpen: true,
        hasSavedTabs,
      }).catalog.items;
      return null;
    }
    act(() => root.render(<Harness />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(items.map((item) => [item.sessionId, item.archivable])).toEqual([
      ['idle', true],
      ['busy', false],
    ]);
  });

  it('refreshes after returning to the mutation origin scope', async () => {
    const client = {
      workspaceByCwd: vi.fn(),
    } as unknown as DaemonClient;
    let refresh: ((restoredIds?: ReadonlySet<string>) => void) | undefined;
    function Harness({ scopeKey }: { scopeKey: string }) {
      refresh = useSideTaskArchiveCatalog({
        client,
        scopeKey,
        parentSessionId: scopeKey,
        workspaceCwd: '/repo',
        enabled: true,
        panelOpen: true,
        hasSavedTabs,
      }).refreshAfterMutation;
      return null;
    }
    const renderScope = async (scopeKey: string) => {
      act(() => root.render(<Harness scopeKey={scopeKey} />));
      await act(async () => {
        await Promise.resolve();
      });
    };
    await renderScope('parent-1');
    const refreshParent1 = refresh!;
    await renderScope('parent-2');
    act(() => refreshParent1(new Set(['stale'])));
    expect(loadSessionCatalogOnce).toHaveBeenCalledTimes(2);
    await renderScope('parent-1');
    expect(loadSessionCatalogOnce).toHaveBeenCalledTimes(3);
    act(() => refreshParent1(new Set(['restored'])));
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadSessionCatalogOnce).toHaveBeenCalledTimes(4);
    expect(loadSessionCatalogOnce.mock.calls[3]?.[1]).toEqual(
      expect.objectContaining({
        options: expect.objectContaining({ sourceId: 'parent-1' }),
      }),
    );
  });
});
