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

  it.each([undefined, 'origin/main'])('normalizes merged base %s', (base) => {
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
  });

  it('drops the merged base clause when the binding base ref is unusable', () => {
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
          baseRefName: 'release/#7-hotfix',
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
  });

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
