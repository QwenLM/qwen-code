// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../../i18n';
import type { ManagedAgentWorkspace } from '../managed-agent-provider';
import {
  useWorkspaceBindingWorkerSupport,
  type WorkspaceBindingWorkerSupportOptions,
} from '../WorkspaceBindingWorkerSupport';
import {
  useManagedSidebarBridge,
  type ManagedSidebarSnapshot,
} from '../managed-sidebar-bridge';
import { useAppPersonalWorkerBridge } from './AppPersonalWorkerBridge';
import {
  PersonalWorkerCatalogContext,
  type PersonalWorkerCatalogValue,
} from './PersonalWorkerCatalogProvider';
import { resolvePersonalWorkerWorkspaceMeta } from './personal-worker-workspace-meta';
import {
  makePersonalWorkspace,
  makeWorkerNode,
} from './personal-worker-test-fixtures';
import type { WorkerGatewayNode } from './worker-gateway-client';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('worker workspace option host/status split producers', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  function makeCatalog(nodeOverrides: Partial<WorkerGatewayNode>) {
    const ws = makePersonalWorkspace();
    const node = makeWorkerNode(nodeOverrides);
    const catalog: PersonalWorkerCatalogValue = {
      active: true,
      supported: true,
      loading: false,
      error: null,
      nodes: [node],
      workspaces: [ws],
      hasPersonalWorkerContext: true,
      getWorkspaceMeta: (workspaceId) =>
        resolvePersonalWorkerWorkspaceMeta(workspaceId, [ws], [node]),
      client: null,
      refresh: () => {},
      notifyWorkspaceBound: () => {},
    };
    return { ws, catalog };
  }

  const managedItems: ManagedAgentWorkspace[] = [
    {
      workspaceId: 'pw_e3690eef6ced117d',
      displayName: 'fastjson2',
      state: 'ready',
      canCreateSession: true,
      defaultCwdRelative: '.',
    },
  ];

  it('buildManagedMenuItems keeps host un-suffixed and passes status once', () => {
    const { catalog } = makeCatalog({ activeSessions: 8 });
    let bridge!: ReturnType<typeof useAppPersonalWorkerBridge>;
    function Harness() {
      bridge = useAppPersonalWorkerBridge({
        workspaceBaseUrl: window.location.origin,
        selectedLanguage: 'en',
        managedModeLabel: 'Managed',
      });
      return null;
    }
    act(() => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerCatalogContext.Provider value={catalog}>
            <Harness />
          </PersonalWorkerCatalogContext.Provider>
        </I18nProvider>,
      );
    });
    const items = bridge.buildManagedMenuItems(managedItems, vi.fn());
    expect(items).toHaveLength(1);
    expect(items[0].searchText).toContain('MacBook Pro (Busy)');
    const markup = renderToStaticMarkup(<>{items[0].label}</>);
    expect(markup).toContain('>MacBook Pro</span>');
    expect(markup.match(/\(Busy\)/g)).toHaveLength(1);
  });

  it('mapManagedWorkspaceOptions emits host-only executionBadge plus executionStatus', () => {
    const { catalog } = makeCatalog({ activeSessions: 8 });
    let support!: ReturnType<typeof useWorkspaceBindingWorkerSupport>;
    function Harness() {
      support = useWorkspaceBindingWorkerSupport({
        providerStorageKey: 'managed:local',
        items: managedItems,
        workspaceDialogOpen: false,
        directoryPickerOpen: false,
        creationInteractive: false,
        hasPendingWorkspace: false,
        busy: false,
        managedModeLabel: 'Managed',
        onRefreshRevision: () => {},
        onCloseDirectoryPicker: () => {},
        onCloseWorkspaceDialog: () => {},
        managedBinding:
          {} as WorkspaceBindingWorkerSupportOptions['managedBinding'],
        onBoundWorkspace: () => {},
      });
      return null;
    }
    act(() => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerCatalogContext.Provider value={catalog}>
            <Harness />
          </PersonalWorkerCatalogContext.Provider>
        </I18nProvider>,
      );
    });
    const options = support.mapManagedWorkspaceOptions(true);
    expect(options[0]).toMatchObject({
      executionBadge: 'MacBook Pro',
      executionStatus: { state: 'BUSY', suffix: ' (Busy)' },
    });
  });

  it('useManagedSidebarBridge emits executionLabel without status and executionStatus separately', async () => {
    const { catalog } = makeCatalog({
      online: false,
      onlineState: 'OFFLINE',
    });
    let bridge!: ReturnType<typeof useManagedSidebarBridge>;
    const snapshots: ManagedSidebarSnapshot[] = [];
    function Harness() {
      bridge = useManagedSidebarBridge({
        sessions: [],
        unfilteredSessions: [],
        navigationSummaries: [],
        listTitleQuery: '',
        lifecycleEnabled: false,
        onSelectSession: vi.fn(),
        onSidebarSnapshotChange: (snapshot) => snapshots.push(snapshot),
      });
      return null;
    }
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <PersonalWorkerCatalogContext.Provider value={catalog}>
            <Harness />
          </PersonalWorkerCatalogContext.Provider>
        </I18nProvider>,
      );
      await Promise.resolve();
    });
    await act(async () => {
      bridge.handleKnownWorkspacesChange(managedItems);
      await Promise.resolve();
    });
    const workspace = snapshots
      .at(-1)
      ?.workspaces.find(
        (item) => item.workspaceId === managedItems[0].workspaceId,
      );
    expect(workspace?.executionLabel).toBe('MacBook Pro');
    expect(workspace?.executionStatus).toEqual({
      state: 'OFFLINE',
      suffix: ' (Offline)',
    });
  });
});
