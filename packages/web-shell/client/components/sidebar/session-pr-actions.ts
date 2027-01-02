import { useMemo } from 'react';
import type {
  DaemonClient,
  DaemonSessionPrBlockingReviewsResult,
  DaemonSessionPrDisableAutoMergeResult,
  DaemonSessionPrDismissReviewResult,
  DaemonSessionPrEnableAutoMergeOptions,
  DaemonSessionPrEnableAutoMergeResult,
  DaemonSessionPrInfo,
  DaemonSessionPrMergeInfo,
  DaemonSessionPrMergeOptions,
  DaemonSessionPrMergeResult,
  DaemonSessionPrRetargetInfo,
  DaemonSessionPrRetargetOptions,
  DaemonSessionPrRetargetResult,
  DaemonSessionPrUpdateBranchResult,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  SESSION_PR_REFRESH_FEATURE,
  createSessionPrRefreshAction,
  resolveSessionPrWorkspaceScope,
  type SessionPrWorkspaceScope,
} from './session-pr-refresh';

export const SESSION_PR_ACTIONS_FEATURE = 'session_pr_actions' as const;
export const SESSION_PR_MERGE_FEATURE = 'session_pr_merge' as const;
export const SESSION_PR_RETARGET_FEATURE = 'session_pr_retarget' as const;

export interface SessionPrMergeHandlers {
  getMergeInfo: (pr: DaemonSessionPrInfo) => Promise<DaemonSessionPrMergeInfo>;
  merge: (
    pr: DaemonSessionPrInfo,
    options: DaemonSessionPrMergeOptions,
  ) => Promise<DaemonSessionPrMergeResult>;
  enableAutoMerge: (
    pr: DaemonSessionPrInfo,
    options: DaemonSessionPrEnableAutoMergeOptions,
  ) => Promise<DaemonSessionPrEnableAutoMergeResult>;
  disableAutoMerge: (
    pr: DaemonSessionPrInfo,
  ) => Promise<DaemonSessionPrDisableAutoMergeResult>;
}

export interface SessionPrRetargetHandlers {
  getRetargetInfo: (
    pr: DaemonSessionPrInfo,
  ) => Promise<DaemonSessionPrRetargetInfo>;
  retarget: (
    pr: DaemonSessionPrInfo,
    options: DaemonSessionPrRetargetOptions,
  ) => Promise<DaemonSessionPrRetargetResult>;
}

export interface SessionPrActionHandlers {
  updateBranch?: (
    pr: DaemonSessionPrInfo,
  ) => Promise<DaemonSessionPrUpdateBranchResult>;
  listBlockingReviews?: (
    pr: DaemonSessionPrInfo,
  ) => Promise<DaemonSessionPrBlockingReviewsResult>;
  dismissReview?: (
    pr: DaemonSessionPrInfo,
    reviewId: string,
    message: string,
  ) => Promise<DaemonSessionPrDismissReviewResult>;
  merge?: SessionPrMergeHandlers;
  retarget?: SessionPrRetargetHandlers;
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
  sessionPrMergeEnabled?: boolean;
  sessionPrRetargetEnabled?: boolean;
  standalone: boolean;
  refreshWorkspace: (cwd: string) => Promise<void> | void;
}

export function createSessionPrActions(
  options: SessionPrActionsOptions,
  sessionId: string,
): SessionPrActionHandlers | undefined {
  const { scope } = options;
  const actionsEnabled = options.sessionPrActionsEnabled;
  const mergeEnabled = options.sessionPrMergeEnabled === true;
  const retargetEnabled = options.sessionPrRetargetEnabled === true;
  if (
    options.standalone ||
    (!actionsEnabled && !mergeEnabled && !retargetEnabled) ||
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
  const handlers: SessionPrActionHandlers = {};
  if (actionsEnabled) {
    handlers.updateBranch = async (pr) => {
      try {
        return await options.client
          .workspaceByCwd(cwd)
          .updateSessionPrBranch(sessionId, pr.number, {
            ...(pr.activity?.headSha
              ? { expectedHeadSha: pr.activity.headSha }
              : {}),
          });
      } finally {
        await reconcileCatalog();
      }
    };
    handlers.listBlockingReviews = (pr) =>
      options.client
        .workspaceByCwd(cwd)
        .listSessionPrBlockingReviews(sessionId, pr.number);
    handlers.dismissReview = async (pr, reviewId, message) => {
      try {
        return await options.client
          .workspaceByCwd(cwd)
          .dismissSessionPrReview(sessionId, pr.number, reviewId, { message });
      } finally {
        await reconcileCatalog();
      }
    };
  }
  if (mergeEnabled) {
    handlers.merge = {
      getMergeInfo: (pr) =>
        options.client
          .workspaceByCwd(cwd)
          .getSessionPrMergeInfo(sessionId, pr.number),
      merge: async (pr, mergeOptions) => {
        try {
          return await options.client
            .workspaceByCwd(cwd)
            .mergeSessionPr(sessionId, pr.number, mergeOptions);
        } finally {
          await reconcileCatalog();
        }
      },
      enableAutoMerge: async (pr, autoMergeOptions) => {
        try {
          return await options.client
            .workspaceByCwd(cwd)
            .enableSessionPrAutoMerge(sessionId, pr.number, autoMergeOptions);
        } finally {
          await reconcileCatalog();
        }
      },
      disableAutoMerge: async (pr) => {
        try {
          return await options.client
            .workspaceByCwd(cwd)
            .disableSessionPrAutoMerge(sessionId, pr.number);
        } finally {
          await reconcileCatalog();
        }
      },
    };
  }
  if (retargetEnabled) {
    handlers.retarget = {
      getRetargetInfo: (pr) =>
        options.client
          .workspaceByCwd(cwd)
          .getSessionPrRetargetInfo(sessionId, pr.number),
      retarget: async (pr, retargetOptions) => {
        try {
          return await options.client
            .workspaceByCwd(cwd)
            .retargetSessionPr(sessionId, pr.number, retargetOptions);
        } finally {
          await reconcileCatalog();
        }
      },
    };
  }
  return handlers;
}

export function createSessionPrWorkspaceBindings(options: {
  sessionId: string;
  sessionWorkspaceCwd?: string;
  workspaces?: readonly DaemonWorkspaceCapability[];
  primaryWorkspaceCwd?: string;
  features?: readonly string[];
  standalone?: boolean;
  client: Pick<DaemonClient, 'workspaceByCwd'>;
  refreshWorkspace: (cwd: string) => Promise<void> | void;
}): {
  scope: SessionPrWorkspaceScope;
  onRefreshPr?: (pr: DaemonSessionPrInfo) => Promise<DaemonSessionPrInfo>;
  prActions?: SessionPrActionHandlers;
} {
  const scope = resolveSessionPrWorkspaceScope({
    sessionWorkspaceCwd: options.sessionWorkspaceCwd,
    workspaces: options.workspaces,
    primaryWorkspaceCwd: options.primaryWorkspaceCwd,
  });
  const standalone = Boolean(options.standalone);
  return {
    scope,
    onRefreshPr: createSessionPrRefreshAction(
      {
        scope,
        client: options.client,
        sessionPrRefreshEnabled:
          options.features?.includes(SESSION_PR_REFRESH_FEATURE) === true,
        standalone,
        refreshWorkspace: options.refreshWorkspace,
      },
      options.sessionId,
    ),
    prActions: createSessionPrActions(
      {
        scope,
        client: options.client,
        sessionPrActionsEnabled:
          options.features?.includes(SESSION_PR_ACTIONS_FEATURE) === true,
        sessionPrMergeEnabled:
          options.features?.includes(SESSION_PR_MERGE_FEATURE) === true,
        sessionPrRetargetEnabled:
          options.features?.includes(SESSION_PR_RETARGET_FEATURE) === true,
        standalone,
        refreshWorkspace: options.refreshWorkspace,
      },
      options.sessionId,
    ),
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
  const sessionPrMergeEnabled =
    options.features?.includes(SESSION_PR_MERGE_FEATURE) === true;
  const sessionPrRetargetEnabled =
    options.features?.includes(SESSION_PR_RETARGET_FEATURE) === true;
  return (session: TSession, extra: { standalone?: boolean } = {}) =>
    createSessionPrActions(
      {
        scope: options.resolveScope(session),
        client: options.client,
        sessionPrActionsEnabled,
        sessionPrMergeEnabled,
        sessionPrRetargetEnabled,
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
