/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChangeOverviewUnit } from '../artifacts/change-overview';

export type ChangesScopeItem =
  | ChangeOverviewUnit
  | {
      kind: 'turn';
      id: 'turn';
      filesCount: number;
    };

export interface BuildChangesScopesOptions {
  gitOverviewEnabled: boolean;
  gitAvailable: boolean;
  units: readonly ChangeOverviewUnit[];
  turnChangesCount: number;
}

/**
 * Assemble the scope list shown in the unified Changes panel:
 * 1. `Uncommitted` always stays first when git is available.
 * 2. `Turn` follows `Uncommitted` whenever turn-level tool edits exist.
 * 3. Bound PRs follow in reverse binding order (preserved from `units`).
 * 4. Uncovered loose commits follow PRs (preserved from `units`).
 */
export function buildChangesScopes({
  gitOverviewEnabled,
  gitAvailable,
  units,
  turnChangesCount,
}: BuildChangesScopesOptions): ChangesScopeItem[] {
  const scopes: ChangesScopeItem[] = [];
  const hasGitUnits = gitOverviewEnabled && gitAvailable && units.length > 0;
  const hasTurn = turnChangesCount > 0;

  if (hasGitUnits) {
    const uncommitted = units.find((unit) => unit.kind === 'uncommitted');
    if (uncommitted) {
      scopes.push(uncommitted);
    }
    if (hasTurn) {
      scopes.push({ kind: 'turn', id: 'turn', filesCount: turnChangesCount });
    }
    for (const unit of units) {
      if (unit.kind !== 'uncommitted') {
        scopes.push(unit);
      }
    }
    return scopes;
  }

  if (hasTurn) {
    scopes.push({ kind: 'turn', id: 'turn', filesCount: turnChangesCount });
  }
  return scopes;
}

export interface ResolveChangesScopeOptions {
  scopes: readonly ChangesScopeItem[];
  selectedId: string;
  gitOverviewEnabled: boolean;
  gitAvailable: boolean;
  loading: boolean;
  loadFailed: boolean;
  hasTurnChanges: boolean;
}

/**
 * Resolve the effective active scope id from user selection + live state:
 * - Selecting `turn` stays active whenever turn changes exist, even while git
 *   scopes are loading or transiently failed.
 * - Selecting `uncommitted` falls back to `turn` once a workspace is confirmed
 *   non-git or git loading fails transiently while turn edits exist, avoiding
 *   a dead screen.
 * - Stale PR/commit ids after a refresh fall back to the first available scope.
 */
export function resolveSelectedChangesScope({
  scopes,
  selectedId,
  gitOverviewEnabled,
  gitAvailable,
  loading,
  loadFailed,
  hasTurnChanges,
}: ResolveChangesScopeOptions): string | undefined {
  if (selectedId === 'turn' && hasTurnChanges) {
    return 'turn';
  }
  if (scopes.some((scope) => scope.id === selectedId)) {
    return selectedId;
  }
  if (selectedId === 'uncommitted' && gitOverviewEnabled) {
    if (!loading && (!gitAvailable || loadFailed) && hasTurnChanges) {
      return 'turn';
    }
    if (loading || loadFailed || !gitAvailable) {
      return 'uncommitted';
    }
  }
  return scopes[0]?.id;
}

export function getInitialChangesScope(
  initialScope: 'turn' | 'uncommitted' | undefined,
  gitOverviewEnabled: boolean,
  hasTurnChanges: boolean,
): 'turn' | 'uncommitted' {
  if (initialScope === 'uncommitted') {
    return 'uncommitted';
  }
  if (hasTurnChanges) return 'turn';
  return gitOverviewEnabled ? 'uncommitted' : 'turn';
}

export interface RestorableChangesTabLike {
  id: string;
  kind: string;
  initialScope?: 'turn' | 'uncommitted';
  changes?: readonly unknown[];
  sourceTurnId?: string;
  sourceToolCallIds?: readonly string[];
  sourceSessionId?: string;
  needsTurnHistory?: boolean;
  selectedPath?: string;
}

export interface BuildUnifiedChangesTabInput<
  TChange extends { toolCallId: string },
> {
  title: string;
  workspaceCwd: string;
  workspaceId?: string;
  sessionId?: string;
  latestReviewChanges: readonly TChange[];
  latestReviewTurnId?: string;
  scopeRequestId?: number;
}

export function buildUnifiedChangesTab<TChange extends { toolCallId: string }>({
  title,
  workspaceCwd,
  workspaceId,
  sessionId,
  latestReviewChanges,
  latestReviewTurnId,
  scopeRequestId,
}: BuildUnifiedChangesTabInput<TChange>) {
  const hasTurn = latestReviewChanges.length > 0;
  return {
    id: 'review',
    kind: 'review' as const,
    title,
    workspaceCwd,
    ...(workspaceId ? { workspaceId } : {}),
    ...(sessionId ? { sourceSessionId: sessionId } : {}),
    ...(hasTurn
      ? {
          changes: latestReviewChanges,
          unfilteredChanges: latestReviewChanges,
          ...(latestReviewTurnId ? { sourceTurnId: latestReviewTurnId } : {}),
          sourceToolCallIds: latestReviewChanges.map((c) => c.toolCallId),
        }
      : {}),
    initialScope: 'uncommitted' as const,
    ...(scopeRequestId !== undefined ? { scopeRequestId } : {}),
  };
}

export interface RestoreUncommittedChangesTabInput<TChange> {
  id?: string;
  title: string;
  workspaceCwd?: string;
  workspaceId?: string;
  sessionId?: string;
  selectedPath?: string;
  latestReviewChanges: readonly TChange[];
}

export interface RestoredReviewChangesTab<TChange> {
  id: string;
  kind: 'review';
  title: string;
  workspaceCwd: string;
  workspaceId?: string;
  sourceSessionId?: string;
  sourceTurnId?: string;
  sourceToolCallIds?: readonly string[];
  initialScope?: 'turn' | 'uncommitted';
  selectedPath?: string;
  changes?: readonly TChange[];
  unfilteredChanges?: readonly TChange[];
  needsTurnHistory?: boolean;
}

export function parseLegacyChangeOverviewTab(tab: Record<string, unknown>) {
  if (typeof tab['workspaceCwd'] !== 'string') return undefined;
  return {
    id: 'review',
    kind: 'review' as const,
    // Empty title lets ArtifactPanel resolve the localized Changes label rather
    // than carrying over the retired "Change overview" title.
    title: '',
    workspaceCwd: tab['workspaceCwd'],
    ...(typeof tab['workspaceId'] === 'string'
      ? { workspaceId: tab['workspaceId'] }
      : {}),
    ...(typeof tab['sessionId'] === 'string'
      ? { sourceSessionId: tab['sessionId'] }
      : {}),
    initialScope: 'uncommitted' as const,
  };
}

export interface PreparedRestoredReviewTab<
  TChange,
  TTab extends RestorableChangesTabLike = RestorableChangesTabLike,
> {
  handled: boolean;
  tab?: RestoredReviewChangesTab<TChange>;
  normalizedScope?: 'turn' | 'uncommitted';
  uncommittedFallback?: RestoredReviewChangesTab<TChange>;
  sourceTab?: TTab;
}

export function prepareRestoredReviewTab<
  TChange,
  TTab extends RestorableChangesTabLike & {
    title: string;
    workspaceCwd?: string;
    workspaceId?: string;
    sourceSessionId?: string;
  },
>({
  tab,
  changeOverviewEnabled,
  reviewEnabled,
  fallbackWorkspaceCwd,
  resolveWorkspaceId,
  sessionId,
  latestReviewChanges,
}: {
  tab: TTab;
  changeOverviewEnabled: boolean;
  reviewEnabled: boolean;
  fallbackWorkspaceCwd?: string;
  resolveWorkspaceId: (workspaceCwd?: string) => string | undefined;
  sessionId?: string;
  latestReviewChanges: readonly TChange[];
}): PreparedRestoredReviewTab<TChange, TTab> {
  const hasTurnIdentity = Boolean(
    tab.sourceTurnId || tab.sourceToolCallIds?.length,
  );
  const restoreUncommitted = (
    workspaceCwd?: string,
    preserveTurnIdentity = false,
  ) => {
    const common = {
      id: tab.id,
      title: tab.title,
      workspaceCwd,
      workspaceId: tab.workspaceId ?? resolveWorkspaceId(workspaceCwd),
      sessionId,
      selectedPath: tab.selectedPath,
    };
    return preserveTurnIdentity && reviewEnabled
      ? restoreUncommittedChangesPreservingTurn<TChange>({
          ...common,
          sourceTurnId: tab.sourceTurnId,
          sourceToolCallIds: tab.sourceToolCallIds,
        })
      : restoreUncommittedChangesTab<TChange>({
          ...common,
          latestReviewChanges,
        });
  };
  if (tab.initialScope === 'uncommitted' && !hasTurnIdentity) {
    return {
      handled: true,
      tab: changeOverviewEnabled
        ? restoreUncommitted(tab.workspaceCwd ?? fallbackWorkspaceCwd)
        : undefined,
    };
  }
  const normalizedScope =
    tab.initialScope === 'uncommitted' && !changeOverviewEnabled
      ? undefined
      : tab.initialScope;
  let uncommittedFallback: RestoredReviewChangesTab<TChange> | undefined;
  if (changeOverviewEnabled) {
    const workspaceCwd = tab.workspaceCwd ?? fallbackWorkspaceCwd;
    uncommittedFallback =
      reviewEnabled && hasTurnIdentity
        ? restoreUncommittedChangesPreservingTurn<TChange>({
            id: tab.id,
            title: tab.title,
            workspaceCwd,
            workspaceId: tab.workspaceId ?? resolveWorkspaceId(workspaceCwd),
            sessionId,
            selectedPath: tab.selectedPath,
            sourceTurnId: tab.sourceTurnId,
            sourceToolCallIds: tab.sourceToolCallIds,
            initialScope: normalizedScope,
          })
        : restoreUncommittedChangesTab<TChange>({
            id: tab.id,
            title: tab.title,
            workspaceCwd,
            workspaceId: tab.workspaceId ?? resolveWorkspaceId(workspaceCwd),
            sessionId,
            selectedPath: tab.selectedPath,
            latestReviewChanges,
          });
  }
  return { handled: false, normalizedScope, uncommittedFallback };
}

export function restoreUncommittedChangesTab<TChange>({
  id = 'review',
  title,
  workspaceCwd,
  workspaceId,
  sessionId,
  selectedPath,
  latestReviewChanges,
}: RestoreUncommittedChangesTabInput<TChange>):
  | RestoredReviewChangesTab<TChange>
  | undefined {
  if (!workspaceCwd) return undefined;
  return {
    id,
    kind: 'review' as const,
    title,
    workspaceCwd,
    ...(workspaceId ? { workspaceId } : {}),
    ...(sessionId ? { sourceSessionId: sessionId } : {}),
    ...(selectedPath ? { selectedPath } : {}),
    initialScope: 'uncommitted' as const,
    ...(latestReviewChanges.length > 0
      ? {
          changes: latestReviewChanges,
          unfilteredChanges: latestReviewChanges,
        }
      : {}),
  };
}

export type RestoreUncommittedWithTurnInput<TChange> = Omit<
  RestoreUncommittedChangesTabInput<TChange>,
  'latestReviewChanges'
> & {
  sourceTurnId?: string;
  sourceToolCallIds?: readonly string[];
  initialScope?: 'turn' | 'uncommitted';
};

export function restoreUncommittedChangesPreservingTurn<TChange>({
  sourceTurnId,
  sourceToolCallIds,
  initialScope,
  ...input
}: RestoreUncommittedWithTurnInput<TChange>):
  | RestoredReviewChangesTab<TChange>
  | undefined {
  const base = restoreUncommittedChangesTab<TChange>({
    ...input,
    latestReviewChanges: [],
  });
  if (!base) return undefined;
  const { initialScope: _baseScope, ...rest } = base;
  return {
    ...rest,
    ...(initialScope ? { initialScope } : {}),
    ...(sourceTurnId ? { sourceTurnId } : {}),
    ...(sourceToolCallIds?.length ? { sourceToolCallIds } : {}),
    changes: [],
    unfilteredChanges: [],
    needsTurnHistory: true,
  };
}

/**
 * Collapse duplicate `'review'` tabs produced when a browser profile persisted
 * both a legacy `review` tab and a legacy `change_overview` tab (now migrated
 * to `id: 'review'`), and remap a legacy `'change_overview'` activeTabId.
 */
export function dedupeRestoredChangesTabs<T extends RestorableChangesTabLike>(
  tabs: readonly T[],
  activeTabId: string | null,
): { tabs: T[]; activeTabId: string | null } {
  const mappedActiveTabId =
    activeTabId === 'change_overview' ? 'review' : activeTabId;
  let reviewIndex = -1;
  const result: T[] = [];

  for (const tab of tabs) {
    if (tab.id !== 'review') {
      const hasTurn = Boolean(
        tab.sourceTurnId || tab.sourceToolCallIds?.length,
      );
      result.push(
        tab.kind === 'review' && hasTurn && !tab.initialScope
          ? { ...tab, initialScope: 'turn' }
          : tab,
      );
      continue;
    }
    if (reviewIndex === -1) {
      reviewIndex = result.length;
      const hasTurn = Boolean(
        tab.sourceTurnId || tab.sourceToolCallIds?.length,
      );
      const defaultScope =
        tab.initialScope ??
        (activeTabId === 'change_overview'
          ? 'uncommitted'
          : hasTurn
            ? 'turn'
            : undefined);
      result.push(defaultScope ? { ...tab, initialScope: defaultScope } : tab);
      continue;
    }
    const existing = result[reviewIndex]!;
    // A migrated change_overview tab may carry hydrated latest `changes`
    // without owning a turn; only explicit turn identity marks a turn tab.
    const existingHasTurn = Boolean(
      existing.sourceTurnId || existing.sourceToolCallIds?.length,
    );
    const incomingHasTurn = Boolean(
      tab.sourceTurnId || tab.sourceToolCallIds?.length,
    );
    let base = !existingHasTurn && incomingHasTurn ? tab : existing;
    let other = base === existing ? tab : existing;
    if (
      activeTabId === 'change_overview' &&
      base.kind === 'pending' &&
      other.kind === 'review'
    ) {
      const pendingTurn = base;
      base = other;
      other = pendingTurn;
    }
    const baseHasTurn = Boolean(
      base.sourceTurnId || base.sourceToolCallIds?.length,
    );
    const hasTurnIdentity = existingHasTurn || incomingHasTurn;
    const initialScope =
      activeTabId === 'change_overview'
        ? !hasTurnIdentity
          ? 'uncommitted'
          : (base.initialScope ??
            existing.initialScope ??
            tab.initialScope ??
            'uncommitted')
        : (base.initialScope ??
          (baseHasTurn ? 'turn' : (existing.initialScope ?? tab.initialScope)));
    const otherHasTurn = Boolean(
      other.sourceTurnId || other.sourceToolCallIds?.length,
    );
    const inheritPendingTurn =
      base.kind === 'review' &&
      !baseHasTurn &&
      other.kind === 'pending' &&
      otherHasTurn;
    result[reviewIndex] = {
      ...base,
      ...(initialScope ? { initialScope } : {}),
      ...(inheritPendingTurn
        ? {
            ...(other.sourceTurnId ? { sourceTurnId: other.sourceTurnId } : {}),
            ...(other.sourceToolCallIds?.length
              ? { sourceToolCallIds: other.sourceToolCallIds }
              : {}),
            ...(other.sourceSessionId
              ? { sourceSessionId: other.sourceSessionId }
              : {}),
            ...(other.selectedPath && !base.selectedPath
              ? { selectedPath: other.selectedPath }
              : {}),
            changes: [],
            unfilteredChanges: [],
            needsTurnHistory: true,
          }
        : {}),
    } as T;
  }

  return { tabs: result, activeTabId: mappedActiveTabId };
}
