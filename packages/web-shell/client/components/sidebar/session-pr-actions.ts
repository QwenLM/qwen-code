import { useMemo } from 'react';
import type {
  DaemonClient,
  DaemonSessionPrBlockingReviewsResult,
  DaemonSessionPrDismissReviewResult,
  DaemonSessionPrInfo,
  DaemonSessionPrUpdateBranchResult,
} from '@qwen-code/sdk/daemon';
import type { SessionPrWorkspaceScope } from './session-pr-refresh';

export const SESSION_PR_ACTIONS_FEATURE = 'session_pr_actions' as const;

export interface SessionPrActionHandlers {
  updateBranch: (
    pr: DaemonSessionPrInfo,
  ) => Promise<DaemonSessionPrUpdateBranchResult>;
  listBlockingReviews: (
    pr: DaemonSessionPrInfo,
  ) => Promise<DaemonSessionPrBlockingReviewsResult>;
  dismissReview: (
    pr: DaemonSessionPrInfo,
    reviewId: string,
    message: string,
  ) => Promise<DaemonSessionPrDismissReviewResult>;
}

export function canPerformSessionPrActions(pr: DaemonSessionPrInfo): boolean {
  if (pr.state === 'merged' || pr.state === 'closed') return false;
  let url: URL;
  try {
    url = new URL(pr.url);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  return new RegExp(
    `^/[^/]+/[^/]+/pull/${pr.number}(?:/|\\.diff$|\\.patch$|$)`,
  ).test(url.pathname);
}

export function extractPrActionErrorMessage(error: unknown): string {
  const httpStatus =
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    typeof (error as { status?: unknown }).status === 'number'
      ? (error as { status: number }).status
      : undefined;
  const httpBody =
    typeof error === 'object' && error !== null && 'body' in error
      ? (error as { body?: unknown }).body
      : undefined;
  const bodyError =
    typeof httpBody === 'object' &&
    httpBody !== null &&
    'error' in httpBody &&
    typeof (httpBody as { error?: unknown }).error === 'string' &&
    (httpBody as { error: string }).error.trim()
      ? (httpBody as { error: string }).error.trim()
      : undefined;
  if (httpStatus !== undefined) {
    return bodyError ?? `HTTP ${httpStatus}`;
  }
  return error instanceof Error ? error.message : String(error);
}

interface SessionPrActionsOptions {
  scope: SessionPrWorkspaceScope;
  client: Pick<DaemonClient, 'workspaceByCwd'>;
  sessionPrActionsEnabled: boolean;
  standalone: boolean;
  refreshWorkspace: (cwd: string) => Promise<void> | void;
}

export function createSessionPrActions(
  options: SessionPrActionsOptions,
  sessionId: string,
): SessionPrActionHandlers | undefined {
  const { scope } = options;
  if (
    options.standalone ||
    !options.sessionPrActionsEnabled ||
    !scope.cwd.trim() ||
    (scope.kind !== 'primary' &&
      scope.kind !== 'locked' &&
      scope.kind !== 'restricted')
  ) {
    return undefined;
  }
  const cwd = scope.cwd;
  const reconcileCatalog = async () => {
    try {
      await options.refreshWorkspace(cwd);
    } catch {
      // Catalog reconciliation is best-effort once the daemon committed the
      // GitHub action; the returned PR snapshot still updates the open view.
    }
  };
  return {
    updateBranch: async (pr) => {
      const result = await options.client
        .workspaceByCwd(cwd)
        .updateSessionPrBranch(sessionId, pr.number, {
          ...(pr.activity?.headSha
            ? { expectedHeadSha: pr.activity.headSha }
            : {}),
        });
      await reconcileCatalog();
      return result;
    },
    listBlockingReviews: (pr) =>
      options.client
        .workspaceByCwd(cwd)
        .listSessionPrBlockingReviews(sessionId, pr.number),
    dismissReview: async (pr, reviewId, message) => {
      const result = await options.client
        .workspaceByCwd(cwd)
        .dismissSessionPrReview(sessionId, pr.number, reviewId, { message });
      await reconcileCatalog();
      return result;
    },
  };
}

export function createSessionPrActionsFactory<
  TSession extends { sessionId: string; workspaceCwd?: string },
>(options: {
  resolveScope: (session: TSession) => SessionPrWorkspaceScope;
  features?: readonly string[];
  client: Pick<DaemonClient, 'workspaceByCwd'>;
  refreshWorkspace: (cwd: string) => Promise<void> | void;
}) {
  const sessionPrActionsEnabled =
    options.features?.includes(SESSION_PR_ACTIONS_FEATURE) === true;
  return (session: TSession, extra: { standalone?: boolean } = {}) =>
    createSessionPrActions(
      {
        scope: options.resolveScope(session),
        client: options.client,
        sessionPrActionsEnabled,
        standalone: Boolean(extra.standalone),
        refreshWorkspace: options.refreshWorkspace,
      },
      session.sessionId,
    );
}

export function useSessionPrActionsFactory<
  TSession extends { sessionId: string; workspaceCwd?: string },
>(options: {
  resolveScope: (session: TSession) => SessionPrWorkspaceScope;
  features?: readonly string[];
  client: Pick<DaemonClient, 'workspaceByCwd'>;
  refreshWorkspace: (cwd: string) => Promise<void> | void;
}) {
  const { resolveScope, features, client, refreshWorkspace } = options;
  return useMemo(
    () =>
      createSessionPrActionsFactory<TSession>({
        resolveScope,
        features,
        client,
        refreshWorkspace,
      }),
    [resolveScope, features, client, refreshWorkspace],
  );
}
