/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { getDaemonToken, isPageOriginDaemon } from '../../../config/daemon';
import { createDaemonRestRequest } from '../../../daemon/rest-request.js';
import type { WebShellLanguage } from '../../../i18n';
import { getManagedClientId } from '../managed-session-storage';
import { hasManagedAppMarker } from '../../../utils/managed-app-marker';
import type { WorkspaceSelectorMenuItem } from '../../WorkspaceSelector';
import type { AddWorkspaceRemoteWorkerTarget } from '../../dialogs/AddWorkspaceDialog';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
} from '../managed-agent-provider';
import {
  hasWorkerWorkspaceContext,
  usePersonalWorkerCatalogController,
  type PersonalWorkerCatalogValue,
} from './PersonalWorkerCatalogProvider';
import {
  RemoteWorkerFolderIcon,
  WorkspaceExecutionPill,
} from './PersonalWorkerWorkspaceBadge';
import {
  isUsableFocusTarget,
  WorkerWorkspaceBindDialog,
} from './WorkerWorkspaceBindDialog';
import {
  formatPersonalWorkerBadgeParts,
  formatPersonalWorkerTooltip,
} from './personal-worker-workspace-meta';
import type { WorkerGatewayNode } from './worker-gateway-client';
import { getWorkerWorkspaceMessages } from './worker-workspace-messages';

export interface AppPersonalWorkerBridgeOptions {
  readonly managedAgentProvider?: ManagedAgentProvider;
  readonly managedProviderKey?: string;
  readonly workspaceBaseUrl: string;
  readonly workspaceToken?: string;
  readonly workspaceClient?: DaemonClient;
  readonly managedWorkspaces?: readonly ManagedAgentWorkspace[];
  readonly selectedLanguage: WebShellLanguage;
  readonly managedModeLabel: string;
}

export interface AppPersonalWorkerBridge {
  readonly managedAgentProvider?: ManagedAgentProvider;
  readonly catalog: PersonalWorkerCatalogValue;
  readonly localExecutionBadge?: string;
  readonly pendingBindWorkerNode: WorkerGatewayNode | null;
  readonly bindDialogOpen: boolean;
  readonly getAddWorkspaceRemoteWorkerTarget: (
    closeAddWorkspaceDialog: () => void,
  ) => AddWorkspaceRemoteWorkerTarget | undefined;
  readonly buildManagedMenuItems: (
    workspaces: readonly ManagedAgentWorkspace[],
    onSelectManagedWorkspace: (workspaceId: string) => void,
  ) => WorkspaceSelectorMenuItem[];
  readonly closeBindDialog: () => void;
}

export function resolveLocalPersonalWorkerOrigin(
  fallbackBaseUrl: string,
): string {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return fallbackBaseUrl;
}

export function useAppPersonalWorkerBridge({
  managedAgentProvider,
  managedProviderKey,
  workspaceBaseUrl,
  workspaceToken,
  workspaceClient,
  managedWorkspaces,
  selectedLanguage,
  managedModeLabel,
}: AppPersonalWorkerBridgeOptions): AppPersonalWorkerBridge {
  // Always bind Personal Worker management APIs to the managed-local page origin,
  // never to a fan-out remote daemon host that happens to be focused.
  const localOrigin = resolveLocalPersonalWorkerOrigin(workspaceBaseUrl);
  const focusedIsLocal = isPageOriginDaemon(workspaceBaseUrl);
  const localToken =
    (focusedIsLocal ? workspaceToken : undefined) ||
    getDaemonToken(localOrigin);
  const localClient = focusedIsLocal ? workspaceClient : undefined;

  const personalWorkerRequester = useMemo(
    () => createDaemonRestRequest(localOrigin, localToken, localClient),
    [localOrigin, localToken, localClient],
  );

  const catalog = usePersonalWorkerCatalogController({
    enabled: Boolean(managedAgentProvider && hasManagedAppMarker()),
    request: personalWorkerRequester,
    scopeKey: `${localOrigin}:${localToken ?? ''}`,
    managedProviderStorageKey: managedProviderKey,
  });

  const [pendingBindWorkerNode, setPendingBindWorkerNode] =
    useState<WorkerGatewayNode | null>(null);

  const clientAvailable = Boolean(catalog.client);
  useEffect(() => {
    setPendingBindWorkerNode(null);
  }, [catalog.scopeKey, clientAvailable]);

  const workerCopy = getWorkerWorkspaceMessages(selectedLanguage);
  const hasAnyPersonalWorkerContext = hasWorkerWorkspaceContext(
    catalog,
    managedWorkspaces,
  );

  const getAddWorkspaceRemoteWorkerTarget = useCallback(
    (
      closeAddWorkspaceDialog: () => void,
    ): AddWorkspaceRemoteWorkerTarget | undefined => {
      if (!catalog.client || (catalog.supported !== true && !catalog.error))
        return undefined;
      return {
        loading: catalog.loading,
        error: catalog.error,
        nodes: catalog.nodes,
        onRefreshNodes: catalog.refresh,
        onSelectRemoteNode: (node) => {
          closeAddWorkspaceDialog();
          setPendingBindWorkerNode(node);
        },
      };
    },
    [
      catalog.supported,
      catalog.client,
      catalog.loading,
      catalog.error,
      catalog.nodes,
      catalog.refresh,
    ],
  );

  const buildManagedMenuItems = useCallback(
    (
      workspaces: readonly ManagedAgentWorkspace[],
      onSelectManagedWorkspace: (workspaceId: string) => void,
    ): WorkspaceSelectorMenuItem[] =>
      workspaces.map((item) => {
        const workerMeta = catalog.getWorkspaceMeta(item.workspaceId);
        if (workerMeta) {
          const { host, status } = formatPersonalWorkerBadgeParts(
            workerMeta,
            workerCopy,
          );
          const tooltipText = formatPersonalWorkerTooltip(
            item.displayName,
            workerMeta,
            workerCopy,
            item.defaultCwdRelative,
          );
          return {
            key: item.workspaceId,
            disabled: !item.canCreateSession,
            title: tooltipText,
            searchText: `${item.displayName} ${host}${status?.suffix ?? ''} ${workerMeta.canonicalRoot ?? ''}`,
            onSelect: () => onSelectManagedWorkspace(item.workspaceId),
            label: (
              <span
                className="flex min-w-0 flex-1 items-center gap-1.5"
                data-workspace-execution="remote-worker"
                data-worker-node-id={workerMeta.nodeId}
              >
                <RemoteWorkerFolderIcon surface="popover" />
                <span className="min-w-0 truncate">{item.displayName}</span>
                <WorkspaceExecutionPill
                  remote
                  status={status}
                  className="ms-auto"
                >
                  {host}
                </WorkspaceExecutionPill>
              </span>
            ),
          };
        }
        if (hasAnyPersonalWorkerContext) {
          return {
            key: item.workspaceId,
            disabled: !item.canCreateSession,
            title: workerCopy.tooltipLocal(item.displayName),
            searchText: `${item.displayName} ${managedModeLabel} ${workerCopy.localBadge}`,
            onSelect: () => onSelectManagedWorkspace(item.workspaceId),
            label: (
              <span
                className="flex min-w-0 flex-1 items-center gap-1.5"
                data-workspace-execution="local"
              >
                <span className="min-w-0 truncate">{item.displayName}</span>
                <WorkspaceExecutionPill className="ms-auto">
                  {workerCopy.localBadge}
                </WorkspaceExecutionPill>
              </span>
            ),
          };
        }
        return {
          key: item.workspaceId,
          disabled: !item.canCreateSession,
          searchText: `${item.displayName} ${managedModeLabel}`,
          onSelect: () => onSelectManagedWorkspace(item.workspaceId),
          label: `${item.displayName} · ${managedModeLabel}`,
        };
      }),
    [catalog, hasAnyPersonalWorkerContext, managedModeLabel, workerCopy],
  );

  const closeBindDialog = useCallback(() => {
    setPendingBindWorkerNode(null);
  }, []);

  return {
    catalog,
    managedAgentProvider,
    localExecutionBadge: hasAnyPersonalWorkerContext
      ? workerCopy.localBadge
      : undefined,
    pendingBindWorkerNode,
    bindDialogOpen: Boolean(pendingBindWorkerNode && catalog.client),
    getAddWorkspaceRemoteWorkerTarget,
    buildManagedMenuItems,
    closeBindDialog,
  };
}

export function AppPersonalWorkerBindDialog({
  bridge,
  showAddWorkspaceDialog,
  onSelectManagedWorkspace,
  lockedWorkspaceCwd = false,
}: {
  readonly bridge: AppPersonalWorkerBridge;
  readonly showAddWorkspaceDialog: boolean;
  readonly onSelectManagedWorkspace: (workspaceId: string) => void;
  readonly lockedWorkspaceCwd?: boolean;
}) {
  const prevOpenRef = useRef(showAddWorkspaceDialog);
  const refreshRef = useRef(bridge.catalog.refresh);
  refreshRef.current = bridge.catalog.refresh;
  const closeBindDialog = bridge.closeBindDialog;
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = showAddWorkspaceDialog;
    if (!wasOpen && showAddWorkspaceDialog) {
      refreshRef.current();
    }
  }, [showAddWorkspaceDialog]);

  useEffect(() => {
    if (lockedWorkspaceCwd) closeBindDialog();
  }, [lockedWorkspaceCwd, closeBindDialog]);

  const returnFocusRef = useMemo(
    () => ({
      get current(): HTMLElement | null {
        if (typeof document === 'undefined') return null;
        const candidates = document.querySelectorAll<HTMLElement>(
          'button[data-add-workspace-trigger="true"], button[aria-label="Add workspace"], button[title="Add workspace"]',
        );
        for (const el of candidates) {
          if (isUsableFocusTarget(el)) return el;
        }
        return null;
      },
    }),
    [],
  );

  if (
    lockedWorkspaceCwd ||
    !bridge.pendingBindWorkerNode ||
    !bridge.catalog.client
  )
    return null;
  return (
    <WorkerWorkspaceBindDialog
      open
      onOpenChange={(open) => {
        if (!open) bridge.closeBindDialog();
      }}
      node={bridge.pendingBindWorkerNode}
      catalogNodes={bridge.catalog.nodes}
      client={bridge.catalog.client}
      managedBinding={
        bridge.managedAgentProvider?.workspaceBinding
          ? {
              binding: bridge.managedAgentProvider.workspaceBinding,
              clientId: getManagedClientId(
                bridge.managedAgentProvider.storageKey,
              ),
            }
          : undefined
      }
      returnFocusRef={returnFocusRef}
      onWorkspaceCreated={(boundWorkspace) => {
        bridge.catalog.notifyWorkspaceBound(boundWorkspace);
        bridge.closeBindDialog();
        onSelectManagedWorkspace(boundWorkspace.workspaceId);
      }}
    />
  );
}
