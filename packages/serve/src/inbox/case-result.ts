/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { InboxCase } from './case-store.js';
import {
  canonicalPrUrlKey,
  effectiveWatching,
  isHardBlockerEvent,
} from './cluster.js';
import { currentPr, type InboxFact } from './policy.js';

export interface InboxPrSnapshot {
  workspaceId: string;
  repository: string;
  number: number;
  head: string;
  checksHead: string;
  checks: 'passed' | 'failed' | 'pending';
  conflict: boolean;
  behind: boolean;
  changesRequested: boolean;
  threads: ReadonlyArray<{ id: string; resolved: boolean }>;
  complete: boolean;
  /** Versions covered by the refresh, including events arriving mid-turn. */
  coveredRefs: InboxCase['eventRefs'];
  facts: readonly InboxFact[];
  /** Independently confirmed closed PR snapshot awaiting manual settlement. */
  closed?: true;
}

export function verifiedReviewReadyAllowed(c: InboxCase, verified: boolean) {
  if (!verified) return false;
  return (
    c.state === 'pending' ||
    c.state === 'analyzing' ||
    ((c.state === 'ready' || c.state === 'dispatching') &&
      (c.decision?.action === 'archive_session' ||
        c.decision?.action === 'complete_case'))
  );
}

export function inspectCaseResult(
  c: InboxCase,
  snapshot: InboxPrSnapshot,
  targets: readonly string[],
  options?: { allowReady?: boolean },
) {
  const {
    workspaceId,
    number,
    head,
    checksHead,
    checks,
    conflict,
    changesRequested,
    threads,
    facts,
  } = snapshot;
  const repository = snapshot.repository.toLowerCase();
  if (
    typeof snapshot.behind !== 'boolean' ||
    snapshot.complete !== true ||
    snapshot.coveredRefs.length !== c.eventRefs.length ||
    !c.eventRefs.every((r) =>
      snapshot.coveredRefs.some(
        (item) => item.id === r.id && item.version === r.version,
      ),
    ) ||
    workspaceId !== c.workspaceId ||
    JSON.stringify([workspaceId, 'pr', repository, number]) !==
      c.correlationKey ||
    !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head) ||
    checksHead !== head ||
    !['passed', 'failed', 'pending'].includes(checks) ||
    typeof conflict !== 'boolean' ||
    typeof changesRequested !== 'boolean' ||
    threads.some((t) => !t.id || typeof t.resolved !== 'boolean') ||
    new Set(threads.map((t) => t.id)).size !== threads.length ||
    targets.some((id) => !threads.some((t) => t.id === id))
  )
    return;
  const pr = { url: `https://${repository}/pull/${number}`, number };
  const unresolved = threads
    .filter((t) => !t.resolved)
    .map((t) => t.id)
    .sort();
  const signals = [
    ...(checks === 'failed' ? ['failingCi'] : []),
    ...(conflict ? ['conflict'] : []),
    ...(snapshot.behind ? ['behind'] : []),
    ...(changesRequested ? ['changesRequested'] : []),
    ...(unresolved.length ? ['unresolvedThreads'] : []),
  ];
  const current =
    facts.length === c.eventRefs.length &&
    c.eventRefs.every((ref) => {
      const matches = facts.filter(
        (f) => f.event.id === ref.id && f.event.version === ref.version,
      );
      if (matches.length !== 1) return false;
      const fact = matches[0]!;
      const { event, evidence } = fact;
      const p = currentPr(fact);
      const trackingReady =
        event.kind === 'pr_ready_to_merge' &&
        (['running', 'verifying'].includes(c.state) ||
          options?.allowReady === true);
      const trackingMerged =
        event.kind === 'pr_merged_cleanup' &&
        ['running', 'verifying'].includes(c.state);
      const trackingEvent = trackingReady || trackingMerged;
      return (
        event.workspaceId === workspaceId &&
        p?.number === number &&
        p.role === 'create' &&
        canonicalPrUrlKey(p.url ?? '') === pr.url &&
        (!isHardBlockerEvent(event, evidence, p) || trackingEvent) &&
        evidence?.state === 'idle' &&
        effectiveWatching(event, evidence, p) === false &&
        (event.kind === 'pr_attention' ||
          event.kind === 'pr_merged_cleanup' ||
          trackingReady)
      );
    });
  const actionable =
    current &&
    !snapshot.behind &&
    signals.length > 0 &&
    facts.every(
      (f) =>
        f.event.kind === 'pr_attention' &&
        signals.includes(currentPr(f)?.signal ?? ''),
    );
  return {
    pr,
    current,
    actionable,
    evidence: { head, threads: unresolved, signals },
    passed: current && checks === 'passed' && !signals.length,
    pending: checks === 'pending',
  };
}
