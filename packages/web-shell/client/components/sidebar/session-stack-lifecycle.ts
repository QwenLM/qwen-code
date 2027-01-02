/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  collectHandedOffPrs,
  collectStackCandidates,
  exactDeclaredDependency,
  hasConflictingStackSnapshots,
  hasProvidedBranchRef,
  hasUnsupportedBranchRef,
  hasUnsupportedTargetRefs,
  isDelivery,
  isStackTrunkBranch,
  prBindingIdentity,
  prRepoKey,
  trimmedBranch,
  type HandedOffPrIndex,
} from './session-stack';

/**
 * Stack lifecycle derivation for sibling sessions whose delivery units form a
 * PR stack. Pure: no React, no daemon calls, no clock.
 *
 * The shared contract fields below are declared locally and read optionally so
 * this slice works before, during, and after the slices that populate them.
 */
export interface StackPrInfo extends DaemonSessionPrInfo {
  headRefName?: string;
  baseRefName?: string;
}

export interface StackSession extends DaemonSessionSummary {
  dependsOnSessionIds?: readonly string[];
}

export type StackLifecycleState =
  | 'upstream-merged-retarget'
  | 'upstream-updated-stale'
  | 'upstream-blocked'
  | 'up-to-date'
  | 'unknown';

export type StackBlockedReason =
  | 'checks-failing'
  | 'changes-requested'
  | 'conflicting'
  | 'turn-error'
  | 'awaiting-permission'
  | 'awaiting-user';

export interface StackLifecycle {
  state: StackLifecycleState;
  upstream: StackSession;
  /** The branch-matched delivery or the sole delivery of a single dependency. */
  upstreamPr?: StackPrInfo;
  targetPr?: StackPrInfo;
  upstreamHeadSha?: string;
  targetBaseCommit?: string;
  /** The evidence is an explicit dependency, so blockers never carry a sync action. */
  dependencyOnly?: boolean;
  blockedReasons: readonly StackBlockedReason[];
}

export interface StackDownstream {
  target: StackSession;
  lifecycle: StackLifecycle;
}

const SHA_PATTERN = /^[0-9a-f]{7,64}$/;
// eslint-disable-next-line no-control-regex -- stripping C0/C1 control chars
const CONTROL_OR_BACKTICK = /[\u0000-\u001f\u007f-\u009f`]/g;
const MAX_PROMPT_TOKEN = 80;

function isTrunkBranch(value: string | undefined): boolean {
  return isStackTrunkBranch(value);
}

/**
 * Drop a leading `origin/` so a base recorded from a remote-tracking ref names
 * the same branch as the upstream's PR head. Only the remote prefix is stripped:
 * a local branch legitimately contains slashes (`feat/lower`).
 */
function shortBranchName(value: string): string {
  return value.startsWith('origin/') ? value.slice('origin/'.length) : value;
}

/**
 * A stack edge must come from a binding that is this session's own delivery
 * unit. Review and verification bindings belong to somebody else's PR, so
 * letting them define the edge would stack unrelated work. Active bindings
 * outrank terminal ones, matching every other PR summary surface.
 */
function stackPr(session: StackSession): StackPrInfo | undefined {
  const prs = sessionPrs(session);
  for (let i = prs.length - 1; i >= 0; i -= 1) {
    const pr = prs[i]!;
    if (isDelivery(pr) && isActivePr(pr)) return pr;
  }
  for (let i = prs.length - 1; i >= 0; i -= 1) {
    const pr = prs[i]!;
    if (isDelivery(pr)) return pr;
  }
  return undefined;
}

function ownBranch(session: StackSession): string | undefined {
  return (
    trimmedBranch(session.worktree?.branch) ??
    trimmedBranch(session.branch?.name)
  );
}

function baseBranch(session: StackSession): string | undefined {
  return (
    trimmedBranch(session.worktree?.baseBranch) ??
    trimmedBranch(session.branch?.baseBranch)
  );
}

function trimBaseCommit(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function baseCommit(session: StackSession): string | undefined {
  // The top-level field is the plain-session shape (no branch/worktree meta).
  // It comes last so it can never override a meta value. The SDK contract
  // marks it live-only for plain sessions (not restored across a daemon
  // restart), so a cold plain row has none and stays unknown.
  return (
    trimBaseCommit(session.worktree?.baseCommit) ??
    trimBaseCommit(session.branch?.baseCommit) ??
    trimBaseCommit(session.baseCommit)
  );
}

function normalizeSha(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed && SHA_PATTERN.test(trimmed) ? trimmed : undefined;
}

/** Git allows abbreviated ids, so a prefix of the other id is the same commit. */
function sameCommit(a: string, b: string): boolean {
  return a === b || a.startsWith(b) || b.startsWith(a);
}

function branchBaseMatches(
  target: StackSession,
  upstream: StackSession,
  handoffs?: HandedOffPrIndex,
): boolean {
  const base = baseBranch(target);
  const head = ownBranch(upstream);
  if (base === undefined || head === undefined) return false;
  const shortBase = shortBranchName(base);
  const shortHead = shortBranchName(head);
  if (
    handoffs?.isHandedOffBaseBranch(target, shortBase) ||
    handoffs?.isHandedOffBranch(upstream, shortHead)
  ) {
    return false;
  }
  return (
    !isTrunkBranch(shortBase) &&
    !isTrunkBranch(shortHead) &&
    shortBase === shortHead
  );
}

function snapshotRefName(value: unknown): string {
  if (typeof value !== 'string') return '';
  const branch = trimmedBranch(value);
  if (branch) return shortBranchName(branch);
  return hasUnsupportedBranchRef(value) ? `raw:${value}` : '';
}

export function conflictingUpstreamPrs(matches: StackPrInfo[]): boolean {
  const first = matches[0];
  if (first?.state !== 'merged') return hasConflictingStackSnapshots(matches);
  // A merged PR's checks and declarations can drift between refreshes without
  // changing the retarget destination. Active PRs still need the full snapshot.
  const identity = prBindingIdentity(first)?.url ?? first.url;
  const head = snapshotRefName(first.headRefName);
  const base = snapshotRefName(first.baseRefName);
  return matches.some(
    (pr) =>
      pr.state !== 'merged' ||
      pr.number !== first.number ||
      (prBindingIdentity(pr)?.url ?? pr.url) !== identity ||
      snapshotRefName(pr.headRefName) !== head ||
      snapshotRefName(pr.baseRefName) !== base,
  );
}

function hasConflictingDeliverySnapshots(session: StackSession): boolean {
  const byIdentity = new Map<string, StackPrInfo[]>();
  for (const pr of deliveryPrs(session)) {
    const key = prBindingIdentity(pr)?.url ?? `${pr.number}\u0000${pr.url}`;
    const list = byIdentity.get(key) ?? [];
    list.push(pr);
    byIdentity.set(key, list);
  }
  for (const list of byIdentity.values()) {
    if (hasConflictingStackSnapshots(list)) return true;
  }
  return false;
}

/**
 * The delivered binding of `candidate` whose head branch is `targetBase`. A
 * session may hold several delivered PRs — a merged one plus a newer open one —
 * and the edge belongs to whichever head the base actually names, not to the
 * open-first pick. `deriveSessionStacks` matches every delivered head the same
 * way, so the pill and the sync card cannot disagree about a stack existing.
 */
function matchingUpstreamPrs(
  candidate: StackSession,
  targetBase: string,
  targetRepo?: string,
  handoffs?: HandedOffPrIndex,
): StackPrInfo[] {
  const prs = sessionPrs(candidate);
  const matched: StackPrInfo[] = [];
  for (let i = prs.length - 1; i >= 0; i -= 1) {
    const pr = prs[i]!;
    if (!isDelivery(pr) || handoffs?.isHandedOffPr(candidate, pr)) continue;
    const head = trimmedBranch(pr.headRefName);
    if (!head || isTrunkBranch(shortBranchName(head))) continue;
    if (shortBranchName(head) !== targetBase) continue;
    if (targetRepo && prRepoKey(pr) !== targetRepo) continue;
    matched.push(pr);
  }
  return matched;
}

interface UpstreamEdge {
  upstream: StackSession;
  matchedPr?: StackPrInfo;
  targetPr?: StackPrInfo;
  dependencyOnly?: boolean;
  dependencyAmbiguous?: boolean;
}

function isStackSession(value: unknown): value is StackSession {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      typeof (value as { sessionId?: unknown }).sessionId === 'string',
  );
}

function sessionPrs(session: StackSession): readonly StackPrInfo[] {
  return (
    Array.isArray(session?.prs) ? session.prs : []
  ) as readonly StackPrInfo[];
}

function isActivePr(pr: StackPrInfo): boolean {
  const state: unknown = pr.state;
  return state === undefined || state === 'open' || state === 'draft';
}

function deliveryPrs(
  session: StackSession,
  handoffs?: HandedOffPrIndex,
): StackPrInfo[] {
  return sessionPrs(session).filter(
    (pr) => isDelivery(pr) && !handoffs?.isHandedOffPr(session, pr),
  );
}

function pickDeliveryPr(
  session: StackSession,
  handoffs?: HandedOffPrIndex,
): StackPrInfo | undefined {
  const prs = deliveryPrs(session, handoffs);
  let fallback: StackPrInfo | undefined;
  for (let i = prs.length - 1; i >= 0; i -= 1) {
    const pr = prs[i]!;
    if (isActivePr(pr)) return pr;
    fallback ??= pr;
  }
  return fallback;
}

function dependencyPr(
  upstream: StackSession,
  target: StackSession,
  handoffs?: HandedOffPrIndex,
): StackPrInfo | undefined {
  const deliveries = deliveryPrs(upstream, handoffs);
  if (deliveries.length !== 1) return undefined;
  const pr = deliveries[0]!;
  const repo = prRepoKey(pr);
  if (!repo) return undefined;
  if (
    deliveryPrs(target, handoffs).some((other) => prRepoKey(other) !== repo)
  ) {
    return undefined;
  }
  return pr;
}

function inferredEdge(
  candidates: readonly StackSession[],
  branch: string,
  repo?: string,
  handoffs?: HandedOffPrIndex,
): UpstreamEdge | undefined {
  const edges = candidates
    .map((upstream) => ({
      upstream,
      matches: matchingUpstreamPrs(upstream, branch, repo, handoffs),
    }))
    .filter(({ matches }) => matches.length > 0);
  if (!edges.length) {
    return !repo && candidates.length
      ? { upstream: lowestId(candidates) }
      : undefined;
  }
  // Session IDs break navigation ties, never ties between sync destinations.
  const { upstream, matches } = edges.reduce((best, edge) =>
    edge.upstream.sessionId < best.upstream.sessionId ? edge : best,
  );
  const snapshotConflict = conflictingBranchUpstreamSnapshots(
    candidates,
    branch,
    repo,
    handoffs,
  );
  if (
    snapshotConflict ||
    conflictingUpstreamPrs(edges.flatMap((edge) => edge.matches))
  ) {
    return { upstream, dependencyAmbiguous: true };
  }
  return { upstream, matchedPr: matches[0] };
}

/**
 * A matching head only identifies an upstream PR if every delivery snapshot
 * for that binding agrees across sessions. Filtering by head first would hide
 * a conflicting snapshot with a different head from the ambiguity check.
 */
export function conflictingBranchUpstreamSnapshots(
  sessions: readonly StackSession[],
  branch: string,
  repo?: string,
  handoffs?: HandedOffPrIndex,
): boolean {
  const byIdentity = new Map<string, StackPrInfo[]>();
  const matchingIdentities = new Set<string>();
  for (const session of sessions) {
    for (const pr of deliveryPrs(session, handoffs)) {
      const identity =
        prBindingIdentity(pr)?.url ?? `${pr.number}\u0000${pr.url}`;
      const list = byIdentity.get(identity) ?? [];
      list.push(pr);
      byIdentity.set(identity, list);
      const head = trimmedBranch(pr.headRefName);
      if (
        head &&
        shortBranchName(head) === branch &&
        (!repo || prRepoKey(pr) === repo)
      ) {
        matchingIdentities.add(identity);
      }
    }
  }
  return [...matchingIdentities].some((identity) =>
    conflictingUpstreamPrs(byIdentity.get(identity)!),
  );
}

/**
 * The binding that names this session's base for edge resolution: the latest
 * delivered one that actually publishes a base, regardless of state. The
 * open-first pick can be a newer binding with no base at all, which would skip
 * the PR tier while `deriveSessionStacks` still derives the edge from the older
 * binding — the pill would show a stack the sync card cannot see.
 */
function baseNamingPr(
  session: StackSession,
  handoffs?: HandedOffPrIndex,
): StackPrInfo | undefined {
  if (hasUnsupportedTargetRefs(session, handoffs)) return undefined;
  const prs = sessionPrs(session);
  for (let i = prs.length - 1; i >= 0; i -= 1) {
    const pr = prs[i]!;
    if (!isDelivery(pr) || handoffs?.isHandedOffPr(session, pr)) continue;
    const rawBase = pr.baseRefName;
    if (!trimmedBranch(rawBase)) {
      if (hasUnsupportedBranchRef(rawBase)) return undefined;
      continue;
    }
    if (!prRepoKey(pr)) return undefined;
    return pr;
  }
  return undefined;
}

function explicitEdgeHasGitEvidence(
  targetPr: StackPrInfo,
  upstreamPr: StackPrInfo,
): boolean {
  const targetRepo = prRepoKey(targetPr);
  if (!targetRepo || targetRepo !== prRepoKey(upstreamPr)) return false;
  const base = trimmedBranch(targetPr.baseRefName);
  const head = trimmedBranch(upstreamPr.headRefName);
  if (!base || !head) return false;
  const shortBase = shortBranchName(base);
  const shortHead = shortBranchName(head);
  return (
    !isTrunkBranch(shortBase) &&
    !isTrunkBranch(shortHead) &&
    shortBase === shortHead
  );
}

function activeTargetPr(
  deliveries: readonly StackPrInfo[],
  matchedPr: StackPrInfo,
) {
  return [...deliveries]
    .reverse()
    .find((pr) => isActivePr(pr) && explicitEdgeHasGitEvidence(pr, matchedPr));
}

// A checkout or a sibling delivery can identify a session, but only the
// selected delivery's own declaration can disambiguate a reused PR head.
function ambiguousHead(
  candidates: readonly StackSession[],
  pr: StackPrInfo,
  handoffs?: HandedOffPrIndex,
) {
  const head = trimmedBranch(pr.headRefName);
  const repo = prRepoKey(pr);
  if (!head || !repo) return false;
  return inferredEdge(candidates, shortBranchName(head), repo, handoffs)
    ?.dependencyAmbiguous;
}

function hasDeclaration(pr: StackPrInfo) {
  return (
    pr.dependsOnPrs !== undefined || pr.dependsOnPrsUpdatedAt !== undefined
  );
}

function explicitPrDependency(
  candidates: readonly StackSession[],
  target: StackSession,
  handoffs?: HandedOffPrIndex,
): UpstreamEdge | null | undefined {
  if (hasConflictingDeliverySnapshots(target)) return null;
  const deliveries = deliveryPrs(target, handoffs);
  const allDeclaring = deliveries.filter(hasDeclaration);
  if (allDeclaring.length === 0) return undefined;
  if (!target.workspaceCwd) return null;
  const activeDeclaring = allDeclaring.filter(isActivePr);
  const terminalDeclaring = allDeclaring.filter((pr) => !isActivePr(pr));
  const hasActiveDeclaration = activeDeclaring.length > 0;
  const declaring = hasActiveDeclaration ? activeDeclaring : terminalDeclaring;
  const validEntries: Array<{ pr: StackPrInfo; refKey: string }> = [];
  for (const declaringPr of declaring) {
    const declared = exactDeclaredDependency(declaringPr);
    if (declared)
      validEntries.push({ pr: declaringPr, refKey: declared.refKey });
  }
  if (validEntries.length === 0) {
    return null;
  }
  const targetOwnedRefs = new Set(
    deliveries
      .map((pr) => prBindingIdentity(pr)?.url)
      .filter((url): url is string => Boolean(url)),
  );
  const remainingEntries = validEntries.filter(
    (entry) => !targetOwnedRefs.has(entry.refKey),
  );
  if (remainingEntries.length === 0) {
    return null;
  }
  const refs = remainingEntries.map((entry) => entry.refKey);
  const validDeclaring = remainingEntries.map((entry) => entry.pr);
  const uniqueRefs = new Set(refs);
  if (uniqueRefs.size !== 1) {
    const owners = new Map<string, StackSession>();
    for (const upstream of candidates) {
      for (const pr of deliveryPrs(upstream, handoffs)) {
        const identity = prBindingIdentity(pr);
        if (identity && uniqueRefs.has(identity.url)) {
          owners.set(upstream.sessionId, upstream);
        }
      }
    }
    if (owners.size === 0) return null;
    return {
      upstream: lowestId([...owners.values()]),
      targetPr: pickDeliveryPr(target, handoffs),
      dependencyOnly: true,
      dependencyAmbiguous: true,
    };
  }
  const refUrl = [...uniqueRefs][0]!;
  const declaringTargetPr =
    [...validDeclaring].reverse().find(isActivePr) ??
    validDeclaring[validDeclaring.length - 1]!;
  const ownerGroups = new Map<
    string,
    { upstream: StackSession; prs: StackPrInfo[] }
  >();
  for (const upstream of candidates) {
    for (const pr of deliveryPrs(upstream, handoffs)) {
      const identity = prBindingIdentity(pr);
      if (identity?.url !== refUrl) continue;
      const key = `${upstream.sessionId}\u0000${identity.url}`;
      const group = ownerGroups.get(key) ?? { upstream, prs: [] };
      group.prs.push(pr);
      ownerGroups.set(key, group);
    }
  }
  const groups = [...ownerGroups.values()];
  if (groups.length === 0) return null;
  if (groups.some((group) => conflictingUpstreamPrs(group.prs))) {
    return {
      upstream: lowestId(groups.map((group) => group.upstream)),
      targetPr: pickDeliveryPr(target, handoffs),
      dependencyOnly: true,
      dependencyAmbiguous: true,
    };
  }
  const matches = groups.map((group) => ({
    upstream: group.upstream,
    matchedPr: group.prs[0]!,
  }));
  if (matches.length === 1) {
    const matchedPr = matches[0]!.matchedPr;
    let targetPr = activeTargetPr(validDeclaring, matchedPr);
    if (!targetPr && !ambiguousHead(candidates, matchedPr, handoffs)) {
      targetPr = activeTargetPr(
        deliveries.filter((pr) => !hasDeclaration(pr)),
        matchedPr,
      );
    }
    targetPr ??= declaringTargetPr;
    return {
      ...matches[0],
      targetPr,
      ...(explicitEdgeHasGitEvidence(targetPr, matchedPr)
        ? {}
        : { dependencyOnly: true }),
    };
  }
  return {
    upstream: lowestId(matches.map((match) => match.upstream)),
    targetPr: pickDeliveryPr(target, handoffs),
    dependencyOnly: true,
    dependencyAmbiguous: true,
  };
}

function declaredDependencyIds(session: StackSession): string[] {
  const value = session.dependsOnSessionIds;
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.filter(
        (id): id is string =>
          typeof id === 'string' && id.length > 0 && id !== session.sessionId,
      ),
    ),
  ];
}

/**
 * Direct upstream of `target`, by descending evidence strength:
 * PR base/head refs in the same repository, then the worktree/branch base, then
 * an explicit dependency id. Ties inside one tier resolve by session id so the
 * answer does not depend on catalog ordering.
 */
function resolveUpstreamEdge(
  sessions: readonly StackSession[],
  target: StackSession,
): UpstreamEdge | undefined {
  const workspaceSessions = sessions
    .filter(isStackSession)
    .filter((session) => session.workspaceCwd === target.workspaceCwd);
  const handoffs = collectHandedOffPrs(
    workspaceSessions.includes(target)
      ? workspaceSessions
      : [...workspaceSessions, target],
  );
  if (hasUnsupportedTargetRefs(target, handoffs)) return undefined;
  const targetPr = baseNamingPr(target, handoffs);
  const targetBase = trimmedBranch(targetPr?.baseRefName);
  const targetRepo = targetPr ? prRepoKey(targetPr) : undefined;
  const candidates = workspaceSessions.filter(
    (session) => session.sessionId !== target.sessionId,
  );

  const explicitPr = explicitPrDependency(candidates, target, handoffs);
  const suppressInferred = explicitPr === null;
  if (explicitPr) return explicitPr;

  if (
    !suppressInferred &&
    targetBase &&
    !isTrunkBranch(shortBranchName(targetBase)) &&
    targetRepo
  ) {
    const byRef = inferredEdge(
      candidates,
      shortBranchName(targetBase),
      targetRepo,
      handoffs,
    );
    if (byRef?.matchedPr?.state === 'merged') {
      return {
        ...byRef,
        targetPr:
          activeTargetPr(deliveryPrs(target, handoffs), byRef.matchedPr) ??
          targetPr,
      };
    }
    if (byRef) return byRef;
  }

  const base = baseBranch(target);
  if (
    !suppressInferred &&
    base &&
    !handoffs.isHandedOffBaseBranch(target, shortBranchName(base))
  ) {
    const byBranch = inferredEdge(
      candidates.filter((session) =>
        branchBaseMatches(target, session, handoffs),
      ),
      shortBranchName(base),
      undefined,
      handoffs,
    );
    if (
      byBranch?.matchedPr &&
      ambiguousHead(candidates, byBranch.matchedPr, handoffs)
    ) {
      return { upstream: byBranch.upstream, dependencyAmbiguous: true };
    }
    if (byBranch) return byBranch;
  }

  const dependsOn = declaredDependencyIds(target);
  if (dependsOn.length) {
    const byDependency = candidates.filter((session) =>
      dependsOn.includes(session.sessionId),
    );
    if (byDependency.length > 0) {
      const upstream = lowestId(byDependency);
      const unique = dependsOn.length === 1 && byDependency.length === 1;
      return {
        upstream,
        dependencyOnly: true,
        dependencyAmbiguous: !unique,
        matchedPr: unique
          ? dependencyPr(upstream, target, handoffs)
          : undefined,
      };
    }
  }
  return undefined;
}

export function resolveStackUpstream(
  sessions: readonly StackSession[],
  target: StackSession,
): StackSession | undefined {
  return resolveUpstreamEdge(sessions, target)?.upstream;
}

function lowestId(sessions: readonly StackSession[]): StackSession {
  return sessions.reduce((best, session) =>
    session.sessionId < best.sessionId ? session : best,
  );
}

function blockedReasons(
  upstream: StackSession,
  pr: StackPrInfo | undefined,
): StackBlockedReason[] {
  const reasons: StackBlockedReason[] = [];
  const activity = pr && isActivePr(pr) ? pr.activity : undefined;
  if (activity?.checks === 'failing') reasons.push('checks-failing');
  if (activity?.reviewDecision === 'changes_requested') {
    reasons.push('changes-requested');
  }
  if (activity?.mergeable === 'conflicting') reasons.push('conflicting');
  if (upstream.hasTurnError) reasons.push('turn-error');
  if (upstream.isWaitingForPermission) reasons.push('awaiting-permission');
  if (upstream.isWaitingForUserQuestion) reasons.push('awaiting-user');
  return reasons;
}

/**
 * Lifecycle of `target` against its direct upstream. Returns undefined when no
 * upstream exists. Missing SHA/PR evidence yields `unknown`, never a stale
 * warning: a wrong "your base is behind" sends an agent to rebase for nothing.
 *
 * The base is the downstream's **creation** commit (`worktree.baseCommit` /
 * `branch.baseCommit`), which only a worktree creation or reset rewrites. A
 * confirmed sync rebases the checkout but does not rewrite that sidecar, so
 * `upstream-updated-stale` is creation-base-relative and can outlive a
 * successful rebase. Clearing it on send would hide a genuinely stale base
 * whenever the agent's rebase failed, so the signal stays until the recorded
 * base advances.
 */
export function deriveStackLifecycle(
  sessions: readonly StackSession[],
  target: StackSession,
): StackLifecycle | undefined {
  const edge = resolveUpstreamEdge(sessions, target);
  if (!edge) return undefined;
  const { upstream } = edge;
  // Only the binding that named the edge. Falling back to the upstream's
  // newest open PR would drive the verdict, the blockers and the rebase prompt
  // from a branch that has nothing to do with this chain.
  const upstreamPr = edge.matchedPr;
  const targetPr =
    edge.targetPr ??
    (edge.dependencyOnly ? pickDeliveryPr(target) : stackPr(target));
  const upstreamHeadSha = normalizeSha(upstreamPr?.activity?.headSha);
  const targetBaseCommit = normalizeSha(baseCommit(target));
  const reasons = edge.dependencyAmbiguous
    ? []
    : blockedReasons(upstream, upstreamPr);
  const base: StackLifecycle = {
    state: 'unknown',
    upstream,
    ...(upstreamPr ? { upstreamPr } : {}),
    ...(targetPr ? { targetPr } : {}),
    ...(upstreamHeadSha ? { upstreamHeadSha } : {}),
    ...(targetBaseCommit ? { targetBaseCommit } : {}),
    ...(edge.dependencyOnly ? { dependencyOnly: true } : {}),
    blockedReasons: reasons,
  };

  // Every actionable state asks the downstream to do work, so all of them
  // require work in flight: an open PR, or no PR at all but a checkout still on
  // the upstream branch. A landed or closed downstream is finished — telling it
  // its base is behind, or offering another sync, is a false signal. The
  // non-actionable `up-to-date` verdict stays reachable either way.
  const downstreamInFlight = targetPr
    ? isActivePr(targetPr)
    : branchBaseMatches(target, upstream);
  // A dependency names work, not a Git base. Only blockers transfer.
  if (edge.dependencyOnly) {
    const active = targetPr ? isActivePr(targetPr) : !!upstreamPr;
    return active && reasons.length > 0
      ? { ...base, state: 'upstream-blocked' }
      : base;
  }
  // A retarget request is satisfied once the downstream PR no longer targets
  // the upstream branch. Without this the merged prompt keeps asking for a
  // retarget the operator already performed.
  const downstreamBase = trimmedBranch(targetPr?.baseRefName);
  const upstreamHead = trimmedBranch(upstreamPr?.headRefName);
  // An absent upstream head removes this evidence tier; it must not make the
  // request permanent. A merged binding never re-enters the refresh sweep, so
  // its head ref can stay absent forever.
  const retargetPending =
    !downstreamBase ||
    (upstreamHead !== undefined &&
      shortBranchName(downstreamBase) === shortBranchName(upstreamHead));
  if (upstreamPr?.state === 'merged' && downstreamInFlight && retargetPending) {
    return { ...base, state: 'upstream-merged-retarget' };
  }
  if (
    downstreamInFlight &&
    upstreamPr &&
    isActivePr(upstreamPr) &&
    upstreamHeadSha &&
    targetBaseCommit &&
    !sameCommit(upstreamHeadSha, targetBaseCommit)
  ) {
    return { ...base, state: 'upstream-updated-stale' };
  }
  if (downstreamInFlight && reasons.length > 0) {
    return { ...base, state: 'upstream-blocked' };
  }
  if (
    reasons.length === 0 &&
    upstreamPr &&
    isActivePr(upstreamPr) &&
    upstreamHeadSha &&
    targetBaseCommit &&
    sameCommit(upstreamHeadSha, targetBaseCommit)
  ) {
    return { ...base, state: 'up-to-date' };
  }
  return base;
}

const ACTIONABLE_STATES: readonly StackLifecycleState[] = [
  'upstream-merged-retarget',
  'upstream-updated-stale',
  'upstream-blocked',
];

// Display ordering drops cycle edges. Both sync entry points need all paths,
// including weaker evidence and the current header snapshot outside the page.
function stackUpstreams(
  workspace: readonly StackSession[],
  current: StackSession,
) {
  // Cycle checks must traverse every non-handed-off peer claiming the same PR
  // so a cycle on a higher-ID duplicate owner cannot be bypassed.
  const { edges } = collectStackCandidates(
    workspace.includes(current) ? workspace : [...workspace, current],
    { deduplicateSamePrOwners: false },
  );
  const upstreamOf = new Map<string, string[]>();
  for (const { downstream, upstream } of edges) {
    if (downstream === upstream) continue;
    const ids = upstreamOf.get(downstream);
    if (ids) ids.push(upstream);
    else upstreamOf.set(downstream, [upstream]);
  }
  return upstreamOf;
}

/**
 * Sessions in `anchor`'s workspace that sit directly downstream of it and need
 * attention. The anchor's own upstream chain is excluded, so a dependency cycle
 * (A depends on B, B depends on A) cannot make two sessions each other's
 * upstream and downstream at once.
 */
export function collectStackDownstream(
  sessions: readonly StackSession[],
  anchor: StackSession,
): StackDownstream[] {
  const workspace = sessions
    .filter(isStackSession)
    .filter((session) => session.workspaceCwd === anchor.workspaceCwd);
  const upstreamOf = stackUpstreams(workspace, anchor);
  const excluded = new Set([anchor.sessionId]);
  for (const id of excluded) {
    for (const upstream of upstreamOf.get(id) ?? []) excluded.add(upstream);
  }

  const items: StackDownstream[] = [];
  for (const target of workspace) {
    if (excluded.has(target.sessionId)) continue;
    const lifecycle = deriveStackLifecycle(workspace, target);
    if (!lifecycle || lifecycle.upstream.sessionId !== anchor.sessionId) {
      continue;
    }
    if (!ACTIONABLE_STATES.includes(lifecycle.state)) continue;
    items.push({ target, lifecycle });
  }
  return items.sort((a, b) => {
    const byState =
      ACTIONABLE_STATES.indexOf(a.lifecycle.state) -
      ACTIONABLE_STATES.indexOf(b.lifecycle.state);
    if (byState !== 0) return byState;
    return a.target.sessionId < b.target.sessionId ? -1 : 1;
  });
}

/** Strip control characters and backticks, collapse whitespace. */
function cleanToken(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_OR_BACKTICK, ' ').replace(/\s+/g, ' ').trim();
}

function promptToken(value: string | undefined): string {
  return cleanToken(value).slice(0, MAX_PROMPT_TOKEN);
}

// Git accepts `$`, `;`, `(` and friends in a ref, and the prompt puts refs in a
// command position. A ref outside this set is dropped rather than escaped, so
// the instruction falls back to "read the base branch" instead of naming a ref
// an agent could paste into a shell. An over-long ref is dropped too: cutting
// it would name a different, wrong ref.
const SAFE_REF = /^[A-Za-z0-9._/+-]+$/;

function refToken(value: string | undefined): string {
  const token = value ?? '';
  return token.length <= MAX_PROMPT_TOKEN &&
    !token.startsWith('-') &&
    SAFE_REF.test(token)
    ? token
    : '';
}

/**
 * A recorded base or checkout can be remote-qualified (`origin/main`), and the
 * prompt adds `origin/` itself. Strip the prefix here so the instruction never
 * reads `origin/origin/main`.
 */
export function branchRefToken(value: string | undefined): string {
  if (typeof value !== 'string' || value.search(CONTROL_OR_BACKTICK) >= 0)
    return '';
  const trimmed = trimmedBranch(value);
  return trimmed ? refToken(shortBranchName(trimmed)) : '';
}

export function upstreamChainCycles(
  sessions: readonly StackSession[],
  target: StackSession,
  upstream: StackSession,
): boolean {
  const workspace = sessions
    .filter(isStackSession)
    .filter((session) => session.workspaceCwd === target.workspaceCwd);
  const upstreamOf = stackUpstreams(workspace, target);
  const direct = new Set(upstreamOf.get(target.sessionId) ?? []);
  direct.add(upstream.sessionId);
  const reachesTarget = (startId: string): boolean => {
    const visited = new Set<string>();
    const pending = [startId];
    while (pending.length) {
      const id = pending.pop()!;
      if (id === target.sessionId) return true;
      if (visited.has(id)) continue;
      visited.add(id);
      pending.push(...(upstreamOf.get(id) ?? []));
    }
    return false;
  };
  return [...direct].some(reachesTarget);
}

export interface PendingStackRetarget {
  lifecycle: StackLifecycle;
  from: string;
  to: string;
  repo: string;
  upstreamPr: StackPrInfo;
  targetPr: StackPrInfo;
}

function deliveryPrIdentity(pr: { number: number; url: string }): string {
  return prBindingIdentity(pr)?.url ?? `${pr.number}\u0000${pr.url}`;
}

function hasUniqueDeliveryOwner(
  sessions: readonly StackSession[],
  target: StackSession,
  targetPr: StackPrInfo,
  handoffs: HandedOffPrIndex,
): boolean {
  if (handoffs.isHandedOffPr(target, targetPr)) return false;
  const targetIdentity = deliveryPrIdentity(targetPr);
  const owners = new Set<string>([target.sessionId]);
  for (const session of sessions.filter(isStackSession)) {
    if (
      session.sessionId === target.sessionId ||
      session.workspaceCwd !== target.workspaceCwd
    ) {
      continue;
    }
    if (
      sessionPrs(session).some(
        (pr) =>
          isDelivery(pr) &&
          !handoffs.isHandedOffPr(session, pr) &&
          deliveryPrIdentity(pr) === targetIdentity,
      )
    ) {
      owners.add(session.sessionId);
    }
  }
  return owners.size === 1;
}

export function pendingRetarget(
  sessions: readonly StackSession[],
  target: StackSession,
): PendingStackRetarget | undefined {
  const workspaceSessions = sessions
    .filter(isStackSession)
    .filter((session) => session.workspaceCwd === target.workspaceCwd);
  const handoffs = collectHandedOffPrs(
    workspaceSessions.includes(target)
      ? workspaceSessions
      : [...workspaceSessions, target],
  );
  if (
    !sessionPrs(target).some(
      (pr) =>
        isDelivery(pr) &&
        !handoffs.isHandedOffPr(target, pr) &&
        isActivePr(pr) &&
        pr.baseRefName,
    )
  )
    return;
  const lifecycle = deriveStackLifecycle(sessions, target);
  if (lifecycle?.state !== 'upstream-merged-retarget') return;
  const { upstreamPr, targetPr } = lifecycle;
  if (!upstreamPr || !targetPr?.state) return;
  if (
    hasUnsupportedBranchRef(targetPr.headRefName) ||
    hasUnsupportedBranchRef(targetPr.baseRefName) ||
    hasUnsupportedBranchRef(upstreamPr.headRefName) ||
    hasUnsupportedBranchRef(upstreamPr.baseRefName)
  ) {
    return;
  }
  const repo = prRepoKey(targetPr);
  const from = branchRefToken(targetPr.baseRefName);
  const to = branchRefToken(upstreamPr.baseRefName);
  const targetHead = branchRefToken(targetPr.headRefName);
  if (
    !repo ||
    repo !== prRepoKey(upstreamPr) ||
    !from ||
    !to ||
    from === to ||
    from !== branchRefToken(upstreamPr.headRefName) ||
    (targetHead !== '' && to === targetHead) ||
    targetPr.number === upstreamPr.number ||
    upstreamChainCycles(sessions, target, lifecycle.upstream)
  )
    return;
  const pending = { lifecycle, from, to, repo, upstreamPr, targetPr };
  if (!hasUniqueDeliveryOwner(sessions, target, targetPr, handoffs)) return;
  return pending;
}

export function buildStackRetargetInstructionHeader(
  retarget: PendingStackRetarget,
): string {
  return `First verify ${retarget.repo} PR #${retarget.targetPr.number} is open on this checkout, still targets ${retarget.from}, and #${retarget.upstreamPr.number} merged into ${retarget.to}. Stop on mismatch or uncertainty. Preserve only this PR's changes even after a squash merge. Check downstream dependencies. Do not merge or delete branches. Verify the final remote base, diff and CI.`;
}

export function buildStackRetargetInstruction(
  retarget: PendingStackRetarget,
  prompt: string,
): string {
  return `${buildStackRetargetInstructionHeader(retarget)}\n\n${prompt}`;
}

function shortId(sessionId: unknown): string {
  return typeof sessionId === 'string' ? sessionId.slice(0, 8) : '';
}

function describeSession(session: StackSession): string {
  const title = promptToken(session.displayName);
  return title
    ? `session ${shortId(session.sessionId)} ("${title}")`
    : `session ${shortId(session.sessionId)}`;
}

/**
 * Follow-up prompt for the downstream agent. English technical instructions in
 * both locales: the commands, refs, and stop conditions must read identically
 * whatever the operator's UI language is. Returns undefined for states that
 * have no sync action (blocked, up-to-date, unknown).
 */
export function buildStackSyncFollowUpPrompt(
  lifecycle: StackLifecycle,
  target: StackSession,
): string | undefined {
  const { state, upstream, upstreamPr } = lifecycle;
  if (
    state !== 'upstream-merged-retarget' &&
    state !== 'upstream-updated-stale'
  ) {
    return undefined;
  }
  const headSha = lifecycle.upstreamHeadSha;
  if (state === 'upstream-updated-stale' && !headSha) return undefined;
  // A matched binding owns the instruction. When its head is unusable in a
  // command position, drop the branch clause instead of naming the upstream's
  // current checkout, which may have moved off the branch this edge depends on.
  const upstreamRef = branchRefToken(
    upstreamPr ? upstreamPr.headRefName : ownBranch(upstream),
  );
  const upstreamPrLabel = upstreamPr ? `PR #${upstreamPr.number}` : 'no PR';
  const targetBase = refToken(baseBranch(target));
  const targetCommit = lifecycle.targetBaseCommit;

  const lines = [
    'Stack sync request from the Web Shell.',
    '',
    `Upstream: ${describeSession(upstream)}, ${upstreamPrLabel}${
      upstreamRef ? `, branch ${upstreamRef}` : ''
    }.`,
  ];
  let step: string;
  let checksStep =
    '4. Run the targeted checks for the files this branch changes.';
  let finalStep =
    '5. Report the result. Do not force-push without explicit human approval and do not skip conflict checks: if the rebase conflicts, stop and list the conflicting files.';
  const fetchStep =
    state === 'upstream-updated-stale' && upstreamRef
      ? `Run git fetch origin refs/heads/${upstreamRef}. If it fails, stop and report.`
      : 'Run git fetch origin. If it fails, stop and report.';
  if (state === 'upstream-merged-retarget') {
    const upstreamPrBase = upstreamPr?.baseRefName;
    const mergedBase = branchRefToken(
      hasProvidedBranchRef(upstreamPrBase)
        ? upstreamPrBase
        : baseBranch(upstream),
    );
    lines.push(
      `Upstream state: merged${headSha ? ` at commit ${headSha}` : ''}.`,
    );
    step = mergedBase
      ? `Rebase this branch onto origin/${mergedBase}.`
      : `Read the base branch of upstream ${upstreamPrLabel} and rebase this branch onto it.`;
    checksStep =
      '4. Run the targeted checks for the files this branch changes. If the rebase conflicts or the checks fail, stop and report the conflicting files or failures before continuing.';
    // The state also fires for a downstream with no PR at all (its checkout is
    // still on the upstream branch). Naming a retarget there would instruct an
    // action on a PR the session never opened.
    const retarget = lifecycle.targetPr
      ? ` and retarget this PR's base to ${mergedBase || 'the new base branch'}`
      : '';
    finalStep = `5. Report the result and stop. Wait for explicit human confirmation before pushing or changing any GitHub PR base; once the user confirms, push the rebased branch${retarget}. Do not force-push without explicit human approval and do not skip conflict checks.`;
  } else {
    lines.push(
      `Observed upstream head: ${headSha}. The creation base does not establish current ancestry.`,
    );
    step = upstreamRef
      ? `Run git rev-parse --is-shallow-repository. Unless it returns false, stop and report. Run git rev-parse --verify ${headSha}^{commit} and git rev-parse --verify FETCH_HEAD^{commit}. If either fails or their commit ids differ, stop and report. Run git merge-base --is-ancestor ${headSha} HEAD. On exit 0 (already included) or error, stop and report. Only on exit 1, rebase this branch onto ${headSha} to include it.`
      : `Run git rev-parse --is-shallow-repository. Unless it returns false, stop and report. Run git merge-base --is-ancestor ${headSha} HEAD. On exit 0 (already included) or error, stop and report. Only on exit 1, rebase this branch to include ${headSha}.`;
  }
  lines.push(
    `Downstream (you): ${describeSession(target)}${
      targetBase ? `, based on ${targetBase}` : ''
    }${targetCommit ? ` at commit ${targetCommit}` : ''}.`,
    '',
    'Do this in order:',
    '1. Run git status. If the worktree is dirty, stop and report; do not stash or discard changes.',
    `2. ${fetchStep}`,
    `3. ${step}`,
    checksStep,
    finalStep,
  );
  return lines.join('\n');
}
