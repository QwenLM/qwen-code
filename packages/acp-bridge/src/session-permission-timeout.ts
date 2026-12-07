/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgeOptions } from './bridgeOptions.js';
import type { PermissionMediator } from './permission.js';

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
const EMPTY_CLIENT_IDS: ReadonlySet<string> = new Set();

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
  Pick<PermissionMediator, 'expireUnattended' | 'canSettleWithClients'>
>;

export interface UnattachedPermissionSessionState {
  parentSessionId?: string;
  personInitiated?: boolean;
  interactiveClientIds?: Set<string>;
  pendingUnattachedPermissions?: Map<string, string | undefined>;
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

export function markInteractiveClientAttached(
  entry: UnattachedPermissionSessionState,
  clientId: string,
  timeoutMs: number,
  mediator: UnattachedPermissionMediator,
): void {
  (entry.interactiveClientIds ??= new Set()).add(clientId);
  syncUnattachedPermissionTimers(entry, timeoutMs, mediator);
}

export function unmarkInteractiveClientDetached(
  entry: UnattachedPermissionSessionState,
  clientId: string,
  timeoutMs: number,
  mediator: UnattachedPermissionMediator,
): void {
  entry.interactiveClientIds?.delete(clientId);
  syncUnattachedPermissionTimers(entry, timeoutMs, mediator);
}

export function syncUnattachedPermissionTimers(
  entry: UnattachedPermissionSessionState,
  timeoutMs: number,
  mediator: UnattachedPermissionMediator,
): void {
  if (
    timeoutMs <= 0 ||
    entry.parentSessionId === undefined ||
    entry.personInitiated === true
  ) {
    clearUnattachedPermissionTimers(entry);
    return;
  }
  const pending = entry.pendingUnattachedPermissions;
  if (!pending || pending.size === 0) {
    clearUnattachedPermissionTimers(entry);
    return;
  }
  const interactive = entry.interactiveClientIds ?? EMPTY_CLIENT_IDS;
  for (const [requestId, rejectOptionId] of pending.entries()) {
    const canSettle = mediator.canSettleWithClients
      ? mediator.canSettleWithClients(requestId, interactive)
      : interactive.size > 0;
    const existingTimer = entry.unattachedPermissionTimers?.get(requestId);
    if (canSettle) {
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer);
        entry.unattachedPermissionTimers?.delete(requestId);
      }
      continue;
    }
    if (existingTimer !== undefined) continue;
    const timers = (entry.unattachedPermissionTimers ??= new Map());
    const timer = setTimeout(() => {
      timers.delete(requestId);
      mediator.expireUnattended?.(requestId, timeoutMs, rejectOptionId);
    }, timeoutMs);
    timer.unref?.();
    timers.set(requestId, timer);
  }
}

export function registerUnattachedPermission(
  entry: UnattachedPermissionSessionState,
  requestId: string,
  rejectOptionId: string | undefined,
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
  entry.pendingUnattachedPermissions ??= new Map();
  entry.pendingUnattachedPermissions.set(requestId, rejectOptionId);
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
