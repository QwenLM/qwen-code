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
  | 'UNKNOWN'
  | 'OFFLINE'
  | 'REVOKED';

export interface PersonalWorkerNodeCapacity {
  readonly activeSessions?: number;
  readonly maxSessions?: number;
  readonly activeTurns?: number;
  readonly maxTurns?: number;
}

export interface PersonalWorkerWorkspaceMeta {
  readonly workspaceId: string;
  readonly nodeId?: string;
  readonly nodeDisplayName?: string;
  readonly nodeState?: PersonalWorkerNodeState;
  /** Last confirmed node state before a transient status refresh failed. */
  readonly lastKnownNodeState?: Exclude<PersonalWorkerNodeState, 'UNKNOWN'>;
  readonly canonicalRoot?: string;
  readonly capacity?: PersonalWorkerNodeCapacity;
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
  if (node.onlineState === 'UNKNOWN') return 'UNKNOWN';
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
  UNKNOWN: 2,
  OFFLINE: 3,
  REVOKED: 4,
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

function readCount(
  value: number | null | undefined,
  min: number,
): number | undefined {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= min
    ? value
    : undefined;
}

function resolveNodeCapacity(
  node: WorkerGatewayNode,
): PersonalWorkerNodeCapacity | undefined {
  const activeSessions = readCount(node.activeSessions, 0);
  const maxSessions = readCount(node.maxSessions, 1);
  const activeTurns = readCount(node.activeTurns, 0);
  const maxTurns = readCount(node.maxTurns, 1);
  const capacity: PersonalWorkerNodeCapacity = {
    ...(activeSessions !== undefined ? { activeSessions } : {}),
    ...(maxSessions !== undefined ? { maxSessions } : {}),
    ...(activeTurns !== undefined ? { activeTurns } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
  };
  return Object.keys(capacity).length > 0 ? capacity : undefined;
}

export function resolvePersonalWorkerWorkspaceMeta(
  workspaceId: string | undefined,
  workspaces: readonly PersonalWorkspaceRecord[],
  nodes: readonly WorkerGatewayNode[],
  stale = false,
): PersonalWorkerWorkspaceMeta | undefined {
  if (!workspaceId) return undefined;
  const record = workspaces.find((item) => item.workspaceId === workspaceId);
  if (record) {
    const node = nodes.find((item) => item.nodeId === record.nodeId);
    const nodeDisplayName = node?.displayName?.trim() || record.nodeId;
    const capacity = node ? resolveNodeCapacity(node) : undefined;
    const resolvedState = node
      ? resolvePersonalWorkerNodeState(node)
      : undefined;
    const unknownState =
      stale && resolvedState !== undefined && resolvedState !== 'REVOKED';
    return {
      workspaceId,
      nodeId: record.nodeId,
      nodeDisplayName,
      ...(resolvedState
        ? unknownState
          ? {
              nodeState: 'UNKNOWN' as const,
              ...(resolvedState !== 'UNKNOWN'
                ? { lastKnownNodeState: resolvedState }
                : {}),
            }
          : { nodeState: resolvedState }
        : {}),
      canonicalRoot: record.canonicalRoot,
      ...(capacity ? { capacity } : {}),
    };
  }
  if (isPersonalWorkerWorkspaceId(workspaceId)) {
    return { workspaceId };
  }
  return undefined;
}

const WORKER_PLATFORM_NAMES = new Map([
  ['darwin', 'macOS'],
  ['win32', 'Windows'],
  ['linux', 'Linux'],
  ['freebsd', 'FreeBSD'],
  ['openbsd', 'OpenBSD'],
  ['android', 'Android'],
]);

export function formatWorkerPlatform(platform: string): string {
  return WORKER_PLATFORM_NAMES.get(platform) ?? platform;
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
    case 'UNKNOWN':
      return copy.statusUnknown;
    case 'OFFLINE':
      return copy.statusOffline;
    default:
      return copy.statusRevoked;
  }
}

export function isPersonalWorkerCapacitySaturated(
  meta: PersonalWorkerWorkspaceMeta,
): boolean {
  const capacity = meta.capacity;
  if (!capacity) return false;
  const sessionsFull =
    capacity.maxSessions !== undefined &&
    capacity.maxSessions > 0 &&
    (capacity.activeSessions ?? 0) >= capacity.maxSessions;
  const turnsFull =
    capacity.maxTurns !== undefined &&
    capacity.maxTurns > 0 &&
    (capacity.activeTurns ?? 0) >= capacity.maxTurns;
  return sessionsFull || turnsFull;
}

export function formatPersonalWorkerCapacity(
  meta: PersonalWorkerWorkspaceMeta,
  copy: WorkerWorkspaceMessages,
): string | undefined {
  const capacity = meta.capacity;
  if (!capacity) return undefined;
  const parts: string[] = [];
  const activeSessions = capacity.activeSessions ?? 0;
  if (activeSessions > 0 && capacity.maxSessions !== undefined) {
    parts.push(copy.capacitySessions(activeSessions, capacity.maxSessions));
  }
  const activeTurns = capacity.activeTurns ?? 0;
  if (activeTurns > 0 && capacity.maxTurns !== undefined) {
    parts.push(copy.capacityTurns(activeTurns, capacity.maxTurns));
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export interface PersonalWorkerBadgeStatus {
  readonly state: Exclude<PersonalWorkerNodeState, 'ONLINE'> | 'BUSY';
  readonly suffix: string;
}

export interface PersonalWorkerBadgeParts {
  readonly host: string;
  readonly status?: PersonalWorkerBadgeStatus;
}

export function formatPersonalWorkerBadgeParts(
  meta: PersonalWorkerWorkspaceMeta,
  copy: WorkerWorkspaceMessages,
): PersonalWorkerBadgeParts {
  const host = meta.nodeDisplayName?.trim();
  if (!host) return { host: copy.remoteWorkerBadge };
  if (meta.nodeState && meta.nodeState !== 'ONLINE') {
    return {
      host,
      status: {
        state: meta.nodeState,
        suffix: copy.badgeStatusSuffix(
          formatPersonalWorkerNodeStateLabel(meta.nodeState, copy),
        ),
      },
    };
  }
  if (isPersonalWorkerCapacitySaturated(meta)) {
    return {
      host,
      status: {
        state: 'BUSY',
        suffix: copy.badgeStatusSuffix(copy.statusBusy),
      },
    };
  }
  return { host };
}

export function formatPersonalWorkerBadgeText(
  meta: PersonalWorkerWorkspaceMeta,
  copy: WorkerWorkspaceMessages,
): string {
  const { host, status } = formatPersonalWorkerBadgeParts(meta, copy);
  return host + (status?.suffix ?? '');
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
    meta.nodeState === 'UNKNOWN' && meta.lastKnownNodeState
      ? copy.statusUnknownLastKnown(
          formatPersonalWorkerNodeStateLabel(meta.lastKnownNodeState, copy),
        )
      : meta.nodeState && meta.nodeState !== 'ONLINE'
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
    formatPersonalWorkerCapacity(meta, copy),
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
