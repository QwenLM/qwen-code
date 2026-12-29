/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  indexSessionPrs,
  prIdentityKey,
} from '@qwen-code/qwen-code-core/services/session-pr-index.js';
import {
  capSessionPrListByAuthority,
  canonicalSessionPrUrl,
  SESSION_PR_LIST_LIMIT,
  sessionPrSourceAuthority,
  toSessionPrInfo,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { SessionPrActivityInfo, SessionPrInfo } from '../bridgeTypes.js';

export interface MergeSessionPrsFromSidecarOptions {
  /**
   * True when the live bridge entry holds an in-memory PR mutation from
   * `updateSessionMetadata` not yet confirmed persisted by `setSessionPrs`.
   */
  preserveLiveOnly?: boolean;
}

function parseTimestampMs(value: string | undefined): number {
  if (!value) return -Infinity;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

function mergePrActivity(
  live: SessionPrActivityInfo | undefined,
  sidecar: SessionPrActivityInfo | undefined,
): {
  activity: SessionPrActivityInfo | undefined;
  liveActivityNewer: boolean;
} {
  if (!live) return { activity: sidecar, liveActivityNewer: false };
  if (!sidecar) return { activity: live, liveActivityNewer: true };
  const liveObsMs = parseTimestampMs(live.observedAt);
  const sidecarObsMs = parseTimestampMs(sidecar.observedAt);
  const liveActivityNewer = liveObsMs > sidecarObsMs;
  const base = liveActivityNewer ? live : sidecar;
  const other = liveActivityNewer ? sidecar : live;
  const baseCommentsMs = parseTimestampMs(base.commentsObservedAt);
  const otherCommentsMs = parseTimestampMs(other.commentsObservedAt);
  if (otherCommentsMs > baseCommentsMs) {
    const merged: SessionPrActivityInfo = {
      ...base,
      commentsObservedAt: other.commentsObservedAt,
    };
    if (other.approvedBy !== undefined) {
      merged.approvedBy = [...other.approvedBy];
    } else {
      delete merged.approvedBy;
    }
    if (other.approvedByTotal !== undefined) {
      merged.approvedByTotal = other.approvedByTotal;
    } else {
      delete merged.approvedByTotal;
    }
    if (other.changesRequestedBy !== undefined) {
      merged.changesRequestedBy = [...other.changesRequestedBy];
    } else {
      delete merged.changesRequestedBy;
    }
    if (other.changesRequestedByTotal !== undefined) {
      merged.changesRequestedByTotal = other.changesRequestedByTotal;
    } else {
      delete merged.changesRequestedByTotal;
    }
    if (other.latestComment !== undefined) {
      merged.latestComment = other.latestComment;
    } else {
      delete merged.latestComment;
    }
    if (other.verification !== undefined) {
      merged.verification = other.verification;
    } else {
      delete merged.verification;
    }
    if (other.unresolvedReviewThreads !== undefined) {
      merged.unresolvedReviewThreads = other.unresolvedReviewThreads;
    } else {
      delete merged.unresolvedReviewThreads;
    }
    if (other.unresolvedReviewThreadsTruncated !== undefined) {
      merged.unresolvedReviewThreadsTruncated =
        other.unresolvedReviewThreadsTruncated;
    } else {
      delete merged.unresolvedReviewThreadsTruncated;
    }
    if (other.unresolvedReviewThreadAuthors !== undefined) {
      merged.unresolvedReviewThreadAuthors =
        other.unresolvedReviewThreadAuthors.map((entry) => ({ ...entry }));
    } else {
      delete merged.unresolvedReviewThreadAuthors;
    }
    if (other.unresolvedReviewThreadAuthorsTotal !== undefined) {
      merged.unresolvedReviewThreadAuthorsTotal =
        other.unresolvedReviewThreadAuthorsTotal;
    } else {
      delete merged.unresolvedReviewThreadAuthorsTotal;
    }
    return { activity: merged, liveActivityNewer };
  }
  return { activity: { ...base }, liveActivityNewer };
}

function isTerminalPrState(
  state: SessionPrInfo['state'],
): state is 'merged' | 'closed' {
  return state === 'merged' || state === 'closed';
}

function mergeSingleSessionPr(
  live: SessionPrInfo,
  sidecar: SessionPrInfo,
  preserveLiveOnly: boolean,
): SessionPrInfo {
  const liveObsMs = parseTimestampMs(live.activity?.observedAt);
  const sidecarObsMs = parseTimestampMs(sidecar.activity?.observedAt);
  const hasLiveObs = Number.isFinite(liveObsMs);
  const hasSidecarObs = Number.isFinite(sidecarObsMs);

  // Same-number rebind across repositories: keep unpersisted live writes or
  // provably fresher in-memory observations; otherwise follow the sidecar. An
  // activity-less sidecar entry cannot be proven older than the live
  // observation, and it names the persisted binding, so it wins.
  if (canonicalSessionPrUrl(live.url) !== canonicalSessionPrUrl(sidecar.url)) {
    if (preserveLiveOnly) return toSessionPrInfo(live);
    if (hasLiveObs && hasSidecarObs && liveObsMs > sidecarObsMs) {
      return toSessionPrInfo(live);
    }
    return toSessionPrInfo(sidecar);
  }

  let state: SessionPrInfo['state'];
  let sidecarAdvancedToTerminal = false;
  if (live.state === 'merged' || sidecar.state === 'merged') {
    state = 'merged';
    sidecarAdvancedToTerminal =
      sidecar.state === 'merged' && live.state !== 'merged';
  } else if (hasLiveObs && hasSidecarObs) {
    if (sidecarObsMs > liveObsMs) {
      if (
        preserveLiveOnly &&
        live.state === 'closed' &&
        sidecar.state === 'open'
      ) {
        state = 'closed';
      } else {
        state = sidecar.state ?? live.state;
        sidecarAdvancedToTerminal =
          isTerminalPrState(sidecar.state) && !isTerminalPrState(live.state);
      }
    } else if (liveObsMs > sidecarObsMs) {
      state = live.state ?? sidecar.state;
    } else {
      state =
        preserveLiveOnly && live.state !== undefined
          ? live.state
          : (sidecar.state ?? live.state);
    }
  } else if (hasSidecarObs) {
    if (
      preserveLiveOnly &&
      live.state === 'closed' &&
      sidecar.state === 'open'
    ) {
      state = 'closed';
    } else {
      state = sidecar.state ?? live.state;
      sidecarAdvancedToTerminal =
        isTerminalPrState(sidecar.state) && !isTerminalPrState(live.state);
    }
  } else if (hasLiveObs) {
    // Refresh clears open-era `activity` when a PR transitions to `closed`, so
    // an activity-less closed sidecar still advances a persisted open live entry.
    if (
      !preserveLiveOnly &&
      sidecar.state === 'closed' &&
      live.state !== 'closed'
    ) {
      state = 'closed';
      sidecarAdvancedToTerminal = true;
    } else {
      state = live.state ?? sidecar.state;
    }
  } else if (preserveLiveOnly && live.state !== undefined) {
    state = live.state;
  } else if (live.state === 'closed' || sidecar.state === 'closed') {
    state = 'closed';
    sidecarAdvancedToTerminal =
      sidecar.state === 'closed' && live.state !== 'closed';
  } else {
    state = sidecar.state ?? live.state;
  }

  let activity: SessionPrActivityInfo | undefined;
  let liveFresher = false;
  if (isTerminalPrState(state)) {
    if (sidecarAdvancedToTerminal) {
      activity = sidecar.activity ? { ...sidecar.activity } : undefined;
      liveFresher = false;
    } else if (
      isTerminalPrState(live.state) &&
      !isTerminalPrState(sidecar.state)
    ) {
      activity = live.activity ? { ...live.activity } : undefined;
      liveFresher = true;
    } else {
      const merged = mergePrActivity(live.activity, sidecar.activity);
      activity = merged.activity;
      liveFresher = merged.liveActivityNewer;
    }
  } else {
    const merged = mergePrActivity(live.activity, sidecar.activity);
    activity = merged.activity;
    liveFresher = merged.liveActivityNewer;
  }

  const source =
    sidecar.source !== undefined &&
    sessionPrSourceAuthority(sidecar.source) >
      sessionPrSourceAuthority(live.source)
      ? sidecar.source
      : live.source;

  const role = preserveLiveOnly ? live.role : sidecar.role;

  const issues = liveFresher
    ? live.issues !== undefined
      ? live.issues
      : sidecar.issues
    : sidecar.issues !== undefined
      ? sidecar.issues
      : live.issues;

  const headRefName = liveFresher
    ? (live.headRefName ?? sidecar.headRefName)
    : (sidecar.headRefName ?? live.headRefName);

  const baseRefName = liveFresher
    ? (live.baseRefName ?? sidecar.baseRefName)
    : (sidecar.baseRefName ?? live.baseRefName);

  return toSessionPrInfo({
    number: live.number,
    url: live.url,
    ...(state !== undefined ? { state } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(activity !== undefined ? { activity } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(issues !== undefined ? { issues } : {}),
    ...(headRefName !== undefined ? { headRefName } : {}),
    ...(baseRefName !== undefined ? { baseRefName } : {}),
  });
}

/**
 * Reconciles live in-memory session PR bindings with a freshly read sidecar
 * list without regressing newer in-memory snapshots or clobbering unpersisted
 * metadata writes.
 */
export function mergeSessionPrsFromSidecar(
  livePrs: readonly SessionPrInfo[] | undefined,
  sidecarPrs: readonly SessionPrInfo[],
  options?: MergeSessionPrsFromSidecarOptions,
): SessionPrInfo[] {
  const preserveLiveOnly = options?.preserveLiveOnly === true;
  const live = indexSessionPrs(livePrs);
  const stored = indexSessionPrs(sidecarPrs);
  const consumed = new Set<SessionPrInfo>();
  const merged: SessionPrInfo[] = [];
  for (const [key, sidecar] of stored.byKey) {
    const match =
      live.byKey.get(key) ??
      (stored.soleByNumber.get(sidecar.number)
        ? live.soleByNumber.get(sidecar.number)
        : undefined);
    if (match) {
      consumed.add(match);
      merged.push(mergeSingleSessionPr(match, sidecar, preserveLiveOnly));
    } else {
      merged.push(toSessionPrInfo(sidecar));
    }
  }

  if (preserveLiveOnly) {
    for (const pr of live.byKey.values()) {
      if (!consumed.has(pr)) merged.push(toSessionPrInfo(pr));
    }
  }

  return capSessionPrListByAuthority(merged);
}

/**
 * Mirrors `upsertSessionPr` provenance for metadata binds: metadata binds
 * stamp `create` unless the same PR already carries a stronger persisted
 * source.
 */
export function resolveMetadataPrSource(
  known: SessionPrInfo['source'],
  requested: SessionPrInfo['source'],
): SessionPrInfo['source'] {
  const next = requested ?? 'create';
  return known !== undefined &&
    sessionPrSourceAuthority(known) > sessionPrSourceAuthority(next)
    ? known
    : next;
}

type SessionPrWriteEntry = { prs?: SessionPrInfo[] };
type SessionPrWriteState = {
  hasWrite: boolean;
  unboundKeys: Set<string>;
};

const sessionPrWriteStates = new WeakMap<object, SessionPrWriteState>();

/**
 * Records a live metadata PR write or its persistence confirmation. Unbinds
 * keep URL-qualified identities so read-path reconciliation does not resurrect
 * a just-removed binding from the pre-write sidecar.
 */
export function recordSessionPrWrite(
  entry: SessionPrWriteEntry,
  mode: 'bind' | 'unbind' | 'persisted',
  pr?: { number: number; url: string },
): void {
  if (mode === 'persisted') {
    sessionPrWriteStates.delete(entry);
    return;
  }
  let state = sessionPrWriteStates.get(entry);
  if (!state) {
    state = { hasWrite: true, unboundKeys: new Set<string>() };
    sessionPrWriteStates.set(entry, state);
  }
  state.hasWrite = true;
  if (!pr) return;
  const key = prIdentityKey(pr);
  if (mode === 'unbind') {
    state.unboundKeys.add(key);
  } else {
    state.unboundKeys.delete(key);
  }
}

export function reconcileSessionPrList(
  entry: SessionPrWriteEntry | undefined,
  sidecarPrs: readonly SessionPrInfo[],
): void {
  if (!entry) return;
  const state = sessionPrWriteStates.get(entry);
  const next = mergeSessionPrsFromSidecar(
    entry.prs,
    filterUnboundSidecarPrs(entry, sidecarPrs).map(toSessionPrInfo),
    { preserveLiveOnly: state?.hasWrite === true },
  );
  entry.prs = next.length > 0 ? next : undefined;
}

function filterUnboundSidecarPrs(
  entry: SessionPrWriteEntry,
  sidecarPrs: readonly SessionPrInfo[],
): readonly SessionPrInfo[] {
  const unbound = sessionPrWriteStates.get(entry)?.unboundKeys;
  return unbound && unbound.size > 0
    ? sidecarPrs.filter((pr) => !unbound.has(prIdentityKey(pr)))
    : sidecarPrs;
}

export function seedSessionPrList(
  entry: SessionPrWriteEntry | undefined,
  prs: readonly SessionPrInfo[],
): void {
  if (!entry || (entry.prs && entry.prs.length > 0)) return;
  entry.prs = filterUnboundSidecarPrs(entry, prs)
    .map(toSessionPrInfo)
    .slice(-SESSION_PR_LIST_LIMIT);
}
