/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { WorkspaceSelectorOption } from '../WorkspaceSelector';
import type { AddWorkspaceRemoteWorkerTarget } from '../dialogs/AddWorkspaceDialog';
import { usePersonalWorkerCatalog } from './compute-nodes/PersonalWorkerCatalogProvider';
import { WorkspaceExecutionPill } from './compute-nodes/PersonalWorkerWorkspaceBadge';
import {
  RemoteWorkerGatewayHint,
  WorkspaceExecutionTargetSection,
  type WorkspaceExecutionTarget,
} from './compute-nodes/WorkspaceExecutionTargetSection';
import { WorkerWorkspaceBindDialog } from './compute-nodes/WorkerWorkspaceBindDialog';
import {
  formatPersonalWorkerBadgeText,
  formatPersonalWorkerTooltip,
  isPersonalWorkerWorkspaceId,
} from './compute-nodes/personal-worker-workspace-meta';
import type {
  PersonalWorkspaceRecord,
  WorkerGatewayNode,
} from './compute-nodes/worker-gateway-client';
import { useWorkerWorkspaceMessages } from './compute-nodes/worker-workspace-messages';
import { subscribeManagedWorkspaceRefresh } from './local-workspace-managed-import-state';
import type { ManagedAgentWorkspace } from './managed-agent-provider';

export interface WorkspaceBindingWorkerSupportOptions {
  readonly providerStorageKey: string;
  readonly items: readonly ManagedAgentWorkspace[];
  readonly workspaceDialogOpen: boolean;
  readonly directoryPickerOpen: boolean;
  readonly creationInteractive: boolean;
  readonly hasPendingWorkspace: boolean;
  readonly busy: boolean;
  readonly managedModeLabel: string;
  readonly onRefreshRevision: () => void;
  readonly onCloseDirectoryPicker: () => void;
  readonly onCloseWorkspaceDialog: () => void;
  readonly onWorkspaceCreationOpenChange?: (open: boolean) => void;
  readonly onBoundWorkspace: (workspace: PersonalWorkspaceRecord) => void;
}

export function useWorkspaceBindingWorkerSupport({
  providerStorageKey,
  items,
  workspaceDialogOpen,
  directoryPickerOpen,
  creationInteractive,
  hasPendingWorkspace,
  busy,
  managedModeLabel,
  onRefreshRevision,
  onCloseDirectoryPicker,
  onCloseWorkspaceDialog,
  onWorkspaceCreationOpenChange,
  onBoundWorkspace,
}: WorkspaceBindingWorkerSupportOptions) {
  const catalog = usePersonalWorkerCatalog();
  const workerCopy = useWorkerWorkspaceMessages();
  const [executionTarget, setExecutionTarget] =
    useState<WorkspaceExecutionTarget>('local');
  const [selectedNodeId, setSelectedNodeId] = useState('');
  const [bindWorkerNode, setBindWorkerNode] =
    useState<WorkerGatewayNode | null>(null);

  const onRefreshRevisionRef = useRef(onRefreshRevision);
  onRefreshRevisionRef.current = onRefreshRevision;
  useEffect(
    () =>
      subscribeManagedWorkspaceRefresh(providerStorageKey, () => {
        onRefreshRevisionRef.current();
      }),
    [providerStorageKey],
  );

  // Clear stale bind dialog state when creation UI is deactivated or client disappears (C5, S2).
  useEffect(() => {
    if (!creationInteractive || !catalog.client) {
      setBindWorkerNode(null);
    }
  }, [creationInteractive, catalog.client]);

  // Edge-triggered refresh only on closed -> open transitions when gateway is not unsupported (S6).
  const isCreationSurfaceOpen = workspaceDialogOpen || directoryPickerOpen;
  const prevOpenRef = useRef(isCreationSurfaceOpen);
  const refreshCatalogRef = useRef(catalog.refresh);
  refreshCatalogRef.current = catalog.refresh;
  const supportedRef = useRef(catalog.supported);
  supportedRef.current = catalog.supported;
  useEffect(() => {
    if (!workspaceDialogOpen) {
      setExecutionTarget('local');
    }
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = isCreationSurfaceOpen;
    if (!wasOpen && isCreationSurfaceOpen && supportedRef.current !== false) {
      refreshCatalogRef.current();
    }
  }, [workspaceDialogOpen, isCreationSurfaceOpen]);

  useEffect(() => {
    if (executionTarget === 'remote-worker' && catalog.nodes.length === 0) {
      setExecutionTarget('local');
    }
  }, [executionTarget, catalog.nodes.length]);

  const hasWorkerContext =
    catalog.hasPersonalWorkerContext ||
    items.some((entry) => isPersonalWorkerWorkspaceId(entry.workspaceId));

  const formatSelectItemSuffix = (workspaceId: string): string => {
    const meta = catalog.getWorkspaceMeta(workspaceId);
    if (meta) return ` · ${formatPersonalWorkerBadgeText(meta, workerCopy)}`;
    return hasWorkerContext ? ` · ${workerCopy.localBadge}` : '';
  };

  const mapManagedWorkspaceOptions = (
    supported: boolean,
  ): WorkspaceSelectorOption[] =>
    items.map((item) => {
      const workerMeta = catalog.getWorkspaceMeta(item.workspaceId);
      if (workerMeta) {
        return {
          id: item.workspaceId,
          cwd: item.workspaceId,
          label: item.displayName,
          primary: false,
          trusted: supported && item.canCreateSession,
          remoteWorker: true,
          executionBadge: formatPersonalWorkerBadgeText(workerMeta, workerCopy),
          tooltip: formatPersonalWorkerTooltip(
            item.displayName,
            workerMeta,
            workerCopy,
            item.defaultCwdRelative,
          ),
        };
      }
      return {
        id: item.workspaceId,
        cwd: item.workspaceId,
        label: hasWorkerContext
          ? item.displayName
          : `${item.displayName} · ${managedModeLabel}`,
        primary: false,
        trusted: supported && item.canCreateSession,
        ...(hasWorkerContext
          ? {
              executionBadge: workerCopy.localBadge,
              tooltip: workerCopy.tooltipLocal(item.displayName),
            }
          : {}),
      };
    });

  const formatDaemonMenuLabel = (
    item: WorkspaceSelectorOption,
    remoteHostLabel: ReactNode,
  ): ReactNode => {
    const isRemoteHost =
      item.hostOrigin && item.hostOrigin !== window.location.origin;
    return (
      <>
        <span className="min-w-0 truncate">{item.label}</span>
        {isRemoteHost ? (
          remoteHostLabel
        ) : hasWorkerContext ? (
          <WorkspaceExecutionPill className="ms-auto">
            {workerCopy.localBadge}
          </WorkspaceExecutionPill>
        ) : null}
      </>
    );
  };

  const directoryPickerRemoteWorkerTarget = useMemo<
    AddWorkspaceRemoteWorkerTarget | undefined
  >(() => {
    if (catalog.supported !== true || !catalog.client || hasPendingWorkspace) {
      return undefined;
    }
    return {
      loading: catalog.loading,
      error: catalog.error,
      nodes: catalog.nodes,
      onRefreshNodes: catalog.refresh,
      onSelectRemoteNode: (node) => {
        onCloseDirectoryPicker();
        onCloseWorkspaceDialog();
        setBindWorkerNode(node);
      },
    };
  }, [
    catalog.supported,
    catalog.client,
    catalog.loading,
    catalog.error,
    catalog.nodes,
    catalog.refresh,
    hasPendingWorkspace,
    onCloseDirectoryPicker,
    onCloseWorkspaceDialog,
  ]);

  const showTargetSelector =
    catalog.supported === true &&
    Boolean(catalog.client) &&
    catalog.nodes.length > 0 &&
    !hasPendingWorkspace;

  const showGatewayHint =
    catalog.supported === true &&
    catalog.nodes.length === 0 &&
    !hasPendingWorkspace;

  const targetSectionNode = showTargetSelector ? (
    <WorkspaceExecutionTargetSection
      target={executionTarget}
      onTargetChange={setExecutionTarget}
      nodes={catalog.nodes}
      loading={catalog.loading}
      error={catalog.error}
      selectedNodeId={selectedNodeId}
      onSelectedNodeIdChange={setSelectedNodeId}
      onRefreshNodes={catalog.refresh}
      onContinueRemoteBind={(node) => {
        onCloseWorkspaceDialog();
        setBindWorkerNode(node);
      }}
      onCancel={() => {
        onCloseWorkspaceDialog();
        onWorkspaceCreationOpenChange?.(false);
      }}
      disabled={busy}
    />
  ) : null;

  const gatewayHintNode = showGatewayHint ? <RemoteWorkerGatewayHint /> : null;

  const bindDialogNode =
    creationInteractive && bindWorkerNode && catalog.client ? (
      <WorkerWorkspaceBindDialog
        open
        onOpenChange={(open) => {
          if (!open) {
            setBindWorkerNode(null);
            onWorkspaceCreationOpenChange?.(false);
          }
        }}
        node={bindWorkerNode}
        client={catalog.client}
        onWorkspaceCreated={(workspace) => {
          catalog.notifyWorkspaceBound(workspace);
          setBindWorkerNode(null);
          onBoundWorkspace(workspace);
        }}
      />
    ) : null;

  return {
    executionTarget,
    bindDialogOpen: Boolean(
      creationInteractive && bindWorkerNode && catalog.client,
    ),
    formatSelectItemSuffix,
    mapManagedWorkspaceOptions,
    formatDaemonMenuLabel,
    directoryPickerRemoteWorkerTarget,
    targetSectionNode,
    gatewayHintNode,
    bindDialogNode,
  };
}
