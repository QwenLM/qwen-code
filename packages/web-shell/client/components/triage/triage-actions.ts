/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonGitWorktreeStatus,
  DaemonWorkspaceCapability,
  PermissionResponse,
} from '@qwen-code/sdk/daemon';
import {
  createSessionPrRefreshAction,
  resolveSessionPrWorkspaceScope,
  type SessionPrWorkspaceScope,
} from '../sidebar/session-pr-refresh';
import {
  evaluateWorktreeCloseoutSafety,
  normalizeWorktreePathForCompare,
  type PrTriageEntry,
  type WorktreeCloseoutSafety,
} from './triage-model';

export const BATCH_PR_REFRESH_CONCURRENCY = 3;

export interface SubmitPermissionDecisionOptions {
  client: DaemonClient;
  capabilities?: DaemonCapabilities;
  sessionId: string;
  requestId: string;
  response: PermissionResponse;
}

export async function submitAttentionPermissionDecision({
  client,
  capabilities,
  sessionId,
  requestId,
  response,
}: SubmitPermissionDecisionOptions): Promise<{ accepted: boolean }> {
  const supportsSessionVote = Boolean(
    capabilities?.features?.includes('session_permission_vote') &&
      typeof client.respondToSessionPermission === 'function',
  );
  if (supportsSessionVote) {
    const accepted = await client.respondToSessionPermission(
      sessionId,
      requestId,
      response,
    );
    return { accepted };
  }
  const accepted = await client.respondToPermission(requestId, response);
  return { accepted };
}

export type CloseoutArchivePlan =
  | { state: 'ready' }
  | { state: 'already_archived' }
  | { state: 'unsupported' };

export type CloseoutWorktreePlan =
  | WorktreeCloseoutSafety
  | { state: 'unsupported'; path: string };

export interface PrCloseoutPreview {
  scope?: SessionPrWorkspaceScope;
  scopeBlocked: boolean;
  archive: CloseoutArchivePlan;
  worktree: CloseoutWorktreePlan;
}

export interface PrCloseoutStepOutcome {
  status: 'succeeded' | 'skipped' | 'failed';
  code:
    | 'archived'
    | 'already_archived'
    | 'archive_unsupported'
    | 'archive_failed'
    | 'worktree_removed'
    | 'worktree_dir_remains'
    | 'worktree_no_worktree'
    | 'worktree_already_removed'
    | 'worktree_skipped_dirty'
    | 'worktree_skipped_locked'
    | 'worktree_skipped_protected'
    | 'worktree_skipped_status_unknown'
    | 'worktree_unsupported'
    | 'worktree_refused'
    | 'scope_blocked';
  reason?: string;
  dirtyCount?: number;
  path?: string;
}

export interface PrCloseoutExecutionResult {
  archive: PrCloseoutStepOutcome;
  worktree: PrCloseoutStepOutcome;
}

function errorMessageFromUnknown(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return 'Unknown error';
}

function errorDetailFromBody(error: unknown): string {
  const body =
    error && typeof error === 'object'
      ? (error as { body?: unknown }).body
      : undefined;
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    if (typeof record['error'] === 'string' && record['error']) {
      return record['error'];
    }
    if (typeof record['code'] === 'string' && record['code']) {
      return record['code'];
    }
  }
  return errorMessageFromUnknown(error);
}

export function resolveCloseoutWorkspaceClient(
  client: DaemonClient,
  scope: SessionPrWorkspaceScope,
  capabilities?: DaemonCapabilities,
): {
  canArchive: boolean;
  canManageWorktrees: boolean;
  workspaceClient?: ReturnType<DaemonClient['workspaceByCwd']>;
} {
  const features = capabilities?.features ?? [];
  const qualifiedCore = Boolean(
    features.includes('workspace_qualified_rest_core') &&
      typeof client.workspaceByCwd === 'function',
  );
  const archiveFeature = features.includes('session_archive');
  const workspaceClient = qualifiedCore
    ? client.workspaceByCwd(scope.cwd)
    : undefined;
  const canArchive =
    archiveFeature &&
    (workspaceClient
      ? typeof workspaceClient.archiveSessionsData === 'function'
      : scope.kind === 'primary' &&
        typeof client.archiveSessionsData === 'function');
  const canManageWorktrees = Boolean(
    workspaceClient &&
      typeof workspaceClient.workspaceGitWorktrees === 'function' &&
      typeof workspaceClient.workspaceGitWorktreeStatus === 'function' &&
      typeof workspaceClient.workspaceGitRemoveWorktree === 'function',
  );
  return { canArchive, canManageWorktrees, workspaceClient };
}

export interface ProbeCloseoutOptions {
  client: DaemonClient;
  capabilities?: DaemonCapabilities;
  workspaces?: readonly DaemonWorkspaceCapability[];
  lockedWorkspaceCwd?: string;
  entry: PrTriageEntry;
}

export function isAllowedWorkspaceScope(
  scope: SessionPrWorkspaceScope,
): boolean {
  return (
    Boolean(scope.cwd.trim()) &&
    (scope.kind === 'primary' ||
      scope.kind === 'locked' ||
      scope.kind === 'restricted')
  );
}

export async function probePrCloseoutPreview({
  client,
  capabilities,
  workspaces,
  lockedWorkspaceCwd,
  entry,
}: ProbeCloseoutOptions): Promise<PrCloseoutPreview> {
  const scope = resolveSessionPrWorkspaceScope({
    sessionWorkspaceCwd: entry.workspaceCwd,
    workspaces,
    primaryWorkspaceCwd: capabilities?.workspaceCwd,
    lockedWorkspaceCwd,
  });
  if (!isAllowedWorkspaceScope(scope)) {
    return {
      scopeBlocked: true,
      archive: { state: 'unsupported' },
      worktree: { state: 'no_worktree' },
    };
  }
  const { canArchive, canManageWorktrees, workspaceClient } =
    resolveCloseoutWorkspaceClient(client, scope, capabilities);

  const archive: CloseoutArchivePlan = entry.isArchived
    ? { state: 'already_archived' }
    : canArchive
      ? { state: 'ready' }
      : { state: 'unsupported' };

  const linkedWorktree = entry.worktree;
  if (!linkedWorktree?.path || Boolean(linkedWorktree.worktreeRemoved)) {
    return {
      scope,
      scopeBlocked: false,
      archive,
      worktree: { state: 'no_worktree' },
    };
  }
  if (!canManageWorktrees || !workspaceClient) {
    return {
      scope,
      scopeBlocked: false,
      archive,
      worktree: { state: 'unsupported', path: linkedWorktree.path },
    };
  }

  let gitWorktrees = [] as Awaited<
    ReturnType<typeof workspaceClient.workspaceGitWorktrees>
  >['worktrees'];
  try {
    const listed = await workspaceClient.workspaceGitWorktrees();
    if (!listed.available) {
      return {
        scope,
        scopeBlocked: false,
        archive,
        worktree: {
          state: 'skipped_status_unknown',
          path: linkedWorktree.path,
        },
      };
    }
    gitWorktrees = listed.worktrees;
  } catch {
    return {
      scope,
      scopeBlocked: false,
      archive,
      worktree: {
        state: 'skipped_status_unknown',
        path: linkedWorktree.path,
      },
    };
  }

  const normalizedTarget = normalizeWorktreePathForCompare(linkedWorktree.path);
  const matched = gitWorktrees.find(
    (item) => normalizeWorktreePathForCompare(item.path) === normalizedTarget,
  );
  let status: DaemonGitWorktreeStatus | undefined;
  if (
    matched &&
    !matched.isMain &&
    !matched.isWorkspace &&
    !matched.bare &&
    matched.locked === undefined
  ) {
    try {
      status = await workspaceClient.workspaceGitWorktreeStatus(matched.path);
    } catch {
      status = undefined;
    }
  }
  const safety = evaluateWorktreeCloseoutSafety(
    linkedWorktree,
    gitWorktrees,
    status,
  );
  return {
    scope,
    scopeBlocked: false,
    archive,
    worktree: safety,
  };
}

export interface ExecuteCloseoutOptions {
  client: DaemonClient;
  capabilities?: DaemonCapabilities;
  entry: PrTriageEntry;
  preview: PrCloseoutPreview;
}

export async function executePrCloseout({
  client,
  capabilities,
  entry,
  preview,
}: ExecuteCloseoutOptions): Promise<PrCloseoutExecutionResult> {
  if (preview.scopeBlocked || !preview.scope) {
    return {
      archive: { status: 'failed', code: 'scope_blocked' },
      worktree: { status: 'skipped', code: 'scope_blocked' },
    };
  }

  const { canArchive, workspaceClient } = resolveCloseoutWorkspaceClient(
    client,
    preview.scope,
    capabilities,
  );

  let archiveOutcome: PrCloseoutStepOutcome;
  if (preview.archive.state === 'already_archived') {
    archiveOutcome = { status: 'skipped', code: 'already_archived' };
  } else if (preview.archive.state === 'unsupported' || !canArchive) {
    archiveOutcome = { status: 'skipped', code: 'archive_unsupported' };
  } else {
    try {
      const response = workspaceClient
        ? await workspaceClient.archiveSessionsData([entry.sessionId], {
            requireIdle: true,
          })
        : await client.archiveSessionsData([entry.sessionId], {
            requireIdle: true,
          });
      if (response.archived.includes(entry.sessionId)) {
        archiveOutcome = { status: 'succeeded', code: 'archived' };
      } else if (response.alreadyArchived.includes(entry.sessionId)) {
        archiveOutcome = { status: 'skipped', code: 'already_archived' };
      } else {
        const failed = response.errors.find(
          (item) => item.sessionId === entry.sessionId,
        );
        archiveOutcome = {
          status: 'failed',
          code: 'archive_failed',
          reason: failed?.error ?? 'Session not found',
        };
      }
    } catch (error) {
      archiveOutcome = {
        status: 'failed',
        code: 'archive_failed',
        reason: errorDetailFromBody(error),
      };
    }
  }

  const wt = preview.worktree;
  let worktreeOutcome: PrCloseoutStepOutcome;
  switch (wt.state) {
    case 'no_worktree':
      worktreeOutcome = { status: 'skipped', code: 'worktree_no_worktree' };
      break;
    case 'already_removed':
      worktreeOutcome = {
        status: 'skipped',
        code: 'worktree_already_removed',
        path: wt.path,
      };
      break;
    case 'skipped_dirty':
      worktreeOutcome = {
        status: 'skipped',
        code: 'worktree_skipped_dirty',
        dirtyCount: wt.dirtyCount,
        path: wt.path,
      };
      break;
    case 'skipped_locked':
      worktreeOutcome = {
        status: 'skipped',
        code: 'worktree_skipped_locked',
        path: wt.path,
      };
      break;
    case 'skipped_protected':
      worktreeOutcome = {
        status: 'skipped',
        code: 'worktree_skipped_protected',
        path: wt.path,
      };
      break;
    case 'skipped_status_unknown':
      worktreeOutcome = {
        status: 'skipped',
        code: 'worktree_skipped_status_unknown',
        path: wt.path,
      };
      break;
    case 'unsupported':
      worktreeOutcome = {
        status: 'skipped',
        code: 'worktree_unsupported',
        path: wt.path,
      };
      break;
    case 'removable_clean':
      if (!workspaceClient) {
        worktreeOutcome = {
          status: 'skipped',
          code: 'worktree_unsupported',
          path: wt.path,
        };
      } else {
        try {
          // Never pass `force: true`: if the worktree became dirty or busy
          // between preview and confirm, let the daemon refuse safely.
          const result = await workspaceClient.workspaceGitRemoveWorktree(
            wt.path,
            { force: false },
          );
          worktreeOutcome =
            result.directoryRemains === true
              ? {
                  status: 'succeeded',
                  code: 'worktree_dir_remains',
                  path: wt.path,
                }
              : {
                  status: 'succeeded',
                  code: 'worktree_removed',
                  path: wt.path,
                };
        } catch (error) {
          worktreeOutcome = {
            status: 'skipped',
            code: 'worktree_refused',
            reason: errorDetailFromBody(error),
            path: wt.path,
          };
        }
      }
      break;
  }

  return {
    archive: archiveOutcome,
    worktree: worktreeOutcome,
  };
}

export interface BatchPrRefreshOptions {
  entries: readonly PrTriageEntry[];
  client: DaemonClient;
  capabilities?: DaemonCapabilities;
  workspaces?: readonly DaemonWorkspaceCapability[];
  lockedWorkspaceCwd?: string;
  sessionPrRefreshEnabled: boolean;
  onRefreshWorkspace?: (workspaceCwd: string) => void;
  onProgress?: (done: number, total: number) => void;
}

export async function runBatchPrRefresh({
  entries,
  client,
  capabilities,
  workspaces,
  lockedWorkspaceCwd,
  sessionPrRefreshEnabled,
  onRefreshWorkspace,
  onProgress,
}: BatchPrRefreshOptions): Promise<{
  refreshed: number;
  failedKeys: string[];
}> {
  if (!sessionPrRefreshEnabled || entries.length === 0) {
    return { refreshed: 0, failedKeys: [] };
  }
  const uniqueByPr = new Map<string, PrTriageEntry>();
  for (const entry of entries) {
    if (!uniqueByPr.has(entry.key)) {
      uniqueByPr.set(entry.key, entry);
    }
  }
  const queue = Array.from(uniqueByPr.values());
  const total = queue.length;
  let nextIndex = 0;
  let done = 0;
  let refreshed = 0;
  const failedKeys: string[] = [];
  const workspacesToRefresh = new Set<string>();

  const worker = async () => {
    while (nextIndex < queue.length) {
      const current = queue[nextIndex++];
      if (!current) break;
      const scope = resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: current.workspaceCwd,
        workspaces,
        primaryWorkspaceCwd: capabilities?.workspaceCwd,
        lockedWorkspaceCwd,
      });
      const action = createSessionPrRefreshAction(
        {
          scope,
          client,
          sessionPrRefreshEnabled,
          standalone: false,
          refreshWorkspace: () => {},
        },
        current.sessionId,
      );
      if (!action) {
        failedKeys.push(current.key);
      } else {
        try {
          await action(current.pr);
          refreshed += 1;
          workspacesToRefresh.add(scope.cwd);
        } catch {
          failedKeys.push(current.key);
        }
      }
      done += 1;
      onProgress?.(done, total);
    }
  };

  const workers = Array.from(
    { length: Math.min(BATCH_PR_REFRESH_CONCURRENCY, queue.length) },
    () => worker(),
  );
  await Promise.all(workers);
  for (const cwd of workspacesToRefresh) {
    onRefreshWorkspace?.(cwd);
  }
  return { refreshed, failedKeys };
}
