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
import {
  isDelivery,
  isStackTrunkBranch,
  prRepoKey,
  stackBranchInferenceSuppressed,
} from './session-stack';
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
  targetWorkspaceCwd?: string,
) => Promise<void>;

export const StackSyncFollowUpContext = createContext<
  StackSyncFollowUpHandler | undefined
>(undefined);

export function useStackSyncFollowUpHandler():
  | StackSyncFollowUpHandler
  | undefined {
  return useContext(StackSyncFollowUpContext);
}

export interface StackCatalogSessionsSource {
  subscribe: (listener: () => void) => () => void;
  getRevision: () => number;
  peek: (workspaceCwd: string | undefined) => readonly DaemonSessionSummary[];
}

export const StackCatalogSessionsContext = createContext<
  StackCatalogSessionsSource | undefined
>(undefined);

export const EMPTY_STACK_CATALOG_SESSIONS: readonly DaemonSessionSummary[] = [];

/**
 * Passively reads cached catalog sessions for stack derivation while mounted.
 * Supplied by the interactive entry through `StackCatalogSessionsContext` so
 * managed-host bundles never import the daemon-backed catalog store.
 */
export function useStackCatalogSessions(
  workspaceCwd: string | undefined,
  enabled: boolean,
): readonly DaemonSessionSummary[] {
  const source = useContext(StackCatalogSessionsContext);
  const active = Boolean(source && enabled && workspaceCwd);
  const subscribe = useCallback(
    (listener: () => void) =>
      active && source ? source.subscribe(listener) : () => undefined,
    [active, source],
  );
  const getSnapshot = useCallback(
    () => (active && source ? source.getRevision() : 0),
    [active, source],
  );
  const revision = useSyncExternalStore(subscribe, getSnapshot, () => 0);
  return useMemo(() => {
    if (!active || !source) return EMPTY_STACK_CATALOG_SESSIONS;
    return source.peek(workspaceCwd);
    // `revision` refreshes the cached session list when catalog pages change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, source, workspaceCwd, revision]);
}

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

function sessionLabelOf(session: DaemonSessionSummary): string {
  return session.displayName?.trim() || session.sessionId.slice(0, 8);
}

function normalizedStackBranch(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith('origin/')
    ? trimmed.slice('origin/'.length)
    : trimmed;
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
  const prRepo = prRepoKey(displayedPr);
  const baseRefName = displayedPr.baseRefName?.trim() || undefined;
  const headRefName = displayedPr.headRefName?.trim() || undefined;
  const isTerminal =
    displayedPr.state === 'merged' || displayedPr.state === 'closed';

  // Always compute known open downstream PRs targeting this PR's head branch
  // so post-merge notices can alert the user without auto-cascading.
  const downstreamOpenPrs: DownstreamStackedPrRef[] = [];
  if (
    headRefName &&
    isDelivery(displayedPr) &&
    !isStackTrunkBranch(headRefName)
  ) {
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
        if (prRepo && prRepoKey(candidatePr) !== prRepo) continue;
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
  // only when lifecycle did not cover this displayed PR, so the lifecycle
  // verdict for an explicit dependency edge is never contradicted. The
  // fallback must also honor the shared trunk exclusion and explicit-cleared
  // dependency marker rules instead of inventing a stack edge from names.
  const normalizedBase = normalizedStackBranch(baseRefName);
  const branchInferenceAllowed =
    normalizedBase !== undefined &&
    !isStackTrunkBranch(normalizedBase) &&
    !stackBranchInferenceSuppressed(patchedSession);
  if (!lifecycleAppliesToThisPr && !upstreamPr && branchInferenceAllowed) {
    for (const candidate of patchedSessions) {
      if (candidate.sessionId === session.sessionId) continue;
      if (candidate.workspaceCwd !== session.workspaceCwd) continue;
      for (const candidatePr of candidate.prs ?? []) {
        if (!isDelivery(candidatePr)) continue;
        const candidateHead = normalizedStackBranch(candidatePr.headRefName);
        if (
          !candidateHead ||
          candidateHead !== normalizedBase ||
          isStackTrunkBranch(candidateHead)
        ) {
          continue;
        }
        if (prRepo && prRepoKey(candidatePr) !== prRepo) continue;
        if (candidatePr.state === 'closed') continue;
        upstreamSession = candidate as StackSession;
        upstreamPr = candidatePr as StackPrInfo;
        break;
      }
      if (upstreamPr) break;
    }
  }

  const baseIsTrunk = isStackTrunkBranch(normalizedBase);
  const upstreamHead = normalizedStackBranch(upstreamPr?.headRefName);
  const upstreamHeadMatchesBase =
    !baseIsTrunk &&
    normalizedBase !== undefined &&
    upstreamHead !== undefined &&
    !isStackTrunkBranch(upstreamHead) &&
    upstreamHead === normalizedBase;

  const needsRetargetAfterUpstreamMerge =
    (lifecycleAppliesToThisPr &&
      lifecycle?.state === 'upstream-merged-retarget') ||
    (upstreamPr?.state === 'merged' && upstreamHeadMatchesBase);

  const targetsOpenUpstreamPr =
    !needsRetargetAfterUpstreamMerge &&
    upstreamPr !== undefined &&
    upstreamPr.state !== 'merged' &&
    upstreamPr.state !== 'closed' &&
    upstreamHeadMatchesBase;

  const isStackedTarget =
    needsRetargetAfterUpstreamMerge || targetsOpenUpstreamPr;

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
    ? `5. Report the result and stop. Wait for explicit human confirmation before pushing or changing the PR base; once the user confirms, push the rebased branch and retarget PR #${pr.number} to \`${safeTarget}\` (e.g. \`gh pr edit ${pr.number} --base ${safeTarget}\`). Do not force-push without explicit human approval.`
    : `5. Report the result and stop. Wait for explicit human confirmation before pushing or changing the PR base; once the user confirms, push the rebased branch and retarget PR #${pr.number} to the new base branch. Do not force-push without explicit human approval.`;

  return [
    `${upstreamNote} Please update this branch and retarget the PR:`,
    '1. Check `git status`; stop and tell me if there are uncommitted changes.',
    '2. Run `git fetch origin`.',
    rebaseStep,
    '4. Run the affected checks/tests for these changes. If rebase conflicts appear, stop and report them before continuing.',
    retargetStep,
  ].join('\n');
}
