/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ClientSideConnection } from '@agentclientprotocol/sdk';
import {
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_MAX_SESSION_HOLDS,
  ACTIVE_WORK_STALE_INTERVALS,
  type ActiveWorkHeartbeatCapabilityV1,
  type ActiveWorkHoldCategory,
} from './bridgeTypes.js';
import {
  BridgeChannelClosedError,
  BridgeTimeoutError,
  SERVE_CONTROL_EXT_METHODS,
} from './status.js';

export const MAX_CLOSED_PARENT_SESSIONS = 1024;

export interface SubSessionLineageEntry {
  readonly sessionId: string;
  readonly parentSessionId?: string;
  readonly attachCount: number;
}

export function isUnattachedSubSession(entry: SubSessionLineageEntry): boolean {
  return entry.parentSessionId !== undefined && entry.attachCount === 0;
}

export function isOrphanedUnattachedSubSession(
  entry: SubSessionLineageEntry,
  closedParentIds: ReadonlySet<string>,
): boolean {
  return (
    entry.parentSessionId !== undefined &&
    entry.attachCount === 0 &&
    closedParentIds.has(entry.parentSessionId)
  );
}

export function hasNonShellHoldCategories(
  holds: ReadonlyMap<string, ActiveWorkHoldCategory> | null,
): boolean {
  if (holds === null || holds.size === 0) return false;
  for (const category of holds.values()) {
    if (category !== 'shell') return true;
  }
  return false;
}

export function childHoldsAreFresh(
  childHoldsAt: number | null,
  capability: Pick<ActiveWorkHeartbeatCapabilityV1, 'intervalMs'>,
  now = Date.now(),
): boolean {
  if (childHoldsAt === null) return false;
  return (
    now - childHoldsAt <= capability.intervalMs * ACTIVE_WORK_STALE_INTERVALS
  );
}

export function parseRefusedCloseHolds(
  holds: unknown,
): Map<string, ActiveWorkHoldCategory> | null {
  if (!Array.isArray(holds) || holds.length > ACTIVE_WORK_MAX_SESSION_HOLDS) {
    return null;
  }
  const adopted = new Map<string, ActiveWorkHoldCategory>();
  for (const hold of holds) {
    if (typeof hold !== 'object' || hold === null) continue;
    const record = hold as Record<string, unknown>;
    const id = record['id'];
    const category = record['category'];
    if (
      typeof id === 'string' &&
      typeof category === 'string' &&
      ACTIVE_WORK_HOLD_CATEGORIES.includes(category as ActiveWorkHoldCategory)
    ) {
      adopted.set(id, category as ActiveWorkHoldCategory);
    }
  }
  return adopted;
}

export function entryHasLocalWorkSnapshot(entry: {
  mcpAppCalls?: ReadonlyMap<unknown, unknown>;
  pendingPromptCount: number;
  pendingAgentNotificationCount: number;
  sideRequestCount: number;
  backgroundTurn?: unknown;
}): boolean {
  return (
    (entry.mcpAppCalls?.size ?? 0) > 0 ||
    entry.pendingPromptCount > 0 ||
    entry.pendingAgentNotificationCount > 0 ||
    entry.sideRequestCount > 0 ||
    !!entry.backgroundTurn
  );
}

/**
 * Records a closed parent session id (bounded FIFO) when any live session
 * references it as `parentSessionId`, and returns all currently unattached
 * live children (`attachCount === 0`) so the caller can cascade conditional
 * close (`allowShellOnlyHolds: true`).
 */
export function recordClosedParentSession<T extends SubSessionLineageEntry>(
  closedParentIds: Set<string>,
  byId: ReadonlyMap<string, T>,
  parentSessionId: string,
): T[] {
  let hasAnyLiveChild = false;
  const unattachedChildren: T[] = [];
  for (const child of byId.values()) {
    if (child.parentSessionId !== parentSessionId) continue;
    hasAnyLiveChild = true;
    if (child.attachCount === 0) {
      unattachedChildren.push(child);
    }
  }
  if (!hasAnyLiveChild) return unattachedChildren;

  closedParentIds.delete(parentSessionId);
  closedParentIds.add(parentSessionId);
  if (closedParentIds.size > MAX_CLOSED_PARENT_SESSIONS) {
    const oldest = closedParentIds.values().next().value;
    if (oldest !== undefined) closedParentIds.delete(oldest);
  }
  return unattachedChildren;
}

export interface PersistSubSessionParentLinkArgs {
  readonly sessionId: string;
  readonly parentSessionId: string;
  readonly connection: Pick<ClientSideConnection, 'extMethod'>;
  readonly initTimeoutMs: number;
  readonly maxAttempts: number;
  readonly withTimeout: <T>(
    promise: Promise<T>,
    timeoutMs: number,
    label: string,
  ) => Promise<T>;
  readonly raceLongLived: <T>(
    promise: Promise<T>,
    abortPromise: Promise<never>,
  ) => Promise<T>;
  readonly transportClosedReject: Promise<never>;
  readonly writeStderrLine: (line: string) => void;
}

export async function persistSubSessionParentLink(
  args: PersistSubSessionParentLinkArgs,
): Promise<boolean> {
  const parentDeadline = Date.now() + args.initTimeoutMs;
  let lastParentErr: string | undefined;
  let persisted = false;
  for (let attempt = 1; attempt <= args.maxAttempts; attempt++) {
    const remaining = parentDeadline - Date.now();
    if (remaining <= 0) {
      persisted = false;
      lastParentErr = 'deadline exceeded';
      break;
    }
    try {
      const parentResult = await args.raceLongLived(
        args.withTimeout(
          args.connection.extMethod(SERVE_CONTROL_EXT_METHODS.sessionParent, {
            sessionId: args.sessionId,
            parentSessionId: args.parentSessionId,
          }),
          remaining,
          'sessionParent',
        ),
        args.transportClosedReject,
      );
      persisted =
        (parentResult as { persisted?: boolean } | undefined)?.persisted ===
        true;
      break;
    } catch (err) {
      lastParentErr = err instanceof Error ? err.message : String(err);
      const terminal =
        err instanceof BridgeTimeoutError ||
        err instanceof BridgeChannelClosedError ||
        attempt === args.maxAttempts;
      if (terminal) {
        persisted = false;
        break;
      }
    }
  }
  if (!persisted) {
    args.writeStderrLine(
      `qwen serve: parentSessionId for ${args.sessionId} was not persisted ` +
        `(${lastParentErr ?? 'unknown'}) — the parent link is live-only ` +
        `until restart (reported to the caller via parentSessionPersisted=false)`,
    );
  }
  return persisted;
}
