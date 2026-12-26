/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  PersonalWorkspaceRecord,
  WorkerGatewayNode,
} from './worker-gateway-client';
import type { WorkerWorkspaceMessages } from './worker-workspace-messages';

export type PersonalWorkerNodeState =
  | 'ONLINE'
  | 'DRAINING'
  | 'OFFLINE'
  | 'REVOKED';

export interface PersonalWorkerWorkspaceMeta {
  readonly workspaceId: string;
  readonly nodeId?: string;
  readonly nodeDisplayName?: string;
  readonly nodeState?: PersonalWorkerNodeState;
  readonly canonicalRoot?: string;
}

const PERSONAL_WORKER_WORKSPACE_ID_PATTERN = /^pw_[a-f0-9]{16}$/;

export function isPersonalWorkerWorkspaceId(
  workspaceId: string | undefined,
): boolean {
  if (!workspaceId) return false;
  return PERSONAL_WORKER_WORKSPACE_ID_PATTERN.test(workspaceId);
}

export function resolvePersonalWorkerNodeState(
  node: WorkerGatewayNode,
): PersonalWorkerNodeState {
  if (node.status === 'REVOKED') return 'REVOKED';
  if (node.draining === true) return 'DRAINING';
  if (node.online || node.onlineState === 'ONLINE') return 'ONLINE';
  return 'OFFLINE';
}

export function isPersonalWorkerNodeOnline(node: WorkerGatewayNode): boolean {
  return resolvePersonalWorkerNodeState(node) === 'ONLINE';
}

const NODE_STATE_RANK: Record<PersonalWorkerNodeState, number> = {
  ONLINE: 0,
  DRAINING: 1,
  OFFLINE: 2,
  REVOKED: 3,
};

export function sortPersonalWorkerNodes(
  nodes: readonly WorkerGatewayNode[],
): WorkerGatewayNode[] {
  return [...nodes].sort((a, b) => {
    const rankDiff =
      NODE_STATE_RANK[resolvePersonalWorkerNodeState(a)] -
      NODE_STATE_RANK[resolvePersonalWorkerNodeState(b)];
    if (rankDiff !== 0) return rankDiff;
    const nameA = (a.displayName || a.nodeId).toLocaleLowerCase();
    const nameB = (b.displayName || b.nodeId).toLocaleLowerCase();
    return nameA.localeCompare(nameB);
  });
}

export function resolvePersonalWorkerWorkspaceMeta(
  workspaceId: string | undefined,
  workspaces: readonly PersonalWorkspaceRecord[],
  nodes: readonly WorkerGatewayNode[],
): PersonalWorkerWorkspaceMeta | undefined {
  if (!workspaceId) return undefined;
  const record = workspaces.find((item) => item.workspaceId === workspaceId);
  if (record) {
    const node = nodes.find((item) => item.nodeId === record.nodeId);
    const nodeDisplayName = node?.displayName?.trim() || record.nodeId;
    return {
      workspaceId,
      nodeId: record.nodeId,
      nodeDisplayName,
      ...(node ? { nodeState: resolvePersonalWorkerNodeState(node) } : {}),
      canonicalRoot: record.canonicalRoot,
    };
  }
  if (isPersonalWorkerWorkspaceId(workspaceId)) {
    return { workspaceId };
  }
  return undefined;
}

export function formatPersonalWorkerNodeStateLabel(
  state: PersonalWorkerNodeState,
  copy: WorkerWorkspaceMessages,
): string {
  switch (state) {
    case 'ONLINE':
      return copy.statusOnline;
    case 'DRAINING':
      return copy.statusDraining;
    case 'OFFLINE':
      return copy.statusOffline;
    default:
      return copy.statusRevoked;
  }
}

export function formatPersonalWorkerBadgeText(
  meta: PersonalWorkerWorkspaceMeta,
  copy: WorkerWorkspaceMessages,
): string {
  const host = meta.nodeDisplayName?.trim();
  if (!host) return copy.remoteWorkerBadge;
  if (meta.nodeState && meta.nodeState !== 'ONLINE') {
    return copy.remoteNodeStatusSuffix(
      host,
      formatPersonalWorkerNodeStateLabel(meta.nodeState, copy),
    );
  }
  return host;
}

export function formatPersonalWorkerRemotePath(
  canonicalRoot: string | undefined,
  cwdRelative: string | undefined,
): string | undefined {
  const root = canonicalRoot?.trim();
  const rel = cwdRelative?.trim();
  if (!root) return rel && rel !== '.' ? rel : undefined;
  if (!rel || rel === '.') return root;
  const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  const normalizedRoot = root.replace(/[/\\]+$/, '');
  const normalizedRel = rel.replace(/^[/\\]+/, '');
  return `${normalizedRoot}${separator}${normalizedRel}`;
}

export function formatPersonalWorkerTooltip(
  label: string,
  meta: PersonalWorkerWorkspaceMeta,
  copy: WorkerWorkspaceMessages,
  cwdRelative?: string,
): string {
  const statusLabel =
    meta.nodeState && meta.nodeState !== 'ONLINE'
      ? formatPersonalWorkerNodeStateLabel(meta.nodeState, copy)
      : undefined;
  const remotePath = formatPersonalWorkerRemotePath(
    meta.canonicalRoot,
    cwdRelative,
  );
  return copy.tooltipRemote(
    label,
    meta.nodeDisplayName,
    statusLabel,
    remotePath,
  );
}

const catalogRefreshListeners = new Set<() => void>();

export function notifyPersonalWorkerCatalogRefresh(): void {
  for (const listener of catalogRefreshListeners) {
    listener();
  }
}

export function subscribePersonalWorkerCatalogRefresh(
  listener: () => void,
): () => void {
  catalogRefreshListeners.add(listener);
  return () => {
    catalogRefreshListeners.delete(listener);
  };
}
