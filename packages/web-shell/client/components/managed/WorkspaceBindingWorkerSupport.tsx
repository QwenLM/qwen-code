/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import type { WorkspaceSelectorOption } from '../WorkspaceSelector';
import type { AddWorkspaceRemoteWorkerTarget } from '../dialogs/AddWorkspaceDialog';
import {
  hasWorkerWorkspaceContext,
  usePersonalWorkerCatalog,
} from './compute-nodes/PersonalWorkerCatalogProvider';
import { WorkspaceExecutionPill } from './compute-nodes/PersonalWorkerWorkspaceBadge';
import {
  RemoteWorkerGatewayHint,
  WorkspaceExecutionTargetSection,
  type WorkspaceExecutionTarget,
} from './compute-nodes/WorkspaceExecutionTargetSection';
import {
  WorkerWorkspaceBindDialog,
  type WorkerWorkspaceBindDialogProps,
} from './compute-nodes/WorkerWorkspaceBindDialog';
import {
  formatPersonalWorkerBadgeParts,
  formatPersonalWorkerBadgeText,
  formatPersonalWorkerTooltip,
} from './compute-nodes/personal-worker-workspace-meta';
import type { WorkerGatewayNode } from './compute-nodes/worker-gateway-client';
import { useWorkerWorkspaceMessages } from './compute-nodes/worker-workspace-messages';
import {
  subscribeManagedWorkspaceRefresh,
  subscribeManagedWorkspaceRemoval,
} from './local-workspace-managed-import-state';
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
  readonly onRefreshRevision: (removedWorkspaceId?: string) => void;
  readonly onCloseDirectoryPicker: () => void;
  readonly onCloseWorkspaceDialog: () => void;
  readonly onWorkspaceCreationOpenChange?: (open: boolean) => void;
  readonly managedBinding: NonNullable<
    WorkerWorkspaceBindDialogProps['managedBinding']
  >;
  readonly onBoundWorkspace: (workspace: ManagedAgentWorkspace) => void;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  readonly inlinePersonalWorker?: {
    readonly nodes: readonly WorkerGatewayNode[];
    readonly loading: boolean;
    readonly error?: string;
    readonly refresh: () => void;
    readonly target: WorkspaceExecutionTarget;
    readonly onTargetChange: (target: WorkspaceExecutionTarget) => void;
    readonly selectedNodeId: string;
    readonly onSelectedNodeIdChange: (nodeId: string) => void;
    readonly disabled?: boolean;
    readonly remoteContent?: ReactNode;
  };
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
  managedBinding,
  onBoundWorkspace,
  returnFocusRef,
  inlinePersonalWorker,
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
  useEffect(
    () =>
      subscribeManagedWorkspaceRemoval(providerStorageKey, (removedId) => {
        onRefreshRevisionRef.current(removedId);
      }),
    [providerStorageKey],
  );

  // Clear stale bind dialog state when creation UI is deactivated or client disappears (C5, S2).
  useEffect(() => {
    setBindWorkerNode(null);
    setSelectedNodeId('');
    setExecutionTarget('local');
  }, [catalog.scopeKey]);

  useEffect(() => {
    if (!creationInteractive || !catalog.client) {
      setBindWorkerNode(null);
    }
  }, [creationInteractive, catalog.client]);

  const canChooseWorker =
    Boolean(catalog.client) &&
    !hasPendingWorkspace &&
    (catalog.supported === true || Boolean(catalog.error));
  const showTargetSelector =
    canChooseWorker && (catalog.nodes.length > 0 || Boolean(catalog.error));

  const isCreationSurfaceOpen = workspaceDialogOpen || directoryPickerOpen;
  const prevOpenRef = useRef(isCreationSurfaceOpen);
  const refreshCatalogRef = useRef(catalog.refresh);
  refreshCatalogRef.current = catalog.refresh;
  useEffect(() => {
    if (!workspaceDialogOpen || !showTargetSelector) {
      setExecutionTarget('local');
    }
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = isCreationSurfaceOpen;
    if (!wasOpen && isCreationSurfaceOpen) {
      refreshCatalogRef.current();
    }
  }, [workspaceDialogOpen, isCreationSurfaceOpen, showTargetSelector]);

  const hasWorkerContext = hasWorkerWorkspaceContext(catalog, items);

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
        const { host, status } = formatPersonalWorkerBadgeParts(
          workerMeta,
          workerCopy,
        );
        return {
          id: item.workspaceId,
          cwd: item.workspaceId,
          label: item.displayName,
          primary: false,
          trusted: supported && item.canCreateSession,
          remoteWorker: true,
          executionBadge: host,
          executionStatus: status,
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
        ) : item.executionBadge ? (
          <WorkspaceExecutionPill
            className="ms-auto"
            status={item.executionStatus}
          >
            {item.executionBadge}
          </WorkspaceExecutionPill>
        ) : null}
      </>
    );
  };

  const directoryPickerRemoteWorkerTarget = useMemo<
    AddWorkspaceRemoteWorkerTarget | undefined
  >(() => {
    if (!canChooseWorker) return undefined;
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
    canChooseWorker,
    catalog.loading,
    catalog.error,
    catalog.nodes,
    catalog.refresh,
    onCloseDirectoryPicker,
    onCloseWorkspaceDialog,
  ]);

  const showGatewayHint = canChooseWorker && !showTargetSelector;

  const targetSectionNode = inlinePersonalWorker ? (
    inlinePersonalWorker.nodes.length > 0 || inlinePersonalWorker.error ? (
      <WorkspaceExecutionTargetSection
        target={inlinePersonalWorker.target}
        onTargetChange={inlinePersonalWorker.onTargetChange}
        nodes={inlinePersonalWorker.nodes}
        loading={inlinePersonalWorker.loading}
        error={inlinePersonalWorker.error ?? null}
        selectedNodeId={inlinePersonalWorker.selectedNodeId}
        onSelectedNodeIdChange={inlinePersonalWorker.onSelectedNodeIdChange}
        onRefreshNodes={inlinePersonalWorker.refresh}
        remoteContent={inlinePersonalWorker.remoteContent}
        disabled={inlinePersonalWorker.disabled ?? busy}
      />
    ) : null
  ) : showTargetSelector ? (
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

  const gatewayHintNode =
    showGatewayHint &&
    !inlinePersonalWorker?.nodes.length &&
    !inlinePersonalWorker?.error &&
    !inlinePersonalWorker?.loading ? (
      <RemoteWorkerGatewayHint />
    ) : null;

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
        catalogNodes={catalog.nodes}
        client={catalog.client}
        returnFocusRef={returnFocusRef}
        managedBinding={managedBinding}
        onWorkspaceCreated={(workspace, verified) => {
          if (!verified) return;
          catalog.notifyWorkspaceBound(workspace);
          setBindWorkerNode(null);
          onBoundWorkspace(verified);
        }}
      />
    ) : null;

  return {
    executionTarget: inlinePersonalWorker
      ? inlinePersonalWorker.target
      : showTargetSelector
        ? executionTarget
        : 'local',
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
