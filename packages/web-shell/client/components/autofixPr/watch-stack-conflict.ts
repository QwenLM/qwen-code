/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrActivity,
  DaemonSessionPrInfo,
} from '@qwen-code/sdk/daemon';
import { canonicalPrUrl } from '../../utils/pr-command';
import { canonicalKey, normalizePrUrlKey } from '../../utils/autofixPrWatches';
import type { PrGroup } from '../dialogs/PrLinkGroup';
import { deriveStackWatchAdvice } from './stack-watch-advice';

/** Two default five-minute PR refresh intervals. */
export const STACK_WATCH_ACTIVITY_MAX_AGE_MS = 10 * 60_000;
const CLOCK_SKEW_MS = 60_000;

type StackPrRef = { readonly number: number; readonly url: string };
export type StackWatchPrInfo = DaemonSessionPrInfo & {
  /** Published A2 contract, read defensively until that transport lands. */
  readonly dependsOnPrs?: readonly StackPrRef[];
};

export interface StackWatchSession {
  readonly sessionId: string;
  readonly workspaceCwd?: string;
  readonly dependsOnSessionIds?: readonly string[];
  readonly prs?: readonly StackWatchPrInfo[];
}

export type StackWatchCurrentConflict = 'conflicting' | 'clear' | 'unknown';

export interface StackWatchConflictAdvice {
  readonly upstreamConflicts: readonly {
    readonly number: number;
    readonly url: string;
  }[];
  readonly upstreamUnknown: boolean;
  readonly currentConflict: StackWatchCurrentConflict;
  readonly advice: 'check-upstream' | 'inspect-current';
}

interface CanonicalPr {
  readonly lookupKey: string;
  readonly url: string;
  readonly number: number;
  readonly repository: string;
  readonly https: boolean;
}

function canonicalPr(url: string, number?: number): CanonicalPr | undefined {
  if (typeof url !== 'string') return undefined;
  const lookupKey = normalizePrUrlKey(url);
  const canonical = canonicalPrUrl(url);
  if (!lookupKey || !canonical) return undefined;
  const parsedNumber = Number(lookupKey.slice(lookupKey.lastIndexOf('#') + 1));
  if (
    !Number.isSafeInteger(parsedNumber) ||
    parsedNumber < 1 ||
    (number !== undefined && number !== parsedNumber)
  ) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(canonical.url);
  } catch {
    return undefined;
  }
  const match = /^\/([\w.-]+)\/([\w.-]+)\/pull\/\d+\/?$/i.exec(parsed.pathname);
  if (!match) return undefined;
  const normalizedKey = canonicalKey(lookupKey);
  const host =
    parsed.host.toLowerCase() === 'www.github.com'
      ? 'github.com'
      : parsed.host.toLowerCase();
  return {
    lookupKey: normalizedKey,
    url: canonical.url,
    number: parsedNumber,
    repository: `${host}/${match[1]}/${match[2]}`.toLowerCase(),
    https: parsed.protocol === 'https:',
  };
}

function exactRefIdentity(
  ref: StackPrRef | undefined,
): (CanonicalPr & { readonly exactKey: string }) | undefined {
  if (
    !ref ||
    typeof ref.url !== 'string' ||
    !/^https:\/\//i.test(ref.url) ||
    !Number.isSafeInteger(ref.number) ||
    ref.number < 1
  ) {
    return undefined;
  }
  const canonical = canonicalPr(ref.url, ref.number);
  if (!canonical || !canonical.https) return undefined;
  const exactKey = canonical.url.toLowerCase();
  if (
    ref.url.toLowerCase().replace(/\/+$/, '') !== exactKey ||
    exactKey.length === 0
  ) {
    return undefined;
  }
  return { ...canonical, exactKey: canonical.lookupKey };
}

function exactEntryKey(pr: StackWatchPrInfo): string | undefined {
  if (!isDeliveryPr(pr)) return undefined;
  return canonicalPr(pr.url, pr.number)?.lookupKey;
}

function isDeliveryPr(pr: StackWatchPrInfo): boolean {
  return (
    (pr.source === 'create' || pr.source === 'worktree') &&
    pr.role !== 'review' &&
    pr.role !== 'verify'
  );
}

type StackActivity = Pick<DaemonSessionPrActivity, 'observedAt' | 'mergeable'>;

export function indexStackActivity(
  sessions: readonly StackWatchSession[],
  groups: readonly Pick<PrGroup, 'key' | 'rows' | 'links'>[],
) {
  const byWorkspace = new Map<string, Map<string, StackActivity>>();
  // A field-wise merge can pair an expired mergeable value with fresh checks.
  function record(
    cwd: string | undefined,
    key: string | undefined,
    activity?: StackActivity,
  ) {
    if (!cwd || !key || !activity) return;
    const time = Date.parse(activity.observedAt);
    if (!Number.isFinite(time)) return;
    const byPr = byWorkspace.get(cwd) ?? new Map<string, StackActivity>();
    const previous = byPr.get(key);
    if (!previous || time >= Date.parse(previous.observedAt)) {
      byPr.set(key, activity);
      byWorkspace.set(cwd, byPr);
    }
  }
  for (const session of sessions) {
    for (const pr of session.prs ?? []) {
      if (pr.activity)
        record(session.workspaceCwd, exactEntryKey(pr), pr.activity);
    }
  }
  for (const { key, rows, links } of groups) {
    for (const row of rows) record(row.workspaceCwd, key, row.activity);
    for (const link of links) {
      if (
        link.kind === 'binding' &&
        link.role !== 'review' &&
        link.role !== 'verify'
      ) {
        record(link.cwd, key, link.observedActivity ?? link.activity);
      }
    }
  }
  return byWorkspace;
}

function conflictState(
  pr: {
    readonly url: string;
    readonly number: number;
    readonly state?: string;
  },
  activityByCanonicalKey: ReadonlyMap<string, StackActivity>,
  nowMs: number,
): StackWatchCurrentConflict {
  if (pr.state === 'merged' || pr.state === 'closed') return 'clear';
  if (pr.state !== undefined && pr.state !== 'open') return 'unknown';
  const id = canonicalPr(pr.url, pr.number);
  if (!id) return 'unknown';
  const activity = activityByCanonicalKey.get(id.lookupKey);
  if (!activity) return 'unknown';
  const observedMs = Date.parse(activity.observedAt);
  if (!Number.isFinite(observedMs)) return 'unknown';
  const ageMs = nowMs - observedMs;
  if (ageMs > STACK_WATCH_ACTIVITY_MAX_AGE_MS || ageMs < -CLOCK_SKEW_MS) {
    return 'unknown';
  }
  if (activity.mergeable === 'conflicting') return 'conflicting';
  if (activity.mergeable === 'mergeable') return 'clear';
  return 'unknown';
}

interface ResolvedUpstream {
  readonly url: string;
  readonly number: number;
  readonly state?: string;
}

export function deriveWatchStackConflictAdvice(input: {
  readonly target: {
    readonly prUrl: string;
    readonly sessionId?: string;
    readonly workspaceCwd?: string;
  };
  readonly sessions: readonly StackWatchSession[];
  readonly activityByCanonicalKey: ReadonlyMap<string, StackActivity>;
  readonly nowMs?: number;
}): StackWatchConflictAdvice | undefined {
  const { target } = input;
  const workspaceCwd = target.workspaceCwd;
  if (!workspaceCwd || !target.sessionId) return undefined;
  const targetId = canonicalPr(target.prUrl);
  if (!targetId) return undefined;

  const scopedSessions = input.sessions.filter(
    (session) =>
      session.workspaceCwd === workspaceCwd && session.sessionId.length > 0,
  );
  const targetSessions = scopedSessions.filter(
    (session) => session.sessionId === target.sessionId,
  );
  if (targetSessions.length !== 1) return undefined;
  const targetSession = targetSessions[0]!;

  const targetEntries = (targetSession.prs ?? []).filter(
    (pr) =>
      isDeliveryPr(pr) &&
      canonicalPr(pr.url, pr.number)?.lookupKey === targetId.lookupKey,
  );
  if (targetEntries.length === 0) return undefined;
  const targetStates = new Set(targetEntries.map((pr) => pr.state));
  if (targetStates.size > 1) return undefined;
  if (
    targetEntries.some((pr) => pr.state === 'merged' || pr.state === 'closed')
  )
    return undefined;
  const dependencySignatures = new Set<string | null>();
  for (const pr of targetEntries) {
    const signature = exactDependencySignature(pr);
    if (signature === undefined) return undefined;
    dependencySignatures.add(signature);
  }
  if (dependencySignatures.size > 1) return undefined;
  const targetPr = targetEntries[0]!;
  const targetState = targetPr.state;
  const rawDependencies =
    dependencySignatures.size === 1 && !dependencySignatures.has(null)
      ? targetPr.dependsOnPrs
      : undefined;

  const upstreams: ResolvedUpstream[] = [];
  let exactOwnerSessionId: string | undefined;
  if (rawDependencies !== undefined) {
    const ref = exactRefIdentity(rawDependencies[0]);
    const ownKey = exactEntryKey(targetPr);
    if (!ref || !ownKey || ref.exactKey === ownKey) return undefined;
    const owners: Array<{
      readonly sessionId: string;
      readonly pr: StackWatchPrInfo;
    }> = [];
    for (const session of scopedSessions) {
      for (const pr of session.prs ?? []) {
        if (!isDeliveryPr(pr)) continue;
        if (exactEntryKey(pr) !== ref.exactKey) continue;
        owners.push({ sessionId: session.sessionId, pr });
      }
    }
    if (owners.length === 0) return undefined;
    const ownerSessionId = owners[0]!.sessionId;
    if (!owners.every((owner) => owner.sessionId === ownerSessionId)) {
      return undefined;
    }
    const ownerState = owners[0]!.pr.state;
    if (!owners.every((owner) => owner.pr.state === ownerState)) {
      return undefined;
    }
    const owner = owners[0]!.pr;
    const ownerId = canonicalPr(owner.url, owner.number);
    if (!ownerId) return undefined;
    upstreams.push({
      url: ownerId.url,
      number: ownerId.number,
      state: owner.state,
    });
    exactOwnerSessionId = ownerSessionId;
  }

  const coarseIds = new Set<string>();
  for (const id of targetSession.dependsOnSessionIds ?? []) {
    if (
      typeof id === 'string' &&
      id.length > 0 &&
      id !== targetSession.sessionId
    ) {
      coarseIds.add(id);
    }
  }
  if (exactOwnerSessionId) coarseIds.delete(exactOwnerSessionId);

  if (coarseIds.size > 0) {
    const targetDeliveryKeys = new Set<string>();
    for (const pr of targetSession.prs ?? []) {
      if (!isDeliveryPr(pr)) continue;
      const id = canonicalPr(pr.url, pr.number);
      if (id) targetDeliveryKeys.add(id.lookupKey);
    }
    if (
      targetDeliveryKeys.size !== 1 ||
      !targetDeliveryKeys.has(targetId.lookupKey)
    ) {
      return undefined;
    }
    for (const upstreamSessionId of coarseIds) {
      const matches = scopedSessions.filter(
        (session) => session.sessionId === upstreamSessionId,
      );
      if (matches.length !== 1) return undefined;
      const candidates = (matches[0]!.prs ?? []).filter(isDeliveryPr);
      if (candidates.length !== 1) return undefined;
      const candidate = candidates[0]!;
      const candidateId = canonicalPr(candidate.url, candidate.number);
      if (
        !candidateId ||
        candidateId.lookupKey === targetId.lookupKey ||
        candidateId.repository !== targetId.repository
      ) {
        return undefined;
      }
      let ownerSessions = 0;
      for (const session of scopedSessions) {
        if (
          (session.prs ?? []).some(
            (pr) =>
              isDeliveryPr(pr) &&
              canonicalPr(pr.url, pr.number)?.lookupKey ===
                candidateId.lookupKey,
          )
        ) {
          ownerSessions += 1;
        }
      }
      if (ownerSessions !== 1) return undefined;
      upstreams.push({
        url: candidateId.url,
        number: candidateId.number,
        state: candidate.state,
      });
    }
  }

  if (upstreams.length === 0) return undefined;
  const upstreamKeys = new Set<string>();
  for (const upstream of upstreams) {
    const id = canonicalPr(upstream.url, upstream.number);
    if (!id || upstreamKeys.has(id.lookupKey)) return undefined;
    upstreamKeys.add(id.lookupKey);
  }

  const nowMs = input.nowMs ?? Date.now();
  const upstreamStates = upstreams.map((upstream) =>
    conflictState(
      {
        url: upstream.url,
        number: upstream.number,
        state: upstream.state,
      },
      input.activityByCanonicalKey,
      nowMs,
    ),
  );
  const upstreamConflicts = upstreams
    .filter((_, index) => upstreamStates[index] === 'conflicting')
    .map((upstream) => ({ number: upstream.number, url: upstream.url }));
  const upstreamUnknown = upstreamStates.includes('unknown');
  const currentConflict = conflictState(
    { url: targetId.url, number: targetId.number, state: targetState },
    input.activityByCanonicalKey,
    nowMs,
  );

  if (upstreamConflicts.length === 0 && currentConflict !== 'conflicting') {
    return undefined;
  }

  const policy = deriveStackWatchAdvice({
    confirmedRootConflict: upstreamConflicts.length > 0 ? 'upstream' : 'none',
    memberConflict:
      currentConflict === 'conflicting'
        ? 'independent'
        : currentConflict === 'clear'
          ? 'none'
          : 'unattributed',
    upstreamUpdated: false,
  });
  if (policy.memberConflictAdvice === 'wait-for-root') return undefined;

  return {
    upstreamConflicts,
    upstreamUnknown,
    currentConflict,
    advice: policy.checkRootFirst ? 'check-upstream' : 'inspect-current',
  };
}

function exactDependencySignature(
  pr: StackWatchPrInfo,
): string | null | undefined {
  const deps = pr.dependsOnPrs;
  if (deps === undefined) return null;
  if (!Array.isArray(deps) || deps.length !== 1) return undefined;
  const ownKey = exactEntryKey(pr);
  if (!ownKey) return undefined;
  const ref = exactRefIdentity(deps[0]);
  if (!ref || ref.exactKey === ownKey) return undefined;
  return ref.exactKey;
}
