/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  canonicalPrUrlKey,
  clusterInboxEvents,
  dedupeInboxEvents,
  matchEventPrEvidence,
  type InboxPrEvidence,
  type InboxSessionEvidence,
} from './cluster.js';
import { mkEv, mkEvent } from './inbox-fixtures.test-helper.js';
import type { TriageEvent } from './triage.js';

type Row = [
  string,
  string,
  string,
  Partial<InboxSessionEvidence>?,
  Partial<InboxPrEvidence>?,
  number?,
];

function build(rows: Row[]) {
  const events: TriageEvent[] = [];
  const evidence = new Map<string, InboxSessionEvidence | undefined>();
  for (const [id, kind, sessionId, ev, pr, at] of rows) {
    const patch = at !== undefined ? { occurredAt: at } : {};
    events.push(mkEvent({ id, kind, sessionId, ...patch }));
    const prs = pr
      ? [{ eventId: id, version: 'v1', status: 'human' as const, ...pr }]
      : undefined;
    evidence.set(id, mkEv({ sessionId, ...ev, ...(prs ? { prs } : {}) }));
  }
  return { events, evidence };
}

describe('canonicalPrUrlKey', () => {
  const exp = 'https://github.com/qwenlm/qwen-code/pull/1234';
  it.each([
    'HTTPS://GitHub.COM/QwenLM/Qwen-Code/PULL/1234',
    'https://github.com/QwenLM/qwen-code/pull/1234///',
    '  https://github.com/QwenLM/qwen-code/pull/1234/files/?w=1#diff-1  ',
    'https://github.com/QwenLM/qwen-code/pull/1234/FILES',
    'https://github.com/QwenLM/qwen-code/pull/1234/commits/',
    'https://github.com/QwenLM/qwen-code/pull/1234.diff',
    'https://github.com/QwenLM/qwen-code/pull/1234.PATCH',
  ])('normalizes %s', (raw) => {
    expect(canonicalPrUrlKey(raw)).toBe(exp);
  });

  it('handles blank strings, scheme-less URLs, and long trailing slashes', () => {
    expect(canonicalPrUrlKey('   ')).toBe('');
    expect(canonicalPrUrlKey('GitHub.com/Org/Repo/pull/7/files/?a=1#b')).toBe(
      'github.com/org/repo/pull/7',
    );
    const t0 = Date.now();
    const u = `https://github.com/org/repo/pull/7${'/'.repeat(50_000)}`;
    expect(canonicalPrUrlKey(u)).toBe('https://github.com/org/repo/pull/7');
    expect(Date.now() - t0).toBeLessThan(200);
  });
});

describe('dedupeInboxEvents & matchEventPrEvidence', () => {
  it('keeps latest occurredAt and favors blockers on equal-timestamp ties', () => {
    const old = mkEvent({
      id: 'a',
      version: 'v1',
      kind: 'permission_requested',
      occurredAt: 10,
    });
    const cur = mkEvent({
      id: 'a',
      version: 'v2',
      kind: 'turn_completed',
      occurredAt: 20,
    });
    expect(dedupeInboxEvents([old, cur])).toEqual([cur]);

    const done = mkEvent({ id: 'b', kind: 'turn_completed', occurredAt: 10 });
    const ask = mkEvent({ id: 'b', kind: 'question_asked', occurredAt: 10 });
    expect(dedupeInboxEvents([done, ask])).toEqual([ask]);
    expect(dedupeInboxEvents([ask, done])).toEqual([ask]);
  });

  it('requires a unique (eventId, version) match in session PR evidence', () => {
    const ev = mkEvent({ id: 'e1', version: 'v2', kind: 'pr_attention' });
    const p1: InboxPrEvidence = {
      eventId: 'e1',
      version: 'v1',
      status: 'clear',
    };
    const p2: InboxPrEvidence = {
      eventId: 'e2',
      version: 'v2',
      status: 'clear',
    };
    const ok: InboxPrEvidence = {
      eventId: 'e1',
      version: 'v2',
      status: 'clear',
      number: 42,
    };
    expect(matchEventPrEvidence(ev, mkEv({ prs: [p1, p2] }))).toBeUndefined();
    expect(matchEventPrEvidence(ev, mkEv({ prs: [ok, ok] }))).toBeUndefined();
    expect(matchEventPrEvidence(ev, mkEv({ prs: [ok] }))).toEqual(ok);
  });
});

describe('clusterInboxEvents', () => {
  it('separates L0 clean-archive candidates only when merged, idle, unwatched, and without active worktree', () => {
    const c: Partial<InboxPrEvidence> = { status: 'clear', signal: 'merged' };
    const h: Partial<InboxPrEvidence> = { status: 'human', signal: 'merged' };
    const k = 'pr_merged_cleanup';
    const wt = (r: boolean) => ({ hasWorktree: true, worktreeRemoved: r });
    const { events, evidence } = build([
      ['clean-no-wt', k, 's1', { hasWorktree: false }, c],
      ['clean-removed-wt', k, 's2', wt(true), c],
      ['clean-status-only', k, 's3', {}, { status: 'clear' }],
      ['active-wt', k, 's4', wt(false), c],
      ['watching-merged', k, 's5', { watching: true }, c],
      ['unknown-watch-merged', k, 's9', { watching: undefined }, c],
      ['busy-merged', k, 's6', { state: 'busy' }, c],
      ['human-pr-merged', k, 's7', { state: 'busy' }, h],
      ['mismatched', k, 's8', { sessionId: 'wrong-session' }, c],
    ]);

    const res = clusterInboxEvents(events, evidence);
    expect(res.autoCleanEvents.map((e) => e.id)).toEqual([
      'clean-no-wt',
      'clean-removed-wt',
      'clean-status-only',
    ]);
    expect(res.suppressedEvents.map((e) => e.id)).toEqual([
      'watching-merged',
      'busy-merged',
    ]);
    expect(res.modelCandidates.map((e) => e.id).sort()).toEqual([
      'active-wt',
      'human-pr-merged',
      'mismatched',
      'unknown-watch-merged',
    ]);
    expect(res.stats).toEqual({
      totalEvents: 9,
      clusteredCount: 0,
      autoCleanCandidates: 3,
      suppressedActiveCount: 2,
    });
  });

  it('suppresses busy/waiting/watching and review/verify observer PRs while never suppressing blockers', () => {
    const p = 'pr_attention';
    const bw = { state: 'busy' as const, watching: true };
    const ww = { state: 'waiting' as const, watching: true };
    const fail: Partial<InboxPrEvidence> = {
      role: 'create',
      signal: 'failingCi',
    };
    const rev: Partial<InboxPrEvidence> = {
      role: 'review',
      signal: 'changesRequested',
    };
    const ver: Partial<InboxPrEvidence> = {
      role: 'verify',
      signal: 'failingCi',
    };
    const ready: Partial<InboxPrEvidence> = {
      role: 'create',
      signal: 'mergeReady',
    };
    const { events, evidence } = build([
      ['busy-turn', 'turn_completed', 's1', { state: 'busy' }],
      ['waiting-turn', 'turn_errored', 's2', { state: 'waiting' }],
      ['watching-pr', p, 's3', { watching: true }, fail],
      ['review-pr', p, 's4', {}, rev],
      ['verify-pr', p, 's5', {}, ver],
      ['perm', 'permission_requested', 's6', bw],
      ['question', 'question_asked', 's7', ww],
      ['merge-ready', 'pr_ready_to_merge', 's8', bw, ready],
      ['missing-pr', p, 's9', { state: 'busy' }],
    ]);

    const res = clusterInboxEvents(events, evidence);
    expect(res.suppressedEvents.map((e) => e.id)).toEqual([
      'busy-turn',
      'waiting-turn',
      'watching-pr',
      'review-pr',
      'verify-pr',
    ]);
    expect(res.modelCandidates.map((e) => e.id)).toEqual([
      'perm',
      'question',
      'merge-ready',
      'missing-pr',
    ]);
    expect(res.stats.suppressedActiveCount).toBe(5);
  });

  it('clusters duplicate PR URL bindings across sessions and keeps the highest-priority representative', () => {
    const uA = 'https://github.com/QwenLM/qwen-code/pull/99';
    const uB = 'HTTPS://GitHub.COM/QwenLM/Qwen-Code/PULL/99/files/';
    const uC = 'https://github.com/qwenlm/qwen-code/pull/99.diff';
    const wt = { hasWorktree: true, worktreeRemoved: false };
    const prA: Partial<InboxPrEvidence> = {
      url: uA,
      role: 'create',
      signal: 'failingCi',
    };
    const prB: Partial<InboxPrEvidence> = {
      url: uB,
      role: 'other',
      signal: 'conflict',
    };
    const prC: Partial<InboxPrEvidence> = {
      url: uC,
      role: 'review',
      status: 'clear',
      signal: 'merged',
    };
    const { events, evidence } = build([
      ['owner-other', 'pr_attention', 's2', {}, prB, 200],
      ['observer-wt', 'pr_merged_cleanup', 's3', wt, prC, 300],
      ['owner-create', 'pr_attention', 's1', {}, prA, 100],
    ]);

    const res = clusterInboxEvents(events, evidence);
    const canonical = 'https://github.com/qwenlm/qwen-code/pull/99';
    expect(res.clusters).toEqual([
      {
        clusterId: createHash('sha256').update(canonical).digest('hex'),
        canonicalUrl: canonical,
        representativeEventId: 'owner-create',
        ownerEventIds: ['owner-create', 'owner-other'],
        observerEventIds: ['observer-wt'],
        memberEventIds: ['owner-create', 'owner-other', 'observer-wt'],
        duplicateEventIds: ['owner-other', 'observer-wt'],
      },
    ]);
    expect(res.modelCandidates.map((e) => e.id)).toEqual(['owner-create']);
    expect(res.clusteredDuplicates.map((e) => e.id)).toEqual([
      'owner-other',
      'observer-wt',
    ]);
    expect(res.stats).toEqual({
      totalEvents: 3,
      clusteredCount: 2,
      autoCleanCandidates: 0,
      suppressedActiveCount: 0,
    });
  });

  it('never collapses interaction blockers into PR clusters even if PR URLs match', () => {
    const url = 'https://github.com/org/repo/pull/5';
    const { events, evidence } = build([
      ['perm-1', 'permission_requested', 's1', {}, { url }],
      ['perm-2', 'permission_requested', 's2', {}, { url }],
    ]);
    const res = clusterInboxEvents(events, evidence);
    expect(res.clusters).toEqual([]);
    expect(res.modelCandidates.map((e) => e.id)).toEqual(['perm-1', 'perm-2']);
    expect(res.stats.clusteredCount).toBe(0);
  });
});
