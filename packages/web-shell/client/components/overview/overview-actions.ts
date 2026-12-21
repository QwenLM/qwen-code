/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getSessionIdentity, type SessionCard } from './overview-model';

export type OverviewControlMutation = 'cancel' | 'release';

export interface OverviewControlTarget {
  card: SessionCard;
  isCurrent: boolean;
  isStandalone: boolean;
  ownerCwd?: string;
}

export interface OverviewControlFailure {
  identity: string;
  sessionId: string;
  label: string;
  error: string;
}

export interface OverviewControlBatchResult {
  mutation: OverviewControlMutation;
  attempted: number;
  succeededIdentities: Set<string>;
  failures: OverviewControlFailure[];
  refreshedWorkspaceCwds: Set<string>;
  refreshedStandalone: boolean;
}

export interface OverviewControlExecutorDeps {
  currentClientId?: string;
  cancelCurrentSession?: () => Promise<void>;
  cancelSession?: (sessionId: string, clientId?: string) => Promise<void>;
  releaseSession?: (sessionId: string) => Promise<void>;
  onRefreshWorkspace?: (workspaceCwd: string) => void;
  onRefreshStandalone?: () => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  const fallback = String(error ?? '').trim();
  return fallback || 'Unknown error';
}

/**
 * Execute row-level or batch stop (`cancel`) and idle-unload (`release`)
 * controls across primary, secondary trusted, and standalone sessions.
 *
 * Every target runs to settlement via `Promise.allSettled` so one failing
 * workspace never aborts the rest of the batch. Refresh notifications keep
 * standalone sessions isolated from workspace catalog invalidation.
 */
export async function executeSessionControlBatch(
  targets: readonly OverviewControlTarget[],
  mutation: OverviewControlMutation,
  deps: OverviewControlExecutorDeps,
): Promise<OverviewControlBatchResult> {
  const succeededIdentities = new Set<string>();
  const failures: OverviewControlFailure[] = [];
  const refreshedWorkspaceCwds = new Set<string>();
  let refreshedStandalone = false;

  if (targets.length === 0) {
    return {
      mutation,
      attempted: 0,
      succeededIdentities,
      failures,
      refreshedWorkspaceCwds,
      refreshedStandalone,
    };
  }

  for (const target of targets) {
    if (target.isStandalone) {
      refreshedStandalone = true;
    } else if (target.ownerCwd) {
      refreshedWorkspaceCwds.add(target.ownerCwd);
    }
  }

  const outcomes = await Promise.allSettled(
    targets.map(async (target) => {
      if (mutation === 'cancel') {
        if (target.isCurrent && deps.cancelCurrentSession) {
          await deps.cancelCurrentSession();
          return;
        }
        if (!deps.cancelSession) {
          throw new Error('Cancel action is unavailable');
        }
        await deps.cancelSession(
          target.card.sessionId,
          target.isCurrent ? deps.currentClientId : undefined,
        );
        return;
      }

      if (!deps.releaseSession) {
        throw new Error('Release action is unavailable');
      }
      await deps.releaseSession(target.card.sessionId);
    }),
  );

  outcomes.forEach((outcome, index) => {
    const target = targets[index]!;
    const identity = getSessionIdentity(target.card);
    if (outcome.status === 'fulfilled') {
      succeededIdentities.add(identity);
    } else {
      failures.push({
        identity,
        sessionId: target.card.sessionId,
        label: target.card.label,
        error: errorMessage(outcome.reason),
      });
    }
  });

  for (const cwd of refreshedWorkspaceCwds) {
    deps.onRefreshWorkspace?.(cwd);
  }
  if (refreshedStandalone) {
    deps.onRefreshStandalone?.();
  }

  return {
    mutation,
    attempted: targets.length,
    succeededIdentities,
    failures,
    refreshedWorkspaceCwds,
    refreshedStandalone,
  };
}

export function formatControlBatchError(
  result: OverviewControlBatchResult,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string | null {
  if (result.failures.length === 0) return null;

  const isStop = result.mutation === 'cancel';
  if (result.attempted === 1) {
    const prefix = t(
      isStop ? 'sessionsOverview.stopFailed' : 'sessionsOverview.releaseFailed',
    );
    return `${prefix}: ${result.failures[0]!.error}`;
  }

  const MAX_DETAILS = 3;
  const detailsParts = result.failures
    .slice(0, MAX_DETAILS)
    .map((failure) => `${failure.label}: ${failure.error}`);
  if (result.failures.length > MAX_DETAILS) {
    detailsParts.push(`+${result.failures.length - MAX_DETAILS}`);
  }
  const details = detailsParts.join('; ');

  if (result.succeededIdentities.size > 0) {
    return t(
      isStop
        ? 'sessionsOverview.stopPartialFailure'
        : 'sessionsOverview.releasePartialFailure',
      {
        succeeded: result.succeededIdentities.size,
        total: result.attempted,
        failed: result.failures.length,
        details,
      },
    );
  }

  return t(
    isStop
      ? 'sessionsOverview.stopBatchFailed'
      : 'sessionsOverview.releaseBatchFailed',
    {
      failed: result.failures.length,
      details,
    },
  );
}
