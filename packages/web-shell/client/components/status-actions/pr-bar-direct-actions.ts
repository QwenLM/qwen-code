/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
  rerunWorkspaceGitHubPrFailedChecks,
  type DaemonClient,
  type DaemonSessionPrInfo,
  type DaemonWorkspaceCapability,
  type DaemonWorkspacePrRerunResult,
} from '@qwen-code/sdk/daemon';
import type { PrAttentionState } from '../../utils/prAttention';
import type { PrSuggestionKind } from '../../utils/pr-suggestions';
import { parseGitHubPrUrl } from '../pr-panel/pr-link';
import {
  SESSION_PR_ACTIONS_FEATURE,
  SESSION_PR_RETARGET_FEATURE,
  canPerformSessionPrActions,
  createSessionPrActions,
  extractPrActionErrorMessage,
  type SessionPrActionHandlers,
} from '../sidebar/session-pr-actions';
import {
  SESSION_PR_REFRESH_FEATURE,
  createSessionPrRefreshAction,
  resolveHostSessionPrWorkspaceScope,
  type SessionPrWorkspaceScope,
} from '../sidebar/session-pr-refresh';
import type { PrMessages } from './pr-messages';

const FULL_HEAD_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const SAFE_HOST_QUALIFIED_REPO_RE =
  /^(?:(?:[A-Za-z0-9-]+\.)+[A-Za-z0-9-]+(?::\d+)?|[A-Za-z0-9-]+:\d+)\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface PrBarDirectActionResult {
  readonly kind: 'success' | 'error';
  readonly message: string;
}

export interface PrBarDirectUpdateBranch {
  readonly requiresApprovalConfirmation: boolean;
  readonly run: () => Promise<PrBarDirectActionResult>;
}

export interface PrBarDirectRerunCi {
  readonly run: () => Promise<PrBarDirectActionResult>;
}

export interface PrBarDirectActions {
  readonly updateBranch?: PrBarDirectUpdateBranch;
  readonly rerunFailedChecks?: PrBarDirectRerunCi;
}

export interface PrBarDirectActionsHostContext {
  readonly sessionId?: string;
  readonly prActions?: SessionPrActionHandlers;
  readonly client?: Pick<DaemonClient, 'workspaceJsonRequest'>;
  readonly workspaceCwd?: string;
  readonly workspaceScope?: SessionPrWorkspaceScope;
  readonly features?: readonly string[];
  readonly standalone?: boolean;
  readonly refreshPr?: (pr: DaemonSessionPrInfo) => Promise<unknown> | void;
  readonly refreshWorkspace?: (cwd: string) => Promise<void> | void;
}

export interface CreatePrBarDirectActionsHostOptions {
  readonly sessionId: string;
  readonly sessionWorkspaceCwd?: string;
  readonly workspaces?: readonly DaemonWorkspaceCapability[];
  readonly workspaceCapabilities?: {
    readonly workspaceCwd?: string;
    readonly workspaces?: readonly DaemonWorkspaceCapability[];
  };
  readonly connectionCapabilities?: {
    readonly workspaceCwd?: string;
    readonly workspaces?: readonly DaemonWorkspaceCapability[];
  };
  readonly connectionWorkspaceCwd?: string;
  readonly lockedWorkspaceCwd?: string;
  readonly features?: readonly string[];
  readonly standalone?: boolean;
  readonly client: Pick<
    DaemonClient,
    'workspaceByCwd' | 'workspaceJsonRequest'
  >;
  readonly refreshWorkspace: (cwd: string) => Promise<void> | void;
}

export interface PrBarRerunTarget {
  readonly number: number;
  readonly repoSlug: string;
  readonly expectedHeadSha: string;
}

export function createPrBarDirectActionsHost(
  options: CreatePrBarDirectActionsHostOptions,
): PrBarDirectActionsHostContext | undefined {
  if (options.standalone) return undefined;
  const scope = resolveHostSessionPrWorkspaceScope({
    sessionWorkspaceCwd: options.sessionWorkspaceCwd,
    workspaces: options.workspaces,
    workspaceCapabilities: options.workspaceCapabilities,
    connectionCapabilities: options.connectionCapabilities,
    connectionWorkspaceCwd: options.connectionWorkspaceCwd,
    lockedWorkspaceCwd: options.lockedWorkspaceCwd,
  });
  const prActions = createSessionPrActions(
    {
      scope,
      client: options.client,
      sessionPrActionsEnabled:
        options.features?.includes(SESSION_PR_ACTIONS_FEATURE) === true,
      sessionPrRetargetEnabled:
        options.features?.includes(SESSION_PR_RETARGET_FEATURE) === true,
      standalone: false,
      refreshWorkspace: options.refreshWorkspace,
    },
    options.sessionId,
  );
  const refreshPr = createSessionPrRefreshAction(
    {
      scope,
      client: options.client,
      sessionPrRefreshEnabled:
        options.features?.includes(SESSION_PR_REFRESH_FEATURE) === true,
      standalone: false,
      refreshWorkspace: options.refreshWorkspace,
    },
    options.sessionId,
  );
  return {
    sessionId: options.sessionId,
    prActions,
    client: options.client,
    workspaceScope: scope,
    features: options.features,
    standalone: false,
    refreshPr,
    refreshWorkspace: options.refreshWorkspace,
  };
}

function resolveDirectActionWorkspaceCwd(
  host: PrBarDirectActionsHostContext,
): string | undefined {
  if (host.standalone) return undefined;
  if (host.workspaceScope) {
    const { kind, cwd } = host.workspaceScope;
    if (kind !== 'primary' && kind !== 'locked' && kind !== 'restricted') {
      return undefined;
    }
    return cwd.trim() || undefined;
  }
  return host.workspaceCwd?.trim() || undefined;
}

export function resolvePrBarRerunTarget(
  pr: DaemonSessionPrInfo,
  attention: PrAttentionState,
): PrBarRerunTarget | null {
  if (!attention.hasFailingCi) return null;
  if (pr.state !== 'open') return null;
  const rawHeadSha = (attention.headSha ?? pr.activity?.headSha)?.trim() ?? '';
  if (!FULL_HEAD_SHA_RE.test(rawHeadSha)) return null;
  const parsed = parseGitHubPrUrl(pr.url);
  if (!parsed || parsed.number !== pr.number) return null;
  const host = parsed.host === 'www.github.com' ? 'github.com' : parsed.host;
  const repoSlug = `${host}/${parsed.owner}/${parsed.repo}`;
  if (!SAFE_HOST_QUALIFIED_REPO_RE.test(repoSlug)) return null;
  return {
    number: parsed.number,
    repoSlug,
    expectedHeadSha: rawHeadSha.toLowerCase(),
  };
}

export function formatPrBarRerunResult(
  result: DaemonWorkspacePrRerunResult,
  text: PrMessages,
): PrBarDirectActionResult {
  if (result.failedRuns.length > 0) {
    const parts = [text.bar.rerunCiFailedCount(result.failedRuns.length)];
    if (result.rerunRunIds.length > 0) {
      parts.push(text.bar.rerunCiQueued(result.rerunRunIds.length));
    }
    if (result.skippedRunIds.length > 0) {
      parts.push(text.bar.rerunCiMoreNotQueued(result.skippedRunIds.length));
    }
    const detail = result.failedRuns[0]?.message?.trim();
    if (detail) parts.push(detail);
    return { kind: 'error', message: parts.join(' ') };
  }
  if (result.rerunRunIds.length === 0) {
    if (result.skippedRunIds.length > 0) {
      return {
        kind: 'error',
        message: text.bar.rerunCiFailedCount(result.skippedRunIds.length),
      };
    }
    return { kind: 'error', message: text.bar.rerunCiNoRuns };
  }
  const parts = [text.bar.rerunCiQueued(result.rerunRunIds.length)];
  if (result.skippedRunIds.length > 0) {
    parts.push(text.bar.rerunCiMoreNotQueued(result.skippedRunIds.length));
  }
  return { kind: 'success', message: parts.join(' ') };
}

function triggerBestEffortRefresh(
  pr: DaemonSessionPrInfo,
  workspaceCwd: string,
  host: PrBarDirectActionsHostContext,
): void {
  const fallbackRefreshWorkspace = () => {
    if (!host.refreshWorkspace) return;
    try {
      void Promise.resolve(host.refreshWorkspace(workspaceCwd)).catch(() => {});
    } catch {
      // Best-effort refresh must never mask a committed GitHub action.
    }
  };
  if (host.refreshPr) {
    try {
      void Promise.resolve(host.refreshPr(pr)).catch(fallbackRefreshWorkspace);
      return;
    } catch {
      fallbackRefreshWorkspace();
      return;
    }
  }
  fallbackRefreshWorkspace();
}

export function buildPrBarDirectActions(options: {
  readonly pr: DaemonSessionPrInfo;
  readonly attention: PrAttentionState;
  readonly primaryKind?: PrSuggestionKind;
  readonly sessionId?: string;
  readonly sessionWorkspaceCwd?: string;
  readonly text: PrMessages;
  readonly host?: PrBarDirectActionsHostContext;
  readonly onDirectActionSucceeded?: (pr: DaemonSessionPrInfo) => void;
}): PrBarDirectActions {
  const {
    pr,
    attention,
    primaryKind,
    sessionId,
    sessionWorkspaceCwd,
    text,
    host,
    onDirectActionSucceeded,
  } = options;
  if (!host || host.standalone) return {};
  if (
    host.sessionId !== undefined &&
    sessionId !== undefined &&
    host.sessionId !== sessionId
  ) {
    return {};
  }
  const normalizedSessionCwd = sessionWorkspaceCwd?.trim() || undefined;
  if (host.workspaceScope) {
    const { kind, cwd } = host.workspaceScope;
    if (kind !== 'primary' && kind !== 'locked' && kind !== 'restricted') {
      return {};
    }
    if (
      normalizedSessionCwd !== undefined &&
      cwd &&
      cwd !== normalizedSessionCwd
    ) {
      return {};
    }
  }

  let updateBranch: PrBarDirectUpdateBranch | undefined;
  const updateBranchFn = host.prActions?.updateBranch;
  if (
    primaryKind === 'behind' &&
    attention.isBehind &&
    !attention.hasConflict &&
    pr.state === 'open' &&
    updateBranchFn &&
    canPerformSessionPrActions(pr)
  ) {
    const requiresApprovalConfirmation =
      attention.reviewDecision === 'approved' || attention.approvedByCount > 0;
    updateBranch = {
      requiresApprovalConfirmation,
      run: async (): Promise<PrBarDirectActionResult> => {
        try {
          await updateBranchFn(pr);
          onDirectActionSucceeded?.(pr);
          return {
            kind: 'success',
            message: text.bar.updateBranchSucceeded,
          };
        } catch (error: unknown) {
          const detail = extractPrActionErrorMessage(error).trim();
          return {
            kind: 'error',
            message: detail
              ? `${text.bar.updateBranchFailed} ${detail}`
              : text.bar.updateBranchFailed,
          };
        }
      },
    };
  }

  let rerunFailedChecks: PrBarDirectRerunCi | undefined;
  const rerunAllowedForKind =
    primaryKind === undefined || primaryKind === 'ci' || primaryKind === 'all';
  const hasRerunCapability =
    host.features?.includes(WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY) === true;
  const resolvedCwd = resolveDirectActionWorkspaceCwd(host);
  const rerunTarget =
    rerunAllowedForKind && hasRerunCapability && host.client && resolvedCwd
      ? resolvePrBarRerunTarget(pr, attention)
      : null;

  if (rerunTarget && host.client && resolvedCwd) {
    const client = host.client;
    rerunFailedChecks = {
      run: async (): Promise<PrBarDirectActionResult> => {
        try {
          const result = await rerunWorkspaceGitHubPrFailedChecks(
            client,
            resolvedCwd,
            rerunTarget.number,
            { expectedHeadSha: rerunTarget.expectedHeadSha },
            { repo: rerunTarget.repoSlug },
          );
          const outcome = formatPrBarRerunResult(result, text);
          if (result.rerunRunIds.length > 0) {
            triggerBestEffortRefresh(pr, resolvedCwd, host);
          }
          if (outcome.kind === 'success') {
            onDirectActionSucceeded?.(pr);
          }
          return outcome;
        } catch (error: unknown) {
          const detail = extractPrActionErrorMessage(error).trim();
          return {
            kind: 'error',
            message: detail
              ? `${text.bar.rerunCiFailed} ${detail}`
              : text.bar.rerunCiFailed,
          };
        }
      },
    };
  }

  return {
    ...(updateBranch ? { updateBranch } : {}),
    ...(rerunFailedChecks ? { rerunFailedChecks } : {}),
  };
}
