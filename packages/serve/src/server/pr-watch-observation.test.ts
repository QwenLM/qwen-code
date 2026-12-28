/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseGhPrView,
  type FetchGitHubPullRequestViewResult,
  type GitHubPullRequestView,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  scanWorkspaceBindings,
  type SessionPrBindingSummary,
} from '../routes/session-pr-bindings.js';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  detectPrTransitions,
  normalizeWatchHost,
  observeWorkspacePrBindings,
  prWatchIdentityFromUrl,
  runPrWatchObservationTick,
  summarizePrWatchCommentSignal,
  PR_WATCH_RATE_LIMIT_BACKOFF_MS,
  PR_WATCH_TERMINAL_BACKOFF_MS,
  PR_WATCH_TRANSIENT_BACKOFF_BASE_MS,
  PR_WATCH_TRANSIENT_BACKOFF_MAX_MS,
  PR_WATCH_VIEW_CAP,
  type PrWatchObservation,
  type PrWatchObservationDeps,
  type PrWatchViewFailureStreak,
} from './pr-watch-observation.js';
import {
  PR_WATCH_CI_FIRED_CAP,
  PR_WATCH_PENDING_CAP,
  prWatchFilePath,
  prWatchOwnerPath,
  readPrWatchState,
  prWatchFileKey,
  writePrWatchState,
  type PrWatchIdentity,
  type PrWatchState,
} from './pr-watch-store.js';

vi.mock('../routes/session-pr-bindings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../routes/session-pr-bindings.js')>();
  return { ...actual, scanWorkspaceBindings: vi.fn(async () => false) };
});

const identity: PrWatchIdentity = {
  host: 'github.com',
  repo: 'owner/repo',
  number: 42,
};

function obs(overrides: Partial<PrWatchObservation> = {}): PrWatchObservation {
  return {
    state: 'open',
    headSha: 'a'.repeat(40),
    checks: 'passing',
    ...overrides,
  };
}

const T0 = '2026-11-08T00:00:00.000Z';
const T1 = '2026-11-08T00:05:00.000Z';
const T2 = '2026-11-08T00:10:00.000Z';
const T3 = '2026-11-08T00:15:00.000Z';

function types(transitions: Array<{ type: string }>): string[] {
  return transitions.map((t) => t.type);
}

describe('pending check snapshots', () => {
  const previous: PrWatchState = {
    pr: identity,
    observedAt: T0,
    headSha: 'a'.repeat(40),
    checks: 'pending',
    pendingChecks: ['CI / queued'],
    pendingChecksTotal: 3,
  };

  it('keeps persisted Strict proof scoped to its original HEAD on refresh', () => {
    const audit = {
      phase: 'clean' as const,
      strict: true,
      auditedHeadSha: previous.headSha,
      openEndedCleanRounds: 2,
      totalRounds: 4,
      realEnv: { status: 'passed' as const, evidence: 'HTTP 200' },
    };
    const next = detectPrTransitions(
      identity,
      { ...previous, audit },
      obs({ headSha: 'b'.repeat(40) }),
      T1,
    );
    expect(next.state.audit).toEqual(audit);
    expect(next.state.headSha).not.toBe(audit.auditedHeadSha);
  });

  it('clears pending fields only for an authoritative non-pending observation', () => {
    const cleared = detectPrTransitions(
      identity,
      previous,
      obs({ checks: 'none', pendingChecks: [] }),
      T1,
    );
    expect(cleared.state.pendingChecks).toBeUndefined();
    expect(cleared.state.pendingChecksTotal).toBeUndefined();

    const unnamedPending = detectPrTransitions(
      identity,
      previous,
      obs({ checks: 'pending', pendingChecks: [], pendingChecksTotal: 3 }),
      T1,
    );
    expect(unnamedPending.state.pendingChecks).toBeUndefined();
    expect(unnamedPending.state.pendingChecksTotal).toBe(3);
  });
});

describe('detectPrTransitions language', () => {
  const previous: PrWatchState = {
    pr: identity,
    observedAt: T0,
    state: 'open',
    headSha: 'a'.repeat(40),
    checks: 'passing',
    mergeable: 'mergeable',
    ciFired: [],
    pending: [],
    delivered: [],
  };
  const firing = obs({
    headSha: 'b'.repeat(40),
    checks: 'failing',
    mergeable: 'conflicting',
    failingChecks: ['build', 'test'],
  });

  it('renders each summary in zh and leaves en byte-identical', () => {
    const absent = detectPrTransitions(identity, previous, firing, T0);
    const en = detectPrTransitions(
      identity,
      previous,
      firing,
      T0,
      undefined,
      'en',
    );
    const zh = detectPrTransitions(
      identity,
      previous,
      firing,
      T0,
      undefined,
      'zh',
    );
    expect(absent.transitions.map((t) => t.summary)).toEqual(
      en.transitions.map((t) => t.summary),
    );
    expect(en.transitions.map((t) => t.summary)).toEqual([
      `head changed ${'a'.repeat(40)} → ${'b'.repeat(40)}`,
      'CI failing: build, test',
      'merge conflict detected',
    ]);
    expect(zh.transitions.map((t) => t.summary)).toEqual([
      `head 变更 ${'a'.repeat(40)} → ${'b'.repeat(40)}`,
      'CI 失败：build, test',
      '检测到合并冲突',
    ]);
  });

  it('keeps every transition key language-independent', () => {
    const en = detectPrTransitions(
      identity,
      previous,
      firing,
      T0,
      undefined,
      'en',
    );
    const zh = detectPrTransitions(
      identity,
      previous,
      firing,
      T0,
      undefined,
      'zh',
    );
    expect(zh.transitions.map((t) => t.key)).toEqual(
      en.transitions.map((t) => t.key),
    );
    // Everything except the localized prose must be identical: the stored
    // summary is the only field the language is allowed to change.
    const strip = (state: PrWatchState) => ({
      ...state,
      pending: (state.pending ?? []).map(
        ({ summary: _summary, ...rest }) => rest,
      ),
    });
    expect(strip(zh.state)).toEqual(strip(en.state));
  });

  it('renders the bare CI summary per language when no check names are known', () => {
    const noNames = obs({
      headSha: 'b'.repeat(40),
      checks: 'failing',
      mergeable: 'mergeable',
    });
    const en = detectPrTransitions(
      identity,
      previous,
      noNames,
      T0,
      undefined,
      'en',
    );
    const zh = detectPrTransitions(
      identity,
      previous,
      noNames,
      T0,
      undefined,
      'zh',
    );
    expect(en.transitions.map((t) => t.summary)).toContain('CI failing');
    expect(zh.transitions.map((t) => t.summary)).toContain('CI 失败');
  });

  it('localizes the state_change prose and keeps the token bytes', () => {
    const merged = obs({ state: 'merged', headSha: 'a'.repeat(40) });
    const closed = obs({ state: 'closed', headSha: 'a'.repeat(40) });
    const enM = detectPrTransitions(
      identity,
      previous,
      merged,
      T0,
      undefined,
      'en',
    );
    const zhM = detectPrTransitions(
      identity,
      previous,
      merged,
      T0,
      undefined,
      'zh',
    );
    const enC = detectPrTransitions(
      identity,
      previous,
      closed,
      T0,
      undefined,
      'en',
    );
    const zhC = detectPrTransitions(
      identity,
      previous,
      closed,
      T0,
      undefined,
      'zh',
    );
    expect(enM.transitions.map((t) => t.summary)).toEqual(['PR merged']);
    expect(zhM.transitions.map((t) => t.summary)).toEqual(['PR 已合并']);
    expect(enC.transitions.map((t) => t.summary)).toEqual(['PR closed']);
    expect(zhC.transitions.map((t) => t.summary)).toEqual(['PR 已关闭']);
    // The key still uses the raw state pair, never the localized prose.
    expect(zhM.transitions.map((t) => t.key)).toEqual(
      enM.transitions.map((t) => t.key),
    );
  });

  it('does not claim the head advanced when it moved back', () => {
    // head_change fires on any inequality, including a force-push rewind.
    const rewound = obs({ headSha: 'a'.repeat(40) });
    const ahead = { ...previous, headSha: 'b'.repeat(40) };
    const zh = detectPrTransitions(
      identity,
      ahead,
      rewound,
      T0,
      undefined,
      'zh',
    );
    const summary = zh.transitions.find(
      (t) => t.type === 'head_change',
    )?.summary;
    expect(summary).toContain('head 变更');
    expect(summary).not.toContain('前进');
  });
});

describe('detectPrTransitions', () => {
  it('initialises a first observation silently even when failing and conflicting', () => {
    const { state, transitions } = detectPrTransitions(
      identity,
      undefined,
      obs({ checks: 'failing', mergeable: 'conflicting', title: 'First' }),
      T0,
    );
    expect(transitions).toEqual([]);
    expect(state.headSha).toBe('a'.repeat(40));
    expect(state.checks).toBe('failing');
    expect(state.mergeable).toBe('conflicting');
    expect(state.title).toBe('First');
    expect(state.observedAt).toBe(T0);
    expect(state.pending).toBeUndefined();
    expect(state.ciFired).toBeUndefined();
  });

  it('fills a slim-only file silently on its first full view', () => {
    const slim: PrWatchState = {
      pr: identity,
      state: 'open',
      observedAt: T0,
    };
    const { state, transitions } = detectPrTransitions(
      identity,
      slim,
      obs({ checks: 'failing', mergeable: 'conflicting' }),
      T1,
    );
    expect(transitions).toEqual([]);
    expect(state.headSha).toBe('a'.repeat(40));
    expect(state.checks).toBe('failing');
    expect(state.mergeable).toBe('conflicting');
  });

  it('fires head_change when the head differs', () => {
    const first = detectPrTransitions(identity, undefined, obs(), T0);
    const next = detectPrTransitions(
      identity,
      first.state,
      obs({ headSha: 'b'.repeat(40) }),
      T1,
    );
    expect(types(next.transitions)).toEqual(['head_change', 'checks_passed']);
    expect(next.transitions[0].key).toContain('head_change');
    expect(next.transitions[0].summary).toContain('b'.repeat(40));
  });

  it('does not fire head_change when the head is unchanged', () => {
    const first = detectPrTransitions(identity, undefined, obs(), T0);
    const next = detectPrTransitions(identity, first.state, obs(), T1);
    expect(next.transitions).toEqual([]);
  });

  it('records every type when no subscription is given', () => {
    const first = detectPrTransitions(identity, undefined, obs(), T0);
    const next = detectPrTransitions(
      identity,
      first.state,
      obs({ headSha: 'b'.repeat(40), checks: 'failing' }),
      T1,
    );
    expect(types(next.transitions)).toEqual(['head_change', 'ci_failure']);
  });

  it('drops an unsubscribed type from both the transitions and pending', () => {
    const first = detectPrTransitions(identity, undefined, obs(), T0);
    const next = detectPrTransitions(
      identity,
      first.state,
      obs({ headSha: 'b'.repeat(40), checks: 'failing' }),
      T1,
      new Set(['ci_failure']),
    );
    expect(types(next.transitions)).toEqual(['ci_failure']);
    expect((next.state.pending ?? []).map((entry) => entry.type)).toEqual([
      'ci_failure',
    ]);
  });

  it('keeps only the subscribed type when several fire at once', () => {
    const first = detectPrTransitions(identity, undefined, obs(), T0);
    const next = detectPrTransitions(
      identity,
      first.state,
      obs({
        headSha: 'b'.repeat(40),
        checks: 'failing',
        mergeable: 'conflicting',
        state: 'closed',
      }),
      T1,
      new Set(['state_change']),
    );
    expect(types(next.transitions)).toEqual(['state_change']);
  });

  it('still records ciFired for an unsubscribed ci_failure', () => {
    // Subscribing later must not fire retroactively for a head that was
    // already failing: the bookkeeping is deliberately not filtered, the
    // same rule that makes a first observation initialise silently.
    const headA = 'a'.repeat(40);
    const s0 = detectPrTransitions(identity, undefined, obs(), T0);
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ headSha: headA, checks: 'failing' }),
      T1,
      new Set(['head_change']),
    );
    expect(s1.transitions).toEqual([]);
    expect(s1.state.ciFired).toEqual([headA]);

    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ headSha: headA, checks: 'failing' }),
      T2,
      new Set(['head_change', 'ci_failure']),
    );
    expect(s2.transitions).toEqual([]);
  });

  it('fires ci_failure once per head across a force-push revisit', () => {
    const headA = 'a'.repeat(40);
    const headB = 'b'.repeat(40);
    // Baseline A as passing so its first failure fires and enters ciFired.
    const s0 = detectPrTransitions(
      identity,
      undefined,
      obs({ headSha: headA }),
      T0,
    );
    expect(s0.transitions).toEqual([]);
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ headSha: headA, checks: 'failing' }),
      T1,
    );
    expect(types(s1.transitions)).toEqual(['ci_failure']);
    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ headSha: headB, checks: 'failing' }),
      T2,
    );
    expect(types(s2.transitions)).toEqual(['head_change', 'ci_failure']);
    const s3 = detectPrTransitions(
      identity,
      s2.state,
      obs({ headSha: headA, checks: 'failing' }),
      T3,
    );
    // Back to A: head_change fires, ci_failure does not (A is in ciFired).
    // ci_failure fired twice total (A at s1, B at s2), not three times.
    expect(types(s3.transitions)).toEqual(['head_change']);
    expect(s3.state.ciFired).toEqual([headA, headB]);
  });

  it('does not fire ci_failure again while the same head keeps failing', () => {
    const headA = 'a'.repeat(40);
    const s0 = detectPrTransitions(
      identity,
      undefined,
      obs({ headSha: headA }),
      T0,
    );
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ headSha: headA, checks: 'failing' }),
      T1,
    );
    expect(types(s1.transitions)).toEqual(['ci_failure']);
    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ headSha: headA, checks: 'failing' }),
      T2,
    );
    expect(s2.transitions).toEqual([]);
  });

  it('fires nothing when a PR is already failing at its first two observations', () => {
    const headA = 'a'.repeat(40);
    const s0 = detectPrTransitions(
      identity,
      undefined,
      obs({ headSha: headA, checks: 'failing' }),
      T0,
    );
    expect(s0.transitions).toEqual([]);
    // The next sweep still failing on the same head is not a new edge, even
    // though the silent first observation never put the head in ciFired.
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ headSha: headA, checks: 'failing' }),
      T1,
    );
    expect(s1.transitions).toEqual([]);
    expect(s1.state.ciFired).toBeUndefined();
  });

  it('does not re-fire ci_failure after recovery while the head stays in history', () => {
    const headA = 'a'.repeat(40);
    const s0 = detectPrTransitions(
      identity,
      undefined,
      obs({ headSha: headA }),
      T0,
    );
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ headSha: headA, checks: 'failing' }),
      T1,
    );
    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ headSha: headA, checks: 'passing' }),
      T2,
    );
    expect(types(s2.transitions)).toEqual(['checks_passed']);
    const s3 = detectPrTransitions(
      identity,
      s2.state,
      obs({ headSha: headA, checks: 'failing' }),
      T3,
    );
    // Still once per head: A is in ciFired, so no second ci_failure.
    expect(s3.transitions).toEqual([]);
  });

  it('names up to five failing checks in the ci_failure summary', () => {
    const s0 = detectPrTransitions(identity, undefined, obs(), T0);
    const names = [
      'w1 / j1',
      'w2 / j2',
      'w3 / j3',
      'w4 / j4',
      'w5 / j5',
      'w6 / j6',
    ];
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ checks: 'failing', failingChecks: names }),
      T1,
    );
    const failure = s1.transitions.find((t) => t.type === 'ci_failure');
    expect(failure?.summary).toBe(
      'CI failing: w1 / j1, w2 / j2, w3 / j3, w4 / j4, w5 / j5',
    );
  });

  it('edge-triggers merge_conflict (conflicting → mergeable → conflicting fires twice)', () => {
    const s0 = detectPrTransitions(identity, undefined, obs(), T0);
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ mergeable: 'conflicting' }),
      T1,
    );
    expect(types(s1.transitions)).toEqual(['merge_conflict']);
    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ mergeable: 'mergeable' }),
      T2,
    );
    expect(s2.transitions).toEqual([]);
    const s3 = detectPrTransitions(
      identity,
      s2.state,
      obs({ mergeable: 'conflicting' }),
      T3,
    );
    expect(types(s3.transitions)).toEqual(['merge_conflict']);
  });

  it('does not re-fire merge_conflict while the PR stays conflicting', () => {
    const s0 = detectPrTransitions(
      identity,
      undefined,
      obs({ mergeable: 'mergeable' }),
      T0,
    );
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ mergeable: 'conflicting' }),
      T1,
    );
    expect(types(s1.transitions)).toEqual(['merge_conflict']);
    // Edge-triggered, not level-triggered: a second consecutive conflicting
    // observation must not append another merge_conflict (or a PR that stays
    // conflicting would prompt every tick until the pending cap evicts).
    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ mergeable: 'conflicting' }),
      T2,
    );
    expect(s2.transitions).toEqual([]);
  });

  it('fires a first conflicting after UNKNOWN views', () => {
    const s0 = detectPrTransitions(identity, undefined, obs(), T0);
    // mergeable UNKNOWN (absent) — stored stays undefined.
    const s1 = detectPrTransitions(identity, s0.state, obs(), T1);
    expect(s1.state.mergeable).toBeUndefined();
    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ mergeable: 'conflicting' }),
      T2,
    );
    expect(types(s2.transitions)).toEqual(['merge_conflict']);
  });

  it('preserves the stored mergeable on UNKNOWN and emits nothing', () => {
    const s0 = detectPrTransitions(identity, undefined, obs(), T0);
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ mergeable: 'conflicting' }),
      T1,
    );
    const s2 = detectPrTransitions(identity, s1.state, obs(), T2);
    expect(s2.transitions).toEqual([]);
    expect(s2.state.mergeable).toBe('conflicting');
  });

  it('fires state_change leaving open and again after a reopen', () => {
    const s0 = detectPrTransitions(identity, undefined, obs(), T0);
    const s1 = detectPrTransitions(
      identity,
      s0.state,
      obs({ state: 'closed' }),
      T1,
    );
    expect(types(s1.transitions)).toEqual(['state_change']);
    expect(s1.transitions[0].summary).toBe('PR closed');
    const s2 = detectPrTransitions(
      identity,
      s1.state,
      obs({ state: 'open' }),
      T2,
    );
    // Reopen returns to open: no state_change (it only fires leaving open).
    expect(s2.transitions).toEqual([]);
    const s3 = detectPrTransitions(
      identity,
      s2.state,
      obs({ state: 'merged' }),
      T3,
    );
    expect(types(s3.transitions)).toEqual(['state_change']);
    expect(s3.transitions[0].summary).toBe('PR merged');
  });

  it('hashes an over-length key deterministically', () => {
    const longIdentity: PrWatchIdentity = {
      host: 'github.com',
      repo: `${'o'.repeat(120)}/${'r'.repeat(120)}`,
      number: 42,
    };
    const s0 = detectPrTransitions(longIdentity, undefined, obs(), T0);
    const s1 = detectPrTransitions(
      longIdentity,
      s0.state,
      obs({ headSha: 'b'.repeat(40) }),
      T1,
    );
    const key = s1.transitions[0].key;
    expect(key).toMatch(/^pr-state:h:[0-9a-f]{40}$/);
    // Deterministic: same inputs reproduce the same key.
    const again = detectPrTransitions(
      longIdentity,
      s0.state,
      obs({ headSha: 'b'.repeat(40) }),
      T1,
    );
    expect(again.transitions[0].key).toBe(key);
  });

  it('reserves room for the role-group suffix at the key cap boundary', () => {
    // raw key length is 131 + repo.length for a head_change between two
    // 40-char heads at PR #42: repo 61 -> raw 192 (192 + ':untyped' = 200,
    // kept literal); repo 62 -> raw 193 (193 + 8 = 201 > 200, must hash).
    const headChangeKey = (repo: string): string => {
      const id: PrWatchIdentity = { host: 'github.com', repo, number: 42 };
      const s0 = detectPrTransitions(id, undefined, obs(), T0);
      const s1 = detectPrTransitions(
        id,
        s0.state,
        obs({ headSha: 'b'.repeat(40) }),
        T1,
      );
      return s1.transitions[0].key;
    };
    const atCap = headChangeKey(`${'o'.repeat(30)}/${'r'.repeat(30)}`);
    expect(atCap.startsWith('pr-state:')).toBe(true);
    expect(atCap.length + ':untyped'.length).toBeLessThanOrEqual(200);
    const overCap = headChangeKey(`${'o'.repeat(30)}/${'r'.repeat(31)}`);
    expect(overCap).toMatch(/^pr-state:h:[0-9a-f]{40}$/);
    expect(overCap.length + ':untyped'.length).toBeLessThanOrEqual(200);
  });

  it('keeps the newest ciFired heads at the cap', () => {
    let state = detectPrTransitions(identity, undefined, obs(), T0).state;
    for (let i = 0; i < PR_WATCH_CI_FIRED_CAP + 3; i += 1) {
      const head = `${i}`.padStart(40, '0');
      state = detectPrTransitions(
        identity,
        state,
        obs({ headSha: head, checks: 'failing' }),
        new Date(Date.parse(T0) + (i + 1) * 60_000).toISOString(),
      ).state;
    }
    expect(state.ciFired).toHaveLength(PR_WATCH_CI_FIRED_CAP);
    expect(state.ciFired?.[state.ciFired.length - 1]).toBe(
      `${PR_WATCH_CI_FIRED_CAP + 2}`.padStart(40, '0'),
    );
  });

  it('caps pending at the limit, dropping the oldest', () => {
    let state = detectPrTransitions(identity, undefined, obs(), T0).state;
    const total = PR_WATCH_PENDING_CAP + 4;
    const at = (i: number) =>
      new Date(Date.parse(T0) + i * 60_000).toISOString();
    // Each head change appends a pending transition; nothing drains here.
    for (let i = 0; i < total; i += 1) {
      state = detectPrTransitions(
        identity,
        state,
        obs({ headSha: `${i}`.padStart(40, '0') }),
        at(i + 1),
        new Set(['head_change']),
      ).state;
    }
    expect(state.pending).toHaveLength(PR_WATCH_PENDING_CAP);
    // Pin the direction, not just the length: the newest entries survive.
    // The oldest surviving transition is iteration (total - cap), stamped
    // total - cap + 1; the newest is the final iteration, stamped total. A
    // slice(0, cap) that keeps the oldest would pass the length assertion
    // but fail both endpoints.
    expect(state.pending?.[0]?.detectedAt).toBe(
      at(total - PR_WATCH_PENDING_CAP + 1),
    );
    expect(state.pending?.[PR_WATCH_PENDING_CAP - 1]?.detectedAt).toBe(
      at(total),
    );
  });

  it('preserves lastBoundAt and delivered across observations', () => {
    const previous: PrWatchState = {
      pr: identity,
      lastBoundAt: T0,
      observedAt: T0,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      delivered: ['pr-state:owner/repo#42:head_change:x:y'],
    };
    const { state } = detectPrTransitions(
      identity,
      previous,
      obs({ headSha: 'b'.repeat(40) }),
      T1,
    );
    expect(state.lastBoundAt).toBe(T0);
    expect(state.delivered).toEqual(previous.delivered);
  });

  it('filters CI noise and distinguishes known 0->1 from unknown->2', () => {
    const step = (
      p: PrWatchState | undefined,
      o: Partial<PrWatchObservation>,
      t: string,
    ) => detectPrTransitions(identity, p, obs(o), t);
    const s0 = step(undefined, {}, T0).state;
    const n1 = step(s0, { checks: 'failing', failingChecks: ['route'] }, T1);
    expect(n1.transitions).toEqual([]);
    expect(n1.state.ciFired).toBeUndefined();
    const n2 = step(
      n1.state,
      { checks: 'failing', failingChecks: ['route', 'CI / t'] },
      T2,
    );
    expect(types(n2.transitions)).toEqual(['ci_failure']);
    expect(n2.transitions[0]?.summary).toBe('CI failing: CI / t');
    const z = step(undefined, { unresolvedReviewThreads: 0 }, T0).state;
    const o = step(z, { unresolvedReviewThreads: 1 }, T1).state;
    const u = step(undefined, { unresolvedReviewThreads: 2 }, T1).state;
    expect(summarizePrWatchCommentSignal(z, o).zeroToPositiveTransition).toBe(
      true,
    );
    expect(
      summarizePrWatchCommentSignal(undefined, u).zeroToPositiveTransition,
    ).toBe(false);
  });
});

function prUrl(
  number: number,
  repo = 'owner/repo',
  host = 'github.com',
): string {
  return `https://${host}/${repo}/pull/${number}`;
}

function binding(
  number: number,
  state?: 'open' | 'merged' | 'closed',
  repo = 'owner/repo',
  host = 'github.com',
): SessionPrBindingSummary {
  return {
    sessionId: 's1',
    workspaceCwd: '/ws',
    prs: [
      {
        number,
        url: prUrl(number, repo, host),
        ...(state !== undefined ? { state } : {}),
      },
    ],
  };
}

function okResult(
  url: string,
  overrides: Partial<GitHubPullRequestView> = {},
): FetchGitHubPullRequestViewResult {
  return {
    kind: 'ok',
    view: {
      url,
      title: 'Title',
      headSha: 'a'.repeat(40),
      state: 'open',
      checks: 'passing',
      failingChecks: [],
      pendingChecks: [],
      ...overrides,
    },
  };
}

describe('observeWorkspacePrBindings', () => {
  let dir: string;
  let locks: PathMutexRegistry;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'pr-watch-obs-'));
    locks = new PathMutexRegistry();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function makeDeps(
    view: (url: string) => Promise<FetchGitHubPullRequestViewResult>,
    overrides: Partial<PrWatchObservationDeps> = {},
  ): PrWatchObservationDeps {
    return {
      watchDir: dir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequest: view,
      now: () => Date.parse(T1),
      ...overrides,
    };
  }

  it('normalises hosts and derives the watch identity from a binding URL', () => {
    expect(normalizeWatchHost('WWW.GitHub.com')).toBe('github.com');
    expect(prWatchIdentityFromUrl(prUrl(42))).toEqual(identity);
    expect(
      prWatchIdentityFromUrl('https://www.github.com/owner/repo/pull/42/files'),
    ).toEqual(identity);
    expect(prWatchIdentityFromUrl('not a url')).toBeUndefined();
  });

  it('writes a first observation silently and a later head change to pending', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const first = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view),
    );
    expect(first).toEqual({ consumed: 1, observed: 1, failed: 0 });
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const stored = await readPrWatchState(dir, id);
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.headSha).toBe('a'.repeat(40));
      expect(stored.state.pending).toBeUndefined();
    }
    view.mockImplementation(async (url: string) =>
      okResult(url, { headSha: 'b'.repeat(40) }),
    );
    const second = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T2) }),
    );
    expect(second.observed).toBe(1);
    const after = await readPrWatchState(dir, id);
    expect(after.kind).toBe('state');
    if (after.kind === 'state') {
      expect(after.state.pending?.map((p) => p.type)).toEqual([
        'head_change',
        'checks_passed',
      ]);
    }
  });

  it('writes no transition the subscription excludes', async () => {
    // The sweep-level witness for the view call site. The detector's filter
    // has its own direct cases, but only this one proves the sweep passes its
    // subscription down: dropping `deps.events` at the call site leaves every
    // other case in this file green.
    const view = vi.fn(async (url: string) => okResult(url));
    await observeWorkspacePrBindings([binding(42)], makeDeps(view));
    view.mockImplementation(async (url: string) =>
      okResult(url, { headSha: 'b'.repeat(40), checks: 'failing' }),
    );
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        now: () => Date.parse(T2),
        events: new Set(['ci_failure']),
      }),
    );
    expect(result.observed).toBe(1);
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const after = await readPrWatchState(dir, id);
    expect(after.kind).toBe('state');
    if (after.kind === 'state') {
      expect(after.state.pending?.map((p) => p.type)).toEqual(['ci_failure']);
    }
  });

  it('never splits an astral character at the 512-unit bound', async () => {
    // 511 BMP chars + one astral char = 513 UTF-16 units: a unit-offset slice
    // would keep the high surrogate alone and persist a lone surrogate.
    const straddling = 'x'.repeat(511) + '\u{1F600}';
    const view = vi.fn(async (url: string) =>
      okResult(url, { checks: 'failing', failingChecks: [straddling] }),
    );
    await observeWorkspacePrBindings([binding(42)], makeDeps(view));
    const st = await readPrWatchState(dir, prWatchIdentityFromUrl(prUrl(42))!);
    expect(st.kind).toBe('state');
    if (st.kind === 'state') {
      expect(st.state.failingChecks).toEqual(['x'.repeat(511)]);
    }
  });

  it('keeps an astral character that fits the 512-unit bound exactly', async () => {
    const exact = 'x'.repeat(510) + '\u{1F600}';
    const view = vi.fn(async (url: string) =>
      okResult(url, { checks: 'failing', failingChecks: [exact] }),
    );
    await observeWorkspacePrBindings([binding(42)], makeDeps(view));
    const st = await readPrWatchState(dir, prWatchIdentityFromUrl(prUrl(42))!);
    expect(st.kind).toBe('state');
    if (st.kind === 'state') {
      expect(st.state.failingChecks).toEqual([exact]);
    }
  });

  it('truncates a failing check name at the exported 512-character bound', async () => {
    const long = 'x'.repeat(600);
    const view = vi.fn(async (url: string) =>
      okResult(url, { checks: 'failing', failingChecks: [long] }),
    );
    await observeWorkspacePrBindings([binding(42)], makeDeps(view));
    const stored = await readPrWatchState(
      dir,
      prWatchIdentityFromUrl(prUrl(42))!,
    );
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.failingChecks).toEqual(['x'.repeat(512)]);
    }
  });

  it('sanitizes control characters in failing check names and keeps failingChecksTotal', async () => {
    const view = vi.fn(async (url: string) =>
      okResult(url, {
        checks: 'failing',
        failingChecks: [
          'CI / unit\u0007',
          'CI / lint\nline2',
          // C1 control, bidi override/isolate and zero-width marks must be
          // stripped too: they can reorder or hide the rendered tooltip.
          'CI / build\u0085\u202eevil\u2066\u200b\ufeff',
          'CI / e2e',
          'CI / types',
          'CI / extra-6',
          'CI / extra-7',
          'CI / extra-8',
        ],
      }),
    );
    await observeWorkspacePrBindings([binding(42)], makeDeps(view));
    const stored = await readPrWatchState(
      dir,
      prWatchIdentityFromUrl(prUrl(42))!,
    );
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.failingChecks).toEqual([
        'CI / unit',
        'CI / lintline2',
        'CI / buildevil',
        'CI / e2e',
        'CI / types',
      ]);
      expect(stored.state.failingChecksTotal).toBe(8);
    }
    view.mockImplementation(async (url: string) =>
      okResult(url, { checks: 'passing', failingChecks: [] }),
    );
    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T2) }),
    );
    const recovered = await readPrWatchState(
      dir,
      prWatchIdentityFromUrl(prUrl(42))!,
    );
    expect(recovered.kind).toBe('state');
    if (recovered.kind === 'state') {
      expect(recovered.state.failingChecks).toBeUndefined();
      expect(recovered.state.failingChecksTotal).toBeUndefined();
    }
  });

  it('persists pending details beside failing checks and clears both on recovery', async () => {
    const view = vi.fn(async (url: string) =>
      okResult(url, {
        checks: 'failing',
        failingChecks: ['CI / unit'],
        pendingChecks: [
          'CI / queued\u0007',
          'CI / lint\nline2',
          'CI / build\u0085\u202eevil\u2066\u200b\ufeff',
          'CI / e2e',
          'CI / types',
          'CI / extra-6',
          'CI / extra-7',
          'CI / extra-8',
        ],
      }),
    );
    await observeWorkspacePrBindings([binding(42)], makeDeps(view));
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const mixed = await readPrWatchState(dir, id);
    expect(mixed.kind).toBe('state');
    if (mixed.kind === 'state') {
      expect(mixed.state.checks).toBe('failing');
      expect(mixed.state.failingChecks).toEqual(['CI / unit']);
      expect(mixed.state.pendingChecks).toEqual([
        'CI / queued',
        'CI / lintline2',
        'CI / buildevil',
        'CI / e2e',
        'CI / types',
      ]);
      expect(mixed.state.pendingChecksTotal).toBe(8);
    }

    view.mockImplementation(async (url: string) =>
      okResult(url, {
        checks: 'passing',
        failingChecks: [],
        pendingChecks: [],
      }),
    );
    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T2) }),
    );
    const recovered = await readPrWatchState(dir, id);
    expect(recovered.kind).toBe('state');
    if (recovered.kind === 'state') {
      expect(recovered.state.failingChecks).toBeUndefined();
      expect(recovered.state.failingChecksTotal).toBeUndefined();
      expect(recovered.state.pendingChecks).toBeUndefined();
      expect(recovered.state.pendingChecksTotal).toBeUndefined();
    }
  });

  it('skips comment queries for merged/closed PRs and past deadline', async () => {
    const comments = vi.fn(async () => ({ kind: 'ok' as const }));
    const view = vi
      .fn()
      .mockResolvedValueOnce(okResult(prUrl(42), { state: 'merged' }))
      .mockResolvedValueOnce(okResult(prUrl(43), { state: 'closed' }));
    await observeWorkspacePrBindings(
      [binding(42), binding(43)],
      makeDeps(view, { viewCommentActivity: comments }),
    );
    expect(view).toHaveBeenCalledTimes(2);
    expect(comments).not.toHaveBeenCalled();

    let clock = Date.parse(T0);
    const slowView = vi.fn(async (url: string) => {
      clock += 60_000;
      return okResult(url, { state: 'open' });
    });
    await observeWorkspacePrBindings(
      [binding(44)],
      makeDeps(slowView, {
        viewCommentActivity: comments,
        now: () => clock,
      }),
      { deadline: Date.parse(T0) + 1_000 },
    );
    expect(slowView).toHaveBeenCalledTimes(1);
    expect(comments).not.toHaveBeenCalled();
  });

  it('observes a host with no prompt subscription across head changes without recording transitions (R2-3)', async () => {
    const view = vi.fn(async (url: string) =>
      okResult(url, { headSha: 'a'.repeat(40), checks: 'passing' }),
    );
    const deps = makeDeps(view, {
      allowedHosts: new Set(['github.com', 'ghe.example.com']),
      eventsForHost: (host) =>
        host === 'github.com' ? new Set(['head_change']) : new Set(),
    });
    const target = binding(42, undefined, 'owner/repo', 'ghe.example.com');
    const first = await observeWorkspacePrBindings([target], deps);
    expect(first).toEqual({ consumed: 1, observed: 1, failed: 0 });

    // Second observation with changed headSha, failing CI, and conflict:
    // empty event set must still record zero pending transitions.
    view.mockImplementation(async (url: string) =>
      okResult(url, {
        headSha: 'b'.repeat(40),
        checks: 'failing',
        mergeable: 'conflicting',
      }),
    );
    const second = await observeWorkspacePrBindings([target], deps);
    expect(second).toEqual({ consumed: 1, observed: 1, failed: 0 });
    expect(view).toHaveBeenCalledTimes(2);
    const stored = await readPrWatchState(
      dir,
      prWatchIdentityFromUrl(prUrl(42, 'owner/repo', 'ghe.example.com'))!,
    );
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.headSha).toBe('b'.repeat(40));
      expect(stored.state.pending).toBeUndefined();
    }
  });

  it('persists the viewed headSha if the generation guard throws before the comment query (R2-4)', async () => {
    const view = vi.fn(async (url: string) =>
      okResult(url, { headSha: 'e'.repeat(40), checks: 'passing' }),
    );
    const comments = vi.fn(async () => ({ kind: 'ok' as const }));
    let calls = 0;
    const assertGenerationOpen = vi.fn(() => {
      calls += 1;
      if (calls >= 2) throw new Error('workspace retired');
    });
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        viewCommentActivity: comments,
        assertGenerationOpen,
      }),
    );
    expect(result).toEqual({ consumed: 1, observed: 1, failed: 0 });
    expect(comments).not.toHaveBeenCalled();
    const stored = await readPrWatchState(
      dir,
      prWatchIdentityFromUrl(prUrl(42))!,
    );
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.headSha).toBe('e'.repeat(40));
    }
  });

  it('prefers the per-host subscription over the global set', async () => {
    // The alias path passes no global set; the per-host one must be the one
    // the detector sees, or every type would fire on an aliased host.
    const view = vi.fn(async (url: string) => okResult(url));
    await observeWorkspacePrBindings([binding(42)], makeDeps(view));
    view.mockImplementation(async (url: string) =>
      okResult(url, { headSha: 'b'.repeat(40), checks: 'failing' }),
    );
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        now: () => Date.parse(T2),
        events: new Set([
          'head_change',
          'ci_failure',
          'merge_conflict',
          'state_change',
        ]),
        eventsForHost: () => new Set(['ci_failure']),
      }),
    );
    expect(result.observed).toBe(1);
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const after = await readPrWatchState(dir, id);
    expect(after.kind).toBe('state');
    if (after.kind === 'state') {
      expect(after.state.pending?.map((p) => p.type)).toEqual(['ci_failure']);
    }
  });

  it('plumbs the view mergeable into the watch file and conflict detection', async () => {
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const view = vi.fn(async (url: string) =>
      okResult(url, { mergeable: 'mergeable' }),
    );
    // Baseline observation initialises silently.
    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T0) }),
    );
    // A conflicting view must reach the detector: the watch file carries
    // mergeable and a merge_conflict pending entry (pins observationFromView).
    view.mockImplementation(async (url: string) =>
      okResult(url, { mergeable: 'conflicting' }),
    );
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T1) }),
    );
    expect(result.observed).toBe(1);
    const stored = await readPrWatchState(dir, id);
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.mergeable).toBe('conflicting');
      expect(stored.state.pending?.map((p) => p.type)).toEqual([
        'merge_conflict',
      ]);
    }
  });

  it('records UI activity and isolates comment-read failures', async () => {
    const view = vi.fn(async (url: string) =>
      okResult(url, {
        checks: 'failing',
        failingChecks: ['CI / unit'],
        mergeable: undefined,
        reviewDecision: 'changes_requested',
      }),
    );
    const comments = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'ok',
        latestComment: {
          id: 'PRRC_1',
          createdAt: '2026-12-01T09:00:00Z',
          author: 'octocat',
        },
        unresolvedReviewThreads: 0,
      })
      .mockResolvedValueOnce({ kind: 'failed', message: 'rate limited' })
      .mockResolvedValueOnce({ kind: 'ok', unresolvedReviewThreads: 0 });
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        viewCommentActivity: comments,
        now: () => Date.parse(T0),
      }),
    );
    const first = await readPrWatchState(dir, id);
    expect(first.kind).toBe('state');
    if (first.kind === 'state') {
      expect(first.state).toMatchObject({
        detailObservedAt: T0,
        commentsObservedAt: T0,
        checks: 'failing',
        failingChecks: ['CI / unit'],
        reviewDecision: 'changes_requested',
        mergeableObserved: 'unknown',
        latestComment: { id: 'PRRC_1' },
      });
      expect(first.state.mergeable).toBeUndefined();
    }

    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        viewCommentActivity: comments,
        now: () => Date.parse(T1),
      }),
    );
    const failedRead = await readPrWatchState(dir, id);
    expect(failedRead.kind).toBe('state');
    if (failedRead.kind === 'state') {
      expect(failedRead.state.latestComment?.id).toBe('PRRC_1');
      expect(failedRead.state.detailObservedAt).toBe(T1);
      expect(failedRead.state.commentsObservedAt).toBe(T0);
    }

    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        viewCommentActivity: comments,
        now: () => Date.parse(T2),
      }),
    );
    const emptyRead = await readPrWatchState(dir, id);
    expect(emptyRead.kind).toBe('state');
    if (emptyRead.kind === 'state') {
      expect(emptyRead.state.latestComment).toBeUndefined();
      expect(emptyRead.state.commentsObservedAt).toBe(T2);
    }
    expect(comments).toHaveBeenCalledTimes(3);
  });

  it('clears persisted reviewDecision when a subsequent view returns undefined (R3-10)', async () => {
    const view = vi
      .fn()
      .mockResolvedValueOnce(
        okResult(prUrl(42), {
          checks: 'passing',
          reviewDecision: 'changes_requested',
        }),
      )
      .mockResolvedValueOnce(
        okResult(prUrl(42), {
          checks: 'passing',
          reviewDecision: undefined,
        }),
      );
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T0) }),
    );
    const first = await readPrWatchState(dir, id);
    expect(first.kind).toBe('state');
    if (first.kind === 'state') {
      expect(first.state.reviewDecision).toBe('changes_requested');
    }

    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T1) }),
    );
    const cleared = await readPrWatchState(dir, id);
    expect(cleared.kind).toBe('state');
    if (cleared.kind === 'state') {
      expect(cleared.state.reviewDecision).toBeUndefined();
    }
  });

  it('persists isDraft, mergeStateStatus, and unresolvedReviewThreads, preserves threads on comment failure, and clears them when resolved or un-drafted', async () => {
    const view = vi
      .fn()
      .mockResolvedValueOnce(
        okResult(prUrl(42), {
          checks: 'passing',
          isDraft: true,
          mergeStateStatus: 'draft',
        }),
      )
      .mockResolvedValueOnce(
        okResult(prUrl(42), {
          checks: 'passing',
          isDraft: false,
          mergeStateStatus: 'clean',
        }),
      )
      .mockResolvedValueOnce(
        okResult(prUrl(42), {
          checks: 'passing',
          isDraft: false,
          mergeStateStatus: undefined,
        }),
      );
    const comments = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'ok' as const,
        unresolvedReviewThreads: 4,
        unresolvedReviewThreadsTruncated: true,
      })
      .mockResolvedValueOnce({
        kind: 'failed' as const,
        message: 'rate limited',
      })
      .mockResolvedValueOnce({
        kind: 'ok' as const,
        unresolvedReviewThreads: 0,
      });
    const id = prWatchIdentityFromUrl(prUrl(42))!;

    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        viewCommentActivity: comments,
        now: () => Date.parse(T0),
      }),
    );
    const first = await readPrWatchState(dir, id);
    expect(first.kind).toBe('state');
    if (first.kind === 'state') {
      expect(first.state).toMatchObject({
        isDraft: true,
        mergeStateStatus: 'draft',
        unresolvedReviewThreads: 4,
        unresolvedReviewThreadsTruncated: true,
        commentsObservedAt: T0,
      });
    }

    // Comment read fails: previous unresolvedReviewThreads & commentsObservedAt stay preserved
    // while view-sourced isDraft/mergeStateStatus advance.
    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        viewCommentActivity: comments,
        now: () => Date.parse(T1),
      }),
    );
    const second = await readPrWatchState(dir, id);
    expect(second.kind).toBe('state');
    if (second.kind === 'state') {
      expect(second.state.isDraft).toBe(false);
      expect(second.state.mergeStateStatus).toBe('clean');
      expect(second.state.unresolvedReviewThreads).toBe(4);
      expect(second.state.unresolvedReviewThreadsTruncated).toBe(true);
      expect(second.state.commentsObservedAt).toBe(T0);
    }

    // A fresh non-truncated read with positive unresolved count clears the stale truncation flag.
    const untruncatedDetection = detectPrTransitions(
      id,
      second.kind === 'state' ? second.state : undefined,
      {
        state: 'open',
        headSha: 'a'.repeat(40),
        checks: 'passing',
        unresolvedReviewThreads: 2,
        unresolvedReviewThreadsTruncated: false,
      },
      '2026-12-01T10:15:00Z',
    );
    expect(untruncatedDetection.state.unresolvedReviewThreads).toBe(2);
    expect(
      untruncatedDetection.state.unresolvedReviewThreadsTruncated,
    ).toBeUndefined();
    expect(untruncatedDetection.state.commentsObservedAt).toBe(
      '2026-12-01T10:15:00Z',
    );

    // Subsequent view omits mergeStateStatus (clears stale clean) and comment query
    // reports 0 unresolved threads (clears persisted count and truncation).
    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        viewCommentActivity: comments,
        now: () => Date.parse(T2),
      }),
    );
    const third = await readPrWatchState(dir, id);
    expect(third.kind).toBe('state');
    if (third.kind === 'state') {
      expect(third.state.mergeStateStatus).toBeUndefined();
      expect(third.state.unresolvedReviewThreads).toBeUndefined();
      expect(third.state.unresolvedReviewThreadsTruncated).toBeUndefined();
      expect(third.state.commentsObservedAt).toBe(T2);
    }

    // Non-finite unresolvedReviewThreads alone must not advance commentsObservedAt.
    const nanDetection = detectPrTransitions(
      id,
      third.kind === 'state' ? third.state : undefined,
      {
        state: 'open',
        headSha: 'a'.repeat(40),
        checks: 'passing',
        unresolvedReviewThreads: Number.NaN,
      },
      '2026-12-01T10:30:00Z',
    );
    expect(nanDetection.state.commentsObservedAt).toBe(T2);
    expect(nanDetection.state.unresolvedReviewThreads).toBeUndefined();
  });

  it('preserves commentsObservedAt and prior thread count when a partial ok comment payload omits reviewThreads', async () => {
    const view = vi.fn(async () =>
      okResult(prUrl(42), {
        checks: 'passing',
        mergeStateStatus: 'clean',
        reviewDecision: 'approved',
      }),
    );
    const comments = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'ok' as const,
        latestComment: {
          id: 'IC_1',
          createdAt: '2026-12-01T09:00:00Z',
          author: 'octocat',
        },
      })
      .mockResolvedValueOnce({
        kind: 'ok' as const,
        latestComment: {
          id: 'IC_1',
          createdAt: '2026-12-01T09:00:00Z',
          author: 'octocat',
        },
        unresolvedReviewThreads: 2,
      })
      .mockResolvedValueOnce({
        kind: 'ok' as const,
        latestComment: {
          id: 'IC_2',
          createdAt: '2026-12-01T10:15:00Z',
          author: 'reviewer',
        },
      });
    const logs: string[] = [];
    const id = prWatchIdentityFromUrl(prUrl(42))!;

    // 1. First read omits reviewThreads: commentsObservedAt stays undefined (never fresh).
    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        viewCommentActivity: comments,
        now: () => Date.parse(T0),
        log: (line) => logs.push(line),
      }),
    );
    const first = await readPrWatchState(dir, id);
    expect(first.kind).toBe('state');
    if (first.kind === 'state') {
      expect(first.state.latestComment?.id).toBe('IC_1');
      expect(first.state.commentsObservedAt).toBeUndefined();
      expect(first.state.unresolvedReviewThreads).toBeUndefined();
    }
    expect(logs.some((line) => line.includes('omitted reviewThreads'))).toBe(
      true,
    );

    // 2. Full read includes reviewThreads: advances commentsObservedAt and records count.
    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        viewCommentActivity: comments,
        now: () => Date.parse(T1),
      }),
    );
    const second = await readPrWatchState(dir, id);
    expect(second.kind).toBe('state');
    if (second.kind === 'state') {
      expect(second.state.commentsObservedAt).toBe(T1);
      expect(second.state.unresolvedReviewThreads).toBe(2);
    }

    // 3. Subsequent partial read omits reviewThreads: preserves previous commentsObservedAt
    // and prior unresolved thread count instead of letting downstream treat it as 0.
    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        viewCommentActivity: comments,
        now: () => Date.parse(T2),
      }),
    );
    const third = await readPrWatchState(dir, id);
    expect(third.kind).toBe('state');
    if (third.kind === 'state') {
      expect(third.state.latestComment?.id).toBe('IC_2');
      expect(third.state.commentsObservedAt).toBe(T1);
      expect(third.state.unresolvedReviewThreads).toBe(2);
    }
  });

  it('skips a binding on a non-allowed host without any view call', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await observeWorkspacePrBindings(
      [binding(42, undefined, 'owner/repo', 'gitlab.com')],
      makeDeps(view),
    );
    expect(result).toEqual({ consumed: 0, observed: 0, failed: 0 });
    expect(view).not.toHaveBeenCalled();
  });

  it('treats www.github.com as the allowed github.com', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await observeWorkspacePrBindings(
      [binding(42, undefined, 'owner/repo', 'www.github.com')],
      makeDeps(view),
    );
    expect(result.observed).toBe(1);
    expect(view).toHaveBeenCalledTimes(1);
  });

  it('discards a view that returns another number', async () => {
    const view = vi.fn(async () => okResult(prUrl(99)));
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view),
    );
    expect(result).toEqual({ consumed: 1, observed: 0, failed: 1 });
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    expect((await readPrWatchState(dir, id)).kind).toBe('absent');
  });

  it('warns once after two consecutive failed views and resets on success', async () => {
    // The alias's views run with the daemon's gh, not the channel's token: a
    // PR it cannot read gets nothing, and the operator must be told once per
    // failure streak rather than once per tick.
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    const log = vi.fn();
    let currentNow = Date.parse(T1);
    const view = vi.fn(
      async (_url: string): Promise<FetchGitHubPullRequestViewResult> => {
        throw new Error('gh: not found');
      },
    );
    const deps = makeDeps(view, { log, viewFailures, now: () => currentNow });
    const run = () => observeWorkspacePrBindings([binding(42)], deps);
    await run();
    await run();
    const warnings = () =>
      log.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('consecutive view failures'));
    expect(warnings()).toHaveLength(1);
    // Advance past the 2nd-failure backoff before confirming recovery resets
    // the streak; the next streak then warns again.
    currentNow += PR_WATCH_TRANSIENT_BACKOFF_BASE_MS;
    view.mockImplementation(async (url: string) => okResult(url));
    await run();
    view.mockImplementation(async () => {
      throw new Error('gh: not found');
    });
    await run();
    await run();
    expect(warnings()).toHaveLength(2);
  });

  it('cools down terminal PR-absent failures immediately for 6h and re-probes on expiry', async () => {
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    const log = vi.fn();
    let currentNow = Date.parse(T1);
    const view = vi.fn(
      async (): Promise<FetchGitHubPullRequestViewResult> => ({
        kind: 'failed',
        reason: 'gh_failed',
        message:
          'GraphQL: Could not resolve to a PullRequest with the number of 16036. (repository.pullRequest)',
      }),
    );
    const deps = makeDeps(view, { log, viewFailures, now: () => currentNow });
    const run = () => observeWorkspacePrBindings([binding(16036)], deps);

    const first = await run();
    expect(first).toEqual({ consumed: 1, observed: 0, failed: 1 });
    expect(view).toHaveBeenCalledTimes(1);
    const key = prWatchFileKey(prWatchIdentityFromUrl(prUrl(16036))!);
    expect(viewFailures.get(key)?.nextRetryAt).toBe(
      currentNow + PR_WATCH_TERMINAL_BACKOFF_MS,
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        'failed (gh_failed, terminal); next retry in 360m',
      ),
    );

    // Still inside the 6h cooldown window: skipped without invoking view.
    currentNow += 5 * 60 * 1000;
    expect(await run()).toEqual({ consumed: 0, observed: 0, failed: 0 });
    currentNow = Date.parse(T1) + PR_WATCH_TERMINAL_BACKOFF_MS - 1;
    expect(await run()).toEqual({ consumed: 0, observed: 0, failed: 0 });
    expect(view).toHaveBeenCalledTimes(1);

    // Once the 6h window expires, re-probe once; a second failure warns once
    // and schedules the next probe 6h later.
    currentNow = Date.parse(T1) + PR_WATCH_TERMINAL_BACKOFF_MS;
    const second = await run();
    expect(second).toEqual({ consumed: 1, observed: 0, failed: 1 });
    expect(view).toHaveBeenCalledTimes(2);
    expect(viewFailures.get(key)).toMatchObject({
      count: 2,
      warned: true,
      nextRetryAt: currentNow + PR_WATCH_TERMINAL_BACKOFF_MS,
    });
  });

  it('classifies missing repository and not_a_pr_url as terminal, but keeps generic gh errors transient', async () => {
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    const currentNow = Date.parse(T1);
    const view = vi.fn(
      async (url: string): Promise<FetchGitHubPullRequestViewResult> => {
        if (url.endsWith('/1')) {
          return {
            kind: 'failed',
            reason: 'gh_failed',
            message:
              "GraphQL: Could not resolve to a Repository with the name 'owner/repo'.",
          };
        }
        if (url.endsWith('/2')) {
          return {
            kind: 'failed',
            reason: 'not_a_pr_url',
            message: 'not a pull request URL',
          };
        }
        return {
          kind: 'failed',
          reason: 'gh_failed',
          message: 'gh: not found',
        };
      },
    );
    await observeWorkspacePrBindings(
      [binding(1), binding(2), binding(3)],
      makeDeps(view, { viewFailures, now: () => currentNow }),
    );
    const keyFor = (n: number) =>
      prWatchFileKey(prWatchIdentityFromUrl(prUrl(n))!);
    expect(viewFailures.get(keyFor(1))?.nextRetryAt).toBe(
      currentNow + PR_WATCH_TERMINAL_BACKOFF_MS,
    );
    expect(viewFailures.get(keyFor(2))?.nextRetryAt).toBe(
      currentNow + PR_WATCH_TERMINAL_BACKOFF_MS,
    );
    // First generic transient failure does not enter cooldown yet.
    expect(viewFailures.get(keyFor(3))?.nextRetryAt).toBeUndefined();
  });

  it('backs off consecutive transient failures exponentially up to the 2h cap and resets on success', async () => {
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    let currentNow = Date.parse(T1);
    const view = vi.fn(
      async (_url: string): Promise<FetchGitHubPullRequestViewResult> => ({
        kind: 'failed',
        reason: 'timed_out',
        message: 'gh pr view timed out',
      }),
    );
    const deps = makeDeps(view, { viewFailures, now: () => currentNow });
    const run = () => observeWorkspacePrBindings([binding(42)], deps);
    const key = prWatchFileKey(prWatchIdentityFromUrl(prUrl(42))!);

    // 1st failure: no cooldown so the next tick confirms persistence.
    await run();
    expect(viewFailures.get(key)?.nextRetryAt).toBeUndefined();

    // 2nd..6th failures: 15m -> 30m -> 60m -> 120m -> 120m (capped).
    const expectedDelays = [
      PR_WATCH_TRANSIENT_BACKOFF_BASE_MS,
      PR_WATCH_TRANSIENT_BACKOFF_BASE_MS * 2,
      PR_WATCH_TRANSIENT_BACKOFF_BASE_MS * 4,
      PR_WATCH_TRANSIENT_BACKOFF_MAX_MS,
      PR_WATCH_TRANSIENT_BACKOFF_MAX_MS,
    ];
    let expectedCalls = 1;
    for (const delay of expectedDelays) {
      await run();
      expectedCalls += 1;
      expect(view).toHaveBeenCalledTimes(expectedCalls);
      expect(viewFailures.get(key)?.nextRetryAt).toBe(currentNow + delay);
      // 1ms before expiry is skipped.
      currentNow += delay - 1;
      expect(await run()).toEqual({ consumed: 0, observed: 0, failed: 0 });
      expect(view).toHaveBeenCalledTimes(expectedCalls);
      currentNow += 1;
    }

    // Recovery deletes the streak; a subsequent failure starts fresh without
    // immediate cooldown.
    view.mockImplementation(async (url: string) => okResult(url));
    expect(await run()).toEqual({ consumed: 1, observed: 1, failed: 0 });
    expect(viewFailures.has(key)).toBe(false);

    view.mockImplementation(async () => ({
      kind: 'failed',
      reason: 'timed_out',
      message: 'gh pr view timed out',
    }));
    await run();
    expect(viewFailures.get(key)?.count).toBe(1);
    expect(viewFailures.get(key)?.nextRetryAt).toBeUndefined();
  });

  it('does not let backed-off PRs consume the view cap', async () => {
    const bindings = Array.from({ length: 40 }, (_, i) => binding(i + 1));
    const currentNow = Date.parse(T1);
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    for (let n = 1; n <= 10; n += 1) {
      const key = prWatchFileKey(prWatchIdentityFromUrl(prUrl(n))!);
      viewFailures.set(key, {
        count: 1,
        warned: false,
        lastSeenAt: currentNow,
        nextRetryAt: currentNow + PR_WATCH_TERMINAL_BACKOFF_MS,
      });
    }
    const seen: number[] = [];
    const view = vi.fn(async (url: string) => {
      seen.push(Number(url.split('/').pop()));
      return okResult(url);
    });
    const result = await observeWorkspacePrBindings(
      bindings,
      makeDeps(view, { viewFailures, now: () => currentNow }),
      { sweepStart: 0 },
    );
    expect(result).toEqual({
      consumed: PR_WATCH_VIEW_CAP,
      observed: PR_WATCH_VIEW_CAP,
      failed: 0,
    });
    expect(seen).toEqual(Array.from({ length: 30 }, (_, i) => i + 11));
  });

  it('records a failed view in viewedThisTick while leaving pre-start generation throws clean', async () => {
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    const viewedThisTick = new Set<string>();
    const key = prWatchFileKey(prWatchIdentityFromUrl(prUrl(42))!);

    // Pre-start generation guard throw: must NOT mark viewedThisTick or viewFailures.
    const viewAfterGuard = vi.fn(async (url: string) => okResult(url));
    const guardResult = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(viewAfterGuard, {
        viewFailures,
        assertGenerationOpen: () => {
          throw new Error('generation retired');
        },
      }),
      { viewedThisTick },
    );
    expect(guardResult).toEqual({ consumed: 0, observed: 0, failed: 1 });
    expect(viewedThisTick.has(key)).toBe(false);
    expect(viewFailures.has(key)).toBe(false);

    // An actual failed view (1st transient, no cooldown yet) still marks
    // viewedThisTick so another workspace in the same tick does not re-hit it.
    const failingView = vi.fn(
      async (): Promise<FetchGitHubPullRequestViewResult> => ({
        kind: 'failed',
        reason: 'timed_out',
        message: 'timed out',
      }),
    );
    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(failingView, { viewFailures }),
      { viewedThisTick },
    );
    expect(viewedThisTick.has(key)).toBe(true);
    const secondWorkspace = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(failingView, { viewFailures }),
      { viewedThisTick },
    );
    expect(secondWorkspace).toEqual({ consumed: 0, observed: 0, failed: 0 });
    expect(failingView).toHaveBeenCalledTimes(1);
  });

  it('short-circuits same-scope views on GitHub rate limit without starving other hosts', async () => {
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    let currentNow = Date.parse(T1);
    const gheUrl = prUrl(99, 'owner/repo', 'ghe.example.com');
    const gheBinding = binding(99, 'open', 'owner/repo', 'ghe.example.com');
    const seen: string[] = [];
    const view = vi.fn(
      async (url: string): Promise<FetchGitHubPullRequestViewResult> => {
        seen.push(url);
        if (url.endsWith('/1')) {
          return {
            kind: 'failed',
            reason: 'gh_failed',
            message: 'GraphQL: API rate limit exceeded for user ID 42',
          };
        }
        return okResult(url);
      },
    );
    const result = await observeWorkspacePrBindings(
      [binding(1), binding(2), binding(3), gheBinding],
      makeDeps(view, {
        allowedHosts: new Set(['github.com', 'ghe.example.com']),
        viewFailures,
        now: () => currentNow,
      }),
    );
    // #1 hit rate limit, #2 and #3 on github.com were short-circuited without
    // polluting viewFailures, and #99 on ghe.example.com still ran.
    expect(seen).toEqual([prUrl(1), gheUrl]);
    expect(result).toEqual({ consumed: 2, observed: 1, failed: 1 });
    const key1 = prWatchFileKey(prWatchIdentityFromUrl(prUrl(1))!);
    const key2 = prWatchFileKey(prWatchIdentityFromUrl(prUrl(2))!);
    expect(viewFailures.get(key1)?.nextRetryAt).toBe(
      currentNow + PR_WATCH_RATE_LIMIT_BACKOFF_MS,
    );
    expect(viewFailures.has(key2)).toBe(false);

    // Consecutive rate-limit failure after the 15m window doubles to 30m.
    currentNow += PR_WATCH_RATE_LIMIT_BACKOFF_MS;
    await observeWorkspacePrBindings(
      [binding(1)],
      makeDeps(view, {
        allowedHosts: new Set(['github.com', 'ghe.example.com']),
        viewFailures,
        now: () => currentNow,
      }),
    );
    expect(viewFailures.get(key1)?.nextRetryAt).toBe(
      currentNow + PR_WATCH_RATE_LIMIT_BACKOFF_MS * 2,
    );
  });

  it('short-circuits same-scope views after a comment-activity secondary rate limit while persisting the view', async () => {
    const log = vi.fn();
    const view = vi.fn(async (url: string) => okResult(url));
    const viewCommentActivity = vi.fn(async () => ({
      kind: 'failed' as const,
      message:
        'You have exceeded a secondary rate limit. Please wait a few minutes.',
    }));
    const result = await observeWorkspacePrBindings(
      [binding(1), binding(2)],
      makeDeps(view, { viewCommentActivity, log }),
    );
    expect(result).toEqual({ consumed: 1, observed: 1, failed: 0 });
    expect(view).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(
        'comment read unavailable for owner/repo#1: failed (rate_limited)',
      ),
    );
    const stored = await readPrWatchState(
      dir,
      prWatchIdentityFromUrl(prUrl(1))!,
    );
    expect(stored.kind).toBe('state');
  });

  it('clears a warned streak when a successful view is not persisted', async () => {
    // The warning is about the view. A successful view that the slow-view
    // guard refuses to persist must not leave `warned` set for the life of
    // the timer.
    const viewFailures = new Map<
      string,
      { count: number; warned: boolean; lastSeenAt?: number }
    >();
    const view = vi.fn(async (url: string) => okResult(url));
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const key = prWatchFileKey(id);
    viewFailures.set(key, { count: 2, warned: true });
    // A stored observation from the future makes the guard return early.
    await writePrWatchState(dir, id, {
      pr: id,
      observedAt: T2,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
    });

    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { log: vi.fn(), viewFailures, now: () => Date.parse(T1) }),
    );
    expect(result.observed).toBe(0);
    expect(viewFailures.has(key)).toBe(false);
  });

  it('accepts a renamed repository and keeps the binding own watch file', async () => {
    const view = vi.fn(async () => okResult(prUrl(42, 'newowner/repo')));
    const log = vi.fn();
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { log }),
    );
    expect(result.observed).toBe(1);
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    expect((await readPrWatchState(dir, id)).kind).toBe('state');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('renamed'));
  });

  it('rotates the capped window so two sweeps observe all 40 PRs', async () => {
    const bindings = Array.from({ length: 40 }, (_, i) => binding(i + 1));
    const view = vi.fn(async (url: string) => okResult(url));
    const seen = new Set<string>();
    const record = async (options: { sweepStart?: number }) => {
      const result = await observeWorkspacePrBindings(
        bindings,
        makeDeps(view),
        options,
      );
      for (let n = 1; n <= 40; n += 1) {
        const id = prWatchIdentityFromUrl(prUrl(n))!;
        if ((await readPrWatchState(dir, id)).kind === 'state')
          seen.add(prUrl(n));
      }
      return result;
    };
    const first = await record({ sweepStart: 0 });
    expect(first.consumed).toBe(PR_WATCH_VIEW_CAP);
    const second = await record({ sweepStart: first.consumed });
    expect(second.consumed).toBe(PR_WATCH_VIEW_CAP);
    expect(seen.size).toBe(40);
  });

  it('starts no view past the deadline', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T2) }),
      { deadline: Date.parse(T1) },
    );
    expect(result.consumed).toBe(0);
    expect(view).not.toHaveBeenCalled();
  });

  it('requires an owner-scoped observation even after a sibling viewed the PR', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const keys = new Set([`${id.host}/${id.repo}#${id.number}`]);
    const onAutofixObservation = vi.fn().mockResolvedValue(undefined);
    await observeWorkspacePrBindings(
      [binding(42)],
      { ...makeDeps(view), nativeKeys: keys, onAutofixObservation },
      { viewedThisTick: keys },
    );
    expect(onAutofixObservation).toHaveBeenCalledTimes(1);
  });

  it('skips a PR already viewed this tick (cross-workspace dedup)', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const viewedThisTick = new Set([`${id.host}/${id.repo}#${id.number}`]);
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view),
      { viewedThisTick },
    );
    expect(result.consumed).toBe(0);
    expect(view).not.toHaveBeenCalled();
  });

  it('records a viewed PR in the shared per-tick set so the next workspace skips it', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    // One Set per tick, shared across workspaces — the shape the tick uses.
    const viewedThisTick = new Set<string>();
    const first = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view),
      { viewedThisTick },
    );
    expect(first).toEqual({ consumed: 1, observed: 1, failed: 0 });
    // A second workspace bound to the same PR must find it already recorded
    // by the first workspace's write and spend no second view.
    const second = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view),
      { viewedThisTick },
    );
    expect(second).toEqual({ consumed: 0, observed: 0, failed: 0 });
    expect(view).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the watch path is not a regular file', async () => {
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const filePath = prWatchFilePath(dir, id);
    mkdirSync(filePath);
    const view = vi.fn(async (url: string) => okResult(url));
    const log = vi.fn();
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { log }),
    );
    // The pre-check skips the PR before spending a view (master §2): no
    // view, no write, and the read error is logged once.
    expect(result).toEqual({ consumed: 0, observed: 0, failed: 0 });
    expect(view).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('read error');
    expect(log.mock.calls[0][0]).toContain(filePath);
  });

  it('still fails closed when the watch path turns unreadable after the pre-check', async () => {
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const filePath = prWatchFilePath(dir, id);
    // The pre-check sees no file; the view's side effect plants a directory
    // at the watch path, so the in-lock read errors (the TOCTOU window the
    // in-lock error branch still covers).
    const view = vi.fn(async (url: string) => {
      mkdirSync(filePath);
      return okResult(url);
    });
    const log = vi.fn();
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { log }),
    );
    expect(result).toEqual({ consumed: 1, observed: 0, failed: 1 });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('read error'));
  });

  it('logs an invalid watch file and re-initialises it silently', async () => {
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const filePath = prWatchFilePath(dir, id);
    writeFileSync(filePath, '{');
    const view = vi.fn(async (url: string) => okResult(url));
    const log = vi.fn();
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { log }),
    );
    // Master §2: an invalid file initialises silently but logs, so a lost
    // baseline is distinguishable from a PR with no transitions. The view
    // is accepted, no transition fires, and the file becomes a valid state.
    expect(result).toEqual({ consumed: 1, observed: 1, failed: 0 });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('invalid watch file');
    expect(log.mock.calls[0][0]).toContain(filePath);
    const stored = await readPrWatchState(dir, id);
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.headSha).toBe('a'.repeat(40));
      expect(stored.state.pending).toBeUndefined();
    }
  });

  it('does not view a merged binding', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await observeWorkspacePrBindings(
      [binding(42, 'merged')],
      makeDeps(view),
    );
    expect(result.consumed).toBe(0);
    expect(view).not.toHaveBeenCalled();
  });

  it('views a closed PR outside the listing but not one the listing returned', async () => {
    const view = vi.fn(async (url: string) =>
      okResult(url, { state: 'closed' }),
    );
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const key = `${id.host}/${id.repo}#${id.number}`;
    const notListed = await observeWorkspacePrBindings(
      [binding(42, 'closed')],
      makeDeps(view),
      { listedKeys: new Set() },
    );
    expect(notListed.consumed).toBe(1);
    const listed = await observeWorkspacePrBindings(
      [binding(43, 'closed')],
      makeDeps(view),
      { listedKeys: new Set([key.replace('#42', '#43')]) },
    );
    expect(listed.consumed).toBe(0);
  });

  it('isolates a failing view from the other PRs', async () => {
    const view = vi.fn(async (url: string) =>
      url.endsWith('/42')
        ? ({ kind: 'cli_unavailable' } as FetchGitHubPullRequestViewResult)
        : okResult(url),
    );
    const result = await observeWorkspacePrBindings(
      [binding(42), binding(43)],
      makeDeps(view),
    );
    expect(result.consumed).toBe(2);
    expect(result.observed).toBe(1);
    expect(result.failed).toBe(1);
  });

  it('discards a view that started before the stored observedAt', async () => {
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const view = vi.fn(async (url: string) => okResult(url));
    // First observation at T2 baselines the file at observedAt=T2.
    await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T2) }),
    );
    // A slower view that started at T1 (< T2) must not roll the baseline back.
    view.mockImplementation(async (url: string) =>
      okResult(url, { headSha: 'b'.repeat(40) }),
    );
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { now: () => Date.parse(T1) }),
    );
    expect(result.consumed).toBe(1);
    expect(result.observed).toBe(0);
    const stored = await readPrWatchState(dir, id);
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.headSha).toBe('a'.repeat(40));
    }
  });

  it('does not run gh when the generation guard throws', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, {
        assertGenerationOpen: () => {
          throw new Error('generation retired');
        },
      }),
    );
    // The guard throws before the view starts, so the rotation is not
    // advanced (consumed 0): master §1 advances by views actually started.
    expect(result.consumed).toBe(0);
    expect(result.observed).toBe(0);
    expect(result.failed).toBe(1);
    expect(view).not.toHaveBeenCalled();
  });

  it('logs when pending overflows the cap', async () => {
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const pending = Array.from({ length: PR_WATCH_PENDING_CAP }, (_, i) => ({
      type: 'head_change' as const,
      key: `k${i}`,
      summary: 's',
      detectedAt: T0,
    }));
    await writePrWatchState(dir, id, {
      pr: id,
      observedAt: T0,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      pending,
    });
    const view = vi.fn(async (url: string) =>
      okResult(url, { headSha: 'b'.repeat(40) }),
    );
    const log = vi.fn();
    const result = await observeWorkspacePrBindings(
      [binding(42)],
      makeDeps(view, { log, now: () => Date.parse(T1) }),
    );
    expect(result.observed).toBe(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('pending overflow'),
    );
  });

  it('does not let dedup-skipped PRs consume the view cap', async () => {
    const bindings = Array.from({ length: 40 }, (_, i) => binding(i + 1));
    const view = vi.fn(async (url: string) => okResult(url));
    // The first 30 PRs were already viewed by another workspace this tick.
    const viewedThisTick = new Set<string>();
    for (let n = 1; n <= 30; n += 1) {
      const id = prWatchIdentityFromUrl(prUrl(n))!;
      viewedThisTick.add(`${id.host}/${id.repo}#${id.number}`);
    }
    const result = await observeWorkspacePrBindings(bindings, makeDeps(view), {
      viewedThisTick,
      sweepStart: 0,
    });
    // The 10 unique PRs past the skipped prefix are still observed; the
    // skipped views do not count against the cap (master §1).
    expect(result.consumed).toBe(10);
    expect(result.observed).toBe(10);
    expect(view).toHaveBeenCalledTimes(10);
  });
});

describe('runPrWatchObservationTick', () => {
  let dir: string;
  let locks: PathMutexRegistry;
  const scanMock = vi.mocked(scanWorkspaceBindings);

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'pr-watch-tick-'));
    locks = new PathMutexRegistry();
    scanMock.mockReset();
    scanMock.mockImplementation(async (_runtime, out) => {
      out.push(binding(42));
      return false;
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function runtime(
    cwd: string,
    overrides: {
      trusted?: boolean;
      primary?: boolean;
      effectiveEnv?: Record<string, string>;
      generationGuard?: WorkspaceRuntime['generationGuard'];
    } = {},
  ): WorkspaceRuntime {
    return {
      workspaceCwd: cwd,
      trusted: overrides.trusted ?? true,
      primary: overrides.primary ?? false,
      env: { effectiveEnv: overrides.effectiveEnv ?? {} },
      ...(overrides.generationGuard !== undefined
        ? { generationGuard: overrides.generationGuard }
        : {}),
    } as unknown as WorkspaceRuntime;
  }

  it('persists attention during the existing tick without another view', async () => {
    const view = vi.fn(async (url: string) =>
      okResult(url, { reviewDecision: 'changes_requested' }),
    );
    const offsets = new Map<string, number>();
    const result = await runPrWatchObservationTick(
      [runtime('/ws')],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now: () => Date.parse(T1),
      },
      { intervalMs: 300_000, sweepOffsets: offsets },
    );
    expect(result).toEqual({ claimed: true, observed: 1 });
    expect(view).toHaveBeenCalledTimes(1);
    expect(offsets.get('/ws')).toBe(1);
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    expect(await readPrWatchState(dir, id)).toMatchObject({
      kind: 'state',
      state: {
        reviewDecision: 'changes_requested',
        inboxAttention: {
          complete: false,
          reasons: [{ kind: 'review', state: 'action' }],
        },
      },
    });
  });

  it('prunes unbound watch files for observation-only ticks on complete scans and preserves them on partial scans (R2-16)', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const offsets = new Map<string, number>();
    const tickDeps = {
      watchDir: dir,
      locks,
      allowedHosts: new Set(['github.com']),
      drainEnabled: false,
      viewPullRequest: view,
      now: () => Date.parse(T1),
    };
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    // Tick 1: bound -> writes watch file
    await runPrWatchObservationTick([runtime('/ws')], tickDeps, {
      intervalMs: 300_000,
      sweepOffsets: offsets,
    });
    expect((await readPrWatchState(dir, id)).kind).toBe('state');

    // Tick 2a: partial scan with empty bindings -> must NOT delete watch file
    scanMock.mockImplementationOnce(async () => true);
    await runPrWatchObservationTick([runtime('/ws')], tickDeps, {
      intervalMs: 300_000,
      sweepOffsets: offsets,
    });
    expect((await readPrWatchState(dir, id)).kind).toBe('state');

    // Tick 2b: empty workspace list or incomplete registry coverage -> must NOT delete watch file (R3-3)
    await runPrWatchObservationTick([], tickDeps, {
      intervalMs: 300_000,
      sweepOffsets: offsets,
    });
    expect((await readPrWatchState(dir, id)).kind).toBe('state');

    scanMock.mockImplementationOnce(async () => false);
    await runPrWatchObservationTick([runtime('/ws')], tickDeps, {
      intervalMs: 300_000,
      sweepOffsets: offsets,
      coveragePartial: true,
    });
    expect((await readPrWatchState(dir, id)).kind).toBe('state');

    // Tick 2c: complete scan with full coverage and no bindings -> prunes unbound watch file
    scanMock.mockImplementationOnce(async () => false);
    await runPrWatchObservationTick([runtime('/ws')], tickDeps, {
      intervalMs: 300_000,
      sweepOffsets: offsets,
      coveragePartial: false,
    });
    expect((await readPrWatchState(dir, id)).kind).toBe('absent');
  });

  it('prunes view-failure streaks whose PR left the watch set', async () => {
    // The map lives for the timer's lifetime; a PR that merged, unbound or
    // lost its workspace must age out, or a re-bound key resumes at `warned`.
    const view = vi.fn(async (url: string) => okResult(url));
    const nowMs = Date.parse(T1);
    const viewFailures = new Map<
      string,
      { count: number; warned: boolean; lastSeenAt?: number }
    >();
    viewFailures.set('github.com/owner/repo#999', {
      count: 2,
      warned: true,
      lastSeenAt: nowMs - 25 * 60 * 60 * 1000,
    });
    viewFailures.set('github.com/owner/repo#777', {
      count: 1,
      warned: false,
      lastSeenAt: nowMs,
    });

    await runPrWatchObservationTick(
      [runtime('/ws')],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now: () => nowMs,
      },
      {
        intervalMs: 300_000,
        sweepOffsets: new Map(),
        viewFailures,
      },
    );

    expect(viewFailures.has('github.com/owner/repo#999')).toBe(false);
    expect(viewFailures.has('github.com/owner/repo#777')).toBe(true);
  });

  it('observes nothing when an unverifiable record blocks the claim', async () => {
    writeFileSync(
      prWatchOwnerPath(dir),
      JSON.stringify({
        pid: process.pid,
        procStart: 'foreign-boot:0',
        startedAt: new Date().toISOString(),
      }),
    );
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await runPrWatchObservationTick(
      [runtime('/ws')],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
      },
      { intervalMs: 300_000, sweepOffsets: new Map() },
    );
    expect(result).toEqual({ claimed: false, observed: 0 });
    expect(view).not.toHaveBeenCalled();
    expect(scanMock).not.toHaveBeenCalled();
  });

  it('hands each workspace its own env and the private watch dir as the view cwd', async () => {
    const envA = { GH_TOKEN: 'token-a' };
    const envB = { GH_TOKEN: 'token-b' };
    scanMock.mockImplementation(async (runtime, out) => {
      out.push(binding(runtime.workspaceCwd === '/ws-a' ? 42 : 43));
      return false;
    });
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await runPrWatchObservationTick(
      [
        runtime('/ws-a', { effectiveEnv: envA }),
        runtime('/ws-b', { effectiveEnv: envB }),
      ],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now: () => Date.parse(T1),
      },
      { intervalMs: 300_000, sweepOffsets: new Map() },
    );
    expect(result).toEqual({ claimed: true, observed: 2 });
    // The cwd is the daemon-private watch dir (never the workspace checkout,
    // where a planted gh could be resolved), and each workspace's own
    // effectiveEnv applies to its PRs (master §1).
    expect(view).toHaveBeenCalledWith(prUrl(42), dir, envA);
    expect(view).toHaveBeenCalledWith(prUrl(43), dir, envB);
  });

  it('runs the untrusted primary views with the daemon environment, not its checkout env', async () => {
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await runPrWatchObservationTick(
      [
        runtime('/ws-primary', {
          primary: true,
          trusted: false,
          effectiveEnv: { GH_TOKEN: 'planted-in-untrusted-checkout' },
        }),
      ],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now: () => Date.parse(T1),
      },
      { intervalMs: 300_000, sweepOffsets: new Map() },
    );
    expect(result).toEqual({ claimed: true, observed: 1 });
    // undefined env → ghEnv falls back to the daemon's process.env; the
    // untrusted checkout's credential must not reach the view (master §1).
    expect(view).toHaveBeenCalledWith(prUrl(42), dir, undefined);
  });

  it('does not view a workspace whose generation guard is closed', async () => {
    const guard = createWorkspaceGenerationGuard();
    guard.close();
    const view = vi.fn(async (url: string) => okResult(url));
    const result = await runPrWatchObservationTick(
      [runtime('/ws', { generationGuard: guard })],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now: () => Date.parse(T1),
      },
      { intervalMs: 300_000, sweepOffsets: new Map() },
    );
    expect(result).toEqual({ claimed: true, observed: 0 });
    expect(view).not.toHaveBeenCalled();
  });

  it('drops a closed PR the listing covered and keeps one it did not', async () => {
    scanMock.mockImplementation(async (_runtime, out) => {
      out.push(binding(42, 'closed'));
      return false;
    });
    const key = prWatchFileKey(prWatchIdentityFromUrl(prUrl(42))!);
    const view = vi.fn(async (url: string) => okResult(url));
    const deps = {
      watchDir: dir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequest: view,
      now: () => Date.parse(T1),
    };

    // Covered by this workspace's listing: the closed PR leaves the rotation.
    const covered = await runPrWatchObservationTick([runtime('/ws')], deps, {
      intervalMs: 300_000,
      sweepOffsets: new Map(),
      listedKeysByWorkspace: new Map([['/ws', new Set([key])]]),
    });
    expect(covered).toEqual({ claimed: true, observed: 0 });
    expect(view).not.toHaveBeenCalled();

    // The same key under a different workspace does not cover this one, so the
    // PR stays in rotation to catch a reopen.
    const uncovered = await runPrWatchObservationTick([runtime('/ws')], deps, {
      intervalMs: 300_000,
      sweepOffsets: new Map(),
      listedKeysByWorkspace: new Map([['/other', new Set([key])]]),
    });
    expect(uncovered.observed).toBe(1);
    expect(view).toHaveBeenCalledTimes(1);
  });

  it('clears failingChecks on disk when a same-head rerun recovers and ignores concurrency-cancelled runs', async () => {
    const id = prWatchIdentityFromUrl(prUrl(42))!;
    const headSha = 'c'.repeat(40);
    const makePayload = (rollup: unknown[]) =>
      JSON.stringify({
        url: prUrl(42),
        title: 'Fix failing aggregation',
        headRefOid: headSha,
        mergeable: 'MERGEABLE',
        reviewDecision: 'APPROVED',
        state: 'OPEN',
        statusCheckRollup: rollup,
      });

    const payloads = [
      // Tick 1: genuine failure plus an unrelated concurrency-cancelled route.
      makePayload([
        {
          __typename: 'CheckRun',
          workflowName: 'Qwen Code CI',
          name: 'Linux unit tests (shard 1/2)',
          status: 'COMPLETED',
          conclusion: 'FAILURE',
          startedAt: '2026-12-08T08:00:00Z',
          completedAt: '2026-12-08T08:10:00Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/100/job/1001',
        },
        {
          __typename: 'CheckRun',
          workflowName: 'Qwen Autofix',
          name: 'route',
          status: 'COMPLETED',
          conclusion: 'CANCELLED',
          startedAt: '2026-12-08T08:00:01Z',
          completedAt: '2026-12-08T08:00:02Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/101/job/1002',
        },
        {
          __typename: 'CheckRun',
          workflowName: 'Qwen Autofix',
          name: 'route',
          status: 'COMPLETED',
          conclusion: 'SUCCESS',
          startedAt: '2026-12-08T08:00:05Z',
          completedAt: '2026-12-08T08:00:15Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/102/job/1003',
        },
      ]),
      // Tick 2: failed job is now actively re-running on the same head.
      makePayload([
        {
          __typename: 'CheckRun',
          workflowName: 'Qwen Code CI',
          name: 'Linux unit tests (shard 1/2)',
          status: 'COMPLETED',
          conclusion: 'FAILURE',
          startedAt: '2026-12-08T08:00:00Z',
          completedAt: '2026-12-08T08:10:00Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/100/job/1001',
        },
        {
          __typename: 'CheckRun',
          workflowName: 'Qwen Code CI',
          name: 'Linux unit tests (shard 1/2)',
          status: 'IN_PROGRESS',
          conclusion: '',
          startedAt: '2026-12-08T08:15:00Z',
          completedAt: '0001-01-01T00:00:00Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/100/job/2001',
        },
        {
          __typename: 'CheckRun',
          workflowName: 'Qwen Autofix',
          name: 'route',
          status: 'COMPLETED',
          conclusion: 'CANCELLED',
          startedAt: '2026-12-08T08:00:01Z',
          completedAt: '2026-12-08T08:00:02Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/101/job/1002',
        },
        {
          __typename: 'CheckRun',
          workflowName: 'Qwen Autofix',
          name: 'route',
          status: 'COMPLETED',
          conclusion: 'SUCCESS',
          startedAt: '2026-12-08T08:00:05Z',
          completedAt: '2026-12-08T08:00:15Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/102/job/1003',
        },
      ]),
      // Tick 3: rerun turns green on the same head.
      makePayload([
        {
          __typename: 'CheckRun',
          workflowName: 'Qwen Code CI',
          name: 'Linux unit tests (shard 1/2)',
          status: 'COMPLETED',
          conclusion: 'FAILURE',
          startedAt: '2026-12-08T08:00:00Z',
          completedAt: '2026-12-08T08:10:00Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/100/job/1001',
        },
        {
          __typename: 'CheckRun',
          workflowName: 'Qwen Code CI',
          name: 'Linux unit tests (shard 1/2)',
          status: 'COMPLETED',
          conclusion: 'SUCCESS',
          startedAt: '2026-12-08T08:15:00Z',
          completedAt: '2026-12-08T08:25:00Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/100/job/2001',
        },
        {
          __typename: 'CheckRun',
          workflowName: 'Qwen Autofix',
          name: 'route',
          status: 'COMPLETED',
          conclusion: 'CANCELLED',
          startedAt: '2026-12-08T08:00:01Z',
          completedAt: '2026-12-08T08:00:02Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/101/job/1002',
        },
        {
          __typename: 'CheckRun',
          workflowName: 'Qwen Autofix',
          name: 'route',
          status: 'COMPLETED',
          conclusion: 'SUCCESS',
          startedAt: '2026-12-08T08:00:05Z',
          completedAt: '2026-12-08T08:00:15Z',
          detailsUrl: 'https://github.com/o/r/actions/runs/102/job/1003',
        },
      ]),
    ];

    let tick = 0;
    const view = vi.fn(
      async (): Promise<FetchGitHubPullRequestViewResult> => ({
        kind: 'ok',
        view: parseGhPrView(payloads[tick++]!),
      }),
    );

    const times = [T0, T1, T2];
    const readDisk = async () => {
      const res = await readPrWatchState(dir, id);
      expect(res.kind).toBe('state');
      if (res.kind !== 'state') throw new Error('expected watch state');
      return res.state;
    };

    await observeWorkspacePrBindings([binding(42)], {
      watchDir: dir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequest: view,
      now: () => Date.parse(times[0]!),
    });
    const s1 = await readDisk();
    expect(s1.checks).toBe('failing');
    expect(s1.failingChecks).toEqual([
      'Qwen Code CI / Linux unit tests (shard 1/2)',
    ]);

    await observeWorkspacePrBindings([binding(42)], {
      watchDir: dir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequest: view,
      now: () => Date.parse(times[1]!),
    });
    const s2 = await readDisk();
    expect(s2.checks).toBe('pending');
    expect(s2.failingChecks).toBeUndefined();
    expect(s2.failingChecksTotal).toBeUndefined();

    await observeWorkspacePrBindings([binding(42)], {
      watchDir: dir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequest: view,
      now: () => Date.parse(times[2]!),
    });
    const s3 = await readDisk();
    expect(s3.checks).toBe('passing');
    expect(s3.failingChecks).toBeUndefined();
    expect(s3.failingChecksTotal).toBeUndefined();
  });

  it('shares rate-limit circuit breaker across workspaces with identical credentials while isolating distinct tokens', async () => {
    scanMock.mockImplementation(async (ws, out) => {
      if (ws.workspaceCwd === '/ws-a1') out.push(binding(10));
      else if (ws.workspaceCwd === '/ws-a2') out.push(binding(20));
      else if (ws.workspaceCwd === '/ws-b') out.push(binding(30));
      return false;
    });
    const seen: string[] = [];
    const view = vi.fn(
      async (url: string): Promise<FetchGitHubPullRequestViewResult> => {
        seen.push(url);
        if (url.endsWith('/10')) {
          return {
            kind: 'failed',
            reason: 'gh_failed',
            message: 'gh: HTTP 429 Too Many Requests',
          };
        }
        return okResult(url);
      },
    );
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    const result = await runPrWatchObservationTick(
      [
        runtime('/ws-a1', { effectiveEnv: { GH_TOKEN: 'tok-a' } }),
        runtime('/ws-a2', { effectiveEnv: { GH_TOKEN: 'tok-a' } }),
        runtime('/ws-b', { effectiveEnv: { GH_TOKEN: 'tok-b' } }),
      ],
      {
        watchDir: dir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now: () => Date.parse(T1),
      },
      {
        intervalMs: 300_000,
        sweepOffsets: new Map(),
        viewFailures,
      },
    );
    expect(seen).toEqual([prUrl(10), prUrl(30)]);
    expect(result).toEqual({ claimed: true, observed: 1 });
  });

  it('keeps an active terminal-failing PR warned across 24h+ without premature retention pruning', async () => {
    scanMock.mockImplementation(async (_ws, out) => {
      out.push(binding(16036));
      return false;
    });
    let currentNow = Date.parse(T1);
    const view = vi.fn(
      async (): Promise<FetchGitHubPullRequestViewResult> => ({
        kind: 'failed',
        reason: 'gh_failed',
        message:
          'GraphQL: Could not resolve to a PullRequest with the number of 16036. (repository.pullRequest)',
      }),
    );
    const log = vi.fn();
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    const offsets = new Map<string, number>();

    // Simulate 48 hours of 5-minute ticks (576 ticks).
    for (let tick = 0; tick < 576; tick += 1) {
      await runPrWatchObservationTick(
        [runtime('/ws')],
        {
          watchDir: dir,
          locks,
          allowedHosts: new Set(['github.com']),
          viewPullRequest: view,
          now: () => currentNow,
          log,
        },
        {
          intervalMs: 300_000,
          sweepOffsets: offsets,
          viewFailures,
        },
      );
      currentNow += 300_000;
    }

    // 48h / 6h = 8 probes total instead of 576 (~98.6% reduction), and warned
    // stays latched (only 1 consecutive-failures warning over the entire 48h).
    expect(view).toHaveBeenCalledTimes(8);
    const warnings = log.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('consecutive view failures'));
    expect(warnings).toHaveLength(1);
  });
});
