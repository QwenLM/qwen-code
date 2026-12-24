/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { hasLiveWork } from '../../session-catalog/session-live-work';

export interface WorkingFoldExemptionOptions {
  /** Returns true when the session is the currently viewed/selected session. */
  isCurrentSession?: (session: DaemonSessionSummary) => boolean;
  /** Returns true when the session has an unread completed turn awaiting review. */
  isSessionUnread?: (session: DaemonSessionSummary) => boolean;
  /** Returns true when the session is pinned (in addition to `session.isPinned`). */
  isPinnedSession?: (session: DaemonSessionSummary) => boolean;
  /** Returns true when the session row is currently undergoing inline rename. */
  isEditingSession?: (session: DaemonSessionSummary) => boolean;
}

export interface WorkingFoldPartitionOptions
  extends WorkingFoldExemptionOptions {
  /**
   * When explicitly `false`, all entries remain in `active` in their original
   * order. Omitted (or `true`) enables partitioning.
   */
  enabled?: boolean;
}

export interface WorkingFoldPartitionResult<E> {
  /** Entries remaining in the active list, preserving relative order. */
  active: E[];
  /** Entries routed to the collapsible Working section, preserving relative order. */
  working: E[];
  /** Number of top-level (root) session families in `working`. */
  workingRootCount: number;
}

/**
 * Whether a single session currently has autonomous work in flight
 * (active prompt, active session work, queued prompts, active background turn,
 * or running background tasks).
 */
export function hasSessionOngoingWork(session: DaemonSessionSummary): boolean {
  return (
    hasLiveWork(session) ||
    (session.pendingPromptCount ?? 0) > 0 ||
    session.backgroundTurn !== undefined
  );
}

/**
 * Whether a single session requires human attention or must remain visible in
 * the active list regardless of ongoing work.
 */
export function isSessionWorkingFoldExempt(
  session: DaemonSessionSummary,
  options: WorkingFoldExemptionOptions = {},
): boolean {
  if (session.isWaitingForPermission === true) return true;
  if (session.isWaitingForUserQuestion === true) return true;
  if ((session.pendingInteractionCount ?? 0) > 0) return true;
  if ((session.pendingInteractions?.length ?? 0) > 0) return true;
  if (session.hasTurnError === true || Boolean(session.turnError)) return true;
  if (session.needsContinuation === true) return true;
  if (
    session.isPinned === true ||
    options.isPinnedSession?.(session) === true
  ) {
    return true;
  }
  if (options.isCurrentSession?.(session) === true) return true;
  if (options.isSessionUnread?.(session) === true) return true;
  if (options.isEditingSession?.(session) === true) return true;
  return false;
}

/**
 * Whether a single session qualifies as autonomously working without needing
 * human intervention.
 */
export function isSessionWorking(
  session: DaemonSessionSummary,
  options: WorkingFoldExemptionOptions = {},
): boolean {
  return (
    hasSessionOngoingWork(session) &&
    !isSessionWorkingFoldExempt(session, options)
  );
}

function scopedKey(scope: string | undefined, sessionId: string): string {
  return `${scope ?? ''}\0${sessionId}`;
}

/**
 * Partitions an ordered list of session-backed entries into `active` and
 * `working` buckets while keeping parent-child session trees atomic.
 *
 * A tree family (a root session plus its in-list children) enters `working`
 * iff at least one member has ongoing autonomous work and no member is exempt.
 * Orphan child sessions whose parent is not present in the list form their own
 * single-member unit, matching `buildSessionTree`.
 */
export function partitionWorkingEntries<E>(
  entries: readonly E[],
  getSession: (entry: E) => DaemonSessionSummary,
  options: WorkingFoldPartitionOptions & {
    getScope?: (entry: E) => string | undefined;
    /** Optional out-of-list family members (e.g. child sessions omitted from flat views) that participate in the family's work and exemption checks. */
    getExtraFamilyMembers?: (
      entry: E,
    ) => readonly DaemonSessionSummary[] | undefined;
  } = {},
): WorkingFoldPartitionResult<E> {
  if (options.enabled === false || entries.length === 0) {
    return { active: entries.slice(), working: [], workingRootCount: 0 };
  }

  const getScope =
    options.getScope ?? ((entry: E) => getSession(entry).workspaceCwd);

  const rootKeys = new Set<string>();
  const resolved = entries.map((entry) => {
    const session = getSession(entry);
    const scope = getScope(entry);
    const key = scopedKey(scope, session.sessionId);
    if (!session.parentSessionId) {
      rootKeys.add(key);
    }
    return { entry, session, scope, key };
  });

  const familyState = new Map<
    string,
    { hasOngoingWork: boolean; hasExempt: boolean }
  >();
  const familyKeyByIndex = new Array<string>(resolved.length);
  const isRootByIndex = new Array<boolean>(resolved.length);

  const applyMember = (
    state: { hasOngoingWork: boolean; hasExempt: boolean },
    member: DaemonSessionSummary,
  ) => {
    if (!state.hasOngoingWork && hasSessionOngoingWork(member)) {
      state.hasOngoingWork = true;
    }
    if (!state.hasExempt && isSessionWorkingFoldExempt(member, options)) {
      state.hasExempt = true;
    }
  };

  for (let i = 0; i < resolved.length; i += 1) {
    const item = resolved[i]!;
    const parentId = item.session.parentSessionId;
    const parentKey = parentId ? scopedKey(item.scope, parentId) : undefined;
    const attachedToParent = parentKey !== undefined && rootKeys.has(parentKey);
    const familyKey = attachedToParent ? parentKey : item.key;
    familyKeyByIndex[i] = familyKey;
    isRootByIndex[i] = !attachedToParent;

    const state = familyState.get(familyKey) ?? {
      hasOngoingWork: false,
      hasExempt: false,
    };
    applyMember(state, item.session);
    const extraMembers = options.getExtraFamilyMembers?.(item.entry);
    if (extraMembers) {
      for (const extra of extraMembers) {
        applyMember(state, extra);
      }
    }
    familyState.set(familyKey, state);
  }

  const active: E[] = [];
  const working: E[] = [];
  let workingRootCount = 0;

  for (let i = 0; i < resolved.length; i += 1) {
    const state = familyState.get(familyKeyByIndex[i]!);
    if (state && state.hasOngoingWork && !state.hasExempt) {
      working.push(resolved[i]!.entry);
      if (isRootByIndex[i]) workingRootCount += 1;
    } else {
      active.push(resolved[i]!.entry);
    }
  }

  return { active, working, workingRootCount };
}

/**
 * Convenience wrapper over `partitionWorkingEntries` for plain
 * `DaemonSessionSummary` arrays.
 */
export function partitionWorkingSessions<
  T extends DaemonSessionSummary = DaemonSessionSummary,
>(
  sessions: readonly T[],
  options: WorkingFoldPartitionOptions = {},
): WorkingFoldPartitionResult<T> {
  return partitionWorkingEntries(sessions, (session) => session, options);
}
