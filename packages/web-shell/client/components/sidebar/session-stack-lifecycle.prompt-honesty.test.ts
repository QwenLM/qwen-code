/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildStackSyncFollowUpPrompt,
  collectStackDownstream,
  conflictingUpstreamPrs,
  deriveStackLifecycle,
  pendingRetarget,
  type StackPrInfo,
  type StackSession,
} from './session-stack-lifecycle';

const UPSTREAM_SHA = '1234567890abcdef1234567890abcdef12345678';
const OTHER_SHA = 'fedcba0987654321fedcba0987654321fedcba09';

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

function step(prompt: string | undefined): string | undefined {
  return prompt?.split('\n').find((line) => line.startsWith('3.'));
}

describe('plain-session creation base', () => {
  /**
   * A plain session carries `baseCommit` at the top level (no worktree/branch
   * meta). Its PR is based on the upstream's head branch, so the PR tier
   * resolves the edge and the stale verdict must be reachable.
   */
  function plainStack() {
    const upstream = session('up', {
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
      prs: [
        pr(11, {
          headRefName: 'feat/up',
          baseRefName: 'main',
          activity: {
            observedAt: '2026-12-14T00:00:00Z',
            headSha: UPSTREAM_SHA,
          },
        }),
      ],
    });
    const target = session('down', {
      baseCommit: OTHER_SHA,
      prs: [pr(12, { headRefName: 'feat/down', baseRefName: 'feat/up' })],
    });
    return { upstream, target, sessions: [upstream, target] };
  }

  it('reports a stale base for a plain downstream that only publishes a top-level baseCommit', () => {
    const { target, sessions } = plainStack();
    const lifecycle = deriveStackLifecycle(sessions, target);
    expect(lifecycle?.state).toBe('upstream-updated-stale');
    expect(lifecycle?.targetBaseCommit).toBe(OTHER_SHA);
  });

  it('offers the plain downstream in the actionable sync queue', () => {
    const { upstream, sessions } = plainStack();
    expect(
      collectStackDownstream(sessions, upstream).map(
        (item) => item.target.sessionId,
      ),
    ).toEqual(['down']);
  });

  it('ignores non-string baseCommit values instead of throwing', () => {
    const { target, sessions } = plainStack();
    const malformed: StackSession = {
      ...target,
      baseCommit: 0 as unknown as string,
    };
    const lifecycle = deriveStackLifecycle(sessions, malformed);
    expect(lifecycle?.targetBaseCommit).toBeUndefined();
  });

  it('never lets the top-level value override a worktree creation base', () => {
    const { upstream, target } = plainStack();
    const withMeta: StackSession = {
      ...target,
      baseCommit: OTHER_SHA,
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'feat/up',
        baseCommit: UPSTREAM_SHA,
      },
    };
    const lifecycle = deriveStackLifecycle([upstream, withMeta], withMeta);
    expect(lifecycle?.targetBaseCommit).toBe(UPSTREAM_SHA);
    expect(lifecycle?.state).toBe('up-to-date');
  });
});

describe('sync prompt ref honesty', () => {
  it('drops the branch clause when the matched head is unusable in a command position', () => {
    const upstream = session('up', {
      // The checkout has moved off the branch this edge depends on.
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/moved' },
      prs: [
        pr(11, {
          headRefName: 'feat/x$y',
          baseRefName: 'main',
          activity: {
            observedAt: '2026-12-14T00:00:00Z',
            headSha: UPSTREAM_SHA,
          },
        }),
      ],
    });
    const target = session('down', {
      worktree: {
        slug: 'down',
        path: '/wt/down',
        branch: 'feat/down',
        baseBranch: 'feat/x$y',
        baseCommit: OTHER_SHA,
      },
      prs: [pr(12, { headRefName: 'feat/down', baseRefName: 'feat/x$y' })],
    });
    const sessions = [upstream, target];
    const lifecycle = deriveStackLifecycle(sessions, target);
    expect(lifecycle?.state).toBe('upstream-updated-stale');
    expect(lifecycle?.upstreamPr?.number).toBe(11);

    const prompt = buildStackSyncFollowUpPrompt(lifecycle!, target);
    expect(step(prompt)).toBe(
      `3. Run git rev-parse --is-shallow-repository. Unless it returns false, stop and report. Run git merge-base --is-ancestor ${UPSTREAM_SHA} HEAD. On exit 0 (already included) or error, stop and report. Only on exit 1, rebase this branch to include ${UPSTREAM_SHA}.`,
    );
    expect(prompt).toContain(
      '2. Run git fetch origin. If it fails, stop and report.',
    );
    expect(prompt).not.toContain('feat/moved');
  });

  it('requests the full branch ref and checks its fetched tip', () => {
    const upstream = session('up', {
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/moved' },
      prs: [
        pr(11, {
          headRefName: 'feat/up',
          baseRefName: 'main',
          activity: {
            observedAt: '2026-12-14T00:00:00Z',
            headSha: UPSTREAM_SHA,
          },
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
      prs: [pr(12, { headRefName: 'feat/down', baseRefName: 'feat/up' })],
    });
    const lifecycle = deriveStackLifecycle([upstream, target], target);
    const prompt = buildStackSyncFollowUpPrompt(lifecycle!, target);
    expect(step(prompt)).toBe(
      `3. Run git rev-parse --is-shallow-repository. Unless it returns false, stop and report. Run git rev-parse --verify ${UPSTREAM_SHA}^{commit} and git rev-parse --verify FETCH_HEAD^{commit}. If either fails or their commit ids differ, stop and report. Run git merge-base --is-ancestor ${UPSTREAM_SHA} HEAD. On exit 0 (already included) or error, stop and report. Only on exit 1, rebase this branch onto ${UPSTREAM_SHA} to include it.`,
    );
    expect(prompt).toContain(
      'If either fails or their commit ids differ, stop and report.',
    );
    expect(prompt).toContain(
      '2. Run git fetch origin refs/heads/feat/up. If it fails, stop and report.',
    );
    expect(prompt).not.toContain('rebase this branch onto origin/feat/up');
  });

  it.each(['\ufeff', '\u3000'])(
    'does not render a padded worktree branch alias in the prompt: %j',
    (prefix) => {
      const upstream = session('up', {
        worktree: { slug: 'up', path: '/wt/up', branch: `${prefix}feat/up` },
        prs: [
          pr(11, {
            headRefName: 'feat/up',
            baseRefName: 'main',
            activity: {
              observedAt: '2026-12-14T00:00:00Z',
              headSha: UPSTREAM_SHA,
            },
          }),
        ],
      });
      const target = session('down', {
        worktree: {
          slug: 'down',
          path: '/wt/down',
          branch: 'feat/down',
          baseBranch: `${prefix}feat/up`,
          baseCommit: OTHER_SHA,
        },
        prs: [pr(12, { headRefName: 'feat/down', baseRefName: 'feat/up' })],
      });
      const lifecycle = deriveStackLifecycle([upstream, target], target);
      expect(lifecycle?.state).toBe('upstream-updated-stale');
      const prompt = buildStackSyncFollowUpPrompt(lifecycle!, target);
      expect(prompt).not.toContain(`${prefix}feat/up`);
      expect(prompt).not.toContain('based on feat/up');
    },
  );

  it('trims the PR head before stripping origin/ for the fetch', () => {
    const upstream = session('up', {
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
      prs: [
        pr(11, {
          headRefName: '  origin/feat/up  ',
          baseRefName: 'main',
          activity: {
            observedAt: '2026-12-14T00:00:00Z',
            headSha: UPSTREAM_SHA,
          },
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
      prs: [pr(12, { headRefName: 'feat/down', baseRefName: 'feat/up' })],
    });
    const lifecycle = deriveStackLifecycle([upstream, target], target);
    expect(lifecycle?.state).toBe('upstream-updated-stale');
    const prompt = buildStackSyncFollowUpPrompt(lifecycle!, target)!;
    expect(prompt).toContain(
      '2. Run git fetch origin refs/heads/feat/up. If it fails, stop and report.',
    );
    expect(prompt).toContain('branch feat/up');
    expect(prompt).toContain('git rev-parse --verify FETCH_HEAD^{commit}');
    expect(prompt).not.toContain('refs/remotes/origin/origin');
    expect(prompt).not.toContain('origin/origin');
  });

  it.each(['--prune', '-f'])('drops the option-like branch %s', (ref) => {
    const upstream = session('up', {
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
      prs: [
        pr(11, {
          headRefName: ref,
          baseRefName: 'main',
          activity: {
            observedAt: '2026-12-14T00:00:00Z',
            headSha: UPSTREAM_SHA,
          },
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
      prs: [pr(12, { headRefName: 'feat/down', baseRefName: ref })],
    });
    const lifecycle = deriveStackLifecycle([upstream, target], target);
    expect(lifecycle?.state).toBe('upstream-updated-stale');
    const prompt = buildStackSyncFollowUpPrompt(lifecycle!, target)!;
    expect(prompt).toContain(
      '2. Run git fetch origin. If it fails, stop and report.',
    );
    expect(prompt).not.toContain(ref);
    expect(step(prompt)).toBe(
      `3. Run git rev-parse --is-shallow-repository. Unless it returns false, stop and report. Run git merge-base --is-ancestor ${UPSTREAM_SHA} HEAD. On exit 0 (already included) or error, stop and report. Only on exit 1, rebase this branch to include ${UPSTREAM_SHA}.`,
    );
  });

  it.each([undefined, 'origin/main', ' '])(
    'normalizes merged base %s',
    (base) => {
      const upstream = session('up', {
        worktree: {
          slug: 'up',
          path: '/wt/up',
          branch: 'feat/up',
          baseBranch: 'origin/main',
        },
        prs: [
          pr(11, {
            state: 'merged',
            headRefName: 'feat/up',
            baseRefName: base,
            activity: {
              observedAt: '2026-12-14T00:00:00Z',
              headSha: UPSTREAM_SHA,
            },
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
        prs: [pr(12, { headRefName: 'feat/down', baseRefName: 'feat/up' })],
      });
      const lifecycle = deriveStackLifecycle([upstream, target], target);
      expect(lifecycle?.state).toBe('upstream-merged-retarget');
      const prompt = buildStackSyncFollowUpPrompt(lifecycle!, target);
      expect(step(prompt)).toBe('3. Rebase this branch onto origin/main.');
      expect(prompt).not.toContain('origin/origin/');
      const checksIndex = prompt.indexOf('4. Run the targeted checks');
      const confirmIndex = prompt.indexOf(
        'Wait for explicit human confirmation before pushing or changing any GitHub PR base',
      );
      const retargetIndex = prompt.indexOf("retarget this PR's base to main");
      expect(checksIndex).toBeGreaterThan(-1);
      expect(confirmIndex).toBeGreaterThan(checksIndex);
      expect(retargetIndex).toBeGreaterThan(confirmIndex);
    },
  );

  it.each([
    'release/#7-hotfix',
    '\ufeffrelease',
    'feat/\u200fbase',
    '\u00a0release',
    'release\u3000',
    '\u3164release',
    'release\ufe0f',
    'release\ud800',
  ])(
    'drops the merged base clause for an unusable binding ref %s',
    (baseRefName) => {
      const upstream = session('up', {
        worktree: {
          slug: 'up',
          path: '/wt/up',
          branch: 'feat/up',
          baseBranch: 'main',
        },
        prs: [
          pr(11, {
            state: 'merged',
            headRefName: 'feat/up',
            baseRefName,
            activity: {
              observedAt: '2026-12-14T00:00:00Z',
              headSha: UPSTREAM_SHA,
            },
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
        prs: [pr(12, { headRefName: 'feat/down', baseRefName: 'feat/up' })],
      });
      const lifecycle = deriveStackLifecycle([upstream, target], target);
      expect(lifecycle?.state).toBe('upstream-merged-retarget');

      const prompt = buildStackSyncFollowUpPrompt(lifecycle!, target);
      expect(step(prompt)).toContain(
        '3. Read the base branch of upstream PR #11 and rebase this branch onto it',
      );
      expect(prompt).not.toContain('origin/main');
      expect(prompt).not.toContain('base to main');
    },
  );

  it('treats different invalid merged snapshot refs as conflicting', () => {
    const left = pr(11, {
      state: 'merged',
      headRefName: 'feat/up',
      baseRefName: '\u3164main',
    });
    expect(
      conflictingUpstreamPrs([left, { ...left, baseRefName: '\u3164release' }]),
    ).toBe(true);
    expect(
      conflictingUpstreamPrs([left, { ...left, baseRefName: '\u3164main' }]),
    ).toBe(false);
    const bom = pr(11, {
      state: 'merged',
      headRefName: 'feat/up',
      baseRefName: '\ufeffmain',
    });
    expect(
      conflictingUpstreamPrs([bom, { ...bom, baseRefName: '\ufeffrelease' }]),
    ).toBe(true);
    expect(conflictingUpstreamPrs([bom, { ...bom, baseRefName: 'main' }])).toBe(
      true,
    );
    const hiddenOnly = pr(11, {
      state: 'merged',
      headRefName: '\ufeff',
      baseRefName: 'main',
    });
    expect(
      conflictingUpstreamPrs([hiddenOnly, { ...hiddenOnly, headRefName: '' }]),
    ).toBe(true);
  });

  it.each(['\ufeff', '\u3000', '\u00a0'])(
    'does not fall back to worktree base for a hidden-only merged base %j',
    (baseRefName) => {
      const upstream = session('up', {
        worktree: {
          slug: 'up',
          path: '/wt/up',
          branch: 'feat/up',
          baseBranch: 'main',
        },
        prs: [
          pr(11, {
            state: 'merged',
            headRefName: 'feat/up',
            baseRefName,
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
      });
      const lifecycle = deriveStackLifecycle([upstream, target], target);
      expect(lifecycle?.state).toBe('upstream-merged-retarget');
      const prompt = buildStackSyncFollowUpPrompt(lifecycle!, target)!;
      expect(step(prompt)).toContain(
        '3. Read the base branch of upstream PR #11 and rebase this branch onto it',
      );
      expect(prompt).not.toContain('origin/main');
    },
  );

  it('drops a leading-dash merged base ref', () => {
    const upstream = session('up', {
      worktree: { slug: 'up', path: '/wt/up', branch: 'feat/up' },
      prs: [
        pr(11, {
          state: 'merged',
          headRefName: 'feat/up',
          baseRefName: '--prune',
          activity: {
            observedAt: '2026-12-14T00:00:00Z',
            headSha: UPSTREAM_SHA,
          },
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
      prs: [pr(12, { headRefName: 'feat/down', baseRefName: 'feat/up' })],
    });
    const lifecycle = deriveStackLifecycle([upstream, target], target);
    expect(lifecycle?.state).toBe('upstream-merged-retarget');
    const prompt = buildStackSyncFollowUpPrompt(lifecycle!, target)!;
    expect(step(prompt)).toContain(
      '3. Read the base branch of upstream PR #11 and rebase this branch onto it',
    );
    expect(prompt).not.toContain('--prune');
  });
});

describe('retargeting a reused branch', () => {
  const merged = pr(41, {
    headRefName: 'feat/up',
    baseRefName: 'release/1',
    state: 'merged',
  });
  const active = pr(43, {
    headRefName: 'feat/up',
    baseRefName: 'main',
    activity: { observedAt: '2026-01-01T00:00:00Z', headSha: UPSTREAM_SHA },
  });
  const child = pr(42, { source: 'create', baseRefName: 'feat/up' });
  const target = session('child', { prs: [child], baseCommit: OTHER_SHA });

  it('tolerates malformed session rows and PR containers', () => {
    const old = session('old', { prs: [merged] });
    const malformed = { ...target, sessionId: 'bad', prs: {} as never };
    for (const sessions of [
      [null as never, old, target],
      [old, malformed, target],
    ]) {
      expect(pendingRetarget(sessions, target)?.targetPr).toBe(child);
    }
    expect(pendingRetarget([], malformed)).toBeUndefined();
    expect(pendingRetarget([null as never], malformed)).toBeUndefined();
  });

  it('does not borrow a sibling declaration to disambiguate a reused branch', () => {
    const old = session('old', { prs: [merged] });
    const page = [old, session('new', { prs: [active] })];
    const declared = {
      ...child,
      baseRefName: 'release/1',
      dependsOnPrs: [{ number: merged.number, url: merged.url }],
    };
    const other = pr(44, { source: 'create', baseRefName: 'feat/up' });
    for (const delivery of [
      other,
      { ...other, dependsOnPrsUpdatedAt: '2026-12-29T11:12:00Z' },
    ]) {
      const down = { ...target, prs: [declared, delivery] };
      expect(pendingRetarget(page, down)).toBeUndefined();
      expect(collectStackDownstream([...page, down], old)).toEqual([]);
    }
    const exact = { ...declared, baseRefName: 'feat/up' };
    expect(
      pendingRetarget(page, { ...target, prs: [exact, other] })?.targetPr,
    ).toBe(exact);
  });

  it('checks PR heads without local branch metadata on the Git fallback path', () => {
    const old = session('old', {
      branch: { name: 'feat/up', baseBranch: 'release/1' },
      prs: [merged],
    });
    const page = [old, session('new', { prs: [active] })];
    const closed = pr(45, { state: 'closed', baseRefName: 'main' });
    for (const prs of [
      [child, closed],
      [closed, child],
    ]) {
      const down = {
        ...target,
        branch: { name: 'feat/b', baseBranch: 'feat/up' },
        prs,
      };
      expect(pendingRetarget(page, down)).toBeUndefined();
      expect(collectStackDownstream([...page, down], old)).toEqual([]);
      expect(pendingRetarget([old], down)?.targetPr).toBe(child);
    }
  });

  it('does not retarget across repositories on a Git branch match', () => {
    const upstream = session('up', {
      branch: { name: 'feat/up', baseBranch: 'main' },
      prs: [{ ...merged, url: 'https://github.com/other/fork/pull/41' }],
    });
    const checkout = {
      ...target,
      branch: { name: 'feat/down', baseBranch: 'feat/up' },
    };
    expect(deriveStackLifecycle([upstream], checkout)?.state).toBe(
      'upstream-merged-retarget',
    );
    expect(pendingRetarget([upstream], checkout)).toBeUndefined();
  });

  it.each(['a', 'z'])(
    'rejects ambiguous Git edges across and within sessions (%s)',
    (id) => {
      const checkout = {
        ...target,
        branch: { name: 'child', baseBranch: 'feat/up' },
        prs: [child, pr(44, { state: 'merged', baseRefName: 'main' })],
      };
      const branch = { name: 'feat/up', baseBranch: 'main' };
      const other = pr(43, {
        state: 'merged',
        headRefName: 'feat/up',
        baseRefName: 'release/2',
      });
      for (const page of [
        [
          session(id, { branch, prs: [merged] }),
          session('b', { branch, prs: [other] }),
        ],
        [session(id, { branch, prs: [merged, other] })],
        [session(id, { branch, prs: [other, merged] })],
      ]) {
        expect(deriveStackLifecycle(page, checkout)?.state).toBe('unknown');
        expect(pendingRetarget(page, checkout)).toBeUndefined();
      }
    },
  );

  it('ignores refresh drift but not destination disagreements for a merged PR', () => {
    const old = session('a', { prs: [merged] });
    const refreshed = {
      ...merged,
      activity: active.activity,
      dependsOnPrsUpdatedAt: '2026-01-01T00:00:00Z',
    };
    expect(
      pendingRetarget([old, session('b', { prs: [refreshed] })], target)?.to,
    ).toBe('release/1');
    expect(
      pendingRetarget([session('a', { prs: [merged, refreshed] })], target)?.to,
    ).toBe('release/1');
    expect(
      pendingRetarget(
        [old, session('b', { prs: [{ ...merged, baseRefName: 'main' }] })],
        target,
      ),
    ).toBeUndefined();
  });

  it('keeps the active delivery that supplied the PR edge', () => {
    const page = [session('up', { prs: [merged] })];
    const down = { ...target, prs: [child, pr(44)] };
    expect(deriveStackLifecycle(page, down)?.targetPr).toBe(child);
    expect(pendingRetarget(page, down)?.targetPr).toBe(child);
  });

  it.each([
    ['origin/feat/up', 'feat/up', 'release/1'],
    ['feat/up', ' origin/feat/up ', 'release/1'],
    ['feat/up', 'feat/up', ' origin/release/1 '],
  ])(
    'normalizes child base %s, head %s and destination %s',
    (base, headRefName, baseRefName) => {
      const page = [
        session('up', { prs: [{ ...merged, headRefName, baseRefName }] }),
      ];
      expect(
        pendingRetarget(page, {
          ...target,
          prs: [{ ...child, baseRefName: base }],
        }),
      ).toMatchObject({ from: 'feat/up', to: 'release/1' });
    },
  );

  it.each(['origin/-main', 'main`', 'main;exit', 'main\u0000', 'x'.repeat(81)])(
    'rejects unsafe destination %s',
    (baseRefName) => {
      expect(
        pendingRetarget(
          [session('up', { prs: [{ ...merged, baseRefName }] })],
          target,
        ),
      ).toBeUndefined();
    },
  );

  it.each(['a', 'z'])('does not choose by session ID (%s)', (id) => {
    const old = session(id, { prs: [merged] });
    const page = [old, session('b', { prs: [active] }), target];
    expect(deriveStackLifecycle(page, target)?.state).toBe('unknown');
    expect(pendingRetarget(page, target)).toBeUndefined();
    expect(collectStackDownstream(page, old)).toEqual([]);
  });

  it('rejects different merged PRs in one session and conflicting snapshots across sessions', () => {
    const other = { ...active, state: 'merged' as const };
    expect(
      pendingRetarget([session('a', { prs: [merged, other] })], target),
    ).toBeUndefined();
    const old = session('a', { prs: [merged] });
    const stale = session('b', { prs: [{ ...merged, state: 'open' }] });
    expect(pendingRetarget([old, stale], target)).toBeUndefined();
  });

  it('respects an exact PR dependency and ignores unrelated bindings', () => {
    const old = session('a', { prs: [merged] });
    const other = session('b', { prs: [active] });
    const declared = {
      ...target,
      prs: [
        {
          ...child,
          dependsOnPrs: [{ number: merged.number, url: merged.url }],
        },
      ],
    };
    expect(pendingRetarget([old, other], declared)?.to).toBe('release/1');
    expect(
      pendingRetarget(
        [
          old,
          { ...other, workspaceCwd: '/other' },
          session('review', { prs: [{ ...active, source: 'review' }] }),
        ],
        target,
      )?.to,
    ).toBe('release/1');
  });

  it('blocks self-targeting even when the destination is a trunk branch excluded from graph inference', () => {
    const page = [session('up', { prs: [{ ...merged, baseRefName: 'main' }] })];
    expect(pendingRetarget(page, target)?.to).toBe('main');
    expect(
      pendingRetarget(page, {
        ...target,
        prs: [{ ...child, headRefName: 'main' }],
      }),
    ).toBeUndefined();
  });

  it.each(['\ufeffrelease/1', '\u3000release/1', '\u00a0main'])(
    'fails closed when the target head is a hidden alias of the destination: %j',
    (headRefName) => {
      const old = session('old', {
        prs: [
          {
            ...merged,
            baseRefName: headRefName.includes('main')
              ? 'main'
              : merged.baseRefName,
          },
        ],
      });
      const hidden = { ...child, headRefName };
      const down = session('child', { prs: [hidden], baseCommit: OTHER_SHA });
      expect(deriveStackLifecycle([old, down], down)).toBeUndefined();
      expect(pendingRetarget([old, down], down)).toBeUndefined();
    },
  );

  it('hides a retarget whose destination is the target PR head branch', () => {
    const upstream = session('up', {
      prs: [
        pr(11, {
          state: 'merged',
          headRefName: 'feat/up',
          baseRefName: 'feat/down',
        }),
      ],
    });
    const childTarget = session('down', {
      prs: [pr(12, { headRefName: 'feat/down', baseRefName: 'feat/up' })],
    });
    expect(
      deriveStackLifecycle([upstream, childTarget], childTarget)?.state,
    ).toBe('upstream-merged-retarget');
    expect(
      pendingRetarget([upstream, childTarget], childTarget),
    ).toBeUndefined();
  });

  it.each(['a', 'z'])(
    'checks all upstream dependencies regardless of sibling ID (%s)',
    (id) => {
      const upstream = session('up', {
        prs: [merged],
        dependsOnSessionIds: [id, 'middle'],
      });
      const sibling = session(id, { dependsOnSessionIds: ['common'] });
      const page = [upstream, sibling, session('common')];
      const middle = session('middle', { dependsOnSessionIds: ['common'] });
      expect(pendingRetarget([...page, middle], target)?.to).toBe('release/1');
      const cycle = [
        ...page,
        { ...middle, dependsOnSessionIds: [target.sessionId] },
      ];
      expect(pendingRetarget(cycle, target)).toBeUndefined();
      expect(pendingRetarget([...cycle, target], target)).toBeUndefined();
      expect(collectStackDownstream([...cycle, target], upstream)).toEqual([]);
    },
  );

  it('hides a retarget when the upstream chain cycles back to the target', () => {
    const childTarget = session('t', {
      prs: [pr(12, { headRefName: 'feat/t', baseRefName: 'feat/a' })],
    });
    const upstreamA = session('a', {
      prs: [
        pr(11, {
          state: 'merged',
          headRefName: 'feat/a',
          baseRefName: 'feat/b',
        }),
      ],
    });
    const upstreamB = session('b', {
      prs: [pr(13, { headRefName: 'feat/b', baseRefName: 'feat/t' })],
    });
    const sessions = [upstreamA, upstreamB, childTarget];
    expect(deriveStackLifecycle(sessions, childTarget)?.state).toBe(
      'upstream-merged-retarget',
    );
    expect(pendingRetarget(sessions, childTarget)).toBeUndefined();
  });

  it.each(['a', 'z'])(
    'checks every session holding the upstream PR before retargeting (%s)',
    (id) => {
      const cycleOwner = session(id, {
        prs: [merged],
        dependsOnSessionIds: [target.sessionId],
      });
      const otherOwner = session('m', { prs: [merged] });
      const page = [cycleOwner, otherOwner, target];
      expect(deriveStackLifecycle(page, target)?.state).toBe(
        'upstream-merged-retarget',
      );
      expect(pendingRetarget(page, target)).toBeUndefined();
    },
  );

  it('rejects a matching head when another snapshot of the same PR disagrees', () => {
    const conflicting = {
      ...merged,
      state: 'open' as const,
      headRefName: 'feat/other',
      baseRefName: 'main',
    };
    for (const prs of [
      [merged, conflicting],
      [conflicting, merged],
    ]) {
      const page = [session('up', { prs }), target];
      expect(deriveStackLifecycle(page, target)?.state).toBe('unknown');
      expect(pendingRetarget(page, target)).toBeUndefined();
    }
  });

  it('rejects snapshots of the same PR that disagree across sessions', () => {
    const page = [
      session('up-a', { prs: [merged] }),
      session('up-b', {
        prs: [
          {
            ...merged,
            state: 'open',
            headRefName: 'feat/other',
            baseRefName: 'main',
          },
        ],
      }),
      target,
    ];
    expect(deriveStackLifecycle(page, target)?.state).toBe('unknown');
    expect(pendingRetarget(page, target)).toBeUndefined();
  });

  it('ignores a cycle that cannot return to the target', () => {
    const parent = session('parent', {
      prs: [
        pr(51, {
          state: 'merged',
          headRefName: 'feat/base',
          baseRefName: 'main',
        }),
      ],
    });
    const child = session('child', {
      prs: [pr(52, { headRefName: 'feat/down', baseRefName: 'feat/base' })],
      dependsOnSessionIds: ['a'],
    });
    const a = session('a', { dependsOnSessionIds: ['b'] });
    const b = session('b', { dependsOnSessionIds: ['a'] });
    expect(pendingRetarget([parent, child, a, b], child)?.to).toBe('main');
  });
});
