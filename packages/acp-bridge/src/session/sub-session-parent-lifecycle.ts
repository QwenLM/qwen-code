/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ClientSideConnection } from '@agentclientprotocol/sdk';
import {
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_MAX_SESSION_HOLDS,
  type ActiveWorkHoldCategory,
} from '../bridgeTypes.js';
import {
  BridgeChannelClosedError,
  BridgeTimeoutError,
  SERVE_CONTROL_EXT_METHODS,
} from '../status.js';
import { requestChild } from '../channel/request-child.js';
import {
  isScheduledTaskRunSource,
  WORKSPACE_SEND_SOURCE_TYPE,
} from './session-source.js';

export const MAX_CLOSED_PARENT_SESSIONS = 1024;

export const ORPHANED_CHILD_CLOSE_CANDIDATE_OPTS = {
  allowShellOnlyHolds: true,
  ignoreCloseGrace: true,
} as const;

export const ORPHANED_CHILD_TEARDOWN_OPTS = {
  closeReason: 'parent_session_closed',
  allowCondemnedOwnerClose: true,
  allowShellOnlyHolds: true,
} as const;

export interface SubSessionLineageEntry {
  readonly sessionId: string;
  readonly parentSessionId?: string;
  readonly sourceType?: string;
  readonly sourceId?: string;
  readonly attachCount: number;
  readonly clientIds: ReadonlyMap<string, number>;
  readonly modelSpawnClientId?: string;
}

export function isUnattachedSubSession(entry: SubSessionLineageEntry): boolean {
  if (entry.attachCount !== 0) return false;
  const { clientIds, modelSpawnClientId } = entry;
  // The launcher keeps its original registration even after the turn ends.
  return (
    clientIds.size === 0 ||
    (clientIds.size === 1 &&
      modelSpawnClientId !== undefined &&
      clientIds.get(modelSpawnClientId) === 1)
  );
}

export function isCascadeEligibleChildSubSession(
  entry: Pick<
    SubSessionLineageEntry,
    'parentSessionId' | 'sourceType' | 'sourceId'
  >,
): boolean {
  return (
    entry.parentSessionId !== undefined &&
    entry.sourceType !== WORKSPACE_SEND_SOURCE_TYPE &&
    !isScheduledTaskRunSource(entry)
  );
}

export function isOrphanedUnattachedSubSession(
  entry: SubSessionLineageEntry,
  closedParentIds: ReadonlySet<string>,
): boolean {
  return (
    isCascadeEligibleChildSubSession(entry) &&
    isUnattachedSubSession(entry) &&
    closedParentIds.has(entry.parentSessionId!)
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

export function entryHasReportedHeldWork(
  entry: { childHolds: ReadonlyMap<string, ActiveWorkHoldCategory> | null },
  hasFreshHolds: boolean,
  nonShellOnly = false,
): boolean {
  if (!hasFreshHolds) return false;
  return nonShellOnly
    ? hasNonShellHoldCategories(entry.childHolds)
    : entry.childHolds !== null && entry.childHolds.size > 0;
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

/**
 * Keep the bounded record even when a child is still spawning and has not
 * entered `byId` yet. Already registered children can be closed immediately.
 */
export function recordClosedParentSession<T extends SubSessionLineageEntry>(
  closedParentIds: Set<string>,
  byId: ReadonlyMap<string, T>,
  parentSessionId: string,
): T[] {
  const unattachedChildren: T[] = [];
  for (const child of byId.values()) {
    if (
      child.parentSessionId !== parentSessionId ||
      !isCascadeEligibleChildSubSession(child)
    ) {
      continue;
    }
    if (isUnattachedSubSession(child)) {
      unattachedChildren.push(child);
    }
  }

  closedParentIds.delete(parentSessionId);
  closedParentIds.add(parentSessionId);
  if (closedParentIds.size > MAX_CLOSED_PARENT_SESSIONS) {
    const oldest = closedParentIds.values().next().value;
    if (oldest !== undefined) closedParentIds.delete(oldest);
  }
  return unattachedChildren;
}

export function cascadeClosedParentChildren<T extends SubSessionLineageEntry>(
  closedParentIds: Set<string>,
  byId: ReadonlyMap<string, T>,
  parentSessionId: string,
  onOrphanedChild: (child: T) => void,
): void {
  for (const child of recordClosedParentSession(
    closedParentIds,
    byId,
    parentSessionId,
  )) {
    onOrphanedChild(child);
  }
}

export async function closeOrphanedChildIfCandidate<
  T extends SubSessionLineageEntry,
>(
  entry: T,
  trigger: string,
  isCandidate: (
    entry: T,
    opts: typeof ORPHANED_CHILD_CLOSE_CANDIDATE_OPTS,
  ) => boolean,
  closeChild: (
    entry: T,
    opts: typeof ORPHANED_CHILD_TEARDOWN_OPTS & { trigger: string },
  ) => Promise<void>,
): Promise<void> {
  if (!isCandidate(entry, ORPHANED_CHILD_CLOSE_CANDIDATE_OPTS)) return;
  await closeChild(entry, { trigger, ...ORPHANED_CHILD_TEARDOWN_OPTS });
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
          requestChild(
            args.connection,
            SERVE_CONTROL_EXT_METHODS.sessionParent,
            {
              sessionId: args.sessionId,
              parentSessionId: args.parentSessionId,
            },
          ),
          remaining,
          'sessionParent',
        ),
        args.transportClosedReject,
      );
      persisted = parentResult?.persisted === true;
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
