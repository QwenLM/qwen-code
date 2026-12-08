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
  Pick<
    PermissionMediator,
    'expireUnattended' | 'canSettleWithClients' | 'forgetSession'
  >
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
  attachRefs?: Map<string, number>;
  interactiveClientRefs?: Map<string, { total: number; loopback: number }>;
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

export function initInteractiveClientRef(
  entry: UnattachedPermissionSessionState,
  clientId: string,
  enabled = true,
  fromLoopback = false,
): void {
  if (!enabled) return;
  const refs = (entry.interactiveClientRefs ??= new Map());
  const ref = refs.get(clientId) ?? { total: 0, loopback: 0 };
  ref.total++;
  if (fromLoopback) ref.loopback++;
  refs.set(clientId, ref);
}

export function initSpawnPermissionSessionState(
  entry: UnattachedPermissionSessionState,
  clientId: string,
  personInitiated: boolean | undefined,
): void {
  if (personInitiated === true) entry.personInitiated = true;
  initInteractiveClientRef(
    entry,
    clientId,
    entry.parentSessionId === undefined || personInitiated === true,
  );
}

export function markInteractiveClientAttached(
  entry: UnattachedPermissionSessionState,
  clientId: string,
  timeoutMs: number,
  mediator: UnattachedPermissionMediator,
  interactive = true,
  fromLoopback = false,
): void {
  if (!interactive) return;
  initInteractiveClientRef(entry, clientId, true, fromLoopback);
  syncUnattachedPermissionTimers(entry, timeoutMs, mediator);
}

export function unmarkInteractiveClientDetached(
  entry: UnattachedPermissionSessionState,
  clientId: string,
  timeoutMs: number,
  mediator: UnattachedPermissionMediator,
): void {
  const refs = entry.interactiveClientRefs;
  if (!refs) return;
  const ref = refs.get(clientId);
  if (!ref) return;
  if (--ref.total === 0) {
    refs.delete(clientId);
  } else if (ref.loopback > 0) {
    // A detach names the client, not the attachment. Do not assume that a
    // loopback attachment survived when the same client ID has mixed origins.
    ref.loopback--;
  }
  syncUnattachedPermissionTimers(entry, timeoutMs, mediator);
}

export function recordSessionAttachLedgerRef(
  entry: UnattachedPermissionSessionState,
  clientId: string,
  timeoutMs: number,
  mediator: UnattachedPermissionMediator,
  interactive = true,
  fromLoopback = false,
): void {
  const attachRefs = (entry.attachRefs ??= new Map());
  attachRefs.set(clientId, (attachRefs.get(clientId) ?? 0) + 1);
  markInteractiveClientAttached(
    entry,
    clientId,
    timeoutMs,
    mediator,
    interactive,
    fromLoopback,
  );
}

export function releaseSessionAttachLedgerRef(
  entry: UnattachedPermissionSessionState,
  clientId: string,
  timeoutMs: number,
  mediator: UnattachedPermissionMediator,
): boolean {
  const attachRefs = entry.attachRefs;
  const refs = attachRefs?.get(clientId);
  if (refs === undefined || refs <= 0) return false;
  if (refs === 1) {
    attachRefs!.delete(clientId);
  } else {
    attachRefs!.set(clientId, refs - 1);
  }
  unmarkInteractiveClientDetached(entry, clientId, timeoutMs, mediator);
  return true;
}

export function clearInteractiveClient(
  entry: UnattachedPermissionSessionState,
  clientId: string,
  timeoutMs: number,
  mediator: UnattachedPermissionMediator,
): void {
  if (!entry.interactiveClientRefs?.delete(clientId)) return;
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
  const refs = entry.interactiveClientRefs;
  const interactive =
    refs && refs.size > 0 ? new Set(refs.keys()) : EMPTY_CLIENT_IDS;
  const hasLoopbackClient = refs
    ? [...refs.values()].some(({ loopback }) => loopback > 0)
    : false;
  for (const requestId of pending.values()) {
    const canSettle = mediator.canSettleWithClients
      ? mediator.canSettleWithClients(requestId, interactive, hasLoopbackClient)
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
      mediator.expireUnattended?.(requestId, timeoutMs);
    }, timeoutMs);
    timer.unref?.();
    timers.set(requestId, timer);
  }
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
