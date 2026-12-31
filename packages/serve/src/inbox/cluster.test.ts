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
  it('keeps latest occurredAt, favors blockers on ties, and requires unique (eventId, version) PR match', () => {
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
    const done = mkEvent({ id: 'b', kind: 'turn_completed', occurredAt: 10 });
    const ask = mkEvent({ id: 'b', kind: 'question_asked', occurredAt: 10 });
    expect([
      dedupeInboxEvents([old, cur]),
      dedupeInboxEvents([done, ask]),
      dedupeInboxEvents([ask, done]),
    ]).toEqual([[cur], [ask], [ask]]);
    const ev = mkEvent({ id: 'e1', version: 'v2', kind: 'pr_attention' });
    const p = (
      eventId: string,
      version: string,
      number?: number,
    ): InboxPrEvidence => ({
      eventId,
      version,
      status: 'clear',
      ...(number !== undefined ? { number } : {}),
    });
    const ok = p('e1', 'v2', 42);
    expect([
      matchEventPrEvidence(ev, mkEv({ prs: [p('e1', 'v1'), p('e2', 'v2')] })),
      matchEventPrEvidence(ev, mkEv({ prs: [ok, ok] })),
      matchEventPrEvidence(ev, mkEv({ prs: [ok] })),
    ]).toEqual([undefined, undefined, ok]);
  });
});
const ids = (xs: readonly TriageEvent[]) => xs.map((e) => e.id);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const prOf = (
  role: InboxPrEvidence['role'],
  signal: InboxPrEvidence['signal'],
  x?: Partial<InboxPrEvidence>,
): Partial<InboxPrEvidence> => ({ role, signal, ...x });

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
    const r = clusterInboxEvents(events, evidence);
    eq(ids(r.autoCleanEvents), [
      'clean-no-wt',
      'clean-removed-wt',
      'clean-status-only',
    ]);
    eq(ids(r.suppressedEvents), ['watching-merged', 'busy-merged']);
    eq(ids(r.modelCandidates).sort(), [
      'active-wt',
      'human-pr-merged',
      'mismatched',
      'unknown-watch-merged',
    ]);
    eq(r.stats, {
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
    const { events, evidence } = build([
      ['busy-turn', 'turn_completed', 's1', { state: 'busy' }],
      ['waiting-turn', 'turn_errored', 's2', { state: 'waiting' }],
      ['watching-pr', p, 's3', { watching: true }, prOf('create', 'failingCi')],
      ['review-pr', p, 's4', {}, prOf('review', 'changesRequested')],
      ['verify-pr', p, 's5', {}, prOf('verify', 'failingCi')],
      ['perm', 'permission_requested', 's6', bw],
      ['question', 'question_asked', 's7', ww],
      [
        'merge-ready',
        'pr_ready_to_merge',
        's8',
        bw,
        prOf('create', 'mergeReady'),
      ],
      ['missing-pr', p, 's9', { state: 'busy' }],
    ]);
    const r = clusterInboxEvents(events, evidence);
    eq(ids(r.suppressedEvents), [
      'busy-turn',
      'waiting-turn',
      'watching-pr',
      'review-pr',
      'verify-pr',
    ]);
    eq(ids(r.modelCandidates), [
      'perm',
      'question',
      'merge-ready',
      'missing-pr',
    ]);
    eq(r.stats.suppressedActiveCount, 5);
  });

  it('clusters duplicate PR URL bindings across sessions and keeps the highest-priority representative', () => {
    const can = 'https://github.com/qwenlm/qwen-code/pull/99';
    const wt = { hasWorktree: true, worktreeRemoved: false };
    const prA = prOf('create', 'failingCi', {
      url: 'https://github.com/QwenLM/qwen-code/pull/99',
    });
    const prB = prOf('other', 'conflict', {
      url: 'HTTPS://GitHub.COM/QwenLM/Qwen-Code/PULL/99/files/',
    });
    const prC = prOf('review', 'merged', {
      url: `${can}.diff`,
      status: 'clear',
    });
    const { events, evidence } = build([
      ['owner-other', 'pr_attention', 's2', {}, prB, 200],
      ['observer-wt', 'pr_merged_cleanup', 's3', wt, prC, 300],
      ['owner-create', 'pr_attention', 's1', {}, prA, 100],
    ]);
    const r = clusterInboxEvents(events, evidence);
    eq(r.clusters, [
      {
        clusterId: createHash('sha256').update(can).digest('hex'),
        canonicalUrl: can,
        representativeEventId: 'owner-create',
        ownerEventIds: ['owner-create', 'owner-other'],
        observerEventIds: ['observer-wt'],
        memberEventIds: ['owner-create', 'owner-other', 'observer-wt'],
        duplicateEventIds: ['owner-other', 'observer-wt'],
      },
    ]);
    eq(ids(r.modelCandidates), ['owner-create']);
    eq(ids(r.clusteredDuplicates), ['owner-other', 'observer-wt']);
    eq(r.stats, {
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
    const r = clusterInboxEvents(events, evidence);
    eq(
      [r.clusters, ids(r.modelCandidates), r.stats.clusteredCount],
      [[], ['perm-1', 'perm-2'], 0],
    );
  });

  it('guards open PRs on merged sessions, honors PR-level watch, and prioritizes evidenced events over missing evidence', () => {
    const c: Partial<InboxPrEvidence> = { signal: 'merged', status: 'clear' };
    const f = (watching: boolean) => prOf('create', 'failingCi', { watching });
    const { events, evidence } = build([
      ['open-flag', 'pr_merged_cleanup', 's1', { hasOpenPr: true }, c],
      ['unwatched-pr', 'pr_attention', 's2', { watching: true }, f(false)],
      ['watched-pr', 'pr_attention', 's2', { watching: true }, f(true)],
      ['done-ev', 'sub_session_completed', 's3', {}],
    ]);
    events.push(
      mkEvent({ id: 'no-ev', kind: 'pr_attention', occurredAt: 999 }),
      mkEvent({ id: 'unk-ev', kind: 'future_kind', occurredAt: 999 }),
    );
    const r = clusterInboxEvents(events, evidence);
    eq(r.autoCleanEvents, []);
    eq(ids(r.suppressedEvents), ['open-flag', 'watched-pr']);
    eq(
      r.suppressionReasonByEventId.get('open-flag'),
      'Session has open pull request',
    );
    eq(ids(r.modelCandidates), ['unwatched-pr', 'done-ev', 'no-ev', 'unk-ev']);
  });

  it('excludes operator GitHub PR task events from Inbox Agent model triage', () => {
    const events = [
      mkEvent({ id: 'push', kind: 'pr_push', workspaceId: 'w' }),
      mkEvent({ id: 'closed', kind: 'pr_closed', workspaceId: 'w' }),
      mkEvent({ id: 'reopened', kind: 'pr_reopened', workspaceId: 'w' }),
      mkEvent({
        id: 'turn',
        kind: 'turn_completed',
        workspaceId: 'w',
        sessionId: 's',
      }),
    ];
    const r = clusterInboxEvents(events, new Map());
    eq(ids(r.modelCandidates), ['turn']);
    eq(r.autoCleanEvents, []);
    eq(r.suppressedEvents, []);
    eq(r.stats.totalEvents, 4);
  });
});
