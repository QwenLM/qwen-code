/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrActivity,
  DaemonSessionPrInfo,
} from '@qwen-code/sdk/daemon';
import { canonicalKey, normalizePrUrlKey } from '../../utils/autofixPrWatches';
import { matchesHexShaPrefix } from '../../utils/prAttention';
import type { PrGroup } from '../dialogs/PrLinkGroup';
import { deriveStackWatchAdvice } from './stack-watch-advice';

/** Two default five-minute PR refresh intervals. */
export const STACK_WATCH_ACTIVITY_MAX_AGE_MS = 10 * 60_000;
export const STACK_ACTIVITY_HISTORY_LIMIT = 8;
const CLOCK_SKEW_MS = 60_000;
const DECLARATION_URL =
  /^https:\/\/[\w.-]+(?::\d+)?\/[\w.-]+\/[\w.-]+\/pull\/([1-9]\d*)$/;
const BINDING_PATH =
  /^\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?:(?:\/(?:files|commits))?\/?|\.(?:diff|patch))$/i;

function isValidHostname(hostname: string): boolean {
  return (
    hostname.length <= 253 &&
    hostname
      .split('.')
      .every(
        (label) =>
          label.length > 0 &&
          label.length <= 63 &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label),
      )
  );
}

function isPrRef(value: unknown): value is StackPrRef {
  if (typeof value !== 'object' || value === null) return false;
  const keys = Object.keys(value);
  const candidate = value as { number?: unknown; url?: unknown };
  return (
    keys.length === 2 &&
    keys.includes('number') &&
    keys.includes('url') &&
    typeof candidate.number === 'number' &&
    typeof candidate.url === 'string'
  );
}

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
  readonly https: boolean;
}

function canonicalPr(url: string, number?: number): CanonicalPr | undefined {
  if (typeof url !== 'string') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return undefined;
  }
  const match = BINDING_PATH.exec(parsed.pathname);
  if (!match) return undefined;
  const parsedNumber = Number(match[3]);
  if (
    !Number.isSafeInteger(parsedNumber) ||
    parsedNumber < 1 ||
    (number !== undefined && number !== parsedNumber)
  ) {
    return undefined;
  }
  const lookupKey =
    `https://${parsed.host}/${match[1]}/${match[2]}/pull/${match[3]}`.toLowerCase();
  return {
    lookupKey,
    url: lookupKey,
    number: parsedNumber,
    https: parsed.protocol === 'https:',
  };
}

function canonicalPrFor(pr: {
  readonly url: string;
  readonly number: number;
}): CanonicalPr | undefined {
  if (!Number.isSafeInteger(pr.number) || pr.number < 1) return undefined;
  return canonicalPr(pr.url, pr.number);
}

function normalizedStackKey(url: string): string | undefined {
  const key = normalizePrUrlKey(url);
  return key ? canonicalKey(key) : undefined;
}

function exactRefIdentity(
  ref: unknown,
): (CanonicalPr & { readonly exactKey: string }) | undefined {
  if (!isPrRef(ref)) return undefined;
  if (ref.url.length > 2048) return undefined;
  const match = DECLARATION_URL.exec(ref.url);
  if (!match) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(ref.url);
  } catch {
    return undefined;
  }
  if (parsed.href !== ref.url || !isValidHostname(parsed.hostname)) {
    return undefined;
  }
  const number = Number(match[1]);
  if (!Number.isSafeInteger(number) || number !== ref.number) {
    return undefined;
  }
  const canonical = canonicalPr(ref.url, number);
  if (!canonical || !canonical.https) return undefined;
  return { ...canonical, exactKey: canonical.lookupKey };
}

function exactDeclaringKey(pr: StackWatchPrInfo): string | undefined {
  if (
    (pr.source !== 'create' && pr.source !== 'worktree') ||
    pr.role === 'review' ||
    pr.role === 'verify'
  ) {
    return undefined;
  }
  return exactRefIdentity({ number: pr.number, url: pr.url })?.exactKey;
}

function exactOwnerKey(pr: StackWatchPrInfo): string | undefined {
  if (!isDeliveryPr(pr)) return undefined;
  return canonicalPrFor(pr)?.lookupKey;
}

function coarseRepository(pr: {
  readonly url: string;
  readonly number: number;
}): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(pr.url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return undefined;
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  const match =
    /^\/([\w.-]+\/[\w.-]+)\/pull\/\d+(?:\/(?:files|commits))?$/.exec(path);
  return match
    ? `${parsed.host.toLowerCase()}/${match[1]}`.toLowerCase()
    : undefined;
}

function isDeliveryPr(pr: StackWatchPrInfo): boolean {
  return pr.source !== 'review' && pr.role !== 'review' && pr.role !== 'verify';
}

export type StackConflictActivity = Pick<
  DaemonSessionPrActivity,
  'observedAt' | 'mergeable' | 'headSha'
>;

export function mergeStackActivityHistory(
  previous: readonly (StackConflictActivity | undefined)[] | undefined,
  ...next: Array<StackConflictActivity | undefined>
): StackConflictActivity[] {
  const byKey = new Map<
    string,
    { snapshot: StackConflictActivity; ms: number }
  >();
  const add = (snapshot: StackConflictActivity | undefined) => {
    if (!snapshot) return;
    const head =
      typeof snapshot.headSha === 'string'
        ? snapshot.headSha.trim().toLowerCase()
        : '';
    const key = `${head}\0${snapshot.mergeable ?? ''}`;
    const parsed = Date.parse(snapshot.observedAt);
    const ms = Number.isFinite(parsed) ? parsed : -Infinity;
    const existing = byKey.get(key);
    if (!existing || ms >= existing.ms) {
      byKey.set(key, { snapshot, ms });
    }
  };
  for (const snapshot of previous ?? []) add(snapshot);
  for (const snapshot of next) add(snapshot);
  return [...byKey.values()]
    .sort((left, right) => right.ms - left.ms)
    .slice(0, STACK_ACTIVITY_HISTORY_LIMIT)
    .map(({ snapshot }) => snapshot);
}

export function selectStackConflictActivity(
  snapshots: readonly (StackConflictActivity | undefined)[],
): StackConflictActivity | undefined {
  // A checks-only refresh without a SHA cannot supersede a known head change.
  const present = snapshots.filter(
    (snapshot): snapshot is StackConflictActivity =>
      snapshot !== undefined &&
      (snapshot.headSha !== undefined || snapshot.mergeable !== undefined),
  );
  const withMergeable = present.filter((snapshot) => {
    if (snapshot.mergeable === undefined) return false;
    const rawHead = snapshot.headSha as unknown;
    if (rawHead === undefined) return true;
    if (typeof rawHead !== 'string') return false;
    const trimmed = rawHead.trim();
    return matchesHexShaPrefix(trimmed, trimmed);
  });
  if (withMergeable.length === 0) return undefined;
  const timed = present
    .map((snapshot) => ({
      snapshot,
      observedMs: Date.parse(snapshot.observedAt),
    }))
    .filter(({ observedMs }) => Number.isFinite(observedMs));
  let currentHead: string | undefined;
  if (timed.length > 0) {
    const latestMs = Math.max(...timed.map(({ observedMs }) => observedMs));
    for (const { snapshot, observedMs } of timed) {
      if (observedMs !== latestMs) continue;
      const rawHead = snapshot.headSha as unknown;
      if (rawHead === undefined) continue;
      if (typeof rawHead !== 'string') return undefined;
      const trimmed = rawHead.trim();
      if (!matchesHexShaPrefix(trimmed, trimmed)) return undefined;
      if (!currentHead) {
        currentHead = trimmed;
      } else if (matchesHexShaPrefix(currentHead, trimmed)) {
        if (trimmed.length > currentHead.length) currentHead = trimmed;
      } else {
        return undefined;
      }
    }
  }
  const eligible = currentHead
    ? withMergeable.filter((snapshot) =>
        matchesHexShaPrefix(snapshot.headSha, currentHead),
      )
    : withMergeable;
  if (eligible.length === 0) return undefined;
  const parsed = eligible
    .map((snapshot) => ({
      snapshot,
      observedMs: Date.parse(snapshot.observedAt),
    }))
    .filter(({ observedMs }) => Number.isFinite(observedMs));
  if (parsed.length === 0) return eligible[0];
  const latestMs = Math.max(...parsed.map(({ observedMs }) => observedMs));
  const latest = parsed
    .filter(({ observedMs }) => observedMs === latestMs)
    .map(({ snapshot }) => snapshot);
  const mergeableValues = new Set(latest.map((snapshot) => snapshot.mergeable));
  if (mergeableValues.size > 1) {
    return { ...latest[0]!, mergeable: undefined };
  }
  return latest[0];
}

export function indexStackActivity(
  sessions: readonly StackWatchSession[],
  groups: readonly Pick<PrGroup, 'key' | 'rows' | 'links'>[],
) {
  const collected = new Map<string, Map<string, StackConflictActivity[]>>();
  function record(
    cwd: string | undefined,
    key: string | undefined,
    ...activities: Array<StackConflictActivity | undefined>
  ) {
    if (!cwd || !key) return;
    const valid = activities.filter(
      (activity): activity is StackConflictActivity => activity !== undefined,
    );
    if (valid.length === 0) return;
    const byPr =
      collected.get(cwd) ?? new Map<string, StackConflictActivity[]>();
    byPr.set(key, mergeStackActivityHistory(byPr.get(key), ...valid));
    collected.set(cwd, byPr);
  }
  for (const session of sessions) {
    for (const pr of session.prs ?? []) {
      if (!pr.activity || !isDeliveryPr(pr)) continue;
      const id = canonicalPrFor(pr);
      if (id) record(session.workspaceCwd, id.lookupKey, pr.activity);
    }
  }
  for (const { rows, links } of groups) {
    for (const row of rows) {
      const id = canonicalPr(row.watch.url);
      if (id) record(row.workspaceCwd, id.lookupKey, row.activity);
    }
    for (const link of links) {
      if (
        link.kind !== 'binding' ||
        link.role === 'review' ||
        link.role === 'verify'
      ) {
        continue;
      }
      const id = canonicalPr(link.url);
      if (!id) continue;
      const snapshots =
        link.activityHistory ??
        (link.observedActivity
          ? [link.observedActivity]
          : link.activity
            ? [link.activity]
            : []);
      record(link.cwd, id.lookupKey, ...snapshots);
    }
  }
  const byWorkspace = new Map<string, Map<string, StackConflictActivity>>();
  for (const [cwd, byPr] of collected) {
    const selected = new Map<string, StackConflictActivity>();
    for (const [key, history] of byPr) {
      const activity = selectStackConflictActivity(history);
      if (activity) selected.set(key, activity);
    }
    if (selected.size > 0) byWorkspace.set(cwd, selected);
  }
  return byWorkspace;
}

function conflictState(
  pr: {
    readonly url: string;
    readonly number: number;
    readonly state?: string;
  },
  activityByCanonicalKey: ReadonlyMap<string, StackConflictActivity>,
  nowMs: number,
): StackWatchCurrentConflict {
  if (pr.state === 'merged' || pr.state === 'closed') return 'clear';
  if (pr.state !== undefined && pr.state !== 'open') return 'unknown';
  const id = canonicalPrFor(pr);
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
  readonly activityByCanonicalKey: ReadonlyMap<string, StackConflictActivity>;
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
      isDeliveryPr(pr) && canonicalPrFor(pr)?.lookupKey === targetId.lookupKey,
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
    const ownKey = exactDeclaringKey(targetPr);
    if (!ref || !ownKey || ref.exactKey === ownKey) return undefined;
    const owners: Array<{
      readonly sessionId: string;
      readonly pr: StackWatchPrInfo;
    }> = [];
    for (const session of scopedSessions) {
      for (const pr of session.prs ?? []) {
        if (exactOwnerKey(pr) !== ref.exactKey) continue;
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
    const ownerId = canonicalPrFor(owner);
    if (!ownerId) return undefined;
    upstreams.push({
      url: ownerId.url,
      number: ownerId.number,
      state: owner.state,
    });
    exactOwnerSessionId = ownerSessionId;
  }

  const coarseIds = new Set<string>();
  const dependsOnSessionIds = Array.isArray(targetSession.dependsOnSessionIds)
    ? targetSession.dependsOnSessionIds
    : [];
  for (const id of dependsOnSessionIds) {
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
    const targetRepo = coarseRepository({
      url: targetPr.url,
      number: targetPr.number,
    });
    if (!targetRepo) return undefined;
    let targetDeliveries = 0;
    for (const pr of targetSession.prs ?? []) {
      if (!isDeliveryPr(pr)) continue;
      targetDeliveries += 1;
      const id = canonicalPrFor(pr);
      const repo = coarseRepository({
        url: pr.url,
        number: pr.number,
      });
      if (!id || id.lookupKey !== targetId.lookupKey || repo !== targetRepo) {
        return undefined;
      }
    }
    if (targetDeliveries !== 1) return undefined;
    for (const upstreamSessionId of coarseIds) {
      const matches = scopedSessions.filter(
        (session) => session.sessionId === upstreamSessionId,
      );
      if (matches.length !== 1) return undefined;
      const candidates = (matches[0]!.prs ?? []).filter(isDeliveryPr);
      if (candidates.length !== 1) return undefined;
      const candidate = candidates[0]!;
      const candidateId = canonicalPrFor(candidate);
      const candidateRepo = coarseRepository({
        url: candidate.url,
        number: candidate.number,
      });
      if (
        !candidateId ||
        !candidateRepo ||
        candidateId.lookupKey === targetId.lookupKey ||
        candidateRepo !== targetRepo
      ) {
        return undefined;
      }
      let ownerSessions = 0;
      for (const session of scopedSessions) {
        if (
          (session.prs ?? []).some(
            (pr) =>
              isDeliveryPr(pr) &&
              canonicalPrFor(pr)?.lookupKey === candidateId.lookupKey,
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
    const id = canonicalPrFor(upstream);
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
  const ownKey = exactDeclaringKey(pr);
  if (!ownKey) return undefined;
  const ref = exactRefIdentity(deps[0]);
  if (!ref || ref.exactKey === ownKey) return undefined;
  const ownNormalized = normalizedStackKey(pr.url);
  const refNormalized = normalizedStackKey(ref.url);
  if (ownNormalized && refNormalized && ownNormalized === refNormalized) {
    return undefined;
  }
  return ref.exactKey;
}
