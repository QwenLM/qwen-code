/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildStackSyncFollowUpPrompt,
  collectStackDownstream,
  deriveStackLifecycle,
  type StackPrInfo,
  type StackSession,
} from './session-stack-lifecycle';
import { deriveSessionStacks } from './session-stack';

const EDGE_SHA = '1234567890abcdef1234567890abcdef12345678';
const OTHER_SHA = 'fedcba0987654321fedcba0987654321fedcba09';
const OBSERVED_AT = '2026-12-13T00:00:00Z';

function pr(number: number, overrides: Partial<StackPrInfo> = {}): StackPrInfo {
  return {
    number,
    url: `https://github.com/acme/widgets/pull/${number}`,
    state: 'open',
    ...overrides,
  };
}

function session(
  sessionId: string,
  overrides: Partial<StackSession> = {},
): StackSession {
  return { sessionId, workspaceCwd: '/repo', ...overrides };
}

/**
 * Upstream holds the edge binding #11 (`feat/up`) plus a newer open PR #12 on an
 * unrelated branch. The downstream is cut from `feat/up` at #11's head.
 */
function twoOpenBindings() {
  const upstream = session('up', {
    displayName: 'Upstream slice',
    worktree: { slug: 'up', path: '/wt/up', branch: 'feat/other' },
    prs: [
      pr(11, {
        headRefName: 'feat/up',
        baseRefName: 'main',
        activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
      }),
      pr(12, {
        headRefName: 'feat/other',
        baseRefName: 'main',
        activity: {
          observedAt: OBSERVED_AT,
          headSha: OTHER_SHA,
          checks: 'failing',
        },
      }),
    ],
  });
  const target = session('down', {
    displayName: 'Downstream slice',
    worktree: {
      slug: 'down',
      path: '/wt/down',
      branch: 'feat/down',
      baseBranch: 'feat/up',
      baseCommit: EDGE_SHA,
    },
    prs: [pr(21, { headRefName: 'feat/down', baseRefName: 'feat/up' })],
  });
  return { upstream, target, sessions: [upstream, target] };
}

describe('explicit session dependency', () => {
  const delivery = pr(11, {
    source: 'create',
    activity: { observedAt: OBSERVED_AT, checks: 'failing', headSha: EDGE_SHA },
  });
  const target = session('down', {
    dependsOnSessionIds: ['up'],
    prs: [pr(21, { baseRefName: 'main' })],
    baseCommit: OTHER_SHA,
  });

  it('carries only the delivery blockers, not a creation-relative sync', () => {
    const upstream = session('up', {
      prs: [delivery, pr(12, { source: 'review' })],
    });
    const page = [target, upstream];
    const lifecycle = deriveStackLifecycle(page, target)!;
    expect(lifecycle.upstreamPr).toBe(delivery);
    expect(lifecycle.state).toBe('upstream-blocked');
    expect(lifecycle.blockedReasons).toEqual(['checks-failing']);
    expect(buildStackSyncFollowUpPrompt(lifecycle, target)).toBeUndefined();
    expect(collectStackDownstream(page, upstream)).toEqual([
      { target, lifecycle },
    ]);
  });

  it.each(['main', undefined])(
    'does not infer retarget for base %s',
    (baseRefName) => {
      const merged = pr(11, { state: 'merged', headRefName: 'main' });
      const down = { ...target, prs: [pr(21, { baseRefName })] };
      const lifecycle = deriveStackLifecycle(
        [session('up', { prs: [merged] }), down],
        down,
      )!;
      expect(lifecycle.upstreamPr).toBe(merged);
      expect(lifecycle.state).toBe('unknown');
      expect(buildStackSyncFollowUpPrompt(lifecycle, down)).toBeUndefined();
    },
  );

  it.each(['merged', 'closed'] as const)(
    'ignores stale PR activity on a %s upstream',
    (state) => {
      const old = pr(11, {
        state,
        activity: {
          observedAt: OBSERVED_AT,
          checks: 'failing',
          reviewDecision: 'changes_requested',
          mergeable: 'conflicting',
        },
      });
      const lifecycle = deriveStackLifecycle(
        [session('up', { prs: [old] }), target],
        target,
      )!;
      expect(lifecycle.upstreamPr).toBe(old);
      expect(lifecycle.blockedReasons).toEqual([]);
      expect(lifecycle.state).toBe('unknown');
    },
  );

  it.each([
    [pr(11, { source: 'review' })],
    [pr(11, { role: 'review' })],
    [pr(11, { role: 'verify' })],
    [pr(11, { url: 'invalid' })],
    [pr(11, { url: 'https://github.com/acme/widgets/pull/11junk' })],
    [pr(11, { url: 'https://github.com/acme/other/pull/11' })],
    [delivery, pr(12, { state: 'merged' })],
    [delivery, pr(12, { url: 'invalid' })],
  ])('does not borrow an ineligible or ambiguous PR: %o', (...prs) => {
    const upstream = session('up', { prs });
    const lifecycle = deriveStackLifecycle([target, upstream], target)!;
    expect(lifecycle.upstream).toBe(upstream);
    expect(lifecycle.upstreamPr).toBeUndefined();
    expect(lifecycle.blockedReasons).toEqual([]);
  });

  it('keeps the open downstream delivery when a later binding only verifies', () => {
    const down = { ...target, prs: [pr(21), pr(22, { role: 'verify' })] };
    const upstream = session('up', { prs: [delivery] });
    const lifecycle = deriveStackLifecycle([down, upstream], down)!;
    expect(lifecycle.targetPr?.number).toBe(21);
    expect(lifecycle.state).toBe('upstream-blocked');
  });

  it('shows blockers before a downstream PR exists without offering sync', () => {
    const down = session('down', { dependsOnSessionIds: ['up'] });
    const upstream = session('up', { prs: [delivery] });
    const lifecycle = deriveStackLifecycle([down, upstream], down)!;
    expect(lifecycle.state).toBe('upstream-blocked');
    expect(lifecycle.blockedReasons).toEqual(['checks-failing']);
    expect(buildStackSyncFollowUpPrompt(lifecycle, down)).toBeUndefined();
  });

  it('ignores a review-only downstream binding', () => {
    const down = { ...target, prs: [pr(22, { role: 'review' })] };
    const upstream = session('up', { prs: [delivery] });
    const lifecycle = deriveStackLifecycle([down, upstream], down)!;
    expect(lifecycle.upstreamPr).toBe(delivery);
    expect(lifecycle.targetPr).toBeUndefined();
    expect(lifecycle.state).toBe('upstream-blocked');
  });

  it.each([
    ['up', 'up'],
    ['up', 'down'],
    ['up', ''],
  ])(
    'deduplicates declared dependencies, self ids, and empty ids: %o',
    (...dependsOnSessionIds) => {
      const down = { ...target, dependsOnSessionIds };
      const upstream = session('up', { prs: [delivery] });
      const lifecycle = deriveStackLifecycle([down, upstream], down)!;
      expect(lifecycle.upstreamPr).toBe(delivery);
      expect(lifecycle.state).toBe('upstream-blocked');
    },
  );

  it('treats legacy deliveries without state as active', () => {
    const legacyDown = pr(21);
    delete legacyDown.state;
    const legacyUp = pr(11, {
      activity: { observedAt: OBSERVED_AT, checks: 'failing' },
    });
    delete legacyUp.state;
    const down = { ...target, prs: [legacyDown] };
    const upstream = session('up', { prs: [legacyUp] });
    const lifecycle = deriveStackLifecycle([down, upstream], down)!;
    expect(lifecycle.upstreamPr).toBe(legacyUp);
    expect(lifecycle.blockedReasons).toEqual(['checks-failing']);
    expect(lifecycle.state).toBe('upstream-blocked');
  });

  it('prefers the active downstream delivery over a newer terminal one', () => {
    const down = { ...target, prs: [pr(21), pr(22, { state: 'merged' })] };
    const upstream = session('up', { prs: [delivery] });
    const lifecycle = deriveStackLifecycle([down, upstream], down)!;
    expect(lifecycle.targetPr?.number).toBe(21);
    expect(lifecycle.state).toBe('upstream-blocked');
  });

  it('keeps the newest terminal delivery as targetPr for display', () => {
    const down = {
      ...target,
      prs: [pr(21, { state: 'merged' }), pr(22, { state: 'closed' })],
    };
    const upstream = session('up', { prs: [delivery] });
    const lifecycle = deriveStackLifecycle([down, upstream], down)!;
    expect(lifecycle.targetPr?.number).toBe(22);
    expect(lifecycle.state).toBe('unknown');
  });

  it('ignores non-string dependency ids alongside a valid upstream', () => {
    const down = {
      ...target,
      dependsOnSessionIds: ['up', 123] as unknown as string[],
    };
    const upstream = session('up', { prs: [delivery] });
    expect(deriveStackLifecycle([down, upstream], down)?.upstreamPr).toBe(
      delivery,
    );
  });

  it('does not bind when the declared upstream id appears twice', () => {
    const upstream = session('up', { prs: [delivery] });
    const page = [target, upstream, { ...upstream }];
    const lifecycle = deriveStackLifecycle(page, target)!;
    expect(lifecycle.upstreamPr).toBeUndefined();
    expect(lifecycle.blockedReasons).toEqual([]);
    expect(lifecycle.state).toBe('unknown');
  });

  it('ignores malformed dependency metadata without throwing', () => {
    const down = {
      ...target,
      dependsOnSessionIds: 'up' as unknown as string[],
    };
    const upstream = session('up', { prs: [delivery] });
    expect(deriveStackLifecycle([down, upstream], down)).toBeUndefined();
  });

  it('excludes declared upstreams from downstreams in a dependency cycle', () => {
    const a = session('a', {
      dependsOnSessionIds: ['b', 'c'],
      prs: [delivery],
    });
    const b = session('b');
    const c = session('c', {
      dependsOnSessionIds: ['a'],
      prs: [pr(21, { baseRefName: 'main' })],
    });
    expect(collectStackDownstream([a, b, c], a)).toEqual([]);
  });

  it('follows every declared dependency path when excluding a longer cycle', () => {
    const a = session('a', {
      dependsOnSessionIds: ['b', 'c'],
      prs: [
        pr(11, {
          activity: { observedAt: OBSERVED_AT, checks: 'failing' },
        }),
      ],
    });
    const b = session('b');
    const c = session('c', { dependsOnSessionIds: ['d'] });
    const d = session('d', {
      dependsOnSessionIds: ['a'],
      prs: [pr(21, { baseRefName: 'main' })],
    });
    expect(collectStackDownstream([a, b, c, d], a)).toEqual([]);
  });

  it('keeps a real downstream when the longer dependency path is acyclic', () => {
    const a = session('a', {
      dependsOnSessionIds: ['b', 'c'],
      prs: [
        pr(11, {
          activity: { observedAt: OBSERVED_AT, checks: 'failing' },
        }),
      ],
    });
    const b = session('b');
    const c = session('c');
    const d = session('d', {
      dependsOnSessionIds: ['a'],
      prs: [pr(21, { baseRefName: 'main' })],
    });
    expect(
      collectStackDownstream([a, b, c, d], a).map(
        (item) => item.target.sessionId,
      ),
    ).toEqual(['d']);
  });

  it('traverses duplicate dependency records with different declared paths', () => {
    const a = session('a', {
      dependsOnSessionIds: ['x'],
      prs: [
        pr(11, {
          activity: { observedAt: OBSERVED_AT, checks: 'failing' },
        }),
      ],
    });
    const x1 = session('x', { dependsOnSessionIds: ['d'] });
    const x2 = session('x', { dependsOnSessionIds: ['y'] });
    const d = session('d', {
      dependsOnSessionIds: ['a'],
      prs: [pr(21, { baseRefName: 'main' })],
    });
    const y = session('y', {
      dependsOnSessionIds: ['a'],
      prs: [pr(22, { baseRefName: 'main' })],
    });
    expect(collectStackDownstream([a, x2, x1, d, y], a)).toEqual([]);
    expect(collectStackDownstream([a, x1, x2, d, y], a)).toEqual([]);
  });

  it('does not treat a weaker-evidence upstream as a downstream', () => {
    const a = session('a', {
      hasTurnError: true,
      worktree: {
        slug: 'a',
        path: '/wt/a',
        branch: 'feat/a-work',
        baseBranch: 'feat/u2',
      },
      prs: [pr(11, { headRefName: 'feat/a', baseRefName: 'feat/u1' })],
    });
    const u1 = session('u1', {
      worktree: { slug: 'u1', path: '/wt/u1', branch: 'feat/u1' },
      prs: [pr(12, { headRefName: 'feat/u1', baseRefName: 'main' })],
    });
    const u2 = session('u2', {
      worktree: {
        slug: 'u2',
        path: '/wt/u2',
        branch: 'feat/u2',
        baseBranch: 'feat/a-work',
      },
    });
    expect(
      deriveSessionStacks([a, u1, u2]).get('a')?.upstreamSessionIds,
    ).toContain('u2');
    expect(collectStackDownstream([a, u1, u2], a)).toEqual([]);
  });

  it('excludes transitive upstreams across mixed evidence', () => {
    const a = session('a', {
      worktree: {
        slug: 'a',
        path: '/wt/a',
        branch: 'feat/a-work',
        baseBranch: 'feat/u2',
      },
      prs: [
        pr(11, {
          headRefName: 'feat/a',
          baseRefName: 'feat/u1',
          activity: { observedAt: OBSERVED_AT, checks: 'failing' },
        }),
      ],
    });
    const u1 = session('u1', {
      worktree: { slug: 'u1', path: '/wt/u1', branch: 'feat/u1' },
      prs: [pr(12, { headRefName: 'feat/u1', baseRefName: 'main' })],
    });
    const u2 = session('u2', {
      worktree: { slug: 'u2', path: '/wt/u2', branch: 'feat/u2' },
      dependsOnSessionIds: ['y'],
    });
    const y = session('y', {
      dependsOnSessionIds: ['a'],
      prs: [pr(21, { baseRefName: 'main' })],
    });
    expect(collectStackDownstream([a, u1, u2, y], a)).toEqual([]);
    // Reversing the id tie-break changes which edge the sidebar drops.
    const z = { ...u2, sessionId: 'z' };
    expect(collectStackDownstream([a, u1, z, y], a)).toEqual([]);
    const independent = { ...z, dependsOnSessionIds: [] };
    expect(
      collectStackDownstream([a, u1, independent, y], a).map(
        (item) => item.target.sessionId,
      ),
    ).toEqual(['y']);
  });

  it('ignores a path through another workspace when excluding cycles', () => {
    const a = session('a', {
      prs: [{ ...delivery, baseRefName: 'feat/other' }],
    });
    const other = session('other', {
      workspaceCwd: '/other',
      prs: [pr(12, { headRefName: 'feat/other', baseRefName: 'feat/down' })],
    });
    const down = session('down', {
      dependsOnSessionIds: ['a'],
      prs: [pr(21, { headRefName: 'feat/down', baseRefName: 'main' })],
    });
    expect(
      collectStackDownstream([a, other, down], a).map((item) => item.target),
    ).toEqual([down]);
  });

  it('normalizes whitespace around PR base refs across both derivations', () => {
    const upstream = session('up', {
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
      prs: [
        pr(11, {
          headRefName: '  feat/up  ',
          baseRefName: 'main',
          activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
        }),
      ],
    });
    const target = session('down', {
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'main',
        baseCommit: OTHER_SHA,
      },
      prs: [
        pr(21, {
          state: 'closed',
          headRefName: 'feat/down',
          baseRefName: 'feat/up',
        }),
        pr(22, { headRefName: 'feat/down', baseRefName: '   ' }),
      ],
    });
    expect(deriveSessionStacks([upstream, target]).has('down')).toBe(true);
    expect(
      deriveStackLifecycle([upstream, target], target)?.upstream.sessionId,
    ).toBe('up');

    target.prs = [
      pr(22, { headRefName: 'feat/down', baseRefName: '  feat/up  ' }),
    ];
    expect(deriveSessionStacks([upstream, target]).has('down')).toBe(true);
    expect(
      deriveStackLifecycle([upstream, target], target)?.upstream.sessionId,
    ).toBe('up');
  });

  it('normalizes whitespace around worktree and plain branch fields', () => {
    const upstream = session('up', {
      branch: { name: '  feat/up  ', baseBranch: 'main' },
    });
    const target = session('down', {
      branch: { name: ' feat/down ', baseBranch: '  feat/up  ' },
    });
    expect(deriveSessionStacks([upstream, target]).has('down')).toBe(true);
    expect(
      deriveStackLifecycle([upstream, target], target)?.upstream.sessionId,
    ).toBe('up');

    const worktreeUpstream = session('up', {
      worktree: {
        slug: 'up',
        path: '/wt/up',
        branch: '  feat/up  ',
        baseBranch: 'main',
      },
    });
    const worktreeTarget = session('down', {
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: ' feat/down ',
        baseBranch: '  feat/up  ',
      },
    });
    expect(
      deriveSessionStacks([worktreeUpstream, worktreeTarget]).has('down'),
    ).toBe(true);
    expect(
      deriveStackLifecycle([worktreeUpstream, worktreeTarget], worktreeTarget)
        ?.upstream.sessionId,
    ).toBe('up');
  });

  it('stops PR base lookup when the latest delivery URL is unrecognized', () => {
    const upstream = session('up', {
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
      prs: [
        pr(11, {
          headRefName: 'feat/up',
          baseRefName: 'main',
          activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
        }),
      ],
    });
    const target = session('down', {
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'main',
        baseCommit: OTHER_SHA,
      },
      prs: [
        pr(21, {
          state: 'closed',
          headRefName: 'feat/down',
          baseRefName: 'feat/up',
        }),
        pr(22, {
          headRefName: 'feat/down',
          baseRefName: 'main',
          url: 'https://github.com/acme/widgets/pull/22.diff',
        }),
      ],
    });
    expect(deriveStackLifecycle([upstream, target], target)).toBeUndefined();
    expect(deriveSessionStacks([upstream, target]).size).toBe(0);
  });

  it.each(['merged', 'closed'] as const)(
    'does not offer blockers for a %s downstream delivery',
    (state) => {
      const down = { ...target, prs: [pr(21, { state })] };
      const upstream = session('up', { prs: [delivery] });
      const lifecycle = deriveStackLifecycle([down, upstream], down)!;
      expect(lifecycle.state).toBe('unknown');
      expect(collectStackDownstream([down, upstream], upstream)).toEqual([]);
    },
  );

  it.each([
    [pr(22, { url: 'invalid' })],
    [pr(22, { url: 'https://github.com/acme/other/pull/22' }), pr(21)],
    [pr(21), pr(22, { url: 'https://github.com/acme/other/pull/22' })],
  ])('rejects foreign or invalid downstream deliveries: %o', (...prs) => {
    const down = { ...target, prs };
    const upstream = session('up', { prs: [delivery] });
    expect(
      deriveStackLifecycle([down, upstream], down)?.upstreamPr,
    ).toBeUndefined();
  });

  it('normalizes the repository across http and https', () => {
    const upstream = pr(11, {
      url: 'http://github.com/acme/widgets/pull/11',
      activity: { observedAt: OBSERVED_AT, checks: 'failing' },
    });
    const down = {
      ...target,
      prs: [pr(21, { url: 'https://github.com/acme/widgets/pull/21/files' })],
    };
    const lifecycle = deriveStackLifecycle(
      [down, session('up', { prs: [upstream] })],
      down,
    )!;
    expect(lifecycle.upstreamPr).toBe(upstream);
    expect(lifecycle.state).toBe('upstream-blocked');
  });

  it.each([
    [pr(11, { url: 'invalid' }), []],
    [pr(11, { url: 'invalid' }), [pr(21, { url: 'invalid' })]],
    [pr(11, { url: 'https://github.com/acme/widgets/pull/11junk' }), []],
    [pr(11, { url: 'https://github.com/acme/widgets/pull/11/bogus' }), []],
    [pr(11, { url: 'ftp://github.com/acme/widgets/pull/11' }), []],
  ])('requires a valid upstream delivery repository: %o', (bad, prs) => {
    const down = { ...target, prs };
    const lifecycle = deriveStackLifecycle(
      [down, session('up', { prs: [bad] })],
      down,
    )!;
    expect(lifecycle.upstreamPr).toBeUndefined();
    expect(lifecycle.state).toBe('unknown');
  });

  it('does not leak session blockers from a multi-upstream graph', () => {
    const upA = session('up-a', { hasTurnError: true, prs: [delivery] });
    const upB = session('up-b');
    const down = { ...target, dependsOnSessionIds: ['up-a', 'up-b'] };
    const lifecycle = deriveStackLifecycle([down, upA, upB], down)!;
    expect(lifecycle.upstreamPr).toBeUndefined();
    expect(lifecycle.blockedReasons).toEqual([]);
    expect(lifecycle.state).toBe('unknown');
  });

  it('does not assume the only visible dependency is the only upstream', () => {
    const down = { ...target, dependsOnSessionIds: ['up', 'missing'] };
    const upstream = session('up', { prs: [delivery] });
    const lifecycle = deriveStackLifecycle([down, upstream], down)!;
    expect(lifecycle.upstreamPr).toBeUndefined();
    expect(lifecycle.blockedReasons).toEqual([]);
    expect(lifecycle.state).toBe('unknown');
  });
});

describe('the edge binding drives the verdict', () => {
  it('ignores a review-source binding when naming the target base', () => {
    const upstream = session('up', {
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
      prs: [
        pr(11, {
          headRefName: 'feat/up',
          baseRefName: 'main',
          activity: { observedAt: OBSERVED_AT, checks: 'failing' },
        }),
      ],
    });
    const target = session('down', {
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'main',
      },
      prs: [
        pr(21, {
          source: 'review',
          headRefName: 'feat/down',
          baseRefName: 'feat/up',
        }),
      ],
    });
    expect(deriveStackLifecycle([upstream, target], target)).toBeUndefined();
  });

  it('prefers an open target PR over a newer merged one on a branch edge', () => {
    const upstream = session('up', {
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
      prs: [
        pr(11, {
          headRefName: 'feat/up',
          baseRefName: 'main',
          activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
        }),
      ],
    });
    const target = session('down', {
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'feat/up',
        baseCommit: OTHER_SHA,
      },
      prs: [
        pr(21, { headRefName: 'feat/down', baseRefName: 'feat/up' }),
        pr(22, {
          headRefName: 'feat/down',
          baseRefName: 'feat/up',
          state: 'merged',
        }),
      ],
    });
    const lifecycle = deriveStackLifecycle([upstream, target], target)!;
    expect(lifecycle.targetPr?.number).toBe(21);
    expect(lifecycle.state).toBe('upstream-updated-stale');
  });

  it('treats a legacy downstream binding as in flight on a branch edge', () => {
    const { target, sessions } = twoOpenBindings();
    const legacy = pr(target.prs![0]!.number, {
      headRefName: 'feat/down',
      baseRefName: 'feat/up',
    });
    delete legacy.state;
    const down = {
      ...target,
      worktree: { ...target.worktree!, baseCommit: OTHER_SHA },
      prs: [legacy],
    };
    const lifecycle = deriveStackLifecycle([sessions[0]!, down], down)!;
    expect(lifecycle.state).toBe('upstream-updated-stale');
  });

  it('reports up-to-date when the matched binding head equals the base', () => {
    const { target, sessions } = twoOpenBindings();

    const lifecycle = deriveStackLifecycle(sessions, target);

    expect(lifecycle?.state).toBe('up-to-date');
    expect(lifecycle?.upstreamPr?.number).toBe(11);
    expect(lifecycle?.upstreamHeadSha).toBe(EDGE_SHA);
  });

  it('never names the unrelated branch in the follow-up', () => {
    const { target, sessions } = twoOpenBindings();
    const lifecycle = deriveStackLifecycle(sessions, target)!;

    const prompt = buildStackSyncFollowUpPrompt(lifecycle, target);

    // Up to date has no sync action at all; had the newer open PR driven the
    // verdict this would be a stale prompt naming `feat/other`.
    expect(prompt).toBeUndefined();
    expect(lifecycle.upstreamPr?.headRefName).toBe('feat/up');
    expect(lifecycle.targetPr?.baseRefName).toBe('feat/up');
  });

  it('takes blockers from the matched binding, not the unrelated PR', () => {
    const { upstream, target, sessions } = twoOpenBindings();

    expect(deriveStackLifecycle(sessions, target)?.blockedReasons).toEqual([]);
    expect(collectStackDownstream(sessions, upstream)).toEqual([]);
  });

  it.each([
    { source: 'review' as const },
    { role: 'review' as const },
    { role: 'verify' as const },
  ])(
    'keeps a terminal delivery when a newer %o binding is active on a PR edge',
    (tag) => {
      const upstream = session('up', {
        worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
        prs: [
          pr(11, {
            headRefName: 'feat/up',
            baseRefName: 'main',
            activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
          }),
        ],
      });
      const target = session('down', {
        worktree: {
          slug: 'down',
          path: '/wt/down',
          branch: 'feat/down',
          baseBranch: 'feat/up',
        },
        prs: [
          pr(21, {
            headRefName: 'feat/down',
            baseRefName: 'feat/up',
            state: 'merged',
          }),
          {
            ...pr(22, {
              headRefName: 'feat/down',
              baseRefName: 'feat/up',
            }),
            ...tag,
          },
        ],
      });

      const lifecycle = deriveStackLifecycle([upstream, target], target)!;
      expect(lifecycle.targetPr?.number).toBe(21);
    },
  );
});

describe('a Git edge never borrows an unrelated PR', () => {
  /**
   * The edge is the Git branch, the downstream sits at that branch's head, and
   * the upstream also holds a newer open PR on unrelated work.
   */
  function gitEdgeWithUnrelatedPr(movedBranch?: string) {
    const upstream = session('up', {
      worktree: {
        slug: 'up',
        path: '/wt/up',
        branch: movedBranch ?? 'feat/up',
      },
      prs: [
        pr(11, {
          headRefName: 'feat/up',
          baseRefName: 'main',
          activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
        }),
        pr(12, {
          headRefName: 'feat/other',
          baseRefName: 'main',
          activity: { observedAt: OBSERVED_AT, headSha: OTHER_SHA },
        }),
      ],
    });
    const target = session('down', {
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'feat/up',
        baseCommit: EDGE_SHA,
      },
    });
    return { target, sessions: [upstream, target] };
  }

  it('attaches the binding whose head names the edge branch', () => {
    const { target, sessions } = gitEdgeWithUnrelatedPr();

    const lifecycle = deriveStackLifecycle(sessions, target);

    expect(lifecycle?.upstreamPr?.number).toBe(11);
    expect(lifecycle?.state).toBe('up-to-date');
    expect(buildStackSyncFollowUpPrompt(lifecycle!, target)).toBeUndefined();
  });

  it('offers no verdict when no binding head names the edge branch', () => {
    // The upstream's only PRs sit on other branches, so the Git edge has no
    // binding to attach. Borrowing the newest open PR would produce a stale
    // verdict and a rebase onto `feat/other`.
    const upstream = session('up', {
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
      prs: [
        pr(12, {
          headRefName: 'feat/other',
          baseRefName: 'main',
          activity: { observedAt: OBSERVED_AT, headSha: OTHER_SHA },
        }),
      ],
    });
    const target = session('down', {
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'feat/up',
        baseCommit: EDGE_SHA,
      },
    });

    const lifecycle = deriveStackLifecycle([upstream, target], target);

    expect(lifecycle?.upstream.sessionId).toBe('up');
    expect(lifecycle?.upstreamPr).toBeUndefined();
    expect(lifecycle?.state).toBe('unknown');
    expect(buildStackSyncFollowUpPrompt(lifecycle!, target)).toBeUndefined();
  });

  it.each([
    { source: 'review' as const },
    { role: 'review' as const },
    { role: 'verify' as const },
  ])('never attaches a PR the upstream did not deliver: %o', (tag) => {
    // A review or verification binding names somebody else's branch. Attaching
    // it would drive the verdict from work this session never delivered.
    const upstream = session('up', {
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
      prs: [
        {
          ...pr(77, {
            headRefName: 'feat/up',
            baseRefName: 'main',
            activity: { observedAt: OBSERVED_AT, headSha: OTHER_SHA },
          }),
          ...tag,
        },
      ],
    });
    const target = session('down', {
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'feat/up',
        baseCommit: EDGE_SHA,
      },
    });

    const lifecycle = deriveStackLifecycle([upstream, target], target);

    expect(lifecycle?.upstream.sessionId).toBe('up');
    expect(lifecycle?.upstreamPr).toBeUndefined();
    expect(lifecycle?.state).toBe('unknown');
  });

  it('offers no verdict at all once the upstream moved off the edge branch', () => {
    const { target, sessions } = gitEdgeWithUnrelatedPr('feat/up2');

    // The Git edge no longer holds and the target publishes no PR base, so no
    // tier names an upstream. Borrowing the newest open PR would have produced
    // a stale verdict pointing at `feat/other`.
    expect(deriveStackLifecycle(sessions, target)).toBeUndefined();
  });
});

describe('an absent upstream head ref removes a tier, not creates a warning', () => {
  it('stops asking for a retarget once the downstream targets another base', () => {
    const upstream = session('up', {
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
      prs: [
        pr(11, {
          // A merged binding never re-enters the refresh sweep, so its head ref
          // can stay absent permanently.
          headRefName: undefined,
          baseRefName: 'main',
          state: 'merged',
          activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
        }),
      ],
    });
    const target = session('down', {
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'feat/up',
        baseCommit: OTHER_SHA,
      },
      prs: [pr(21, { headRefName: 'feat/down', baseRefName: 'main' })],
    });

    expect(deriveStackLifecycle([upstream, target], target)?.state).not.toBe(
      'upstream-merged-retarget',
    );
  });
});

describe('the merged prompt matches the downstream it addresses', () => {
  function mergedUpstream(target: StackSession) {
    const upstream = session('up', {
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
      prs: [
        pr(11, {
          headRefName: 'feat/up',
          baseRefName: 'main',
          state: 'merged',
          activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
        }),
      ],
    });
    return { upstream, sessions: [upstream, target] };
  }

  it('asks a PR-less downstream to rebase only', () => {
    const target = session('down', {
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'feat/up',
        baseCommit: OTHER_SHA,
      },
    });
    const { sessions } = mergedUpstream(target);

    const lifecycle = deriveStackLifecycle(sessions, target)!;
    expect(lifecycle.state).toBe('upstream-merged-retarget');
    expect(lifecycle.targetPr).toBeUndefined();
    const prompt = buildStackSyncFollowUpPrompt(lifecycle, target)!;

    expect(prompt).toContain('Rebase this branch onto origin/main');
    expect(prompt).not.toContain('retarget');
  });

  it('still asks a downstream with a PR to retarget it', () => {
    const target = session('down', {
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'feat/up',
        baseCommit: OTHER_SHA,
      },
      prs: [pr(21, { headRefName: 'feat/down', baseRefName: 'feat/up' })],
    });
    const { sessions } = mergedUpstream(target);

    const lifecycle = deriveStackLifecycle(sessions, target)!;
    const prompt = buildStackSyncFollowUpPrompt(lifecycle, target)!;

    expect(prompt).toContain('3. Rebase this branch onto origin/main.');
    expect(prompt).toContain(
      "5. Report the result and stop. Wait for explicit human confirmation before pushing or changing any GitHub PR base; once the user confirms, push the rebased branch and retarget this PR's base to main.",
    );
    expect(prompt.indexOf("retarget this PR's base to main")).toBeGreaterThan(
      prompt.indexOf('4. Run the targeted checks'),
    );
  });
});

describe('shared PR repository parsing', () => {
  it.each([
    ['https://github.com/acme/widgets/pull/1', true],
    ['https://github.com/acme/widgets/pull/1/files', true],
    ['https://github.com/acme/widgets/pull/1/commits', true],
    ['HTTPS://github.com/acme/widgets/pull/1/checks?tab=ci', true],
    ['https://github.com/acme/widgets/pull/1/checks?tab=ci', true],
    ['https://github.com/acme/widgets/pull/2', false],
    ['https://user@github.com/acme/widgets/pull/1', false],
    ['https://github.com/acme/widgets/pull/1/checks/123', false],
    ['https://github.com/acme/widgets/pull/2/checks', false],
    ['https://user@github.com/acme/widgets/pull/1/checks', false],
    ['https://github.com/acme/widgets/pull/1/', true],
    ['http://github.com/Acme/Widgets/pull/1/files', true],
    ['https://github.com/acme/widgets/pull/1?diff=split', true],
    ['https://github.com/acme/widgets/pull/1junk', false],
    ['https://github.com/acme/widgets/pull/1/bogus', false],
    ['https://github.com/acme/widgets/pull/1/files/extra', false],
    ['https://github.com/acme/widgets/pull/1.diff', true],
    ['https://github.com/acme/widgets/pull/1.patch', true],
    ['ftp://github.com/acme/widgets/pull/1', false],
    ['not-a-url', false],
  ])(
    'accepts the same repository URLs in both derivations: %s -> %s',
    (url, valid) => {
      const upstream = session('up', {
        worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
        prs: [
          pr(1, {
            url,
            headRefName: 'feat/up',
            baseRefName: 'main',
            activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
          }),
        ],
      });
      const target = session('down', {
        worktree: {
          slug: 'down',
          path: '/wt/down',
          branch: 'feat/down',
          baseBranch: 'main',
        },
        prs: [
          pr(2, {
            headRefName: 'feat/down',
            baseRefName: 'feat/up',
            activity: { observedAt: OBSERVED_AT, headSha: OTHER_SHA },
          }),
        ],
      });

      const stacked = deriveSessionStacks([upstream, target]).size > 0;
      const lifecycle = deriveStackLifecycle([upstream, target], target);
      expect(stacked).toBe(valid);
      expect(lifecycle !== undefined).toBe(valid);
      if (lifecycle) expect(lifecycle.upstreamPr?.url).toBe(url);
    },
  );
});

describe('explicit PR dependency', () => {
  it('resolves the upstream from dependsOnPrs when both PRs target main', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
      activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'main',
          dependsOnPrs: [{ number: 11, url: upstreamPr.url }],
          activity: { observedAt: OBSERVED_AT, headSha: OTHER_SHA },
        }),
      ],
    });

    const lifecycle = deriveStackLifecycle([upstream, target], target);
    expect(lifecycle?.upstream.sessionId).toBe('up');
    expect(lifecycle?.upstreamPr).toBe(upstreamPr);
    expect(lifecycle?.dependencyOnly).toBe(true);
    expect(lifecycle?.state).toBe('unknown');
    expect(buildStackSyncFollowUpPrompt(lifecycle!, target)).toBeUndefined();
    expect(deriveSessionStacks([upstream, target]).get('down')).toBeDefined();
  });

  it('keeps blockers for multiple declaring PRs and duplicate owner bindings', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
      activity: {
        observedAt: OBSERVED_AT,
        headSha: EDGE_SHA,
        checks: 'failing',
      },
    });
    const upstream = session('up', { prs: [upstreamPr, upstreamPr] });
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'main',
          dependsOnPrs: [{ number: 11, url: upstreamPr.url }],
        }),
        pr(22, {
          source: 'create',
          headRefName: 'feat/down-2',
          baseRefName: 'main',
          dependsOnPrs: [{ number: 11, url: upstreamPr.url }],
        }),
      ],
    });

    const lifecycle = deriveStackLifecycle([upstream, target], target);
    expect(lifecycle?.upstream.sessionId).toBe('up');
    expect(lifecycle?.dependencyOnly).toBe(true);
    expect(lifecycle?.state).toBe('upstream-blocked');
    expect(lifecycle?.blockedReasons).toEqual(['checks-failing']);
  });

  it('prefers a valid explicit PR declaration over branch inference', () => {
    const declaredPr = pr(13, {
      source: 'create',
      headRefName: 'feat/dep',
      baseRefName: 'main',
    });
    const decoyPr = pr(99, {
      source: 'create',
      headRefName: 'feat/ref',
      baseRefName: 'main',
      activity: {
        observedAt: OBSERVED_AT,
        headSha: EDGE_SHA,
        checks: 'failing',
      },
    });
    const declared = session('declared', { prs: [declaredPr] });
    const decoy = session('decoy', { prs: [decoyPr] });
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'feat/ref',
          dependsOnPrs: [{ number: 13, url: declaredPr.url }],
        }),
      ],
    });

    const lifecycle = deriveStackLifecycle([decoy, declared, target], target);
    expect(lifecycle?.upstream.sessionId).toBe('declared');
    expect(lifecycle?.upstreamPr).toBe(declaredPr);
  });

  it('suppresses branch inference for an active explicit clear marker', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/ref',
      baseRefName: 'main',
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'feat/ref',
          dependsOnPrsUpdatedAt: OBSERVED_AT,
        }),
      ],
    });
    expect(deriveStackLifecycle([upstream, target], target)).toBeUndefined();
  });

  it('keeps a declared session dependency after an explicit PR clear marker', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
    });
    const decoyPr = pr(99, {
      source: 'create',
      headRefName: 'feat/decoy',
      baseRefName: 'main',
      activity: {
        observedAt: OBSERVED_AT,
        headSha: EDGE_SHA,
        checks: 'failing',
      },
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const decoy = session('decoy', { prs: [decoyPr] });
    const target = session('down', {
      dependsOnSessionIds: ['up'],
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'feat/decoy',
          dependsOnPrsUpdatedAt: OBSERVED_AT,
        }),
      ],
    });
    const lifecycle = deriveStackLifecycle([upstream, decoy, target], target);
    expect(lifecycle?.upstream.sessionId).toBe('up');
    expect(lifecycle?.blockedReasons).toEqual([]);
    expect(
      deriveSessionStacks([upstream, decoy, target]).get('down')
        ?.upstreamSessionIds,
    ).toEqual(['up']);
  });

  it('does not let a clear marker veto a valid sibling PR declaration', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'feat/up',
          dependsOnPrsUpdatedAt: OBSERVED_AT,
        }),
        pr(22, {
          source: 'create',
          headRefName: 'feat/down-2',
          baseRefName: 'main',
          dependsOnPrs: [{ number: 11, url: upstreamPr.url }],
        }),
      ],
    });
    const lifecycle = deriveStackLifecycle([upstream, target], target);
    expect(lifecycle?.upstream.sessionId).toBe('up');
    expect(lifecycle?.upstreamPr).toBe(upstreamPr);
    expect(
      deriveSessionStacks([upstream, target]).get('down')?.upstreamSessionIds,
    ).toEqual(['up']);
  });

  it('treats conflicting snapshots of the same upstream PR as ambiguous', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      state: 'merged',
      headRefName: 'feat/up',
      baseRefName: 'main',
      activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
    });
    const alias = {
      ...upstreamPr,
      url: `${upstreamPr.url}?view=1`,
      state: 'open' as const,
    };
    for (const prs of [
      [upstreamPr, alias],
      [alias, upstreamPr],
    ]) {
      const upstream = session('up', { prs });
      const target = session('down', {
        prs: [
          pr(21, {
            source: 'create',
            headRefName: 'feat/down',
            baseRefName: 'feat/up',
            dependsOnPrs: [{ number: 11, url: upstreamPr.url }],
          }),
        ],
      });
      const lifecycle = deriveStackLifecycle([upstream, target], target);
      expect(lifecycle?.state).toBe('unknown');
      expect(lifecycle?.blockedReasons).toEqual([]);
      expect(buildStackSyncFollowUpPrompt(lifecycle!, target)).toBeUndefined();
    }
  });

  it('treats conflicting activity snapshots for one upstream PR as ambiguous', () => {
    const passing = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
      activity: {
        observedAt: OBSERVED_AT,
        headSha: EDGE_SHA,
        checks: 'passing',
      },
    });
    const failing = {
      ...passing,
      activity: { ...passing.activity!, checks: 'failing' as const },
    };
    for (const prs of [
      [passing, failing],
      [failing, passing],
    ]) {
      const upstream = session('up', { prs });
      const target = session('down', {
        prs: [
          pr(21, {
            source: 'create',
            headRefName: 'feat/down',
            baseRefName: 'feat/up',
            dependsOnPrs: [{ number: 11, url: passing.url }],
          }),
        ],
      });
      const lifecycle = deriveStackLifecycle([upstream, target], target);
      expect(lifecycle?.state).toBe('unknown');
      expect(lifecycle?.blockedReasons).toEqual([]);
      expect(buildStackSyncFollowUpPrompt(lifecycle!, target)).toBeUndefined();
    }
  });

  it('treats draft declarations as active consistently', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const cleared = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          state: 'draft' as never,
          headRefName: 'feat/down',
          baseRefName: 'feat/up',
          dependsOnPrsUpdatedAt: OBSERVED_AT,
        }),
      ],
    });
    expect(deriveStackLifecycle([upstream, cleared], cleared)).toBeUndefined();
    expect(deriveSessionStacks([upstream, cleared]).size).toBe(0);

    const declared = session('down-declared', {
      prs: [
        pr(22, {
          source: 'create',
          state: 'draft' as never,
          headRefName: 'feat/down-2',
          baseRefName: 'main',
          dependsOnPrs: [{ number: 11, url: upstreamPr.url }],
        }),
      ],
    });
    expect(
      deriveStackLifecycle([upstream, declared], declared)?.upstream.sessionId,
    ).toBe('up');
    expect(
      deriveSessionStacks([upstream, declared]).get('down-declared')
        ?.upstreamSessionIds,
    ).toEqual(['up']);
  });

  it('lets a terminal explicit declaration suppress branch inference', () => {
    const realPr = pr(12, {
      source: 'create',
      headRefName: 'feat/real',
      baseRefName: 'main',
    });
    const decoyPr = pr(11, {
      source: 'create',
      headRefName: 'feat/decoy',
      baseRefName: 'main',
    });
    const target = session('down', {
      prs: [
        pr(20, {
          source: 'create',
          state: 'merged',
          headRefName: 'old',
          baseRefName: 'feat/decoy',
          dependsOnPrs: [{ number: 12, url: realPr.url }],
        }),
      ],
    });
    const u1 = session('u1', { prs: [decoyPr] });
    const u2 = session('u2', { prs: [realPr] });
    const lifecycle = deriveStackLifecycle([u1, u2, target], target);
    expect(lifecycle?.upstream.sessionId).toBe('u2');
    expect(lifecycle?.dependencyOnly).toBe(true);
    expect(
      deriveSessionStacks([u1, u2, target]).get('down')?.upstreamSessionIds,
    ).toEqual(['u2']);
  });

  it('treats a referenced PR owned by the target and another session as ambiguous', () => {
    const shared = pr(21, {
      source: 'create',
      headRefName: 'feat/shared',
      baseRefName: 'main',
      activity: {
        observedAt: OBSERVED_AT,
        headSha: EDGE_SHA,
        checks: 'failing',
      },
    });
    const down = session('down', {
      prs: [
        shared,
        pr(22, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'main',
          dependsOnPrs: [{ number: 21, url: shared.url }],
        }),
      ],
    });
    const extra = session('extra', { prs: [shared] });
    expect(deriveStackLifecycle([down, extra], down)).toBeUndefined();
    expect(deriveSessionStacks([down, extra]).size).toBe(0);
    expect(collectStackDownstream([down, extra], extra)).toEqual([]);
  });

  it('rejects malformed owner numbers and malformed PR arrays safely', () => {
    const malformedOwner = {
      ...pr(11, {
        source: 'create',
        headRefName: 'feat/up',
        baseRefName: 'main',
      }),
      number: '11' as never,
    };
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'main',
          dependsOnPrs: [
            {
              number: 11,
              url: 'https://github.com/acme/widgets/pull/11',
            },
          ],
        }),
      ],
    });
    expect(
      deriveStackLifecycle(
        [session('up', { prs: [malformedOwner] }), target],
        target,
      ),
    ).toBeUndefined();
    expect(
      deriveSessionStacks([session('up', { prs: [malformedOwner] }), target])
        .size,
    ).toBe(0);
    expect(
      deriveSessionStacks([
        session('bad', { prs: [null as never] }),
        session('bad-object', { prs: {} as never }),
      ]).size,
    ).toBe(0);
  });

  it('drops branch-derived stack edges after an active PR clear marker', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'feat/up',
          dependsOnPrsUpdatedAt: OBSERVED_AT,
        }),
      ],
    });
    expect(deriveSessionStacks([upstream, target]).size).toBe(0);
    expect(deriveStackLifecycle([upstream, target], target)).toBeUndefined();
  });

  it('keeps Git stack evidence when an explicit dependency mirrors the base branch', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
      activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const target = session('down', {
      baseCommit: OTHER_SHA,
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'feat/up',
          dependsOnPrs: [{ number: 11, url: upstreamPr.url }],
          activity: { observedAt: OBSERVED_AT, headSha: OTHER_SHA },
        }),
      ],
    });
    const lifecycle = deriveStackLifecycle([upstream, target], target);
    expect(lifecycle?.dependencyOnly).toBeUndefined();
    expect(lifecycle?.state).toBe('upstream-updated-stale');
    expect(buildStackSyncFollowUpPrompt(lifecycle!, target)).toBeDefined();
  });

  it('uses an older open declaring PR instead of a branch decoy', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
    });
    const decoyPr = pr(99, {
      source: 'create',
      headRefName: 'feat/decoy',
      baseRefName: 'main',
      activity: {
        observedAt: OBSERVED_AT,
        headSha: EDGE_SHA,
        checks: 'failing',
      },
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const decoy = session('decoy', { prs: [decoyPr] });
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'feat/decoy',
          dependsOnPrs: [{ number: 11, url: upstreamPr.url }],
        }),
        pr(22, {
          source: 'create',
          headRefName: 'feat/other',
          baseRefName: 'main',
        }),
      ],
    });
    const lifecycle = deriveStackLifecycle([upstream, decoy, target], target);
    expect(lifecycle?.upstream.sessionId).toBe('up');
    expect(lifecycle?.upstreamPr).toBe(upstreamPr);
    expect(lifecycle?.blockedReasons).toEqual([]);
    expect(
      deriveSessionStacks([upstream, decoy, target]).get('down')
        ?.upstreamSessionIds,
    ).toContain('up');
  });

  it('treats divergent terminal declarations as ambiguous without transferring blockers', () => {
    const upA = session('up-a', {
      prs: [
        pr(11, {
          source: 'create',
          headRefName: 'feat/a',
          baseRefName: 'main',
          activity: {
            observedAt: OBSERVED_AT,
            headSha: EDGE_SHA,
            checks: 'failing',
          },
        }),
      ],
    });
    const upB = session('up-b', {
      prs: [
        pr(12, {
          source: 'create',
          headRefName: 'feat/b',
          baseRefName: 'main',
        }),
      ],
    });
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          state: 'merged',
          headRefName: 'old-1',
          baseRefName: 'main',
          dependsOnPrs: [
            { number: 11, url: 'https://github.com/acme/widgets/pull/11' },
          ],
        }),
        pr(22, {
          source: 'create',
          state: 'merged',
          headRefName: 'old-2',
          baseRefName: 'main',
          dependsOnPrs: [
            { number: 12, url: 'https://github.com/acme/widgets/pull/12' },
          ],
        }),
      ],
    });
    const lifecycle = deriveStackLifecycle(
      [upA, upB, session('aaa-decoy'), target],
      target,
    );
    expect(lifecycle?.upstream.sessionId).toBe('up-a');
    expect(lifecycle?.upstreamPr).toBeUndefined();
    expect(lifecycle?.blockedReasons).toEqual([]);
  });

  it.each([
    ['http', 'http://github.com/acme/widgets/pull/11'],
    ['uppercase host', 'https://GITHUB.COM/acme/widgets/pull/11'],
    ['trailing slash', 'https://github.com/acme/widgets/pull/11/'],
    ['files suffix', 'https://github.com/acme/widgets/pull/11/files'],
    ['query', 'https://github.com/acme/widgets/pull/11?tab=files'],
  ])('rejects noncanonical explicit refs (%s)', (_label, url) => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'feat/up',
          dependsOnPrs: [{ number: 11, url }],
        }),
      ],
    });
    expect(deriveStackLifecycle([upstream, target], target)).toBeUndefined();
    expect(deriveSessionStacks([upstream, target]).size).toBe(0);
  });

  it('rejects malformed explicit declaring metadata without branch fallback', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const base = {
      source: 'create' as const,
      headRefName: 'feat/down',
      baseRefName: 'feat/up',
    };
    for (const declaring of [
      pr(21, {
        ...base,
        dependsOnPrs: [
          {
            number: 11,
            url: upstreamPr.url,
            extra: true,
          } as never,
        ],
      }),
      pr(21, {
        ...base,
        dependsOnPrs: [{ number: 21, url: pr(21).url }],
      }),
      pr(21, {
        ...base,
        url: 'http://github.com/acme/widgets/pull/21',
        dependsOnPrs: [{ number: 11, url: upstreamPr.url }],
      }),
      pr(21, {
        ...base,
        dependsOnPrs: [{ number: 11, url: upstreamPr.url }],
        dependsOnPrsUpdatedAt: 'not-a-date',
      }),
    ]) {
      const target = session('down', { prs: [declaring] });
      expect(deriveStackLifecycle([upstream, target], target)).toBeUndefined();
      expect(deriveSessionStacks([upstream, target]).size).toBe(0);
    }
  });

  it('suppresses active multi-ref declarations', () => {
    const upA = session('up-a', {
      prs: [
        pr(11, {
          source: 'create',
          headRefName: 'feat/a',
          baseRefName: 'main',
        }),
      ],
    });
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'feat/a',
          dependsOnPrs: [
            { number: 11, url: 'https://github.com/acme/widgets/pull/11' },
            { number: 12, url: 'https://github.com/acme/widgets/pull/12' },
          ],
        }),
      ],
    });
    expect(deriveStackLifecycle([upA, target], target)).toBeUndefined();
  });

  it('suppresses branch evidence for an unmatched historical declaration', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/ref',
      baseRefName: 'main',
      activity: {
        observedAt: OBSERVED_AT,
        headSha: EDGE_SHA,
        checks: 'failing',
      },
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const target = session('down', {
      prs: [
        pr(20, {
          source: 'create',
          state: 'merged',
          headRefName: 'feat/old',
          baseRefName: 'main',
          dependsOnPrs: [
            {
              number: 99,
              url: 'https://github.com/acme/widgets/pull/99',
            },
          ],
        }),
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'feat/ref',
        }),
      ],
    });
    expect(deriveStackLifecycle([upstream, target], target)).toBeUndefined();
    expect(deriveSessionStacks([upstream, target]).size).toBe(0);
  });

  it('keeps an explicit clear marker suppressed after the declaring PR merges', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/ref',
      baseRefName: 'main',
      activity: {
        observedAt: OBSERVED_AT,
        headSha: EDGE_SHA,
        checks: 'failing',
      },
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          state: 'merged',
          headRefName: 'feat/down',
          baseRefName: 'feat/ref',
          dependsOnPrsUpdatedAt: OBSERVED_AT,
        }),
      ],
    });
    expect(deriveStackLifecycle([upstream, target], target)).toBeUndefined();
    expect(deriveSessionStacks([upstream, target]).size).toBe(0);
  });

  it('requires an exact PR dependency to sync a reused branch in either binding order', () => {
    const mergedPr = pr(40, {
      source: 'create',
      state: 'merged',
      headRefName: 'lower',
      baseRefName: 'main',
      activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
    });
    const openPr = pr(41, {
      source: 'create',
      state: 'open',
      headRefName: 'lower',
      baseRefName: 'main',
      activity: { observedAt: OBSERVED_AT, headSha: OTHER_SHA },
    });
    for (const prs of [
      [mergedPr, openPr],
      [openPr, mergedPr],
    ]) {
      const upstream = session('up', { prs });
      const target = session('down', {
        baseCommit: EDGE_SHA,
        prs: [
          pr(21, {
            source: 'create',
            headRefName: 'feat/down',
            baseRefName: 'lower',
          }),
        ],
      });
      expect(deriveStackLifecycle([upstream], target)?.state).toBe('unknown');
      const lifecycle = deriveStackLifecycle([upstream], {
        ...target,
        prs: [
          {
            ...target.prs![0]!,
            dependsOnPrs: [{ number: openPr.number, url: openPr.url }],
          },
        ],
      });
      expect(lifecycle?.upstreamPr).toBe(openPr);
      expect(lifecycle?.state).toBe('upstream-updated-stale');
    }
  });

  it('does not resolve explicit PR dependencies without a known workspace', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
    });
    const upstream = session('up', {
      workspaceCwd: undefined,
      prs: [upstreamPr],
    });
    const target = session('down', {
      workspaceCwd: undefined,
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'main',
          dependsOnPrs: [{ number: 11, url: upstreamPr.url }],
        }),
      ],
    });
    expect(deriveStackLifecycle([upstream, target], target)).toBeUndefined();
    expect(deriveSessionStacks([upstream, target]).size).toBe(0);
  });

  it('ignores malformed PR entries and non-string display names', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
      activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
    });
    const upstream = session('up', {
      displayName: 42 as never,
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
      prs: [upstreamPr],
    });
    const target = session('down', {
      displayName: 42 as never,
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'feat/up',
        baseCommit: OTHER_SHA,
      },
      prs: [{} as never, [] as never],
    });
    const lifecycle = deriveStackLifecycle([upstream, target], target);
    expect(lifecycle?.targetPr).toBeUndefined();
    expect(lifecycle?.state).toBe('upstream-updated-stale');
    expect(() =>
      buildStackSyncFollowUpPrompt(lifecycle!, target),
    ).not.toThrow();
  });

  it('pins the declaring target PR even when it has landed', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
      activity: {
        observedAt: OBSERVED_AT,
        headSha: EDGE_SHA,
        checks: 'failing',
      },
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const declarer = pr(21, {
      source: 'create',
      state: 'merged',
      headRefName: 'feat/down',
      baseRefName: 'main',
      dependsOnPrs: [{ number: 11, url: upstreamPr.url }],
    });
    const target = session('down', {
      prs: [
        declarer,
        pr(22, {
          source: 'create',
          headRefName: 'feat/other',
          baseRefName: 'main',
        }),
      ],
    });
    const lifecycle = deriveStackLifecycle([upstream, target], target);
    expect(lifecycle?.targetPr).toBe(declarer);
    expect(lifecycle?.dependencyOnly).toBe(true);
    expect(lifecycle?.state).not.toBe('upstream-blocked');
  });

  it('uses the newest active git-backed downstream PR when the declarer landed', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
      activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const declarer = pr(21, {
      source: 'create',
      state: 'merged',
      headRefName: 'feat/old',
      baseRefName: 'feat/up',
      dependsOnPrs: [{ number: 11, url: upstreamPr.url }],
    });
    const openChild = pr(22, {
      source: 'create',
      state: 'open',
      headRefName: 'feat/new',
      baseRefName: 'feat/up',
    });
    const target = session('down', {
      baseCommit: OTHER_SHA,
      prs: [declarer, openChild],
    });
    const lifecycle = deriveStackLifecycle([upstream, target], target);
    expect(lifecycle?.targetPr).toBe(openChild);
    expect(lifecycle?.state).toBe('upstream-updated-stale');
    expect(buildStackSyncFollowUpPrompt(lifecycle!, target)).toBeDefined();
  });

  it('drops self-owned declared refs per declaration when a sibling ref remains', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const sibling = pr(21, {
      source: 'create',
      headRefName: 'feat/self',
      baseRefName: 'main',
      dependsOnPrs: [{ number: 11, url: upstreamPr.url }],
    });
    const selfChild = pr(22, {
      source: 'create',
      headRefName: 'feat/self-child',
      baseRefName: 'main',
      dependsOnPrs: [{ number: 21, url: sibling.url }],
    });
    const target = session('down', { prs: [sibling, selfChild] });
    const lifecycle = deriveStackLifecycle([upstream, target], target);
    expect(lifecycle?.upstream.sessionId).toBe('up');
    expect(lifecycle?.upstreamPr?.number).toBe(11);
    expect(
      deriveSessionStacks([upstream, target]).get('down')?.upstreamSessionIds,
    ).toEqual(['up']);
  });

  it('suppresses terminal self-owned declaration fallback in stack and lifecycle', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
      activity: { observedAt: OBSERVED_AT, headSha: EDGE_SHA },
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const ownPr = pr(22, {
      source: 'create',
      state: 'open',
      headRefName: 'feat/other',
      baseRefName: 'feat/up',
    });
    const terminalDeclarer = pr(21, {
      source: 'create',
      state: 'merged',
      headRefName: 'feat/old',
      baseRefName: 'main',
      dependsOnPrs: [{ number: 22, url: ownPr.url }],
    });
    const target = session('down', {
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'feat/up',
        baseCommit: OTHER_SHA,
      },
      prs: [terminalDeclarer, ownPr],
    });
    expect(deriveStackLifecycle([upstream, target], target)).toBeUndefined();
    expect(deriveSessionStacks([upstream, target]).size).toBe(0);
  });

  it('treats duplicate owner bindings with different declarations as ambiguous', () => {
    const plain = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
      activity: {
        observedAt: OBSERVED_AT,
        headSha: EDGE_SHA,
        checks: 'failing',
      },
    });
    const declared = {
      ...plain,
      dependsOnPrs: [
        { number: 21, url: 'https://github.com/acme/widgets/pull/21' },
      ],
    };
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'feat/up',
          dependsOnPrs: [{ number: 11, url: plain.url }],
        }),
      ],
    });
    for (const prs of [
      [plain, declared],
      [declared, plain],
    ]) {
      const upstream = session('up', { prs });
      const lifecycle = deriveStackLifecycle([upstream, target], target);
      expect(lifecycle?.state).toBe('unknown');
      expect(lifecycle?.blockedReasons).toEqual([]);
    }
  });

  it('treats conflicting duplicate owner bindings in branch inference as ambiguous', () => {
    const first = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
      activity: {
        observedAt: OBSERVED_AT,
        headSha: EDGE_SHA,
        checks: 'passing',
      },
    });
    const second = {
      ...first,
      activity: { ...first.activity!, headSha: OTHER_SHA },
    };
    const targetPr = pr(21, {
      source: 'create',
      headRefName: 'feat/down',
      baseRefName: 'feat/up',
    });
    for (const prs of [
      [first, second],
      [second, first],
    ]) {
      const upstream = session('up', { prs });
      const target = session('down', {
        baseCommit: EDGE_SHA,
        prs: [targetPr],
      });
      const lifecycle = deriveStackLifecycle([upstream, target], target);
      expect(lifecycle?.state).toBe('unknown');
      expect(lifecycle?.blockedReasons).toEqual([]);
      expect(buildStackSyncFollowUpPrompt(lifecycle!, target)).toBeUndefined();
    }
  });

  it('suppresses conflicting duplicate target declarations in lifecycle and stacks', () => {
    const upstreamPr = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
      activity: {
        observedAt: OBSERVED_AT,
        headSha: EDGE_SHA,
        checks: 'failing',
      },
    });
    const upstream = session('up', { prs: [upstreamPr] });
    const declared = pr(21, {
      source: 'create',
      headRefName: 'feat/down',
      baseRefName: 'main',
      dependsOnPrs: [{ number: 11, url: upstreamPr.url }],
    });
    const cleared = {
      ...declared,
      baseRefName: 'feat/up',
      dependsOnPrs: undefined,
      dependsOnPrsUpdatedAt: OBSERVED_AT,
    };
    for (const prs of [
      [declared, cleared],
      [cleared, declared],
    ]) {
      const target = session('down', {
        baseCommit: OTHER_SHA,
        prs,
      });
      expect(deriveStackLifecycle([upstream, target], target)).toBeUndefined();
      expect(deriveSessionStacks([upstream, target]).size).toBe(0);
    }
  });

  it('deduplicates equivalent owner URL spellings for branch evidence', () => {
    const base = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
      activity: {
        observedAt: OBSERVED_AT,
        headSha: EDGE_SHA,
        checks: 'failing',
      },
    });
    const variant = { ...base, url: `${base.url}/?view=1` };
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'feat/up',
        }),
      ],
    });
    for (const prs of [
      [base, variant],
      [variant, base],
    ]) {
      const upstream = session('up', { prs });
      const lifecycle = deriveStackLifecycle([upstream, target], target);
      expect(lifecycle?.upstream.sessionId).toBe('up');
      expect(lifecycle?.upstreamPr?.number).toBe(11);
    }
  });

  it('treats compatible abbreviated SHAs as one snapshot', () => {
    const full = pr(11, {
      source: 'create',
      headRefName: 'feat/up',
      baseRefName: 'main',
      activity: {
        observedAt: OBSERVED_AT,
        headSha: EDGE_SHA,
        checks: 'failing',
      },
    });
    const short = {
      ...full,
      activity: { ...full.activity!, headSha: EDGE_SHA.slice(0, 7) },
    };
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'feat/up',
        }),
      ],
    });
    for (const prs of [
      [full, short],
      [short, full],
    ]) {
      const upstream = session('up', { prs });
      const lifecycle = deriveStackLifecycle([upstream, target], target);
      expect(lifecycle?.upstreamPr?.number).toBe(11);
    }
  });

  it('stays ambiguous for non-transitive abbreviated SHA prefixes', () => {
    const make = (headSha: string) =>
      pr(11, {
        source: 'create',
        headRefName: 'feat/up',
        baseRefName: 'main',
        activity: { observedAt: OBSERVED_AT, headSha },
      });
    const a = make('abcdef1');
    const b = make('abcdef12');
    const c = make('abcdef13');
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'feat/up',
        }),
      ],
    });
    for (const prs of [
      [a, b, c],
      [c, b, a],
    ]) {
      const upstream = session('up', { prs });
      const lifecycle = deriveStackLifecycle([upstream, target], target);
      expect(lifecycle?.state).toBe('unknown');
      expect(lifecycle?.upstreamPr).toBeUndefined();
    }
  });

  it('keeps declarations ambiguous for non-transitive duplicate upstream snapshots', () => {
    const make = (headSha: string) =>
      pr(11, {
        source: 'create',
        headRefName: 'feat/up',
        baseRefName: 'main',
        activity: { observedAt: OBSERVED_AT, headSha },
      });
    const a = make('abcdef1');
    const b = make('abcdef12');
    const c = make('abcdef13');
    const target = session('down', {
      prs: [
        pr(21, {
          source: 'create',
          headRefName: 'feat/down',
          baseRefName: 'main',
          dependsOnPrs: [{ number: 11, url: a.url }],
        }),
      ],
    });
    for (const prs of [
      [a, b, c],
      [c, b, a],
    ]) {
      const upstream = session('up', { prs });
      const lifecycle = deriveStackLifecycle([upstream, target], target);
      expect(lifecycle?.state).toBe('unknown');
      expect(lifecycle?.upstreamPr).toBeUndefined();
      expect(lifecycle?.blockedReasons).toEqual([]);
    }
  });
});
