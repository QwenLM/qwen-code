/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';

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
  /** The upstream binding the decision was made on; absent for a pure Git edge. */
  upstreamPr?: StackPrInfo;
  targetPr?: StackPrInfo;
  upstreamHeadSha?: string;
  targetBaseCommit?: string;
  blockedReasons: readonly StackBlockedReason[];
}

export interface StackDownstream {
  target: StackSession;
  lifecycle: StackLifecycle;
}

const SHA_PATTERN = /^[0-9a-f]{7,64}$/;
const PR_PATH_PATTERN = /^\/[^/]+\/[^/]+\/pull\/\d+$/;
const TRUNK_BRANCH_NAMES = new Set([
  'main',
  'master',
  'HEAD',
  'origin/main',
  'origin/master',
]);
// eslint-disable-next-line no-control-regex -- stripping C0/C1 control chars
const CONTROL_OR_BACKTICK = /[\u0000-\u001f\u007f-\u009f`]/g;
const MAX_PROMPT_TOKEN = 80;

function isTrunkBranch(value: string | undefined): boolean {
  return value !== undefined && TRUNK_BRANCH_NAMES.has(value);
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * A stack edge must come from a binding that is this session's own delivery
 * unit. A `review` binding is a PR the session merely reviewed, so letting it
 * define the edge would stack unrelated work. Active bindings outrank terminal
 * ones, matching every other PR summary surface.
 */
function stackPr(session: StackSession): StackPrInfo | undefined {
  const prs = (session.prs ?? []) as readonly StackPrInfo[];
  for (let i = prs.length - 1; i >= 0; i -= 1) {
    const pr = prs[i]!;
    if (pr.source !== 'review' && pr.state === 'open') return pr;
  }
  for (let i = prs.length - 1; i >= 0; i -= 1) {
    const pr = prs[i]!;
    if (pr.source !== 'review') return pr;
  }
  return undefined;
}

/** `origin/owner/repo` for a GitHub PR URL, so same-named branches in different repos never match. */
function prRepository(url: string): string | undefined {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return undefined;
    }
    const path = parsed.pathname.replace(/\/+$/, '');
    if (!PR_PATH_PATTERN.test(path)) return undefined;
    return `${parsed.origin}${path.slice(0, path.lastIndexOf('/pull/'))}`.toLowerCase();
  } catch {
    return undefined;
  }
}

function ownBranch(session: StackSession): string | undefined {
  return nonEmpty(session.worktree?.branch) ?? nonEmpty(session.branch?.name);
}

function baseBranch(session: StackSession): string | undefined {
  return (
    nonEmpty(session.worktree?.baseBranch) ??
    nonEmpty(session.branch?.baseBranch)
  );
}

function baseCommit(session: StackSession): string | undefined {
  return (
    nonEmpty(session.worktree?.baseCommit) ??
    nonEmpty(session.branch?.baseCommit)
  );
}

function normalizeSha(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed && SHA_PATTERN.test(trimmed) ? trimmed : undefined;
}

/** Git allows abbreviated ids, so a prefix of the other id is the same commit. */
function sameCommit(a: string, b: string): boolean {
  return a === b || a.startsWith(b) || b.startsWith(a);
}

function branchBaseMatches(
  target: StackSession,
  upstream: StackSession,
): boolean {
  const base = baseBranch(target);
  const head = ownBranch(upstream);
  return (
    base !== undefined &&
    head !== undefined &&
    !isTrunkBranch(base) &&
    !isTrunkBranch(head) &&
    base === head
  );
}

/**
 * Direct upstream of `target`, by descending evidence strength:
 * PR base/head refs in the same repository, then the worktree/branch base, then
 * an explicit dependency id. Ties inside one tier resolve by session id so the
 * answer does not depend on catalog ordering.
 */
export function resolveStackUpstream(
  sessions: readonly StackSession[],
  target: StackSession,
): StackSession | undefined {
  const targetPr = stackPr(target);
  const targetBase = targetPr?.baseRefName?.trim();
  const targetRepo = targetPr ? prRepository(targetPr.url) : undefined;
  const candidates = sessions.filter(
    (session) =>
      session.sessionId !== target.sessionId &&
      session.workspaceCwd === target.workspaceCwd,
  );

  if (targetBase && !isTrunkBranch(targetBase) && targetRepo) {
    const byRef = candidates.filter((session) => {
      const pr = stackPr(session);
      const head = pr?.headRefName?.trim();
      return (
        !!head &&
        !isTrunkBranch(head) &&
        head === targetBase &&
        prRepository(pr!.url) === targetRepo
      );
    });
    if (byRef.length > 0) return lowestId(byRef);
  }

  const byBranch = candidates.filter((session) =>
    branchBaseMatches(target, session),
  );
  if (byBranch.length > 0) return lowestId(byBranch);

  const dependsOn = target.dependsOnSessionIds;
  if (dependsOn?.length) {
    const byDependency = candidates.filter((session) =>
      dependsOn.includes(session.sessionId),
    );
    if (byDependency.length > 0) return lowestId(byDependency);
  }
  return undefined;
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
  const activity = pr?.activity;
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
 */
export function deriveStackLifecycle(
  sessions: readonly StackSession[],
  target: StackSession,
): StackLifecycle | undefined {
  const upstream = resolveStackUpstream(sessions, target);
  if (!upstream) return undefined;
  const upstreamPr = stackPr(upstream);
  const targetPr = stackPr(target);
  const upstreamHeadSha = normalizeSha(upstreamPr?.activity?.headSha);
  const targetBaseCommit = normalizeSha(baseCommit(target));
  const reasons = blockedReasons(upstream, upstreamPr);
  const base: StackLifecycle = {
    state: 'unknown',
    upstream,
    ...(upstreamPr ? { upstreamPr } : {}),
    ...(targetPr ? { targetPr } : {}),
    ...(upstreamHeadSha ? { upstreamHeadSha } : {}),
    ...(targetBaseCommit ? { targetBaseCommit } : {}),
    blockedReasons: reasons,
  };

  // A merged upstream only asks for a retarget while the downstream still has
  // work in flight: an open PR, or no PR at all but a checkout still on the
  // upstream branch.
  const downstreamInFlight = targetPr
    ? targetPr.state === 'open'
    : branchBaseMatches(target, upstream);
  if (upstreamPr?.state === 'merged' && downstreamInFlight) {
    return { ...base, state: 'upstream-merged-retarget' };
  }
  if (
    upstreamPr?.state === 'open' &&
    upstreamHeadSha &&
    targetBaseCommit &&
    !sameCommit(upstreamHeadSha, targetBaseCommit)
  ) {
    return { ...base, state: 'upstream-updated-stale' };
  }
  if (reasons.length > 0) return { ...base, state: 'upstream-blocked' };
  if (
    upstreamPr?.state === 'open' &&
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
  const ancestors = new Set<string>([anchor.sessionId]);
  let current: StackSession | undefined = anchor;
  while (current) {
    const next: StackSession | undefined = resolveStackUpstream(
      sessions,
      current,
    );
    if (!next || ancestors.has(next.sessionId)) break;
    ancestors.add(next.sessionId);
    current = next;
  }

  const items: StackDownstream[] = [];
  for (const target of sessions) {
    if (ancestors.has(target.sessionId)) continue;
    if (target.workspaceCwd !== anchor.workspaceCwd) continue;
    const lifecycle = deriveStackLifecycle(sessions, target);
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
function cleanToken(value: string | undefined): string {
  return (value ?? '')
    .replace(CONTROL_OR_BACKTICK, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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
  const token = cleanToken(value);
  return token.length <= MAX_PROMPT_TOKEN && SAFE_REF.test(token) ? token : '';
}

function shortId(sessionId: string): string {
  return sessionId.slice(0, 8);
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
  const upstreamRef =
    refToken(upstreamPr?.headRefName) || refToken(ownBranch(upstream));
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
  if (state === 'upstream-merged-retarget') {
    const mergedBase =
      refToken(upstreamPr?.baseRefName) || refToken(baseBranch(upstream));
    lines.push(
      `Upstream state: merged${headSha ? ` at commit ${headSha}` : ''}.`,
    );
    step = mergedBase
      ? `Rebase this branch onto origin/${mergedBase}, then retarget this PR's base to ${mergedBase}.`
      : `Read the base branch of upstream ${upstreamPrLabel}, rebase this branch onto it, then retarget this PR's base to it.`;
  } else {
    lines.push(`Upstream state: new commits at ${headSha}.`);
    step = upstreamRef
      ? `Rebase this branch onto origin/${upstreamRef} so it includes upstream commit ${headSha}.`
      : `Rebase this branch so it includes upstream commit ${headSha}.`;
  }
  lines.push(
    `Downstream (you): ${describeSession(target)}${
      targetBase ? `, based on ${targetBase}` : ''
    }${targetCommit ? ` at commit ${targetCommit}` : ''}.`,
    '',
    'Do this in order:',
    '1. Run git status. If the worktree is dirty, stop and report; do not stash or discard changes.',
    '2. Run git fetch origin.',
    `3. ${step}`,
    '4. Run the targeted checks for the files this branch changes.',
    '5. Report the result. Do not force-push without explicit human approval and do not skip conflict checks: if the rebase conflicts, stop and list the conflicting files.',
  );
  return lines.join('\n');
}
