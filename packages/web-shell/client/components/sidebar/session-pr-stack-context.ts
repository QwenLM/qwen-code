/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useSyncExternalStore,
} from 'react';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { SESSION_LIST_PAGE_SIZE } from '../../constants/sessions';
import {
  getSessionCatalogStore,
  type SessionCatalogQuery,
} from '../../session-catalog/session-catalog-store';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context';
import { isDelivery } from './session-stack';
import {
  buildStackSyncFollowUpPrompt,
  deriveStackLifecycle,
  type StackLifecycle,
  type StackPrInfo,
  type StackSession,
} from './session-stack-lifecycle';

export type StackSyncFollowUpHandler = (
  targetSessionId: string,
  prompt: string,
) => Promise<void>;

export const StackSyncFollowUpContext = createContext<
  StackSyncFollowUpHandler | undefined
>(undefined);

export function useStackSyncFollowUpHandler():
  | StackSyncFollowUpHandler
  | undefined {
  return useContext(StackSyncFollowUpContext);
}

const COMMON_TRUNK_BRANCHES = new Set([
  'main',
  'master',
  'trunk',
  'develop',
  'dev',
  'default',
]);

const SAFE_BRANCH_RE = /^[A-Za-z0-9._/+-]{1,255}$/;

export function isValidTargetBranchName(raw: string): boolean {
  const value = raw.trim();
  if (!value || value.length > 255) return false;
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 31 || code === 127) return false;
  }
  if (
    /\s/.test(value) ||
    value === '@' ||
    value === 'HEAD' ||
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.startsWith('.') ||
    value.endsWith('/') ||
    value.endsWith('.') ||
    value.endsWith('.lock') ||
    value.includes('..') ||
    value.includes('//') ||
    value.includes('@{') ||
    /[~^:?*[\\]/.test(value)
  ) {
    return false;
  }
  return value
    .split('/')
    .every(
      (segment) =>
        segment.length > 0 &&
        !segment.startsWith('.') &&
        !segment.endsWith('.lock'),
    );
}

export interface DownstreamStackedPrRef {
  sessionId: string;
  sessionLabel: string;
  prNumber: number;
  prUrl: string;
}

export interface SessionPrStackRetargetContext {
  isStackedTarget: boolean;
  baseRefName?: string;
  upstreamSession?: StackSession;
  upstreamPr?: StackPrInfo;
  lifecycle?: StackLifecycle;
  needsRetargetAfterUpstreamMerge: boolean;
  targetsOpenUpstreamPr: boolean;
  recommendedBaseBranch?: string;
  syncFollowUpPrompt?: string;
  downstreamOpenPrs: readonly DownstreamStackedPrRef[];
}

function repoSlugFromPrUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 4 || parts[2] !== 'pull') return undefined;
    const host =
      parsed.host.toLowerCase() === 'www.github.com'
        ? 'github.com'
        : parsed.host.toLowerCase();
    return `${host}/${parts[0]!.toLowerCase()}/${parts[1]!.toLowerCase()}`;
  } catch {
    return undefined;
  }
}

function sessionLabelOf(session: DaemonSessionSummary): string {
  return session.displayName?.trim() || session.sessionId.slice(0, 8);
}

function withDisplayedPr(
  session: DaemonSessionSummary,
  displayedPr: DaemonSessionPrInfo,
): StackSession {
  const prs = Array.isArray(session.prs) ? session.prs : [];
  let replaced = false;
  const nextPrs = prs.map((item) => {
    if (item.url === displayedPr.url || item.number === displayedPr.number) {
      replaced = true;
      return displayedPr;
    }
    return item;
  });
  if (!replaced) nextPrs.push(displayedPr);
  return { ...session, prs: nextPrs } as StackSession;
}

/**
 * Derives stack retargeting signals for one displayed PR inside a session
 * popover or merge dialog using existing stack-lifecycle rules.
 */
export function deriveSessionPrStackRetargetContext(
  sessions: readonly DaemonSessionSummary[],
  session: DaemonSessionSummary,
  displayedPr: DaemonSessionPrInfo,
): SessionPrStackRetargetContext {
  const prRepo = repoSlugFromPrUrl(displayedPr.url);
  const baseRefName = displayedPr.baseRefName?.trim() || undefined;
  const headRefName = displayedPr.headRefName?.trim() || undefined;
  const isTerminal =
    displayedPr.state === 'merged' || displayedPr.state === 'closed';

  // Always compute known open downstream PRs targeting this PR's head branch
  // so post-merge notices can alert the user without auto-cascading.
  const downstreamOpenPrs: DownstreamStackedPrRef[] = [];
  if (headRefName && isDelivery(displayedPr)) {
    const seenDownstream = new Set<string>();
    for (const candidate of sessions) {
      if (candidate.sessionId === session.sessionId) continue;
      if (candidate.workspaceCwd !== session.workspaceCwd) continue;
      for (const candidatePr of candidate.prs ?? []) {
        if (!isDelivery(candidatePr)) continue;
        if (candidatePr.state === 'merged' || candidatePr.state === 'closed') {
          continue;
        }
        if (candidatePr.baseRefName?.trim() !== headRefName) continue;
        if (prRepo && repoSlugFromPrUrl(candidatePr.url) !== prRepo) continue;
        if (seenDownstream.has(candidatePr.url)) continue;
        seenDownstream.add(candidatePr.url);
        downstreamOpenPrs.push({
          sessionId: candidate.sessionId,
          sessionLabel: sessionLabelOf(candidate),
          prNumber: candidatePr.number,
          prUrl: candidatePr.url,
        });
      }
    }
  }

  if (isTerminal || !isDelivery(displayedPr)) {
    return {
      isStackedTarget: false,
      ...(baseRefName ? { baseRefName } : {}),
      needsRetargetAfterUpstreamMerge: false,
      targetsOpenUpstreamPr: false,
      downstreamOpenPrs,
    };
  }

  const patchedSession = withDisplayedPr(session, displayedPr);
  const patchedSessions = sessions.some(
    (item) => item.sessionId === session.sessionId,
  )
    ? sessions.map((item) =>
        item.sessionId === session.sessionId ? patchedSession : item,
      )
    : [...sessions, patchedSession];

  const lifecycle = deriveStackLifecycle(patchedSessions, patchedSession);
  const lifecycleAppliesToThisPr =
    lifecycle !== undefined &&
    (lifecycle.targetPr === undefined ||
      lifecycle.targetPr.number === displayedPr.number);

  let upstreamSession = lifecycleAppliesToThisPr
    ? lifecycle.upstream
    : undefined;
  let upstreamPr: StackPrInfo | undefined = lifecycleAppliesToThisPr
    ? lifecycle.upstreamPr
    : undefined;

  // Match an open or merged upstream PR in the same workspace by branch name
  // when lifecycle did not surface a state (e.g. clean open upstream PR).
  if (!upstreamPr && baseRefName) {
    for (const candidate of patchedSessions) {
      if (candidate.sessionId === session.sessionId) continue;
      if (candidate.workspaceCwd !== session.workspaceCwd) continue;
      for (const candidatePr of candidate.prs ?? []) {
        if (!isDelivery(candidatePr)) continue;
        if (candidatePr.headRefName?.trim() !== baseRefName) continue;
        if (prRepo && repoSlugFromPrUrl(candidatePr.url) !== prRepo) continue;
        if (candidatePr.state === 'closed') continue;
        upstreamSession = candidate as StackSession;
        upstreamPr = candidatePr as StackPrInfo;
        break;
      }
      if (upstreamPr) break;
    }
  }

  const needsRetargetAfterUpstreamMerge =
    (lifecycleAppliesToThisPr &&
      lifecycle?.state === 'upstream-merged-retarget') ||
    (upstreamPr?.state === 'merged' &&
      baseRefName !== undefined &&
      upstreamPr.headRefName?.trim() === baseRefName);

  const targetsOpenUpstreamPr =
    !needsRetargetAfterUpstreamMerge &&
    upstreamPr !== undefined &&
    upstreamPr.state !== 'merged' &&
    upstreamPr.state !== 'closed' &&
    baseRefName !== undefined &&
    upstreamPr.headRefName?.trim() === baseRefName;

  const isNonTrunkBase =
    baseRefName !== undefined &&
    !COMMON_TRUNK_BRANCHES.has(baseRefName.toLowerCase());

  const isStackedTarget =
    needsRetargetAfterUpstreamMerge || targetsOpenUpstreamPr || isNonTrunkBase;

  const recommendedBaseBranch =
    needsRetargetAfterUpstreamMerge && upstreamPr?.baseRefName?.trim()
      ? upstreamPr.baseRefName.trim()
      : undefined;

  let syncFollowUpPrompt: string | undefined;
  if (
    lifecycleAppliesToThisPr &&
    lifecycle?.state === 'upstream-merged-retarget'
  ) {
    syncFollowUpPrompt = buildStackSyncFollowUpPrompt(
      lifecycle,
      patchedSession,
    );
  } else if (needsRetargetAfterUpstreamMerge && upstreamPr) {
    syncFollowUpPrompt = buildManualRetargetSyncPrompt(
      displayedPr,
      recommendedBaseBranch,
      upstreamPr.number,
    );
  }

  return {
    isStackedTarget,
    ...(baseRefName ? { baseRefName } : {}),
    ...(upstreamSession ? { upstreamSession } : {}),
    ...(upstreamPr ? { upstreamPr } : {}),
    ...(lifecycleAppliesToThisPr && lifecycle ? { lifecycle } : {}),
    needsRetargetAfterUpstreamMerge,
    targetsOpenUpstreamPr,
    ...(recommendedBaseBranch ? { recommendedBaseBranch } : {}),
    ...(syncFollowUpPrompt ? { syncFollowUpPrompt } : {}),
    downstreamOpenPrs,
  };
}

function safePromptRef(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!SAFE_BRANCH_RE.test(trimmed) || !isValidTargetBranchName(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/**
 * Builds a conservative rebase + retarget instruction for the current session
 * when targeting a chosen base branch. Mirrors `buildStackSyncFollowUpPrompt`
 * safety constraints: stops on dirty working trees or conflicts and requires
 * human confirmation before any force-push.
 */
export function buildManualRetargetSyncPrompt(
  pr: DaemonSessionPrInfo,
  targetBaseBranch?: string,
  mergedUpstreamPrNumber?: number,
): string {
  const safeCurrentBase = safePromptRef(pr.baseRefName);
  const safeTarget = safePromptRef(targetBaseBranch);
  const targetLabel = safeTarget
    ? `\`${safeTarget}\``
    : 'the repository default branch';
  const upstreamNote = mergedUpstreamPrNumber
    ? `Upstream PR #${mergedUpstreamPrNumber} has merged while PR #${pr.number} still targets ${safeCurrentBase ? `\`${safeCurrentBase}\`` : 'its previous stack base'}.`
    : `PR #${pr.number} needs to be rebased and retargeted from ${safeCurrentBase ? `\`${safeCurrentBase}\`` : 'its current base'} onto ${targetLabel}.`;

  const rebaseStep =
    safeTarget && safeCurrentBase
      ? `3. Rebase this branch onto \`origin/${safeTarget}\` (dropping commits already landed from \`${safeCurrentBase}\`, e.g. \`git rebase --onto origin/${safeTarget} origin/${safeCurrentBase}\` after verifying ancestry).`
      : safeTarget
        ? `3. Verify ancestry and rebase this branch onto \`origin/${safeTarget}\`.`
        : '3. Verify the target base branch and rebase this branch onto it.';

  const retargetStep = safeTarget
    ? `5. Stop and ask me before force-pushing; once confirmed, push the rebased branch and retarget PR #${pr.number} to \`${safeTarget}\` (e.g. \`gh pr edit ${pr.number} --base ${safeTarget}\`).`
    : `5. Stop and ask me before force-pushing; once confirmed, push the rebased branch and retarget PR #${pr.number} to the new base branch.`;

  return [
    `${upstreamNote} Please update this branch and retarget the PR:`,
    '1. Check `git status`; stop and tell me if there are uncommitted changes.',
    '2. Run `git fetch origin`.',
    rebaseStep,
    '4. Run the affected checks/tests for these changes. If rebase conflicts appear, stop and report them before continuing.',
    retargetStep,
  ].join('\n');
}

const EMPTY_CATALOG_SESSIONS: readonly DaemonSessionSummary[] = [];

/**
 * Passively reads the cached active session catalog page for `workspaceCwd`
 * without triggering new network requests or extra polling timers.
 */
export function useOptionalWorkspaceCatalogSessions(
  workspaceCwd: string | undefined,
  enabled: boolean,
): readonly DaemonSessionSummary[] {
  const workspace = useOptionalWorkspaceRuntime();
  const client = workspace?.client;
  const query = useMemo<SessionCatalogQuery | undefined>(
    () =>
      client && workspaceCwd && enabled
        ? {
            routeKind: 'qualified',
            workspaceCwd,
            options: {
              pageSize: SESSION_LIST_PAGE_SIZE,
              archiveState: 'active',
            },
          }
        : undefined,
    [client, enabled, workspaceCwd],
  );
  const store = useMemo(
    () => (client ? getSessionCatalogStore(client) : undefined),
    [client],
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!store || !query) return () => undefined;
      return store.subscribe(query, listener, { autoLoad: false });
    },
    [query, store],
  );
  const getSnapshot = useCallback(
    () =>
      store && query
        ? (store.getSnapshot(query).page?.sessions ?? EMPTY_CATALOG_SESSIONS)
        : EMPTY_CATALOG_SESSIONS,
    [query, store],
  );
  const getServerSnapshot = useCallback(() => EMPTY_CATALOG_SESSIONS, []);
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
