/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgeOptions } from './bridgeOptions.js';
import type { PermissionMediator } from './permission/permission.js';

// Human permissions wait indefinitely by default and still resolve through
// voter cancellation, session cancellation, and shutdown. Operators can set
// `BridgeOptions.permissionResponseTimeoutMs` when they need a wall-clock cap.
export const DEFAULT_PERMISSION_TIMEOUT_MS = 0;

// Unattached sub-session permission timeout is explicitly opt-in (0 = disabled
// by default) so interactive UIs such as Web Shell keep surfacing waiting
// sub-sessions in the composer chip without auto-denying before a person opens
// them. Headless SDK / automation hosts opt in with a positive timeout in ms.
export const DEFAULT_UNATTACHED_PERMISSION_TIMEOUT_MS = 0;

const MAX_SET_TIMEOUT_DELAY_MS = 2_147_483_647;

export interface BridgePermissionLimits {
  readonly permissionTimeoutMs: number;
  readonly unattachedPermissionTimeoutMs: number;
  readonly maxPendingPerSession: number;
  readonly maxPendingPromptsPerSession: number;
}

export function resolveBridgePermissionLimits(
  opts: Pick<
    BridgeOptions,
    | 'permissionResponseTimeoutMs'
    | 'unattachedPermissionTimeoutMs'
    | 'maxPendingPermissionsPerSession'
    | 'maxPendingPromptsPerSession'
  >,
  defaults: {
    readonly maxPendingPermissionsPerSession: number;
    readonly maxPendingPromptsPerSession: number;
  },
): BridgePermissionLimits {
  const permissionTimeoutRaw =
    opts.permissionResponseTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
  const permissionTimeoutMs =
    permissionTimeoutRaw > 0 && Number.isFinite(permissionTimeoutRaw)
      ? Math.min(permissionTimeoutRaw, MAX_SET_TIMEOUT_DELAY_MS)
      : 0;
  const unattachedRaw =
    opts.unattachedPermissionTimeoutMs ??
    DEFAULT_UNATTACHED_PERMISSION_TIMEOUT_MS;
  const unattachedPermissionTimeoutMs =
    unattachedRaw > 0 && Number.isFinite(unattachedRaw)
      ? Math.min(unattachedRaw, MAX_SET_TIMEOUT_DELAY_MS)
      : 0;
  const maxPendingRaw =
    opts.maxPendingPermissionsPerSession ??
    defaults.maxPendingPermissionsPerSession;
  const maxPendingPerSession =
    maxPendingRaw > 0 && Number.isFinite(maxPendingRaw)
      ? maxPendingRaw
      : Infinity;
  const maxPendingPromptsRaw =
    opts.maxPendingPromptsPerSession ?? defaults.maxPendingPromptsPerSession;
  let maxPendingPromptsPerSession: number;
  if (
    maxPendingPromptsRaw === 0 ||
    maxPendingPromptsRaw === Number.POSITIVE_INFINITY
  ) {
    maxPendingPromptsPerSession = Infinity;
  } else if (
    !Number.isInteger(maxPendingPromptsRaw) ||
    maxPendingPromptsRaw < 0
  ) {
    throw new TypeError(
      `Invalid maxPendingPromptsPerSession: ${maxPendingPromptsRaw}. ` +
        `Must be a non-negative integer (0 / Infinity = unlimited).`,
    );
  } else {
    maxPendingPromptsPerSession = maxPendingPromptsRaw;
  }
  return {
    permissionTimeoutMs,
    unattachedPermissionTimeoutMs,
    maxPendingPerSession,
    maxPendingPromptsPerSession,
  };
}

export type UnattachedPermissionMediator = Partial<
  Pick<PermissionMediator, 'expireUnattended' | 'forgetSession'>
>;

export function forgetSessionPermissions(
  entry: UnattachedPermissionSessionState & {
    readonly sessionId: string;
    pendingPermissionIds?: { clear(): void };
    pendingInteractions?: { clear(): void };
  },
  mediator: UnattachedPermissionMediator,
): void {
  clearUnattachedPermissionTimers(entry);
  entry.pendingUnattachedPermissions?.clear();
  mediator.forgetSession?.(entry.sessionId);
  entry.pendingPermissionIds?.clear();
  entry.pendingInteractions?.clear();
}

export interface UnattachedPermissionSessionState {
  parentSessionId?: string;
  personInitiated?: boolean;
  clientIds: ReadonlyMap<string, number>;
  modelSpawnClientId?: string;
  backgroundClientIds?: ReadonlySet<string>;
  pendingUnattachedPermissions?: Set<string>;
  unattachedPermissionTimers?: Map<string, ReturnType<typeof setTimeout>>;
}

export function clearUnattachedPermissionTimers(
  entry: UnattachedPermissionSessionState,
): void {
  const timers = entry.unattachedPermissionTimers;
  if (!timers) return;
  for (const timer of timers.values()) {
    clearTimeout(timer);
  }
  timers.clear();
}

function hasAttachedClient(entry: UnattachedPermissionSessionState): boolean {
  for (const [clientId, refs] of entry.clientIds) {
    // The model's initial spawn ref or a daemon background resume can be reused
    // only if a human attach bumps refs above 1.
    const isBackgroundOnly =
      clientId === entry.modelSpawnClientId ||
      entry.backgroundClientIds?.has(clientId) === true;
    if (!isBackgroundOnly || refs > 1) {
      return true;
    }
  }
  return false;
}

export function syncUnattachedPermissionTimers(
  entry: UnattachedPermissionSessionState,
  timeoutMs: number,
  mediator: UnattachedPermissionMediator,
): void {
  const pending = entry.pendingUnattachedPermissions;
  if (!pending?.size) return;
  if (hasAttachedClient(entry)) {
    clearUnattachedPermissionTimers(entry);
    return;
  }

  const timers = (entry.unattachedPermissionTimers ??= new Map());
  for (const requestId of pending) {
    if (timers.has(requestId)) continue;
    const timer = setTimeout(() => {
      timers.delete(requestId);
      if (!hasAttachedClient(entry)) {
        mediator.expireUnattended?.(requestId, timeoutMs);
      }
    }, timeoutMs);
    timer.unref?.();
    timers.set(requestId, timer);
  }
}

export function unregisterSessionClientEntry(
  entry: {
    clientIds: Map<string, number>;
    backgroundClientIds?: Set<string>;
    suspendedWorkflowApprovalRefs?: Map<string, Set<symbol>>;
    attachments: { cancelClientUploads(clientId: string): void };
    mcpAppCalls?: ReadonlyMap<string, { clientId: string; cancel(): void }>;
    clientLastSeenAt: Map<string, number>;
  },
  clientId: string,
  onFinalDrop: () => void,
  onDecrement: () => void,
): boolean {
  const count = entry.clientIds.get(clientId);
  if (count === undefined) return false;
  if (count <= 1) {
    entry.clientIds.delete(clientId);
    entry.backgroundClientIds?.delete(clientId);
    entry.suspendedWorkflowApprovalRefs?.delete(clientId);
    onFinalDrop();
    entry.attachments.cancelClientUploads(clientId);
    for (const call of entry.mcpAppCalls?.values() ?? []) {
      if (call.clientId === clientId) call.cancel();
    }
    entry.clientLastSeenAt.delete(clientId);
  } else {
    entry.clientIds.set(clientId, count - 1);
    onDecrement();
  }
  return true;
}

export function registerUnattachedPermission(
  entry: UnattachedPermissionSessionState,
  requestId: string,
  timeoutMs: number,
  mediator: UnattachedPermissionMediator,
): void {
  if (
    timeoutMs <= 0 ||
    entry.parentSessionId === undefined ||
    entry.personInitiated === true
  ) {
    return;
  }
  entry.pendingUnattachedPermissions ??= new Set();
  entry.pendingUnattachedPermissions.add(requestId);
  syncUnattachedPermissionTimers(entry, timeoutMs, mediator);
}

export function unregisterUnattachedPermission(
  entry: UnattachedPermissionSessionState,
  requestId: string,
): void {
  const activeTimer = entry.unattachedPermissionTimers?.get(requestId);
  if (activeTimer !== undefined) {
    clearTimeout(activeTimer);
    entry.unattachedPermissionTimers?.delete(requestId);
  }
  entry.pendingUnattachedPermissions?.delete(requestId);
}
