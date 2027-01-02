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
  collectHandedOffPrs,
  isDelivery,
  isStackTrunkBranch,
  prBindingIdentity,
  prRepoKey,
  stackBranchInferenceSuppressed,
  trimmedBranch,
} from './session-stack';
import {
  branchRefToken,
  buildStackSyncFollowUpPrompt,
  conflictingBranchUpstreamSnapshots,
  conflictingUpstreamPrs,
  deriveStackLifecycle,
  pendingRetarget,
  upstreamChainCycles,
  type StackLifecycle,
  type StackPrInfo,
  type StackSession,
} from './session-stack-lifecycle';

export type StackSyncFollowUpHandler = (
  targetSessionId: string,
  prompt: string,
  targetWorkspaceCwd?: string,
) => Promise<void>;

export type StackSyncSubmitOutcome = 'accepted' | 'refused' | 'uncertain';

export class StackSyncDeliveryUncertainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StackSyncDeliveryUncertainError';
  }
}

export function isStackSyncDeliveryUncertainError(
  error: unknown,
): error is StackSyncDeliveryUncertainError {
  return error instanceof StackSyncDeliveryUncertainError;
}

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

const SAFE_BRANCH_RE = /^[A-Za-z0-9._/+@#-]{1,255}$/;

export function isValidTargetBranchName(raw: string): boolean {
  const value = trimmedBranch(raw);
  if (!value || value.length > 255 || value.includes(' ')) return false;
  if (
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
  targetsNonDefaultBranch?: boolean;
  recommendedBaseBranch?: string;
  syncFollowUpPrompt?: string;
  downstreamOpenPrs: readonly DownstreamStackedPrRef[];
}

export function hasStackRelationship(
  context: SessionPrStackRetargetContext | undefined,
): boolean {
  return Boolean(context?.isStackedTarget || context?.downstreamOpenPrs.length);
}

export function formatPrMergeSuccess(
  t: (key: string, vars?: Record<string, string | number>) => string,
  message: string,
  stack: SessionPrStackRetargetContext | undefined,
): string {
  if (!stack?.downstreamOpenPrs.length) return message;
  const prs = stack.downstreamOpenPrs.map((pr) => `#${pr.prNumber}`).join(', ');
  return `${message} ${t('sidebar.sessionPrMergeDownstreamHint', { prs })}`;
}

function sessionLabelOf(session: DaemonSessionSummary): string {
  return session.displayName?.trim() || session.sessionId.slice(0, 8);
}

export function normalizedStackBranch(
  value: string | undefined,
): string | undefined {
  const trimmed = trimmedBranch(value);
  if (!trimmed) return undefined;
  return trimmed.startsWith('origin/')
    ? trimmed.slice('origin/'.length)
    : trimmed;
}

export const STACK_DEFAULT_BRANCH_PREFETCH_SENTINEL =
  '__qwen_unresolved_default__';

const FALLBACK_FEATURE_BRANCH_RE =
  /^(?:feat|feature|fix|bugfix|hotfix|chore|refactor|perf|test|tests|docs|ci|build|deps|wip|topic)\//i;

export function isFallbackFeatureBranchName(
  value: string | undefined,
): boolean {
  const normalized = normalizedStackBranch(value);
  return (
    normalized !== undefined && FALLBACK_FEATURE_BRANCH_RE.test(normalized)
  );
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

export type StackTrunkOptions = string | { defaultBranch?: string } | undefined;

function resolveDefaultBranch(options: StackTrunkOptions): string | undefined {
  const raw = typeof options === 'string' ? options : options?.defaultBranch;
  return normalizedStackBranch(raw);
}

export function isSameStackBranchRef(
  left: string | undefined,
  right: string | undefined,
): boolean {
  const normalizedLeft = normalizedStackBranch(left);
  return (
    normalizedLeft !== undefined &&
    normalizedLeft === normalizedStackBranch(right)
  );
}

/**
 * Derives stack retargeting signals for one displayed PR inside a session
 * popover or merge dialog using existing stack-lifecycle rules.
 */
export function deriveSessionPrStackRetargetContext(
  sessions: readonly DaemonSessionSummary[],
  session: DaemonSessionSummary,
  displayedPr: DaemonSessionPrInfo,
  trunkOptions?: StackTrunkOptions,
): SessionPrStackRetargetContext {
  const prRepo = prRepoKey(displayedPr);
  const baseRefName = trimmedBranch(displayedPr.baseRefName);
  const headRefName = trimmedBranch(displayedPr.headRefName);
  const normalizedDefaultBranch = resolveDefaultBranch(trunkOptions);
  const isPrefetchProbe =
    normalizedDefaultBranch === STACK_DEFAULT_BRANCH_PREFETCH_SENTINEL;
  const isTrunkBranch = (value: string | undefined) =>
    normalizedDefaultBranch !== undefined
      ? normalizedStackBranch(value) === normalizedDefaultBranch
      : isStackTrunkBranch(value);
  const isTerminal =
    displayedPr.state === 'merged' || displayedPr.state === 'closed';
  const baseIsResolvedTrunk =
    baseRefName !== undefined && isTrunkBranch(baseRefName);
  const unresolvedFallbackBaseMightBeTrunk =
    normalizedDefaultBranch === undefined &&
    baseRefName !== undefined &&
    !isFallbackFeatureBranchName(baseRefName);

  // Always compute known open downstream PRs targeting this PR's head branch
  // so post-merge notices can alert the user without auto-cascading.
  const downstreamOpenPrs: DownstreamStackedPrRef[] = [];
  if (headRefName && isDelivery(displayedPr) && !isTrunkBranch(headRefName)) {
    const downstreamHandoffs = collectHandedOffPrs(sessions);
    const seenDownstream = new Set<string>();
    for (const candidate of sessions) {
      if (candidate.sessionId === session.sessionId) continue;
      if (candidate.workspaceCwd !== session.workspaceCwd) continue;
      for (const candidatePr of candidate.prs ?? []) {
        if (
          !isDelivery(candidatePr) ||
          downstreamHandoffs.isHandedOffPr(candidate, candidatePr)
        ) {
          continue;
        }
        if (candidatePr.state === 'merged' || candidatePr.state === 'closed') {
          continue;
        }
        if (!isSameStackBranchRef(candidatePr.baseRefName, headRefName)) {
          continue;
        }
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

  if (
    isTerminal ||
    (displayedPr.baseRefName !== undefined && !baseRefName) ||
    (displayedPr.headRefName !== undefined && !headRefName) ||
    !isDelivery(displayedPr) ||
    baseIsResolvedTrunk ||
    unresolvedFallbackBaseMightBeTrunk
  ) {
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
  const pendingLifecycleRetarget =
    lifecycleAppliesToThisPr && lifecycle?.state === 'upstream-merged-retarget'
      ? pendingRetarget(patchedSessions, patchedSession)
      : undefined;
  const pendingMatchesDisplayed =
    pendingLifecycleRetarget?.targetPr?.number === displayedPr.number;
  const lifecycleRetargetBlocked =
    lifecycleAppliesToThisPr &&
    lifecycle?.state === 'upstream-merged-retarget' &&
    !pendingMatchesDisplayed;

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
    !isTrunkBranch(normalizedBase) &&
    !stackBranchInferenceSuppressed(patchedSession);
  const fallbackCandidates: StackSession[] = [];
  if (!lifecycleAppliesToThisPr && !upstreamPr && branchInferenceAllowed) {
    const handoffs = collectHandedOffPrs(patchedSessions);
    const candidateSessions = patchedSessions.filter(
      (candidate) =>
        candidate.sessionId !== session.sessionId &&
        candidate.workspaceCwd === session.workspaceCwd,
    );
    const conflictingSnapshots = conflictingBranchUpstreamSnapshots(
      candidateSessions as StackSession[],
      normalizedBase,
      prRepo,
      handoffs,
    );
    const matches: Array<{ session: StackSession; pr: StackPrInfo }> = [];
    for (const candidate of candidateSessions) {
      for (const candidatePr of candidate.prs ?? []) {
        if (
          !isDelivery(candidatePr) ||
          handoffs.isHandedOffPr(candidate, candidatePr)
        ) {
          continue;
        }
        const candidateHead = normalizedStackBranch(candidatePr.headRefName);
        if (
          !candidateHead ||
          candidateHead !== normalizedBase ||
          isTrunkBranch(candidateHead)
        ) {
          continue;
        }
        if (prRepo && prRepoKey(candidatePr) !== prRepo) continue;
        const stackCandidate = candidate as StackSession;
        matches.push({
          session: stackCandidate,
          pr: candidatePr as StackPrInfo,
        });
        if (
          !fallbackCandidates.some(
            (item) => item.sessionId === stackCandidate.sessionId,
          )
        ) {
          fallbackCandidates.push(stackCandidate);
        }
      }
    }
    if (
      !conflictingSnapshots &&
      matches.length > 0 &&
      matches[0]!.pr.state !== 'closed' &&
      !conflictingUpstreamPrs(matches.map(({ pr }) => pr))
    ) {
      const match = matches.reduce((a, b) =>
        a.session.sessionId < b.session.sessionId ? a : b,
      );
      upstreamSession = match.session;
      upstreamPr = match.pr;
    }
  }

  const baseIsTrunk = isTrunkBranch(normalizedBase);
  const upstreamHead = normalizedStackBranch(upstreamPr?.headRefName);
  const upstreamHeadMatchesBase =
    !baseIsTrunk &&
    normalizedBase !== undefined &&
    upstreamHead !== undefined &&
    !isTrunkBranch(upstreamHead) &&
    upstreamHead === normalizedBase;

  const mergedRetargetBase = normalizedStackBranch(upstreamPr?.baseRefName);
  const retargetTargetIsOwnHead =
    mergedRetargetBase !== undefined &&
    mergedRetargetBase === normalizedStackBranch(headRefName);
  const upstreamRepoMatches =
    prRepo !== undefined &&
    upstreamPr !== undefined &&
    prRepoKey(upstreamPr) === prRepo;
  const retargetDestinationValid =
    mergedRetargetBase !== undefined &&
    branchRefToken(upstreamPr?.baseRefName) !== '';
  const fallbackRetargetBlockedByCycle = fallbackCandidates.some((candidate) =>
    upstreamChainCycles(patchedSessions, patchedSession, candidate),
  );
  const fallbackRetargetAllowed =
    !lifecycleAppliesToThisPr &&
    upstreamPr?.state === 'merged' &&
    upstreamHeadMatchesBase &&
    upstreamRepoMatches &&
    retargetDestinationValid &&
    upstreamSession !== undefined &&
    !fallbackRetargetBlockedByCycle;
  const needsRetargetAfterUpstreamMerge =
    !retargetTargetIsOwnHead &&
    !lifecycleRetargetBlocked &&
    (pendingMatchesDisplayed || fallbackRetargetAllowed);

  const targetsOpenUpstreamPr =
    !needsRetargetAfterUpstreamMerge &&
    upstreamPr !== undefined &&
    upstreamPr.state !== 'merged' &&
    upstreamPr.state !== 'closed' &&
    upstreamHeadMatchesBase &&
    upstreamRepoMatches;

  const targetsNonDefaultBranch =
    !needsRetargetAfterUpstreamMerge &&
    !targetsOpenUpstreamPr &&
    normalizedDefaultBranch !== undefined &&
    !isPrefetchProbe &&
    normalizedBase !== undefined &&
    !baseIsTrunk;

  const isStackedTarget =
    needsRetargetAfterUpstreamMerge ||
    targetsOpenUpstreamPr ||
    targetsNonDefaultBranch;

  const recommendedBaseBranch = needsRetargetAfterUpstreamMerge
    ? pendingLifecycleRetarget && pendingMatchesDisplayed
      ? pendingLifecycleRetarget.to
      : mergedRetargetBase
    : undefined;

  let syncFollowUpPrompt: string | undefined;
  if (
    needsRetargetAfterUpstreamMerge &&
    pendingMatchesDisplayed &&
    pendingLifecycleRetarget
  ) {
    syncFollowUpPrompt = buildStackSyncFollowUpPrompt(
      pendingLifecycleRetarget.lifecycle,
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
    ...(targetsNonDefaultBranch ? { targetsNonDefaultBranch: true } : {}),
    ...(recommendedBaseBranch ? { recommendedBaseBranch } : {}),
    ...(syncFollowUpPrompt ? { syncFollowUpPrompt } : {}),
    downstreamOpenPrs,
  };
}

function promptBranchToken(raw: string | undefined): string | undefined {
  if (!raw || !isValidTargetBranchName(raw)) return undefined;
  const trimmed = trimmedBranch(raw);
  if (!trimmed) return undefined;
  // Git accepts `$`, `;`, backticks and friends in a ref, and this prompt puts
  // refs in a command position. A ref outside this safe set is dropped rather
  // than escaped, matching buildStackSyncFollowUpPrompt's refToken rule.
  if (!SAFE_BRANCH_RE.test(trimmed) || trimmed.startsWith('#')) {
    return undefined;
  }
  return `\`${trimmed}\``;
}

function promptOriginBranchToken(raw: string | undefined): string | undefined {
  const short = normalizedStackBranch(raw);
  return short ? promptBranchToken(`origin/${short}`) : undefined;
}

/**
 * Builds a conservative rebase + retarget instruction for the current session
 * when targeting a chosen base branch. Mirrors `buildStackSyncFollowUpPrompt`
 * safety constraints: stops on dirty working trees or conflicts and requires
 * human confirmation before any push or base change.
 */
export function buildManualRetargetSyncPrompt(
  pr: DaemonSessionPrInfo,
  targetBaseBranch?: string,
  mergedUpstreamPrNumber?: number,
): string {
  const currentBase = normalizedStackBranch(pr.baseRefName);
  const targetBase = normalizedStackBranch(targetBaseBranch);
  const currentToken = promptBranchToken(currentBase);
  const targetToken = promptBranchToken(targetBase);
  const originTargetToken = promptOriginBranchToken(targetBase);
  const originCurrentToken = promptOriginBranchToken(currentBase);
  const targetLabel = targetToken ?? 'the repository default branch';
  const upstreamNote = mergedUpstreamPrNumber
    ? `Upstream PR #${mergedUpstreamPrNumber} has merged while PR #${pr.number} still targets ${currentToken ?? 'its previous stack base'}.`
    : `PR #${pr.number} needs to be rebased and retargeted from ${currentToken ?? 'its current base'} onto ${targetLabel}.`;

  const safeBoth =
    currentBase !== undefined &&
    targetBase !== undefined &&
    SAFE_BRANCH_RE.test(currentBase) &&
    SAFE_BRANCH_RE.test(targetBase);
  const rebaseStep =
    targetToken && originTargetToken && currentToken && originCurrentToken
      ? safeBoth
        ? `3. Rebase this branch onto ${originTargetToken} (dropping commits already landed from ${currentToken}, e.g. \`git rebase --onto origin/${targetBase} origin/${currentBase}\` after verifying ancestry).`
        : `3. Verify ancestry and rebase this branch onto ${originTargetToken} (dropping commits already landed from ${currentToken}) using \`git rebase --onto\` with the target and current base refs.`
      : targetToken && originTargetToken
        ? `3. Verify ancestry and rebase this branch onto ${originTargetToken}.`
        : '3. Verify the target base branch and rebase this branch onto it.';

  const retargetCommand =
    targetBase &&
    SAFE_BRANCH_RE.test(targetBase) &&
    promptBranchToken(targetBase) !== undefined
      ? ` (e.g. \`gh pr edit ${pr.number} --base ${targetBase}\`)`
      : '';
  const retargetStep = targetToken
    ? `5. Report the result and stop. Wait for explicit human confirmation before pushing or changing the PR base; once the user confirms, push the rebased branch and retarget PR #${pr.number} to ${targetToken}${retargetCommand}. Do not force-push without explicit human approval.`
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

export interface StackRetargetDisplayPr {
  number: number;
  url: string;
  headRefName?: string;
  baseRefName?: string;
  state?: 'open' | 'draft' | 'merged' | 'closed';
}

const MAX_REMEMBERED_SESSIONS_PER_WORKSPACE = 100;
const rememberedSessionsByWorkspace = new Map<
  string,
  Map<string, DaemonSessionSummary>
>();

function prSnapshotIdentity(pr: { number: number; url: string }): string {
  return prBindingIdentity(pr)?.url ?? `${pr.number}\u0000${pr.url}`;
}

function mergeRememberedSessions(
  sessions: readonly DaemonSessionSummary[],
): readonly DaemonSessionSummary[] {
  const workspaceCwd = sessions[0]?.workspaceCwd;
  if (!workspaceCwd) return sessions;
  let remembered = rememberedSessionsByWorkspace.get(workspaceCwd);
  if (!remembered) {
    remembered = new Map();
    rememberedSessionsByWorkspace.set(workspaceCwd, remembered);
  }
  const liveSessionIds = new Set<string>();
  const liveDeliveryPrIdentities = new Set<string>();
  for (const session of sessions) {
    liveSessionIds.add(session.sessionId);
    remembered.delete(session.sessionId);
    if (session.prs?.length) {
      remembered.set(session.sessionId, session);
      if (session.workspaceCwd === workspaceCwd) {
        for (const pr of session.prs) {
          if (isDelivery(pr)) {
            liveDeliveryPrIdentities.add(prSnapshotIdentity(pr));
          }
        }
      }
    }
  }
  if (liveDeliveryPrIdentities.size > 0) {
    for (const [sessionId, session] of remembered) {
      if (
        liveSessionIds.has(sessionId) ||
        session.workspaceCwd !== workspaceCwd
      ) {
        continue;
      }
      const prs = session.prs ?? [];
      const currentPrs = prs.filter(
        (pr) =>
          !isDelivery(pr) ||
          !liveDeliveryPrIdentities.has(prSnapshotIdentity(pr)),
      );
      if (currentPrs.length === prs.length) continue;
      if (currentPrs.length) {
        remembered.set(sessionId, { ...session, prs: currentPrs });
      } else {
        remembered.delete(sessionId);
      }
    }
  }
  while (remembered.size > MAX_REMEMBERED_SESSIONS_PER_WORKSPACE) {
    const oldest = remembered.keys().next().value;
    if (oldest === undefined) break;
    remembered.delete(oldest);
  }
  const known = new Map(remembered);
  for (const session of sessions) known.set(session.sessionId, session);
  return [...known.values()];
}

/**
 * Derives stack retargeting signals for a PR shown outside a session summary
 * (decision console / PR side panel) by finding the session binding that owns
 * the PR in the workspace catalog.
 */
export function deriveSessionPrStackRetargetContextForPr(
  sessions: readonly DaemonSessionSummary[] | undefined,
  pr: StackRetargetDisplayPr,
  trunkOptions?: StackTrunkOptions,
): SessionPrStackRetargetContext | undefined {
  const knownSessions = mergeRememberedSessions(sessions ?? []);
  const normalizedState: DaemonSessionPrInfo['state'] | undefined =
    pr.state === 'draft' ? 'open' : pr.state;
  let matched:
    | { session: DaemonSessionSummary; pr: DaemonSessionPrInfo }
    | undefined;
  for (const session of knownSessions) {
    for (const candidate of session.prs ?? []) {
      const samePr =
        candidate.url === pr.url ||
        (candidate.number === pr.number &&
          prRepoKey(candidate) !== undefined &&
          prRepoKey(candidate) === prRepoKey({ ...candidate, url: pr.url }));
      if (!samePr) continue;
      const better =
        !matched ||
        (isDelivery(candidate) && !isDelivery(matched.pr)) ||
        (isDelivery(candidate) === isDelivery(matched.pr) &&
          session.sessionId < matched.session.sessionId);
      if (better) matched = { session, pr: candidate };
    }
  }
  const ownerSession: DaemonSessionSummary =
    matched?.session ??
    ({
      sessionId: '__displayed_pr__',
      workspaceCwd: knownSessions[0]?.workspaceCwd ?? '',
      prs: [],
    } as DaemonSessionSummary);
  const displayedPr: DaemonSessionPrInfo = {
    ...(matched?.pr ?? { number: pr.number, url: pr.url }),
    url: pr.url,
    ...(pr.headRefName !== undefined ? { headRefName: pr.headRefName } : {}),
    ...(pr.baseRefName !== undefined ? { baseRefName: pr.baseRefName } : {}),
    ...(normalizedState ? { state: normalizedState } : {}),
  };
  return deriveSessionPrStackRetargetContext(
    knownSessions,
    ownerSession,
    displayedPr,
    trunkOptions,
  );
}
