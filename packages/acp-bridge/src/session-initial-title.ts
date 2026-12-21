/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface PendingInitialTitle {
  displayName: string;
  token: symbol;
}

export interface OptimisticInitialTitleEntry {
  displayName?: string;
  displayNameSource?: 'auto' | 'manual';
  pendingInitialTitle?: PendingInitialTitle;
}

export interface OptimisticInitialTitleHooks {
  isCurrent: () => boolean;
  persist: (displayName: string) => Promise<unknown>;
  onPublished: () => void;
  publishAuto: (displayName: string) => void;
  onError: (error: unknown) => void;
}

/**
 * Applies the optimistic initial title and settles its child persist. The
 * pending marker lets a same-name manual PATCH during that window upgrade the
 * source, keeps a failed persist from reverting a title the child has already
 * re-asserted, and keeps the settled-auto no-op intact.
 */
export function applyOptimisticInitialTitle(
  entry: OptimisticInitialTitleEntry,
  displayName: string,
  hooks: OptimisticInitialTitleHooks,
): void {
  const previousDisplayName = entry.displayName;
  const previousDisplayNameSource = entry.displayNameSource;
  const token = Symbol('initial-title');
  entry.pendingInitialTitle = { displayName, token };
  const clearPending = () => {
    if (entry.pendingInitialTitle?.token === token) {
      entry.pendingInitialTitle = undefined;
    }
  };
  const revertOptimistic = () => {
    if (
      !hooks.isCurrent() ||
      entry.displayNameSource === 'manual' ||
      entry.displayName !== displayName ||
      entry.pendingInitialTitle?.token !== token
    ) {
      return;
    }
    entry.displayName = previousDisplayName;
    entry.displayNameSource = previousDisplayNameSource;
  };
  // Mirror updateSessionMetadata: the live summary must report the title
  // immediately, not only after the child's async persist settles.
  entry.displayName = displayName;
  entry.displayNameSource = 'auto';
  // Keep the route's session lease free for admission and renames.
  void hooks
    .persist(displayName)
    .then((result) => {
      const outcome = result as { persisted?: boolean } | undefined;
      if (outcome?.persisted !== true) {
        revertOptimistic();
        clearPending();
        return;
      }
      clearPending();
      hooks.onPublished();
      // A manual rename can already be visible while its write queues
      // behind the automatic title write.
      if (
        !hooks.isCurrent() ||
        entry.displayNameSource === 'manual' ||
        entry.displayName !== displayName
      ) {
        return;
      }
      hooks.publishAuto(displayName);
    })
    .catch((error: unknown) => {
      revertOptimistic();
      clearPending();
      hooks.onError(error);
    });
}

/**
 * A manual PATCH repeating the still-pending optimistic initial title is a
 * user confirmation, not a no-op: it upgrades the source and persists so a
 * late auto title cannot replace it and a failed initial persist cannot revert
 * it.
 */
export function shouldUpgradePendingInitialTitle(
  entry: OptimisticInitialTitleEntry,
  titleSource: 'manual' | 'auto',
  nextDisplayName: string | undefined,
): boolean {
  return (
    titleSource === 'manual' &&
    entry.displayNameSource !== 'manual' &&
    entry.pendingInitialTitle !== undefined &&
    entry.pendingInitialTitle.displayName === nextDisplayName
  );
}
